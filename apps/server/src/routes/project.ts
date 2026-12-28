/**
 * 项目业务路由插件：在 /api/project 前缀下注册相对路径，供 app.ts 统一挂载。
 *
 * 每个请求的项目根目录由守卫从请求头解析并绑定到请求对象上；本插件按请求根目录
 * 串行获取对应的 ProjectService，切换根目录时先关闭旧服务释放写锁，再服务新目录。
 * 只做请求参数收集与响应整理，不直接访问磁盘或数据库：全部业务编排交给 ProjectService。
 * 错误（ProjectError、TagOperationError、PreviewError、SearchError 等均带 statusCode 与中文消息）
 * 交给 app 的统一错误处理转换为响应；未预期异常只返回统一的 500 文案。
 */
import { IMAGE_PART_LIMIT } from '../repositories/project-files.js';
import { MaintenanceTask } from '../lib/maintenance-task.js';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import type { RecentProjects } from '../repositories/recent-projects.js';
import type { ProjectState } from '../services/project.js';

import { HTTP_STATUS } from '../middleware/local-boundary.js';
import { getRequestProjectRoot } from '../middleware/project-auth.js';
import { ProjectService, type ProjectServiceLogger } from '../services/project.js';

/** 路由插件注册所需的依赖。 */
export interface ProjectRouteDeps {
  /** 将当前会话队列交给插件路由。 */
  bindCapturePool?: (pool: ProjectServicePool<ProjectService>) => void;
  /** 仅启动入口注入，禁止通过 HTTP 将原件路径暴露给页面。 */
  bindDesktopResolver?: (resolve: DesktopFileResolver) => void;
  /** 注入的 Prisma Client。 */
  prisma?: PrismaClient;
  recent?: RecentProjects;
  /** 启动配置的默认项目根目录；未配置时为 null。 */
  root: string | null;
  /** 用系统默认程序打开原件；仅测试注入，正常运行交给系统打开。 */
  openFile?: (absolutePath: string) => Promise<void>;
}

/** 仅允许桌面主进程按当前项目中的标识解析文件。 */
export type DesktopFileResolver = (fileId: string) => Promise<{
  root: string;
  absolutePath: string;
  relativePath: string;
}>;

/** 可关闭的项目服务最小接口，供切换队列与测试替换。 */
export interface ManagedProjectService {
  /** 等待当前操作结束并释放项目写锁。 */
  close(): Promise<void>;
}

/**
 * 规范化项目根目录键：只解析 `.`/`..` 与分隔符差异。
 * 不做大小写折叠或 Unicode 归一等额外归一，避免把两个实际不同的目录合并为同一个键。
 */
export function projectRootKey(root: string): string {
  return path.resolve(root);
}

/**
 * 项目服务切换队列：同一时刻只保留一个活动根目录的项目服务。
 * 所有操作按到达顺序串行执行；每个任务始终使用它入队时请求的根目录，
 * 不会被之后到达的其它根目录改道。切换时先关闭旧服务释放写锁，再创建新服务。
 */
export class ProjectServicePool<S extends ManagedProjectService> {
  private active: { key: string; service: S } | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly createService: (root: string) => S;

  constructor(createService: (root: string) => S) {
    this.createService = createService;
  }

  /** 在队列尾部追加任务；任务失败不阻断后续任务。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 获取 root 对应的项目服务并执行任务；根目录变化时先释放旧服务与写锁。 */
  run<T>(root: string, task: (service: S) => Promise<T>): Promise<T> {
    const key = projectRootKey(root);
    return this.enqueue(async () => {
      if (this.active === null || this.active.key !== key) {
        if (this.active !== null) {
          const previous = this.active;
          this.active = null;
          await previous.service.close();
        }
        this.active = { key, service: this.createService(root) };
      }
      return task(this.active.service);
    });
  }

  /** 插件与设置按队列执行，始终复核当前活动会话。 */
  inspectActive<T>(task: (session: { key: string; service: S } | null) => Promise<T>): Promise<T> {
    return this.enqueue(() => task(this.active));
  }

  /** 桌面读取只借用当前会话，不得隐式创建、重开或切换项目。 */
  current<T>(task: (service: S, root: string) => Promise<T>): Promise<T> {
    const session = this.active;
    return this.enqueue(async () => {
      if (!session || session !== this.active) throw new Error('项目已切换');
      return task(session.service, session.key);
    });
  }

