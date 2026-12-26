import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismaClient } from '@prisma/client';

import {
  METADATA_FORMAT_VERSION,
  parseProjectManifest,
  type FileMetadata,
  type ProjectManifest,
} from '../src/lib/metadata.js';
import { ProjectFiles, type ProjectSnapshot } from '../src/repositories/project-files.js';
import { ProjectIndex, ProjectIndexError } from '../src/repositories/project-index.js';
import { searchFiles } from '../src/services/search.js';

/** 测试用固定 UUID：项目。 */
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

/** 测试用固定 UUID：另一项目（隔离测试）。 */
const OTHER_PROJECT_ID = '99999999-0000-4000-8000-000000000001';

/** 测试用固定 UUID：标签。 */
const TAG_IMPORTANT = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 测试用固定 UUID：另一标签。 */
const TAG_REPORT = 'aaaaaaaa-0000-4000-8000-000000000002';

/** 测试用固定 UUID：已从清单删除的旧标签。 */
const TAG_RETIRED = 'aaaaaaaa-0000-4000-8000-000000000003';

/** 测试用固定 UUID：快捷组。 */
const GROUP_ID = 'bbbbbbbb-0000-4000-8000-000000000001';

/** 测试用固定 UUID：文件 A。 */
const FILE_A = 'cccccccc-0000-4000-8000-000000000001';

/** 测试用固定 UUID：文件 B。 */
const FILE_B = 'cccccccc-0000-4000-8000-000000000002';

/** 测试用固定 UUID：文件 C。 */
const FILE_C = 'cccccccc-0000-4000-8000-000000000003';

/** 测试使用的 UTC 时间。 */
const TIME = '2025-01-02T03:04:05.000Z';

/** 测试使用的 SHA-256 摘要。 */
const SHA256_SAMPLE = 'a'.repeat(64);

/** UUID 规范文本格式，用于校验生成的内部标签标识。 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 一次隔离测试的环境：临时目录、临时 SQLite 库与已生成的 Prisma Client。 */
interface TestDatabase {
  /** 临时目录根，测试结束后清理。 */
  root: string;
  /** Prisma Client，测试结束时断开。 */
  prisma: PrismaClient;
}

/** 标签投影记录的最小形状，供按名称查找测试辅助函数使用。 */
interface TagLike {
  tagId: string;
  name: string;
  nameKey: string;
}

/** Prisma CLI 入口，用于在临时数据库上执行迁移。 */
const PRISMA_CLI = fileURLToPath(
  new URL('../../../node_modules/.pnpm/prisma@6.19.3_typescript@5.8.3/node_modules/prisma/build/index.js', import.meta.url),
);

/** 仓库根目录，用于定位 schema 与迁移。 */
const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** 工作区根目录，测试临时数据统一放在 `.temp` 下，不写入系统临时目录。 */
const WORKSPACE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** 创建一个仅使用 `.temp` 下临时 SQLite 文件的数据库，并通过 Prisma CLI 应用迁移。 */
async function createTestDatabase(t: { after: (fn: () => Promise<void> | void) => void }): Promise<TestDatabase> {
  const tempBase = path.join(WORKSPACE_ROOT, '.temp');
  await fs.mkdir(tempBase, { recursive: true });
  const root = await fs.mkdtemp(path.join(tempBase, 'index-test-'));
  const databasePath = path.join(root, 'test.db');
  await fs.writeFile(databasePath, '', { flag: 'wx' });
  const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;
  const schemaPath = path.join(REPOSITORY_ROOT, 'apps', 'server', 'prisma', 'schema.prisma');
  const migrationResult = spawnSync(
    process.execPath,
    [PRISMA_CLI, 'migrate', 'deploy', '--schema', schemaPath],
    {
      cwd: REPOSITORY_ROOT,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      encoding: 'utf8',
    },
  );
  assert.equal(
    migrationResult.status,
    0,
    `临时库迁移失败：${migrationResult.stdout}\n${migrationResult.stderr}`,
  );
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  t.after(async () => {
    await prisma.$disconnect();
    // Windows 上数据库文件句柄释放可能稍有延迟，清理临时库时重试。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fs.rm(root, { recursive: true, force: true });
        return;
      } catch (error) {
        if (attempt === 4) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  });
  return { root, prisma };
}

/** 构造清单输入；标签与快捷组是预设，文件标签独立保存在逐文件文档中。 */
function manifestInput(projectId: string, overrides: Partial<ProjectManifest> = {}): ProjectManifest {
  return {
    formatVersion: METADATA_FORMAT_VERSION,
    projectId,
    revision: 1,
    createdAt: TIME,
    updatedAt: TIME,
    name: '示例项目',
    tags: [
      { id: TAG_IMPORTANT, name: '重要' },
      { id: TAG_REPORT, name: '报告' },
    ],
    groups: [{ id: GROUP_ID, name: '常用', tagIds: [TAG_REPORT, TAG_IMPORTANT] }],
    ...overrides,
  };
}

/** 构造逐文件文档输入；标签是文件自身持有的名称文本。 */
function fileInput(
  projectId: string,
  fileId: string,
  relativePath: string,
  overrides: Partial<FileMetadata> = {},
): FileMetadata {
  return {
    formatVersion: METADATA_FORMAT_VERSION,
    projectId,
    revision: 1,
    createdAt: TIME,
    updatedAt: TIME,
    fileId,
    relativePath,
    tags: [],
    ...overrides,
  };
}

/** 捕获 ProjectIndexError 并返回 code。 */
async function captureIndexError(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ProjectIndexError, '应当抛出 ProjectIndexError');
  return { code: caught.code, message: caught.message };
}

