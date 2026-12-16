import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  METADATA_FORMAT_VERSION,
  serializeFileMetadata,
  serializeProjectManifest,
  type FileMetadata,
  type ProjectManifest,
} from '../src/lib/metadata.js';
import {
  ProjectPathError,
  isPathContained,
  isTempFileName,
  resolveContainedPath,
  validatePathSegment,
  validateRelativePath,
} from '../src/lib/project-path.js';
import { ProjectFiles, ProjectFilesError } from '../src/repositories/project-files.js';

/** 测试用固定 UUID。 */
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

/** 测试用标签标识。 */
const TAG_IMPORTANT = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 测试用另一标签标识。 */
const TAG_REPORT = 'aaaaaaaa-0000-4000-8000-000000000002';

/** 创建测试用临时目录。 */
async function createTempRoot(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tag-haven-test-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

/** 计算摘要。 */
function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** 捕获 ProjectFilesError 并返回其 code 与 message。 */
async function captureError(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ProjectFilesError, '应当抛出 ProjectFilesError');
  return { code: caught.code, message: caught.message };
}

/** 构造一份默认清单输入。 */
function manifestInput(overrides: Partial<ProjectManifest> = {}): ProjectManifest {
  const time = '2025-01-02T03:04:05.000Z';
  return {
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: time,
    updatedAt: time,
    name: '示例项目',
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false }],
    groups: [],
    ...overrides,
  };
}

/** 构造一份逐文件文档输入。 */
function fileInput(fileId: string, relativePath: string, tagIds: string[] = []): FileMetadata {
  const time = '2025-01-02T03:04:05.000Z';
  return {
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: time,
    updatedAt: time,
    fileId,
    relativePath,
    tagIds,
  };
}

test('initialize 只在空目录创建固定布局，快照不包含绝对路径', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false }],
    projectId: PROJECT_ID,
    now: new Date('2025-01-02T03:04:05Z'),
  });
  t.after(async () => {
    await project.close();
  });

  const entries = (await fs.readdir(root)).sort();
  assert.deepEqual(entries, ['config', 'data', 'files']);
  assert.ok((await fs.stat(path.join(root, 'config', 'recovery'))).isDirectory());
  assert.ok((await fs.stat(path.join(root, 'config', 'manifest.json'))).isFile());
  assert.ok((await fs.stat(path.join(root, 'config', 'project.lock'))).isFile());

  const snapshot = await project.read();
  assert.equal(snapshot.manifest.name, '示例项目');
  assert.equal(snapshot.manifest.projectId, PROJECT_ID);
  assert.equal(snapshot.manifest.revision, 1);
  assert.deepEqual(snapshot.files, []);
  assert.deepEqual(snapshot.missingIds, []);
  assert.ok(!JSON.stringify(snapshot).includes(base), '快照不应包含绝对路径');
});

test('initialize 拒绝非空目录且不改动原有内容', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'existing.txt'), 'keep me');
  const error = await captureError(ProjectFiles.initialize(root, { name: '示例项目' }));
  assert.equal(error.code, 'INVALID_ROOT');
  assert.equal(await fs.readFile(path.join(root, 'existing.txt'), 'utf8'), 'keep me');
  assert.deepEqual(await fs.readdir(root), ['existing.txt']);
});

test('initialize 拒绝已初始化的项目与非法清单输入', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });
  await project.close();

  const again = await captureError(ProjectFiles.initialize(root, { name: '另一个项目' }));
  assert.equal(again.code, 'INVALID_ROOT');
  assert.ok(!JSON.stringify(again).includes(root), '错误消息不应包含绝对路径');

  const badName = await captureError(
    ProjectFiles.initialize(path.join(base, 'other'), { name: '   ' }),
  );
  assert.equal(badName.code, 'INVALID_INPUT');
  assert.equal((await fs.readdir(base)).includes('other'), false, '校验失败不应创建目录');

  const unknownOption = await captureError(
    ProjectFiles.initialize(path.join(base, 'third'), { name: '项目', extra: true } as never),
  );
  assert.equal(unknownOption.code, 'INVALID_INPUT');
});

test('open 拒绝缺少清单、未知根内容与非法根路径，且不重建清单', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });
  await project.close();

  await fs.rm(path.join(root, 'config', 'manifest.json'));
  const missingManifest = await captureError(ProjectFiles.open(root));
  assert.equal(missingManifest.code, 'MANIFEST_MISSING');
  assert.equal(
    (await fs.readdir(path.join(root, 'config'))).includes('manifest.json'),
    false,
    '不得自动重建清单',
  );

  await fs.writeFile(path.join(root, 'unknown.txt'), 'x');
  const unknown = await captureError(ProjectFiles.open(root));
  assert.equal(unknown.code, 'UNKNOWN_CONTENT');

  const relative = await captureError(ProjectFiles.open('relative/path'));
  assert.equal(relative.code, 'INVALID_ROOT');
  const absent = await captureError(ProjectFiles.open(path.join(base, 'absent')));
  assert.equal(absent.code, 'INVALID_ROOT');
});

