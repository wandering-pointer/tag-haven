/**
 * 缺失原件重新绑定的状态层与请求契约回归。
 *
 * 覆盖范围：`missingFiles` 与 `rebindCandidates` 的来源、只在真实模式且原件缺失时可选、
 * 新路径必须来自已扫描的候选、请求体与项目请求头的契约（POST /api/project/rebind，带 fileId、
 * relativePath、expectedRevision 与 confirm:true）、成功后的状态更新与候选作废、
 * 修订冲突后重新载入、其它失败如实显示，以及会话切换（切换模式、换项目、后端断开）后
 * 迟到的响应不回写状态。最后确认整套流程里没有任何自动绑定。
 *
 * 边界：这里不启动真实后端，也不挂载 Vue 组件；请求由替换后的 axios 适配器按路径应答，
 * 不验证模板渲染、下拉框与二次确认框。真实接口由服务端测试覆盖，真实窗口里的交互仍需
 * 手工或端到端测试，本文件不替代它们。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/rebind.test.ts`
 * （共享包需已构建，前端源码按相对路径直接引用，不需要构建前端）。
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { apiClient, getDefaultAdapter } from '../src/api/client';
import type {
  CandidatesResponse,
  ProjectManifest,
  ProjectStateReady,
  PublicFile,
} from '../src/api/project';
import { useWorkspaceReal, type RealWorkspace } from '../src/workspace/useWorkspaceReal';
import { useWorkspaceDemo } from '../src/workspace/useWorkspaceDemo';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 项目 A 的项目根（占位绝对路径，不是真实目录）。 */
const ROOT_A = 'C:\\Projects\\rebind-project-a';

/** 项目 B 的项目根（占位绝对路径，不是真实目录）。 */
const ROOT_B = 'C:\\Projects\\rebind-project-b';

/** 项目 A 的标识。 */
const PROJECT_A = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 项目 B 的标识。 */
const PROJECT_B = 'bbbbbbbb-0000-4000-8000-000000000002';

/** 项目 A 里原件缺失的文件。 */
const MISSING_FILE = 'a-file-missing';

/** 项目 A 里原件在线的文件。 */
const PRESENT_FILE = 'a-file-present';

/** 项目 B 里的文件。 */
const PROJECT_B_FILE = 'b-file-1';

/** 缺失文件的旧路径。 */
const OLD_PATH = '报告/季度.md';

/** 未纳管的新原件路径。 */
const NEW_PATH = '归档/季度-移动后.md';

/** 另一个未纳管的新原件路径。 */
const OTHER_NEW_PATH = '归档/另一份.md';

/** 状态接口路径。 */
const STATE_PATH = '/project/state';

/** 查询接口路径。 */
const QUERY_PATH = '/project/query';

/** 候选接口路径。 */
const CANDIDATES_PATH = '/project/candidates';

/** 纳管接口路径。 */
const ADOPT_PATH = '/project/adopt';

/** 重新绑定接口路径。 */
const REBIND_PATH = '/project/rebind';