/** 按显示名查找投影标签；找不到时让断言失败。 */
function requireTagByName(snapshot: { tags: readonly TagLike[] }, name: string): TagLike {
  const tag = snapshot.tags.find((item) => item.name === name);
  if (tag === undefined) {
    throw new Error(`投影中缺少标签：${name}`);
  }
  return tag;
}

/** 断言给定文本是规范 UUID。 */
function assertUuid(value: string): void {
  assert.match(value, UUID_PATTERN);
}

/** 把文件赋标行按文件聚合为文件标识到标签标识列表的映射。 */
function collectTagIdsByFile(
  rows: readonly { fileId: string; tagId: string }[],
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const row of rows) {
    const list = result.get(row.fileId);
    if (list === undefined) {
      result.set(row.fileId, [row.tagId]);
    } else {
      list.push(row.tagId);
    }
  }
  return result;
}

test('replace 写入七类投影并按项目读取规范形状', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const manifest = manifestInput(PROJECT_ID);
  const fileA = fileInput(PROJECT_ID, FILE_A, 'note.txt', {
    tags: ['重要', '旧标签'],
    observation: { sizeBytes: '1024', modifiedAt: TIME, sha256: SHA256_SAMPLE },
    source: {
      captureId: 'cap-0001',
      title: '采集标题',
      url: 'https://example.com/a',
      capturedAt: TIME,
    },
    updatedAt: '2025-01-05T00:00:00.000Z',
  });
  const fileB = fileInput(PROJECT_ID, FILE_B, 'docs/报告/年度.pdf', {
    tags: ['报告'],
    updatedAt: '2025-01-04T00:00:00.000Z',
  });
  const fileC = fileInput(PROJECT_ID, FILE_C, 'docs/其他.pdf', {
    updatedAt: '2025-01-03T00:00:00.000Z',
  });

  const result = await index.replace({
    manifest,
    files: [fileA, fileB, fileC],
    missingIds: [FILE_C],
  });
  assert.equal(result.projectId, PROJECT_ID);
  assert.equal(result.manifestRevision, 1);
  assert.equal(result.indexGeneration, 1);
  assert.equal(result.fileCount, 3);
  assert.equal(result.tagCount, 3, '两个预设与一个非预设文件标签合并后共 3 条标签');
  assert.equal(result.spaceCount, 3, '根目录、docs、docs/报告各一行');
  assert.equal(result.groupCount, 1);

  const snapshot = await index.readProject(PROJECT_ID);
  assert.ok(snapshot !== null);
  assert.equal(snapshot.project.projectId, PROJECT_ID);
  assert.equal(snapshot.project.name, '示例项目');
  assert.equal(snapshot.project.formatVersion, METADATA_FORMAT_VERSION);
  assert.equal(snapshot.project.manifestRevision, 1);
  assert.equal(snapshot.project.indexGeneration, 1);
  assert.equal(snapshot.project.manifestUpdatedAt, TIME);

  assert.deepEqual(
    snapshot.spaces.map((space) => [space.path, space.directoryKey, space.parentKey, space.displayName]),
    [
      ['', '', null, '示例项目'],
      ['docs', 'docs', '', 'docs'],
      ['docs/报告', 'docs/报告', 'docs', '报告'],
    ],
  );
  assert.ok(snapshot.spaces.every((space) => space.projectId === PROJECT_ID));

  assert.deepEqual(
    snapshot.files.map((file) => [file.fileId, file.updatedAt, file.present]),
    [
      [FILE_A, '2025-01-05T00:00:00.000Z', true],
      [FILE_B, '2025-01-04T00:00:00.000Z', true],
      [FILE_C, '2025-01-03T00:00:00.000Z', false],
    ],
  );
  const oldNameTag = requireTagByName(snapshot, '旧标签');
  assertUuid(oldNameTag.tagId);
  assert.notEqual(oldNameTag.tagId, TAG_RETIRED, '不在清单中的旧预设标识不参与投影');
  assert.equal(oldNameTag.nameKey, '旧标签');

  const readA = snapshot.files[0];
  assert.ok(readA !== undefined);
  assert.equal(readA.relativePath, 'note.txt');
  assert.equal(readA.pathKey, 'note.txt');
  assert.equal(readA.directoryKey, '');
  assert.equal(readA.fileName, 'note.txt');
  assert.equal(readA.revision, 1);
  assert.equal(readA.sizeBytes, '1024');
  assert.equal(readA.modifiedAt, TIME);
  assert.equal(readA.sourceTitle, '采集标题');
  assert.equal(readA.captureId, 'cap-0001');
  assert.deepEqual(
    [...readA.tagIds].sort(),
    [TAG_IMPORTANT, oldNameTag.tagId].sort(),
    '命中的预设复用预设标识，未登记为预设的同名文件标签使用内部标识',
  );
  const readB = snapshot.files[1];
  assert.ok(readB !== undefined);
  assert.equal(readB.directoryKey, 'docs/报告');
  assert.equal(readB.fileName, '年度.pdf');
  assert.equal(readB.sizeBytes, null);
  assert.equal(readB.modifiedAt, null);
  assert.equal(readB.sourceTitle, null);

  assert.deepEqual(
    snapshot.tags.map((tag) => [tag.name, tag.nameKey]),
    [
      ['报告', '报告'],
      ['旧标签', '旧标签'],
      ['重要', '重要'],
    ],
  );
  assert.equal(snapshot.tags.find((tag) => tag.name === '重要')?.tagId, TAG_IMPORTANT);
  assert.equal(snapshot.tags.find((tag) => tag.name === '报告')?.tagId, TAG_REPORT);
  assert.ok(!snapshot.tags.some((tag) => tag.tagId === TAG_RETIRED), '不在清单中的旧预设不单独投影');

  const tagIdsByFile = collectTagIdsByFile(snapshot.fileTags);
  assert.deepEqual(
    [...(tagIdsByFile.get(FILE_A) ?? [])].sort(),
    [TAG_IMPORTANT, oldNameTag.tagId].sort(),
  );
  assert.deepEqual(tagIdsByFile.get(FILE_B), [TAG_REPORT]);
  assert.equal(tagIdsByFile.get(FILE_C), undefined);
  assert.deepEqual(snapshot.groups, [
    {
      groupId: GROUP_ID,
      projectId: PROJECT_ID,
      name: '常用',
      nameKey: '常用',
      groupOrder: 0,
      tagIds: [TAG_REPORT, TAG_IMPORTANT],
    },
  ]);

  assert.equal(await index.readProject(OTHER_PROJECT_ID), null);
});

