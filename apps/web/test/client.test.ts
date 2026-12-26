/**
 * 前端请求客户端的桌面连接与免密项目请求契约测试。
 *
 * 覆盖范围：桥接探测、端口校验、基址解析、基址未就绪时不回退、请求按次换基址、
 * 项目请求固定客户端标识头、可选根目录头的编码与省略规则、目录选择桥接的返回值校验，
 * 以及项目请求头只随指定请求发送且不进入客户端默认配置。
 *
 * 边界：这里不启动真实后端，也不验证桌面壳的 IPC 实现；后端契约本身由服务端测试覆盖。
 * 真实窗口里的连通性与界面提示仍需手工或端到端测试，本文件不替代它们。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/client.test.ts`。
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import {
  ApiNotReadyError,
  PROJECT_CLIENT_HEADER,
  PROJECT_CLIENT_HEADER_VALUE,
  PROJECT_ROOT_HEADER,
  apiClient,
  parseServerPort,
  probeDesktopBridge,
  requestApi,
  resolveApiBaseUrl,
  selectProjectDirectory,
  withProjectClient,
  type ApiBaseUrl,
  type BridgeProbe,
} from '../src/api/client';
import { adoptFiles, fetchCandidates, refreshProject } from '../src/api/project';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 测试开始前的默认适配器，测试结束后还原。 */
const DEFAULT_ADAPTER = apiClient.defaults.adapter;

/** 一个记录下来的请求。 */
interface RecordedRequest {
  /** 实际使用的基址。 */
  baseURL: string | undefined;
  /** 请求路径。 */
  url: string | undefined;
  /** 实际发出的请求头，键统一小写。 */
  headers: Record<string, unknown>;
}

/** 把请求头对象归一为小写键，避免 axios 内部大小写差异影响断言。 */
function lowerCaseHeaders(headers: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (typeof headers !== 'object' || headers === null) return result;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    result[key.toLowerCase()] = value;
  }
  return result;
}

/** 替换默认适配器，记录请求并返回固定响应；测试结束后还原。 */
function installRecordingAdapter(response: AxiosResponse = buildResponse()): RecordedRequest[] {
  const recorded: RecordedRequest[] = [];
  const adapter: AxiosAdapter = (config: InternalAxiosRequestConfig) => {
    recorded.push({
      baseURL: config.baseURL,
      url: config.url,
      headers: lowerCaseHeaders(config.headers),
    });
    return Promise.resolve(response);
  };
  apiClient.defaults.adapter = adapter;
  return recorded;
}

/** 构造一次成功响应。 */
function buildResponse(data: unknown = { status: 'ok' }): AxiosResponse {
  return {
    data,
    status: 200,
    statusText: 'OK',
    headers: {},
    config: { headers: {} } as InternalAxiosRequestConfig,
  };
}

/** 构造一个有端口桥接的窗口；`port` 是桥接返回值，抛错时模拟调用失败。 */
function windowWithBridge(
  port: unknown | (() => never),
  picker?: unknown | (() => Promise<unknown> | never),
): unknown {
  const tagHaven: Record<string, unknown> = {
    getServerPort: (): Promise<unknown> => {
      if (typeof port === 'function') {
        port();
      }
      return Promise.resolve(port);
    },
  };
  if (picker !== undefined) {
    tagHaven.selectProjectDirectory = (): Promise<unknown> => {
      if (typeof picker === 'function') {
        return (picker as () => Promise<unknown>)();
      }
      return Promise.resolve(picker);
    };
  }
  return { tagHaven };
}

/** 现成的基址，避免与桥接探测耦合。 */
const RELATIVE_BASE: ApiBaseUrl = { kind: 'relative', baseURL: '/api' };
const ABSOLUTE_BASE: ApiBaseUrl = { kind: 'absolute', baseURL: 'http://127.0.0.1:51234/api', port: '51234' };
const NOT_READY_BASE: ApiBaseUrl = { kind: 'not-ready', reason: '本机后端未就绪或已退出' };

afterEach(() => {
  apiClient.defaults.adapter = DEFAULT_ADAPTER;
});

