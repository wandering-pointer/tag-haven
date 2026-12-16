/**
 * 项目路由的访问边界：显式配置的项目访问密钥（Bearer）与业务路由就绪状态校验。
 * 密钥只从入口的环境变量读取后注入，不写日志、不进入响应。
 */
import type { FastifyInstance } from 'fastify';
import { errorBody, HTTP_STATUS } from './local-boundary.js';

/** 项目访问密钥的最小长度 */
export const MIN_PROJECT_TOKEN_LENGTH = 16;

/** 项目访问密钥允许的可见 ASCII 字符（不含空白） */
const PROJECT_TOKEN_PATTERN = /^[\x21-\x7e]+$/;

/** Authorization 头的前缀 */
const BEARER_PREFIX = 'Bearer ';

/** 编码器：把字符串转为 UTF-8 字节，用于常量时间比较 */
const TEXT_ENCODER = new TextEncoder();

/** 判断密钥是否满足显式配置要求：长度足够且仅含可见 ASCII 字符 */
export function isValidProjectToken(token: string | null | undefined): token is string {
  return (
    typeof token === 'string' &&
    token.length >= MIN_PROJECT_TOKEN_LENGTH &&
    PROJECT_TOKEN_PATTERN.test(token)
  );
}

/** 常量时间比较两个字符串，避免根据耗时推断密钥 */
function safeEqual(left: string, right: string): boolean {
  const a = TEXT_ENCODER.encode(left);
  const b = TEXT_ENCODER.encode(right);
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

/** 校验 Authorization 头是否为合法的 Bearer 密钥 */
export function isAuthorizedProjectRequest(header: string | undefined, token: string): boolean {
  if (!header || !header.startsWith(BEARER_PREFIX)) return false;
  const candidate = header.slice(BEARER_PREFIX.length);
  if (candidate.length === 0 || /\s/.test(candidate)) return false;
  return safeEqual(candidate, token);
}

/** 项目路由访问守卫的依赖 */
export interface ProjectGuard {
  /** 业务路由与项目根、密钥是否都已就绪 */
  ready: boolean;
  /** 有效的项目访问密钥；未就绪时可为 null */
  token: string | null;
}

/**
 * 在根实例上注册项目前缀守卫：未就绪返回 503，密钥缺失或不匹配返回 401。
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
    if (!guard.ready || !guard.token) {
      return reply
        .status(HTTP_STATUS.serviceUnavailable)
        .send(
          errorBody(
            HTTP_STATUS.serviceUnavailable,
            '项目服务未就绪，请先配置项目根目录与访问密钥',
          ),
        );
    }
    if (!isAuthorizedProjectRequest(request.headers.authorization, guard.token)) {
      return reply
        .status(HTTP_STATUS.unauthorized)
        .send(errorBody(HTTP_STATUS.unauthorized, '访问密钥无效'));
    }
    return undefined;
  });
}