test('replace 推进索引代次并整体替换旧投影', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const manifest = manifestInput(PROJECT_ID);
  await index.replace({
    manifest,
    files: [
      fileInput(PROJECT_ID, FILE_A, 'a.txt', { tags: ['重要'] }),
      fileInput(PROJECT_ID, FILE_B, 'b.txt'),
    ],
    missingIds: [],
  });

  const nextManifest = manifestInput(PROJECT_ID, {
    revision: 2,
    updatedAt: '2025-02-01T00:00:00.000Z',
    tags: [
      { id: TAG_REPORT, name: '报告' },
    ],
    groups: [],
  });
  const result = await index.replace({
    manifest: nextManifest,
    files: [fileInput(PROJECT_ID, FILE_B, 'c/d.txt', { tags: ['报告'], revision: 2 })],
    missingIds: [FILE_B],
  });
  assert.equal(result.indexGeneration, 2);
  assert.equal(result.manifestRevision, 2);
  assert.equal(result.tagCount, 1, '从清单删除的预设不再投影');

  const snapshot = await index.readProject(PROJECT_ID);
  assert.ok(snapshot !== null);
  assert.equal(snapshot.project.indexGeneration, 2);
  assert.equal(snapshot.project.manifestRevision, 2);
  assert.deepEqual(snapshot.files.map((file) => file.fileId), [FILE_B]);
  assert.equal(snapshot.files[0]?.present, false);
  assert.deepEqual(snapshot.tags.map((tag) => tag.tagId), [TAG_REPORT]);
  assert.deepEqual(snapshot.groups, []);
  assert.deepEqual(snapshot.fileTags, [{ fileId: FILE_B, tagId: TAG_REPORT }]);
  assert.deepEqual(snapshot.spaces.map((space) => space.path), ['', 'c']);

  // 空文件集合也保留根目录、项目行与预设标签。
  const empty = await index.replace({ manifest: nextManifest, files: [], missingIds: [] });
  assert.equal(empty.indexGeneration, 3);
  assert.equal(empty.tagCount, 1);
  const emptySnapshot = await index.readProject(PROJECT_ID);
  assert.ok(emptySnapshot !== null);
  assert.deepEqual(emptySnapshot.files, []);
  assert.deepEqual(emptySnapshot.fileTags, []);
  assert.deepEqual(emptySnapshot.tags.map((tag) => tag.tagId), [TAG_REPORT]);
  assert.deepEqual(emptySnapshot.spaces.map((space) => space.path), ['']);
});

test('按项目隔离：替换一个项目不影响另一个项目的投影', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  await index.replace({
    manifest: manifestInput(PROJECT_ID),
    files: [fileInput(PROJECT_ID, FILE_A, 'shared.txt', { tags: ['重要'] })],
    missingIds: [],
  });
  await index.replace({
    manifest: manifestInput(OTHER_PROJECT_ID, {
      tags: [{ id: TAG_IMPORTANT, name: '重要' }],
      groups: [],
    }),
    files: [fileInput(OTHER_PROJECT_ID, FILE_B, 'shared.txt', { tags: ['重要'] })],
    missingIds: [],
  });

  const result = await index.replace({
    manifest: manifestInput(PROJECT_ID, { revision: 2 }),
    files: [],
    missingIds: [],
  });
  assert.equal(result.indexGeneration, 2);

  const other = await index.readProject(OTHER_PROJECT_ID);
  assert.ok(other !== null);
  assert.equal(other.project.indexGeneration, 1);
  assert.deepEqual(other.files.map((file) => file.fileId), [FILE_B]);
  assert.deepEqual(other.spaces.map((space) => space.path), ['']);
  assert.equal(await database.prisma.space.count({ where: { projectId: OTHER_PROJECT_ID } }), 1);
  assert.equal(await database.prisma.fileTag.count({ where: { projectId: OTHER_PROJECT_ID } }), 1);

  const current = await index.readProject(PROJECT_ID);
  assert.ok(current !== null);
  assert.deepEqual(current.files, []);
  assert.equal(await database.prisma.fileIndex.count({ where: { projectId: PROJECT_ID } }), 0);
});

