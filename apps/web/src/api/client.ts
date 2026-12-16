/**
 * TagHaven 前端统一请求客户端。
 *
 * 基址规则：
 * - 普通浏览器里没有桌面桥接，固定使用相对 `/api`，由 Vite 开发代理或同源部署转发。
 * - Electron 开发态里每次请求前向预加载桥接取一次本机后端端口，校验为纯十进制端口后
 *   使用 `http://127.0.0.1:<端口>/api`。端口为空、不是十进制端口或桥接调用失败都算
 *   「本机后端未就绪」，直接报错，不回退到相对 `/api`，避免误打 Vite 的固定代理。
 *
 * 凭据规则：客户端不设置任何全局 Authorization 或 Cookie 凭据；项目访问密钥只由
 * `withProjectToken` 附加到指定的那一次请求上。
 */
import axios, { type AxiosAdapter, type AxiosRequestConfig, type AxiosResponse } from 'axios';

/** 请求超时时间：10 秒。 */
const REQUEST_TIMEOUT = 10_000;

/** 普通浏览器与同源部署使用的相对基址。 */
const RELATIVE_API_BASE_URL = '/api';

/** 本机后端固定监听的主机；前端基址只用这个写法，避免 localhost 与 127.0.0.1 混淆。 */
const LOOPBACK_HOST = '127.0.0.1';

/** 纯十进制端口：1 到 5 位数字，不允许前导零、正负号、空白与其他进制。 */
const DECIMAL_PORT_PATTERN = /^[1-9]\d{0,4}$/;

/** 端口上限。 */
const MAX_PORT = 65535;

/** 桌面端预加载暴露的受限桥接。 */
export interface DesktopBridge {
  /** 取本机后端端口；未就绪、已退出或不可用时返回空字符串。 */
  getServerPort(): Promise<string>;
}

/** 桥接探测结果：没有桥接、桥接不符合约定、桥接可用。 */
export type BridgeProbe =
  | { kind: 'absent' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'ready'; bridge: DesktopBridge };

/** 一次请求使用的基址。 */
export type ApiBaseUrl =
  | { kind: 'relative'; baseURL: string }
  | { kind: 'absolute'; baseURL: string; port: string }
  | { kind: 'not-ready'; reason: string };

/** 本机后端未就绪时抛出的错误，页面据此区分「Electron 但后端没起来」。 */
export class ApiNotReadyError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ApiNotReadyError';
  }
}

/**
 * TagHaven 前端统一请求客户端。
 * 基址默认是相对路径 `/api`；桌面端由 `requestApi` 按次覆盖为绝对基址。
 */
export const apiClient = axios.create({
  baseURL: RELATIVE_API_BASE_URL,
  timeout: REQUEST_TIMEOUT,
  // 禁止跨域携带 Cookie 等凭据；项目访问密钥只按次附加在指定请求上。
  withCredentials: false,
});

/** 校验桥接返回的端口：必须是纯十进制端口字符串，否则返回 null。 */
export function parseServerPort(raw: unknown): string | null {
  if (typeof raw !== 'string' || !DECIMAL_PORT_PATTERN.test(raw)) {
    return null;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
    return null;
  }
  return raw;
}

/** 读全局 window；没有时返回 undefined（Node 环境与测试）。 */
function readWindow(): unknown {
  return (globalThis as { window?: unknown }).window;
}

/**
 * 探测桌面桥接是否存在、是否可用。
 * 没有 `window.tagHaven` 才是普通浏览器；存在但不符合约定时算无效，不当作浏览器处理。
 */
export function probeDesktopBridge(windowLike: unknown = readWindow()): BridgeProbe {
  if (typeof windowLike !== 'object' || windowLike === null) {
    return { kind: 'absent' };
  }
  const candidate = (windowLike as { tagHaven?: unknown }).tagHaven;
  if (candidate === undefined || candidate === null) {
    return { kind: 'absent' };
  }
  const getter = (candidate as { getServerPort?: unknown }).getServerPort;
  if (typeof getter !== 'function') {
    return { kind: 'invalid', reason: '桌面端连接接口不符合约定，无法取得本机后端端口' };
  }
  return { kind: 'ready', bridge: { getServerPort: () => getter.call(candidate) as Promise<string> } };
}

/** 桌面端后端未就绪的统一原因文案。 */
const NOT_READY_REASON = '本机后端未就绪或已退出';

/**
 * 解析这一次请求要用的基址。
 * 桌面端每次调用都重新取端口：后端意外退出后再调用会得到空串，页面按未就绪处理。
 */
export async function resolveApiBaseUrl(probe: BridgeProbe = probeDesktopBridge()): Promise<ApiBaseUrl> {
  if (probe.kind === 'absent') {
    return { kind: 'relative', baseURL: RELATIVE_API_BASE_URL };
  }
  if (probe.kind === 'invalid') {
    return { kind: 'not-ready', reason: probe.reason };
  }
  let raw: unknown;
  try {
    raw = await probe.bridge.getServerPort();
  } catch {
    return { kind: 'not-ready', reason: NOT_READY_REASON };
  }
  const port = parseServerPort(raw);
  if (port === null) {
    return { kind: 'not-ready', reason: NOT_READY_REASON };
  }
  return { kind: 'absolute', baseURL: `http://${LOOPBACK_HOST}:${port}${RELATIVE_API_BASE_URL}`, port };
}

/**
 * 按次解析基址后发出请求，复用 `apiClient` 的超时与拦截器。
 * 基址未就绪时抛 `ApiNotReadyError`，不发出请求，也不回退到相对基址。
 * 第二个参数显式传入基址，用于单元测试；不传时按当前环境现取。
 */
export async function requestApi<T>(
  config: AxiosRequestConfig,
  base?: ApiBaseUrl,
): Promise<AxiosResponse<T>> {
  const baseUrl = base ?? (await resolveApiBaseUrl());
  if (baseUrl.kind === 'not-ready') {
    throw new ApiNotReadyError(baseUrl.reason);
  }
  return apiClient.request<T>({ ...config, baseURL: baseUrl.baseURL });
}

/**
 * 给指定的一次请求附加项目访问密钥。
 * 返回新配置，不改传入对象，也不改 `apiClient` 的默认头。
 */
export function withProjectToken<T extends AxiosRequestConfig>(config: T, token: string): T {
  if (token.trim() === '') {
    throw new Error('项目访问密钥为空');
  }
  return {
    ...config,
    headers: { ...config.headers, Authorization: `Bearer ${token}` },
  };
}

/** 测试用：取得当前默认适配器，便于替换后还原。 */
export function getDefaultAdapter(): AxiosAdapter | AxiosAdapter[] | undefined {
  const adapter = apiClient.defaults.adapter;
  if (typeof adapter === 'function') {
    return adapter;
  }
  return Array.isArray(adapter) ? (adapter as AxiosAdapter[]) : undefined;
}