test('open 拒绝损坏清单、未知配置内容与非法文档', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });
  await project.close();

  const manifestPath = path.join(root, 'config', 'manifest.json');
  const original = await fs.readFile(manifestPath, 'utf8');
  await fs.writeFile(manifestPath, '{');
  const invalidManifest = await captureError(ProjectFiles.open(root));
  assert.equal(invalidManifest.code, 'INVALID_MANIFEST');
  assert.equal(await fs.readFile(manifestPath, 'utf8'), '{', '损坏清单原文应保留');
  await fs.writeFile(manifestPath, original);

  await fs.writeFile(path.join(root, 'config', 'note.txt'), 'x');
  assert.equal((await captureError(ProjectFiles.open(root))).code, 'UNKNOWN_CONTENT');
  await fs.rm(path.join(root, 'config', 'note.txt'));

  await fs.writeFile(path.join(root, 'data', 'stray.txt'), 'x');
  assert.equal((await captureError(ProjectFiles.open(root))).code, 'UNKNOWN_CONTENT');
  await fs.rm(path.join(root, 'data', 'stray.txt'));
});

test('文件标识重复与引用错误在打开时被拒绝', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false }],
  });
  const fileA = fileInput('cccccccc-0000-4000-8000-000000000001', 'a.txt', [TAG_IMPORTANT]);
  await project.commit({ files: [fileA] });
  await project.close();

  const badRef = { ...fileInput('cccccccc-0000-4000-8000-000000000002', 'b.txt'), tagIds: ['dddddddd-0000-4000-8000-000000000001'] };
  const badDocPath = path.join(root, 'data', `${badRef.fileId}.json`);
  await fs.writeFile(badDocPath, serializeFileMetadata(badRef));
  const refError = await captureError(ProjectFiles.open(root));
  assert.equal(refError.code, 'INVALID_METADATA');
  assert.ok(!refError.message.includes(root));
  assert.equal(await fs.readFile(badDocPath, 'utf8'), serializeFileMetadata(badRef), '非法文档原文应保留');
  await fs.rm(badDocPath);

  // 同一文件标识出现在另一镜像目录：文件名与 fileId 各自合法，但集合内标识重复。
  // 镜像目录与 relativePath 不一致会先被拒绝；无论如何都不得放行重复标识。
  const duplicate = { ...fileA, relativePath: 'other/other.txt' };
  const duplicatePath = path.join(root, 'data', 'other', `${duplicate.fileId}.json`);
  await fs.mkdir(path.dirname(duplicatePath), { recursive: true });
  await fs.writeFile(duplicatePath, serializeFileMetadata(duplicate));
  const duplicateError = await captureError(ProjectFiles.open(root));
  assert.ok(
    duplicateError.code === 'CONFLICT' || duplicateError.code === 'INVALID_METADATA',
    `重复标识应被拒绝，实际：${duplicateError.code}`,
  );
});

test('同一进程与跨进程均拒绝重复打开；关闭后可重新打开', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });

  const sameProcess = await captureError(ProjectFiles.open(root));
  assert.equal(sameProcess.code, 'ALREADY_OPEN');

  const lockFile = path.join(root, 'config', 'project.lock');
  const lockRaw = await fs.readFile(lockFile, 'utf8');
  await project.close();
  assert.equal((await fs.readdir(path.join(root, 'config'))).includes('project.lock'), false);

  // 手工放置他人写锁模拟其他进程占用。
  await fs.writeFile(lockFile, lockRaw);
  const locked = await captureError(ProjectFiles.open(root));
  assert.equal(locked.code, 'LOCKED');
  await fs.rm(lockFile);
  const reopened = await ProjectFiles.open(root);
  await reopened.close();

  // 真实子进程打开期间，父进程必须被写锁拒绝。
  const moduleUrl = new URL('../src/repositories/project-files.ts', import.meta.url).href;
  const childScript = [
    `const { ProjectFiles } = await import(${JSON.stringify(moduleUrl)});`,
    `const project = await ProjectFiles.open(${JSON.stringify(root)});`,
    `process.stdout.write('READY\\n');`,
    `process.stdin.resume();`,
    `process.stdin.on('end', async () => { await project.close(); process.exit(0); });`,
  ].join('\n');
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) {
      child.kill();
    }
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => rejectReady(new Error(`子进程启动超时：${stderr}`)), 20000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes('READY')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code) => {
      if (code !== null && code !== 0 && !stdout.includes('READY')) {
        clearTimeout(timer);
        rejectReady(new Error(`子进程提前退出（${code}）：${stderr}`));
      }
    });
  });
  const crossProcess = await captureError(ProjectFiles.open(root));
  assert.equal(crossProcess.code, 'LOCKED');
  const exitPromise = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  child.stdin.end();
  await exitPromise;
  const afterClose = await ProjectFiles.open(root);
  await afterClose.close();
});