test('按名称比较键合并预设与文件标签，非预设生成稳定内部标识', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const manifest = manifestInput(PROJECT_ID, {
    tags: [
      { id: TAG_IMPORTANT, name: 'Report' },
    ],
    groups: [],
  });
  const fileA = fileInput(PROJECT_ID, FILE_A, 'a.txt', {
    tags: ['report', 'Style', '旧标签'],
  });
  const fileB = fileInput(PROJECT_ID, FILE_B, 'b.txt', {
    tags: ['REPORT', 'style'],
  });
  await index.replace({ manifest, files: [fileA, fileB], missingIds: [] });

  const snapshot = await index.readProject(PROJECT_ID);
  assert.ok(snapshot !== null);
  assert.deepEqual(
    snapshot.tags.map((tag) => [tag.name, tag.nameKey]),
    [
      ['Report', 'report'],
      ['Style', 'style'],
      ['旧标签', '旧标签'],
    ],
    '大小写等写法差异按名称比较键合并，非预设显示名取码元最小的写法',
  );
  assert.equal(snapshot.tags.length, 3, '未登记为预设的名称按非预设标签建行');
  const reportTag = requireTagByName(snapshot, 'Report');
  assert.equal(reportTag.tagId, TAG_IMPORTANT, '命中预设复用预设标识与显示名');
  const styleTag = requireTagByName(snapshot, 'Style');
  assertUuid(styleTag.tagId);
  assert.notEqual(styleTag.tagId, TAG_IMPORTANT);
  assert.notEqual(styleTag.tagId, TAG_REPORT);
  assert.notEqual(styleTag.tagId, TAG_RETIRED);
  const oldNameTag = requireTagByName(snapshot, '旧标签');
  assertUuid(oldNameTag.tagId);
  assert.notEqual(oldNameTag.tagId, TAG_RETIRED);
  assert.notEqual(oldNameTag.tagId, styleTag.tagId);

  const tagIdsByFile = collectTagIdsByFile(snapshot.fileTags);
  assert.deepEqual(
    [...(tagIdsByFile.get(FILE_A) ?? [])].sort(),
    [TAG_IMPORTANT, styleTag.tagId, oldNameTag.tagId].sort(),
  );
  assert.deepEqual(
    [...(tagIdsByFile.get(FILE_B) ?? [])].sort(),
    [TAG_IMPORTANT, styleTag.tagId].sort(),
  );
  assert.deepEqual(
    snapshot.files.map((file) => [file.fileId, [...file.tagIds].sort()]),
    [
      [FILE_A, [TAG_IMPORTANT, styleTag.tagId, oldNameTag.tagId].sort()],
      [FILE_B, [TAG_IMPORTANT, styleTag.tagId].sort()],
    ],
  );

  // 再次整体替换后，同一非预设标签仍得到相同的内部标识与显示名。
  const second = await index.replace({ manifest, files: [fileA, fileB], missingIds: [] });
  assert.equal(second.indexGeneration, 2);
  const again = await index.readProject(PROJECT_ID);
  assert.ok(again !== null);
  assert.deepEqual(again.tags, snapshot.tags);
  assert.deepEqual(again.fileTags, snapshot.fileTags);
});

test('物理删除预设前后，文件同名标签始终按名称投影并可检索', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const file = fileInput(PROJECT_ID, FILE_A, 'a.txt', { tags: ['旧标签'] });

  // 预设存在时，文件同名标签按名称比较键并入该预设标识。
  await index.replace({
    manifest: manifestInput(PROJECT_ID, {
      tags: [{ id: TAG_REPORT, name: '旧标签' }],
      groups: [],
    }),
    files: [file],
    missingIds: [],
  });
  let searchSnapshot = await index.readSearchSnapshot(PROJECT_ID);
  assert.ok(searchSnapshot !== null);
  assert.deepEqual(
    searchSnapshot.tags.map((tag) => [tag.id, tag.name]),
    [[TAG_REPORT, '旧标签']],
  );
  assert.deepEqual(searchSnapshot.files[0]?.tagIds, [TAG_REPORT]);
  const byPresetName = searchFiles(searchSnapshot, {
    projectId: PROJECT_ID,
    query: { kind: 'tag', value: '旧标签' },
  });
  assert.deepEqual(byPresetName.items.map((item) => item.fileId), [FILE_A]);

  // 从清单物理删除预设后，文件标签不变，按非预设内部标识投影且仍可检索。
  await index.replace({
    manifest: manifestInput(PROJECT_ID, {
      revision: 2,
      tags: [],
      groups: [],
    }),
    files: [file],
    missingIds: [],
  });
  searchSnapshot = await index.readSearchSnapshot(PROJECT_ID);
  assert.ok(searchSnapshot !== null);
  const internalOld = searchSnapshot.tags.find((tag) => tag.name === '旧标签');
  assert.ok(internalOld !== undefined);
  assert.notEqual(internalOld.id, TAG_REPORT);
  assert.notEqual(internalOld.id, TAG_RETIRED);
  assert.deepEqual(searchSnapshot.files[0]?.tagIds, [internalOld.id]);
  const byInternalName = searchFiles(searchSnapshot, {
    projectId: PROJECT_ID,
    query: { kind: 'tag', value: '旧标签' },
  });
  assert.deepEqual(byInternalName.items.map((item) => item.fileId), [FILE_A]);

  // 同名新建预设后可再次复用预设标识，检索结果不变。
  await index.replace({
    manifest: manifestInput(PROJECT_ID, {
      revision: 3,
      tags: [{ id: TAG_IMPORTANT, name: '旧标签' }],
      groups: [],
    }),
    files: [file],
    missingIds: [],
  });
  searchSnapshot = await index.readSearchSnapshot(PROJECT_ID);
  assert.ok(searchSnapshot !== null);
  assert.deepEqual(
    searchSnapshot.tags.map((tag) => [tag.id, tag.name]),
    [[TAG_IMPORTANT, '旧标签']],
  );
  assert.deepEqual(searchSnapshot.files[0]?.tagIds, [TAG_IMPORTANT]);
  const byNewPresetName = searchFiles(searchSnapshot, {
    projectId: PROJECT_ID,
    query: { kind: 'tag', value: '旧标签' },
  });
  assert.deepEqual(byNewPresetName.items.map((item) => item.fileId), [FILE_A]);
});