/** 等待若干次异步队列落地。 */
async function settle(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

/** 一次记录下来的请求。 */
interface RecordedRequest {
  /** 请求方法。 */
  method: string;
  /** 请求路径。 */
  path: string;
  /** 请求体；没有时为 undefined。 */
  body: unknown;
  /** 实际发出的客户端标识头。 */
  client: unknown;
  /** 实际发出的项目根头。 */
  root: unknown;
}

/** 一次被拦下等待手动放行的请求。 */
interface PendingRequest {
  /** 请求路径。 */
  path: string;
  /** 请求体。 */
  body: unknown;
  /** 放行：返回成功响应。 */
  resolve: (data: unknown) => void;
  /** 放行：按 HTTP 状态码失败。 */
  reject: (status: number, message: string) => void;
}

/** 针对某个路径的一次性覆盖。 */
type Override =
  | { kind: 'data'; data: unknown }
  | { kind: 'fail'; status: number; message: string }
  | { kind: 'hold' };

/** 内存里的假项目。 */
interface FakeProject {
  /** 项目标识。 */
  projectId: string;
  /** 项目显示名。 */
  name: string;
  /** 清单修订号。 */
  revision: number;
  /** 逐文件视图。 */
  files: PublicFile[];
  /** 未纳管的新原件路径。 */
  newPaths: string[];
}

/** 构造一份逐文件视图。 */
function fileOf(
  projectId: string,
  fileId: string,
  relativePath: string,
  present: boolean,
  revision = 1,
): PublicFile {
  return {
    formatVersion: 1,
    projectId,
    revision,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-02T00:00:00.000Z',
    fileId,
    relativePath,
    tags: [],
    present,
  };
}

/** 构造项目 A：一个原件缺失、一个原件在线，另有两个未纳管原件。 */
function createProjectA(): FakeProject {
  return {
    projectId: PROJECT_A,
    name: '项目 A',
    revision: 3,
    files: [
      fileOf(PROJECT_A, MISSING_FILE, OLD_PATH, false),
      fileOf(PROJECT_A, PRESENT_FILE, '笔记.txt', true),
    ],
    newPaths: [NEW_PATH, OTHER_NEW_PATH],
  };
}

/** 构造项目 B：只有一个原件在线的文件。 */
function createProjectB(): FakeProject {
  return {
    projectId: PROJECT_B,
    name: '项目 B',
    revision: 1,
    files: [fileOf(PROJECT_B, PROJECT_B_FILE, '丙.txt', true)],
    newPaths: [],
  };
}

/** 完整项目状态。 */
function stateOf(project: FakeProject): ProjectStateReady {
  return {
    status: 'ready',
    indexReady: true,
    indexGeneration: 1,
    manifest: {
      formatVersion: 1,
      projectId: project.projectId,
      revision: project.revision,
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-02T00:00:00.000Z',
      name: project.name,
      tags: [],
      groups: [],
    },
    files: project.files,
    missingIds: project.files.filter((file) => !file.present).map((file) => file.fileId),
    spaces: [{ path: '', parentPath: null, name: project.name }],
  };
}

/** 候选差异响应。 */
function candidatesOf(project: FakeProject): CandidatesResponse {
  return {
    newPaths: [...project.newPaths],
    missingIds: project.files.filter((file) => !file.present).map((file) => file.fileId),
    indexReady: true,
    indexGeneration: 1,
  };
}

/** 查询响应：把当前文件视图当成结果。 */
function pageOf(project: FakeProject) {
  const items = project.files.map((file) => ({
    fileId: file.fileId,
    relativePath: file.relativePath,
    fileName: file.relativePath.split('/').pop() ?? file.relativePath,
    directory: file.relativePath.includes('/')
      ? file.relativePath.slice(0, file.relativePath.lastIndexOf('/'))
      : '',
    updatedAt: file.updatedAt,
    revision: file.revision,
    sizeBytes: null,
    modifiedAt: null,
    present: file.present,
    previewable: file.present,
    tags: [],
  }));
  return {
    projectId: project.projectId,
    indexGeneration: 1,
    queryFingerprint: 'f',
    items,
    total: items.length,
    limit: 50,
    nextAnchor: null,
  };
}

/** 构造一次成功响应。 */
function okResponse(config: InternalAxiosRequestConfig, data: unknown) {
  return { data, status: 200, statusText: 'OK', headers: {}, config };
}

/** 构造一次按 axios 规则拒绝的错误。 */
function failError(
  config: InternalAxiosRequestConfig,
  status: number,
  message: string,
): Error {
  const error = new Error(`请求失败，状态码 ${status}`) as Error & {
    isAxiosError: boolean;
    response: unknown;
    config: unknown;
  };
  error.isAxiosError = true;
  error.response = {
    data: { statusCode: status, message },
    status,
    statusText: '',
    headers: {},
    config,
  };
  error.config = config;
  return error;
}

/** 按名称不区分大小写地读取请求头。 */
function headerOf(config: InternalAxiosRequestConfig, name: string): unknown {
  const headers = config.headers as unknown as Record<string, unknown>;
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

/** 服务端对重新绑定请求的最小校验：只接受约定的四个字段，并核对修订与候选。 */
function applyRebind(project: FakeProject, body: unknown): ProjectStateReady {
  const request = body as {
    fileId?: unknown;
    relativePath?: unknown;
    expectedRevision?: unknown;
    confirm?: unknown;
  };
  const keys = Object.keys(request as object).sort();
  assert.deepEqual(keys, ['confirm', 'expectedRevision', 'fileId', 'relativePath']);
  const file = project.files.find((item) => item.fileId === request.fileId);
  if (file === undefined || file.present) {
    throw { status: 404, message: '文件不存在或原件在原位置' };
  }
  if (request.expectedRevision !== file.revision) {
    throw { status: 409, message: '文件已被修改，请重新加载后再试' };
  }
  const newPath = request.relativePath;
  if (typeof newPath !== 'string' || !project.newPaths.includes(newPath)) {
    throw { status: 400, message: '新路径必须是未纳管的原件' };
  }
  if (request.confirm !== true) {
    throw { status: 400, message: '重新绑定需要显式确认' };
  }
  file.relativePath = newPath;
  file.present = true;
  file.revision += 1;
  project.newPaths = project.newPaths.filter((path) => path !== newPath);
  return stateOf(project);
}

/** 可手动放行的假后端。 */
interface FakeBackend {
  /** 全部到达过的请求。 */
  recorded: RecordedRequest[];
  /** 改掉后续请求应答的项目（模拟换项目连接）。 */
  switchProject: (next: FakeProject) => void;
  /** 让下一个到达该路径的请求被拦下。 */
  holdNext: (path: string) => void;
  /** 让下一个到达该路径的请求按状态码失败。 */
  failNext: (path: string, status: number, message: string) => void;
  /** 取出最早一个被拦下的请求。 */
  take: (path: string) => PendingRequest;
  /** 被拦下的请求数。 */
  count: (path: string) => number;
  /** 到达过该路径的请求数。 */
  recordedCount: (path: string) => number;
}

/** 装上假适配器：默认按路径立即应答，覆盖项优先。 */
function installFakeBackend(project: FakeProject): FakeBackend {
  const recorded: RecordedRequest[] = [];
  const pending: PendingRequest[] = [];
  const overrides = new Map<string, Override[]>();
  let current = project;

  const adapter: AxiosAdapter = (config: InternalAxiosRequestConfig) => {
    const path = config.url ?? '';
    const body = config.data === undefined ? undefined : JSON.parse(String(config.data));
    recorded.push({
      method: (config.method ?? 'get').toUpperCase(),
      path,
      body,
      client: headerOf(config, 'x-taghaven-client'),
      root: headerOf(config, 'x-taghaven-root'),
    });
    const queue = overrides.get(path);
    const override = queue?.shift();
    if (override?.kind === 'data') {
      return Promise.resolve(okResponse(config, override.data));
    }
    if (override?.kind === 'fail') {
      return Promise.reject(failError(config, override.status, override.message));
    }
    if (override?.kind === 'hold') {
      return new Promise((resolvePromise, rejectPromise) => {
        pending.push({
          path,
          body,
          resolve(data) {
            resolvePromise(okResponse(config, data));
          },
          reject(status, message) {
            rejectPromise(failError(config, status, message));
          },
        });
      });
    }
    if (path === STATE_PATH) {
      return Promise.resolve(okResponse(config, stateOf(current)));
    }
    if (path === QUERY_PATH) {
      return Promise.resolve(okResponse(config, pageOf(current)));
    }
    if (path === CANDIDATES_PATH) {
      return Promise.resolve(okResponse(config, candidatesOf(current)));
    }
    if (path === REBIND_PATH) {
      try {
        return Promise.resolve(okResponse(config, applyRebind(current, body)));
      } catch (failure) {
        const { status, message } = failure as { status: number; message: string };
        return Promise.reject(failError(config, status, message));
      }
    }
    if (path.endsWith('/preview')) {
      const preview = {
        fileId: '',
        relativePath: '',
        text: '内容',
        truncated: false,
        maxBytes: 1024,
      };
      return Promise.resolve(okResponse(config, preview));
    }
    return Promise.reject(failError(config, 404, '接口不存在'));
  };
  apiClient.defaults.adapter = adapter;

  /** 把覆盖项排进对应路径的队列。 */
  function push(path: string, override: Override): void {
    const queue = overrides.get(path) ?? [];
    queue.push(override);
    overrides.set(path, queue);
  }

  return {
    recorded,
    switchProject(next) {
      current = next;
    },
    holdNext(path) {
      push(path, { kind: 'hold' });
    },
    failNext(path, status, message) {
      push(path, { kind: 'fail', status, message });
    },
    take(path) {
      const index = pending.findIndex((item) => item.path === path);
      assert.ok(index >= 0, `没有被拦下的 ${path} 请求`);
      const [request] = pending.splice(index, 1);
      assert.ok(request);
      return request;
    },
    count(path) {
      return pending.filter((item) => item.path === path).length;
    },
    recordedCount(path) {
      return recorded.filter((item) => item.path === path).length;
    },
  };
}

/** 连上假项目并扫描候选，返回状态与后端。 */
async function connect(
  project: FakeProject,
): Promise<{ real: RealWorkspace; backend: FakeBackend }> {
  const backend = installFakeBackend(project);
  const real = useWorkspaceReal();
  await real.connect(ROOT_A);
  assert.equal(real.phase.value, 'ready', real.failure.value);
  await real.loadCandidates();
  assert.deepEqual(real.rebindCandidates.value, project.newPaths, '候选扫描结果已写入');
  return { real, backend };
}

/** 取出重新绑定请求的请求体。 */
function rebindBody(backend: FakeBackend): Record<string, unknown> {
  const request = backend.recorded.find((item) => item.path === REBIND_PATH);
  assert.ok(request, '没有发出重新绑定请求');
  assert.equal(request.method, 'POST');
  assert.equal(request.client, '1');
  assert.equal(request.root, encodeURIComponent(ROOT_A));
  return request.body as Record<string, unknown>;
}

afterEach(() => {
  apiClient.defaults.adapter = getDefaultAdapter();
  delete (globalThis as { window?: unknown }).window;
});

describe('重新绑定：可选范围', () => {
  it('只列出原件缺失的文件，候选来自已扫描的结果', async () => {
    const { real } = await connect(createProjectA());
    assert.deepEqual(
      real.missingFiles.value.map((file) => file.fileId),
      [MISSING_FILE],
      '原件在线的文件不在列表里',
    );
    assert.equal(real.missingFiles.value[0]?.relativePath, OLD_PATH);
    assert.equal(real.missingFiles.value[0]?.revision, 1);
    assert.deepEqual(real.rebindCandidates.value, [NEW_PATH, OTHER_NEW_PATH]);
  });

  it('没有扫描候选时没有可选路径，也不会自动绑定', async () => {
    const backend = installFakeBackend(createProjectA());
    const real = useWorkspaceReal();
    await real.connect(ROOT_A);
    assert.deepEqual(real.rebindCandidates.value, []);

    assert.equal(await real.rebind(MISSING_FILE, NEW_PATH), false);
    assert.equal(backend.recordedCount(REBIND_PATH), 0, '没有候选就不发请求');
    assert.equal(real.feedback.value?.ok, false);
    assert.match(real.feedback.value?.message ?? '', /未纳管原件/);
  });

  it('新路径不在候选里、文件不存在或原件在原位置时都不发请求', async () => {
    const { real, backend } = await connect(createProjectA());

    assert.equal(await real.rebind(MISSING_FILE, '归档/没扫描过的.md'), false);
    assert.match(real.feedback.value?.message ?? '', /未纳管原件/);

    assert.equal(await real.rebind('a-file-unknown', NEW_PATH), false);
    assert.match(real.feedback.value?.message ?? '', /已不在当前项目/);

    assert.equal(await real.rebind(PRESENT_FILE, NEW_PATH), false);
    assert.match(real.feedback.value?.message ?? '', /不需要重新绑定/);

    assert.equal(backend.recordedCount(REBIND_PATH), 0);
  });

  it('内存示例模式不提供重新绑定', () => {
    const demo = useWorkspaceDemo() as unknown as Record<string, unknown>;
    assert.equal(Object.hasOwn(demo, 'rebind'), false);
    assert.equal(Object.hasOwn(demo, 'missingFiles'), false);
    assert.equal(Object.hasOwn(demo, 'rebindCandidates'), false);
  });
});

describe('重新绑定：请求与状态', () => {
  it('成功时按契约发请求，并写回最新状态、作废候选', async () => {
    const project = createProjectA();
    const { real, backend } = await connect(project);

    assert.equal(await real.rebind(MISSING_FILE, NEW_PATH), true);
    assert.deepEqual(rebindBody(backend), {
      fileId: MISSING_FILE,
      relativePath: NEW_PATH,
      expectedRevision: 1,
      confirm: true,
    });
    assert.equal(real.feedback.value?.ok, true, real.feedback.value?.message);
    assert.match(real.feedback.value?.message ?? '', /重新绑定/);
    assert.deepEqual(real.missingFiles.value, [], '绑定后不再缺失');
    assert.deepEqual(real.rebindCandidates.value, [], '候选随绑定结果作废');
    assert.equal(real.busy.value, false);

    const bound = real.rows.value.find((row) => row.id === MISSING_FILE);
    assert.equal(bound?.present, true);
    assert.equal(bound?.name, '季度-移动后.md');
  });

  it('修订冲突时重新载入最新状态，并要求重新扫描候选', async () => {
    const project = createProjectA();
    const { real, backend } = await connect(project);

    // 另一个写入者先把文件修订推进了。
    project.files[0].revision = 2;
    backend.failNext(REBIND_PATH, 409, '文件已被修改，请重新加载后再试');

    assert.equal(await real.rebind(MISSING_FILE, NEW_PATH), false);
    assert.equal(real.feedback.value?.ok, false);
    assert.match(real.feedback.value?.message ?? '', /已重新载入最新状态/);
    assert.deepEqual(real.rebindCandidates.value, [], '冲突后候选作废，不能用过期路径重试');
    assert.equal(real.missingFiles.value[0]?.revision, 2, '以服务端为准');
    assert.equal(real.phase.value, 'ready');
    assert.equal(real.busy.value, false);
  });

  it('其它失败如实显示原因，不重新载入也不作废候选', async () => {
    const { real, backend } = await connect(createProjectA());
    backend.failNext(REBIND_PATH, 400, '新路径必须是未纳管的原件');

    assert.equal(await real.rebind(MISSING_FILE, NEW_PATH), false);
    assert.equal(real.feedback.value?.ok, false);
    assert.match(real.feedback.value?.message ?? '', /未纳管的原件/);
    assert.deepEqual(real.rebindCandidates.value, [NEW_PATH, OTHER_NEW_PATH], '候选仍可用');
    assert.equal(backend.recordedCount(STATE_PATH), 1, '只有连接时读过状态，没有重新载入');
  });

  it('索引不可用的 409 重新载入后，提示先重建索引', async () => {
    const project = createProjectA();
    const { real, backend } = await connect(project);
    backend.failNext(REBIND_PATH, 409, '索引不可用，请先重建索引后再修改项目');
    backend.holdNext(STATE_PATH);

    const pending = real.rebind(MISSING_FILE, NEW_PATH);
    await settle(2);
    backend.take(STATE_PATH).resolve({ ...stateOf(project), indexReady: false });
    assert.equal(await pending, false);

    assert.equal(real.indexReady.value, false, '以服务端为准');
    assert.equal(real.feedback.value?.ok, false);
    assert.match(real.feedback.value?.message ?? '', /重建索引/);
    assert.deepEqual(real.rebindCandidates.value, []);
  });

  it('连接、扫描、查询与纳管都不会触发自动绑定', async () => {
    const project = createProjectA();
    const backend = installFakeBackend(project);
    const real = useWorkspaceReal();
    await real.connect(ROOT_A);
    await real.loadCandidates();
    real.queryText.value = '报告';
    await settle();
    real.selectedSpace.value = '';
    await settle();
    await real.adopt(OTHER_NEW_PATH);

    assert.equal(backend.recordedCount(REBIND_PATH), 0, '没有任何自动绑定');
    assert.equal(real.missingFiles.value.length, 1, '缺失文件仍等用户明确选择');
  });
});

describe('重新绑定：会话切换后的迟到响应', () => {
  it('切到内存示例后，迟到的重新绑定响应不回写状态', async () => {
    const project = createProjectA();
    const { real, backend } = await connect(project);

    backend.holdNext(REBIND_PATH);
    const pending = real.rebind(MISSING_FILE, NEW_PATH);
    await settle(2);
    const inFlight = backend.take(REBIND_PATH);
    const recordedBefore = backend.recorded.length;

    real.invalidateSession();
    inFlight.resolve(stateOf(project));
    assert.equal(await pending, false);

    assert.equal(backend.recorded.length, recordedBefore, '迟到响应不应再发后续请求');
    assert.equal(real.missingFiles.value.length, 1, '状态没有被迟到的响应改写');
    assert.equal(real.missingFiles.value[0]?.relativePath, OLD_PATH);
  });

  it('换项目后，旧项目的重新绑定响应不会写进新项目', async () => {
    const projectA = createProjectA();
    const { real, backend } = await connect(projectA);

    backend.holdNext(REBIND_PATH);
    const pending = real.rebind(MISSING_FILE, NEW_PATH);
    await settle(2);
    const stale = backend.take(REBIND_PATH);

    // 换成项目 B：假后端改为应答项目 B 的状态与查询。
    const projectB = createProjectB();
    backend.switchProject(projectB);
    const connecting = real.connect(ROOT_B);
    await settle(2);
    await connecting;
    await settle();

    const lastState = [...backend.recorded].reverse().find((item) => item.path === STATE_PATH);
    assert.equal(lastState?.root, encodeURIComponent(ROOT_B), '切换项目后请求带新的项目根');

    stale.resolve(stateOf(projectA));
    assert.equal(await pending, false);

    assert.deepEqual(
      real.rows.value.map((row) => row.id),
      [PROJECT_B_FILE],
      '项目 A 的响应不应改动项目 B',
    );
    assert.deepEqual(real.missingFiles.value, [], '项目 B 没有缺失文件');
  });

  it('后端断开后，迟到的重新绑定响应不恢复任何数据', async () => {
    const project = createProjectA();
    const { real, backend } = await connect(project);

    backend.holdNext(REBIND_PATH);
    const pending = real.rebind(MISSING_FILE, NEW_PATH);
    await settle(2);
    const inFlight = backend.take(REBIND_PATH);

    // 后端退出：下一次请求的基址解析得到未就绪。
    (globalThis as { window?: unknown }).window = {
      tagHaven: { getServerPort: () => Promise.resolve('') },
    };
    real.queryText.value = '报告';
    await settle(2);
    assert.equal(real.phase.value, 'not-ready');

    inFlight.resolve(stateOf(project));
    assert.equal(await pending, false);
    await settle();

    assert.equal(real.phase.value, 'not-ready', '迟到的响应不应把阶段改回就绪');
    assert.deepEqual(real.missingFiles.value, []);
    assert.deepEqual(real.rebindCandidates.value, []);
  });

  it('后端已断开时发起重新绑定，直接进入未就绪', async () => {
    const { real } = await connect(createProjectA());
    (globalThis as { window?: unknown }).window = {
      tagHaven: { getServerPort: () => Promise.resolve('') },
    };

    assert.equal(await real.rebind(MISSING_FILE, NEW_PATH), false);
    assert.equal(real.phase.value, 'not-ready');
    assert.deepEqual(real.missingFiles.value, [], '断开后不保留任何旧项目数据');
  });
});