test('adoptFile 必须显式确认，落地镜像文档并记录观察值', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false }],
  });
  t.after(async () => {
    await project.close();
  });

  await fs.mkdir(path.join(root, 'files', 'docs'));
  await fs.writeFile(path.join(root, 'files', 'docs', 'a.txt'), 'hello');
  await fs.writeFile(path.join(root, 'files', 'root.txt'), 'root');

  const before = await project.scanCandidates();
  assert.deepEqual(before.newPaths, ['docs/a.txt', 'root.txt']);
  assert.deepEqual(before.missingIds, []);

  const unconfirmed = await captureError(project.adoptFile('docs/a.txt', { confirm: false }));
  assert.equal(unconfirmed.code, 'CONFIRMATION_REQUIRED');
  assert.equal((await project.read()).files.length, 0);

  const missing = await captureError(project.adoptFile('nope.txt', { confirm: true }));
  assert.equal(missing.code, 'NOT_FOUND');

  const outside = await captureError(project.adoptFile('../project/files/root.txt', { confirm: true }));
  assert.equal(outside.code, 'INVALID_INPUT');

  const unknownTag = await captureError(
    project.adoptFile('docs/a.txt', { confirm: true, tagIds: ['dddddddd-0000-4000-8000-000000000001'] }),
  );
  assert.equal(unknownTag.code, 'INVALID_INPUT');

  const adopted = await project.adoptFile('docs/a.txt', {
    confirm: true,
    tagIds: [TAG_IMPORTANT],
    now: new Date('2025-03-04T05:06:07Z'),
  });
  assert.equal(adopted.relativePath, 'docs/a.txt');
  assert.equal(adopted.projectId, PROJECT_ID);
  assert.equal(adopted.revision, 1);
  assert.deepEqual(adopted.tagIds, [TAG_IMPORTANT]);
  assert.equal(adopted.observation?.sizeBytes, '5');
  assert.equal(adopted.observation?.modifiedAt, (await fs.stat(path.join(root, 'files', 'docs', 'a.txt'))).mtime.toISOString());
  assert.equal(adopted.createdAt, '2025-03-04T05:06:07.000Z');

  const docPath = path.join(root, 'data', 'docs', `${adopted.fileId}.json`);
  const onDisk = JSON.parse(await fs.readFile(docPath, 'utf8')) as FileMetadata;
  assert.deepEqual(onDisk, adopted);
  assert.equal(await fs.readFile(path.join(root, 'files', 'docs', 'a.txt'), 'utf8'), 'hello');

  const again = await captureError(project.adoptFile('docs/a.txt', { confirm: true }));
  assert.equal(again.code, 'CONFLICT');

  const after = await project.scanCandidates();
  assert.deepEqual(after.newPaths, ['root.txt']);
  assert.deepEqual(after.missingIds, []);

  const snapshot = await project.read();
  assert.equal(snapshot.files.length, 1);
  assert.ok(!JSON.stringify(snapshot).includes(base));
});

test('rebindFile 在外部移动后保留身份、标签与来源，只改项目元数据', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false }],
  });
  t.after(async () => {
    await project.close();
  });

  const fileId = 'cccccccc-0000-4000-8000-000000000011';
  const source = {
    captureId: 'cap-0001',
    title: '采集标题',
    url: 'https://example.com/a',
    capturedAt: '2025-01-02T03:04:05.000Z',
  };
  await fs.writeFile(path.join(root, 'files', 'old.txt'), 'hello');
  const oldStats = await fs.stat(path.join(root, 'files', 'old.txt'));
  const createdAt = '2025-01-02T03:04:05.000Z';
  const initial: FileMetadata = {
    ...fileInput(fileId, 'old.txt', [TAG_IMPORTANT]),
    createdAt,
    updatedAt: createdAt,
    observation: { sizeBytes: '5', modifiedAt: oldStats.mtime.toISOString() },
    source,
  };
  await project.commit({ files: [initial] });

  // 模拟用户在应用外把原件移动到另一目录。
  await fs.mkdir(path.join(root, 'files', 'moved'));
  await fs.rename(path.join(root, 'files', 'old.txt'), path.join(root, 'files', 'moved', 'renamed.txt'));
  const before = await project.scanCandidates();
  assert.deepEqual(before.newPaths, ['moved/renamed.txt']);
  assert.deepEqual(before.missingIds, [fileId]);

  const rebound = await project.rebindFile(fileId.toUpperCase(), 'moved/renamed.txt', {
    confirm: true,
    expectedRevision: 1,
    now: new Date('2025-03-04T05:06:07Z'),
  });

  assert.equal(rebound.fileId, fileId);
  assert.equal(rebound.relativePath, 'moved/renamed.txt');
  assert.equal(rebound.revision, 2);
  assert.equal(rebound.createdAt, createdAt);
  assert.equal(rebound.updatedAt, '2025-03-04T05:06:07.000Z');
  assert.deepEqual(rebound.tagIds, [TAG_IMPORTANT]);
  assert.deepEqual(rebound.source, source);
  const newStats = await fs.stat(path.join(root, 'files', 'moved', 'renamed.txt'));
  assert.deepEqual(rebound.observation, {
    sizeBytes: '5',
    modifiedAt: newStats.mtime.toISOString(),
  });

  const snapshot = await project.read();
  assert.equal(snapshot.files.length, 1);
  assert.deepEqual(snapshot.files[0], rebound);
  assert.deepEqual(snapshot.missingIds, []);
  const after = await project.scanCandidates();
  assert.deepEqual(after.newPaths, []);
  assert.deepEqual(after.missingIds, []);

  // 旧镜像文档已清理，新镜像文档包含完整元数据；原件本身未被移动或改写。
  await assert.rejects(fs.stat(path.join(root, 'data', `${fileId}.json`)), { code: 'ENOENT' });
  const newDocPath = path.join(root, 'data', 'moved', `${fileId}.json`);
  assert.equal(await fs.readFile(newDocPath, 'utf8'), serializeFileMetadata(rebound));
  assert.equal(await fs.readFile(path.join(root, 'files', 'moved', 'renamed.txt'), 'utf8'), 'hello');
  await assert.rejects(fs.stat(path.join(root, 'files', 'old.txt')), { code: 'ENOENT' });

  // 重新打开后投影内容与内存一致。
  await project.close();
  const reopened = await ProjectFiles.open(root);
  t.after(async () => {
    await reopened.close();
  });
  assert.deepEqual((await reopened.read()).files, [rebound]);
});