test('拒绝不一致快照且失败时旧投影保持不变', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const manifest = manifestInput(PROJECT_ID);
  await index.replace({
    manifest,
    files: [fileInput(PROJECT_ID, FILE_A, 'a.txt', { tags: ['重要'] })],
    missingIds: [],
  });

  const invalidTag = fileInput(PROJECT_ID, FILE_B, 'b.txt', { tags: ['   '] });
  const invalidTagError = await captureIndexError(
    index.replace({ manifest: manifestInput(PROJECT_ID, { revision: 2 }), files: [invalidTag], missingIds: [] }),
  );
  assert.equal(invalidTagError.code, 'INVALID_SNAPSHOT');

  const wrongProject = fileInput(OTHER_PROJECT_ID, FILE_B, 'b.txt');
  const wrongProjectError = await captureIndexError(
    index.replace({ manifest, files: [wrongProject], missingIds: [] }),
  );
  assert.equal(wrongProjectError.code, 'INVALID_SNAPSHOT');

  const duplicatePath = fileInput(PROJECT_ID, FILE_B, 'a.txt');
  const duplicatePathError = await captureIndexError(
    index.replace({ manifest, files: [fileInput(PROJECT_ID, FILE_A, 'a.txt'), duplicatePath], missingIds: [] }),
  );
  assert.equal(duplicatePathError.code, 'INVALID_SNAPSHOT');

  // 比较键一致但写法不同的路径在同一快照内互相冲突（已在元数据层按精确路径校验通过）。
  const keyCollision = await captureIndexError(
    index.replace({
      manifest,
      files: [
        fileInput(PROJECT_ID, FILE_A, 'Note/报告.txt'),
        fileInput(PROJECT_ID, FILE_B, 'note/报告.txt'),
      ],
      missingIds: [],
    }),
  );
  assert.equal(keyCollision.code, 'CONFLICT', keyCollision.message);

  // 重复采集标识：元数据层先拒绝，仍属输入不一致。
  const source = {
    captureId: 'cap-dup',
    title: '标题',
    url: 'https://example.com/',
    capturedAt: TIME,
  };
  const captureError = await captureIndexError(
    index.replace({
      manifest,
      files: [
        fileInput(PROJECT_ID, FILE_A, 'a.txt', { source }),
        fileInput(PROJECT_ID, FILE_B, 'b.txt', { source }),
      ],
      missingIds: [],
    }),
  );
  assert.ok(
    captureError.code === 'CONFLICT' || captureError.code === 'INVALID_SNAPSHOT',
    `重复采集标识应被拒绝，实际：${captureError.code}（${captureError.message}）`,
  );

  // unknown missingId。
  const missingError = await captureIndexError(
    index.replace({ manifest, files: [], missingIds: ['eeeeeeee-0000-4000-8000-000000000001'] }),
  );
  assert.equal(missingError.code, 'INVALID_SNAPSHOT');

  const snapshot = await index.readProject(PROJECT_ID);
  assert.ok(snapshot !== null);
  assert.equal(snapshot.project.indexGeneration, 1);
  assert.equal(snapshot.project.manifestRevision, 1);
  assert.deepEqual(snapshot.files.map((file) => file.fileId), [FILE_A]);
});

test('事务失败时回滚：旧投影与索引代次不变', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const manifest = manifestInput(PROJECT_ID);
  const fileA = fileInput(PROJECT_ID, FILE_A, 'a.txt', { tags: ['重要'] });
  await index.replace({ manifest, files: [fileA], missingIds: [] });

  // 注入一个在写入末尾（项目行更新）才失败的客户端，验证前面的删除与插入全部随事务回滚。
  const failingPrisma = new Proxy(database.prisma, {
    get(target, property, receiver) {
      if (property !== '$transaction') {
        return Reflect.get(target, property, receiver);
      }
      return (callback: (tx: unknown) => Promise<unknown>) =>
        target.$transaction(async (tx) => {
          const failingTx = new Proxy(tx, {
            get(txTarget, txProperty, txReceiver) {
              if (txProperty !== 'projectIndex') {
                return Reflect.get(txTarget, txProperty, txReceiver);
              }
              return new Proxy(txTarget.projectIndex, {
                get(model, method, modelReceiver) {
                  if (method === 'upsert') {
                    return () => {
                      throw new Error('模拟事务内写入失败');
                    };
                  }
                  return Reflect.get(model, method, modelReceiver);
                },
              });
            },
          });
          return callback(failingTx);
        });
    },
  }) as PrismaClient;
  const failingIndex = new ProjectIndex(failingPrisma);
  const updated = fileInput(PROJECT_ID, FILE_A, 'a.txt', { tags: ['重要'], revision: 2 });
  const failure = await captureIndexError(
    failingIndex.replace({
      manifest: manifestInput(PROJECT_ID, { revision: 2 }),
      files: [updated],
      missingIds: [],
    }),
  );
  assert.equal(failure.code, 'TRANSACTION_FAILED');

  const snapshot = await index.readProject(PROJECT_ID);
  assert.ok(snapshot !== null);
  assert.equal(snapshot.project.indexGeneration, 1, '失败的替换不应推进索引代次');
  assert.equal(snapshot.project.manifestRevision, 1);
  assert.deepEqual(snapshot.files.map((file) => file.fileId), [FILE_A]);
  assert.equal(snapshot.files[0]?.revision, 1, '失败的替换不应留下新文档投影');
  assert.equal(snapshot.files[0]?.present, true);
  assert.deepEqual(snapshot.spaces.map((space) => space.path), ['']);

  // 其他项目的投影也不受失败事务影响。
  await index.replace({
    manifest: manifestInput(OTHER_PROJECT_ID, { groups: [] }),
    files: [fileInput(OTHER_PROJECT_ID, FILE_B, 'other.txt')],
    missingIds: [],
  });
  const otherBefore = await index.readProject(OTHER_PROJECT_ID);
  await captureIndexError(
    failingIndex.replace({
      manifest: manifestInput(OTHER_PROJECT_ID, { revision: 2, groups: [] }),
      files: [fileInput(OTHER_PROJECT_ID, FILE_B, 'other.txt')],
      missingIds: [],
    }),
  );
  const otherAfter = await index.readProject(OTHER_PROJECT_ID);
  assert.deepEqual(otherAfter, otherBefore);
});

