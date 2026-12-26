/**
 * 标签与快捷组管理面板的状态层回归测试。
 *
 * 覆盖范围：`useWorkspaceReal` 暴露的词典操作（新建、改名、删除标签，新建、改名、删除快捷组，
 * 替换成员、重排顺序）、删除影响与排序的纯计算、请求的路径、请求头与请求体、清单冲突后重新载入、
 * 空名称与越界移动时不发请求，以及内存示例的独立词典管理。
 *
 * 边界：这里不挂载 Vue 组件，也不启动后端；请求由替换后的 axios 适配器按路径应答，
 * 不验证模板渲染、确认对话框与样式。真实接口与真实窗口里的行为仍由服务端测试与手工测试覆盖。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/tag-manager.test.ts`
 * （共享包需已构建，前端源码按相对路径直接引用，不需要构建前端）。
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { apiClient, getDefaultAdapter } from '../src/api/client';
import type {
  LexiconMutationResponse,
  ProjectGroup,
  ProjectManifest,
  ProjectStateReady,
  ProjectTag,
  PublicFile,
} from '../src/api/project';
import {
  movedGroupIds,
  deleteImpactOf,
  useWorkspaceReal,
  type RealWorkspace,
} from '../src/workspace/useWorkspaceReal';
import { useWorkspaceDemo } from '../src/workspace/useWorkspaceDemo';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 测试用项目根（占位绝对路径，不是真实目录）。 */
const ROOT = 'C:\\Projects\\tag-manager-project';

/** 标签标识：重要。 */
const TAG_IMPORTANT = 'tag-important';

/** 标签标识：归档。 */
const TAG_ARCHIVE = 'tag-archive';

/** 标签标识：旧版方案。 */
const TAG_OLD = 'tag-old';

/** 快捷组标识：待处理（重要 + 归档）。 */
const GROUP_INBOX = 'group-inbox';

/** 快捷组标识：归档（归档）。 */
const GROUP_ARCHIVE = 'group-archive';

/** 一次记录下来的请求。 */
interface RecordedRequest {
  /** 请求方法。 */
  method: string;
  /** 请求路径。 */
  url: string;
  /** 请求体；没有时为 undefined。 */
  body: unknown;
  /** 实际发出的客户端标识头。 */
  client: unknown;
  /** 实际发出的项目根头。 */
  root: unknown;
}

/** 内存里的假项目：每次写入直接改这里的清单。 */
interface FakeProject {
  /** 最新清单。 */
  manifest: ProjectManifest;
  /** 逐文件视图。 */
  files: PublicFile[];
}

/** 构造初始清单。 */
function createManifest(): ProjectManifest {
  const tags: ProjectTag[] = [
    { id: TAG_IMPORTANT, name: '重要' },
    { id: TAG_ARCHIVE, name: '归档' },
    { id: TAG_OLD, name: '旧版方案' },
  ];
  const groups: ProjectGroup[] = [
    { id: GROUP_INBOX, name: '待处理', tagIds: [TAG_IMPORTANT, TAG_ARCHIVE] },
    { id: GROUP_ARCHIVE, name: '归档组', tagIds: [TAG_ARCHIVE] },
  ];
  return {
    formatVersion: 1,
    projectId: 'project-1',
    revision: 3,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-02T00:00:00.000Z',
    name: '测试项目',
    tags,
    groups,
  };
}

/** 构造逐文件视图：两个文件带「重要」，一个带「归档」。 */
function createFiles(): PublicFile[] {
  const base = {
    formatVersion: 1,
    projectId: 'project-1',
    revision: 1,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-02T00:00:00.000Z',
    present: true,
  };
  return [
    { ...base, fileId: 'file-1', relativePath: '报告/季度.md', tags: ['重要'] },
    { ...base, fileId: 'file-2', relativePath: '报告/年度.md', tags: ['重要'] },
    { ...base, fileId: 'file-3', relativePath: '笔记.txt', tags: ['归档'] },
  ];
}

