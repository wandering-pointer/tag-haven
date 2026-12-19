/**
 * 系统默认程序打开文件的前端回归：请求方法、路径与项目请求头，
 * 成功反馈、失败原因展示、项目根不进 URL，以及切换会话后迟到的响应不再写反馈。
 *
 * 这里只测前端：用假适配器驱动 `useWorkspaceReal` 与 `api/project.ts`；
 * 后端路由、安全路径核对与系统打开命令由服务端测试覆盖。
 *
 * 边界：不挂载 Vue 组件，不真正调起系统外部程序；真实窗口中的打开按钮与文件关联
 * 仍需在目标系统手工确认。本文件不替代它们。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/open-file.test.ts`。
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { apiClient } from '../src/api/client';
import { useWorkspaceReal, type RealWorkspace } from '../src/workspace/useWorkspaceReal';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 测试用项目根（占位绝对路径，不是真实目录）。 */
const ROOT = 'C:\\Projects\\open-file-project';

/** 项目标识。 */
const PROJECT_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 文件标识。 */
const FILE_ID = 'b-file-1';

/** 状态接口路径。 */
const STATE_PATH = '/project/state';

/** 查询接口路径。 */
const QUERY_PATH = '/project/query';

/** 打开接口路径。 */
const OPEN_PATH = `/project/files/${FILE_ID}/open`;