test('与 ProjectFiles 快照衔接：JSON 提交后可重建投影', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const root = path.join(database.root, 'project');
  await fs.mkdir(root);
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
  });
  t.after(async () => {
    await project.close();
  });
  await fs.mkdir(path.join(root, 'files', 'docs'), { recursive: true });
  await fs.writeFile(path.join(root, 'files', 'docs', 'a.txt'), 'hello');
  const adopted = await project.adoptFile('docs/a.txt', {
    confirm: true,
    tags: ['重要', '未预设'],
  });
  const snapshot = await project.read();

  const result = await index.replace(snapshot);
  assert.equal(result.fileCount, 1);
  assert.equal(result.tagCount, 2, '预设「重要」与文件自带的「未预设」合并为两条标签');
  const read = await index.readProject(PROJECT_ID);
  assert.ok(read !== null);
  assert.equal(read.files[0]?.fileId, adopted.fileId);
  assert.equal(read.files[0]?.relativePath, 'docs/a.txt');
  const internalTag = requireTagByName(read, '未预设');
  assertUuid(internalTag.tagId);
  assert.notEqual(internalTag.tagId, TAG_IMPORTANT);
  assert.deepEqual(
    [...(read.files[0]?.tagIds ?? [])].sort(),
    [TAG_IMPORTANT, internalTag.tagId].sort(),
  );
  assert.equal(read.files[0]?.sizeBytes, '5');
  assert.equal(read.files[0]?.present, true);
  assert.deepEqual(read.spaces.map((space) => space.path), ['', 'docs']);
});

test('readSearchSnapshot 与检索服务输入对齐，可直接执行查询与分页', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const manifest = manifestInput(PROJECT_ID, {
    tags: [
      { id: TAG_IMPORTANT, name: '重要' },
      { id: TAG_REPORT, name: '报告' },
    ],
    groups: [],
  });
  await index.replace({
    manifest,
    files: [
      fileInput(PROJECT_ID, FILE_A, '报告/年度.pdf', {
        tags: ['重要', '项目专属'],
        updatedAt: '2025-01-05T00:00:00.000Z',
        source: {
          captureId: 'cap-1',
          title: '年度报告',
          url: 'https://example.com/',
          capturedAt: TIME,
        },
      }),
      fileInput(PROJECT_ID, FILE_B, 'docs/报告.txt', {
        tags: ['报告'],
        updatedAt: '2025-01-04T00:00:00.000Z',
      }),
      fileInput(PROJECT_ID, FILE_C, 'old.txt', {
        updatedAt: '2025-01-03T00:00:00.000Z',
      }),
    ],
    missingIds: [FILE_C],
  });
  const snapshot = await index.readSearchSnapshot(PROJECT_ID);
  assert.ok(snapshot !== null);
  assert.equal(snapshot.projectId, PROJECT_ID);
  assert.equal(snapshot.indexGeneration, 1);
  assert.deepEqual(
    [...snapshot.tags.map((tag) => tag.name)].sort(),
    ['报告', '重要', '项目专属'].sort(),
  );
  const ownTag = snapshot.tags.find((tag) => tag.name === '项目专属');
  assert.ok(ownTag !== undefined);
  assertUuid(ownTag.id);
  assert.notEqual(ownTag.id, TAG_IMPORTANT);
  assert.notEqual(ownTag.id, TAG_REPORT);
  assert.equal(snapshot.tags.find((tag) => tag.name === '重要')?.id, TAG_IMPORTANT);
  assert.equal(snapshot.tags.find((tag) => tag.name === '报告')?.id, TAG_REPORT);
  assert.ok(snapshot.files.every((file) => file.projectId === PROJECT_ID));
  assert.deepEqual(
    snapshot.files.map((file) => [file.fileId, file.present, file.sourceTitle]),
    [
      [FILE_A, true, '年度报告'],
      [FILE_B, true, undefined],
      [FILE_C, false, undefined],
    ],
  );
  const page = searchFiles(snapshot, {
    projectId: PROJECT_ID,
    query: {
      kind: 'tag',
      value: '重要',
    },
  });
  assert.deepEqual(page.items.map((item) => item.fileId), [FILE_A]);
  const ownTagPage = searchFiles(snapshot, {
    projectId: PROJECT_ID,
    query: {
      kind: 'tag',
      value: '项目专属',
    },
  });
  assert.deepEqual(ownTagPage.items.map((item) => item.fileId), [FILE_A]);
  const reportPage = searchFiles(snapshot, {
    projectId: PROJECT_ID,
    query: {
      kind: 'tag',
      value: '报告',
    },
  });
  assert.deepEqual(reportPage.items.map((item) => item.fileId), [FILE_B]);
  const all = searchFiles(snapshot, { projectId: PROJECT_ID, query: null, limit: 10 });
  const uniqueIds = new Set(all.items.map((item) => item.fileId));
  assert.equal(uniqueIds.size, 3);
  const offlineItem = all.items.find((item) => item.fileId === FILE_C);
  assert.ok(offlineItem !== undefined);
  assert.equal(offlineItem.previewable, false, '缺少原件的文件仍可检索，但不可预览');

  assert.equal(await index.readSearchSnapshot(OTHER_PROJECT_ID), null);
});

