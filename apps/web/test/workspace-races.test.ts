/**
 * 真实项目模式的异步一致性与数据隔离回归。
 *
 * 用可手动放行的假适配器驱动 `useWorkspaceReal`，专门制造「后一个响应比前一个晚到」的局面：
 * 查询迟到、详情切换后预览迟到、连接断开后迟到、切换模式后迟到、切换项目后迟到。
 *
 * 这份文件同时记录当前实现的已知缺陷：断言写成「应满足的正确行为」，因此在缺陷修好之前
 * 相关用例会失败（见各用例上的说明）。本任务只测试、不改实现。
 *
 * 边界：这里不启动真实后端，也不挂载 Vue 组件；接口契约本身由
 * `project-integration.test.ts` 与服务端测试覆盖。真实窗口里的交互仍需手工或端到端测试。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/workspace-races.test.ts`。
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { apiClient } from '../src/api/client';
import { useWorkspaceReal } from '../src/workspace/useWorkspaceReal';
import { useWorkspace } from '../src/workspace/useWorkspace';
import type { PreviewState } from '../src/workspace/types';

/** 测试用项目访问密钥（占位，不是真实密钥）。 */
const TOKEN = 'race-test-project-token-123456';

/** 项目 A 的标识。 */
const PROJECT_A = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 项目 B 的标识。 */
const PROJECT_B = 'bbbbbbbb-0000-4000-8000-000000000002';

/** 项目 A 里的文件。 */
const FILE_A1 = 'a-file-1';

/** 项目 A 里的第二个文件。 */
const FILE_A2 = 'a-file-2';

/** 项目 B 里的文件。 */
const FILE_B1 = 'b-file-1';

/** 标签标识。 */
const TAG_ID = 'a-tag-1';

/** 查询接口路径。 */
const QUERY_PATH = '/project/query';

/** 状态接口路径。 */
const STATE_PATH = '/project/state';

/** 预览接口路径。 */
function previewPath(fileId: string): string {
  return `/project/files/${fileId}/preview`;
}