test('rebindFile 校验显式确认、预期修订、路径与旧新原件状态', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false }],
  });
  t.after(async () => {
    await project.close();
  });

  const fileA = 'cccccccc-0000-4000-8000-000000000021';
  const fileB = 'cccccccc-0000-4000-8000-000000000022';
  await fs.mkdir(path.join(root, 'files', 'dir'));
  await fs.writeFile(path.join(root, 'files', 'a.txt'), 'a');
  await fs.writeFile(path.join(root, 'files', 'b.txt'), 'b');
  await fs.writeFile(path.join(root, 'files', 'candidate.txt'), 'candidate');
  await project.commit({
    files: [
      fileInput(fileA, 'a.txt', [TAG_IMPORTANT]),
      fileInput(fileB, 'b.txt', []),
    ],
  });

  assert.equal(
    (await captureError(project.rebindFile(fileA, 'candidate.txt', { confirm: false, expectedRevision: 1 }))).code,
    'CONFIRMATION_REQUIRED',
  );
  assert.equal(
    (await captureError(project.rebindFile(fileA, 'candidate.txt', { confirm: true, expectedRevision: 2 }))).code,
    'CONFLICT',
  );
  assert.equal(
    (await captureError(project.rebindFile('cccccccc-0000-4000-8000-000000000099', 'candidate.txt', { confirm: true, expectedRevision: 1 }))).code,
    'NOT_FOUND',
  );
  assert.equal(
    (await captureError(project.rebindFile(fileA, 'a.txt', { confirm: true, expectedRevision: 1 }))).code,
    'INVALID_INPUT',
  );
  assert.equal(
    (await captureError(project.rebindFile(fileA, 'b.txt', { confirm: true, expectedRevision: 1 }))).code,
    'CONFLICT',
  );
  assert.equal(
    (await captureError(project.rebindFile(fileA, 'nope.txt', { confirm: true, expectedRevision: 1 }))).code,
    'NOT_FOUND',
  );
  assert.equal(
    (await captureError(project.rebindFile(fileA, 'dir', { confirm: true, expectedRevision: 1 }))).code,
    'NOT_FOUND',
  );
  assert.equal(
    (await captureError(project.rebindFile(fileA, '../outside.txt', { confirm: true, expectedRevision: 1 }))).code,
    'INVALID_INPUT',
  );
  // 旧原件仍存在时拒绝重新绑定，避免把仍在原位的文件改绑到别的路径。
  assert.equal(
    (await captureError(project.rebindFile(fileA, 'candidate.txt', { confirm: true, expectedRevision: 1 }))).code,
    'CONFLICT',
  );
  // 未确认或失败时元数据保持原样。
  const unchanged = await project.read();
  const currentA = unchanged.files.find((file) => file.fileId === fileA);
  assert.ok(currentA !== undefined);
  assert.equal(currentA.relativePath, 'a.txt');
  assert.equal(currentA.revision, 1);
  assert.equal(await fs.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'a');
  assert.equal(await fs.readFile(path.join(root, 'files', 'candidate.txt'), 'utf8'), 'candidate');

  // 同目录改名也保留身份；外部移动后旧路径不存在才允许绑定。
  await fs.rename(path.join(root, 'files', 'a.txt'), path.join(root, 'files', 'renamed.txt'));
  const renamed = await project.rebindFile(fileA, 'renamed.txt', { confirm: true, expectedRevision: 1 });
  assert.equal(renamed.fileId, fileA);
  assert.equal(renamed.relativePath, 'renamed.txt');
  assert.equal(renamed.revision, 2);
  assert.equal(await fs.readFile(path.join(root, 'data', `${fileA}.json`), 'utf8'), serializeFileMetadata(renamed));
  assert.equal(await fs.readFile(path.join(root, 'files', 'renamed.txt'), 'utf8'), 'a');
  // 已推进的修订不再匹配旧预期值。
  assert.equal(
    (await captureError(project.rebindFile(fileA, 'candidate.txt', { confirm: true, expectedRevision: 1 }))).code,
    'CONFLICT',
  );
});