/**
 * 构造一致性核对用的基线快照：含两个文件、在用预设、非预设文件标签、快捷组及有序成员，
 * 覆盖检索与展示依赖的全部投影字段。
 */
function consistencySnapshot(): ProjectSnapshot {
  const manifest = manifestInput(PROJECT_ID, {
    revision: 3,
    updatedAt: '2025-01-06T00:00:00.000Z',
    name: '一致性项目',
  });
  const fileA = fileInput(PROJECT_ID, FILE_A, 'note.txt', {
    revision: 2,
    updatedAt: '2025-01-05T00:00:00.000Z',
    tags: ['重要', '报告', '旧标签'],
    observation: { sizeBytes: '1024', modifiedAt: TIME, sha256: SHA256_SAMPLE },
    source: {
      captureId: 'cap-0001',
      title: '采集标题',
      url: 'https://example.com/a',
      capturedAt: TIME,
    },
  });
  const fileB = fileInput(PROJECT_ID, FILE_B, 'docs/报告/年度.pdf', {
    revision: 1,
    updatedAt: '2025-01-04T00:00:00.000Z',
    tags: ['报告'],
  });
  return { manifest, files: [fileA, fileB], missingIds: [FILE_B] };
}

test('inspect 在投影一致时返回检索快照与代次，无投影时返回 null', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const snapshot = consistencySnapshot();
  assert.equal(await index.inspect(snapshot), null, '没有投影时应返回 null，由调用方判定不可用');

  await index.replace(snapshot);
  const inspection = await index.inspect(snapshot);
  assert.ok(inspection !== null);
  assert.equal(inspection.consistent, true);
  assert.equal(inspection.indexGeneration, 1);
  const direct = await index.readSearchSnapshot(PROJECT_ID);
  assert.deepEqual(inspection.searchSnapshot, direct);
  const internalOld = inspection.searchSnapshot.tags.find((tag) => tag.name === '旧标签');
  assert.ok(internalOld !== undefined);
  assert.notEqual(internalOld.id, TAG_RETIRED);
  assert.deepEqual(
    inspection.searchSnapshot.files.map((file) => [file.fileId, file.present, [...file.tagIds].sort()]),
    [
      [FILE_A, true, [TAG_IMPORTANT, TAG_REPORT, internalOld.id].sort()],
      [FILE_B, false, [TAG_REPORT]],
    ],
  );
});

test('inspect 识别同修订下的标签改名、成员次序变化与快照自身变化', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const snapshot = consistencySnapshot();
  await index.replace(snapshot);

  // 1) 标签显示名被离线修改而清单修订不变：检索按名称解析会漂移，必须判为不一致。
  await database.prisma.tagIndex.update({
    where: { projectId_id: { projectId: PROJECT_ID, id: TAG_IMPORTANT } },
    data: { name: '被改名的标签', nameKey: '被改名的标签' },
  });
  let inspected = await index.inspect(snapshot);
  assert.equal(inspected?.consistent, false);
  // 重新写入后恢复一致
  await index.replace(snapshot);

  // 2) 组成员次序被交换（TAG_REPORT 原在序位 0，TAG_IMPORTANT 在序位 1）：顺序不同也算不一致。
  await database.prisma.groupMember.update({
    where: { projectId_groupId_tagId: { projectId: PROJECT_ID, groupId: GROUP_ID, tagId: TAG_REPORT } },
    data: { position: 2 },
  });
  await database.prisma.groupMember.update({
    where: { projectId_groupId_tagId: { projectId: PROJECT_ID, groupId: GROUP_ID, tagId: TAG_IMPORTANT } },
    data: { position: 0 },
  });
  await database.prisma.groupMember.update({
    where: { projectId_groupId_tagId: { projectId: PROJECT_ID, groupId: GROUP_ID, tagId: TAG_REPORT } },
    data: { position: 1 },
  });
  inspected = await index.inspect(snapshot);
  assert.equal(inspected?.consistent, false, '组成员序位变化应判定为不一致');
  await index.replace(snapshot);

  // 3) 组序被离线修改：组的展示顺序变化也应判定为不一致。
  const secondGroup = 'bbbbbbbb-0000-4000-8000-000000000002';
  const twoGroups: ProjectSnapshot = {
    ...snapshot,
    manifest: {
      ...snapshot.manifest,
      revision: 4,
      groups: [
        { id: GROUP_ID, name: '常用', tagIds: [TAG_REPORT, TAG_IMPORTANT] },
        { id: secondGroup, name: '归档', tagIds: [] },
      ],
    },
  };
  await index.replace(twoGroups);
  await database.prisma.tagGroup.update({
    where: { projectId_id: { projectId: PROJECT_ID, id: GROUP_ID } },
    data: { groupOrder: 5 },
  });
  inspected = await index.inspect(twoGroups);
  assert.equal(inspected?.consistent, false, '组序变化应判定为不一致');
  await index.replace(twoGroups);

  // 4) 仅 JSON 快照内容变化（同索引不变）：修订未变但预设改名，旧索引必须判为不一致。
  const renamedManifest = parseProjectManifest({
    ...twoGroups.manifest,
    tags: twoGroups.manifest.tags.map((tag) =>
      tag.id === TAG_IMPORTANT ? { ...tag, name: '重要（新）' } : tag,
    ),
  });
  const renamedSnapshot: ProjectSnapshot = { ...twoGroups, manifest: renamedManifest };
  inspected = await index.inspect(renamedSnapshot);
  assert.equal(inspected?.consistent, false, '同修订的 JSON 预设改名应被识别');
  await index.replace(twoGroups);
  assert.equal((await index.inspect(twoGroups))?.consistent, true);
});