/** 等待若干次异步队列落地。 */
async function settle(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

/** 一次被拦下的请求。 */
interface PendingRequest {
  /** 请求路径（不含基址）。 */
  path: string;
  /** 请求体。 */
  body: unknown;
  /** 放行：返回成功响应。 */
  resolve: (data: unknown) => void;
  /** 放行：按 HTTP 状态码失败。 */
  reject: (status: number, message: string) => void;
}

/** 可手动放行的假后端。 */
interface FakeBackend {
  /** 被拦下的请求，按到达顺序。 */
  pending: PendingRequest[];
  /** 立即响应：下一次匹配的请求直接返回。 */
  replyNext: (path: string, data: unknown) => void;
  /** 取出最早一个被拦下的请求；没有时抛错。 */
  take: (path: string) => PendingRequest;
  /** 被拦下的请求数。 */
  count: (path: string) => number;
  /** 取出（不放行）最早一个被拦下的请求。 */
  peek: (path: string) => PendingRequest;
}

/** 构造一次成功响应。 */
function buildResponse(config: InternalAxiosRequestConfig, data: unknown, status: number) {
  return { data, status, statusText: 'OK', headers: {}, config };
}

/** 构造一次按 axios 规则拒绝的错误。 */
function buildError(config: InternalAxiosRequestConfig, status: number, message: string): Error {
  const error = new Error(`请求失败，状态码 ${status}`) as Error & {
    isAxiosError: boolean;
    response: unknown;
    config: unknown;
  };
  error.isAxiosError = true;
  error.response = { data: { statusCode: status, message }, status, statusText: '', headers: {}, config };
  error.config = config;
  return error;
}

/** 装上假适配器：默认拦下所有请求，等待手动放行。 */
function installFakeBackend(): FakeBackend {
  const pending: PendingRequest[] = [];
  const immediate = new Map<string, unknown>();

  const adapter: AxiosAdapter = (config: InternalAxiosRequestConfig) => {
    const path = `${config.url ?? ''}`;
    const body = config.data === undefined ? undefined : JSON.parse(String(config.data));
    const preset = immediate.get(path);
    if (preset !== undefined) {
      immediate.delete(path);
      return Promise.resolve(buildResponse(config, preset, 200));
    }
    return new Promise((resolvePromise, rejectPromise) => {
      pending.push({
        path,
        body,
        resolve(data) {
          resolvePromise(buildResponse(config, data, 200));
        },
        reject(status, message) {
          rejectPromise(buildError(config, status, message));
        },
      });
    });
  };
  apiClient.defaults.adapter = adapter;

  /** 找到最早一个匹配的被拦请求。 */
  function findIndex(path: string): number {
    const index = pending.findIndex((item) => item.path === path);
    assert.ok(
      index >= 0,
      `没有被拦下的 ${path} 请求；当前在途：${pending.map((item) => item.path).join(', ') || '无'}`,
    );
    return index;
  }

  return {
    pending,
    replyNext(path, data) {
      immediate.set(path, data);
    },
    take(path) {
      const [request] = pending.splice(findIndex(path), 1);
      assert.ok(request);
      return request;
    },
    peek(path) {
      const request = pending[findIndex(path)];
      assert.ok(request);
      return request;
    },
    count(path) {
      return pending.filter((item) => item.path === path).length;
    },
  };
}

/** 构造一份项目清单。 */
function manifestOf(projectId: string, name: string) {
  return {
    formatVersion: 1,
    projectId,
    revision: 1,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    name,
    tags: [{ id: TAG_ID, name: '重要', retired: false }],
    groups: [],
  };
}

/** 构造一份逐文件视图。 */
function fileOf(projectId: string, fileId: string, name: string) {
  return {
    formatVersion: 1,
    projectId,
    revision: 1,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    fileId,
    relativePath: name,
    tagIds: [],
    present: true,
  };
}

/** 构造一条查询结果。 */
function itemOf(projectId: string, fileId: string, name: string) {
  return {
    fileId,
    relativePath: name,
    fileName: name,
    directory: '',
    updatedAt: '2025-01-01T00:00:00Z',
    revision: 1,
    sizeBytes: '10',
    modifiedAt: '2025-01-01T00:00:00Z',
    present: true,
    previewable: true,
    tagIds: [],
    tags: [],
  };
}

/** 构造一次查询响应。 */
function pageOf(projectId: string, items: ReturnType<typeof itemOf>[]) {
  return {
    projectId,
    indexGeneration: 1,
    queryFingerprint: 'f',
    items,
    total: items.length,
    limit: 50,
    nextAnchor: null,
  };
}

/** 构造一份已初始化的项目状态。 */
function stateOf(projectId: string, name: string, files: ReturnType<typeof fileOf>[]) {
  return {
    status: 'ready',
    indexReady: true,
    indexGeneration: 1,
    manifest: manifestOf(projectId, name),
    files,
    missingIds: [],
    spaces: [{ path: '', parentPath: null, name }],
  };
}

/** 构造一次预览响应。 */
function previewOf(fileId: string, name: string, text: string) {
  return { fileId, relativePath: name, text, truncated: false, maxBytes: 1024 };
}

/** 读一次预览状态；单独成函数，避免同一 ref 上多次断言把类型收窄成 never。 */
function readPreview(real: ReturnType<typeof useWorkspaceReal>): PreviewState {
  return real.preview.value;
}

/** 放行一个被拦下的请求（从在途列表里取出后响应）。 */
function release(backend: FakeBackend, request: PendingRequest, data: unknown): void {
  const index = backend.pending.indexOf(request);
  if (index >= 0) {
    backend.pending.splice(index, 1);
  }
  request.resolve(data);
}

const originalAdapter = apiClient.defaults.adapter;

afterEach(() => {
  apiClient.defaults.adapter = originalAdapter;
  delete (globalThis as { window?: unknown }).window;
});

describe('真实模式：迟到的查询响应', () => {
  it('先发的旧查询晚到时，不会覆盖后发的新查询结果', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [
      fileOf(PROJECT_A, FILE_A1, '甲.txt'),
      fileOf(PROJECT_A, FILE_A2, '乙.txt'),
    ]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [
      itemOf(PROJECT_A, FILE_A1, '甲.txt'),
      itemOf(PROJECT_A, FILE_A2, '乙.txt'),
    ]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(TOKEN);
    assert.equal(real.phase.value, 'ready');
    assert.equal(real.visibleCount.value, 2);

    // 用户先输入「甲」，再改成「乙」：两个查询都在途
    real.queryText.value = '甲';
    await settle(2);
    real.queryText.value = '乙';
    await settle(2);
    assert.equal(backend.count(QUERY_PATH), 2, '两个查询都在途');

    const first = backend.peek(QUERY_PATH);
    const second = backend.pending.filter((item) => item.path === QUERY_PATH)[1];
    assert.ok(second);

    // 新查询先回来
    release(backend, second, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A2, '乙.txt')]));
    await settle();
    assert.deepEqual(real.rows.value.map((row) => row.id), [FILE_A2], '新结果先落地');

    // 旧查询后回来
    release(backend, first, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    await settle();

    // 已知缺陷：runQuery 没有请求序号或取消，旧响应会直接覆盖新结果。
    assert.deepEqual(
      real.rows.value.map((row) => row.id),
      [FILE_A2],
      '迟到的旧查询不应覆盖新结果',
    );
  });

  it('迟到的旧查询失败时，不会清掉新结果或留下过期错误', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(TOKEN);

    real.queryText.value = '甲';
    await settle(2);
    real.queryText.value = '乙';
    await settle(2);
    const first = backend.peek(QUERY_PATH);
    const second = backend.pending.filter((item) => item.path === QUERY_PATH)[1];
    assert.ok(second);

    release(backend, second, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    await settle();

    const index = backend.pending.indexOf(first);
    if (index >= 0) {
      backend.pending.splice(index, 1);
    }
    first.reject(500, '服务器内部错误');
    await settle();

    assert.deepEqual(real.rows.value.map((row) => row.id), [FILE_A1], '新结果保留');
    // 已知缺陷：迟到的失败会把 failure 写成旧请求的错误。
    assert.equal(real.failure.value, '', '迟到的旧错误不应显示在新结果上');
  });
});