/** 按名称不区分大小写地读取请求头。 */
function headerOf(config: InternalAxiosRequestConfig, name: string): unknown {
  const headers = config.headers as unknown as Record<string, unknown>;
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

/** 构造一次成功响应。 */
function okResponse(config: InternalAxiosRequestConfig, data: unknown) {
  return { data, status: 200, statusText: 'OK', headers: {}, config };
}

/** 构造一次失败响应；按 axios 的规则抛出带 response 的错误。 */
function failResponse(config: InternalAxiosRequestConfig, status: number, message: string): never {
  const result = {
    data: { statusCode: status, message },
    status,
    statusText: '',
    headers: {},
    config,
  };
  const error = new Error(`请求失败，状态码 ${status}`) as Error & {
    isAxiosError: boolean;
    response: unknown;
    config: unknown;
  };
  error.isAxiosError = true;
  error.response = result;
  error.config = config;
  throw error;
}

/** 词典写入后的响应。 */
function mutationResponse(
  manifest: ProjectManifest,
  extras: { tag?: ProjectTag; group?: ProjectGroup } = {},
): LexiconMutationResponse {
  return { manifest, changed: true, ...extras, indexReady: true, indexGeneration: 7 };
}

/** 完整项目状态。 */
function readyState(project: FakeProject): ProjectStateReady {
  return {
    status: 'ready',
    indexReady: true,
    indexGeneration: 7,
    manifest: project.manifest,
    files: project.files,
    missingIds: [],
    spaces: [{ path: '', parentPath: null, name: project.manifest.name }],
  };
}

/** 解析请求体。 */
function bodyOf(config: InternalAxiosRequestConfig): unknown {
  return config.data === undefined ? undefined : JSON.parse(String(config.data));
}

/**
 * 安装一个按路径应答的适配器。
 * `overrides` 可以在默认行为之前拦截某个「方法 路径」：返回数据表示用它应答，
 * 抛出错误表示按 axios 的规则拒绝该请求，返回 undefined 表示交给默认处理。
 */
function installFakeBackend(
  project: FakeProject,
  overrides: Record<string, Override> = {},
): RecordedRequest[] {
  const recorded: RecordedRequest[] = [];
  const adapter: AxiosAdapter = (config) => {
    const method = (config.method ?? 'get').toUpperCase();
    const url = config.url ?? '';
    recorded.push({
      method,
      url,
      body: bodyOf(config),
      client: headerOf(config, 'x-taghaven-client'),
      root: headerOf(config, 'x-taghaven-root'),
    });
    const override = overrides[`${method} ${url}`];
    if (override) {
      const data = override(config);
      if (data !== undefined) {
        return Promise.resolve(okResponse(config, data));
      }
    }
    const manifest = project.manifest;
    if (method === 'GET' && url === '/project/state') {
      return Promise.resolve(okResponse(config, readyState(project)));
    }
    if (method === 'POST' && url === '/project/query') {
      const body = bodyOf(config) as { query: unknown };
      const items = body.query === null ? project.files : [];
      return Promise.resolve(
        okResponse(config, {
          projectId: manifest.projectId,
          indexGeneration: 7,
          queryFingerprint: 'f',
          items: items.map((file) => ({
            fileId: file.fileId,
            relativePath: file.relativePath,
            fileName: file.relativePath.split('/').pop() ?? file.relativePath,
            directory: '',
            updatedAt: file.updatedAt,
            revision: file.revision,
            sizeBytes: null,
            modifiedAt: null,
            present: file.present,
            previewable: false,
            tags: file.tags,
          })),
          total: items.length,
          limit: 50,
          nextAnchor: null,
        }),
      );
    }
    if (method === 'POST' && url === '/project/tags') {
      const body = bodyOf(config) as { name: string; expectedRevision: number };
      const tag: ProjectTag = { id: 'tag-new', name: body.name };
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        tags: [...manifest.tags, tag],
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest, { tag })));
    }
    if (method === 'PATCH' && url === `/project/tags/${TAG_IMPORTANT}`) {
      const body = bodyOf(config) as { name: string; expectedRevision: number };
      const tag: ProjectTag = { id: TAG_IMPORTANT, name: body.name };
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        tags: manifest.tags.map((item) => (item.id === TAG_IMPORTANT ? tag : item)),
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest, { tag })));
    }
    if (method === 'DELETE' && url === `/project/tags/${TAG_IMPORTANT}`) {
      const tag = manifest.tags.find((item) => item.id === TAG_IMPORTANT);
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        tags: manifest.tags.filter((item) => item.id !== TAG_IMPORTANT),
        groups: manifest.groups.map((group) => ({
          ...group,
          tagIds: group.tagIds.filter((id) => id !== TAG_IMPORTANT),
        })),
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest, { tag })));
    }
    if (method === 'POST' && url === '/project/groups') {
      const body = bodyOf(config) as { name: string; expectedRevision: number };
      const group: ProjectGroup = { id: 'group-new', name: body.name, tagIds: [] };
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        groups: [...manifest.groups, group],
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest, { group })));
    }
    if (method === 'PATCH' && url === `/project/groups/${GROUP_INBOX}`) {
      const body = bodyOf(config) as { name: string; expectedRevision: number };
      const group: ProjectGroup = { ...manifest.groups[0], name: body.name };
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        groups: manifest.groups.map((item) => (item.id === GROUP_INBOX ? group : item)),
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest, { group })));
    }
    if (method === 'PUT' && url === `/project/groups/${GROUP_INBOX}/tags`) {
      const body = bodyOf(config) as { tagIds: string[]; expectedRevision: number };
      const group: ProjectGroup = { ...manifest.groups[0], tagIds: body.tagIds };
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        groups: manifest.groups.map((item) => (item.id === GROUP_INBOX ? group : item)),
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest, { group })));
    }
    if (method === 'PUT' && url === '/project/groups/order') {
      const body = bodyOf(config) as { groupIds: string[]; expectedRevision: number };
      const byId = new Map(manifest.groups.map((group) => [group.id, group]));
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        groups: body.groupIds
          .map((id) => byId.get(id))
          .filter((group): group is ProjectGroup => group !== undefined),
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest)));
    }
    if (method === 'DELETE' && url === `/project/groups/${GROUP_ARCHIVE}`) {
      const group = manifest.groups.find((item) => item.id === GROUP_ARCHIVE);
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        groups: manifest.groups.filter((item) => item.id !== GROUP_ARCHIVE),
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest, { group })));
    }
    return failResponse(config, 404, '接口不存在');
  };
  apiClient.defaults.adapter = adapter;
  return recorded;
}

