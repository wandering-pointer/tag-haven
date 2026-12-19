/**
 * 项目路由的访问边界：固定的本机客户端标识与按请求选择项目根目录。
 * 免密模式不再校验启动密钥；项目接口只接受本机回环且带固定客户端请求头的访问，
 * 根目录由请求头或启动配置提供，不写日志、不进入错误响应，避免泄漏绝对路径。
 */
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { errorBody, HTTP_STATUS } from './local-boundary.js';

/** 项目请求必须携带的客户端标识头 */
export const PROJECT_CLIENT_HEADER = 'x-taghaven-client';

/** 客户端标识头的固定值 */
export const PROJECT_CLIENT_HEADER_VALUE = '1';

/** 可选的请求项目根目录头；值为 encodeURIComponent 后的绝对路径 */
export const PROJECT_ROOT_HEADER = 'x-taghaven-root';

/** 已解析的项目根目录缓存：按请求对象保存，不挂到可序列化的请求属性上 */
const resolvedRequestRoots = new WeakMap<object, string>();

/**
 * 判断 Windows 绝对路径是否可用：只接受带盘符的绝对路径或 UNC 路径，
 * 拒绝无盘符的根相对路径（如 `\foo`）与 `\\?\`、`\\.\` 设备命名空间路径。
 */
function isUsableWindowsRoot(root: string): boolean {
  if (!path.win32.isAbsolute(root)) return false;
  if (/^[A-Za-z]:[\\/]/.test(root)) return true;
  return /^\\\\[^\\/?.][^\\/]*\\[^\\/]+/.test(root);
}

/**
 * 判断项目根目录配置是否可用：按本机规则必须是绝对路径。
 * Windows 下拒绝根相对路径与设备路径；POSIX 下不接受 Windows 盘符或 UNC 写法。
 */
export function isUsableProjectRoot(root: string | null | undefined): root is string {
  if (typeof root !== 'string') return false;
  const trimmed = root.trim();
  if (trimmed === '') return false;
  if (process.platform === 'win32') {
    return isUsableWindowsRoot(trimmed);
  }
  return path.posix.isAbsolute(trimmed);
}

/** 项目根解析结果：可用根、未提供根或请求头无效 */
export type ProjectRootResolution =
  | { kind: 'root'; root: string }
  | { kind: 'missing' }
  | { kind: 'invalid' };

/**
 * 解析项目根请求头。省略或空串使用默认根；显式值必须是一次
 * encodeURIComponent 编码后的绝对路径。解析失败不返回任何路径片段。
 */
export function resolveProjectRootHeader(
  rawHeader: string | string[] | undefined,
  defaultRoot: string | null,
): ProjectRootResolution {
  if (rawHeader === undefined || rawHeader === '') {
    if (isUsableProjectRoot(defaultRoot)) {
      return { kind: 'root', root: defaultRoot.trim() };
    }
    return { kind: 'missing' };
  }
  // 重复或非法形态的请求头直接拒绝，不尝试拼接
  if (typeof rawHeader !== 'string' || rawHeader.length === 0) {
    return { kind: 'invalid' };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawHeader);
  } catch {
    return { kind: 'invalid' };
  }
  if (/[\u0000-\u001f]/.test(decoded)) {
    return { kind: 'invalid' };
  }
  const trimmed = decoded.trim();
  if (!isUsableProjectRoot(trimmed)) {
    return { kind: 'invalid' };
  }
  return { kind: 'root', root: trimmed };
}

/** 校验项目客户端标识头：必须是固定值 1，重复头与其它值一律拒绝 */
export function hasProjectClientHeader(
  rawHeader: string | string[] | undefined,
): boolean {
  return rawHeader === PROJECT_CLIENT_HEADER_VALUE;
}

/** 读取本次请求经守卫解析出的项目根目录；未解析时为 null */
export function getRequestProjectRoot(request: object): string | null {
  return resolvedRequestRoots.get(request) ?? null;
}

/** 项目路由守卫的依赖 */
export interface ProjectGuard {
  /** 项目路由是否已接入业务回调 */
  ready: boolean;
  /** 启动配置的默认项目根目录；未配置时为 null */
  defaultRoot: string | null;
}

/**
 * 在根实例上注册项目前缀守卫：未接入路由返回 503，缺少客户端标识返回 403，
 * 根目录无效返回 400，没有可用根目录返回 503。通过后把解析出的根目录绑定到请求上。
 * 通过路径前缀匹配，因此即使尚未注册任何业务路由也能给出稳定状态码。
 */
export function registerProjectGuard(
  app: FastifyInstance,
  guard: ProjectGuard,
  prefix: string,
): void {
  app.addHook('onRequest', async (request, reply) => {
    const rawPath = request.url.split('?')[0];
    let path: string;
    try {
      // 路由匹配会解码路径，守卫必须按同样的解码结果判断，避免 %70 之类绕过前缀
      path = decodeURIComponent(rawPath);
    } catch {
      return reply
        .status(HTTP_STATUS.badRequest)
        .send(errorBody(HTTP_STATUS.badRequest, '请求路径编码无效'));
    }
    if (path !== prefix && !path.startsWith(`${prefix}/`)) return undefined;
    // 跨域预检交给 CORS 处理，且已由本机边界限制为可信回环来源
    if (request.method === 'OPTIONS') return undefined;
    if (!guard.ready) {
      return reply
        .status(HTTP_STATUS.serviceUnavailable)
        .send(errorBody(HTTP_STATUS.serviceUnavailable, '项目服务未就绪'));
    }
    if (!hasProjectClientHeader(request.headers[PROJECT_CLIENT_HEADER])) {
      return reply
        .status(HTTP_STATUS.forbidden)
        .send(errorBody(HTTP_STATUS.forbidden, '仅允许本机客户端访问项目接口'));
    }
    const resolution = resolveProjectRootHeader(
      request.headers[PROJECT_ROOT_HEADER],
      guard.defaultRoot,
    );
    if (resolution.kind === 'invalid') {
      return reply
        .status(HTTP_STATUS.badRequest)
        .send(errorBody(HTTP_STATUS.badRequest, '项目目录参数无效'));
    }
    if (resolution.kind === 'missing') {
      return reply
        .status(HTTP_STATUS.serviceUnavailable)
        .send(
          errorBody(
            HTTP_STATUS.serviceUnavailable,
            '项目服务未就绪，请先选择项目目录或配置默认项目根目录',
          ),
        );
    }
    resolvedRequestRoots.set(request, resolution.root);
    return undefined;
  });
}