describe('请求客户端：端口校验', () => {
  it('接受纯十进制端口', () => {
    assert.equal(parseServerPort('51234'), '51234');
    assert.equal(parseServerPort('1'), '1');
    assert.equal(parseServerPort('65535'), '65535');
  });

  it('拒绝空串、非十进制与越界端口', () => {
    for (const raw of ['', ' ', '0', '051234', ' 51234', '51234 ', '+51234', '-1', '0x10', '51234\n']) {
      assert.equal(parseServerPort(raw), null, `应拒绝：${JSON.stringify(raw)}`);
    }
    assert.equal(parseServerPort('65536'), null);
    assert.equal(parseServerPort('99999'), null);
    assert.equal(parseServerPort('123456'), null);
  });

  it('拒绝非字符串', () => {
    assert.equal(parseServerPort(51234), null);
    assert.equal(parseServerPort(null), null);
    assert.equal(parseServerPort(undefined), null);
    assert.equal(parseServerPort({ port: 51234 }), null);
  });
});

describe('请求客户端：桥接探测', () => {
  it('没有 window 或没有 tagHaven 时视为普通浏览器', () => {
    assert.deepEqual(probeDesktopBridge(undefined), { kind: 'absent' });
    assert.deepEqual(probeDesktopBridge(null), { kind: 'absent' });
    assert.deepEqual(probeDesktopBridge({}), { kind: 'absent' });
    assert.deepEqual(probeDesktopBridge({ tagHaven: null }), { kind: 'absent' });
  });

  it('tagHaven 存在但没有 getServerPort 函数时算无效，不当作浏览器', () => {
    const probe = probeDesktopBridge({ tagHaven: {} });
    assert.equal(probe.kind, 'invalid');
    assert.match(probe.kind === 'invalid' ? probe.reason : '', /不符合约定/);
  });

  it('存在合规桥接时返回可用的桥接对象', async () => {
    const probe = probeDesktopBridge(windowWithBridge('51234'));
    assert.equal(probe.kind, 'ready');
    if (probe.kind === 'ready') {
      assert.equal(await probe.bridge.getServerPort(), '51234');
    }
  });

  it('桥接同时提供目录选择方法时一并保留，缺失时不影响端口查询', async () => {
    const withoutPicker = probeDesktopBridge(windowWithBridge('51234'));
    assert.equal(withoutPicker.kind, 'ready');
    if (withoutPicker.kind === 'ready') {
      assert.equal(withoutPicker.bridge.selectProjectDirectory, undefined);
    }

    const withPicker = probeDesktopBridge(windowWithBridge('51234', 'C:\\Projects\\tag-haven'));
    assert.equal(withPicker.kind, 'ready');
    if (withPicker.kind === 'ready') {
      assert.equal(await withPicker.bridge.selectProjectDirectory?.(), 'C:\\Projects\\tag-haven');
    }
  });
});

describe('请求客户端：基址解析', () => {
  it('普通浏览器使用相对 /api', async () => {
    const base = await resolveApiBaseUrl({ kind: 'absent' });
    assert.deepEqual(base, { kind: 'relative', baseURL: '/api' });
  });

  it('桌面端拿到合法端口时用 127.0.0.1 绝对基址', async () => {
    const probe = probeDesktopBridge(windowWithBridge('51234'));
    assert.deepEqual(await resolveApiBaseUrl(probe), ABSOLUTE_BASE);
  });

  it('端口为空串时未就绪，不回退到相对基址', async () => {
    const probe = probeDesktopBridge(windowWithBridge(''));
    const base = await resolveApiBaseUrl(probe);
    assert.equal(base.kind, 'not-ready');
    assert.equal(
      Object.hasOwn(base, 'baseURL'),
      false,
      '未就绪的结果里不带任何基址，调用方无从回退',
    );
  });

  it('端口不是纯十进制时未就绪', async () => {
    for (const raw of ['abc', '051234', 'http://127.0.0.1:51234', 51234, null]) {
      const base = await resolveApiBaseUrl(probeDesktopBridge(windowWithBridge(raw)));
      assert.equal(base.kind, 'not-ready', `应未就绪：${JSON.stringify(raw)}`);
    }
  });

  it('桥接调用抛错时未就绪，不回退', async () => {
    const probe = probeDesktopBridge(
      windowWithBridge(() => {
        throw new Error('IPC 通道已关闭');
      }),
    );
    const base = await resolveApiBaseUrl(probe);
    assert.equal(base.kind, 'not-ready');
    assert.match(base.kind === 'not-ready' ? base.reason : '', /未就绪/);
  });

  it('桥接不符约定时未就绪', async () => {
    const base = await resolveApiBaseUrl(probeDesktopBridge({ tagHaven: {} }));
    assert.equal(base.kind, 'not-ready');
  });

  it('每次调用都重新取端口：后端退出后变成未就绪', async () => {
    let current = '51234';
    const probe: BridgeProbe = {
      kind: 'ready',
      bridge: { getServerPort: () => Promise.resolve(current) },
    };
    assert.deepEqual(await resolveApiBaseUrl(probe), ABSOLUTE_BASE);
    current = '';
    assert.equal((await resolveApiBaseUrl(probe)).kind, 'not-ready');
    current = '60001';
    assert.deepEqual(await resolveApiBaseUrl(probe), {
      kind: 'absolute',
      baseURL: 'http://127.0.0.1:60001/api',
      port: '60001',
    });
  });
});

