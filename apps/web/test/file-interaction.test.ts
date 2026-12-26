/**
 * 文件列表点击与标签拖拽规则的回归测试。
 *
 * 覆盖范围：文件行点击判定（勾选框与普通区域）、单个标签拖拽载荷的写入与解析、
 * 拖到搜索栏生成的精确筛选条件，以及把拖入的标签加入快捷组时复用预设或创建预设、
 * 不重复加入、不修改文件标签的行为（内存示例与真实模式）。
 *
 * 边界：这里不挂载 Vue 组件，不验证模板事件绑定、浏览器原生拖放过程与样式；
 * 这些交互仍需在真实窗口里手工验证。本文件不替代它们。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/file-interaction.test.ts`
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
  beginMove,
  endMove,
  fileEffect,
  readFileDrop,
  clearDragPayload,
  getDragPayload,
  startNameDrag,
  takeDragPayload,
  type DragPayload,
} from '../src/workspace/dragState';
import { isRowControlTarget } from '../src/workspace/rowActivation';
import { tagNameOfDragPayload } from '../src/workspace/tagDrop';
import { useWorkspaceReal, type RealWorkspace } from '../src/workspace/useWorkspaceReal';
import { useWorkspaceDemo } from '../src/workspace/useWorkspaceDemo';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

describe('文件拖放与标签载荷隔离', () => {
  it('起拖勾选项时携带整组，其他项单独移动，取消后不能复用', () => {
    const types: string[] = [];
    const data = { types, setData: (type: string) => types.push(type) } as unknown as DataTransfer;
    assert.equal(beginMove(data, 'b', ['a', 'b']), 2);
    assert.equal(fileEffect(data), 'move');
    assert.equal(getDragPayload(), null);
    assert.deepEqual(readFileDrop(data), { ids: ['b', 'a'] });
    assert.equal(readFileDrop(data), null);
    assert.equal(beginMove(data, 'c', ['a', 'b']), 1);
    assert.deepEqual(readFileDrop(data), { ids: ['c'] });
    beginMove(data, 'a', []);
    endMove();
    assert.equal(fileEffect(data), null);
  });

  it('保留外部多文件与空文件，跳过目录占位，忽略纯文本', () => {
    const files = [new File([], 'empty'), new File([], 'dir'), new File(['a'], 'a')];
    const data = {
      files, types: ['Files'],
      items: files.map((file) => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: file.name === 'dir' }) })),
    } as unknown as DataTransfer;
    assert.equal(fileEffect(data), 'copy');
    assert.deepEqual(readFileDrop(data), { files: [files[0], files[2]] });
    assert.equal(readFileDrop({ types: ['text/plain'] } as DataTransfer), null);
  });
});

/** 测试用项目根（占位绝对路径，不是真实目录）。 */
const ROOT = 'C:\\Projects\\file-interaction-project';

/** 标签标识：重要。 */
const TAG_IMPORTANT = 'tag-important';

/** 标签标识：归档。 */
const TAG_ARCHIVE = 'tag-archive';

/** 快捷组标识：待处理（重要 + 归档）。 */
const GROUP_INBOX = 'group-inbox';

/** 快捷组标识：归档组（归档）。 */
const GROUP_ARCHIVE = 'group-archive';

/** 模拟一次拖拽事件，记录 dataTransfer 写入。 */
function fakeDragEvent(): {
  event: DragEvent;
  transfer: { effectAllowed: string; formats: Array<[string, string]> };
} {
  const transfer = {
    effectAllowed: '',
    formats: [] as Array<[string, string]>,
    setData(format: string, data: string) {
      transfer.formats.push([format, data]);
    },
  };
  return { event: { dataTransfer: transfer } as unknown as DragEvent, transfer };
}

/** 构造含预设标签与快捷组的清单。 */
function createManifest(): ProjectManifest {
  const tags: ProjectTag[] = [
    { id: TAG_IMPORTANT, name: '重要' },
    { id: TAG_ARCHIVE, name: '归档' },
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

/** 构造逐文件视图：两个文件带「重要」，一个带「归档」，一个带非预设标签。 */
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
    { ...base, fileId: 'file-3', relativePath: '笔记.txt', tags: ['归档', '自建'] },
  ];
}

/** 内存里的假项目：每次写入直接改这里的清单。 */
interface FakeProject {
  manifest: ProjectManifest;
  files: PublicFile[];
}

