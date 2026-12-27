/**
 * 本机请求边界：只允许回环对端、回环 Host 与受信任回环来源，并附加基础安全响应头。
 * 来源必须命中显式配置的可信来源列表，不能放行任意回环端口上的页面。
 * 该边界先于 CORS 与业务路由执行，是项目接口对外的第一道限制。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** 常用 HTTP 状态码 */
export const HTTP_STATUS = {
  badRequest: 400,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  internalError: 500,
  serviceUnavailable: 503,
} as const;

/** 错误响应的统一形状 */
export interface ErrorBody {
  statusCode: number;
  message: string;
}

/** 创建错误响应体 */
export function errorBody(statusCode: number, message: string): ErrorBody {
  return { statusCode, message };
}

/** 本机回环主机名 */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** 允许的 Sec-Fetch-Site 取值：跨站请求一律拒绝 */
const ALLOWED_FETCH_SITE = new Set(['none', 'same-origin', 'same-site']);

/** 主机名与端口分隔校验：仅允许形如 `:3000` 的端口后缀 */
const PORT_SUFFIX_PATTERN = /^:\d{1,5}$/;

/** 默认可信来源：Vite 开发页面（127.0.0.1 与 localhost 两种写法，端口固定 5173） */
export const DEFAULT_TRUSTED_ORIGINS: readonly string[] = [
  'http://127.0.0.1:5173',
  'http://localhost:5173',
];

/** 判断主机名是否为回环 IPv4 字面量（127.0.0.0/8） */
function isLoopbackIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4) return false;
  if (!parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false;
  return parts[0] === '127';
}

/** 判断主机名是否为回环 IP 字面量（127.0.0.0/8 或 ::1） */
export function isLoopbackIp(hostname: string): boolean {
  if (hostname === '[::1]' || hostname === '::1') return true;
  return isLoopbackIpv4(hostname);
}

/** 判断主机名是否属于本机回环（localhost 或回环地址字面量） */
export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(lower)) return true;
  return isLoopbackIp(lower);
}

/** 判断 TCP 对端地址是否为回环地址；仅接受纯回环写法 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return isLoopbackIp(normalized);
}

/** 判断 Host 请求头是否只指向本机回环（可带端口） */
export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  if (/[\s/@\\]/.test(hostHeader)) return false;
  const lower = hostHeader.toLowerCase();
  if (lower.startsWith('[')) {
    const close = lower.indexOf(']');
    if (close < 0) return false;
    const hostname = lower.slice(0, close + 1);
    const rest = lower.slice(close + 1);
    if (rest !== '' && !PORT_SUFFIX_PATTERN.test(rest)) return false;
    return isLoopbackHostname(hostname);
  }
  const parts = lower.split(':');
  if (parts.length > 2) return false;
  const [hostname, port] = parts;
  if (hostname === '') return false;
  if (parts.length === 2 && !PORT_SUFFIX_PATTERN.test(`:${port}`)) return false;
  return isLoopbackHostname(hostname);
}

/** 判断 Origin 请求头是否为本机回环来源（仅 http/https，且不带用户信息） */
export function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username !== '' || url.password !== '') return false;
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

/**
 * 规范化可信来源列表：只保留回环 http/https 来源，按 URL.origin 归一。
 * 非法或非回环条目被忽略，避免配置失误放大放行范围。
 */
export function normalizeTrustedOrigins(origins: readonly string[] | undefined): string[] {
  const result: string[] = [];
  if (origins === undefined) {
    return [...DEFAULT_TRUSTED_ORIGINS];
  }
  for (const raw of origins) {
    const trimmed = raw.trim();
    if (trimmed === '' || !isLoopbackOrigin(trimmed)) continue;
    const origin = new URL(trimmed).origin;
    if (!result.includes(origin)) {
      result.push(origin);
    }
  }
  return result;
}

/** 判断 Origin 是否在可信来源列表中；不在列表中的回环来源同样拒绝 */
export function isTrustedOrigin(
  origin: string | undefined,
  trustedOrigins: readonly string[] = DEFAULT_TRUSTED_ORIGINS,
): boolean {
  if (!origin || !isLoopbackOrigin(origin)) return false;
  let normalized: string;
  try {
    normalized = new URL(origin).origin;
  } catch {
    return false;
  }
  return trustedOrigins.some((trusted) => trusted === normalized);
}

/** 固定扩展公钥对应的来源，仅匹配插件的两个写请求。 */
export const CAPTURE_ORIGIN = 'chrome-extension://mjbalamonbjmpdmecdcdjghpapoaidnj';
export const TARGETS_URL = '/api/capture/targets';
export const SAVE_URL = '/api/capture/save';

/** 判断请求是否满足本机边界；通过时返回 null，否则返回中文拒绝原因 */
export function checkLocalBoundary(
  request: FastifyRequest,
  trustedOrigins: readonly string[] = DEFAULT_TRUSTED_ORIGINS,
): string | null {
  const remoteAddress = request.raw.socket.remoteAddress;
  if (!isLoopbackAddress(remoteAddress)) {
    return '仅允许本机访问服务';
  }
  if (!isLoopbackHostHeader(request.headers.host)) {
    return '请求的 Host 不被允许';
  }
  if (request.method === 'POST' && request.headers.origin === CAPTURE_ORIGIN &&
    (request.url === TARGETS_URL || request.url === SAVE_URL)) return null;
  const fetchSite = request.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && !ALLOWED_FETCH_SITE.has(fetchSite.toLowerCase())) {
    return '不允许跨站请求';
  }
  const origin = request.headers.origin;
  // 不带 Origin 的请求来自同源页面或本机工具；带 Origin 时必须命中显式可信来源
  if (origin !== undefined && !isTrustedOrigin(origin, trustedOrigins)) {
    return '请求来源不被允许';
  }
  return null;
}

/** 基础安全响应头：禁止嗅探类型、禁止嵌入与缓存接口响应 */
function applySafetyHeaders(reply: FastifyReply): void {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Cache-Control', 'no-store');
}

/** 注册本机边界钩子：校验失败返回 403 中文错误；通过后附加安全响应头 */
export function registerLocalBoundary(
  app: FastifyInstance,
  trustedOrigins: readonly string[] = DEFAULT_TRUSTED_ORIGINS,
): void {
  app.addHook('onRequest', async (request, reply) => {
    const violation = checkLocalBoundary(request, trustedOrigins);
    if (violation !== null) {
      applySafetyHeaders(reply);
      return reply
        .status(HTTP_STATUS.forbidden)
        .send(errorBody(HTTP_STATUS.forbidden, violation));
    }
    applySafetyHeaders(reply);
    return undefined;
  });
}