describe('请求客户端：按次请求', () => {
  it('浏览器里按相对基址发出', async () => {
    const recorded = installRecordingAdapter();
    await requestApi({ method: 'GET', url: '/health' }, RELATIVE_BASE);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]?.baseURL, '/api');
    assert.equal(recorded[0]?.url, '/health');
  });

  it('桌面端按绝对基址发出，并保留 API 路径', async () => {
    const recorded = installRecordingAdapter();
    await requestApi({ method: 'GET', url: '/project/state' }, ABSOLUTE_BASE);
    assert.equal(recorded[0]?.baseURL, 'http://127.0.0.1:51234/api');
    assert.equal(recorded[0]?.url, '/project/state');
  });

  it('基址未就绪时抛 ApiNotReadyError 且不发请求', async () => {
    const recorded = installRecordingAdapter();
    await assert.rejects(
      () => requestApi({ method: 'GET', url: '/health' }, NOT_READY_BASE),
      (err: unknown) => {
        assert.ok(err instanceof ApiNotReadyError);
        assert.match(err.message, /未就绪/);
        return true;
      },
    );
    assert.equal(recorded.length, 0, '未就绪时不应发出任何请求');
  });

  it('复用 apiClient 的超时配置', () => {
    assert.equal(apiClient.defaults.baseURL, '/api');
    assert.equal(apiClient.defaults.timeout, 10_000);
  });
});

