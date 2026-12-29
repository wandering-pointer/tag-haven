/**
 * 后端应用编排与接口端到端测试：使用临时项目目录与临时 SQLite 库，
 * 经 Fastify inject 走真实路由，验证 JSON → 关系投影 → 检索的完整链路。
 */
import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismaClient } from '@prisma/client';
import { IMAGE_INDEX_VERSION } from '@tag-haven/shared';
import type { LightMyRequestResponse } from 'fastify';

import { createApp, type RegisterProjectRoutes } from '../src/app.js';
import { registerProjectRoutes } from '../src/routes/project.js';
import { MAX_IMAGE_PREVIEW_MAX_BYTES, MAX_PREVIEW_MAX_BYTES } from '../src/services/preview.js';
import { ProjectFiles } from '../src/repositories/project-files.js';
import { ProjectService } from '../src/services/project.js';

/** 测试用固定 UUID：项目。 */
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

/** 测试用固定 UUID：标签「重要」。 */
const TAG_IMPORTANT = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 测试用固定 UUID：标签「报告」。 */
const TAG_REPORT = 'aaaaaaaa-0000-4000-8000-000000000002';

/** 测试用固定 UUID：快捷组。 */
const GROUP_ID = 'bbbbbbbb-0000-4000-8000-000000000001';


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
  /** 发起本机请求。 */
  request: (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
    root?: string,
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
  options: { openFile?: (absolutePath: string) => Promise<void> } = {},
): Promise<TestContext> {
  const tempBase = path.join(WORKSPACE_ROOT, '.temp');
  await fs.mkdir(tempBase, { recursive: true });
  const tempParent = await fs.mkdtemp(path.join(tempBase, 'project-test-'));
  const projectRoot = path.join(tempParent, 'project');
  const databasePath = path.join(tempParent, 'test.db');
  await fs.writeFile(databasePath, '', { flag: 'wx' });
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
  /** 注入系统打开替身，避免测试真正调起外部程序。 */
  const registerRoutes: RegisterProjectRoutes =
    options.openFile === undefined
      ? registerProjectRoutes
      : (instance, deps) =>
          registerProjectRoutes(instance, { ...deps, openFile: options.openFile });
  const { app } = await createApp({
    prisma,
    projectRoot,
    registerProjectRoutes: registerRoutes,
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
  /** 按当前应用发起本机请求。 */
  const request: TestContext['request'] = (method, url, payload, root) =>
    currentApp.inject({
      method,
      url: `/api/project${url}`,
      headers: {
        host: '127.0.0.1:3000',
        'x-taghaven-client': '1',
        ...(root === undefined ? {} : { 'x-taghaven-root': encodeURIComponent(root) }),
        ...(payload === undefined ? {} : { 'content-type': Buffer.isBuffer(payload) ? 'application/octet-stream' : 'application/json' }),
      },
      remoteAddress: '127.0.0.1',
      payload: Buffer.isBuffer(payload) ? payload : payload === undefined ? undefined : JSON.stringify(payload),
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
      registerProjectRoutes: registerRoutes,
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
  tags: Array<{ id: string; name: string }>;
  groups: Array<{ id: string; name: string; tagIds: string[] }>;
} {
  return {
    name: '测试项目',
    projectId: PROJECT_ID,
    tags: [
      { id: TAG_IMPORTANT, name: '重要' },
      { id: TAG_REPORT, name: '报告' },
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
    tags: Array<{ id: string; name: string; color?: unknown }>;
    groups: Array<{ id: string; name: string; tagIds: string[] }>;
  };
  files?: Array<{
    fileId: string;
    relativePath: string;
    revision: number;
    tags: string[];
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
  tags: string[];
  present: boolean;
  updatedAt: string;
}

/** 文件赋标响应形状。 */
interface FileMutationBody {
  manifest: {
    revision: number;
    tags: Array<{ id: string; name: string; color?: unknown }>;
  };
  manifestChanged: boolean;
  file: FileBody;
  changed: boolean;
  indexReady: boolean;
  indexGeneration: number | null;
}

/** 文件永久删除响应形状。 */
interface FileDeleteBody {
  manifest: { revision: number };
  manifestChanged: boolean;
  fileId: string;
  deleted: boolean;
  indexReady: boolean;
  indexGeneration: number | null;
}

/** 初始化并纳管一个文件，返回文件标识与最新修订。 */
async function initializeAndAdoptFile(
  context: TestContext,
  relativePath: string,
  content: string,
  tags?: string[],
): Promise<{ fileId: string; manifestRevision: number; fileRevision: number; text: string }> {
  const init = await context.request('POST', '/initialize', initialLexicon());
  const state = expectJson<StateBody>(init);
  assert.equal(state.status, 'ready');
  await writeOriginal(context.projectRoot, relativePath, content);
  const candidates = expectJson<{ newPaths: string[] }>(await context.request('GET', '/candidates'));
  assert.deepEqual(candidates.newPaths, [relativePath]);
  const adoptBody: Record<string, unknown> = { relativePath, confirm: true };
  if (tags !== undefined) {
    adoptBody.tags = tags;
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
  assert.equal(adopt.file.tags.length, 0);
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

test('按请求切换真实项目目录，释放旧锁，交错写入只作用于目标目录', async (t) => {
  const { projectRoot, request } = await createTestContext(t);
  const other = path.join(path.dirname(projectRoot), '项目 B #1');
  await fs.mkdir(other);
  expectJson(await request('POST', '/initialize', { name: '甲' }));
  expectJson(await request('POST', '/initialize', { name: '乙' }, other));
  await (await ProjectFiles.open(projectRoot)).close();
  await assert.rejects(ProjectFiles.open(other), { code: 'ALREADY_OPEN' });
  const writes = await Promise.all([projectRoot, other].map((root, index) =>
    request('POST', '/tags', { name: `预设${index}`, expectedRevision: 1 }, root),
  ));
  for (const result of writes) expectJson(result);
  for (const [index, root] of [projectRoot, other].entries()) {
    const state = expectJson<StateBody>(await request('GET', '/state', undefined, root));
    assert.deepEqual(state.manifest?.tags.map((tag) => tag.name), [`预设${index}`]);
    await (await ProjectFiles.open(index === 0 ? other : projectRoot)).close();
  }
});

test('标签与快捷组 CRUD：重名、修订冲突与物理删除', async (t) => {
  const context = await createTestContext(t);
  const { manifestRevision } = await initializeAndAdoptFile(
    context,
    'note.txt',
    '内容',
    ['重要', '报告'],
  );
  assert.equal(manifestRevision, 1);

  // 新增标签
  const createdTag = expectJson<{
    manifest: { revision: number; tags: Array<{ id: string; name: string }> };
    changed: boolean;
    tag: { id: string; name: string };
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

  // 删除预设：从清单物理移除、移出所有快捷组、清单修订推进
  const deletedTag = expectJson<{
    manifest: {
      revision: number;
      tags: Array<{ id: string; name: string }>;
      groups: Array<{ id: string; tagIds: string[] }>;
    };
    changed: boolean;
    tag: { id: string; name: string };
  }>(
    await context.request('DELETE', `/tags/${TAG_REPORT}`, {
      expectedRevision: revision,
    }),
  );
  assert.equal(deletedTag.changed, true);
  assert.equal(deletedTag.tag.id, TAG_REPORT);
  assert.equal(deletedTag.tag.name, '报告');
  assert.equal(deletedTag.manifest.revision, revision + 1);
  revision = deletedTag.manifest.revision;
  assert.ok(deletedTag.manifest.tags.every((tag) => tag.id !== TAG_REPORT));
  assert.ok(deletedTag.manifest.groups.every((item) => !item.tagIds.includes(TAG_REPORT)));

  // 删除预设不改变文件标签和修订号。
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  const file = state.files?.[0];
  assert.ok(file !== undefined);
  assert.deepEqual(file.tags, ['重要', '报告']);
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
    await context.request('DELETE', `/tags/${'ffffffff-0000-4000-8000-000000000001'}`, {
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

test('文件赋标：直接追加、按名称、按快捷组、移除与修订冲突', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告\n正文\n');
  const fileId = adopted.fileId;
  let manifestRevision = adopted.manifestRevision;
  let fileRevision = adopted.fileRevision;

  // 追加标签
  const appended = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tags`, {
      tags: ['重要', '报告', '重要'],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(appended.changed, true);
  assert.deepEqual(appended.file.tags, ['重要', '报告']);
  assert.equal(appended.file.revision, fileRevision + 1);
  assert.equal(appended.manifestChanged, false);
  fileRevision = appended.file.revision;

  // 相同集合重复赋标：幂等，不推进文件修订
  const repeated = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tags`, {
      tags: ['报告', '重要'],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(repeated.changed, false);
  assert.equal(repeated.file.revision, fileRevision);

  // 过期文件修订返回 409
  expectError(
    await context.request('POST', `/files/${fileId}/tags`, {
      tags: ['报告'],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision - 1,
    }),
    409,
  );
  // 过期清单修订返回 409
  expectError(
    await context.request('POST', `/files/${fileId}/tags`, {
      tags: ['报告'],
      expectedManifestRevision: manifestRevision + 5,
      expectedFileRevision: fileRevision,
    }),
    409,
  );
  // 按标签名赋标只推进文件修订。
  const byNames = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/tag-names`, {
      names: [' 报告 ', '新标签', '新标签'],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(byNames.manifestChanged, false);
  assert.equal(byNames.changed, true);
  assert.equal(byNames.manifest.revision, manifestRevision);
  assert.equal(byNames.file.revision, fileRevision + 1);
  assert.equal(byNames.manifest.tags.length, 2);
  assert.deepEqual(byNames.file.tags, ['重要', '报告', '新标签']);
  manifestRevision = byNames.manifest.revision;
  fileRevision = byNames.file.revision;

  // 按快捷组赋标：展开组内标签
  const byGroup = expectJson<FileMutationBody>(
    await context.request('PUT', `/files/${fileId}/tags`, {
      tags: ['新标签'],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(byGroup.changed, true);
  assert.equal(byGroup.file.tags.length, 1);
  fileRevision = byGroup.file.revision;

  const fromGroup = expectJson<FileMutationBody>(
    await context.request('POST', `/files/${fileId}/groups`, {
      groupId: GROUP_ID,
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(fromGroup.changed, true);
  assert.ok(fromGroup.file.tags.includes('重要'));
  assert.ok(fromGroup.file.tags.includes('报告'));
  assert.ok(fromGroup.file.tags.includes('新标签'));
  fileRevision = fromGroup.file.revision;

  // 移除标签
  const removed = expectJson<FileMutationBody>(
    await context.request('DELETE', `/files/${fileId}/tags`, {
      tags: ['重要'],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: fileRevision,
    }),
  );
  assert.equal(removed.changed, true);
  assert.ok(!removed.file.tags.includes('重要'));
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
  assert.ok(unchangedFile.tags.includes('报告'));
  assert.equal(unchangedFile.revision, fileRevision);

  // 未知文件返回 404
  expectError(
    await context.request('POST', `/files/${'ffffffff-0000-4000-8000-000000000001'}/tags`, {
      tags: ['报告'],
      expectedManifestRevision: manifestRevision,
      expectedFileRevision: 1,
    }),
    404,
  );

  // 请求体未知字段与类型错误返回 400
  expectError(
    await context.request('POST', `/files/${fileId}/tags`, {
      tags: ['报告'],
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

test('预设重命名、移除与项目重开不改变文件标签及其可检索性', async (t) => {
  const context = await createTestContext(t);
  const { fileId } = await initializeAndAdoptFile(context, 'a.txt', 'A', ['重要', '报告', '自定义']);
  const docPath = path.join(context.projectRoot, 'data', 'a.txt.json');
  const before = await fs.readFile(docPath, 'utf8');
  const doc = JSON.parse(before);
  assert.equal(doc.formatVersion, 2);
  assert.deepEqual(doc.tags, ['重要', '报告', '自定义']);
  assert.equal('tagIds' in doc, false);
  expectJson(await context.request('PATCH', '/tags/' + TAG_IMPORTANT, {
    name: '紧急', expectedRevision: 1,
  }));
  expectJson(await context.request('DELETE', '/tags/' + TAG_REPORT, { expectedRevision: 2 }));
  await context.reopen();
  expectJson(await context.request('POST', '/rebuild-index'));
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.deepEqual(state.files?.[0]?.tags, doc.tags);
  assert.equal(await fs.readFile(docPath, 'utf8'), before);
  for (const value of ['重要', '报告', '自定义', '紧急']) {
    const page = expectJson<{ total: number }>(await context.request('POST', '/query', {
      query: { kind: 'tag', value },
    }));
    assert.equal(page.total, value === '紧急' ? 0 : 1);
  }
  const saved = expectJson<FileMutationBody>(await context.request('POST', '/files/' + fileId + '/tags', {
    tags: ['报告', '手写'], expectedManifestRevision: 3, expectedFileRevision: 1,
  }));
  assert.deepEqual(saved.file.tags, [...doc.tags, '手写']);
  assert.equal(saved.manifest.revision, 3);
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
  assert.equal(batch.manifestChanged, false);
  assert.equal(batch.manifest.revision, manifestRevision);
  assert.equal(batch.indexReady, true);
  manifestRevision = batch.manifest.revision;
  const [resultA, resultB, resultMissing] = batch.results;
  assert.equal(resultA?.fileId, fileAId);
  assert.equal(resultA?.status, 'completed');
  assert.equal(resultA?.changed, true);
  assert.equal(resultA?.file?.revision, 2);
  assert.deepEqual(resultA?.file?.tags, ['批量标签']);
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
  assert.deepEqual(storedB?.tags, []);
  assert.equal(storedA?.revision, 2);

  // 过期清单修订：整批拒绝
  expectError(
    await context.request('POST', '/assign', {
      expectedManifestRevision: manifestRevision + 1,
      target: { kind: 'names', names: ['报告'] },
      files: [{ fileId: fileAId, expectedFileRevision: 2 }],
    }),
    409,
  );

  // 按名称批量追加：两个文件都成功。
  const byNames = expectJson<{
    manifestChanged: boolean;
    results: Array<{ fileId: string; status: string; changed?: boolean; file?: FileBody }>;
  }>(
    await context.request('POST', '/assign', {
      expectedManifestRevision: manifestRevision,
      target: { kind: 'names', names: ['报告'] },
      files: [
        { fileId: fileAId, expectedFileRevision: 2 },
        { fileId: fileBId, expectedFileRevision: 1 },
      ],
    }),
  );
  assert.equal(byNames.manifestChanged, false);
  assert.equal(byNames.results.every((result) => result.status === 'completed' && result.changed === true), true);
  assert.ok(byNames.results[0]?.file?.tags.includes('报告'));
  assert.ok(byNames.results[1]?.file?.tags.includes('报告'));
  assert.deepEqual(byNames.results[0]?.file?.tags, ['批量标签', '报告']);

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
  assert.ok(byGroup.results[0]?.file?.tags.includes('重要'));

  // 对同一批文件做替换、按比较键移除及清空，每批只推进一次索引代次。
  let current = expectJson<StateBody>(await context.request('GET', '/state'));
  for (const [mode, names, expected] of [
    ['replace', ['ABC', '保留'], ['ABC', '保留']],
    ['remove', ['ａｂｃ'], ['保留']],
    ['replace', [], []],
  ] as const) {
    const response = expectJson<{ indexGeneration: number; results: Array<{ file: FileBody }> }>(
      await context.request('POST', '/assign', {
        expectedManifestRevision: manifestRevision,
        mode,
        target: { kind: 'names', names },
        files: current.files?.map((file) => ({ fileId: file.fileId, expectedFileRevision: file.revision })),
      }),
    );
    assert.equal(response.indexGeneration, (current.indexGeneration ?? 0) + 1);
    assert.equal(response.results.length, 2);
    for (const item of response.results) assert.deepEqual(item.file.tags, expected);
    current = expectJson<StateBody>(await context.request('GET', '/state'));
  }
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
      tags: ['重要'],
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
      tags: string[];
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
  assert.deepEqual(all.items[0]?.tags, ['重要']);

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
  // 文本预览上限保持 1 MiB，超过上限按参数错误拒绝。
  const atTextLimit = await context.request(
    'GET',
    `/files/${fileId}/preview?maxBytes=${MAX_PREVIEW_MAX_BYTES}`,
  );
  assert.equal(atTextLimit.statusCode, 200);
  expectError(
    await context.request('GET', `/files/${fileId}/preview?maxBytes=${MAX_PREVIEW_MAX_BYTES + 1}`),
    400,
  );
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
        ...(relativePath === imageRelativePath ? { tags: ['重要'] } : {}),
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
  // 图片字节上限为 32 MiB，允许请求到上限，超过上限按参数错误拒绝。
  const atImageLimit = await context.request(
    'GET',
    `/files/${fileId}/image?maxBytes=${MAX_IMAGE_PREVIEW_MAX_BYTES}`,
  );
  assert.equal(atImageLimit.statusCode, 200);
  expectError(
    await context.request(
      'GET',
      `/files/${fileId}/image?maxBytes=${MAX_IMAGE_PREVIEW_MAX_BYTES + 1}`,
    ),
    400,
  );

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
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告\n', ['重要']);
  assert.equal(adopted.manifestRevision, 1);
  assert.equal(adopted.fileRevision, 1);

  // 1) 关闭项目期间直接改 JSON：标签改名、文件追加赋标并推进业务更新时间，但修订号都不变。
  await context.reopen(async () => {
    const manifestPath = path.join(context.projectRoot, 'config', 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      revision: number;
      tags: Array<{ id: string; name: string }>;
    };
    for (const tag of manifest.tags) {
      if (tag.id === TAG_IMPORTANT) {
        tag.name = '重要（离线改名）';
      }
    }
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const docPath = path.join(context.projectRoot, 'data', 'docs', '报告.md.json');
    const doc = JSON.parse(await fs.readFile(docPath, 'utf8')) as {
      revision: number;
      updatedAt: string;
      tags: string[];
    };
    assert.equal(doc.revision, 1);
    doc.tags = ['报告', '重要'];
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
  assert.deepEqual(afterOfflineEdit.files?.[0]?.tags, ['报告', '重要']);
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
      tags: string[];
    }>;
  }>(await context.request('POST', '/query', { query: null }));
  assert.equal(page.total, 1);
  assert.equal(page.items[0]?.updatedAt, '2025-03-01T00:00:00.000Z');
  assert.deepEqual(page.items[0]?.tags, ['报告', '重要']);
  const byNewName = expectJson<{ total: number }>(
    await context.request('POST', '/query', { query: { kind: 'tag', value: '重要（离线改名）' } }),
  );
  assert.equal(byNewName.total, 0);
  const byOldName = expectJson<{ total: number }>(
    await context.request('POST', '/query', { query: { kind: 'tag', value: '重要' } }),
  );
  assert.equal(byOldName.total, 1, '文件中的原始标签名仍应命中');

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
  await initializeAndAdoptFile(context, 'note.txt', '内容', ['重要']);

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
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告\n内容', ['重要']);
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
  assert.deepEqual(file.tags, ['重要'], '已有标签保留');
  assert.equal(file.present, true);
  assert.deepEqual(rebound.missingIds, []);
  assert.deepEqual(
    [...(rebound.spaces ?? [])].map((space) => space.path),
    ['', 'archive', 'archive/2025', 'docs'],
    '空间来自真实目录：原目录仍真实存在但已空，继续保留',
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
  assert.deepEqual(reboundFile?.tags, ['重要']);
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

test('标签颜色接口：创建带颜色、仅改颜色、改名保色与非法颜色拒绝', async (t) => {
  const context = await createTestContext(t);
  expectJson(await context.request('POST', '/initialize', { name: '颜色项目' }));
  const color = {
    base: '#1A2B3C',
    light: { bg: '#f4f8fd', fg: '#1e3550' },
    dark: { bg: '#0f1d2e', fg: '#d8e8fa' },
  };
  const nextColor = {
    ...color,
    base: '#445566',
    dark: { bg: '#101010', fg: '#ffffff' },
  };

  const created = expectJson<{
    manifest: { revision: number };
    changed: boolean;
    tag: { id: string; name: string; color?: unknown };
  }>(
    await context.request('POST', '/tags', {
      name: '彩色标签',
      color,
      expectedRevision: 1,
    }),
  );
  assert.equal(created.changed, true);
  assert.equal(created.manifest.revision, 2);
  assert.deepEqual(created.tag.color, color);
  const tagId = created.tag.id;

  // 只改颜色：名称保留、修订推进
  const recolored = expectJson<{
    manifest: { revision: number };
    changed: boolean;
    tag: { name: string; color?: { base: string } };
  }>(
    await context.request('PATCH', `/tags/${tagId}`, {
      color: nextColor,
      expectedRevision: 2,
    }),
  );
  assert.equal(recolored.changed, true);
  assert.equal(recolored.tag.name, '彩色标签');
  assert.equal(recolored.tag.color?.base, '#445566');
  assert.equal(recolored.manifest.revision, 3);

  // 只改名：原颜色保留
  const renamed = expectJson<{
    changed: boolean;
    tag: { name: string; color?: { base: string } };
  }>(
    await context.request('PATCH', `/tags/${tagId}`, {
      name: '改名后的标签',
      expectedRevision: 3,
    }),
  );
  assert.equal(renamed.changed, true);
  assert.equal(renamed.tag.name, '改名后的标签');
  assert.equal(renamed.tag.color?.base, '#445566');

  // 同名称同颜色幂等
  const noop = expectJson<{ changed: boolean }>(
    await context.request('PATCH', `/tags/${tagId}`, {
      name: '改名后的标签',
      color: nextColor,
      expectedRevision: 4,
    }),
  );
  assert.equal(noop.changed, false);

  // 两者都不给、非法颜色、未知字段与非法新增颜色均拒绝
  expectError(
    await context.request('PATCH', `/tags/${tagId}`, { expectedRevision: 4 }),
    400,
  );
  expectError(
    await context.request('PATCH', `/tags/${tagId}`, {
      color: { ...color, base: '#12345' },
      expectedRevision: 4,
    }),
    400,
  );
  expectError(
    await context.request('POST', '/tags', {
      name: '坏颜色',
      color: { ...color, light: { bg: '#fff', fg: '#000' } },
      expectedRevision: 4,
    }),
    400,
  );
  expectError(
    await context.request('POST', '/tags', {
      name: '未知字段',
      color,
      extra: true,
      expectedRevision: 4,
    }),
    400,
  );
});

test('备注接口：设置、修改、清除与修订核对，保留标签、颜色与清单', async (t) => {
  const context = await createTestContext(t);
  const color = {
    base: '#112233',
    light: { bg: '#eeeeee', fg: '#111111' },
    dark: { bg: '#222222', fg: '#ffffff' },
  };
  const initialized = expectJson<StateBody>(
    await context.request('POST', '/initialize', {
      name: '备注项目',
      tags: [{ id: TAG_IMPORTANT, name: '重要', color }],
      groups: [],
    }),
  );
  assert.equal(initialized.manifest?.revision, 1);
  await writeOriginal(context.projectRoot, 'docs/report.md', '内容');
  const adopted = expectJson<{ state: StateBody; file: FileBody }>(
    await context.request('POST', '/adopt', { relativePath: 'docs/report.md', confirm: true }),
  );
  const fileId = adopted.file.fileId;

  const noted = expectJson<FileMutationBody & { file: FileBody & { note?: string } }>(
    await context.request('PATCH', `/files/${fileId}/note`, {
      note: '  第一行\n第二行  ',
      expectedFileRevision: 1,
    }),
  );
  assert.equal(noted.manifestChanged, false);
  assert.equal(noted.changed, true);
  assert.equal(noted.file.note, '第一行\n第二行');
  assert.equal(noted.file.revision, 2);
  assert.equal(noted.manifest.revision, 1, '修改备注不改变清单修订');
  assert.deepEqual(noted.manifest.tags[0]?.color, color, '清单标签颜色保留');
  assert.equal(noted.indexReady, true);

  // 状态与重启后均保留备注
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  const stateFile = state.files?.find((item) => item.fileId === fileId) as
    | (FileBody & { note?: string })
    | undefined;
  assert.equal(stateFile?.note, '第一行\n第二行');

  // 相同备注不推进修订
  const noop = expectJson<{ changed: boolean; file: { revision: number } }>(
    await context.request('PATCH', `/files/${fileId}/note`, {
      note: '第一行\n第二行',
      expectedFileRevision: 2,
    }),
  );
  assert.equal(noop.changed, false);
  assert.equal(noop.file.revision, 2);

  // 追标签后备注保留
  const tagged = expectJson<FileMutationBody & { file: FileBody & { note?: string } }>(
    await context.request('POST', `/files/${fileId}/tags`, {
      tags: ['重要'],
      expectedManifestRevision: 1,
      expectedFileRevision: 2,
    }),
  );
  assert.equal(tagged.file.note, '第一行\n第二行');
  assert.equal(tagged.file.revision, 3);
  assert.deepEqual(tagged.file.tags, ['重要']);

  // 错误修订、缺失字段、未知字段、非字符串与控制字符被拒绝
  expectError(
    await context.request('PATCH', `/files/${fileId}/note`, {
      note: '冲突',
      expectedFileRevision: 2,
    }),
    409,
  );
  expectError(
    await context.request('PATCH', `/files/${fileId}/note`, { note: '缺修订' }),
    400,
  );
  expectError(
    await context.request('PATCH', `/files/${fileId}/note`, {
      note: '未知字段',
      expectedFileRevision: 3,
      expectedManifestRevision: 1,
    }),
    400,
  );
  expectError(
    await context.request('PATCH', `/files/${fileId}/note`, {
      note: 42,
      expectedFileRevision: 3,
    }),
    400,
  );
  expectError(
    await context.request('PATCH', `/files/${fileId}/note`, {
      note: '非法\u0000字符',
      expectedFileRevision: 3,
    }),
    400,
  );
  expectError(
    await context.request('PATCH', `/files/${'ffffffff-0000-4000-8000-000000000001'}/note`, {
      note: '不存在',
      expectedFileRevision: 1,
    }),
    404,
  );

  // 空备注清除字段，其他属性保留
  const cleared = expectJson<{ changed: boolean; file: FileBody & { note?: string } }>(
    await context.request('PATCH', `/files/${fileId}/note`, {
      note: '   ',
      expectedFileRevision: 3,
    }),
  );
  assert.equal(cleared.changed, true);
  assert.equal(cleared.file.revision, 4);
  assert.equal('note' in cleared.file, false);
  assert.deepEqual(cleared.file.tags, ['重要']);
  assert.equal(cleared.file.present, true);

  await context.reopen();
  const reopened = expectJson<StateBody>(await context.request('GET', '/state'));
  const reopenedFile = reopened.files?.find((item) => item.fileId === fileId) as
    | (FileBody & { note?: string })
    | undefined;
  assert.equal('note' in (reopenedFile ?? {}), false);
  assert.deepEqual(reopenedFile?.tags, ['重要']);
  assert.deepEqual(reopened.manifest?.tags[0]?.color, color);
});

test('空间接口：创建嵌套真实目录、外部目录增删可见且不写清单', async (t) => {
  const context = await createTestContext(t);
  expectJson(await context.request('POST', '/initialize', { name: '空间项目' }));

  const created = expectJson<StateBody>(
    await context.request('POST', '/spaces', { path: '项目/素材/空目录' }),
  );
  assert.equal(created.status, 'ready');
  assert.equal(created.indexReady, true);
  assert.equal(created.manifest?.revision, 1, '创建空间不修改清单');
  assert.deepEqual(
    created.spaces?.map((space) => space.path),
    ['', '项目', '项目/素材', '项目/素材/空目录'],
  );
  const emptyDir = path.join(context.projectRoot, 'files', '项目', '素材', '空目录');
  assert.ok((await fs.stat(emptyDir)).isDirectory());
  assert.equal(created.spaces?.find((space) => space.path === '项目/素材')?.parentPath, '项目');
  assert.equal(created.spaces?.find((space) => space.path === '项目/素材')?.name, '素材');

  // 幂等与非法路径
  const again = expectJson<StateBody>(await context.request('POST', '/spaces', { path: '项目' }));
  assert.deepEqual(again.spaces, created.spaces);
  const badDirectoryPath = expectError(
    await context.request('POST', '/spaces', { path: '../越界' }),
    400,
  );
  assert.match(badDirectoryPath, /目录路径/);
  assert.equal(badDirectoryPath.includes('空间'), false);
  expectError(await context.request('POST', '/spaces', { path: '' }), 400);
  const badDirectoryPathType = expectError(
    await context.request('POST', '/spaces', { path: 1 }),
    400,
  );
  assert.match(badDirectoryPathType, /目录路径/);
  expectError(await context.request('POST', '/spaces', { path: 'a', extra: true }), 400);

  // 外部已有目录（含空目录）通过状态扫描出现
  await fs.mkdir(path.join(context.projectRoot, 'files', '外部', '空层'), { recursive: true });
  const external = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.ok(external.spaces?.some((space) => space.path === '外部'));
  assert.ok(external.spaces?.some((space) => space.path === '外部/空层'));

  // 外部删除目录后不再出现幽灵空间
  await fs.rm(path.join(context.projectRoot, 'files', '外部'), { recursive: true, force: true });
  const afterDelete = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(afterDelete.spaces?.some((space) => space.path === '外部'), false);
  assert.equal(afterDelete.spaces?.some((space) => space.path === '外部/空层'), false);

  // 目标路径被普通文件占用时拒绝
  await fs.writeFile(path.join(context.projectRoot, 'files', '占位.txt'), 'x');
  expectError(await context.request('POST', '/spaces', { path: '占位.txt' }), 409);
});

test('adopt-batch 整批纳管：一次提交、全部成功才返回状态，失败不产生部分文档', async (t) => {
  const context = await createTestContext(t);
  expectJson(await context.request('POST', '/initialize', { name: '批量项目' }));
  await writeOriginal(context.projectRoot, 'a.txt', 'A');
  await writeOriginal(context.projectRoot, 'docs/b.txt', 'BB');

  expectError(
    await context.request('POST', '/adopt-batch', {
      relativePaths: ['a.txt', 'docs/b.txt'],
      confirm: false,
    }),
    400,
  );
  expectError(
    await context.request('POST', '/adopt-batch', { relativePaths: ['a.txt'] }),
    400,
  );
  expectError(
    await context.request('POST', '/adopt-batch', {
      relativePaths: 'a.txt',
      confirm: true,
    }),
    400,
  );
  expectError(
    await context.request('POST', '/adopt-batch', { relativePaths: [], confirm: true }),
    400,
  );
  expectError(
    await context.request('POST', '/adopt-batch', {
      relativePaths: ['a.txt', 'a.txt'],
      confirm: true,
    }),
    400,
  );
  expectError(
    await context.request('POST', '/adopt-batch', {
      relativePaths: ['a.txt', 'missing.txt'],
      confirm: true,
    }),
    404,
  );
  expectError(
    await context.request('POST', '/adopt-batch', {
      relativePaths: ['a.txt'],
      confirm: true,
      extra: true,
    }),
    400,
  );
  // 失败批次没有写入部分文档
  const afterFailures = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(afterFailures.files?.length, 0);
  const candidates = expectJson<{ newPaths: string[] }>(
    await context.request('GET', '/candidates'),
  );
  assert.deepEqual(candidates.newPaths, ['a.txt', 'docs/b.txt']);

  const before = Date.now();
  const batch = expectJson<{ state: StateBody }>(
    await context.request('POST', '/adopt-batch', {
      relativePaths: ['docs/b.txt', 'a.txt'],
      confirm: true,
    }),
  );
  assert.equal('file' in batch, false, '整批纳管只返回最新状态');
  assert.equal(batch.state.status, 'ready');
  assert.equal(batch.state.indexReady, true);
  assert.equal(batch.state.files?.length, 2);
  assert.deepEqual(
    batch.state.files?.map((file) => file.relativePath).sort(),
    ['a.txt', 'docs/b.txt'],
  );
  assert.deepEqual(batch.state.missingIds, []);
  assert.deepEqual(batch.state.spaces?.map((space) => space.path), ['', 'docs']);
  for (const file of batch.state.files ?? []) {
    assert.equal(file.revision, 1);
    assert.equal(Date.parse(file.updatedAt) >= before - 1000, true);
  }
  const afterBatch = expectJson<{ newPaths: string[] }>(
    await context.request('GET', '/candidates'),
  );
  assert.deepEqual(afterBatch.newPaths, []);
  assert.deepEqual(await fs.readdir(path.join(context.projectRoot, 'config', 'recovery')), []);

  // 已纳管原件再次出现在批次中被整批拒绝
  await writeOriginal(context.projectRoot, 'c.txt', 'C');
  expectError(
    await context.request('POST', '/adopt-batch', {
      relativePaths: ['c.txt', 'a.txt'],
      confirm: true,
    }),
    409,
  );
  const afterConflict = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(afterConflict.files?.length, 2);
  assert.equal(afterConflict.files?.some((file) => file.relativePath === 'c.txt'), false);
});

test('查询排序、offset 跳页、目录递归筛选、无标签筛选与全局排序锚点', async (t) => {
  const context = await createTestContext(t);
  expectJson(await context.request('POST', '/initialize', { name: '查询项目' }));
  const filesRoot = path.join(context.projectRoot, 'files');
  const fixtures: Array<{
    relativePath: string;
    content: string;
    modifiedAt: number;
  }> = [
    { relativePath: 'root.txt', content: '12345', modifiedAt: Date.parse('2025-01-03T00:00:00Z') },
    { relativePath: 'docs/alpha.md', content: '123', modifiedAt: Date.parse('2025-01-01T00:00:00Z') },
    { relativePath: 'docs/sub/deep.webp', content: '1234567', modifiedAt: Date.parse('2025-01-04T00:00:00Z') },
    { relativePath: 'alpha/one.png', content: '12', modifiedAt: Date.parse('2025-01-02T00:00:00Z') },
  ];
  for (const fixture of fixtures) {
    await writeOriginal(context.projectRoot, fixture.relativePath, fixture.content);
    const target = path.join(filesRoot, ...fixture.relativePath.split('/'));
    await fs.utimes(target, fixture.modifiedAt / 1000, fixture.modifiedAt / 1000);
  }
  const adopted = expectJson<{ state: StateBody }>(
    await context.request('POST', '/adopt-batch', {
      relativePaths: fixtures.map((fixture) => fixture.relativePath),
      confirm: true,
    }),
  );
  assert.equal(adopted.state.files?.length, 4);

  interface QueryItem {
    fileId: string;
    relativePath: string;
    directory: string;
    sizeBytes: string | null;
    modifiedAt: string | null;
    updatedAt: string;
  }
  interface QueryPage {
    items: QueryItem[];
    total: number;
    nextAnchor: {
      sortBy?: string;
      sortOrder?: string;
      sortValue?: string | null;
      fileId: string;
    } | null;
  }
  const query = async (
    payload: Record<string, unknown>,
    expectedStatus = 200,
  ): Promise<QueryPage> => expectJson<QueryPage>(await context.request('POST', '/query', payload), expectedStatus);
  const paths = async (payload: Record<string, unknown>): Promise<string[]> =>
    (await query(payload)).items.map((item) => item.relativePath);

  // 名称排序与路径排序（按规范化比较键）
  assert.deepEqual(
    await paths({ query: null, sortBy: 'name', sortOrder: 'asc' }),
    ['docs/alpha.md', 'docs/sub/deep.webp', 'alpha/one.png', 'root.txt'],
  );
  assert.deepEqual(
    await paths({ query: null, sortBy: 'name', sortOrder: 'desc' }),
    ['root.txt', 'alpha/one.png', 'docs/sub/deep.webp', 'docs/alpha.md'],
  );
  assert.deepEqual(
    await paths({ query: null, sortBy: 'path', sortOrder: 'asc' }),
    ['alpha/one.png', 'docs/alpha.md', 'docs/sub/deep.webp', 'root.txt'],
  );
  // 类型（扩展名）排序
  assert.deepEqual(
    await paths({ query: null, sortBy: 'type', sortOrder: 'asc' }),
    ['docs/alpha.md', 'alpha/one.png', 'root.txt', 'docs/sub/deep.webp'],
  );
  // 大小排序：12、123、12345、1234567
  assert.deepEqual(
    await paths({ query: null, sortBy: 'size', sortOrder: 'asc' }),
    ['alpha/one.png', 'docs/alpha.md', 'root.txt', 'docs/sub/deep.webp'],
  );
  assert.deepEqual(
    await paths({ query: null, sortBy: 'size', sortOrder: 'desc' }),
    ['docs/sub/deep.webp', 'root.txt', 'docs/alpha.md', 'alpha/one.png'],
  );
  // 修改时间排序
  assert.deepEqual(
    await paths({ query: null, sortBy: 'modifiedAt', sortOrder: 'asc' }),
    ['docs/alpha.md', 'alpha/one.png', 'root.txt', 'docs/sub/deep.webp'],
  );
  assert.deepEqual(
    await paths({ query: null, sortBy: 'modifiedAt', sortOrder: 'desc' }),
    ['docs/sub/deep.webp', 'root.txt', 'alpha/one.png', 'docs/alpha.md'],
  );

  // 省略排序参数时默认按原件修改时间降序
  const allPaths = ['docs/sub/deep.webp', 'root.txt', 'alpha/one.png', 'docs/alpha.md'];
  assert.deepEqual(await paths({ query: null }), allPaths);

  // 目录范围含自身与全部后代；省略、空串与 / 均为根目录（全部文件）；查询叶子的 space 仍含后代
  assert.deepEqual(
    await paths({ query: null, space: 'docs' }),
    ['docs/sub/deep.webp', 'docs/alpha.md'],
  );
  assert.deepEqual(
    await paths({ query: null, space: 'docs/' }),
    ['docs/sub/deep.webp', 'docs/alpha.md'],
  );
  assert.deepEqual(await paths({ query: null, space: 'docs/sub' }), ['docs/sub/deep.webp']);
  assert.deepEqual(await paths({ query: null, space: '' }), allPaths);
  assert.deepEqual(await paths({ query: null, space: '/' }), allPaths);
  assert.deepEqual(await paths({ query: null, space: 'alpha' }), ['alpha/one.png']);
  assert.equal((await query({ query: null, space: 'docs' })).total, 2);
  assert.deepEqual(
    (await query({ query: { kind: 'space', value: 'docs' } })).items.map((item) => item.relativePath).sort(),
    ['docs/alpha.md', 'docs/sub/deep.webp'],
  );

  // 无标签筛选只保留未引用标签的文件，并与目录范围、查询条件取交集
  const manifestRevision = adopted.state.manifest?.revision ?? 0;
  const filesByPath = new Map(
    (adopted.state.files ?? []).map((file) => [file.relativePath, file]),
  );
  for (const taggedPath of ['docs/alpha.md', 'root.txt']) {
    const file = filesByPath.get(taggedPath);
    assert.ok(file !== undefined, `应存在原件 ${taggedPath}`);
    expectJson<FileMutationBody>(
      await context.request('POST', `/files/${file.fileId}/tag-names`, {
        names: ['重要'],
        expectedManifestRevision: manifestRevision,
        expectedFileRevision: file.revision,
      }),
    );
  }
  assert.deepEqual(
    await paths({ query: null, untagged: true }),
    ['docs/sub/deep.webp', 'alpha/one.png'],
  );
  assert.deepEqual(await paths({ query: null, untagged: false }), allPaths);
  assert.equal((await query({ query: null, untagged: false })).total, 4);
  assert.deepEqual(
    await paths({ query: null, untagged: true, space: 'docs' }),
    ['docs/sub/deep.webp'],
  );
  assert.deepEqual(
    await paths({ query: { kind: 'keyword', value: 'deep' }, untagged: true }),
    ['docs/sub/deep.webp'],
  );
  assert.deepEqual(
    await paths({ query: { kind: 'keyword', value: 'root' }, untagged: true }),
    [],
  );
  assert.deepEqual(
    await paths({ query: { kind: 'tag', value: '重要' }, untagged: true }),
    [],
  );
  assert.deepEqual(
    await paths({ query: { kind: 'tag', value: '重要' }, untagged: false }).then((list) => [...list].sort()),
    ['docs/alpha.md', 'root.txt'],
  );

  // 全局排序锚点：逐页遍历全部结果，不重不漏
  const first = await query({ query: null, sortBy: 'name', sortOrder: 'asc', limit: 2 });
  assert.equal(first.total, 4);
  assert.equal(first.items.length, 2);
  assert.equal(first.nextAnchor?.sortBy, 'name');
  assert.equal(first.nextAnchor?.sortOrder, 'asc');
  assert.equal(first.nextAnchor?.sortValue, 'deep.webp');
  const second = await query({
    query: null,
    sortBy: 'name',
    sortOrder: 'asc',
    limit: 2,
    anchor: first.nextAnchor,
  });
  assert.equal(second.nextAnchor, null);
  assert.deepEqual(
    [...first.items, ...second.items].map((item) => item.relativePath),
    ['docs/alpha.md', 'docs/sub/deep.webp', 'alpha/one.png', 'root.txt'],
  );
  // 排序方式变化时锚点失效
  expectError(
    await context.request('POST', '/query', {
      query: null,
      sortBy: 'size',
      sortOrder: 'asc',
      limit: 2,
      anchor: first.nextAnchor,
    }),
    409,
  );
  // 目录范围不同的锚点也不可复用
  expectError(
    await context.request('POST', '/query', {
      query: null,
      sortBy: 'name',
      sortOrder: 'asc',
      space: 'docs',
      limit: 2,
      anchor: first.nextAnchor,
    }),
    409,
  );
  // 启用无标签筛选的锚点不可在未筛选时复用
  const untaggedFirst = await query({ query: null, untagged: true, limit: 1 });
  assert.ok(untaggedFirst.nextAnchor !== null);
  expectError(
    await context.request('POST', '/query', {
      query: null,
      limit: 1,
      anchor: untaggedFirst.nextAnchor,
    }),
    409,
  );

  // offset 任意跳页
  const offsetPage = await query({
    query: null,
    sortBy: 'size',
    sortOrder: 'asc',
    offset: 1,
    limit: 2,
  });
  assert.deepEqual(
    offsetPage.items.map((item) => item.relativePath),
    ['docs/alpha.md', 'root.txt'],
  );
  assert.equal(offsetPage.total, 4);
  assert.equal((await query({ query: null, offset: 10 })).items.length, 0);
  // offset 与 anchor 互斥，非法参数均 400
  expectError(
    await context.request('POST', '/query', {
      query: null,
      offset: 1,
      anchor: offsetPage.nextAnchor,
    }),
    400,
  );
  for (const bad of [
    { offset: -1 },
    { offset: 1.5 },
    { sortBy: 'unknown' },
    { sortOrder: 'up' },
    { space: 1 },
  ]) {
    expectError(
      await context.request('POST', '/query', { query: null, ...bad }),
      400,
    );
  }
  // 目录参数与无标签筛选的非法类型按参数错误拒绝，文案使用「目录」而不是「空间」。
  const badDirectoryMessage = expectError(
    await context.request('POST', '/query', { query: null, space: 1 }),
    400,
  );
  assert.match(badDirectoryMessage, /目录参数/);
  assert.equal(badDirectoryMessage.includes('空间'), false);
  for (const badUntagged of ['yes', 1, null]) {
    const message = expectError(
      await context.request('POST', '/query', { query: null, untagged: badUntagged }),
      400,
    );
    assert.match(message, /无标签筛选/);
  }
});

test('系统打开拒绝非文档和媒体，即使文件名中间含有图片扩展名', async (t) => {
  let called = false;
  const context = await createTestContext(t, { openFile: async () => { called = true; } });
  const { fileId } = await initializeAndAdoptFile(context, 'docs/照片.jpg.exe', '测试文本');
  const message = expectError(await context.request('POST', `/files/${fileId}/open`), 409);
  assert.match(message, /常用文档和媒体/);
  assert.equal(called, false);
});

test('用系统默认程序打开原件：走安全路径核对、不泄露绝对路径、失败返回中文原因', async (t) => {
  const openedPaths: string[] = [];
  let failOpen = false;
  const context = await createTestContext(t, {
    openFile: async (absolutePath) => {
      if (failOpen) {
        throw new Error('spawn failed');
      }
      openedPaths.push(absolutePath);
    },
  });
  const { fileId } = await initializeAndAdoptFile(context, 'docs/报告.md', '内容');

  // 成功打开：调用系统打开程序，只返回已打开标记，不返回原件绝对路径。
  const opened = await context.request('POST', `/files/${fileId}/open`);
  assert.equal(opened.statusCode, 200, `响应体：${opened.body}`);
  assert.deepEqual(opened.json(), { opened: true });
  assert.equal(
    openedPaths.length,
    1,
    '应把经核验的原件绝对路径交给系统打开程序',
  );
  assert.equal(
    openedPaths[0],
    path.join(context.projectRoot, 'files', 'docs', '报告.md'),
  );
  assert.equal(opened.body.includes(context.projectRoot), false, '响应不得泄露项目根');

  // 未知文件标识：404，不调用系统打开程序。
  expectError(
    await context.request('POST', '/files/ffffffff-0000-4000-8000-000000000001/open'),
    404,
  );
  assert.equal(openedPaths.length, 1);

  // 原件缺失：404，不调用系统打开程序。
  await fs.rm(path.join(context.projectRoot, 'files', 'docs', '报告.md'));
  expectError(await context.request('POST', `/files/${fileId}/open`), 404);
  assert.equal(openedPaths.length, 1);

  // 系统打开程序失败：409 中文原因，不泄露内部错误。
  await writeOriginal(context.projectRoot, 'docs/报告.md', '内容');
  failOpen = true;
  const failure = expectError(await context.request('POST', `/files/${fileId}/open`), 409);
  assert.match(failure, /无法用系统默认程序打开/);
  assert.equal(failure.includes('spawn failed'), false);
});

test('标签顺序接口：只重排已有标签、保留写法与修订，状态与查询同步且无需重建索引', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告', ['重要', '报告', '甲']);
  const fileId = adopted.fileId;
  const fileRevision = adopted.fileRevision;
  assert.equal(fileRevision, 1);

  const reordered = expectJson<FileMutationBody>(
    await context.request('PATCH', `/files/${fileId}/tag-order`, {
      tags: ['甲', '报告', '重要'],
      expectedRevision: fileRevision,
    }),
  );
  assert.equal(reordered.changed, true);
  assert.equal(reordered.manifestChanged, false);
  assert.equal(reordered.indexReady, true);
  assert.deepEqual(reordered.file.tags, ['甲', '报告', '重要']);
  assert.equal(reordered.file.revision, fileRevision + 1);
  const nextRevision = reordered.file.revision;

  // 状态与查询都按新顺序返回，投影集合未变，无需重建索引。
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(state.indexReady, true);
  assert.deepEqual(state.files?.find((file) => file.fileId === fileId)?.tags, ['甲', '报告', '重要']);
  const queried = expectJson<{ items: Array<{ fileId: string; tags: string[] }> }>(
    await context.request('POST', '/query', { query: null }),
  );
  assert.deepEqual(queried.items.find((item) => item.fileId === fileId)?.tags, ['甲', '报告', '重要']);

  // 相同顺序重排：不推进修订。
  const unchanged = expectJson<FileMutationBody>(
    await context.request('PATCH', `/files/${fileId}/tag-order`, {
      tags: ['甲', '报告', '重要'],
      expectedRevision: nextRevision,
    }),
  );
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.file.tags, ['甲', '报告', '重要']);
  assert.equal(unchanged.file.revision, nextRevision);

  // 过期修订 409，未知文件 404。
  expectError(
    await context.request('PATCH', `/files/${fileId}/tag-order`, {
      tags: ['重要', '报告', '甲'],
      expectedRevision: nextRevision - 1,
    }),
    409,
  );
  expectError(
    await context.request('PATCH', '/files/ffffffff-0000-4000-8000-000000000001/tag-order', {
      tags: [],
      expectedRevision: nextRevision,
    }),
    404,
  );
  // 非排列、非法类型与未知字段都按参数错误拒绝，不改变现有顺序。
  for (const badBody of [
    { tags: ['甲', '报告'], expectedRevision: nextRevision },
    { tags: ['甲', '报告', '重要', '新标签'], expectedRevision: nextRevision },
    { tags: ['甲', '甲', '报告'], expectedRevision: nextRevision },
    { tags: ['甲', '报告', 'X'], expectedRevision: nextRevision },
    { tags: ['甲', '报告', '重要'], expectedRevision: 0 },
    { tags: ['甲', '报告', '重要'], expectedRevision: '2' },
    { tags: '甲', expectedRevision: nextRevision },
    { tags: ['甲', '报告', '重要'], expectedRevision: nextRevision, extra: true },
  ]) {
    expectError(await context.request('PATCH', `/files/${fileId}/tag-order`, badBody), 400);
  }
  const after = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.deepEqual(after.files?.find((file) => file.fileId === fileId)?.tags, ['甲', '报告', '重要']);
});

test('重命名接口：保留身份、标签与备注并同步索引，拒绝冲突、越界与缺失原件', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'docs/报告.md', '# 报告\n正文\n', ['重要', '报告']);
  const fileId = adopted.fileId;

  await writeOriginal(context.projectRoot, 'docs/其他.txt', '其他');
  expectJson<{ newPaths: string[] }>(await context.request('GET', '/candidates'));
  const adoptedOther = expectJson<{ file: FileBody }>(
    await context.request('POST', '/adopt', { relativePath: 'docs/其他.txt', confirm: true }),
  );
  const otherId = adoptedOther.file.fileId;

  const noted = expectJson<FileMutationBody>(
    await context.request('PATCH', `/files/${fileId}/note`, {
      note: '保留备注',
      expectedFileRevision: adopted.fileRevision,
    }),
  );
  const fileRevision = noted.file.revision;
  await fs.mkdir(path.join(context.projectRoot, 'config', 'thumbnails'), { recursive: true });
  await fs.writeFile(
    path.join(context.projectRoot, 'config', 'thumbnails', `${fileId}.png`),
    'thumb',
  );

  const renamed = expectJson<FileMutationBody & { file: FileBody & { note?: string } }>(
    await context.request('PATCH', `/files/${fileId}/name`, {
      name: '新报告.md',
      expectedRevision: fileRevision,
    }),
  );
  assert.equal(renamed.changed, true);
  assert.equal(renamed.manifestChanged, false);
  assert.equal(renamed.indexReady, true);
  assert.equal(renamed.manifest.revision, adopted.manifestRevision);
  assert.equal(renamed.file.fileId, fileId);
  assert.equal(renamed.file.relativePath, 'docs/新报告.md');
  assert.equal(renamed.file.revision, fileRevision + 1);
  assert.deepEqual(renamed.file.tags, ['重要', '报告']);
  assert.equal(renamed.file.note, '保留备注');
  assert.equal(renamed.file.present, true);

  // 原件实际移动，缩略图与逐文件文档按文件标识保留。
  await assert.rejects(fs.stat(path.join(context.projectRoot, 'files', 'docs', '报告.md')), {
    code: 'ENOENT',
  });
  assert.equal(
    await fs.readFile(path.join(context.projectRoot, 'files', 'docs', '新报告.md'), 'utf8'),
    '# 报告\n正文\n',
  );
  assert.equal(
    await fs.readFile(path.join(context.projectRoot, 'config', 'thumbnails', `${fileId}.png`), 'utf8'),
    'thumb',
  );
  const preview = expectJson<{ text: string; relativePath: string }>(
    await context.request('GET', `/files/${fileId}/preview`),
  );
  assert.equal(preview.text, '# 报告\n正文\n');
  assert.equal(preview.relativePath, 'docs/新报告.md');

  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(state.indexReady, true);
  assert.equal(state.files?.find((file) => file.fileId === fileId)?.relativePath, 'docs/新报告.md');
  assert.ok(state.spaces?.some((space) => space.path === 'docs'));
  const queried = expectJson<{
    items: Array<{ fileId: string; relativePath: string; fileName: string }>;
  }>(await context.request('POST', '/query', { query: null }));
  const queryItem = queried.items.find((item) => item.fileId === fileId);
  assert.equal(queryItem?.relativePath, 'docs/新报告.md');
  assert.equal(queryItem?.fileName, '新报告.md');

  // 与当前名称相同：不写盘、不推进修订。
  const unchanged = expectJson<FileMutationBody>(
    await context.request('PATCH', `/files/${fileId}/name`, {
      name: '新报告.md',
      expectedRevision: renamed.file.revision,
    }),
  );
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.file.revision, renamed.file.revision);
  assert.equal(unchanged.file.relativePath, 'docs/新报告.md');

  // 过期修订 409。
  expectError(
    await context.request('PATCH', `/files/${fileId}/name`, {
      name: '再改.md',
      expectedRevision: renamed.file.revision - 1,
    }),
    409,
  );
  // 非法名称 400：不允许路径分隔、越界、设备保留名、禁用字符或空值。
  for (const badName of ['', 'a/b.md', '..', 'x.md.', 'con', 'a?b.md', 'a:b.md']) {
    expectError(
      await context.request('PATCH', `/files/${fileId}/name`, {
        name: badName,
        expectedRevision: renamed.file.revision,
      }),
      400,
    );
  }
  // 未知文件 404。
  expectError(
    await context.request('PATCH', '/files/ffffffff-0000-4000-8000-000000000001/name', {
      name: 'x.md',
      expectedRevision: 1,
    }),
    404,
  );
  // 目标名称被其他受管文件或未纳管原件占用：409，原有内容不动。
  const occupiedMessage = expectError(
    await context.request('PATCH', `/files/${fileId}/name`, {
      name: '其他.txt',
      expectedRevision: renamed.file.revision,
    }),
    409,
  );
  assert.match(occupiedMessage, /占用/);
  await writeOriginal(context.projectRoot, 'docs/占位.txt', '占位');
  const looseMessage = expectError(
    await context.request('PATCH', `/files/${fileId}/name`, {
      name: '占位.txt',
      expectedRevision: renamed.file.revision,
    }),
    409,
  );
  assert.match(looseMessage, /覆盖|已存在/);
  assert.equal(
    await fs.readFile(path.join(context.projectRoot, 'files', 'docs', '占位.txt'), 'utf8'),
    '占位',
  );
  // 缺失原件：404，保留元数据。
  await fs.rm(path.join(context.projectRoot, 'files', 'docs', '其他.txt'));
  expectError(
    await context.request('PATCH', `/files/${otherId}/name`, {
      name: '改名.txt',
      expectedRevision: adoptedOther.file.revision,
    }),
    404,
  );
  const finalState = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.ok(finalState.files?.some((file) => file.fileId === otherId && file.relativePath === 'docs/其他.txt'));
  assert.deepEqual(await fs.readdir(path.join(context.projectRoot, 'config', 'recovery')), []);
});

test('永久删除接口：删除在线原件、元数据与缩略图并同步索引，拒绝缺失原件与冲突', async (t) => {
  const context = await createTestContext(t);
  const adopted = await initializeAndAdoptFile(context, 'docs/删除.md', '删除内容', ['重要']);
  const fileId = adopted.fileId;
  await writeOriginal(context.projectRoot, 'docs/保留.txt', '保留');
  expectJson<{ newPaths: string[] }>(await context.request('GET', '/candidates'));
  const adoptedKeep = expectJson<{ file: FileBody }>(
    await context.request('POST', '/adopt', { relativePath: 'docs/保留.txt', confirm: true }),
  );
  const keepId = adoptedKeep.file.fileId;
  await fs.mkdir(path.join(context.projectRoot, 'config', 'thumbnails'), { recursive: true });
  await fs.writeFile(
    path.join(context.projectRoot, 'config', 'thumbnails', `${fileId}.png`),
    'thumb',
  );

  // 缺少请求体、缺少修订或包含未知字段：400。
  expectError(await context.request('DELETE', `/files/${fileId}`), 400);
  expectError(
    await context.request('DELETE', `/files/${fileId}`, { expectedRevision: 1, extra: true }),
    400,
  );
  // 过期修订：409，不删除任何内容。
  expectError(
    await context.request('DELETE', `/files/${fileId}`, { expectedRevision: adopted.fileRevision + 5 }),
    409,
  );
  assert.ok(await fs.stat(path.join(context.projectRoot, 'files', 'docs', '删除.md')));

  const deleted = expectJson<FileDeleteBody>(
    await context.request('DELETE', `/files/${fileId}`, {
      expectedRevision: adopted.fileRevision,
    }),
  );
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.fileId, fileId);
  assert.equal(deleted.manifestChanged, false);
  assert.equal(deleted.manifest.revision, adopted.manifestRevision);
  assert.equal(deleted.indexReady, true);
  assert.equal(typeof deleted.indexGeneration, 'number');
  await assert.rejects(fs.stat(path.join(context.projectRoot, 'files', 'docs', '删除.md')), {
    code: 'ENOENT',
  });
  await assert.rejects(
    fs.stat(path.join(context.projectRoot, 'data', 'docs', '删除.md.json')),
    { code: 'ENOENT' },
  );
  await assert.rejects(
    fs.stat(path.join(context.projectRoot, 'config', 'thumbnails', `${fileId}.png`)),
    { code: 'ENOENT' },
  );
  assert.deepEqual(await fs.readdir(path.join(context.projectRoot, 'config', 'recovery')), []);

  // 状态与查询不再包含已删除文件；其他文件完整保留。
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(state.indexReady, true);
  assert.equal(state.files?.some((file) => file.fileId === fileId), false);
  assert.ok(state.files?.some((file) => file.fileId === keepId));
  const queried = expectJson<{ items: Array<{ fileId: string }> }>(
    await context.request('POST', '/query', { query: null }),
  );
  assert.equal(queried.items.some((item) => item.fileId === fileId), false);
  assert.ok(queried.items.some((item) => item.fileId === keepId));
  assert.equal(
    await fs.readFile(path.join(context.projectRoot, 'files', 'docs', '保留.txt'), 'utf8'),
    '保留',
  );

  // 重复删除与未知文件：404。
  expectError(
    await context.request('DELETE', `/files/${fileId}`, { expectedRevision: adopted.fileRevision }),
    404,
  );
  expectError(
    await context.request('DELETE', '/files/ffffffff-0000-4000-8000-000000000001', {
      expectedRevision: 1,
    }),
    404,
  );

  // 原件缺失：404，不删除元数据与缩略图。
  await writeOriginal(context.projectRoot, 'docs/离线.md', '离线');
  expectJson<{ newPaths: string[] }>(await context.request('GET', '/candidates'));
  const adoptedMissing = expectJson<{ file: FileBody }>(
    await context.request('POST', '/adopt', { relativePath: 'docs/离线.md', confirm: true }),
  );
  const missingId = adoptedMissing.file.fileId;
  await fs.writeFile(
    path.join(context.projectRoot, 'config', 'thumbnails', `${missingId}.png`),
    'thumb-missing',
  );
  await fs.rm(path.join(context.projectRoot, 'files', 'docs', '离线.md'));
  const missingMessage = expectError(
    await context.request('DELETE', `/files/${missingId}`, {
      expectedRevision: adoptedMissing.file.revision,
    }),
    404,
  );
  assert.match(missingMessage, /原件不存在/);
  assert.ok(await fs.stat(path.join(context.projectRoot, 'data', 'docs', '离线.md.json')));
  assert.ok(await fs.stat(path.join(context.projectRoot, 'config', 'thumbnails', `${missingId}.png`)));
  expectJson<{ missingIds: string[] }>(await context.request('POST', '/refresh'));
  const afterMissing = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.ok(afterMissing.files?.some((file) => file.fileId === missingId));
  assert.ok(afterMissing.missingIds?.includes(missingId));
});

test('ProjectService.resolveDesktopFile 仅内部解析原件路径并沿用预览安全校验', async (t) => {
  const context = await createTestContext(t);
  const { fileId } = await initializeAndAdoptFile(context, 'docs/桌面.txt', '内容');
  expectJson(await context.request('POST', '/close'));

  const service = new ProjectService({ prisma: context.prisma, root: context.projectRoot });
  try {
    const resolved = await service.resolveDesktopFile(fileId);
    assert.deepEqual(resolved, {
      absolutePath: path.join(context.projectRoot, 'files', 'docs', '桌面.txt'),
      relativePath: 'docs/桌面.txt',
    });
    await assert.rejects(
      service.resolveDesktopFile('ffffffff-0000-4000-8000-000000000001'),
      (error: unknown) => {
        const failure = error as { statusCode?: number; code?: string };
        return failure.statusCode === 404 && failure.code === 'FILE_NOT_FOUND';
      },
    );
    // 缺失原件时同样拒绝，不返回任何路径。
    await fs.rm(path.join(context.projectRoot, 'files', 'docs', '桌面.txt'));
    await assert.rejects(
      service.resolveDesktopFile(fileId),
      (error: unknown) => (error as { code?: string }).code === 'FILE_NOT_FOUND',
    );
  } finally {
    await service.close();
  }

  // 不存在对外 HTTP 路由暴露原件绝对路径。
  const missingRoute = await context.request('POST', `/files/${fileId}/desktop`);
  assert.equal(missingRoute.statusCode, 404);
  assert.equal(missingRoute.body.includes(context.projectRoot), false);
  // 服务关闭后 HTTP 请求按需重开项目。
  const state = expectJson<StateBody>(await context.request('GET', '/state'));
  assert.equal(state.status, 'ready');
});

test('工作台状态复用扫描时的实际原件属性，外部改图不会改写逐文件文档', async (t) => {
  const context = await createTestContext(t);
  await initializeAndAdoptFile(context, 'image.jpg', 'abc');
  const doc = path.join(context.projectRoot, 'data', 'image.jpg.json');
  const before = await fs.readFile(doc, 'utf8');
  const original = path.join(context.projectRoot, 'files', 'image.jpg');
  await fs.writeFile(original, 'changed');
  const stats = await fs.stat(original);
  for (const reopen of [false, true]) {
    if (reopen) await context.reopen();
    const state = expectJson<{ files: { observation: unknown }[] }>(await context.request('GET', '/state'));
    assert.deepEqual(state.files[0].observation, { sizeBytes: '7', modifiedAt: stats.mtime.toISOString() });
    assert.equal(await fs.readFile(doc, 'utf8'), before);
  }
});

test('搜图分片可随项目重开，清理不改原件和元数据，旧代次不可回写', async t => {
  const context = await createTestContext(t);
  const { request, projectRoot } = context;
  await initializeAndAdoptFile(context, 'a.jpg', 'original', ['重要']);
  const doc = path.join(projectRoot, 'data', 'a.jpg.json');
  const before = await fs.readFile(doc);
  const directory = path.join(projectRoot, 'config', 'image-search');
  const url = `/image-index/${PROJECT_ID}`;
  type Info = { epoch: string; version: number; versions: number[]; parts: string[]; exists: boolean; bytes: number };
  const inspect = async () => expectJson<Info>(await request('GET', url));
  const initial = await inspect();
  assert.equal(initial.exists, false);
  assert.equal(initial.version, IMAGE_INDEX_VERSION);
  assert.deepEqual(initial.versions, []);
  const part = `/image-index/${initial.epoch}/0f`;
  const data = Buffer.from([0, 0, 0, 2, 91, 93]);
  const bytes = Buffer.concat([data, createHash('sha256').update(data).digest()]);
  expectError(await request('PUT', part, data), 400);
  expectError(await request('PUT', part + 'x', bytes), 400);
  assert.equal((await request('PUT', part, bytes)).statusCode, 204);
  assert.deepEqual(await fs.readFile(path.join(directory, `v${IMAGE_INDEX_VERSION}-0f.bin`)), bytes);
  await context.reopen();
  const info = await inspect();
  assert.notEqual(info.epoch, initial.epoch);
  assert.deepEqual(info.versions, [IMAGE_INDEX_VERSION]);
  assert.deepEqual(info.parts, ['0f']);
  assert.equal(info.bytes, bytes.length);
  const current = `/image-index/${info.epoch}/0f`;
  assert.deepEqual((await request('GET', current)).rawPayload, bytes);
  expectError(await request('DELETE', '/image-index/wrong'), 409);
  const empty = expectJson<Info>(await request('DELETE', url));
  assert.equal(empty.bytes, 0);
  assert.equal(empty.exists, true);
  expectError(await request('PUT', current, bytes), 409);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.deepEqual(await fs.readFile(doc), before);
  assert.equal(await fs.readFile(path.join(projectRoot, 'files', 'a.jpg'), 'utf8'), 'original');
});

test('不兼容或混合版本不阻止打开项目，暂停分片读写，明确清理后可重建', async t => {
  const context = await createTestContext(t);
  const { request, projectRoot } = context;
  await request('POST', '/initialize', initialLexicon());
  const directory = path.join(projectRoot, 'config', 'image-search');
  const url = `/image-index/${PROJECT_ID}`;
  type Info = { epoch: string | null; versions: number[]; parts: string[]; bytes: number };
  const inspect = async () => expectJson<Info>(await request('GET', url));
  const before = await inspect();
  const other = IMAGE_INDEX_VERSION + 1;
  const incompatible = path.join(directory, `v${other}-ff.bin`);
  await fs.mkdir(directory);
  await fs.writeFile(incompatible, 'keep');
  const foreign = await inspect();
  assert.deepEqual(foreign.versions, [other]);
  assert.equal(foreign.epoch, null);
  assert.deepEqual(foreign.parts, []);
  expectError(await request('GET', `/image-index/${before.epoch}/ff`), 409);
  const data = Buffer.from([0, 0, 0, 2, 91, 93]);
  const bytes = Buffer.concat([data, createHash('sha256').update(data).digest()]);
  expectError(await request('PUT', `/image-index/${before.epoch}/ff`, bytes), 409);
  await fs.writeFile(path.join(directory, `v${IMAGE_INDEX_VERSION}-ff.bin`), bytes);
  await context.reopen();
  expectJson(await request('GET', '/state'));
  const mixed = await inspect();
  assert.deepEqual(mixed.versions, [IMAGE_INDEX_VERSION, other]);
  assert.equal(mixed.epoch, null);
  assert.deepEqual(mixed.parts, []);
  assert.equal(mixed.bytes, bytes.length + Buffer.byteLength('keep'));
  assert.equal(await fs.readFile(incompatible, 'utf8'), 'keep');
  const cleared = expectJson<Info>(await request('DELETE', url));
  assert.ok(cleared.epoch);
  assert.deepEqual(cleared.versions, []);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.equal((await request('PUT', `/image-index/${cleared.epoch}/ff`, bytes)).statusCode, 204);
  assert.deepEqual((await inspect()).versions, [IMAGE_INDEX_VERSION]);
});

test('清理搜图索引拒绝未知内容和硬链接，保留现场', async t => {
  const { request, projectRoot } = await createTestContext(t);
  await request('POST', '/initialize', initialLexicon());
  const directory = path.join(projectRoot, 'config', 'image-search');
  await fs.mkdir(directory);
  const url = `/image-index/${PROJECT_ID}`;
  const unknown = path.join(directory, 'v02-ff.bin');
  await fs.writeFile(path.join(directory, 'v1-00.bin'), 'old');
  await fs.writeFile(unknown, 'keep');
  expectError(await request('DELETE', url), 400);
  assert.equal(await fs.readFile(unknown, 'utf8'), 'keep');
  await fs.rename(unknown, path.join(projectRoot, 'files', 'keep.txt'));
  await fs.link(path.join(projectRoot, 'files', 'keep.txt'), path.join(directory, 'v2-ff.bin'));
  expectError(await request('DELETE', url), 409);
  assert.equal(await fs.readFile(path.join(directory, 'v1-00.bin'), 'utf8'), 'old');
});