test('跨目录移动先发布新镜像文档再清理旧文档，恢复记录可重放', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false }],
  });
  await project.close();

  const fileId = 'cccccccc-0000-4000-8000-000000000031';
  const source = {
    captureId: 'cap-0002',
    title: '来源',
    url: 'https://example.com/b',
    capturedAt: '2025-01-02T03:04:05.000Z',
  };
  await fs.mkdir(path.join(root, 'files', 'b'), { recursive: true });
  await fs.writeFile(path.join(root, 'files', 'b', 'new.txt'), 'fresh');
  const stats = await fs.stat(path.join(root, 'files', 'b', 'new.txt'));

  const oldFile: FileMetadata = {
    ...fileInput(fileId, 'a/old.txt', [TAG_IMPORTANT]),
    revision: 1,
    source,
    observation: { sizeBytes: '3', modifiedAt: '2025-01-02T03:04:05.000Z' },
  };
  const newFile: FileMetadata = {
    ...oldFile,
    revision: 2,
    relativePath: 'b/new.txt',
    updatedAt: '2025-03-04T05:06:07.000Z',
    observation: { sizeBytes: '5', modifiedAt: stats.mtime.toISOString() },
  };
  const oldContent = serializeFileMetadata(oldFile);
  const newContent = serializeFileMetadata(newFile);
  const oldDocPath = path.join(root, 'data', 'a', `${fileId}.json`);
  const newDocPath = path.join(root, 'data', 'b', `${fileId}.json`);
  await fs.mkdir(path.dirname(oldDocPath), { recursive: true });
  await fs.mkdir(path.dirname(newDocPath), { recursive: true });

  /** 构造与 rebindFile 提交时相同形状的恢复记录：先发布新文档，再删除旧文档。 */
  const writeRecord = async (): Promise<string> => {
    const operationId = randomUUID();
    const record = {
      formatVersion: 1,
      operationId,
      projectId: PROJECT_ID,
      createdAt: '2025-03-04T05:06:07.100Z',
      targets: [
        {
          relativePath: `data/b/${fileId}.json`,
          oldSha256: null,
          newSha256: sha256(newContent),
          content: newContent,
        },
        {
          relativePath: `data/a/${fileId}.json`,
          oldSha256: sha256(oldContent),
          newSha256: null,
          content: null,
        },
      ],
    };
    const recordPath = path.join(root, 'config', 'recovery', `${operationId}.json`);
    await fs.writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    return recordPath;
  };

  // 场景一：已发布新文档、旧文档尚未删除时中断。重放应清理旧文档且不重复写入。
  await fs.writeFile(oldDocPath, oldContent);
  await writeRecord();
  await fs.writeFile(newDocPath, newContent);
  const firstOpen = await ProjectFiles.open(root);
  try {
    const snapshot = await firstOpen.read();
    assert.equal(snapshot.files.length, 1);
    assert.equal(snapshot.files[0]?.relativePath, 'b/new.txt');
    assert.equal(snapshot.files[0]?.revision, 2);
    assert.deepEqual(snapshot.files[0]?.source, source);
    assert.equal(await fs.readFile(newDocPath, 'utf8'), newContent);
    await assert.rejects(fs.stat(oldDocPath), { code: 'ENOENT' });
    assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
    // 原件只读：新路径原件保持原内容，没有因恢复被改写。
    assert.equal(await fs.readFile(path.join(root, 'files', 'b', 'new.txt'), 'utf8'), 'fresh');
  } finally {
    await firstOpen.close();
  }

  // 场景二：恢复记录已写入、两个目标都尚未发布时中断。重放先写新文档再删旧文档。
  await fs.rm(newDocPath, { force: true });
  await fs.writeFile(oldDocPath, oldContent);
  await writeRecord();
  const secondOpen = await ProjectFiles.open(root);
  try {
    const snapshot = await secondOpen.read();
    assert.equal(snapshot.files.length, 1);
    assert.equal(snapshot.files[0]?.relativePath, 'b/new.txt');
    assert.equal(await fs.readFile(newDocPath, 'utf8'), newContent);
    await assert.rejects(fs.stat(oldDocPath), { code: 'ENOENT' });
    assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
  } finally {
    await secondOpen.close();
  }
});

test('commit 原子写入清单与文档并校验引用、身份与外部修改', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false }],
  });
  t.after(async () => {
    await project.close();
  });

  const fileAId = 'cccccccc-0000-4000-8000-000000000001';
  const fileBId = 'cccccccc-0000-4000-8000-000000000002';
  const nextManifest = manifestInput({
    revision: 2,
    updatedAt: '2025-02-03T04:05:06.000Z',
    tags: [
      { id: TAG_IMPORTANT, name: '重要', retired: false },
      { id: TAG_REPORT, name: '报告', retired: false },
    ],
  });
  const fileA = fileInput(fileAId, 'note.txt', [TAG_IMPORTANT]);
  const fileB = fileInput(fileBId, 'docs/报告/年度.pdf', [TAG_REPORT]);

  const result = await project.commit({ manifest: nextManifest, files: [fileA, fileB] });
  assert.equal(result.snapshot.manifest.revision, 2);
  // 快照按相对路径排序：docs/报告/年度.pdf 在 note.txt 之前。
  assert.deepEqual(
    result.snapshot.files.map((file) => file.fileId),
    [fileBId, fileAId],
  );

  const docA = await fs.readFile(path.join(root, 'data', `${fileAId}.json`), 'utf8');
  assert.equal(docA, serializeFileMetadata(fileA));
  const docB = await fs.readFile(path.join(root, 'data', 'docs', '报告', `${fileBId}.json`), 'utf8');
  assert.equal(docB, serializeFileMetadata(fileB));
  const manifestOnDisk = await fs.readFile(path.join(root, 'config', 'manifest.json'), 'utf8');
  assert.equal(manifestOnDisk, serializeProjectManifest(nextManifest));

  // 未提交任何变化时不产生新修订，也不改变磁盘。
  const noop = await project.commit({ manifest: result.snapshot.manifest, files: [fileA, fileB] });
  assert.deepEqual(noop.snapshot, result.snapshot);

  // 引用不存在的标签。
  const badTag = fileInput('cccccccc-0000-4000-8000-000000000003', 'bad.txt', [
    'dddddddd-0000-4000-8000-000000000001',
  ]);
  const badTagError = await captureError(project.commit({ files: [badTag] }));
  assert.equal(badTagError.code, 'INVALID_INPUT');

  // 路径冲突：另一文件标识占用同一相对路径。
  const duplicatePath = fileInput('cccccccc-0000-4000-8000-000000000004', 'note.txt');
  assert.equal((await captureError(project.commit({ files: [duplicatePath] }))).code, 'INVALID_INPUT');

  // 项目标识不可修改。
  const otherProject = { ...result.snapshot.manifest, projectId: '99999999-0000-4000-8000-000000000001' };
  assert.equal((await captureError(project.commit({ manifest: otherProject }))).code, 'CONFLICT');
  const wrongProjectFile = { ...fileA, projectId: '99999999-0000-4000-8000-000000000001' };
  assert.equal((await captureError(project.commit({ files: [wrongProjectFile] }))).code, 'CONFLICT');

  // 外部修改清单后提交被拒绝，且不覆盖外部内容。
  const manifestPath = path.join(root, 'config', 'manifest.json');
  const externalManifest = `${manifestOnDisk.trim()} \n`;
  await fs.writeFile(manifestPath, externalManifest);
  const updatedFileA = { ...fileA, tagIds: [TAG_IMPORTANT, TAG_REPORT] };
  const conflict = await captureError(project.commit({ files: [updatedFileA] }));
  assert.equal(conflict.code, 'CONFLICT');
  assert.equal(await fs.readFile(manifestPath, 'utf8'), externalManifest, '外部内容不得被覆盖');
  assert.equal(await fs.readFile(path.join(root, 'data', `${fileAId}.json`), 'utf8'), docA);

  // 外部修改文档后拒绝覆盖。
  await fs.writeFile(manifestPath, manifestOnDisk);
  const docAPath = path.join(root, 'data', `${fileAId}.json`);
  const externalDoc = `${docA} `;
  await fs.writeFile(docAPath, externalDoc);
  const docConflict = await captureError(project.commit({ files: [updatedFileA] }));
  assert.equal(docConflict.code, 'CONFLICT');
  assert.equal(await fs.readFile(docAPath, 'utf8'), externalDoc);
});