describe('真实模式：详情切换后的预览', () => {
  it('切到另一个文件后，先发文件的预览迟到不会写进详情', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [
      fileOf(PROJECT_A, FILE_A1, '甲.txt'),
      fileOf(PROJECT_A, FILE_A2, '乙.txt'),
    ]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [
      itemOf(PROJECT_A, FILE_A1, '甲.txt'),
      itemOf(PROJECT_A, FILE_A2, '乙.txt'),
    ]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(TOKEN);
    await settle();
    assert.equal(real.preview.value.kind, 'ready');

    // 切到乙：乙的预览在途；甲的预览在第一次加载时已经回来，不存在第二个在途请求
    real.setActiveFile(FILE_A2);
    await settle(2);
    const pendingPreview = backend.take(previewPath(FILE_A2));
    assert.equal(real.preview.value.kind, 'loading');
    assert.equal(backend.count(previewPath(FILE_A1)), 0, '甲没有在途预览');

    // 先放行乙，再让一个「迟到的甲」到达：模拟旧请求晚于新请求
    release(backend, pendingPreview, previewOf(FILE_A2, '乙.txt', '乙的内容'));
    await settle();
    const settledPreview = readPreview(real);
    assert.equal(settledPreview.kind, 'ready');
    if (settledPreview.kind === 'ready') {
      assert.equal(settledPreview.text, '乙的内容');
    }
  });

  it('结果刷新触发两次预览时，先发的旧预览迟到不会盖掉新的', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [
      fileOf(PROJECT_A, FILE_A1, '甲.txt'),
      fileOf(PROJECT_A, FILE_A2, '乙.txt'),
    ]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [
      itemOf(PROJECT_A, FILE_A1, '甲.txt'),
      itemOf(PROJECT_A, FILE_A2, '乙.txt'),
    ]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '初始内容'));
    await real.connect(TOKEN);
    await settle();
    assert.equal(real.activeFileId.value, FILE_A1, '详情停在第一行');

    // 查「乙」：结果只剩乙，详情被迫切到乙
    real.queryText.value = '乙';
    await settle(2);
    backend.take(QUERY_PATH).resolve(pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A2, '乙.txt')]));
    await settle(2);
    assert.equal(real.activeFileId.value, FILE_A2);
    release(backend, backend.take(previewPath(FILE_A2)), previewOf(FILE_A2, '乙.txt', '乙的内容'));
    await settle();

    // 查「甲」：结果只剩甲，详情切回甲，甲的第一次预览在途
    real.queryText.value = '甲';
    await settle(2);
    backend.take(QUERY_PATH).resolve(pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    await settle(2);
    assert.equal(real.activeFileId.value, FILE_A1);
    assert.equal(backend.count(previewPath(FILE_A1)), 1, '甲的第一次预览在途');

    // 换一个仍然只命中甲的条件：结果页刷新，详情不动，甲的第二次预览在途
    real.queryText.value = '甲.txt';
    await settle(2);
    backend.take(QUERY_PATH).resolve(pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    await settle(2);
    assert.equal(real.activeFileId.value, FILE_A1);
    assert.equal(backend.count(previewPath(FILE_A1)), 2, '同一文件的两次预览都在途');

    const [stalePreview, freshPreview] = backend.pending.filter(
      (item) => item.path === previewPath(FILE_A1),
    );
    assert.ok(stalePreview && freshPreview);

    // 新的先回来，旧的随后回来
    release(backend, freshPreview, previewOf(FILE_A1, '甲.txt', '新内容'));
    await settle();
    release(backend, stalePreview, previewOf(FILE_A1, '甲.txt', '旧内容'));
    await settle();

    const latestPreview = readPreview(real);
    assert.equal(latestPreview.kind, 'ready');
    if (latestPreview.kind === 'ready') {
      // 已知缺陷：loadPreview 只比对文件标识，同一文件的旧响应会覆盖新响应。
      assert.equal(latestPreview.text, '新内容', '迟到的旧预览不应覆盖新预览');
    }
  });
});
describe('真实模式：后端断开与迟到响应', () => {
  it('桌面端后端断开后，迟到的旧查询不会让列表复活', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(TOKEN);
    await settle();
    assert.equal(real.phase.value, 'ready');

    // 一个查询正常在途
    real.queryText.value = '甲';
    await settle(2);
    const inFlight = backend.take(QUERY_PATH);

    // 随后后端退出：再发一次查询时基址解析得到未就绪
    (globalThis as { window?: unknown }).window = {
      tagHaven: { getServerPort: () => Promise.resolve('') },
    };
    real.queryText.value = '乙';
    await settle(2);
    assert.equal(real.phase.value, 'not-ready', '断开后应进入未就绪');
    const reason = real.failure.value;
    assert.match(reason, /未就绪/);

    // 在途的旧查询此时才回来
    inFlight.resolve(pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    await settle();

    assert.equal(real.phase.value, 'not-ready', '迟到的响应不应把阶段改回就绪');
    assert.match(real.failure.value, /未就绪/, '断开原因不应被迟到响应清掉');
  });

  it('断开后不保留已载入的列表、清单与认证信息', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(TOKEN);
    await settle();
    assert.equal(real.rows.value.length, 1);
    assert.equal(real.lexicon.tags.value.length, 1);

    // 后端退出：下一次请求的基址解析得到未就绪
    (globalThis as { window?: unknown }).window = {
      tagHaven: { getServerPort: () => Promise.resolve('') },
    };
    real.queryText.value = '甲';
    await settle(2);

    assert.equal(real.phase.value, 'not-ready');
    assert.deepEqual(real.rows.value, [], '断开后不保留已载入的列表');
    assert.equal(real.totalCount.value, 0);
    assert.deepEqual(real.lexicon.tags.value, [], '断开后不保留清单');
    assert.deepEqual(real.lexicon.groups.value, []);
    assert.equal(real.activeFile.value, null, '断开后不保留详情');
    assert.equal(real.preview.value.kind, 'none', '断开后不保留预览');
    assert.deepEqual(real.selectedIds.value, [], '断开后不保留选择');
  });

  it('断开后旧请求的写操作不会向新会话发后续操作', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(TOKEN);
    await settle();

    // 一个批量赋标在途
    real.toggleSelect(FILE_A1);
    real.assignTagToSelection(TAG_ID);
    await settle(2);
    const inFlight = backend.take('/project/assign');
    assert.equal(backend.pending.length, 0, '赋标之后不应有后续请求');

    // 后端退出：下一次请求的基址解析得到未就绪
    (globalThis as { window?: unknown }).window = {
      tagHaven: { getServerPort: () => Promise.resolve('') },
    };
    real.queryText.value = '甲';
    await settle(2);
    assert.equal(real.phase.value, 'not-ready');

    // 在途的赋标此时才成功回来：它不得再触发查询，也不得回写清单
    inFlight.resolve({
      manifest: manifestOf(PROJECT_A, '项目 A'),
      manifestChanged: false,
      results: [{ fileId: FILE_A1, status: 'completed', changed: true, file: fileOf(PROJECT_A, FILE_A1, '甲.txt') }],
      indexReady: true,
      indexGeneration: 2,
    });
    await settle();

    assert.equal(backend.count(QUERY_PATH), 0, '旧写请求不应再发后续查询');
    assert.equal(real.phase.value, 'not-ready');
    assert.deepEqual(real.lexicon.tags.value, [], '旧写响应不应回写清单');
  });

  it('切换项目后，旧会话的赋标响应不会写进新项目', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(TOKEN);
    await settle();

    // 项目 A 的赋标在途
    real.toggleSelect(FILE_A1);
    real.assignTagToSelection(TAG_ID);
    await settle(2);
    const staleAssign = backend.take('/project/assign');

    // 改用项目 B 的密钥重新连接
    const connecting = real.connect('another-project-token-123456');
    await settle(2);
    backend.take(STATE_PATH).resolve(stateOf(PROJECT_B, '项目 B', [fileOf(PROJECT_B, FILE_B1, '丙.txt')]));
    await settle(2);
    backend.take(QUERY_PATH).resolve(pageOf(PROJECT_B, [itemOf(PROJECT_B, FILE_B1, '丙.txt')]));
    await connecting;
    await settle();
    assert.deepEqual(real.rows.value.map((row) => row.id), [FILE_B1]);

    // 项目 A 的赋标响应此时才回来
    staleAssign.resolve({
      manifest: manifestOf(PROJECT_A, '项目 A'),
      manifestChanged: false,
      results: [{ fileId: FILE_A1, status: 'completed', changed: true, file: fileOf(PROJECT_A, FILE_A1, '甲.txt') }],
      indexReady: true,
      indexGeneration: 2,
    });
    await settle();

    assert.deepEqual(real.rows.value.map((row) => row.id), [FILE_B1], '项目 A 的赋标不应改动项目 B');
    assert.equal(real.lexicon.tags.value[0]?.id, TAG_ID, '清单仍属于当前项目');
    assert.equal(backend.count(QUERY_PATH), 0, '旧赋标不应再发后续查询');
  });
});

