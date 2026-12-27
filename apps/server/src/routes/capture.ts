/** 本机设置与插件入口分开。插件只能选择当前会话已授权的相对目录。 */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { CAPTURE_ORIGIN, SAVE_URL, TARGETS_URL } from '../middleware/local-boundary.js';
import { hasProjectClientHeader, PROJECT_CLIENT_HEADER } from '../middleware/project-auth.js';
import { CaptureStore, captureKey, type CaptureSettings, type ResidentProject } from '../repositories/capture-settings.js';
import { detectImageContentType, MAX_IMAGE_PREVIEW_MAX_BYTES } from '../services/preview.js';
import { ProjectService } from '../services/project.js';
import type { ProjectServicePool } from './project.js';

/** 文件后缀由内容决定，拒绝页面提供的文件名。 */
const EXTENSIONS = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/bmp': 'bmp', 'image/avif': 'avif', 'image/x-icon': 'ico',
};

/** 采集业务错误交给统一处理器。 */
function reject(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

/** 可选的文件标签和备注随图片一起校验并提交。 */
function parseTarget(request: FastifyRequest) {
  const raw = request.headers['x-taghaven-capture'];
  if (typeof raw !== 'string') reject(400, '缺少采集信息');
  let input;
  try {
    input = JSON.parse(decodeURIComponent(raw));
  } catch {
    reject(400, '采集信息格式无效');
  }
  const { token, directory, tags = [], note } = input ?? {};
  if (typeof token !== 'string' || typeof directory !== 'string' ||
    !Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string') ||
    (note !== undefined && typeof note !== 'string')) reject(400, '采集信息无效');
  return { token, directory, tags, ...(note === undefined ? {} : { note }) };
}

/** 页面只能更改当前项目的常驻授权，首页可以撤销失效项目。 */
interface SettingsInput {
  token: string;
  enabled: boolean;
  paths: string[];
  resident?: boolean;
  revokeId?: string;
}

/** 插件侧以独立令牌标识项目，不接收项目根路径。 */
interface Destination {
  token: string;
  name: string;
  paths: string[];
  resident?: ResidentProject;
}

/** 所有常驻项目使用已授权目录快照，列菜单时不占锁或访问离线磁盘。 */
function residentTargets(config: CaptureSettings, activeRoot?: string): Destination[] {
  return config.residents.filter((item) => item.root !== activeRoot).map((resident) => ({
    token: resident.id + '/' + config.revision,
    name: resident.name,
    paths: config.projects[captureKey(resident.root, resident.projectId)] ?? [],
    resident,
  }));
}

/** 设置、枚举和保存共用项目队列，避免授权检查与文件提交之间发生切换。 */
export function registerCaptureRoutes(
  app: FastifyInstance, directory: string, pool: ProjectServicePool<ProjectService>, desktop = false,
): void {
  const store = new CaptureStore(directory);
  const sessions = new WeakMap<ProjectService, string>();

  /** 配置变化使旧菜单失效。普通项目另绑定会话，常驻项目可跨会话使用。 */
  function access(request: FastifyRequest, settings: boolean) {
    return pool.inspectActive(async (active) => {
      const config = await store.read();
      const service = active?.service;
      const project = service?.captureContext();
      const key = active && project ? captureKey(active.key, project.projectId) : '';
      if (service && project && !sessions.has(service)) sessions.set(service, randomUUID());
      const session = service && project ? sessions.get(service) : '';
      const directories = project?.directories ?? [];
      const selected = new Set(config.projects[key] ?? []);
      const token = () => session + '/' + config.revision;
      const resident = () => config.residents.find((item) =>
        captureKey(item.root, item.projectId) === key);
      if (settings) {
        if (request.method === 'PUT') {
          const input = request.body as SettingsInput;
          if (input?.token !== token()) reject(409, '项目或设置已变化，请重新打开设置');
          const allowed = new Set(directories);
          if (typeof input.enabled !== 'boolean' || !Array.isArray(input.paths) ||
            input.paths.some((path) => !allowed.has(path)) ||
            (input.resident !== undefined && typeof input.resident !== 'boolean') ||
            (input.resident && !project)) reject(400, '保存位置无效');
          config.enabled = input.enabled;
          if (input.revokeId) {
            config.residents = config.residents.filter((item) => item.id !== input.revokeId);
          }
          if (active && project) {
            selected.clear();
            for (const path of input.paths) selected.add(path);
            config.projects[key] = [...selected];
            if (input.resident !== undefined) {
              const id = resident()?.id ?? randomUUID();
              config.residents = config.residents.filter((item) => item.root !== active.key);
              if (input.resident) config.residents.push({
                id, root: active.key, projectId: project.projectId, name: project.name,
              });
            }
          }
          if (desktop) config.desktopPort = request.raw.socket.localPort;
          await store.save(config);
        }
        return {
          token: token(), enabled: config.enabled, port: request.raw.socket.localPort,
          name: project?.name, directories, paths: directories.filter((path) => selected.has(path)),
          resident: Boolean(resident()),
          others: config.residents.filter((item) => item !== resident())
            .map(({ id, name }) => ({ id, name })),
        };
      }

      if (!config.enabled) reject(403, '浏览器图片保存已关闭');
      const targets = residentTargets(config, active?.key);
      if (project) targets.unshift({
        token: (resident()?.id ?? session) + '/' + config.revision,
        name: project.name,
        paths: directories.filter((path) => selected.has(path)),
      });
      if (!targets.length) reject(409, '请先打开项目或设置常驻项目');
      if (request.url === TARGETS_URL) {
        const projects = targets.map(({ token, name, paths }) => ({ token, name, paths }));
        return { ...projects[0], projects };
      }

      const target = parseTarget(request);
      const destination = targets.find((item) => item.token === target.token);
      if (!destination?.paths.includes(target.directory)) reject(403, '保存位置已失效');
      const bytes = request.body;
      if (!Buffer.isBuffer(bytes)) reject(415, '需要上传图片');
      const type = detectImageContentType(bytes);
      if (!type) reject(415, '不支持的图片格式');
      const name = randomUUID() + '.' + EXTENSIONS[type];
      const metadata = {
        tags: target.tags, ...(target.note === undefined ? {} : { note: target.note }),
      };
      // 独立服务不替换前台会话，失败也必须释放后台项目的数据库和写锁。
      const background = destination.resident;
      if (background) {
        const temporary = new ProjectService({ root: background.root });
        try {
          await temporary.openForCapture(background.projectId);
          await temporary.captureImage(target.directory, name, bytes, metadata);
        } finally {
          await temporary.close();
        }
      } else {
        if (!service) reject(409, '项目已关闭');
        await service.captureImage(target.directory, name, bytes, metadata);
      }
      return { name };
    });
  }

  app.route({
    method: ['GET', 'PUT'], url: '/api/capture/settings',
    handler: async (request) => {
      if (!hasProjectClientHeader(request.headers[PROJECT_CLIENT_HEADER])) {
        reject(403, '仅允许本机客户端配置插件');
      }
      return access(request, true);
    },
  });
  app.register(async (plugin) => {
    plugin.addHook('onRequest', async (request) => {
      if (request.headers.origin !== CAPTURE_ORIGIN) reject(403, '仅允许指定浏览器插件访问');
    });
    plugin.addContentTypeParser('application/octet-stream', { parseAs: 'buffer',
      bodyLimit: MAX_IMAGE_PREVIEW_MAX_BYTES }, (_request, bytes, done) => done(null, bytes));
    plugin.post(TARGETS_URL, async (request) => access(request, false));
    plugin.post(SAVE_URL, { bodyLimit: MAX_IMAGE_PREVIEW_MAX_BYTES },
      async (request) => access(request, false));
  });
}