test('跨目录移动文件：文档镜像随父目录迁移并保持文件标识', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });
  t.after(async () => {
    await project.close();
  });

  const fileId = 'cccccccc-0000-4000-8000-000000000001';
  const initial = fileInput(fileId, 'a/note.txt');
  await project.commit({ files: [initial] });
  const oldDocPath = path.join(root, 'data', 'a', `${fileId}.json`);
  assert.ok((await fs.stat(oldDocPath)).isFile());

  const moved = { ...initial, relativePath: 'b/c/note.txt', revision: 2 };
  const result = await project.commit({ files: [moved] });
  assert.equal(result.snapshot.files[0]?.relativePath, 'b/c/note.txt');

  await assert.rejects(fs.stat(oldDocPath), { code: 'ENOENT' });
  const newDocPath = path.join(root, 'data', 'b', 'c', `${fileId}.json`);
  assert.equal(await fs.readFile(newDocPath, 'utf8'), serializeFileMetadata(moved));

  // 移动后的文档在重新打开时通过校验。
  await project.close();
  const reopened = await ProjectFiles.open(root);
  t.after(async () => {
    await reopened.close();
  });
  const snapshot = await reopened.read();
  assert.equal(snapshot.files.length, 1);
  assert.equal(snapshot.files[0]?.relativePath, 'b/c/note.txt');
});

test('刷新与候选扫描不自动改写已有归属', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });
  t.after(async () => {
    await project.close();
  });

  await fs.mkdir(path.join(root, 'files', 'sub'));
  await fs.writeFile(path.join(root, 'files', 'sub', 'a.txt'), 'a');
  await project.adoptFile('sub/a.txt', { confirm: true });

  const adopted = (await project.read()).files[0];
  assert.ok(adopted);
  await fs.writeFile(path.join(root, 'files', 'sub', 'new.txt'), 'new');
  await fs.rm(path.join(root, 'files', 'sub', 'a.txt'));

  const candidates = await project.scanCandidates();
  assert.deepEqual(candidates.newPaths, ['sub/new.txt']);
  assert.deepEqual(candidates.missingIds, [adopted.fileId]);

  const refreshed = await project.refresh();
  assert.deepEqual(refreshed.missingIds, [adopted.fileId]);
  assert.equal(refreshed.files.length, 1, '缺失原件不应删除文档');
  assert.equal(refreshed.files[0]?.fileId, adopted.fileId);
  const docs = await fs.readdir(path.join(root, 'data', 'sub'));
  assert.deepEqual(docs, [`${adopted.fileId}.json`], '扫描不应生成新文档');

  // 重新打开后依然按当前原件计算缺失，不需要常驻监听。
  await project.close();
  const reopened = await ProjectFiles.open(root);
  t.after(async () => {
    await reopened.close();
  });
  assert.deepEqual((await reopened.read()).missingIds, [adopted.fileId]);
});

test('链接与重解析点被拒绝', async (t) => {
  const base = await createTempRoot(t);
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');

  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });
  await project.close();

  const linkPath = path.join(root, 'files', 'linked');
  try {
    await fs.symlink(outside, linkPath, 'junction');
  } catch {
    t.skip('当前平台无法创建目录链接');
    return;
  }
  const error = await captureError(ProjectFiles.open(root));
  assert.equal(error.code, 'CONFLICT');
  assert.ok(!error.message.includes(base), '错误消息不应泄露绝对路径');
  await fs.rm(linkPath, { recursive: true, force: true });
  assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
});

test('根目录为链接时拒绝作为项目根', async (t) => {
  const base = await createTempRoot(t);
  const target = path.join(base, 'target');
  await fs.mkdir(target);
  const linkRoot = path.join(base, 'link');
  try {
    await fs.symlink(target, linkRoot, 'junction');
  } catch {
    t.skip('当前平台无法创建目录链接');
    return;
  }
  const error = await captureError(ProjectFiles.initialize(linkRoot, { name: '示例项目' }));
  assert.equal(error.code, 'INVALID_ROOT');
  assert.deepEqual(await fs.readdir(target), []);
});

