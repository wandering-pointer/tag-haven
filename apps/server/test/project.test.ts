/**
 * 后端应用编排与接口端到端测试：使用临时项目目录与临时 SQLite 库，
 * 经 Fastify inject 走真实路由，验证 JSON → 关系投影 → 检索的完整链路。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismaClient } from '@prisma/client';
import type { LightMyRequestResponse } from 'fastify';

import { createApp } from '../src/app.js';
import { registerProjectRoutes } from '../src/routes/project.js';

/** 测试用项目访问密钥（占位，不是真实密钥）。 */
const TEST_TOKEN = 'test-project-token-123456';

/** 测试用固定 UUID：项目。 */
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

/** 测试用固定 UUID：标签「重要」。 */
const TAG_IMPORTANT = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 测试用固定 UUID：标签「报告」。 */
const TAG_REPORT = 'aaaaaaaa-0000-4000-8000-000000000002';

/** 测试用固定 UUID：快捷组。 */
const GROUP_ID = 'bbbbbbbb-0000-4000-8000-000000000001';

/** 项目访问密钥对应的请求头。 */
const AUTH_HEADERS = { authorization: `Bearer ${TEST_TOKEN}` };

/** 仓库根目录，用于定位 schema 与迁移。 */
const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Prisma CLI 入口，用于在临时数据库上执行迁移。 */
const PRISMA_CLI = fileURLToPath(
  new URL('../../../node_modules/.pnpm/prisma@6.19.3_typescript@5.8.3/node_modules/prisma/build/index.js', import.meta.url),
);

/** 工作区根目录，测试临时数据统一放在 `.temp` 下，不写入系统临时目录。 */
const WORKSPACE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** 一次隔离测试的环境。 */
interface TestContext {
  /** 临时项目根。 */
  projectRoot: string;
  /** 临时 Prisma Client。 */
  prisma: PrismaClient;
  /** 发起带密钥的本机请求。 */
  request: (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
  ) => Promise<LightMyRequestResponse>;
  /**
   * 关闭当前应用、执行可选的离线编辑，再重新打开同一项目根与数据库。
   * 用于验证关闭期间直接修改 JSON 文件后重新打开时的索引一致性与重建。
   */
  reopen: (whileClosed?: () => Promise<void>) => Promise<void>;
}

/** 删除临时目录，Windows 上句柄释放可能延迟，重试几次。 */
async function removeDirectoryWithRetry(target: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fs.rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 9) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** 创建隔离测试环境：临时项目根、临时 SQLite 库与应用实例。 */
async function createTestContext(
  t: { after: (fn: () => Promise<void> | void) => void },
): Promise<TestContext> {
  const tempBase = path.join(WORKSPACE_ROOT, '.temp');
  await fs.mkdir(tempBase, { recursive: true });
  const tempParent = await fs.mkdtemp(path.join(tempBase, 'project-test-'));
  const projectRoot = path.join(tempParent, 'project');
  const databasePath = path.join(tempParent, 'test.db');
  await fs.mkdir(projectRoot, { recursive: true });
  const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;
  const schemaPath = path.join(REPOSITORY_ROOT, 'apps', 'server', 'prisma', 'schema.prisma');
  const migrationResult = spawnSync(process.execPath, [PRISMA_CLI, 'migrate', 'deploy', '--schema', schemaPath], {
    cwd: REPOSITORY_ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf8',
  });
  assert.equal(
    migrationResult.status,
    0,
    `临时库迁移失败：${migrationResult.stdout}\n${migrationResult.stderr}`,
  );
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const { app } = await createApp({
    prisma,
    projectRoot,
    projectToken: TEST_TOKEN,
    registerProjectRoutes,
    logger: false,
  });

  let currentApp = app;
  let closed = false;
  /** 关闭当前应用；重复调用不报错。 */
  const closeCurrentApp = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await currentApp.close();
  };
  /** 按当前应用发起带密钥的本机请求。 */
  const request: TestContext['request'] = (method, url, payload) =>
    currentApp.inject({
      method,
      url: `/api/project${url}`,
      headers: {
        host: '127.0.0.1:3000',
        ...AUTH_HEADERS,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      remoteAddress: '127.0.0.1',
      payload: payload === undefined ? undefined : JSON.stringify(payload),
    });

  /** 关闭当前应用、可执行离线编辑，再重新打开同一项目根与数据库。 */
  const reopen: TestContext['reopen'] = async (whileClosed) => {
    await closeCurrentApp();
    if (whileClosed !== undefined) {
      await whileClosed();
    }
    const created = await createApp({
      prisma,
      projectRoot,
      projectToken: TEST_TOKEN,
      registerProjectRoutes,
      logger: false,
    });
    currentApp = created.app;
    closed = false;
  };

  t.after(async () => {
    await closeCurrentApp();
    await prisma.$disconnect();
    await removeDirectoryWithRetry(tempParent);
  });

  return {
    projectRoot,
    prisma,
    request,
    reopen,
  };
}