  /** 关闭当前活动项目并释放写锁；排在已入队任务之后。 */
  close(root?: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.active === null) return;
      if (root && this.active.key !== projectRootKey(root)) return;
      const previous = this.active;
      this.active = null;
      await previous.service.close();
    });
  }
}

/** 把 Fastify 请求日志适配为编排层日志接口，避免在服务层直接依赖 Fastify 类型。 */
function createLogger(app: FastifyInstance): ProjectServiceLogger {
  return {
    error(context, message) {
      app.log.error(context, message);
    },
  };
}

/** 取路径参数对象。 */
function paramsOf(request: unknown): Record<string, unknown> {
  const params = (request as { params?: unknown }).params;
  return typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
}

/** 取查询参数对象。 */
function queryOf(request: unknown): Record<string, unknown> {
  const query = (request as { query?: unknown }).query;
  return typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {};
}

/** 构造带状态码的中文业务错误，交给应用统一错误处理。 */
function createServiceError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

/**
 * 在本次请求所选根目录对应的项目服务上执行操作。
 * 根目录由守卫绑定；缺失时按未就绪返回 503，不暴露任何路径信息。
 */
function withService<T>(
  request: FastifyRequest,
  pool: ProjectServicePool<ProjectService>,
  task: (service: ProjectService) => Promise<T>,
): Promise<T> {
  const root = getRequestProjectRoot(request);
  if (root === null) {
    return Promise.reject(
      createServiceError(
        HTTP_STATUS.serviceUnavailable,
        '项目服务未就绪，请先选择项目目录或配置默认项目根目录',
      ),
    );
  }
  return pool.run(root, task);
}

/**
 * 注册项目业务路由。必须在已带 /api/project 前缀的子实例上调用；
 * 本机来源、客户端标识与项目根目录校验由应用在更外层完成。
 */
