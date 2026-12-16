/**
 * 项目业务路由插件：在 /api/project 前缀下注册相对路径，供 app.ts 统一挂载。
 *
 * 只做请求参数收集与响应整理，不直接访问磁盘或数据库：全部业务编排交给 ProjectService。
 * 错误（ProjectError、TagOperationError、PreviewError、SearchError 等均带 statusCode 与中文消息）
 * 交给 app 的统一错误处理转换为响应；未预期异常只返回统一的 500 文案。
 */
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';

import { ProjectService, type ProjectServiceLogger } from '../services/project.js';

/** 路由插件注册所需的依赖。 */
export interface ProjectRouteDeps {
  /** 注入的 Prisma Client。 */
  prisma: PrismaClient;
  /** 服务端显式配置的项目根目录。 */
  root: string;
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

/**
 * 注册项目业务路由。必须在已带 /api/project 前缀的子实例上调用；
 * 密钥、Host 与来源校验由应用在更外层完成。
 */
export async function registerProjectRoutes(
  app: FastifyInstance,
  deps: ProjectRouteDeps,
): Promise<void> {
  const service = new ProjectService({
    prisma: deps.prisma,
    root: deps.root,
    logger: createLogger(app),
  });

  // 应用关闭时关闭项目、释放写锁；失败不阻断关闭流程。
  app.addHook('onClose', async () => {
    await service.close();
  });

  /** 读取项目状态：未初始化与已初始化分别返回不同 status。 */
  app.get('/state', async () => service.getState());

  /** 显式初始化空项目。 */
  app.post('/initialize', async (request) => service.initialize(request.body));

  /** 重新扫描原件并同步索引。 */
  app.post('/refresh', async () => service.refresh());

  /** 列出未纳管原件与缺失文件标识。 */
  app.get('/candidates', async () => service.getCandidates());

  /** 显式确认纳管原件。 */
  app.post('/adopt', async (request) => service.adopt(request.body));

  /** 外部移动原件后显式重新绑定文件身份，返回完整最新项目状态。 */
  app.post('/rebind', async (request) => service.rebind(request.body));

  /** 按当前 JSON 事实重建关系投影。 */
  app.post('/rebuild-index', async () => service.rebuildIndex());

  /** 新增标签。 */
  app.post('/tags', async (request) => service.createTag(request.body));

  /** 修改标签名称。 */
  app.patch('/tags/:tagId', async (request) => {
    const tagId = paramsOf(request).tagId;
    return service.renameTag(tagId, request.body);
  });

  /** 停用标签并移出所有快捷组。 */
  app.post('/tags/:tagId/retire', async (request) => {
    const tagId = paramsOf(request).tagId;
    return service.retireTag(tagId, request.body);
  });

  /** 新增快捷组。 */
  app.post('/groups', async (request) => service.createGroup(request.body));

  /** 重排全部快捷组；固定路径必须先于带参数的组路由注册。 */
  app.put('/groups/order', async (request) => service.reorderGroups(request.body));

  /** 修改快捷组名称。 */
  app.patch('/groups/:groupId', async (request) => {
    const groupId = paramsOf(request).groupId;
    return service.renameGroup(groupId, request.body);
  });

  /** 替换快捷组成员并保持组内顺序。 */
  app.put('/groups/:groupId/tags', async (request) => {
    const groupId = paramsOf(request).groupId;
    return service.setGroupTags(groupId, request.body);
  });

  /** 删除快捷组。 */
  app.delete('/groups/:groupId', async (request) => {
    const groupId = paramsOf(request).groupId;
    return service.deleteGroup(groupId, request.body);
  });

  /** 向文件追加标签。 */
  app.post('/files/:fileId/tags', async (request) => {
    const fileId = paramsOf(request).fileId;
    return service.appendFileTags(fileId, request.body);
  });

  /** 从文件移除标签。 */
  app.delete('/files/:fileId/tags', async (request) => {
    const fileId = paramsOf(request).fileId;
    return service.removeFileTags(fileId, request.body);
  });

  /** 整体替换文件标签。 */
  app.put('/files/:fileId/tags', async (request) => {
    const fileId = paramsOf(request).fileId;
    return service.replaceFileTags(fileId, request.body);
  });

  /** 按标签名给文件赋标（同名复用、缺失新建）。 */
  app.post('/files/:fileId/tag-names', async (request) => {
    const fileId = paramsOf(request).fileId;
    return service.assignFileTagNames(fileId, request.body);
  });

  /** 按快捷组给文件赋标。 */
  app.post('/files/:fileId/groups', async (request) => {
    const fileId = paramsOf(request).fileId;
    return service.assignFileGroup(fileId, request.body);
  });

  /** 批量赋标，按文件返回完成、冲突或未处理。 */
  app.post('/assign', async (request) => service.assignBatch(request.body));

  /** 执行条件树检索，返回分页结果与展示字段。 */
  app.post('/query', async (request) => service.query(request.body));

  /** 读取受限纯文本预览；maxBytes 走查询参数。 */
  app.get('/files/:fileId/preview', async (request) => {
    const fileId = paramsOf(request).fileId;
    const query = queryOf(request);
    return service.preview(fileId, query.maxBytes);
  });

  /** 读取受限图片预览：返回原始图片字节与文件头识别出的 MIME；maxBytes 走查询参数。 */
  app.get('/files/:fileId/image', async (request, reply) => {
    const fileId = paramsOf(request).fileId;
    const query = queryOf(request);
    const image = await service.previewImage(fileId, query.maxBytes);
    return reply.type(image.contentType).send(image.bytes);
  });
}