/** 在项目根的原件目录下写入一个文件，返回相对文件根的路径。 */
async function writeOriginal(
  projectRoot: string,
  relativePath: string,
  content: string | Buffer,
): Promise<void> {
  const target = path.join(projectRoot, 'files', ...relativePath.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

/** 初始化请求体的默认标签与快捷组。 */
function initialLexicon(): {
  name: string;
  projectId: string;
  tags: Array<{ id: string; name: string; retired: boolean }>;
  groups: Array<{ id: string; name: string; tagIds: string[] }>;
} {
  return {
    name: '测试项目',
    projectId: PROJECT_ID,
    tags: [
      { id: TAG_IMPORTANT, name: '重要', retired: false },
      { id: TAG_REPORT, name: '报告', retired: false },
    ],
    groups: [{ id: GROUP_ID, name: '常用', tagIds: [TAG_REPORT, TAG_IMPORTANT] }],
  };
}

/** 断言响应为统一中文错误形状并返回 message。 */
function expectError(response: LightMyRequestResponse, statusCode: number): string {
  assert.equal(response.statusCode, statusCode, `响应体：${response.body}`);
  const body = response.json() as { statusCode: number; message: string };
  assert.equal(body.statusCode, statusCode);
  assert.match(body.message, /[\u4e00-\u9fff]/);
  return body.message;
}

/** 解析响应 JSON 并断言状态码。 */
function expectJson<T>(response: LightMyRequestResponse, statusCode = 200): T {
  assert.equal(response.statusCode, statusCode, `响应体：${response.body}`);
  return response.json() as T;
}

/** 状态响应中只保留测试用到的字段形状。 */
interface StateBody {
  status: string;
  indexReady?: boolean;
  indexGeneration?: number | null;
  manifest?: {
    revision: number;
    name: string;
    tags: Array<{ id: string; name: string; retired: boolean }>;
    groups: Array<{ id: string; name: string; tagIds: string[] }>;
  };
  files?: Array<{
    fileId: string;
    relativePath: string;
    revision: number;
    tagIds: string[];
    present: boolean;
    updatedAt: string;
  }>;
  missingIds?: string[];
  spaces?: Array<{ path: string; parentPath: string | null; name: string }>;
}

/** 文件视图形状。 */
interface FileBody {
  fileId: string;
  relativePath: string;
  revision: number;
  tagIds: string[];
  present: boolean;
  updatedAt: string;
}

/** 文件赋标响应形状。 */
interface FileMutationBody {
  manifest: { revision: number; tags: Array<{ id: string; name: string; retired: boolean }> };
  manifestChanged: boolean;
  file: FileBody;
  changed: boolean;
  tags?: Array<{ id: string; name: string }>;
  indexReady: boolean;
  indexGeneration: number | null;
}

/** 初始化并纳管一个文件，返回文件标识与最新修订。 */
async function initializeAndAdoptFile(
  context: TestContext,
  relativePath: string,
  content: string,
  tagIds?: string[],
): Promise<{ fileId: string; manifestRevision: number; fileRevision: number; text: string }> {
  const init = await context.request('POST', '/initialize', initialLexicon());
  const state = expectJson<StateBody>(init);
  assert.equal(state.status, 'ready');
  await writeOriginal(context.projectRoot, relativePath, content);
  const candidates = expectJson<{ newPaths: string[] }>(await context.request('GET', '/candidates'));
  assert.deepEqual(candidates.newPaths, [relativePath]);
  const adoptBody: Record<string, unknown> = { relativePath, confirm: true };
  if (tagIds !== undefined) {
    adoptBody.tagIds = tagIds;
  }
  const adopted = expectJson<{ state: StateBody; file: FileBody }>(
    await context.request('POST', '/adopt', adoptBody),
  );
  return {
    fileId: adopted.file.fileId,
    manifestRevision: adopted.state.manifest?.revision ?? 0,
    fileRevision: adopted.file.revision,
    text: content,
  };
}

test('初始化、候选扫描、显式纳管与状态视图', async (t) => {
  const context = await createTestContext(t);

  const before = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(before.status, 'uninitialized');

  const init = await context.request('POST', '/initialize', initialLexicon());
  const initialized = expectJson<StateBody>(init);
  assert.equal(initialized.status, 'ready');
  assert.equal(initialized.indexReady, true);
  assert.equal(initialized.indexGeneration, 1);
  assert.equal(initialized.manifest?.revision, 1);
  assert.equal(initialized.manifest?.tags.length, 2);
  assert.equal(initialized.files?.length, 0);
  assert.deepEqual(initialized.spaces, [{ path: '', parentPath: null, name: '测试项目' }]);

  // 重复初始化被拒绝
  expectError(await context.request('POST', '/initialize', initialLexicon()), 409);

  // 纳管前未确认写入
  await writeOriginal(context.projectRoot, 'docs/报告.md', '# 报告\n内容一\n');
  const missingConfirm = await context.request('POST', '/adopt', { relativePath: 'docs/报告.md' });
  expectError(missingConfirm, 400);

  const newPaths = expectJson<{ newPaths: string[]; missingIds: string[] }>(
    await context.request('GET', '/candidates'),
  );
  assert.deepEqual(newPaths.newPaths, ['docs/报告.md']);
  assert.deepEqual(newPaths.missingIds, []);

  const adopt = expectJson<{ state: StateBody; file: FileBody }>(
    await context.request('POST', '/adopt', { relativePath: 'docs/报告.md', confirm: true }),
  );
  assert.equal(adopt.file.relativePath, 'docs/报告.md');
  assert.equal(adopt.file.tagIds.length, 0);
  assert.equal(adopt.file.present, true);
  assert.equal(adopt.file.revision, 1);
  assert.match(adopt.file.fileId, /^[0-9a-f-]{36}$/);
  assert.equal(adopt.state.indexReady, true);
  assert.equal(adopt.state.files?.length, 1);
  assert.deepEqual(adopt.state.missingIds, []);
  assert.deepEqual(
    adopt.state.spaces?.map((space) => space.path),
    ['', 'docs'],
  );
  assert.equal(adopt.state.spaces?.find((space) => space.path === 'docs')?.name, 'docs');

  // 已占用的原件再次纳管被拒绝
  expectError(
    await context.request('POST', '/adopt', { relativePath: 'docs/报告.md', confirm: true }),
    409,
  );

  // 删除原件后刷新：保留文档与标签，但标记为不可预览
  await fs.rm(path.join(context.projectRoot, 'files', 'docs', '报告.md'));
  const refreshed = expectJson<StateBody>(await context.request('POST', '/refresh'));
  assert.deepEqual(refreshed.missingIds, [adopt.file.fileId]);
  assert.equal(refreshed.files?.[0]?.present, false);
  assert.equal(refreshed.indexReady, true);

  // 原件恢复后刷新，在线状态恢复
  await writeOriginal(context.projectRoot, 'docs/报告.md', '# 报告\n内容一\n');
  const online = expectJson<StateBody>(await context.request('POST', '/refresh'));
  assert.deepEqual(online.missingIds, []);
  assert.equal(online.files?.[0]?.present, true);
});

test('标签与快捷组 CRUD：重名、修订冲突与停用', async (t) => {
  const context = await createTestContext(t);
  const { manifestRevision } = await initializeAndAdoptFile(
    context,
    'note.txt',
    '内容',
    [TAG_IMPORTANT, TAG_REPORT],
  );
  assert.equal(manifestRevision, 1);

  // 新增标签
  const createdTag = expectJson<{
    manifest: { revision: number; tags: Array<{ id: string; name: string; retired: boolean }> };
    changed: boolean;
    tag: { id: string; name: string; retired: boolean };
    indexReady: boolean;
  }>(await context.request('POST', '/tags', { name: '  新标签  ', expectedRevision: 1 }));
  assert.equal(createdTag.changed, true);
  assert.equal(createdTag.tag.name, '新标签');
  assert.equal(createdTag.manifest.revision, 2);
  assert.equal(createdTag.indexReady, true);
  let revision = createdTag.manifest.revision;

  // 重名拒绝（按比较键，含全角空白裁剪）
  expectError(
    await context.request('POST', '/tags', { name: ' 新标签 ', expectedRevision: revision }),
    409,
  );
  // 非法名称、过期修订
  expectError(await context.request('POST', '/tags', { name: '   ', expectedRevision: revision }), 400);
  expectError(
    await context.request('POST', '/tags', { name: '另一个', expectedRevision: revision - 1 }),
    409,
  );

  // 改名成功并推进修订；与已有标签重名拒绝
  const renamed = expectJson<{
    manifest: { revision: number; tags: Array<{ id: string; name: string }> };
    changed: boolean;
    tag: { id: string; name: string };
  }>(
    await context.request('PATCH', `/tags/${createdTag.tag.id}`, {
      name: '改名标签',
      expectedRevision: revision,
    }),
  );
  assert.equal(renamed.changed, true);
  assert.equal(renamed.tag.name, '改名标签');
  assert.equal(renamed.manifest.revision, revision + 1);
  revision = renamed.manifest.revision;
  expectError(
    await context.request('PATCH', `/tags/${createdTag.tag.id}`, {
      name: '重要',
      expectedRevision: revision,
    }),
    409,
  );

  // 快捷组：新增、改名、替换成员、重排、删除
  const group = expectJson<{
    manifest: {
      revision: number;
      groups: Array<{ id: string; name: string; tagIds: string[] }>;
    };
    changed: boolean;
    group: { id: string; name: string; tagIds: string[] };
  }>(
    await context.request('POST', '/groups', {
      name: '新组',
      tagIds: [createdTag.tag.id, TAG_IMPORTANT],
      expectedRevision: revision,
    }),
  );
  assert.equal(group.changed, true);
  assert.equal(group.manifest.revision, revision + 1);
  assert.deepEqual(group.group.tagIds, [createdTag.tag.id, TAG_IMPORTANT]);
  revision = group.manifest.revision;

  expectError(await context.request('POST', '/groups', { name: '新组', expectedRevision: revision }), 409);

  const renamedGroup = expectJson<{
    manifest: { revision: number; groups: Array<{ id: string; name: string; tagIds: string[] }> };
    group: { name: string };
  }>(
    await context.request('PATCH', `/groups/${group.group.id}`, {
      name: '待办',
      expectedRevision: revision,
    }),
  );
  assert.equal(renamedGroup.group.name, '待办');
  revision = renamedGroup.manifest.revision;

  const replacedMembers = expectJson<{
    manifest: { revision: number; groups: Array<{ id: string; name: string; tagIds: string[] }> };
    group: { tagIds: string[] };
  }>(
    await context.request('PUT', `/groups/${group.group.id}/tags`, {
      tagIds: [TAG_REPORT],
      expectedRevision: revision,
    }),
  );
  assert.deepEqual(replacedMembers.group.tagIds, [TAG_REPORT]);
  revision = replacedMembers.manifest.revision;

  // 重排：把新组排到最前
  const order = expectJson<{
    manifest: { revision: number; groups: Array<{ id: string; name: string }> };
  }>(
    await context.request('PUT', '/groups/order', {
      groupIds: [group.group.id, GROUP_ID],
      expectedRevision: revision,
    }),
  );
  assert.deepEqual(
    order.manifest.groups.map((item) => item.id),
    [group.group.id, GROUP_ID],
  );
  revision = order.manifest.revision;

  // 停用标签：保留词典项、移出所有快捷组、清单修订推进
  const retired = expectJson<{
    manifest: {
      revision: number;
      tags: Array<{ id: string; name: string; retired: boolean }>;
      groups: Array<{ id: string; tagIds: string[] }>;
    };
    changed: boolean;
    tag: { retired: boolean };
  }>(
    await context.request('POST', `/tags/${TAG_REPORT}/retire`, {
      expectedRevision: revision,
    }),
  );
  assert.equal(retired.changed, true);
  assert.equal(retired.tag.retired, true);
  assert.equal(retired.manifest.revision, revision + 1);
  revision = retired.manifest.revision;
  assert.ok(retired.manifest.tags.some((tag) => tag.id === TAG_REPORT && tag.retired === true));
  assert.ok(retired.manifest.groups.every((item) => !item.tagIds.includes(TAG_REPORT)));

  // 停用后文件的在读视图中隐藏旧引用，但文档修订不变
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  const file = state.files?.[0];
  assert.ok(file !== undefined);
  assert.deepEqual(file.tagIds, [TAG_IMPORTANT]);
  assert.equal(file.revision, 1);

  // 删除新组
  const removed = expectJson<{
    manifest: { revision: number; groups: Array<{ id: string }> };
    changed: boolean;
    group: { id: string };
  }>(
    await context.request('DELETE', `/groups/${group.group.id}`, { expectedRevision: revision }),
  );
  assert.equal(removed.changed, true);
  assert.equal(removed.group.id, group.group.id);
  assert.ok(removed.manifest.groups.every((item) => item.id !== group.group.id));

  // 不存在的标签与快捷组返回 404
  expectError(
    await context.request('POST', `/tags/${'ffffffff-0000-4000-8000-000000000001'}/retire`, {
      expectedRevision: removed.manifest.revision,
    }),
    404,
  );
  expectError(
    await context.request('DELETE', `/groups/${'ffffffff-0000-4000-8000-000000000002'}`, {
      expectedRevision: removed.manifest.revision,
    }),
    404,
  );
});

test('文件赋标：按 id、按名称、按快捷组、移除与修订冲突', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告\n正文\n');
  const fileId = adopted.fileId;
  let manifestRevision = adopted.manifestRevision;
  let fileRevision = adopted.fileRevision;

  // 追加标签
  const appended = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tags`, {
      tagIds: [TAG_IMPORTANT, TAG_REPORT, TAG_IMPORTANT],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(appended.changed, true);
  assert.deepEqual(appended.file.tagIds, [TAG_IMPORTANT, TAG_REPORT]);
  assert.equal(appended.file.revision, fileRevision + 1);
  assert.equal(appended.manifestChanged, false);
  fileRevision = appended.file.revision;

  // 相同集合重复赋标：幂等，不推进文件修订
  const repeated = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tags`, {
      tagIds: [TAG_REPORT, TAG_IMPORTANT],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(repeated.changed, false);
  assert.equal(repeated.file.revision, fileRevision);

  // 过期文件修订返回 409
  expectError(
    await context.request('POST', `/files/${fileId}/tags`, {
      tagIds: [TAG_REPORT],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision - 1,
    }),
    409,
  );
  // 过期清单修订返回 409
  expectError(
    await context.request('POST', `/files/${fileId}/tags`, {
      tagIds: [TAG_REPORT],
      expectedManifestRevision: manifestRevision + 5,
      expectedFileRevision: fileRevision,
    }),
    409,
  );
  // 按标签名赋标：同名复用，缺失新建；清单与文件各自推进修订
  const byNames = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tag-names`, {
      names: [' 报告 ', '新标签', '新标签'],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(byNames.manifestChanged, true);
  assert.equal(byNames.changed, true);
  assert.equal(byNames.manifest.revision, manifestRevision + 1);
  assert.equal(byNames.file.revision, fileRevision + 1);
  assert.equal(byNames.tags?.length, 2);
  assert.equal(byNames.tags?.[0]?.id, TAG_REPORT);
  assert.match(byNames.tags?.[1]?.id ?? '', /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    [...byNames.file.tagIds].sort(),
    [TAG_IMPORTANT, TAG_REPORT, byNames.tags?.[1]?.id ?? ''].sort(),
  );
  manifestRevision = byNames.manifest.revision;
  fileRevision = byNames.file.revision;

  // 按快捷组赋标：展开组内标签
  const byGroup = expectJson<FileMutationBody>(
    await context.request('PUT', `/files/${fileId}/tags`, {
      tagIds: [byNames.tags?.[1]?.id],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(byGroup.changed, true);
  assert.equal(byGroup.file.tagIds.length, 1);
  fileRevision = byGroup.file.revision;

  const fromGroup = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/groups`, {
      groupId: GROUP_ID,
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(fromGroup.changed, true);
  assert.ok(fromGroup.file.tagIds.includes(TAG_IMPORTANT));
  assert.ok(fromGroup.file.tagIds.includes(TAG_REPORT));
  assert.ok(fromGroup.file.tagIds.includes(byNames.tags?.[1]?.id ?? ''));
  fileRevision = fromGroup.file.revision;

  // 移除标签
  const removed = expectJson<FileMutationBody>(
    await context.request('DELETE', `/files/${fileId}/tags`, {
      tagIds: [TAG_IMPORTANT],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(removed.changed, true);
  assert.ok(!removed.file.tagIds.includes(TAG_IMPORTANT));
  fileRevision = removed.file.revision;

  // 组赋标后组被改名、清空成员，文件上的标签不受影响
  const cleared = expectJson<{
    manifest: { revision: number; groups: Array<{ id: string; tagIds: string[] }> };
    group: { tagIds: string[] };
  }>(
    await context.request('PUT', `/groups/${GROUP_ID}/tags`, {
      tagIds: [],
      expectedRevision: manifestRevision,
    }),
  );
  assert.deepEqual(cleared.group.tagIds, []);
  manifestRevision = cleared.manifest.revision;
  const afterGroupChange = expectJson<StateBody>(await context.request('GET', '/state'));
  const unchangedFile = afterGroupChange.files?.[0];
  assert.ok(unchangedFile !== undefined);
  assert.ok(unchangedFile.tagIds.includes(TAG_REPORT));
  assert.equal(unchangedFile.revision, fileRevision);

  // 未知文件返回 404
  expectError(
    await context.request('POST', `/files/${'ffffffff-0000-4000-8000-000000000001'}/tags`, {
      tagIds: [TAG_REPORT],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: 1,
    }),
    404,
  );

  // 请求体未知字段与类型错误返回 400
  expectError(
    await context.request('POST', `/files/${fileId}/tags`, {
      tagIds: [TAG_REPORT],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
      extra: true,
    }),
    400,
  );
  expectError(
    await context.request('POST', `/files/${fileId}/tag-names`, {
      names: '报告',
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
    400,
  );
});

test('停用标签后旧引用不展示、不检索，下次赋标保存时剔除', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告\n', [
    TAG_IMPORTANT,
    TAG_REPORT,
  ]);
  const fileId = adopted.fileId;
  assert.deepEqual(
    expectJson<StateBody>(await context.request('GET', '/state')).files?.[0]?.tagIds,
    [TAG_IMPORTANT, TAG_REPORT],
  );

  const retired = expectJson<{ manifest: { revision: number } }>(
    await context.request('POST', `/tags/${TAG_REPORT}/retire`, { expectedRevision: 1 }),
  );
  const manifestRevision = retired.manifest.revision;
  assert.equal(manifestRevision, 2);

  // 读视图隐藏停用旧引用，存储文档未变
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.deepEqual(state.files?.[0]?.tagIds, [TAG_IMPORTANT]);
  assert.equal(state.files?.[0]?.revision, 1);
  assert.equal(state.indexReady, true);

  // 新赋标保存：顺带剔除停用引用并推进修订
  const saved = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tags`, {
      tagIds: [TAG_IMPORTANT],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: 1,
    }),
  );
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.file.tagIds, [TAG_IMPORTANT]);
  assert.equal(saved.file.revision, 2);

  // 清理后的文件再次同一赋标：幂等
  const again = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tags`, {
      tagIds: [TAG_IMPORTANT],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: 2,
    }),
  );
  assert.equal(again.changed, false);
  assert.equal(again.file.revision, 2);

  // 已停用标签不能再次用于新赋标
  const retiredAssign = await context.request('POST', `/files/${fileId}/tags`, {
    tagIds: [TAG_REPORT],
    expectedManifestRevision: manifestRevision,
    expectedFileRevision: 2,
  });
  expectError(retiredAssign, 409);

  // 使用同名新建标签：生成新标识，不复用停用项
  const byNames = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tag-names`, {
      names: ['报告'],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: 2,
    }),
  );
  assert.equal(byNames.manifestChanged, true);
  assert.notEqual(byNames.tags?.[0]?.id, TAG_REPORT);
  assert.ok(byNames.file.tagIds.includes(byNames.tags?.[0]?.id ?? ''));
  assert.ok(!byNames.file.tagIds.includes(TAG_REPORT));
});

test('批量赋标按文件区分完成、冲突与未处理', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'a.txt', 'A');
  const fileAId = adopted.fileId;
  await writeOriginal(context.projectRoot, 'b.txt', 'B');
  await context.request('GET', '/candidates');
  const adoptedB = expectJson<{ state: StateBody; file: FileBody }>(
    await context.request('POST', '/adopt', { relativePath: 'b.txt', confirm: true }),
  );
  const fileBId = adoptedB.file.fileId;
  const missingFileId = 'ffffffff-0000-4000-8000-000000000001';
  let manifestRevision = adoptedB.state.manifest?.revision ?? 1;

  const batch = expectJson<{
    manifest: { revision: number; tags: Array<{ id: string; name: string }> };
    manifestChanged: boolean;
    results: Array<{
      fileId: string;
      status: string;
      changed?: boolean;
      code?: string;
      message?: string;
      file?: FileBody;
    }>;
    indexReady: boolean;
  }>(
    await context.request('POST', '/assign', {
      expectedManifestRevision: manifestRevision,
      target: { kind: 'names', names: ['批量标签'] },
      files: [
        { fileId: fileAId, expectedFileRevision: 1 },
        { fileId: fileBId, expectedFileRevision: 9 },
        { fileId: missingFileId, expectedFileRevision: 1 },
      ],
    }),
  );
  assert.equal(batch.manifestChanged, true);
  assert.equal(batch.manifest.revision, manifestRevision + 1);
  assert.equal(batch.indexReady, true);
  manifestRevision = batch.manifest.revision;
  const [resultA, resultB, resultMissing] = batch.results;
  assert.equal(resultA?.fileId, fileAId);
  assert.equal(resultA?.status, 'completed');
  assert.equal(resultA?.changed, true);
  assert.equal(resultA?.file?.revision, 2);
  assert.ok(resultA?.file?.tagIds.includes(batch.manifest.tags.find((tag) => tag.name === '批量标签')?.id ?? ''));
  assert.equal(resultB?.fileId, fileBId);
  assert.equal(resultB?.status, 'conflict');
  assert.equal(resultB?.code, 'REVISION_CONFLICT');
  assert.equal(resultMissing?.fileId, missingFileId);
  assert.equal(resultMissing?.status, 'conflict');
  assert.equal(resultMissing?.code, 'FILE_NOT_FOUND');

  // 其他文件的修订号没有被这次批量提交影响
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  const storedB = state.files?.find((file) => file.fileId === fileBId);
  const storedA = state.files?.find((file) => file.fileId === fileAId);
  assert.equal(storedB?.revision, 1);
  assert.deepEqual(storedB?.tagIds, []);
  assert.equal(storedA?.revision, 2);

  // 过期清单修订：整批拒绝
  expectError(
    await context.request('POST', '/assign', {
      expectedManifestRevision: manifestRevision - 1,
      target: { kind: 'tags', tagIds: [TAG_REPORT] },
      files: [{ fileId: fileAId, expectedFileRevision: 2 }],
    }),
    409,
  );

  // 按标签 id 批量：两个文件都成功
  const byIds = expectJson<{
    manifestChanged: boolean;
    results: Array<{ fileId: string; status: string; changed?: boolean; file?: FileBody }>;
  }>(
    await context.request('POST', '/assign', {
      expectedManifestRevision: manifestRevision,
      target: { kind: 'tags', tagIds: [TAG_REPORT] },
      files: [
        { fileId: fileAId, expectedFileRevision: 2 },
        { fileId: fileBId, expectedFileRevision: 1 },
      ],
    }),
  );
  assert.equal(byIds.manifestChanged, false);
  assert.equal(byIds.results.every((result) => result.status === 'completed' && result.changed === true), true);
  assert.ok(byIds.results[0]?.file?.tagIds.includes(TAG_REPORT));
  assert.ok(byIds.results[1]?.file?.tagIds.includes(TAG_REPORT));
  assert.deepEqual(byIds.results[0]?.file?.tagIds, [...(byIds.results[0]?.file?.tagIds ?? [])].sort());

  // 按快捷组批量：展开组内标签
  const byGroup = expectJson<{
    results: Array<{ fileId: string; status: string; file?: FileBody }>;
  }>(
    await context.request('POST', '/assign', {
      expectedManifestRevision: manifestRevision,
      target: { kind: 'group', groupId: GROUP_ID },
      files: [{ fileId: fileAId, expectedFileRevision: 3 }],
    }),
  );
  assert.equal(byGroup.results[0]?.status, 'completed');
  assert.ok(byGroup.results[0]?.file?.tagIds.includes(TAG_IMPORTANT));
});

test('检索与受限文本预览', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告标题\n正文内容\n');
  const fileId = adopted.fileId;
  let manifestRevision = adopted.manifestRevision;
  let fileRevision = adopted.fileRevision;

  // 给文件赋标
  const assigned = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tags`, {
      tagIds: [TAG_IMPORTANT],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  fileRevision = assigned.file.revision;

  // 空查询：返回全部
  const all = expectJson<{
    projectId: string;
    indexGeneration: number;
    queryFingerprint: string;
    items: Array<{
      fileId: string;
      relativePath: string;
      fileName: string;
      directory: string;
      updatedAt: string;
      revision: number;
      sizeBytes: string | null;
      present: boolean;
      previewable: boolean;
      tagIds: string[];
      tags: Array<{ id: string; name: string }>;
    }>;
    total: number;
    limit: number;
    nextAnchor: unknown;
  }>(await context.request('POST', '/query', { query: null }));
  assert.equal(all.projectId, PROJECT_ID);
  assert.equal(all.total, 1);
  assert.equal(all.items[0]?.fileId, fileId);
  assert.equal(all.items[0]?.fileName, '报告.md');
  assert.equal(all.items[0]?.directory, 'docs');
  assert.equal(all.items[0]?.revision, 2);
  assert.equal(all.items[0]?.sizeBytes, String(Buffer.byteLength(adopted.text, 'utf8')));
  assert.equal(all.items[0]?.present, true);
  assert.equal(all.items[0]?.previewable, true);
  assert.deepEqual(all.items[0]?.tagIds, [TAG_IMPORTANT]);
  assert.deepEqual(all.items[0]?.tags, [{ id: TAG_IMPORTANT, name: '重要' }]);

  // 标签条件：按在用标签名精确解析
  const byTag = expectJson<{ total: number; items: Array<{ fileId: string }> }>(
    await context.request('POST', '/query', { query: { kind: 'tag', value: '重要' } }),
  );
  assert.equal(byTag.total, 1);
  assert.equal(byTag.items[0]?.fileId, fileId);

  // 关键词条件命中文件名；未知字段或坏树被拒绝
  const byKeyword = expectJson<{ total: number }>(
    await context.request('POST', '/query', { query: { kind: 'keyword', value: '报告' } }),
  );
  assert.equal(byKeyword.total, 1);
  expectError(
    await context.request('POST', '/query', { query: { kind: 'unknown' } }),
    400,
  );
  expectError(
    await context.request('POST', '/query', { query: { kind: 'not', child: null } }),
    400,
  );

  // 空间参数由服务端附加，与查询树同时满足
  const inSpace = expectJson<{ total: number }>(
    await context.request('POST', '/query', { query: null, space: 'docs' }),
  );
  assert.equal(inSpace.total, 1);
  const outside = expectJson<{ total: number }>(
    await context.request('POST', '/query', { query: null, space: 'other' }),
  );
  assert.equal(outside.total, 0);

  // 分页：limit=1 返回全部但只有一条
  const paged = expectJson<{ total: number; items: Array<{ fileId: string }>; nextAnchor: unknown }>(
    await context.request('POST', '/query', { query: null, limit: 1 }),
  );
  assert.equal(paged.total, 1);
  assert.equal(paged.items.length, 1);
  assert.equal(paged.nextAnchor, null);

  // 预览：返回纯文本
  const preview = expectJson<{
    fileId: string;
    relativePath: string;
    text: string;
    truncated: boolean;
    maxBytes: number;
  }>(await context.request('GET', `/files/${fileId}/preview`));
  assert.equal(preview.fileId, fileId);
  assert.equal(preview.relativePath, 'docs/报告.md');
  assert.equal(preview.text, adopted.text);
  assert.equal(preview.truncated, false);

  // 预览字节上限：可通过查询串给出；非法值返回 400
  const truncated = expectJson<{ text: string; truncated: boolean; maxBytes: number }>(
    await context.request('GET', `/files/${fileId}/preview?maxBytes=4`),
  );
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.maxBytes, 4);
  assert.equal(Buffer.byteLength(truncated.text, 'utf8') <= 4, true);
  expectError(await context.request('GET', `/files/${fileId}/preview?maxBytes=abc`), 400);
  expectError(
    await context.request('GET', `/files/${'ffffffff-0000-4000-8000-000000000001'}/preview`),
    404,
  );
});

test('图片预览返回原始字节与文件头识别的 MIME，并拒绝非图片与缺失文件', async (t) => {
  const context = await createTestContext(t);
  // 最小 PNG 文件头与结尾（仅用于文件头识别，不是完整可解码图片）。
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
  const imageRelativePath = 'images/photo.png';
  const imageTarget = path.join(context.projectRoot, 'files', ...imageRelativePath.split('/'));
  const svgPath = 'images/evil.png';
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  const disguisedPath = 'images/screenshot.svg';
  expectJson<StateBody>(await context.request('POST', '/initialize', initialLexicon()));
  await writeOriginal(context.projectRoot, imageRelativePath, pngBytes);
  await writeOriginal(context.projectRoot, svgPath, svg);
  await writeOriginal(context.projectRoot, disguisedPath, pngBytes);
  const candidates = expectJson<{ newPaths: string[] }>(await context.request('GET', '/candidates'));
  assert.deepEqual([...candidates.newPaths].sort(), [imageRelativePath, svgPath, disguisedPath].sort());
  const adopted = new Map<string, string>();
  for (const relativePath of [imageRelativePath, svgPath, disguisedPath]) {
    const result = expectJson<{ state: StateBody; file: FileBody }>(
      await context.request('POST', '/adopt', {
        relativePath,
        confirm: true,
        ...(relativePath === imageRelativePath ? { tagIds: [TAG_IMPORTANT] } : {}),
      }),
    );
    adopted.set(relativePath, result.file.fileId);
  }
  const fileId = adopted.get(imageRelativePath) ?? '';
  const svgId = adopted.get(svgPath) ?? '';
  const disguisedId = adopted.get(disguisedPath) ?? '';

  // 正常返回：二进制与 MIME 正确，字节与磁盘原件完全一致。
  const ok = await context.request('GET', `/files/${fileId}/image`);
  assert.equal(ok.statusCode, 200, `响应体：${ok.body}`);
  assert.equal(ok.headers['content-type'], 'image/png');
  assert.ok(Buffer.isBuffer(ok.rawPayload));
  assert.deepEqual(ok.rawPayload, pngBytes);
  assert.equal(ok.headers['x-content-type-options'], 'nosniff');

  // 文件头决定 MIME，不看扩展名：把 PNG 内容以非图片名保存，按 PNG 返回。
  const disguised = await context.request('GET', `/files/${disguisedId}/image`);
  assert.equal(disguised.statusCode, 200);
  assert.equal(disguised.headers['content-type'], 'image/png');
  assert.deepEqual(disguised.rawPayload, pngBytes);

  // SVG 等活动内容被拒绝：415 中文错误，不返回内容。
  const svgResponse = await context.request('GET', `/files/${svgId}/image`);
  expectError(svgResponse, 415);
  assert.equal(svgResponse.body.includes('script'), false);

  // 超过字节上限：413，不截断返回。
  const bigResponse = await context.request('GET', `/files/${fileId}/image?maxBytes=${pngBytes.length - 1}`);
  const bigMessage = expectError(bigResponse, 413);
  assert.match(bigMessage, /上限/);
  // 恰好等于上限则允许。
  const exact = await context.request('GET', `/files/${fileId}/image?maxBytes=${pngBytes.length}`);
  assert.equal(exact.statusCode, 200);
  // 非法的 maxBytes 写法返回 400。
  expectError(await context.request('GET', `/files/${fileId}/image?maxBytes=abc`), 400);
  expectError(await context.request('GET', `/files/${fileId}/image?maxBytes=0`), 400);

  // 缺失原件的文件：404；不存在的文件标识：404。
  await fs.rm(imageTarget);
  await context.request('POST', '/refresh');
  expectError(await context.request('GET', `/files/${fileId}/image`), 404);
  expectError(
    await context.request('GET', `/files/${'ffffffff-0000-4000-8000-000000000001'}/image`),
    404,
  );
});

test('索引不可用时暂停读写，重建索引后恢复', async (t) => {
  const context = await createTestContext(t);
  await initializeAndAdoptFile(context, 'note.txt', '内容');

  // 删除关系投影，模拟索引丢失或与 JSON 不同代
  await context.prisma.projectIndex.deleteMany({ where: { id: PROJECT_ID } });
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(state.status, 'ready');
  assert.equal(state.indexReady, false);
  assert.equal(state.indexGeneration, null);

  // 写操作与查询均被拒绝并提示重建
  const writeMessage = expectError(
    await context.request('POST', '/tags', { name: '新标签', expectedRevision: 1 }),
    409,
  );
  assert.match(writeMessage, /重建索引/);
  const queryMessage = expectError(await context.request('POST', '/query', { query: null }), 409);
  assert.match(queryMessage, /重建索引/);

  // 重建后索引可用，数据仍在
  const rebuilt = expectJson<StateBody>(await context.request('POST', '/rebuild-index'));
  assert.equal(rebuilt.status, 'ready');
  assert.equal(rebuilt.indexReady, true);
  assert.equal(rebuilt.indexGeneration, 1);
  assert.equal(rebuilt.files?.length, 1);
  assert.equal(rebuilt.manifest?.revision, 1);

  const query = expectJson<{ total: number }>(await context.request('POST', '/query', { query: null }));
  assert.equal(query.total, 1);

  // 关系投影与 JSON 修订不一致时同样视为不可用
  await context.prisma.projectIndex.update({
    where: { id: PROJECT_ID },
    data: { manifestRevision: 99 },
  });
  const stale = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(stale.indexReady, false);
  const rebuiltAgain = expectJson<StateBody>(await context.request('POST', '/rebuild-index'));
  assert.equal(rebuiltAgain.indexReady, true);
});

test('关闭期间同修订离线编辑标签、赋标与成员顺序：旧索引判为不可用，显式重建后恢复', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告\n', [TAG_IMPORTANT]);
  assert.equal(adopted.manifestRevision, 1);
  assert.equal(adopted.fileRevision, 1);

  // 1) 关闭项目期间直接改 JSON：标签改名、文件追加赋标并推进业务更新时间，但修订号都不变。
  await context.reopen(async () => {
    const manifestPath = path.join(context.projectRoot, 'config', 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      revision: number;
      tags: Array<{ id: string; name: string; retired: boolean }>;
    };
    for (const tag of manifest.tags) {
      if (tag.id === TAG_IMPORTANT) {
        tag.name = '重要（离线改名）';
      }
    }
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const docPath = path.join(context.projectRoot, 'data', 'docs', `${adopted.fileId}.json`);
    const doc = JSON.parse(await fs.readFile(docPath, 'utf8')) as {
      revision: number;
      updatedAt: string;
      tagIds: string[];
    };
    assert.equal(doc.revision, 1);
    doc.tagIds = [TAG_REPORT, TAG_IMPORTANT];
    doc.updatedAt = '2025-03-01T00:00:00.000Z';
    await fs.writeFile(docPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  });

  // 修订号相同，但内容已变：必须判定索引不可用，不能拿旧索引继续查询或写入。
  const afterOfflineEdit = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(afterOfflineEdit.status, 'ready');
  assert.equal(afterOfflineEdit.indexReady, false, '同修订离线编辑必须被识别');
  assert.equal(afterOfflineEdit.manifest?.revision, 1);
  assert.equal(afterOfflineEdit.files?.[0]?.revision, 1);
  assert.equal(afterOfflineEdit.files?.[0]?.updatedAt, '2025-03-01T00:00:00.000Z');
  assert.deepEqual(afterOfflineEdit.files?.[0]?.tagIds, [TAG_IMPORTANT, TAG_REPORT]);
  const tagName = afterOfflineEdit.manifest?.tags.find((tag) => tag.id === TAG_IMPORTANT)?.name;
  assert.equal(tagName, '重要（离线改名）');

  // 查询与写入都被暂停并提示重建；绝不能用旧索引返回旧标签或旧结果。
  const blockedQuery = await context.request('POST', '/query', { query: null });
  const blockedMessage = expectError(blockedQuery, 409);
  assert.match(blockedMessage, /重建索引/);
  expectError(
    await context.request('POST', '/tags', { name: '新标签', expectedRevision: 1 }),
    409,
  );

  // 显式重建后索引恢复，新标签名、新赋标与新排序时间都进入检索结果。
  const rebuilt = expectJson<StateBody>(await context.request('POST', '/rebuild-index'));
  assert.equal(rebuilt.indexReady, true);
  assert.equal(rebuilt.manifest?.revision, 1, '重建不修改 JSON 修订');
  const page = expectJson<{
    total: number;
    items: Array<{
      fileId: string;
      updatedAt: string;
      tagIds: string[];
      tags: Array<{ id: string; name: string }>;
    }>;
  }>(await context.request('POST', '/query', { query: null }));
  assert.equal(page.total, 1);
  assert.equal(page.items[0]?.updatedAt, '2025-03-01T00:00:00.000Z');
  assert.deepEqual(page.items[0]?.tagIds, [TAG_IMPORTANT, TAG_REPORT]);
  assert.deepEqual(page.items[0]?.tags, [
    { id: TAG_IMPORTANT, name: '重要（离线改名）' },
    { id: TAG_REPORT, name: '报告' },
  ]);
  const byNewName = expectJson<{ total: number }>(
    await context.request('POST', '/query', { query: { kind: 'tag', value: '重要（离线改名）' } }),
  );
  assert.equal(byNewName.total, 1);
  const byOldName = expectJson<{ total: number }>(
    await context.request('POST', '/query', { query: { kind: 'tag', value: '重要' } }),
  );
  assert.equal(byOldName.total, 0, '旧标签名不应继续命中');

  // 2) 再次关闭并只交换快捷组成员的顺序，修订号仍不变：同样必须识别为不一致。
  await context.reopen(async () => {
    const manifestPath = path.join(context.projectRoot, 'config', 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      groups: Array<{ id: string; tagIds: string[] }>;
    };
    const group = manifest.groups.find((item) => item.id === GROUP_ID);
    assert.ok(group !== undefined);
    assert.deepEqual(group.tagIds, [TAG_REPORT, TAG_IMPORTANT]);
    group.tagIds = [TAG_IMPORTANT, TAG_REPORT];
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  });
  const afterGroupOrderEdit = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(afterGroupOrderEdit.manifest?.revision, 1);
  assert.equal(afterGroupOrderEdit.indexReady, false, '成员顺序变化必须被识别');
  expectError(await context.request('POST', '/query', { query: null }), 409);
  const rebuiltGroupOrder = expectJson<StateBody>(await context.request('POST', '/rebuild-index'));
  assert.equal(rebuiltGroupOrder.indexReady, true);
  assert.deepEqual(rebuiltGroupOrder.manifest?.groups[0]?.tagIds, [TAG_IMPORTANT, TAG_REPORT]);
  const queryAfterGroupRebuild = expectJson<{ total: number }>(
    await context.request('POST', '/query', { query: null }),
  );
  assert.equal(queryAfterGroupRebuild.total, 1);
});

test('关系表中存在孤立关联时旧索引不可继续使用，重建后清理', async (t) => {
  const context = await createTestContext(t);
  await initializeAndAdoptFile(context, 'note.txt', '内容', [TAG_IMPORTANT]);

  // 在关系表中插入一条不属于当前 JSON 事实的关联：旧核对只看修订、路径与在线状态，会漏检。
  await context.prisma.fileTag.create({
    data: {
      id: 'eeeeeeee-0000-4000-8000-000000000001',
      projectId: PROJECT_ID,
      fileId: 'ffffffff-0000-4000-8000-000000000001',
      tagId: TAG_REPORT,
    },
  });
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(state.manifest?.revision, 1);
  assert.equal(state.files?.[0]?.revision, 1);
  assert.equal(state.indexReady, false, '孤立文件赋标必须判为不一致');
  expectError(await context.request('POST', '/query', { query: null }), 409);

  const rebuilt = expectJson<StateBody>(await context.request('POST', '/rebuild-index'));
  assert.equal(rebuilt.indexReady, true);
  const orphanCount = await context.prisma.fileTag.count({
    where: { projectId: PROJECT_ID, fileId: 'ffffffff-0000-4000-8000-000000000001' },
  });
  assert.equal(orphanCount, 0, '重建后孤立关联被清理');
  const query = expectJson<{ total: number }>(await context.request('POST', '/query', { query: null }));
  assert.equal(query.total, 1);
});

test('外部移动确认：POST /rebind 保留身份与标签、只改元数据并返回最新完整状态', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告\n内容', [TAG_IMPORTANT]);
  const fileId = adopted.fileId;
  const oldRelativePath = 'docs/报告.md';
  const newRelativePath = 'archive/2025/报告-归档.md';
  assert.equal(adopted.fileRevision, 1);

  // 模拟外部移动：把原件从旧路径移到新路径（旧路径原件消失，新路径出现）。
  const filesRoot = path.join(context.projectRoot, 'files');
  const newTarget = path.join(filesRoot, ...newRelativePath.split('/'));
  await fs.mkdir(path.dirname(newTarget), { recursive: true });
  await fs.rename(path.join(filesRoot, ...oldRelativePath.split('/')), newTarget);

  // 扫描候选：新路径是未纳管候选，旧文件进入缺失列表。
  const candidates = expectJson<{ newPaths: string[]; missingIds: string[] }>(
    await context.request('GET', '/candidates'),
  );
  assert.deepEqual(candidates.newPaths, [newRelativePath]);
  assert.deepEqual(candidates.missingIds, [fileId]);
  const stateBefore = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(stateBefore.files?.[0]?.present, false);
  assert.equal(stateBefore.files?.[0]?.revision, 1);

  // 未确认、修订过期、请求体含未知字段、旧路径原件仍在等情况都被拒绝。
  expectError(
    await context.request('POST', '/rebind', { fileId, relativePath: newRelativePath, expectedRevision: 1 }),
    400,
  );
  expectError(
    await context.request('POST', '/rebind', {
      fileId,
      relativePath: newRelativePath,
      expectedRevision: 9,
      confirm: true,
    }),
    409,
  );
  expectError(
    await context.request('POST', '/rebind', {
      fileId,
      relativePath: newRelativePath,
      expectedRevision: 1,
      confirm: true,
      extra: 'x',
    }),
    400,
  );

  // 正确请求：返回完整最新项目状态，fileId/标签保留，路径、修订与观察值更新。
  const rebound = expectJson<StateBody>(
    await context.request('POST', '/rebind', {
      fileId,
      relativePath: newRelativePath,
      expectedRevision: 1,
      confirm: true,
    }),
  );
  assert.equal(rebound.status, 'ready');
  assert.equal(rebound.indexReady, true);
  assert.equal(rebound.manifest?.revision, 1, '重新绑定不修改清单修订');
  assert.equal(rebound.files?.length, 1);
  const file = rebound.files?.[0];
  assert.ok(file !== undefined);
  assert.equal(file.fileId, fileId, '文件标识保持不变');
  assert.equal(file.relativePath, newRelativePath);
  assert.equal(file.revision, 2);
  assert.deepEqual(file.tagIds, [TAG_IMPORTANT], '已有标签保留');
  assert.equal(file.present, true);
  assert.deepEqual(rebound.missingIds, []);
  assert.deepEqual(
    [...(rebound.spaces ?? [])].map((space) => space.path),
    ['', 'archive', 'archive/2025'],
    '空间树随新路径重建，旧空间与缺失残留被清理',
  );
  assert.equal(
    rebound.files?.[0]?.updatedAt !== undefined && rebound.files[0].updatedAt.length > 0,
    true,
  );

  // 不改动原件：新路径原件仍在，旧路径没有恢复。
  assert.equal(await fs.readFile(newTarget, 'utf8'), adopted.text);
  await assert.rejects(fs.access(path.join(filesRoot, ...oldRelativePath.split('/'))));

  // 关系投影同步：查询返回新路径，旧路径不再出现，按标签仍能命中同一身份的文件。
  const all = expectJson<{
    total: number;
    items: Array<{ fileId: string; relativePath: string; directory: string; revision: number }>;
  }>(await context.request('POST', '/query', { query: null }));
  assert.equal(all.total, 1);
  assert.equal(all.items[0]?.fileId, fileId);
  assert.equal(all.items[0]?.relativePath, newRelativePath);
  assert.equal(all.items[0]?.directory, 'archive/2025');
  assert.equal(all.items[0]?.revision, 2);
  const byTag = expectJson<{ total: number; items: Array<{ fileId: string }> }>(
    await context.request('POST', '/query', { query: { kind: 'tag', value: '重要' } }),
  );
  assert.equal(byTag.total, 1);
  assert.equal(byTag.items[0]?.fileId, fileId);
  const byOldSpace = expectJson<{ total: number }>(
    await context.request('POST', '/query', { query: null, space: 'docs' }),
  );
  assert.equal(byOldSpace.total, 0);

  // 新路径原件也可正常预览（相对路径已更新）。
  const preview = expectJson<{ text: string; relativePath: string }>(
    await context.request('GET', `/files/${fileId}/preview`),
  );
  assert.equal(preview.relativePath, newRelativePath);
  assert.equal(preview.text, adopted.text);

  // 再次用旧路径重新绑定：文件引用的旧原件仍在时拒绝（409）。
  const anotherRelativePath = 'archive/报告-副本.md';
  const anotherTarget = path.join(filesRoot, ...anotherRelativePath.split('/'));
  await fs.mkdir(path.dirname(anotherTarget), { recursive: true });
  await fs.copyFile(newTarget, anotherTarget);
  expectError(
    await context.request('POST', '/rebind', {
      fileId,
      relativePath: anotherRelativePath,
      expectedRevision: 2,
      confirm: true,
    }),
    409,
  );
  // 新路径未被占用但旧路径原件已不存在时：目标文件仍存在的情况下可以先移走原件再重绑。
  await fs.rm(newTarget);
  const reboundAgain = expectJson<StateBody>(
    await context.request('POST', '/rebind', {
      fileId,
      relativePath: anotherRelativePath,
      expectedRevision: 2,
      confirm: true,
    }),
  );
  const reboundFile = reboundAgain.files?.find((item) => item.fileId === fileId);
  assert.equal(reboundFile?.relativePath, anotherRelativePath);
  assert.equal(reboundFile?.revision, 3);
  assert.deepEqual(reboundFile?.tagIds, [TAG_IMPORTANT]);
  assert.equal(reboundAgain.indexReady, true);
});

test('外部移动确认的边界：未初始化、文件不存在、目标已占用与索引不可用', async (t) => {
  const context = await createTestContext(t);
  const fileId = 'ffffffff-0000-4000-8000-000000000001';

  // 未初始化时统一返回 409。
  expectError(
    await context.request('POST', '/rebind', {
      fileId,
      relativePath: 'a.md',
      expectedRevision: 1,
      confirm: true,
    }),
    409,
  );

  const adoptedA = await initializeAndAdoptFile(context, 'docs/a.md', 'A');
  const fileA = adoptedA.fileId;
  await writeOriginal(context.projectRoot, 'docs/b.md', 'B');
  await context.request('GET', '/candidates');
  const adoptedB = expectJson<{ state: StateBody; file: FileBody }>(
    await context.request('POST', '/adopt', { relativePath: 'docs/b.md', confirm: true }),
  );
  const fileB = adoptedB.file.fileId;
  const filesRoot = path.join(context.projectRoot, 'files');

  // 文件标识不存在：404。
  expectError(
    await context.request('POST', '/rebind', {
      fileId,
      relativePath: 'docs/moved.md',
      expectedRevision: 1,
      confirm: true,
    }),
    404,
  );

  // 目标路径与当前路径相同：400。
  expectError(
    await context.request('POST', '/rebind', { fileId: fileA, relativePath: 'docs/a.md', expectedRevision: 1, confirm: true }),
    400,
  );

  // 目标原件不存在：404。
  await fs.rm(path.join(filesRoot, 'docs', 'a.md'));
  expectError(
    await context.request('POST', '/rebind', {
      fileId: fileA,
      relativePath: 'docs/missing.md',
      expectedRevision: 1,
      confirm: true,
    }),
    404,
  );

  // 目标路径已被其他文档占用：409（把 A 的原件放到 B 的路径旁作为未纳管原件，但 b.md 已占用）。
  await writeOriginal(context.projectRoot, 'docs/c.md', 'C');
  await context.request('GET', '/candidates');
  // 先把 B 的原件移走，确保 A 的旧路径缺失而 B 的路径仍被占用
  await fs.rm(path.join(filesRoot, 'docs', 'b.md'));
  expectError(
    await context.request('POST', '/rebind', {
      fileId: fileA,
      relativePath: 'docs/b.md',
      expectedRevision: 1,
      confirm: true,
    }),
    409,
  );

  // 索引不可用时暂停重新绑定：先制造不一致（直接改关系库标签名）。
  await context.prisma.tagIndex.update({
    where: { projectId_id: { projectId: PROJECT_ID, id: TAG_IMPORTANT } },
    data: { name: '离线改名', nameKey: '离线改名' },
  });
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(state.indexReady, false);
  const message = expectError(
    await context.request('POST', '/rebind', {
      fileId: fileA,
      relativePath: 'docs/c.md',
      expectedRevision: 1,
      confirm: true,
    }),
    409,
  );
  assert.match(message, /重建索引/);
  const rebuilt = expectJson<StateBody>(await context.request('POST', '/rebuild-index'));
  assert.equal(rebuilt.indexReady, true);
  // B 的文件仍在清单中（只是原件缺失），A 的两个候选场景没有被误改。
  assert.equal(rebuilt.files?.length, 2);
  assert.ok(rebuilt.files?.some((item) => item.fileId === fileB));
  assert.ok(rebuilt.missingIds?.includes(fileB));

  // 成功重绑到 docs/c.md 后保持身份与标签（无标签）并同步索引。
  const rebound = expectJson<StateBody>(
    await context.request('POST', '/rebind', {
      fileId: fileA,
      relativePath: 'docs/c.md',
      expectedRevision: 1,
      confirm: true,
    }),
  );
  const moved = rebound.files?.find((item) => item.fileId === fileA);
  assert.equal(moved?.relativePath, 'docs/c.md');
  assert.equal(moved?.revision, 2);
  assert.equal(moved?.present, true);
  assert.equal(rebound.indexReady, true);
});