export async function registerProjectRoutes(
  app: FastifyInstance,
  deps: ProjectRouteDeps,
): Promise<void> {
  const logger = createLogger(app);
  const pool = new ProjectServicePool<ProjectService>(
    (root) =>
      new ProjectService({
        prisma: deps.prisma,
        root,
        logger,
        openFile: deps.openFile,
      }),
  );

  deps.bindCapturePool?.(pool);
  deps.bindDesktopResolver?.((fileId) => pool.current(async (service, root) => {
    const { absolutePath, relativePath } = await service.resolveDesktopFile(fileId);
    return { root, absolutePath, relativePath };
  }));

  // 应用关闭时关闭当前项目、释放写锁；失败不阻断关闭流程。
  app.addHook('onClose', async () => {
    await pool.close();
  });

  /** 仅成功打开的项目进历史；历史不可写不应影响用户保存项目。 */
  async function opened(request: FastifyRequest, state: ProjectState) {
    const root = getRequestProjectRoot(request);
    if (root && deps.recent && state.status === 'ready') {
      await deps.recent.update(projectRootKey(root), state.manifest.name).catch(() => {
        app.log.warn('无法更新最近项目列表');
      });
    }
    return state;
  }

  app.get('/state', async (request) => withService(request, pool, async (service) =>
    opened(request, await service.getState())));

  /** 返回首页时显式释放索引连接和写锁，便于直接打包。 */
  app.post('/close', async (request) => {
    const root = getRequestProjectRoot(request);
    if (root) await pool.close(root);
    return { closed: true };
  });

  /** 显式初始化空项目。 */
  app.post('/initialize', async (request) =>
    withService(request, pool, async (service) => opened(request, await service.initialize(request.body))),
  );

  // 控制请求只读写内存，不能排在正在执行的项目操作之后。
  const tasks = new Map<string, MaintenanceTask>();

  /** 目录和请求标识共同限定任务，旧客户端可省略标识。 */
  function taskKey(request: FastifyRequest): string | undefined {
    const id = queryOf(request).taskId;
    if (id === undefined) return;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
      throw createServiceError(HTTP_STATUS.badRequest, '任务标识无效');
    }
    return JSON.stringify([getRequestProjectRoot(request), id]);
  }

  /** 任务入队前就能响应终止请求，结束后立即释放。 */
  async function maintain<T>(
    request: FastifyRequest,
    run: (service: ProjectService, task?: MaintenanceTask) => Promise<T>,
  ): Promise<T> {
    const key = taskKey(request);
    if (!key) return withService(request, pool, run);
    if (tasks.has(key)) throw createServiceError(409, '任务标识重复');
    const task = new MaintenanceTask();
    tasks.set(key, task);
    try {
      return await withService(request, pool, (service) => run(service, task));
    } finally {
      tasks.delete(key);
    }
  }

  app.get('/maintenance/progress', async (request) => ({
    progress: tasks.get(taskKey(request) ?? '')?.progress ?? null,
  }));
  app.post('/maintenance/stop', async (request) => {
    const progress = tasks.get(taskKey(request) ?? '')?.progress;
    if (progress && progress.phase !== 'indexing') progress.stopping = true;
    return { progress: progress ?? null };
  });

  /** 重新扫描原件并同步索引。 */
  app.post('/refresh', async (request) =>
    maintain(request, (service, task) => service.refresh(task)),
  );

  /** 列出未纳管原件与缺失文件标识。 */
  app.get('/candidates', async (request) =>
    maintain(request, (service, task) => service.getCandidates(task)),
  );

  /** 显式确认纳管原件。 */
  app.post('/adopt', async (request) =>
    withService(request, pool, (service) => service.adopt(request.body)),
  );

  /** 显式确认整批纳管原件，返回完整最新项目状态。 */
  app.post('/adopt-batch', async (request) =>
    maintain(request, (service, task) => service.adoptBatch(request.body, task)),
  );

  /** 在原件目录下创建真实目录并返回完整最新项目状态。 */
  app.post('/spaces', async (request) =>
    withService(request, pool, (service) => service.createSpace(request.body)),
  );

  /** 外部移动原件后显式重新绑定文件身份，返回完整最新项目状态。 */
  app.post('/rebind', async (request) =>
    withService(request, pool, (service) => service.rebind(request.body)),
  );


  // 搜图缓存与关系索引分别维护，二进制解析器只作用于分片路由。
  await app.register(async (images) => {
    const inventory = '/image-index/:projectId';
    const part = '/image-index/:epoch/:part';
    images.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: IMAGE_PART_LIMIT },
      (_request, body, done) => done(null, body));
    images.get(inventory, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return withService(request, pool, service => service.imageInventory(paramsOf(request).projectId));
    });
    images.delete(inventory, async request =>
      withService(request, pool, service => service.imageInventory(paramsOf(request).projectId, true)));
    images.get(part, async (request, reply) => {
      const { epoch, part } = paramsOf(request);
      const bytes = await withService(request, pool, service => service.imagePart(epoch, part));
      return reply.header('Cache-Control', 'no-store').type('application/octet-stream').send(bytes);
    });
    images.put(part, { bodyLimit: IMAGE_PART_LIMIT }, async (request, reply) => {
      const { epoch, part } = paramsOf(request);
      if (!Buffer.isBuffer(request.body)) throw createServiceError(400, '需要二进制搜图分片');
      const bytes = request.body;
      await withService(request, pool, service => service.imagePart(epoch, part, bytes));
      return reply.code(204).send();
    });
  });

  /** 按当前 JSON 事实重建关系投影。 */
  app.post('/rebuild-index', async (request) =>
    withService(request, pool, (service) => service.rebuildIndex()),
  );

  /** 新增标签。 */
  app.post('/tags', async (request) =>
    withService(request, pool, (service) => service.createTag(request.body)),
  );

  /** 修改标签名称与/或颜色。 */
  app.patch('/tags/:tagId', async (request) => {
    const tagId = paramsOf(request).tagId;
    return withService(request, pool, (service) => service.renameTag(tagId, request.body));
  });

  /** 删除预设标签并从所有快捷组移出，不改动文件标签。 */
  app.delete('/tags/:tagId', async (request) => {
    const tagId = paramsOf(request).tagId;
    return withService(request, pool, (service) => service.deleteTag(tagId, request.body));
  });

  /** 新增快捷组。 */
  app.post('/groups', async (request) =>
    withService(request, pool, (service) => service.createGroup(request.body)),
  );

  /** 重排全部快捷组；固定路径必须先于带参数的组路由注册。 */
  app.put('/groups/order', async (request) =>
    withService(request, pool, (service) => service.reorderGroups(request.body)),
  );

  /** 修改快捷组名称。 */
  app.patch('/groups/:groupId', async (request) => {
    const groupId = paramsOf(request).groupId;
    return withService(request, pool, (service) => service.renameGroup(groupId, request.body));
  });

  /** 替换快捷组成员并保持组内顺序。 */
  app.put('/groups/:groupId/tags', async (request) => {
    const groupId = paramsOf(request).groupId;
    return withService(request, pool, (service) => service.setGroupTags(groupId, request.body));
  });

  /** 删除快捷组。 */
  app.delete('/groups/:groupId', async (request) => {
    const groupId = paramsOf(request).groupId;
    return withService(request, pool, (service) => service.deleteGroup(groupId, request.body));
  });

  /** 向文件追加标签。 */
  app.post('/files/:fileId/tags', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.appendFileTags(fileId, request.body));
  });

  /** 从文件移除标签。 */
  app.delete('/files/:fileId/tags', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.removeFileTags(fileId, request.body));
  });

  /** 整体替换文件标签。 */
  app.put('/files/:fileId/tags', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.replaceFileTags(fileId, request.body));
  });

  /** 修改文件备注（空备注清除）。 */
  app.patch('/files/:fileId/note', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.setFileNote(fileId, request.body));
  });

  /** 单独限定二进制解析范围，避免其他路由接收文件流。 */
  await app.register(async (uploads) => {
    uploads.addContentTypeParser('application/octet-stream', (_request, stream, done) => done(null, stream));
    uploads.post('/upload', async (request) => {
      const stream = request.body;
      const encoded = request.headers['content-type']?.split('; target=')[1];
      if (stream !== request.raw || !encoded) {
        return requestError();
      }
      let target: unknown;
      try {
        target = JSON.parse(decodeURIComponent(encoded));
      } catch {
        return requestError();
      }
      return withService(request, pool, (service) =>
        service.uploadFile(target, request.raw, Number(request.headers['content-length'])));
    });
    function requestError(): never {
      throw Object.assign(new Error('文件上传参数不合法'), { statusCode: 400 });
    }
  });

  /** 按文件标识移动，目录始终相对原件根目录。 */
  app.post('/files/:fileId/move', async (request) =>
    withService(request, pool, (service) => service.moveFile(paramsOf(request).fileId, request.body)));

  /** 重命名原件：保留文件身份，仅修改文件名并同步元数据与索引。 */
  app.patch('/files/:fileId/name', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.renameFile(fileId, request.body));
  });

  /** 永久删除在线原件、逐文件元数据与缩略图缓存。 */
  app.delete('/files/:fileId', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.deleteFile(fileId, request.body));
  });

  /** 只重排文件已有标签的先后顺序（不新增、移除或改写标签）。 */
  app.patch('/files/:fileId/tag-order', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.reorderFileTags(fileId, request.body));
  });

  /** 按标签名给文件赋标（同名复用、缺失新建）。 */
  app.post('/files/:fileId/tag-names', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.assignFileTagNames(fileId, request.body));
  });

  /** 按快捷组给文件赋标。 */
  app.post('/files/:fileId/groups', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.assignFileGroup(fileId, request.body));
  });

  /** 批量赋标，按文件返回完成、冲突或未处理。 */
  app.post('/assign', async (request) =>
    withService(request, pool, (service) => service.assignBatch(request.body)),
  );

  /** 执行条件树检索，返回分页结果与展示字段。 */
  app.post('/query', async (request) =>
    withService(request, pool, (service) => service.query(request.body)),
  );

  /** 读取受限纯文本预览；maxBytes 走查询参数。 */
  app.get('/files/:fileId/preview', async (request) => {
    const fileId = paramsOf(request).fileId;
    const query = queryOf(request);
    return withService(request, pool, (service) => service.preview(fileId, query.maxBytes));
  });

  /** 读取受限图片预览：返回原始图片字节与文件头识别出的 MIME；maxBytes 走查询参数。 */
  app.get('/files/:fileId/image', async (request, reply) => {
    const fileId = paramsOf(request).fileId;
    const query = queryOf(request);
    const image = await withService(request, pool, (service) =>
      service.previewImage(fileId, query.maxBytes),
    );
    return reply.type(image.contentType).send(image.bytes);
  });

  /** 用系统默认程序打开原件；只确认已交给系统，不返回原件绝对路径。 */
  app.post('/files/:fileId/open', async (request) => {
    const fileId = paramsOf(request).fileId;
    return withService(request, pool, (service) => service.openFile(fileId));
  });
}