/** 路径拦截：返回数据表示用它应答，抛出错误表示拒绝该请求，返回 undefined 表示交给默认处理。 */
type Override = (config: InternalAxiosRequestConfig) => unknown;

/** 建一个连上假项目的真实模式状态。 */
async function connect(
  project: FakeProject,
  overrides?: Record<string, Override>,
): Promise<{
  real: RealWorkspace;
  recorded: RecordedRequest[];
}> {
  const recorded = installFakeBackend(project, overrides);
  const real = useWorkspaceReal();
  await real.connect(ROOT);
  assert.equal(real.phase.value, 'ready', real.failure.value);
  recorded.length = 0;
  return { real, recorded };
}

/** 找出某个方法与路径的请求。 */
function findRequest(recorded: RecordedRequest[], method: string, url: string): RecordedRequest {
  const hit = recorded.find((item) => item.method === method && item.url === url);
  assert.ok(hit, `没有发出 ${method} ${url}`);
  return hit;
}

afterEach(() => {
  apiClient.defaults.adapter = getDefaultAdapter();
});

describe('标签管理：纯计算', () => {
  it('删除影响列出会被移出的快捷组与仍带着它的文件数', () => {
    const manifest = createManifest();
    const files = createFiles();
    assert.deepEqual(deleteImpactOf(manifest, files, TAG_IMPORTANT), {
      groupNames: ['待处理'],
      fileCount: 2,
    });
    assert.deepEqual(deleteImpactOf(manifest, files, TAG_OLD), {
      groupNames: [],
      fileCount: 0,
    });
  });

  it('上移下移只交换相邻两项，两端与找不到时没有可提交的顺序', () => {
    const ids = [GROUP_INBOX, GROUP_ARCHIVE];
    assert.deepEqual(movedGroupIds(ids, GROUP_ARCHIVE, 'up'), [GROUP_ARCHIVE, GROUP_INBOX]);
    assert.deepEqual(movedGroupIds(ids, GROUP_INBOX, 'down'), [GROUP_ARCHIVE, GROUP_INBOX]);
    assert.deepEqual(movedGroupIds(['a', 'b', 'c'], 'a', 2), ['b', 'c', 'a']);
    assert.deepEqual(movedGroupIds(['a', 'b', 'c'], 'c', 0), ['c', 'a', 'b']);
    assert.equal(movedGroupIds(ids, GROUP_INBOX, 0), null);
    assert.equal(movedGroupIds(ids, GROUP_INBOX, ids.length), null);
    assert.equal(movedGroupIds(ids, GROUP_INBOX, 'up'), null);
    assert.equal(movedGroupIds(ids, GROUP_ARCHIVE, 'down'), null);
    assert.equal(movedGroupIds(ids, 'group-missing', 'up'), null);
    assert.equal(movedGroupIds([GROUP_INBOX], GROUP_INBOX, 'down'), null);
    assert.deepEqual(ids, [GROUP_INBOX, GROUP_ARCHIVE], '不修改传入的数组');
  });

  it('示例预设和组仅修改内存清单，不改文件标签', async () => {
    const demo = useWorkspaceDemo();
    const lexicon = demo.lexicon;
    const tag = lexicon.tags.value[0];
    const old = tag.name;
    const count = lexicon.tagFileCounts.value[tag.id];
    assert.ok(count > 0);
    assert.equal(await lexicon.renameTag(tag.id, '新名称'), true);
    assert.equal(lexicon.tagFileCounts.value[tag.id], 0);
    assert.ok(demo.usedTags.value.some((item) => item.name === old && item.count === count));
    assert.equal(await lexicon.createTag('新名称'), false);
    assert.equal(await lexicon.createGroup('演示组'), true);
    const group = lexicon.groups.value.at(-1)!;
    assert.equal(await lexicon.setGroupTags(group.id, [tag.id]), true);
    assert.equal(await lexicon.moveGroup(group.id, 0), true);
    assert.equal(lexicon.groups.value[0].id, group.id);
    assert.equal(await lexicon.deleteTag(tag.id), true);
    assert.deepEqual(group.tagIds, []);
    assert.equal(await lexicon.deleteGroup(group.id), true);
    assert.equal(useWorkspaceDemo().lexicon.tags.value[0].name, old);
  });
});