test('多目标提交通过恢复记录补完：已新版跳过、旧版继续', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false }],
  });
  const existingId = 'cccccccc-0000-4000-8000-000000000001';
  const existing = fileInput(existingId, 'existing.txt', [TAG_IMPORTANT]);
  await project.commit({ files: [existing] });
  const oldManifestText = await fs.readFile(path.join(root, 'config', 'manifest.json'), 'utf8');
  const oldDocText = await fs.readFile(path.join(root, 'data', `${existingId}.json`), 'utf8');
  await project.close();

  const newManifest = manifestInput({
    revision: 2,
    updatedAt: '2025-02-03T04:05:06.000Z',
    tags: [
      { id: TAG_IMPORTANT, name: '重要', retired: false },
      { id: TAG_REPORT, name: '报告', retired: false },
    ],
  });
  const newManifestText = serializeProjectManifest(newManifest);
  const updatedExisting = { ...existing, tagIds: [TAG_IMPORTANT, TAG_REPORT], revision: 2 };
  const newExistingText = serializeFileMetadata(updatedExisting);
  const newFileId = 'cccccccc-0000-4000-8000-000000000002';
  const newFile = fileInput(newFileId, 'docs/new.txt', [TAG_REPORT]);
  const newFileText = serializeFileMetadata(newFile);

  // 模拟中断现场：清单已更新，现有文档仍是旧版，新文档尚未发布。
  await fs.writeFile(path.join(root, 'config', 'manifest.json'), newManifestText);
  const operationId = randomUUID();
  const record = {
    formatVersion: 1,
    operationId,
    projectId: PROJECT_ID,
    createdAt: '2025-02-03T04:05:06.100Z',
    targets: [
      {
        relativePath: 'config/manifest.json',
        oldSha256: sha256(oldManifestText),
        newSha256: sha256(newManifestText),
        content: newManifestText,
      },
      {
        relativePath: `data/${existingId}.json`,
        oldSha256: sha256(oldDocText),
        newSha256: sha256(newExistingText),
        content: newExistingText,
      },
      {
        relativePath: `data/docs/${newFileId}.json`,
        oldSha256: null,
        newSha256: sha256(newFileText),
        content: newFileText,
      },
    ],
  };
  const recordDir = path.join(root, 'config', 'recovery');
  const recordPath = path.join(recordDir, `${operationId}.json`);
  await fs.writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);

  // 遗留的原子写入临时文件应在打开时清理。
  const tempData = path.join(root, 'data', `.tag-haven-tmp-${randomUUID()}.json`);
  const tempConfig = path.join(root, 'config', `.tag-haven-tmp-${randomUUID()}.json`);
  await fs.writeFile(tempData, 'stale');
  await fs.writeFile(tempConfig, 'stale');

  const reopened = await ProjectFiles.open(root);
  t.after(async () => {
    await reopened.close();
  });
  const snapshot = await reopened.read();
  assert.equal(snapshot.manifest.revision, 2);
  assert.deepEqual(
    snapshot.files.map((file) => [file.fileId, file.tagIds.join(',')]),
    [
      [newFileId, TAG_REPORT],
      [existingId, `${TAG_IMPORTANT},${TAG_REPORT}`],
    ],
  );
  assert.equal(await fs.readFile(path.join(root, 'data', `${existingId}.json`), 'utf8'), newExistingText);
  assert.equal(await fs.readFile(path.join(root, 'data', 'docs', `${newFileId}.json`), 'utf8'), newFileText);
  assert.deepEqual(await fs.readdir(recordDir), [], '完成的恢复记录应被清理');
  await assert.rejects(fs.stat(tempData), { code: 'ENOENT' });
  await assert.rejects(fs.stat(tempConfig), { code: 'ENOENT' });
});

test('恢复记录遇到未知内容时保留现场并拒绝打开', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
  });
  await project.close();

  const oldManifestText = await fs.readFile(path.join(root, 'config', 'manifest.json'), 'utf8');
  const newManifest = manifestInput({ revision: 2, updatedAt: '2025-02-03T04:05:06.000Z' });
  const newManifestText = serializeProjectManifest(newManifest);
  const newFileId = 'cccccccc-0000-4000-8000-000000000002';
  const newFileText = serializeFileMetadata(fileInput(newFileId, 'docs/new.txt'));
  const docAbsPath = path.join(root, 'data', 'docs', `${newFileId}.json`);
  await fs.mkdir(path.dirname(docAbsPath), { recursive: true });
  await fs.writeFile(docAbsPath, 'someone else wrote this');

  const operationId = randomUUID();
  const record = {
    formatVersion: 1,
    operationId,
    projectId: PROJECT_ID,
    createdAt: '2025-02-03T04:05:06.100Z',
    targets: [
      {
        relativePath: 'config/manifest.json',
        oldSha256: sha256(oldManifestText),
        newSha256: sha256(newManifestText),
        content: newManifestText,
      },
      {
        relativePath: `data/docs/${newFileId}.json`,
        oldSha256: null,
        newSha256: sha256(newFileText),
        content: newFileText,
      },
    ],
  };
  const recordPath = path.join(root, 'config', 'recovery', `${operationId}.json`);
  const recordText = `${JSON.stringify(record, null, 2)}\n`;
  await fs.writeFile(recordPath, recordText);

  const error = await captureError(ProjectFiles.open(root));
  assert.equal(error.code, 'RECOVERY_CONFLICT');
  assert.ok(!error.message.includes(base));
  assert.equal(await fs.readFile(docAbsPath, 'utf8'), 'someone else wrote this', '外部内容不得被覆盖');
  assert.equal(await fs.readFile(recordPath, 'utf8'), recordText, '恢复记录原文应保留');
});