/** 等待若干次异步队列落地。 */
async function settle(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

/** 一次被记录的请求。 */
interface RecordedRequest {
  /** 大写方法。 */
  method: string;
  /** 请求路径。 */
  url: string;
  /** 请求头。 */
  headers: Record<string, unknown>;
  /** 请求体。 */
  data: unknown;
  /** 请求配置。 */
  config: InternalAxiosRequestConfig;
}

/** 假后端的可调开关。 */
interface FakeBackend {
  /** 记录到的请求。 */
  requests: RecordedRequest[];
  /** 下一次打开接口的响应。 */
  openReply: { status: number; body: unknown };
  /** 是否先挂起打开接口，等测试手动放行。 */
  holdOpen: boolean;
  /** 放行挂起的打开请求；没有挂起时为 null。 */
  finishHeld: ((status: number, body: unknown) => void) | null;
}

/** 构造 axios 响应结果。 */
function resultOf(
  config: InternalAxiosRequestConfig,
  status: number,
  data: unknown,
) {
  return { data, status, statusText: '', headers: {}, config };
}

/** 构造非 2xx 的 axios 错误。 */
function axiosErrorOf(
  config: InternalAxiosRequestConfig,
  status: number,
  data: unknown,
): Error {
  const error = new Error(`请求失败，状态码 ${status}`) as Error & {
    isAxiosError: boolean;
    response: unknown;
    config: unknown;
  };
  error.isAxiosError = true;
  error.response = resultOf(config, status, data);
  error.config = config;
  return error;
}

/** 构造一份项目清单。 */
function manifestOf() {
  return {
    formatVersion: 2,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    name: '项目',
    tags: [],
    groups: [],
  };
}

/** 构造逐文件视图。 */
function fileOf() {
  return {
    formatVersion: 2,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    fileId: FILE_ID,
    relativePath: '报告.txt',
    tags: [],
    present: true,
  };
}

/** 构造查询项。 */
function itemOf() {
  return {
    fileId: FILE_ID,
    relativePath: '报告.txt',
    fileName: '报告.txt',
    directory: '',
    updatedAt: '2025-01-01T00:00:00Z',
    revision: 1,
    sizeBytes: '10',
    modifiedAt: '2025-01-01T00:00:00Z',
    present: true,
    previewable: true,
    tags: [],
  };
}

/** 构造已就绪的项目状态。 */
function stateOf() {
  return {
    status: 'ready',
    indexReady: true,
    indexGeneration: 1,
    manifest: manifestOf(),
    files: [fileOf()],
    missingIds: [],
    spaces: [{ path: '', parentPath: null, name: '项目' }],
  };
}

/** 构造查询响应。 */
function pageOf() {
  return {
    projectId: PROJECT_ID,
    indexGeneration: 1,
    queryFingerprint: 'f',
    items: [itemOf()],
    total: 1,
    limit: 50,
    nextAnchor: null,
  };
}

/** 装上假适配器。 */
function installFakeBackend(): FakeBackend {
  const requests: RecordedRequest[] = [];
  const backend: FakeBackend = {
    requests,
    openReply: { status: 200, body: { opened: true } },
    holdOpen: false,
    finishHeld: null,
  };
  const adapter: AxiosAdapter = (config: InternalAxiosRequestConfig) => {
    const method = (config.method ?? 'get').toUpperCase();
    const url = config.url ?? '';
    requests.push({
      method,
      url,
      headers: { ...(config.headers as unknown as Record<string, unknown>) },
      data: config.data,
      config,
    });
    if (method === 'GET' && url === STATE_PATH) {
      return Promise.resolve(resultOf(config, 200, stateOf()));
    }
    if (method === 'POST' && url === QUERY_PATH) {
      return Promise.resolve(resultOf(config, 200, pageOf()));
    }
    if (method === 'POST' && url === OPEN_PATH) {
      if (backend.holdOpen) {
        return new Promise((resolve, reject) => {
          backend.finishHeld = (status, body) => {
            backend.finishHeld = null;
            if (status >= 200 && status < 300) {
              resolve(resultOf(config, status, body));
            } else {
              reject(axiosErrorOf(config, status, body));
            }
          };
        });
      }
      const { status, body } = backend.openReply;
      if (status >= 200 && status < 300) {
        return Promise.resolve(resultOf(config, status, body));
      }
      return Promise.reject(axiosErrorOf(config, status, body));
    }
    return Promise.reject(new Error(`未预期的请求：${method} ${url}`));
  };
  apiClient.defaults.adapter = adapter;
  return backend;
}

/** 连接一个含单个文件的真实项目。 */
async function connectReal(): Promise<RealWorkspace> {
  const real = useWorkspaceReal();
  await real.connect(ROOT);
  await settle();
  assert.equal(real.phase.value, 'ready', real.failure.value);
  real.setActiveFile(FILE_ID);
  return real;
}

/** 从请求头里按名称不区分大小写取值。 */
function headerOf(headers: Record<string, unknown>, name: string): unknown {
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

const originalAdapter = apiClient.defaults.adapter;

afterEach(() => {
  apiClient.defaults.adapter = originalAdapter;
});

describe('系统默认程序打开：前端请求与反馈', () => {
  it('以 POST 打开接口发送文件标识，项目根只放请求头且不进 URL', async () => {
    const backend = installFakeBackend();
    const real = await connectReal();

    const ok = await real.openFile(FILE_ID);
    assert.equal(ok, true, real.feedback.value?.message);

    const request = backend.requests.find((item) => item.url === OPEN_PATH);
    assert.ok(request, '应发出打开请求');
    assert.equal(request.method, 'POST');
    assert.equal(request.url, OPEN_PATH);
    assert.equal(request.data, '{}', '发送空 JSON 对象，避免被当成表单类型');
    assert.equal(headerOf(request.headers, 'x-taghaven-client'), '1');
    assert.equal(headerOf(request.headers, 'x-taghaven-root'), encodeURIComponent(ROOT));
    assert.equal(
      request.url.includes(ROOT) || request.url.includes(encodeURIComponent(ROOT)),
      false,
      '项目根不得出现在 URL 里',
    );
    assert.equal(real.feedback.value?.ok, true);
    assert.match(real.feedback.value?.message ?? '', /系统默认程序/);
  });

  it('服务端拒绝时保留中文原因，并保持项目连接', async () => {
    const backend = installFakeBackend();
    const real = await connectReal();
    backend.openReply = {
      status: 409,
      body: { statusCode: 409, message: '无法用系统默认程序打开这个文件' },
    };

    const ok = await real.openFile(FILE_ID);
    assert.equal(ok, false);
    assert.equal(real.feedback.value?.ok, false);
    assert.equal(real.feedback.value?.message, '无法用系统默认程序打开这个文件');
    assert.equal(real.phase.value, 'ready');
    assert.equal(real.rows.value.length, 1);
  });

  it('连接断开或切换会话后，迟到的成功响应不覆盖当前反馈', async () => {
    const backend = installFakeBackend();
    const real = await connectReal();
    backend.holdOpen = true;

    const pending = real.openFile(FILE_ID);
    await settle(2);
    assert.ok(backend.finishHeld, '打开请求应在途');

    real.resetSession();
    backend.finishHeld?.(200, { opened: true });
    assert.equal(await pending, false);
    assert.equal(real.feedback.value, null, '旧会话的反馈不得写回');
  });
});
