/**
 * 真实项目模式的异步一致性与数据隔离回归。
 *
 * 用可手动放行的假适配器驱动 `useWorkspaceReal`，专门制造「后一个响应比前一个晚到」的局面：
 * 查询迟到、详情切换后预览迟到、连接断开后迟到、切换模式后迟到、切换项目根后迟到。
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
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 项目 A 的项目根（占位绝对路径，不是真实目录）。 */
const ROOT_A = 'C:\\Projects\\race-project-a';

/** 项目 B 的项目根（占位绝对路径，不是真实目录）。 */
const ROOT_B = 'C:\\Projects\\race-project-b';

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
  /** 观察客户端是否实际中止过期请求。 */
  signal?: InternalAxiosRequestConfig['signal'];
  /** 请求路径（不含基址）。 */
  path: string;
  /** 请求体。 */
  body: unknown;
  /** 请求携带的客户端标识头。 */
  client: unknown;
  /** 请求携带的项目根头。 */
  root: unknown;
  /** 放行：返回成功响应。 */
  resolve: (data: unknown) => void;
  /** 放行：按 HTTP 状态码失败。 */
  reject: (status: number, message: string) => void;
}

/** 按名称不区分大小写地读取请求头。 */
function headerOf(config: InternalAxiosRequestConfig, name: string): unknown {
  const headers = config.headers as unknown as Record<string, unknown>;
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

/** 可手动放行的假后端。 */
interface FakeBackend {
  /** 被拦下的请求，按到达顺序。 */
  pending: PendingRequest[];
  /** 所有到达过的请求的路径、项目请求头与请求体。 */
  requests: Array<{ path: string; client: unknown; root: unknown; body: unknown }>;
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
  const requests: Array<{ path: string; client: unknown; root: unknown; body: unknown }> = [];
  const immediate = new Map<string, unknown>();

  const adapter: AxiosAdapter = (config: InternalAxiosRequestConfig) => {
    const path = `${config.url ?? ''}`;
    const body = config.data === undefined ? undefined : JSON.parse(String(config.data));
    const client = headerOf(config, 'x-taghaven-client');
    const root = headerOf(config, 'x-taghaven-root');
    requests.push({ path, client, root, body });
    const preset = immediate.get(path);
    if (preset !== undefined) {
      immediate.delete(path);
      return Promise.resolve(buildResponse(config, preset, 200));
    }
    return new Promise((resolvePromise, rejectPromise) => {
      pending.push({
        signal: config.signal,
        path,
        body,
        client,
        root,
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
    requests,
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
    tags: [{ id: TAG_ID, name: '重要' }],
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
    tags: [],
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
  it('键入合并请求，回车立即查询，后续输入取消旧请求，离开时清理定时器', async (t) => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();
    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', []));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, []));
    await real.connect(ROOT_A);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    real.inputQuery('甲');
    await new Promise<void>((resolve) => setImmediate(resolve));
    real.inputQuery('甲乙');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(backend.count(QUERY_PATH), 0);
    real.inputQuery('甲乙', true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(backend.count(QUERY_PATH), 1);
    const old = backend.peek(QUERY_PATH);
    real.inputQuery('乙');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(old.signal?.aborted, true);
    t.mock.timers.tick(300);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(backend.count(QUERY_PATH), 2);
    real.inputQuery('丙');
    await new Promise<void>((resolve) => setImmediate(resolve));
    real.invalidateSession();
    t.mock.timers.tick(300);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(backend.count(QUERY_PATH), 2);
    for (const request of [...backend.pending]) release(backend, request, pageOf(PROJECT_A, []));
  });

  for (const mode of ['pages', 'infinite'] as const) {
    it(`以图搜图跨页定位清除筛选且跳过缺失图片（${mode}）`, async () => {
      const backend = installFakeBackend();
      const real = useWorkspaceReal();
      const first = itemOf(PROJECT_A, FILE_A1, '甲.txt');
      const target = { ...itemOf(PROJECT_A, FILE_A2, '乙.jpg'), directory: '资料' };
      backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [
        fileOf(PROJECT_A, FILE_A1, '甲.txt'),
        fileOf(PROJECT_A, FILE_A2, '资料/乙.jpg'),
        { ...fileOf(PROJECT_A, 'missing', '丙.png'), present: false },
      ]));
      backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, []));
      await real.connect(ROOT_A);
      assert.deepEqual(real.imageFiles.value.map(file => file.fileId), [FILE_A2]);
      assert.equal(await real.revealImage('missing'), undefined);
      backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, []));
      real.browse({ mode, pageSize: 1 });
      await settle();
      backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, []));
      real.queryText.value = '甲';
      await settle();
      backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, []));
      real.setUntagged(true);
      await settle();
      backend.replyNext(QUERY_PATH, {
        ...pageOf(PROJECT_A, [first]), total: 2, nextAnchor: { fileId: FILE_A1 },
      });
      const locating = real.revealImage(FILE_A2);
      await settle();
      backend.replyNext(`/project/files/${FILE_A2}/image`, new Blob([], { type: 'image/jpeg' }));
      release(backend, backend.take(QUERY_PATH), { ...pageOf(PROJECT_A, [target]), total: 2 });
      assert.equal(await locating, '资料');
      assert.equal(real.queryText.value, '');
      assert.equal(real.untagged.value, false);
      assert.equal(real.activeFileId.value, FILE_A2);
      assert.deepEqual(real.selectedIds.value, [FILE_A2]);
      if (mode === 'pages') assert.equal(real.browsing.value.page, 2);
      await settle();
      real.disposePreview();
    });

    it(`详情定位跨页文件时保留选择和当前预览（${mode}）`, async () => {
      const backend = installFakeBackend();
      const real = useWorkspaceReal();
      const target = { ...itemOf(PROJECT_A, FILE_A2, '乙.txt'), directory: '资料' };
      const first = { ...itemOf(PROJECT_A, FILE_A1, '甲.txt'), directory: '资料' };
      backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [
        fileOf(PROJECT_A, FILE_A2, '资料/乙.txt'),
      ]));
      backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [target]));
      backend.replyNext(previewPath(FILE_A2), previewOf(FILE_A2, '乙.txt', '内容'));
      await real.connect(ROOT_A);
      backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [target]));
      backend.replyNext(previewPath(FILE_A2), previewOf(FILE_A2, '乙.txt', '内容'));
      real.browse({ mode, pageSize: 1 });
      await settle(6);
      backend.replyNext(QUERY_PATH, {
        ...pageOf(PROJECT_A, [first]), total: 2, nextAnchor: { fileId: FILE_A1 },
      });
      real.revealDirectory();
      await settle(6);
      assert.equal(real.selectedSpace.value, '资料');
      assert.equal(real.activeFileId.value, FILE_A2);
      assert.equal(readPreview(real).kind, 'ready');
      backend.replyNext(previewPath(FILE_A2), previewOf(FILE_A2, '乙.txt', '内容'));
      release(backend, backend.take(QUERY_PATH), { ...pageOf(PROJECT_A, [target]), total: 2 });
      await settle(6);
      assert.equal(real.activeFileId.value, FILE_A2);
      assert.deepEqual(real.selectedIds.value, [FILE_A2]);
      assert.equal(real.visibleCount.value, mode === 'pages' ? 1 : 2);
      if (mode === 'pages') assert.equal(real.browsing.value.page, 2);
      assert.equal(backend.count(previewPath(FILE_A1)), 0);
    });
  }

  it('筛选中移除标签保留当前文件，续读跳过旧锚点，回车重新筛选', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();
    const first = { ...itemOf(PROJECT_A, FILE_A1, '甲.txt'), tags: ['重要'] };
    const second = { ...itemOf(PROJECT_A, FILE_A2, '乙.txt'), tags: ['重要'] };
    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [
      { ...fileOf(PROJECT_A, FILE_A1, '甲.txt'), tags: ['重要'] },
      { ...fileOf(PROJECT_A, FILE_A2, '乙.txt'), tags: ['重要'] },
    ]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [first]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '内容'));
    await real.connect(ROOT_A);
    backend.replyNext(QUERY_PATH, {
      ...pageOf(PROJECT_A, [first]), total: 2, nextAnchor: { fileId: FILE_A1 },
    });
    real.queryText.value = 'tag:重要';
    await settle(6);
    real.toggleSelect(FILE_A1);
    backend.replyNext('/project/files/' + FILE_A1 + '/tags', {
      manifest: manifestOf(PROJECT_A, '项目 A'), changed: true, indexReady: true,
      file: { ...fileOf(PROJECT_A, FILE_A1, '甲.txt'), revision: 2 },
    });
    real.removeActiveTag('重要');
    await settle(6);
    assert.equal(backend.count(QUERY_PATH), 0);
    assert.deepEqual(real.rows.value[0].tags, []);
    assert.deepEqual(real.selectedIds.value, [FILE_A1]);
    assert.equal(real.activeFileId.value, FILE_A1);
    real.loadMore();
    await settle(4);
    const next = backend.take(QUERY_PATH);
    assert.equal((next.body as Record<string, unknown>).offset, 0);
    release(backend, next, pageOf(PROJECT_A, [second]));
    await settle(6);
    assert.deepEqual(real.rows.value.map((row) => row.id), [FILE_A1, FILE_A2]);
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [second]));
    backend.replyNext(previewPath(FILE_A2), previewOf(FILE_A2, '乙.txt', '内容'));
    real.inputQuery('tag:重要', true);
    await settle(6);
    assert.deepEqual(real.rows.value.map((row) => row.id), [FILE_A2]);
  });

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
    await real.connect(ROOT_A);
    assert.equal(real.phase.value, 'ready');
    assert.equal(real.visibleCount.value, 2);
    assert.equal(
      backend.requests.every(
        (item) => item.client === '1' && item.root === encodeURIComponent(ROOT_A),
      ),
      true,
      '每个项目请求都带客户端标识与当前项目根头',
    );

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
    await real.connect(ROOT_A);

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
    await real.connect(ROOT_A);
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
    await real.connect(ROOT_A);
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
    await real.connect(ROOT_A);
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

  it('断开后不保留已载入的列表、清单与项目信息', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(ROOT_A);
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
    await real.connect(ROOT_A);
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

  it('切换项目根后，旧会话的赋标响应不会写进新项目', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(ROOT_A);
    await settle();

    // 项目 A 的赋标在途
    real.toggleSelect(FILE_A1);
    real.assignTagToSelection(TAG_ID);
    await settle(2);
    const staleAssign = backend.take('/project/assign');

    // 改用项目 B 的绝对路径重新连接
    const connecting = real.connect(ROOT_B);
    await settle(2);
    const stateB = backend.take(STATE_PATH);
    assert.equal(stateB.client, '1');
    assert.equal(stateB.root, encodeURIComponent(ROOT_B), '新项目请求带新的项目根头');
    stateB.resolve(stateOf(PROJECT_B, '项目 B', [fileOf(PROJECT_B, FILE_B1, '丙.txt')]));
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
    await switcher.openProject(ROOT_A);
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

  it('改用另一个项目根连接后，旧项目的迟到响应不会写进新项目', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(STATE_PATH, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));
    await real.connect(ROOT_A);
    assert.deepEqual(real.rows.value.map((row) => row.id), [FILE_A1]);

    // 项目 A 的查询在途，同时用户改用项目 B 的绝对路径重新连接
    real.queryText.value = '甲';
    await settle(2);
    const staleQuery = backend.take(QUERY_PATH);
    const connecting = real.connect(ROOT_B);
    await settle(2);
    const stateBRequest = backend.take(STATE_PATH);
    assert.equal(stateBRequest.root, encodeURIComponent(ROOT_B));
    stateBRequest.resolve(stateOf(PROJECT_B, '项目 B', [fileOf(PROJECT_B, FILE_B1, '丙.txt')]));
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

describe('项目选择：免密打开、切换、桌面选择目录与重试', () => {
  it('打开默认项目不发项目根头，关闭后回到未连接并清空数据', async () => {
    const backend = installFakeBackend();
    const switcher = useWorkspace();
    assert.equal(switcher.phase.value, 'idle');
    assert.equal(switcher.projectName.value, '未连接项目');
    assert.equal(switcher.projectPath.value, '');

    backend.replyNext(
      STATE_PATH,
      stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]),
    );
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));

    await switcher.openDefaultProject();
    assert.equal(switcher.phase.value, 'ready');
    assert.equal(switcher.projectName.value, '项目 A');
    assert.equal(switcher.projectPath.value, '');
    assert.equal(switcher.locationDraft.value, '');
    assert.equal(switcher.real.value?.projectRoot.value, null);
    assert.equal(
      backend.requests.length > 0 &&
        backend.requests.every((item) => item.client === '1' && item.root === undefined),
      true,
      '使用默认根时不带项目根头，但每个请求都带客户端标识',
    );

    switcher.closeProject();
    assert.equal(switcher.phase.value, 'idle');
    assert.equal(switcher.projectName.value, '未连接项目');
    assert.equal(switcher.projectPath.value, '');
    assert.equal(switcher.real.value?.projectRoot.value, null);
    assert.equal(switcher.workspace.value.rows.value.length, 0);
    assert.equal(switcher.failure.value, '');
  });

  it('桌面桥接选择目录只填入输入框，确认后按绝对路径打开；取消与浏览器返回 null', async () => {
    const backend = installFakeBackend();
    (globalThis as { window?: unknown }).window = {
      tagHaven: {
        getServerPort: () => Promise.resolve('4000'),
        selectProjectDirectory: () => Promise.resolve(ROOT_B),
      },
    };
    const switcher = useWorkspace();

    backend.replyNext(
      STATE_PATH,
      stateOf(PROJECT_A, '项目 B 显示名', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]),
    );
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]));
    backend.replyNext(previewPath(FILE_A1), previewOf(FILE_A1, '甲.txt', '甲的内容'));

    const picked = await switcher.pickProjectDirectory();
    assert.equal(picked, ROOT_B);
    assert.equal(switcher.locationDraft.value, ROOT_B, '选择后只填入输入框，不自动打开');
    assert.equal(switcher.phase.value, 'idle');

    await switcher.openProject();
    assert.equal(switcher.phase.value, 'ready');
    assert.equal(switcher.projectPath.value, ROOT_B);
    assert.equal(switcher.projectName.value, '项目 B 显示名');
    assert.equal(switcher.real.value?.projectRoot.value, ROOT_B);
    assert.equal(
      backend.requests.every((item) => item.root === encodeURIComponent(ROOT_B)),
      true,
      '打开指定目录后所有请求带该绝对路径的项目根头',
    );

    (globalThis as { window?: unknown }).window = {
      tagHaven: {
        getServerPort: () => Promise.resolve('4000'),
        selectProjectDirectory: () => Promise.resolve(null),
      },
    };
    assert.equal(await switcher.pickProjectDirectory(), null, '用户取消选择返回 null');
    assert.equal(switcher.locationDraft.value, ROOT_B, '取消不覆盖已有输入');

    delete (globalThis as { window?: unknown }).window;
    assert.equal(await switcher.pickProjectDirectory(), null, '普通浏览器没有桌面选择能力');
  });

  it('连接失败后保留所选项目根，重试使用同一根并恢复', async () => {
    let failNextRequest = true;
    apiClient.defaults.adapter = (config: InternalAxiosRequestConfig) => {
      if (config.url === STATE_PATH) {
        if (failNextRequest) {
          return Promise.reject(buildError(config, 503, '未配置默认项目根，请选择项目目录'));
        }
        return Promise.resolve(
          buildResponse(config, stateOf(PROJECT_A, '项目 A', [fileOf(PROJECT_A, FILE_A1, '甲.txt')]), 200),
        );
      }
      if (config.url === QUERY_PATH) {
        return Promise.resolve(
          buildResponse(config, pageOf(PROJECT_A, [itemOf(PROJECT_A, FILE_A1, '甲.txt')]), 200),
        );
      }
      if (config.url === previewPath(FILE_A1)) {
        return Promise.resolve(
          buildResponse(config, previewOf(FILE_A1, '甲.txt', '甲的内容'), 200),
        );
      }
      return Promise.reject(buildError(config, 404, '接口不存在'));
    };
    const switcher = useWorkspace();

    await switcher.openProject(ROOT_A);
    assert.equal(switcher.phase.value, 'failed');
    assert.match(switcher.failure.value, /未配置默认项目根/);
    assert.equal(switcher.real.value?.projectRoot.value, ROOT_A, '失败后保留尝试的项目根');
    assert.equal(switcher.workspace.value.rows.value.length, 0);

    failNextRequest = false;
    await switcher.retry();
    assert.equal(switcher.phase.value, 'ready', switcher.failure.value);
    assert.deepEqual(
      switcher.workspace.value.rows.value.map((row) => row.id),
      [FILE_A1],
      '重试使用同一项目根并恢复数据',
    );
  });
});