describe('请求客户端：免密项目请求头', () => {
  it('始终带固定客户端标识，未指定根目录时不带根目录头', async () => {
    const recorded = installRecordingAdapter();
    const original = { method: 'GET', url: '/project/state' } as const;

    const withDefault = withProjectClient(original);
    await requestApi(withDefault, ABSOLUTE_BASE);
    assert.equal(recorded[0]?.headers[PROJECT_CLIENT_HEADER], PROJECT_CLIENT_HEADER_VALUE);
    assert.equal(Object.hasOwn(recorded[0]?.headers ?? {}, PROJECT_ROOT_HEADER), false);
    assert.deepEqual(original, { method: 'GET', url: '/project/state' }, '传入配置不变');
    assert.equal(
      apiClient.defaults.headers.common[PROJECT_CLIENT_HEADER],
      undefined,
      '默认头不带客户端标识',
    );

    for (const root of [undefined, null, '', '   ']) {
      await requestApi(withProjectClient(original, root), ABSOLUTE_BASE);
    }
    for (const request of recorded.slice(1)) {
      assert.equal(Object.hasOwn(request.headers, PROJECT_ROOT_HEADER), false);
    }
  });

  it('指定根目录时只对本次请求附加编码后的绝对路径', async () => {
    const recorded = installRecordingAdapter();
    const root = 'C:\\Projects\\标签 项目\\tag-haven';
    await requestApi(
      withProjectClient({ method: 'GET', url: '/project/state' }, root),
      ABSOLUTE_BASE,
    );
    const header = recorded[0]?.headers[PROJECT_ROOT_HEADER];
    assert.equal(typeof header, 'string');
    assert.notEqual(header, root, '根目录头必须经过编码');
    assert.equal(decodeURIComponent(String(header)), root);
    assert.equal(recorded[0]?.headers[PROJECT_CLIENT_HEADER], PROJECT_CLIENT_HEADER_VALUE);
    assert.equal(
      apiClient.defaults.headers.common[PROJECT_ROOT_HEADER],
      undefined,
      '默认头不带根目录',
    );
  });

  it('保留已有请求头，返回新配置且不修改传入对象', async () => {
    const recorded = installRecordingAdapter();
    const original = {
      method: 'POST',
      url: '/project/initialize',
      headers: { 'Content-Type': 'application/json' },
      data: { name: '示例' },
    } as const;
    await requestApi(withProjectClient(original, ' /home/me/project '), ABSOLUTE_BASE);

    assert.equal(recorded[0]?.headers['content-type'], 'application/json');
    assert.equal(recorded[0]?.headers[PROJECT_CLIENT_HEADER], PROJECT_CLIENT_HEADER_VALUE);
    assert.equal(
      decodeURIComponent(String(recorded[0]?.headers[PROJECT_ROOT_HEADER])),
      '/home/me/project',
    );
    assert.deepEqual(original.headers, { 'Content-Type': 'application/json' });
    assert.equal(Object.hasOwn(original, 'headers') && Object.keys(original.headers).length, 1);
  });

  it('客户端不设置任何全局凭据或默认项目请求头', () => {
    assert.equal(apiClient.defaults.withCredentials, false);
    assert.equal(apiClient.defaults.headers.common.Authorization, undefined);
    assert.equal(apiClient.defaults.headers.common[PROJECT_CLIENT_HEADER], undefined);
    assert.equal(apiClient.defaults.headers.common[PROJECT_ROOT_HEADER], undefined);
  });
});

describe('请求客户端：桌面目录选择', () => {
  it('没有桥接、桥接无效或缺少选择方法时返回 null', async () => {
    assert.equal(await selectProjectDirectory(undefined), null);
    assert.equal(await selectProjectDirectory(null), null);
    assert.equal(await selectProjectDirectory({}), null);
    assert.equal(await selectProjectDirectory({ tagHaven: {} }), null);
    assert.equal(await selectProjectDirectory(windowWithBridge('51234')), null);
  });

  it('返回绝对路径，保留原样；相对路径、空值与取消返回 null', async () => {
    assert.equal(
      await selectProjectDirectory(windowWithBridge('51234', 'C:\\Projects\\tag-haven')),
      'C:\\Projects\\tag-haven',
    );
    assert.equal(
      await selectProjectDirectory(windowWithBridge('51234', '/home/me/project')),
      '/home/me/project',
    );
    for (const value of [null, '', '   ', 'relative/path', 'C:relative', 42]) {
      assert.equal(
        await selectProjectDirectory(windowWithBridge('51234', value)),
        null,
        `应返回 null：${JSON.stringify(value)}`,
      );
    }
  });

  it('桥接抛出错误时返回 null', async () => {
    const rejecting = {
      tagHaven: {
        getServerPort: (): Promise<string> => Promise.resolve('51234'),
        selectProjectDirectory: (): Promise<string | null> =>
          Promise.reject(new Error('IPC 已关闭')) as Promise<string | null>,
      },
    };
    assert.equal(await selectProjectDirectory(rejecting), null);
    const throwing = {
      tagHaven: {
        getServerPort: (): Promise<string> => Promise.resolve('51234'),
        selectProjectDirectory: (): Promise<string | null> => {
          throw new Error('IPC 已关闭');
        },
      },
    };
    assert.equal(await selectProjectDirectory(throwing), null);
  });
});

it('扫描与纳管等待后端结束，携带同一任务标识且不改变全局超时', async () => {
  const taskId = 'test-task';
  apiClient.defaults.adapter = async (config) => {
    assert.equal(config.timeout, 0);
    assert.equal(config.params.taskId, taskId);
    return buildResponse();
  };
  await refreshProject(null, taskId);
  await fetchCandidates(null, taskId);
  await adoptFiles(null, ['a.jpg'], taskId);
  assert.equal(apiClient.defaults.timeout, 10_000);
});