describe('标签管理：请求与状态', () => {
  it('新建与改名标签带修订号与项目请求头，并写回最新清单', async () => {
    const project: FakeProject = { manifest: createManifest(), files: createFiles() };
    const { real, recorded } = await connect(project);

    assert.equal(await real.lexicon.createTag('  待办  '), true);
    const created = findRequest(recorded, 'POST', '/project/tags');
    assert.deepEqual(created.body, { name: '待办', expectedRevision: 3 });
    assert.equal(created.client, '1');
    assert.equal(created.root, encodeURIComponent(ROOT));
    assert.equal(real.lexicon.tags.value.some((tag) => tag.name === '待办'), true);
    assert.equal(real.feedback.value?.ok, true);

    assert.equal(await real.lexicon.renameTag(TAG_IMPORTANT, '紧急'), true);
    const renamed = findRequest(recorded, 'PATCH', `/project/tags/${TAG_IMPORTANT}`);
    assert.deepEqual(renamed.body, { name: '紧急', expectedRevision: 4 });
    assert.equal(
      real.lexicon.tags.value.find((tag) => tag.id === TAG_IMPORTANT)?.name,
      '紧急',
    );
    assert.deepEqual(
      real.usedTags.value.find((entry) => entry.name === '重要'),
      { name: '重要', count: 2 },
      '预设改名不改变文件标签',
    );
    assert.equal(real.busy.value, false, '操作结束后不再处于忙碌状态');
  });

  it('空名称不发请求，只给提示', async () => {
    const project: FakeProject = { manifest: createManifest(), files: createFiles() };
    const { real, recorded } = await connect(project);

    assert.equal(await real.lexicon.createTag('   '), false);
    assert.equal(await real.lexicon.createGroup(''), false);
    assert.equal(recorded.length, 0);
    assert.equal(real.feedback.value?.ok, false);
    assert.match(real.feedback.value?.message ?? '', /不能为空/);
  });

  it('删除预设前给出影响，删除后它从清单与快捷组移除但文件标签保留', async () => {
    const project: FakeProject = { manifest: createManifest(), files: createFiles() };
    const { real, recorded } = await connect(project);

    assert.deepEqual(real.lexicon.deleteImpact(TAG_IMPORTANT), {
      groupNames: ['待处理'],
      fileCount: 2,
    });
    assert.equal(await real.lexicon.deleteTag(TAG_IMPORTANT), true);
    assert.deepEqual(findRequest(recorded, 'DELETE', `/project/tags/${TAG_IMPORTANT}`).body, {
      expectedRevision: 3,
    });
    const tag = real.lexicon.tags.value.find((item) => item.id === TAG_IMPORTANT);
    assert.equal(tag, undefined, '删除后预设从清单中移除');
    const inbox = real.lexicon.groups.value.find((group) => group.id === GROUP_INBOX);
    assert.equal(
      inbox?.tagIds.includes(TAG_IMPORTANT),
      false,
      '删除后移出快捷组',
    );
    assert.equal(
      real.tagsInUse.value.some((entry) => entry.tag.id === TAG_IMPORTANT),
      false,
      '删除后预设不再出现在面板里',
    );
    assert.deepEqual(
      real.usedTags.value.find((entry) => entry.name === '重要'),
      { name: '重要', count: 2 },
      '文件上的同名标签不受删除影响',
    );
    assert.equal(
      real.tagOptions.value.includes('重要'),
      true,
      '实际文件标签仍可作为筛选候选',
    );
  });

  it('快捷组的新建、改名、成员替换与删除', async () => {
    const project: FakeProject = { manifest: createManifest(), files: createFiles() };
    const { real, recorded } = await connect(project);

    assert.equal(await real.lexicon.createGroup('周报'), true);
    assert.deepEqual(findRequest(recorded, 'POST', '/project/groups').body, {
      name: '周报',
      expectedRevision: 3,
    });

    assert.equal(await real.lexicon.renameGroup(GROUP_INBOX, '收件箱'), true);
    assert.deepEqual(findRequest(recorded, 'PATCH', `/project/groups/${GROUP_INBOX}`).body, {
      name: '收件箱',
      expectedRevision: 4,
    });

    assert.equal(await real.lexicon.setGroupTags(GROUP_INBOX, [TAG_ARCHIVE]), true);
    assert.deepEqual(findRequest(recorded, 'PUT', `/project/groups/${GROUP_INBOX}/tags`).body, {
      tagIds: [TAG_ARCHIVE],
      expectedRevision: 5,
    });
    assert.deepEqual(
      real.lexicon.groups.value.find((group) => group.id === GROUP_INBOX)?.tagIds,
      [TAG_ARCHIVE],
    );

    assert.equal(await real.lexicon.deleteGroup(GROUP_ARCHIVE), true);
    assert.deepEqual(findRequest(recorded, 'DELETE', `/project/groups/${GROUP_ARCHIVE}`).body, {
      expectedRevision: 6,
    });
    assert.equal(
      real.lexicon.groups.value.some((group) => group.id === GROUP_ARCHIVE),
      false,
    );
    assert.equal(
      real.lexicon.tags.value.some((tag) => tag.id === TAG_ARCHIVE),
      true,
      '删除快捷组不影响组内标签',
    );
  });

  it('重排快捷组提交全部标识的排列；两端与只有一个组时不发请求', async () => {
    const project: FakeProject = { manifest: createManifest(), files: createFiles() };
    const { real, recorded } = await connect(project);

    assert.equal(await real.lexicon.moveGroup(GROUP_INBOX, 'up'), false, '已在最前');
    assert.equal(await real.lexicon.moveGroup(GROUP_ARCHIVE, 'down'), false, '已在最后');
    assert.equal(recorded.length, 0);

    assert.equal(await real.lexicon.moveGroup(GROUP_ARCHIVE, 'up'), true);
    assert.deepEqual(findRequest(recorded, 'PUT', '/project/groups/order').body, {
      groupIds: [GROUP_ARCHIVE, GROUP_INBOX],
      expectedRevision: 3,
    });
    assert.deepEqual(
      real.lexicon.groups.value.map((group) => group.id),
      [GROUP_ARCHIVE, GROUP_INBOX],
    );

    // 删到只剩一个组后，任何方向都没有可提交的顺序。
    assert.equal(await real.lexicon.deleteGroup(GROUP_ARCHIVE), true);
    recorded.length = 0;
    assert.equal(await real.lexicon.moveGroup(GROUP_INBOX, 'up'), false);
    assert.equal(await real.lexicon.moveGroup(GROUP_INBOX, 'down'), false);
    assert.equal(recorded.length, 0);
  });

  it('清单冲突后重新载入最新清单，不覆盖成旧数据', async () => {
    const project: FakeProject = { manifest: createManifest(), files: createFiles() };
    let conflicted = false;
    const { real, recorded } = await connect(project, {
      'POST /project/tags': (config) => {
        if (!conflicted) {
          conflicted = true;
          // 另一个写入者先把清单推进了；服务端以 409 拒绝这次请求。
          project.manifest = {
            ...project.manifest,
            revision: project.manifest.revision + 1,
            tags: [
              ...project.manifest.tags,
              { id: 'tag-other', name: '别人的标签' },
            ],
          };
          return failResponse(config, 409, '项目清单已被修改，请重新加载后再试');
        }
        return undefined;
      },
    });

    assert.equal(await real.lexicon.createTag('我的标签'), false);
    assert.equal(real.feedback.value?.ok, false);
    assert.match(real.feedback.value?.message ?? '', /已重新载入最新清单/);
    assert.equal(
      real.lexicon.tags.value.some((tag) => tag.name === '别人的标签'),
      true,
      '冲突后以服务端为准',
    );
    assert.equal(real.lexicon.tags.value.some((tag) => tag.name === '我的标签'), false);
    assert.equal(real.phase.value, 'ready', '重新载入后仍连着项目');
    assert.equal(
      recorded.filter((item) => item.method === 'GET' && item.url === '/project/state').length,
      1,
      '冲突后重新读取了一次项目状态',
    );
  });

  it('索引不可用时服务端拒绝写入，原因如实显示', async () => {
    const project: FakeProject = { manifest: createManifest(), files: createFiles() };
    const { real } = await connect(project);
    apiClient.defaults.adapter = ((config: InternalAxiosRequestConfig) => {
      if (config.url === '/project/state') {
        return Promise.resolve(okResponse(config, readyState(project)));
      }
      if (config.url === '/project/query') {
        return Promise.resolve(
          okResponse(config, {
            projectId: project.manifest.projectId,
            indexGeneration: 7,
            queryFingerprint: 'f',
            items: [],
            total: 0,
            limit: 50,
            nextAnchor: null,
          }),
        );
      }
      return failResponse(config, 409, '索引不可用，请先重建索引后再修改项目');
    }) as AxiosAdapter;
    await real.reload();
    assert.equal(await real.lexicon.createTag('待办'), false);
    assert.equal(real.feedback.value?.ok, false);
    assert.match(real.feedback.value?.message ?? '', /索引不可用/);
    assert.equal(real.lexicon.tags.value.length, 3, '清单保持原样');
    assert.equal(real.phase.value, 'ready', '索引不可用不是连接失败');
  });
});