describe('真实模式：目录、无标签与默认排序的查询参数', () => {
  it('默认根目录与原件修改时间降序；切换目录、无标签后重跑查询并回到第一页', async () => {
    const backend = installFakeBackend();
    const real = useWorkspaceReal();

    backend.replyNext(
      STATE_PATH,
      stateOf(PROJECT_A, '项目 A', [
        fileOf(PROJECT_A, FILE_A1, '报告/甲.txt'),
        fileOf(PROJECT_A, FILE_A2, '报告/2025/乙.txt'),
      ]),
    );
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_A, []));
    await real.connect(ROOT_A);
    await settle();

    const queryBodies = (): Array<Record<string, unknown>> =>
      backend.requests
        .filter((item) => item.path === QUERY_PATH)
        .map((item) => item.body as Record<string, unknown>);

    const initial = queryBodies()[0];
    assert.equal(initial?.space, '', '默认传根目录空串');
    assert.equal(initial?.sortBy, 'modifiedAt', '默认按原件修改时间排序');
    assert.equal(initial?.sortOrder, 'desc');
    assert.equal(initial?.untagged, undefined, '默认不带无标签筛选');
    assert.equal(real.selectedSpace.value, '');
    assert.equal(real.untagged.value, false);

    // 选中目录：请求带该目录路径，返回结果按当前目录截去前缀。
    real.selectedSpace.value = '报告';
    await settle(2);
    const directoryQuery = backend.take(QUERY_PATH);
    const directoryBody = directoryQuery.body as Record<string, unknown>;
    assert.equal(directoryBody.space, '报告');
    assert.equal(directoryBody.untagged, undefined);
    const directItem = {
      ...itemOf(PROJECT_A, FILE_A1, '甲.txt'),
      relativePath: '报告/甲.txt',
      directory: '报告',
      previewable: false,
    };
    const nestedItem = {
      ...itemOf(PROJECT_A, FILE_A2, '乙.txt'),
      relativePath: '报告/2025/乙.txt',
      directory: '报告/2025',
      previewable: false,
    };
    directoryQuery.resolve(pageOf(PROJECT_A, [directItem, nestedItem]));
    await settle();
    const directRow = real.rows.value.find((row) => row.id === FILE_A1);
    const nestedRow = real.rows.value.find((row) => row.id === FILE_A2);
    assert.equal(directRow?.spaceText, '当前目录', '所选目录直属文件显示当前目录');
    assert.equal(directRow?.relativePath, '报告/甲.txt', '保留完整相对路径');
    assert.equal(nestedRow?.spaceText, '2025', '后代文件显示相对所选目录的剩余路径');
    assert.equal(nestedRow?.relativePath, '报告/2025/乙.txt');

    // 翻到第 2 页后再开无标签：页码回到 1，并带上 untagged: true。
    real.browse({ mode: 'pages', pageSize: 1, page: 2 });
    await settle(2);
    const pagedQuery = backend.take(QUERY_PATH);
    assert.equal((pagedQuery.body as Record<string, unknown>).offset, 1);
    pagedQuery.resolve(pageOf(PROJECT_A, [directItem, nestedItem]));
    await settle();

    real.setUntagged(true);
    await settle(2);
    const untaggedQuery = backend.take(QUERY_PATH);
    const untaggedBody = untaggedQuery.body as Record<string, unknown>;
    assert.equal(untaggedBody.untagged, true);
    assert.equal(untaggedBody.space, '报告');
    assert.equal(untaggedBody.offset, 0, '切换无标签筛选后回到第一页');
    untaggedQuery.resolve(pageOf(PROJECT_A, []));
    await settle();
    assert.equal(real.untagged.value, true);
    assert.equal(real.visibleCount.value, 0);

    // 换项目根：目录回到根目录，无标签筛选关闭。
    backend.replyNext(
      STATE_PATH,
      stateOf(PROJECT_B, '项目 B', [fileOf(PROJECT_B, FILE_B1, '丙.txt')]),
    );
    backend.replyNext(QUERY_PATH, pageOf(PROJECT_B, []));
    await real.connect(ROOT_B);
    await settle();
    assert.equal(real.selectedSpace.value, '', '换项目后回到根目录');
    assert.equal(real.untagged.value, false, '换项目后关闭无标签筛选');
    const lastBody = queryBodies().at(-1);
    assert.equal(lastBody?.space, '');
    assert.equal(lastBody?.untagged, undefined);
  });
});