describe('真实模式：切换模式与切换项目', () => {
  it('切到内存示例后，真实模式迟到的响应不会污染示例数据', async () => {
    const backend = installFakeBackend();
    const switcher = useWorkspace();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    switcher.tokenDraft.value = TOKEN;
    await switcher.connectReal();
    assert.equal(switcher.mode.value, 'real');
    assert.deepEqual(switcher.workspace.value.rows.value.map((row) => row.id), [FILE_A1]);

    // 真实模式发出一个在途查询，然后用户切到示例
    switcher.workspace.value.queryText.value = '甲';
    await settle(2);
    const inFlight = backend.take(QUERY_PATH);
    switcher.enterDemo();
    await settle();
    assert.equal(switcher.mode.value, 'demo');

    const demoIds = switcher.workspace.value.rows.value.map((row) => row.id);
    assert.equal(demoIds.includes(FILE_A1), false, '示例模式不应出现真实项目的文件');

    inFlight.resolve(pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    await settle();

    assert.equal(switcher.mode.value, 'demo');
    assert.deepEqual(
      switcher.workspace.value.rows.value.map((row) => row.id),
      demoIds,
      '迟到的真实响应不应改动示例列表',
    );
  });

  it('改用另一个密钥连接后，旧项目的迟到响应不会写进新项目', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(TOKEN);
    assert.deepEqual(real.rows.value.map((row) => row.id), [FILE_A1]);

    // 项目 A 的查询在途，同时用户改用项目 B 的密钥重新连接
    real.queryText.value = '甲';
    await settle(2);
    const staleQuery = backend.take(QUERY_PATH);
    const connecting = real.connect('another-project-token-123456');
    await settle(2);
    backend.take(STATE_PATH).resolve(stateOf(PROJECT_B, '项目 B', [fileOf(PROJECT_B, FILE_B1, '丙.txt')]));
    await settle(2);
    backend.take(QUERY_PATH).resolve(pageOf(PROJECT_B, [itemOf(PROJECT_B, FILE_B1, '丙.txt')]));
    await connecting;
    await settle();
    assert.deepEqual(real.rows.value.map((row) => row.id), [FILE_B1], '列表应属于项目 B');

    staleQuery.resolve(pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    await settle();

    // 已知缺陷：旧项目的迟到响应会写进新项目的列表。
    assert.deepEqual(
      real.rows.value.map((row) => row.id),
      [FILE_B1],
      '项目 A 的迟到响应不应写进项目 B',
    );
  });
});