test('inspect 识别检索字段变化、缺失关联与孤立关联', async (t) => {
  const database = await createTestDatabase(t);
  const index = new ProjectIndex(database.prisma);
  const snapshot = consistencySnapshot();
  await index.replace(snapshot);

  // 1) 文件业务更新时间被离线修改（排序依据），修订不变。
  await database.prisma.fileIndex.update({
    where: { projectId_id: { projectId: PROJECT_ID, id: FILE_A } },
    data: { businessUpdatedAt: new Date('2025-02-01T00:00:00.000Z') },
  });
  assert.equal((await index.inspect(snapshot))?.consistent, false);
  await index.replace(snapshot);

  // 2) 文件大小与来源标题被离线修改（展示与检索字段），修订不变。
  await database.prisma.fileIndex.update({
    where: { projectId_id: { projectId: PROJECT_ID, id: FILE_A } },
    data: { sizeBytes: BigInt(2048), sourceTitle: '另一个标题' },
  });
  assert.equal((await index.inspect(snapshot))?.consistent, false);
  await index.replace(snapshot);

  // 3) 文件路径被离线修改但修订不变：按路径比较键或原路径都能识别。
  await database.prisma.fileIndex.update({
    where: { projectId_id: { projectId: PROJECT_ID, id: FILE_A } },
    data: { relativePath: 'note-moved.txt', pathKey: 'note-moved.txt', fileName: 'note-moved.txt' },
  });
  assert.equal((await index.inspect(snapshot))?.consistent, false);
  await index.replace(snapshot);

  // 4) 文件赋标被遗漏：删除一条文件赋标行（修订不变）。
  await database.prisma.fileTag.deleteMany({
    where: { projectId: PROJECT_ID, fileId: FILE_A, tagId: TAG_REPORT },
  });
  assert.equal((await index.inspect(snapshot))?.consistent, false, '缺少文件赋标应判定为不一致');
  await index.replace(snapshot);

  // 5) 孤立关联：多出一条指向不存在标签的文件赋标，必须判为不一致。
  const orphanTagPair = await database.prisma.fileTag.create({
    data: {
      id: 'eeeeeeee-0000-4000-8000-000000000001',
      projectId: PROJECT_ID,
      fileId: FILE_B,
      tagId: TAG_RETIRED,
    },
  });
  assert.ok(orphanTagPair.id.length > 0);
  assert.equal((await index.inspect(snapshot))?.consistent, false, '孤立文件赋标应判定为不一致');
  await index.replace(snapshot);

  // 6) 孤立组成员：多出一条指向不存在组的成员行，必须判为不一致。
  await database.prisma.groupMember.create({
    data: {
      id: 'eeeeeeee-0000-4000-8000-000000000002',
      projectId: PROJECT_ID,
      groupId: 'bbbbbbbb-0000-4000-8000-000000000099',
      tagId: TAG_IMPORTANT,
      position: 9,
    },
  });
  assert.equal((await index.inspect(snapshot))?.consistent, false, '孤立组成员应判定为不一致');
  await index.replace(snapshot);

  // 7) 多出一个不在计划中的空间行（孤立行）。
  await database.prisma.space.create({
    data: {
      id: 'eeeeeeee-0000-4000-8000-000000000003',
      projectId: PROJECT_ID,
      directoryKey: 'ghost',
      path: 'ghost',
      parentKey: '',
      displayName: 'ghost',
    },
  });
  assert.equal((await index.inspect(snapshot))?.consistent, false, '多余空间行应判定为不一致');
  await index.replace(snapshot);
  assert.equal((await index.inspect(snapshot))?.consistent, true, '重建后恢复一致');

  // 8) 同修订下文件标签变化：计划会新增非预设标签或改关联，旧索引必须判为不一致。
  const changedTagSnapshot: ProjectSnapshot = {
    ...snapshot,
    files: snapshot.files.map((file) =>
      file.fileId === FILE_B ? { ...file, tags: ['报告', '新增标签'] } : file,
    ),
  };
  assert.equal(
    (await index.inspect(changedTagSnapshot))?.consistent,
    false,
    '同修订的文件标签变化应判定为不一致',
  );
  // 9) 同修订下移除非预设文件标签：旧标签行与关联都需重建。
  const removedTagSnapshot: ProjectSnapshot = {
    ...snapshot,
    files: snapshot.files.map((file) =>
      file.fileId === FILE_A ? { ...file, tags: ['重要', '报告'] } : file,
    ),
  };
  assert.equal(
    (await index.inspect(removedTagSnapshot))?.consistent,
    false,
    '同修订移除文件标签应判定为不一致',
  );
  assert.equal((await index.inspect(snapshot))?.consistent, true);
});

test('增量同步保留未变化的关联，缓存命中仍能发现同代篡改', async (t) => {
  const { prisma } = await createTestDatabase(t);
  const index = new ProjectIndex(prisma);
  const snapshot = consistencySnapshot();
  await index.replace(snapshot);
  const where = { projectId: PROJECT_ID, fileId: FILE_B };
  const original = await prisma.fileTag.findMany({ where });
  assert.equal(original.length, 1);
  assert.ok((await index.inspect(snapshot))?.consistent);
  const next = structuredClone(snapshot);
  next.files[0].tags = ['新标签'];
  next.files[0].revision += 1;
  await index.replace(next, true);
  assert.deepEqual(await prisma.fileTag.findMany({ where }), original);
  const first = await index.inspect(next, true);
  assert.ok(first?.consistent);
  assert.equal(first.indexGeneration, 2);
  assert.equal((await index.inspect(next, true))?.searchSnapshot, first.searchSnapshot);
  await prisma.fileTag.deleteMany({ where });
  assert.equal((await index.inspect(next, true))?.consistent, false);
});