test('非法恢复记录与非法恢复目录内容被拒绝并保留原文', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });
  await project.close();
  const recordDir = path.join(root, 'config', 'recovery');

  const invalidOperations = [
    { formatVersion: 99, operationId: 'x', projectId: PROJECT_ID, createdAt: '2025-02-03T04:05:06.100Z', targets: [{ relativePath: 'config/manifest.json', oldSha256: null, newSha256: null, content: null }] },
    { formatVersion: 1, operationId: 'not-uuid', projectId: PROJECT_ID, createdAt: '2025-02-03T04:05:06.100Z', targets: [{ relativePath: 'config/manifest.json', oldSha256: null, newSha256: null, content: null }] },
  ];
  for (const record of invalidOperations) {
    const fileName = `${randomUUID()}.json`;
    const recordPath = path.join(recordDir, fileName);
    const text = JSON.stringify(record);
    await fs.writeFile(recordPath, text);
    const error = await captureError(ProjectFiles.open(root));
    assert.equal(error.code, 'RECOVERY_INVALID');
    assert.equal(await fs.readFile(recordPath, 'utf8'), text);
    await fs.rm(recordPath);
  }

  // operationId 必须与记录文件名一致。
  const operationId = randomUUID();
  const mismatched = {
    formatVersion: 1,
    operationId: randomUUID(),
    projectId: PROJECT_ID,
    createdAt: '2025-02-03T04:05:06.100Z',
    targets: [{ relativePath: 'config/manifest.json', oldSha256: null, newSha256: null, content: null }],
  };
  const mismatchPath = path.join(recordDir, `${operationId}.json`);
  await fs.writeFile(mismatchPath, JSON.stringify(mismatched));
  assert.equal((await captureError(ProjectFiles.open(root))).code, 'RECOVERY_INVALID');
  await fs.rm(mismatchPath);

  // 目标路径越出允许范围（例如写入原件目录）必须拒绝。
  const escaping = {
    formatVersion: 1,
    operationId,
    projectId: PROJECT_ID,
    createdAt: '2025-02-03T04:05:06.100Z',
    targets: [{ relativePath: 'files/evil.txt', oldSha256: null, newSha256: sha256('x'), content: 'x' }],
  };
  await fs.writeFile(mismatchPath, JSON.stringify(escaping));
  assert.equal((await captureError(ProjectFiles.open(root))).code, 'RECOVERY_INVALID');
  await assert.rejects(fs.stat(path.join(root, 'files', 'evil.txt')), { code: 'ENOENT' });
  await fs.rm(mismatchPath);

  await fs.writeFile(path.join(recordDir, 'stray.json'), '{}');
  assert.equal((await captureError(ProjectFiles.open(root))).code, 'RECOVERY_INVALID');
  await fs.rm(path.join(recordDir, 'stray.json'));

  const reopened = await ProjectFiles.open(root);
  await reopened.close();
});

test('路径工具拒绝越界、空段、设备路径与保留名', () => {
  for (const badPath of [
    '',
    '/abs.txt',
    'a/',
    'a//b',
    './a',
    'a/../b',
    '..',
    'a\\b',
    'C:/note.txt',
    'a/b:c',
    'bad\u0000name',
    'bad\nname',
    'CON',
    'nul.txt',
    'aux',
    'com1.log',
    'lpt9',
  ]) {
    assert.throws(
      () => validateRelativePath(badPath),
      (error: unknown) => error instanceof ProjectPathError && error.code === 'INVALID_PATH',
      `应拒绝路径：${JSON.stringify(badPath)}`,
    );
  }
  assert.equal(validateRelativePath('docs/报告.txt'), 'docs/报告.txt');
  assert.equal(validatePathSegment('.hidden'), '.hidden');
  assert.throws(
    () => validatePathSegment('a/b'),
    (error: unknown) => error instanceof ProjectPathError && error.code === 'INVALID_PATH',
  );

  const root = path.resolve('C:/example-root');
  assert.equal(resolveContainedPath(root, 'docs/a.txt'), path.join(root, 'docs', 'a.txt'));
  for (const badPath of ['../outside.txt', '/etc/passwd', 'a/../../b', 'C:/Windows/win.ini']) {
    assert.throws(
      () => resolveContainedPath(root, badPath),
      (error: unknown) => error instanceof ProjectPathError,
    );
  }
  assert.equal(isPathContained(root, path.join(root, 'docs', 'a.txt')), true);
  assert.equal(isPathContained(root, root), false);
  assert.equal(isPathContained(root, path.resolve(root, '..', 'sibling')), false);
  assert.equal(isPathContained(root, `${root}-sibling`), false);

  assert.equal(isTempFileName('.tag-haven-tmp-9f1c3c1e-0000-4000-8000-000000000000.json'), true);
  assert.equal(isTempFileName('note.json'), false);
  assert.equal(isTempFileName('.tag-haven-tmp-x.txt'), false);
});