/** 一次记录下来的请求。 */
interface RecordedRequest {
  method: string;
  url: string;
  body: unknown;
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

/** 解析请求体。 */
function bodyOf(config: InternalAxiosRequestConfig): unknown {
  return config.data === undefined ? undefined : JSON.parse(String(config.data));
}

/** 标签或快捷组写入后的响应。 */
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

/** 统计请求。 */
function installFakeBackend(project: FakeProject): RecordedRequest[] {
  const recorded: RecordedRequest[] = [];
  const adapter: AxiosAdapter = (config) => {
    const method = (config.method ?? 'get').toUpperCase();
    const url = config.url ?? '';
    recorded.push({ method, url, body: bodyOf(config) });
    const manifest = project.manifest;
    if (method === 'GET' && url === '/project/state') {
      return Promise.resolve(okResponse(config, readyState(project)));
    }
    if (method === 'POST' && url === '/project/query') {
      return Promise.resolve(
        okResponse(config, {
          projectId: manifest.projectId,
          indexGeneration: 7,
          queryFingerprint: 'f',
          items: project.files.map((file) => ({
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
          total: project.files.length,
          limit: 50,
          nextAnchor: null,
        }),
      );
    }
    if (method === 'POST' && url === '/project/tags') {
      const body = bodyOf(config) as { name: string; expectedRevision: number };
      const tag: ProjectTag = { id: `tag-${body.name}`, name: body.name };
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        tags: [...manifest.tags, tag],
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest, { tag })));
    }
    const groupTagsPrefix = '/project/groups/';
    const groupTagsSuffix = '/tags';
    if (
      method === 'PUT' &&
      url.startsWith(groupTagsPrefix) &&
      url.endsWith(groupTagsSuffix)
    ) {
      const groupId = decodeURIComponent(
        url.slice(groupTagsPrefix.length, url.length - groupTagsSuffix.length),
      );
      const body = bodyOf(config) as { tagIds: string[]; expectedRevision: number };
      const existing = manifest.groups.find((item) => item.id === groupId);
      if (existing === undefined) {
        return failResponse(config, 404, '快捷组不存在');
      }
      const group: ProjectGroup = { ...existing, tagIds: body.tagIds };
      project.manifest = {
        ...manifest,
        revision: manifest.revision + 1,
        groups: manifest.groups.map((item) => (item.id === groupId ? group : item)),
      };
      return Promise.resolve(okResponse(config, mutationResponse(project.manifest, { group })));
    }
    return failResponse(config, 404, '接口不存在');
  };
  apiClient.defaults.adapter = adapter;
  return recorded;
}

/** 建一个连上假项目的真实模式状态。 */
async function connect(project: FakeProject): Promise<{
  real: RealWorkspace;
  recorded: RecordedRequest[];
}> {
  const recorded = installFakeBackend(project);
  const real = useWorkspaceReal();
  await real.connect(ROOT);
  assert.equal(real.phase.value, 'ready', real.failure.value);
  recorded.length = 0;
  return { real, recorded };
}

afterEach(() => {
  apiClient.defaults.adapter = getDefaultAdapter();
  clearDragPayload();
});

/** 等待一次预刷新队列落地。 */
async function settle(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('文件交互：文件行点击判定', () => {
  it('勾选框等行内控件内的点击不触发行激活', () => {
    const control = {
      closest: (selector: string) => (selector === '[data-row-control]' ? {} : null),
    };
    assert.equal(isRowControlTarget(control), true);
    const inputInside = {
      closest: (selector: string) => (selector === '[data-row-control]' ? {} : null),
    };
    assert.equal(isRowControlTarget(inputInside), true, '勾选框内层元素也能追溯到控件容器');
  });

  it('文件主体、标签与行内空白按普通区域处理', () => {
    const outside = { closest: (selector: string) => (selector === '[data-row-control]' ? null : null) };
    assert.equal(isRowControlTarget(outside), false);
    assert.equal(isRowControlTarget(null), false);
    assert.equal(isRowControlTarget('文本节点'), false);
    assert.equal(isRowControlTarget({}), false, '没有 DOM closest 能力的对象不视为控件');
  });
});

describe('文件交互：标签拖拽载荷', () => {
  it('开始拖单个标签时写入名称载荷与 text/plain，并按复制效果拖动', () => {
    const { event, transfer } = fakeDragEvent();
    startNameDrag(event, '重要');
    assert.deepEqual(getDragPayload(), { kind: 'name', name: '重要' });
    assert.equal(transfer.effectAllowed, 'copy');
    assert.deepEqual(transfer.formats, [['text/plain', '重要']]);
    assert.deepEqual(takeDragPayload(), { kind: 'name', name: '重要' });
    assert.equal(getDragPayload(), null, '落点取出后载荷清空');
  });

  it('从名称载荷解析标签名会去掉首尾空白，空名称返回 null', () => {
    const tags = [{ id: TAG_IMPORTANT, name: '重要' }];
    assert.equal(tagNameOfDragPayload({ kind: 'name', name: '  重要  ' }, tags), '重要');
    assert.equal(tagNameOfDragPayload({ kind: 'name', name: '   ' }, tags), null);
    assert.equal(tagNameOfDragPayload({ kind: 'name', name: '带\u0000控制符' }, tags), null);
  });

  it('预设标识载荷按标识解析名称，未知标识、快捷组载荷与空载荷不适用', () => {
    const tags = [{ id: TAG_IMPORTANT, name: '重要' }];
    assert.equal(tagNameOfDragPayload({ kind: 'tag', tagId: TAG_IMPORTANT }, tags), '重要');
    assert.equal(tagNameOfDragPayload({ kind: 'tag', tagId: 'tag-missing' }, tags), null);
    assert.equal(tagNameOfDragPayload({ kind: 'group', groupId: GROUP_INBOX }, tags), null);
    assert.equal(tagNameOfDragPayload(null, tags), null);
  });
});

describe('文件交互：拖到搜索栏', () => {
  it('按标签名替换当前搜索内容，内存示例按该标签筛出文件且不切换清空', async () => {
    const demo = useWorkspaceDemo();
    const presets = demo.tagsInUse.value.map((entry) => entry.tag);
    const name = tagNameOfDragPayload({ kind: 'name', name: '重要' }, presets);
    assert.equal(name, '重要');
    demo.queryText.value = '报告';
    await settle();
    demo.searchByTag(name as string);
    await settle();
    assert.equal(demo.queryText.value, 'tag:"重要"', '替换原搜索内容而不是追加');
    assert.equal(demo.queryError.value, null);
    assert.ok(demo.rows.value.length > 0, '应筛出带该标签的文件');
    assert.equal(
      demo.rows.value.every((row) => row.tags.some((tag) => tag.name === '重要')),
      true,
    );
    demo.searchByTag('重要');
    await settle();
    assert.equal(demo.queryText.value, 'tag:"重要"', '同一标签再次拖入仍保持筛选，不切换清空');
  });

  it('标签名含空格、运算符与引号时写成带引号转义的精确条件', async () => {
    const demo = useWorkspaceDemo();
    demo.searchByTag('灵感 + 参考');
    await settle();
    assert.equal(demo.queryText.value, 'tag:"灵感 + 参考"');
    assert.equal(demo.queryError.value, null);
    demo.searchByTag('引号"与\\反斜线');
    await settle();
    assert.equal(demo.queryText.value, 'tag:"引号\\"与\\\\反斜线"');
    assert.equal(demo.queryError.value, null);
  });

  it('真实模式拖入标签替换查询并触发查询请求', async () => {
    const project: FakeProject = { manifest: createManifest(), files: createFiles() };
    const { real, recorded } = await connect(project);
    real.queryText.value = '报告';
    await settle();
    recorded.length = 0;
    real.searchByTag('重要');
    await settle();
    assert.equal(real.queryText.value, 'tag:"重要"');
    assert.equal(
      recorded.some((item) => item.method === 'POST' && item.url === '/project/query'),
      true,
      '替换查询后应重新请求结果',
    );
  });
});

describe('文件交互：把标签拖到常用组', () => {
  it('内存示例中已有预设加入组尾，未建预设时自动创建，不改文件标签', async () => {
    const demo = useWorkspaceDemo();
    const group = demo.groupsWithTags.value[0];
    assert.ok(group !== undefined, '示例项目应有常用组');
    const existing = group.tags[0];
    assert.ok(existing !== undefined, '示例组应有成员');
    const groupId = group.group.id;
    const fileTagsBefore = demo.rows.value.map((row) => ({
      id: row.id,
      tags: row.tags.map((tag) => tag.name),
    }));

    assert.equal(await demo.addTagToGroup(groupId, existing.name), true, '已在组内视为成功');
    assert.match(demo.feedback.value?.message ?? '', /已在快捷组/);
    assert.deepEqual(
      demo.groupsWithTags.value.find((item) => item.group.id === groupId)?.group.tagIds,
      group.group.tagIds,
      '不重复加入已有成员',
    );

    assert.equal(await demo.addTagToGroup(groupId, '拖入新标签'), true);
    assert.equal(demo.feedback.value?.ok, true);
    assert.match(demo.feedback.value?.message ?? '', /加入快捷组/);
    const updated = demo.groupsWithTags.value.find((item) => item.group.id === groupId);
    assert.equal(
      updated?.tags.some((tag) => tag.name === '拖入新标签'),
      true,
      '没有同名预设时自动创建并加入',
    );
    assert.equal(
      demo.usedTags.value.some((entry) => entry.name === '拖入新标签'),
      false,
      '加入常用组只创建预设，不给文件赋标',
    );
    assert.deepEqual(
      demo.rows.value.map((row) => ({ id: row.id, tags: row.tags.map((tag) => tag.name) })),
      fileTagsBefore,
      '文件标签保持不变',
    );

    assert.equal(await demo.addTagToGroup(groupId, '拖入新标签'), true, '再次拖入不重复建预设');
    assert.equal(
      demo.tagsInUse.value.filter((entry) => entry.tag.name === '拖入新标签').length,
      1,
      '同名预设只有一个',
    );

    assert.equal(await demo.addTagToGroup(groupId, '   '), false);
    assert.equal(demo.feedback.value?.ok, false);
    assert.equal(await demo.addTagToGroup('group-missing', '有效标签'), false);
    assert.match(demo.feedback.value?.message ?? '', /快捷组不存在/);
  });

  it('真实模式复用同名预设并写入成员列表，不改文件标签', async () => {
    const project: FakeProject = { manifest: createManifest(), files: createFiles() };
    const { real, recorded } = await connect(project);
    const fileTagsBefore = createFiles().map((file) => ({ id: file.fileId, tags: [...file.tags] }));

    assert.equal(await real.addTagToGroup(GROUP_ARCHIVE, '  重要 '), true);
    const put = recorded.find(
      (item) => item.method === 'PUT' && item.url === `/project/groups/${GROUP_ARCHIVE}/tags`,
    );
    assert.ok(put, '应提交快捷组成员');
    assert.deepEqual(put.body, { tagIds: [TAG_ARCHIVE, TAG_IMPORTANT], expectedRevision: 3 });
    assert.equal(
      recorded.some((item) => item.method === 'POST' && item.url === '/project/tags'),
      false,
      '已有同名预设时不再新建',
    );
    assert.deepEqual(
      real.lexicon.groups.value.find((group) => group.id === GROUP_ARCHIVE)?.tagIds,
      [TAG_ARCHIVE, TAG_IMPORTANT],
    );
    assert.match(real.feedback.value?.message ?? '', /加入快捷组/);
    assert.equal(real.busy.value, false);
    assert.deepEqual(
      real.usedTags.value
        .filter((entry) => ['重要', '归档', '自建'].includes(entry.name))
        .map((entry) => ({ name: entry.name, count: entry.count }))
        .sort((left, right) => left.name.localeCompare(right.name, 'zh')),
      [
        { name: '归档', count: 1 },
        { name: '自建', count: 1 },
        { name: '重要', count: 2 },
      ].sort((left, right) => left.name.localeCompare(right.name, 'zh')),
      '加入常用组不改文件标签',
    );
    assert.deepEqual(
      project.files.map((file) => ({ id: file.fileId, tags: [...file.tags] })),
      fileTagsBefore,
    );

    recorded.length = 0;
    assert.equal(await real.addTagToGroup(GROUP_ARCHIVE, '归档'), true);
    assert.equal(recorded.length, 0, '已是成员时不发请求、不重复加入');
    assert.match(real.feedback.value?.message ?? '', /已在快捷组/);

    assert.equal(await real.addTagToGroup(GROUP_INBOX, '新拖入'), true);
    const created = recorded.find(
      (item) => item.method === 'POST' && item.url === '/project/tags',
    );
    assert.ok(created, '没有同名预设时先创建预设');
    assert.deepEqual(created.body, { name: '新拖入', expectedRevision: 4 });
    const inboxPut = recorded.find(
      (item) => item.method === 'PUT' && item.url === `/project/groups/${GROUP_INBOX}/tags`,
    );
    assert.ok(inboxPut, '创建后把新预设加入快捷组');
    assert.deepEqual(inboxPut.body, {
      tagIds: [TAG_IMPORTANT, TAG_ARCHIVE, 'tag-新拖入'],
      expectedRevision: 5,
    });
    assert.equal(
      real.lexicon.tags.value.some((tag) => tag.name === '新拖入'),
      true,
    );
    assert.deepEqual(
      project.files.map((file) => ({ id: file.fileId, tags: [...file.tags] })),
      fileTagsBefore,
      '自动创建预设也不改文件标签',
    );

    recorded.length = 0;
    assert.equal(await real.addTagToGroup('group-missing', '有效标签'), false);
    assert.equal(recorded.length, 0);
    assert.equal(real.feedback.value?.ok, false);
    assert.match(real.feedback.value?.message ?? '', /快捷组不存在/);
  });
});
