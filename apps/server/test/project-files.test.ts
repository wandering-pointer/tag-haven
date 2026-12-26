import test from 'node:test';
import { MaintenanceTask } from '../src/lib/maintenance-task.js';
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
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
    groups: [],
    ...overrides,
  };
}

/** 构造一份逐文件文档输入。 */
function fileInput(fileId: string, relativePath: string, tags: string[] = []): FileMetadata {
  const time = '2025-01-02T03:04:05.000Z';
  return {
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: time,
    updatedAt: time,
    fileId,
    relativePath,
    tags,
  };
}

/** 在配置目录写入缩略图缓存文件（config/thumbnails/<fileId>.png）。 */
async function writeThumbnail(root: string, fileId: string, content = 'thumb'): Promise<void> {
  const directory = path.join(root, 'config', 'thumbnails');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, `${fileId}.png`), content);
}

/** 改名先发布新文档，再清理旧路径。 */
function renameDocTargets(oldContent: string, newContent: string): Record<string, unknown>[] {
  return [{
    relativePath: `data/${JSON.parse(newContent).relativePath}.json`,
    oldSha256: null,
    newSha256: sha256(newContent),
    content: newContent,
  }, deleteDocTarget(oldContent)];
}

/** 删除目标保留旧原文，供中断后核对文件身份。 */
function deleteDocTarget(oldContent: string): Record<string, unknown> {
  return {
    relativePath: `data/${JSON.parse(oldContent).relativePath}.json`,
    oldContent,
    oldSha256: sha256(oldContent),
    newSha256: null,
    content: null,
  };
}

/** 构造原件改名的磁盘操作；指纹取自文件当前观察值。 */
function renameOriginalOperation(
  file: FileMetadata,
  nextRelativePath: string,
): Record<string, unknown> {
  return {
    kind: 'rename-original',
    fileId: file.fileId,
    from: `files/${file.relativePath}`,
    to: `files/${nextRelativePath}`,
    sizeBytes: file.observation?.sizeBytes ?? '',
    modifiedAt: file.observation?.modifiedAt ?? '',
  };
}

/** 写入一条恢复记录，返回记录文件路径。 */
async function writeRecoveryRecord(
  root: string,
  record: Record<string, unknown>,
): Promise<string> {
  const recordPath = path.join(root, 'config', 'recovery', `${String(record.operationId)}.json`);
  await fs.writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  return recordPath;
}

/** 初始化一个带既有原件的项目并关闭，供恢复重放测试准备现场。 */
async function prepareClosedProject(
  base: string,
  name: string,
  entries: Array<{ fileId: string; relativePath: string; content: string }>,
): Promise<{ root: string; files: FileMetadata[] }> {
  const root = path.join(base, name);
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
  });
  const files: FileMetadata[] = [];
  for (const entry of entries) {
    const absolute = path.join(root, 'files', ...entry.relativePath.split('/'));
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, entry.content);
    const stats = await fs.stat(absolute);
    files.push({
      ...fileInput(entry.fileId, entry.relativePath, ['重要']),
      observation: { sizeBytes: String(stats.size), modifiedAt: stats.mtime.toISOString() },
    });
  }
  await project.commit({ files });
  await project.close();
  return { root, files };
}

test('initialize 只在空目录创建固定布局，快照不包含绝对路径', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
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
  await assert.rejects(fs.stat(path.join(root, 'config', 'project.lock')), { code: 'ENOENT' });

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

test('文件标识重复与项目归属错误在打开时被拒绝', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
  });
  const fileA = fileInput('cccccccc-0000-4000-8000-000000000001', 'a.txt', ['重要']);
  await project.commit({ files: [fileA] });
  await project.close();

  const badRef = {
    ...fileInput('cccccccc-0000-4000-8000-000000000002', 'b.txt'),
    projectId: 'dddddddd-0000-4000-8000-000000000001',
  };
  const badDocPath = path.join(root, 'data', 'b.txt.json');
  await fs.writeFile(badDocPath, serializeFileMetadata(badRef));
  const refError = await captureError(ProjectFiles.open(root));
  assert.equal(refError.code, 'INVALID_METADATA');
  assert.ok(!refError.message.includes(root));
  assert.equal(await fs.readFile(badDocPath, 'utf8'), serializeFileMetadata(badRef), '非法文档原文应保留');
  await fs.rm(badDocPath);

  // 同一文件标识出现在另一镜像目录：文件名与 fileId 各自合法，但集合内标识重复。
  // 镜像目录与 relativePath 不一致会先被拒绝；无论如何都不得放行重复标识。
  const duplicate = { ...fileA, relativePath: 'other/other.txt' };
  const duplicatePath = path.join(root, 'data', 'other', 'other.txt.json');
  await fs.mkdir(path.dirname(duplicatePath), { recursive: true });
  await fs.writeFile(duplicatePath, serializeFileMetadata(duplicate));
  const duplicateError = await captureError(ProjectFiles.open(root));
  assert.ok(
    duplicateError.code === 'CONFLICT' || duplicateError.code === 'INVALID_METADATA',
    `重复标识应被拒绝，实际：${duplicateError.code}`,
  );
});

test('open 接受不依赖预设的文件标签，并拒绝旧代次清单与逐文件文档', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });
  const fileId = 'cccccccc-0000-4000-8000-000000000021';
  const fileA = fileInput(fileId, 'a.txt', ['未收录', '自由标签']);
  await project.commit({ files: [fileA] });
  await project.close();

  const opened = await ProjectFiles.open(root);
  try {
    const snapshot = await opened.read();
    assert.deepEqual(snapshot.manifest.tags, []);
    assert.deepEqual(snapshot.files[0]?.tags, ['未收录', '自由标签']);
  } finally {
    await opened.close();
  }

  const manifestPath = path.join(root, 'config', 'manifest.json');
  const manifestText = await fs.readFile(manifestPath, 'utf8');
  const legacyManifest = {
    ...(JSON.parse(manifestText) as Record<string, unknown>),
    formatVersion: 1,
  };
  const legacyManifestText = `${JSON.stringify(legacyManifest, null, 2)}\n`;
  await fs.writeFile(manifestPath, legacyManifestText);
  const manifestError = await captureError(ProjectFiles.open(root));
  assert.equal(manifestError.code, 'INVALID_MANIFEST');
  assert.equal(await fs.readFile(manifestPath, 'utf8'), legacyManifestText, '旧代次清单原文应保留');
  await fs.writeFile(manifestPath, manifestText);

  const docPath = path.join(root, 'data', `a.txt.json`);
  const legacyDocText = `${JSON.stringify(
    {
      formatVersion: 1,
      projectId: PROJECT_ID,
      revision: 1,
      createdAt: fileA.createdAt,
      updatedAt: fileA.updatedAt,
      fileId,
      relativePath: 'a.txt',
      tagIds: [TAG_IMPORTANT],
    },
    null,
    2,
  )}\n`;
  await fs.writeFile(docPath, legacyDocText);
  const docError = await captureError(ProjectFiles.open(root));
  assert.equal(docError.code, 'INVALID_METADATA');
  assert.equal(await fs.readFile(docPath, 'utf8'), legacyDocText, '旧代次文档原文应保留');
});

test('跨批次读取全部文档，第二批损坏仍拒绝打开且修复后能重试', async (t) => {
  const root = await createTempRoot(t);
  const project = await ProjectFiles.initialize(root, { name: '批量读取', projectId: PROJECT_ID });
  await project.close();
  const ids = Array.from({ length: 65 }, () => randomUUID()).sort();
  const writeDoc = (id: string) => fs.writeFile(
    path.join(root, 'data', id + '.txt.json'), serializeFileMetadata(fileInput(id, id + '.txt')),
  );
  await Promise.all(ids.map(writeDoc));
  const damaged = ids[40]!;
  await fs.writeFile(path.join(root, 'data', damaged + '.txt.json'), '{');
  assert.equal((await captureError(ProjectFiles.open(root))).code, 'INVALID_METADATA');
  await writeDoc(damaged);
  const reopened = await ProjectFiles.open(root);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.snapshot.missingIds, ids);
  assert.equal(reopened.snapshot.files.length, ids.length);
});

test('同一进程与跨进程均拒绝重复打开；旧锁和进程崩溃不阻止重开', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });

  const sameProcess = await captureError(ProjectFiles.open(root));
  assert.equal(sameProcess.code, 'ALREADY_OPEN');

  const lockFile = path.join(root, 'config', 'project.lock');
  await project.close();
  // 旧版本崩溃时可能只写了一部分，兼容但不修改遗留内容。
  await fs.writeFile(lockFile, '{"pid":');
  const reopened = await ProjectFiles.open(root);
  await reopened.close();
  assert.equal(await fs.readFile(lockFile, 'utf8'), '{"pid":');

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
  assert.ok(child.kill('SIGKILL'));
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
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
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

  const invalidTag = await captureError(
    project.adoptFile('docs/a.txt', { confirm: true, tags: ['非法\u0000名称'] }),
  );
  assert.equal(invalidTag.code, 'INVALID_INPUT');
  const nonArrayTags = await captureError(
    project.adoptFile('docs/a.txt', { confirm: true, tags: '重要' } as never),
  );
  assert.equal(nonArrayTags.code, 'INVALID_INPUT');
  const legacyTagIds = await captureError(
    project.adoptFile('docs/a.txt', { confirm: true, tagIds: [TAG_IMPORTANT] } as never),
  );
  assert.equal(legacyTagIds.code, 'INVALID_INPUT');
  assert.equal((await project.read()).files.length, 0);

  const adopted = await project.adoptFile('docs/a.txt', {
    confirm: true,
    tags: [' 重要 ', 'Ｃat', 'cat', '未收录'],
    now: new Date('2025-03-04T05:06:07Z'),
  });
  assert.equal(adopted.relativePath, 'docs/a.txt');
  assert.equal(adopted.projectId, PROJECT_ID);
  assert.equal(adopted.revision, 1);
  assert.deepEqual(adopted.tags, ['重要', 'Ｃat', '未收录']);
  assert.equal(adopted.observation?.sizeBytes, '5');
  assert.equal(adopted.observation?.modifiedAt, (await fs.stat(path.join(root, 'files', 'docs', 'a.txt'))).mtime.toISOString());
  assert.equal(adopted.createdAt, '2025-03-04T05:06:07.000Z');

  const docPath = path.join(root, 'data', 'docs', `a.txt.json`);
  const onDisk = JSON.parse(await fs.readFile(docPath, 'utf8')) as FileMetadata;
  assert.deepEqual(onDisk, adopted);
  assert.ok(!('tagIds' in onDisk));
  assert.equal(onDisk.formatVersion, 2);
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
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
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
    ...fileInput(fileId, 'old.txt', ['自由标签']),
    createdAt,
    updatedAt: createdAt,
    observation: { sizeBytes: '5', modifiedAt: oldStats.mtime.toISOString() },
    source,
    note: '移动前的备注',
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
  assert.deepEqual(rebound.tags, ['自由标签']);
  assert.deepEqual(rebound.source, source);
  assert.equal(rebound.note, '移动前的备注');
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
  await assert.rejects(fs.stat(path.join(root, 'data', `old.txt.json`)), { code: 'ENOENT' });
  const newDocPath = path.join(root, 'data', 'moved', `renamed.txt.json`);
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
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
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
      fileInput(fileA, 'a.txt', ['重要']),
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
  assert.equal(await fs.readFile(path.join(root, 'data', `renamed.txt.json`), 'utf8'), serializeFileMetadata(renamed));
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
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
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
    ...fileInput(fileId, 'a/old.txt', ['重要']),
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
  const oldDocPath = path.join(root, 'data', 'a', 'old.txt.json');
  const newDocPath = path.join(root, 'data', 'b', 'new.txt.json');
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
          relativePath: 'data/b/new.txt.json',
          oldSha256: null,
          newSha256: sha256(newContent),
          content: newContent,
        },
        {
          relativePath: 'data/a/old.txt.json',
          oldContent,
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
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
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
      { id: TAG_IMPORTANT, name: '重要' },
      { id: TAG_REPORT, name: '报告' },
    ],
  });
  const fileA = fileInput(fileAId, 'note.txt', ['重要']);
  const fileB = fileInput(fileBId, 'docs/报告/年度.pdf', ['报告']);

  const result = await project.commit({ manifest: nextManifest, files: [fileA, fileB] });
  assert.equal(result.snapshot.manifest.revision, 2);
  // 快照按相对路径排序：docs/报告/年度.pdf 在 note.txt 之前。
  assert.deepEqual(
    result.snapshot.files.map((file) => file.fileId),
    [fileBId, fileAId],
  );

  const docA = await fs.readFile(path.join(root, 'data', `note.txt.json`), 'utf8');
  assert.equal(docA, serializeFileMetadata(fileA));
  const docB = await fs.readFile(path.join(root, 'data', 'docs', '报告', `年度.pdf.json`), 'utf8');
  assert.equal(docB, serializeFileMetadata(fileB));
  const manifestOnDisk = await fs.readFile(path.join(root, 'config', 'manifest.json'), 'utf8');
  assert.equal(manifestOnDisk, serializeProjectManifest(nextManifest));

  // 未提交任何变化时不产生新修订，也不改变磁盘。
  const noop = await project.commit({ manifest: result.snapshot.manifest, files: [fileA, fileB] });
  assert.deepEqual(noop.snapshot, result.snapshot);

  // 空白标签名不合法。
  const badTag = fileInput('cccccccc-0000-4000-8000-000000000003', 'bad.txt', [
    '  ',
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
  const updatedFileA = { ...fileA, tags: ['重要', '报告'] };
  const conflict = await captureError(project.commit({ files: [updatedFileA] }));
  assert.equal(conflict.code, 'CONFLICT');
  assert.equal(await fs.readFile(manifestPath, 'utf8'), externalManifest, '外部内容不得被覆盖');
  assert.equal(await fs.readFile(path.join(root, 'data', `note.txt.json`), 'utf8'), docA);

  // 外部修改文档后拒绝覆盖。
  await fs.writeFile(manifestPath, manifestOnDisk);
  const docAPath = path.join(root, 'data', `note.txt.json`);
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
  const oldDocPath = path.join(root, 'data', 'a', `note.txt.json`);
  assert.ok((await fs.stat(oldDocPath)).isFile());

  const moved = { ...initial, relativePath: 'b/c/note.txt', revision: 2 };
  const result = await project.commit({ files: [moved] });
  assert.equal(result.snapshot.files[0]?.relativePath, 'b/c/note.txt');

  await assert.rejects(fs.stat(oldDocPath), { code: 'ENOENT' });
  const newDocPath = path.join(root, 'data', 'b', 'c', `note.txt.json`);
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
  assert.deepEqual(docs, [`a.txt.json`], '扫描不应生成新文档');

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
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
  });
  const existingId = 'cccccccc-0000-4000-8000-000000000001';
  const existing = fileInput(existingId, 'existing.txt', ['重要']);
  await project.commit({ files: [existing] });
  const oldManifestText = await fs.readFile(path.join(root, 'config', 'manifest.json'), 'utf8');
  const oldDocText = await fs.readFile(path.join(root, 'data', `existing.txt.json`), 'utf8');
  await project.close();

  const newManifest = manifestInput({
    revision: 2,
    updatedAt: '2025-02-03T04:05:06.000Z',
    tags: [
      { id: TAG_IMPORTANT, name: '重要' },
      { id: TAG_REPORT, name: '报告' },
    ],
  });
  const newManifestText = serializeProjectManifest(newManifest);
  const updatedExisting = { ...existing, tags: ['重要', '报告'], revision: 2 };
  const newExistingText = serializeFileMetadata(updatedExisting);
  const newFileId = 'cccccccc-0000-4000-8000-000000000002';
  const newFile = fileInput(newFileId, 'docs/new.txt', ['报告']);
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
        relativePath: `data/existing.txt.json`,
        oldSha256: sha256(oldDocText),
        newSha256: sha256(newExistingText),
        content: newExistingText,
      },
      {
        relativePath: 'data/docs/new.txt.json',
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
    snapshot.files.map((file) => [file.fileId, file.tags.join(',')]),
    [
      [newFileId, '报告'],
      [existingId, '重要,报告'],
    ],
  );
  assert.equal(await fs.readFile(path.join(root, 'data', `existing.txt.json`), 'utf8'), newExistingText);
  assert.equal(await fs.readFile(path.join(root, 'data', 'docs', 'new.txt.json'), 'utf8'), newFileText);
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
  const docAbsPath = path.join(root, 'data', 'docs', 'new.txt.json');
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
        relativePath: 'data/docs/new.txt.json',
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

test('adoptFiles 整批校验后单次提交，任一失败时不产生部分文档', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
  });
  t.after(async () => {
    await project.close();
  });

  await fs.writeFile(path.join(root, 'files', 'a.txt'), 'A');
  await fs.mkdir(path.join(root, 'files', 'docs'));
  await fs.writeFile(path.join(root, 'files', 'docs', 'b.txt'), 'BB');

  const unconfirmed = await captureError(project.adoptFiles(['a.txt', 'docs/b.txt'], { confirm: false }));
  assert.equal(unconfirmed.code, 'CONFIRMATION_REQUIRED');
  const empty = await captureError(project.adoptFiles([], { confirm: true }));
  assert.equal(empty.code, 'INVALID_INPUT');
  const duplicate = await captureError(project.adoptFiles(['a.txt', 'a.txt'], { confirm: true }));
  assert.equal(duplicate.code, 'INVALID_INPUT');
  const missing = await captureError(project.adoptFiles(['a.txt', 'nope.txt'], { confirm: true }));
  assert.equal(missing.code, 'NOT_FOUND');
  const occupied = await captureError(project.adoptFile('a.txt', { confirm: true }).then(() =>
    project.adoptFiles(['docs/b.txt', 'a.txt'], { confirm: true }),
  ));
  assert.equal(occupied.code, 'CONFLICT');
  // 失败批次未写入任何文档：仅之前单文件纳管的 a.txt 存在
  const afterFailures = await project.read();
  assert.equal(afterFailures.files.length, 1);
  assert.equal(afterFailures.files[0]?.relativePath, 'a.txt');
  await assert.rejects(fs.stat(path.join(root, 'data', 'docs')), { code: 'ENOENT' });

  // 重新打开一个干净项目验证成功批次：全部文档使用同一时间戳并一次提交
  await project.close();
  const root2 = path.join(base, 'project2');
  const fresh = await ProjectFiles.initialize(root2, { name: '批量项目', projectId: PROJECT_ID });
  t.after(async () => {
    await fresh.close();
  });
  await fs.writeFile(path.join(root2, 'files', 'a.txt'), 'A');
  await fs.mkdir(path.join(root2, 'files', 'docs'));
  await fs.writeFile(path.join(root2, 'files', 'docs', 'b.txt'), 'BB');
  const now = new Date('2025-03-04T05:06:07Z');
  const adopted = await fresh.adoptFiles(['docs/b.txt', 'a.txt'], { confirm: true, now });
  assert.deepEqual(adopted.map((file) => file.relativePath), ['docs/b.txt', 'a.txt']);
  assert.ok(adopted.every((file) => file.createdAt === '2025-03-04T05:06:07.000Z'));
  assert.ok(adopted.every((file) => file.revision === 1));
  const snapshot = await fresh.read();
  assert.equal(snapshot.files.length, 2);
  assert.deepEqual(snapshot.directories, ['docs']);
  assert.deepEqual(await fs.readdir(path.join(root2, 'config', 'recovery')), []);
});

test('createSpace 创建真实嵌套目录，空间列表反映外部目录的增删且不写清单', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
  });
  t.after(async () => {
    await project.close();
  });

  const created = await project.createSpace('工作/子目录/空');
  assert.deepEqual(created.directories, ['工作', '工作/子目录', '工作/子目录/空']);
  assert.equal(created.manifest.revision, 1, '创建空间不写清单、不推进修订');
  assert.ok((await fs.stat(path.join(root, 'files', '工作', '子目录', '空'))).isDirectory());

  // 重复创建幂等
  assert.deepEqual((await project.createSpace('工作/子目录')).directories, created.directories);

  // 外部创建的目录与空目录也进入快照
  await fs.mkdir(path.join(root, 'files', '外部', '已有'), { recursive: true });
  const scanned = await project.scanDirectories();
  assert.ok(scanned.directories?.includes('外部'));
  assert.ok(scanned.directories?.includes('外部/已有'));

  // 外部删除目录后快照不再返回该目录，也不产生幽灵空间
  await fs.rm(path.join(root, 'files', '外部'), { recursive: true, force: true });
  const afterDelete = await project.refresh();
  assert.equal(afterDelete.directories?.includes('外部'), false);
  assert.equal(afterDelete.directories?.includes('外部/已有'), false);

  // 非法路径与占用文件路径被拒绝
  assert.equal((await captureError(project.createSpace('../越界'))).code, 'INVALID_INPUT');
  assert.equal((await captureError(project.createSpace(''))).code, 'INVALID_INPUT');
  await fs.writeFile(path.join(root, 'files', 'plain.txt'), 'x');
  assert.equal((await captureError(project.createSpace('plain.txt'))).code, 'CONFLICT');
});

test('renameFile 重命名原件并保留身份、标签、备注与来源，名称未变时不写盘', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
  });
  t.after(async () => {
    await project.close();
  });

  const fileId = 'cccccccc-0000-4000-8000-000000000041';
  const source = {
    captureId: 'cap-0041',
    title: '来源标题',
    url: 'https://example.com/41',
    capturedAt: '2025-01-02T03:04:05.000Z',
  };
  await fs.mkdir(path.join(root, 'files', 'docs'), { recursive: true });
  await fs.writeFile(path.join(root, 'files', 'docs', 'a.txt'), 'hello');
  const stats = await fs.stat(path.join(root, 'files', 'docs', 'a.txt'));
  const initial: FileMetadata = {
    ...fileInput(fileId, 'docs/a.txt', ['重要', '自由标签']),
    observation: { sizeBytes: String(stats.size), modifiedAt: stats.mtime.toISOString() },
    source,
    note: '保留备注',
  };
  await project.commit({ files: [initial] });
  await writeThumbnail(root, fileId, 'thumbnail-bytes');

  const renamed = await project.renameFile(fileId.toUpperCase(), 'b.txt', {
    expectedRevision: 1,
    now: new Date('2025-03-04T05:06:07Z'),
  });
  assert.equal(renamed.changed, true);
  assert.equal(renamed.file.fileId, fileId);
  assert.equal(renamed.file.relativePath, 'docs/b.txt');
  assert.equal(renamed.file.revision, 2);
  assert.equal(renamed.file.createdAt, initial.createdAt);
  assert.equal(renamed.file.updatedAt, '2025-03-04T05:06:07.000Z');
  assert.deepEqual(renamed.file.tags, ['重要', '自由标签']);
  assert.deepEqual(renamed.file.source, source);
  assert.equal(renamed.file.note, '保留备注');
  assert.deepEqual(renamed.file.observation, {
    sizeBytes: '5',
    modifiedAt: stats.mtime.toISOString(),
  });
  await assert.rejects(fs.stat(path.join(root, 'files', 'docs', 'a.txt')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(root, 'files', 'docs', 'b.txt'), 'utf8'), 'hello');
  assert.equal(
    await fs.readFile(path.join(root, 'data', 'docs', `b.txt.json`), 'utf8'),
    serializeFileMetadata(renamed.file),
  );
  // 改名保留缩略图缓存（内容与文件标识未变）。
  assert.equal(
    await fs.readFile(path.join(root, 'config', 'thumbnails', `${fileId}.png`), 'utf8'),
    'thumbnail-bytes',
  );
  assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
  const snapshot = await project.read();
  assert.deepEqual(snapshot.files, [renamed.file]);
  assert.deepEqual(snapshot.missingIds, []);

  // 名称与当前完全相同时不写盘、不推进修订。
  const unchanged = await project.renameFile(fileId, 'b.txt', {
    expectedRevision: 2,
    now: new Date('2025-04-05T06:07:08Z'),
  });
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.file, renamed.file);
  assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);

  await project.close();
  const reopened = await ProjectFiles.open(root);
  t.after(async () => {
    await reopened.close();
  });
  assert.deepEqual((await reopened.read()).files, [renamed.file]);
});

test('renameFile 拒绝非法名称、修订冲突、占用目标、缺失原件与链接', async (t) => {
  const base = await createTempRoot(t);
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
  });
  t.after(async () => {
    await project.close();
  });

  const fileA = 'cccccccc-0000-4000-8000-000000000051';
  const fileB = 'cccccccc-0000-4000-8000-000000000052';
  const fileC = 'cccccccc-0000-4000-8000-000000000053';
  const fileD = 'cccccccc-0000-4000-8000-000000000054';
  await fs.mkdir(path.join(root, 'files', 'dir'), { recursive: true });
  await fs.writeFile(path.join(root, 'files', 'dir', 'a.txt'), 'a');
  await fs.writeFile(path.join(root, 'files', 'dir', 'b.txt'), 'b');
  await fs.writeFile(path.join(root, 'files', 'dir', 'loose.txt'), 'loose');
  await fs.writeFile(path.join(root, 'files', 'dir', 'linked.txt'), 'linked');
  await fs.writeFile(path.join(root, 'files', 'dir', 'gone.txt'), 'gone');
  const statsA = await fs.stat(path.join(root, 'files', 'dir', 'a.txt'));
  const docA: FileMetadata = {
    ...fileInput(fileA, 'dir/a.txt', ['重要']),
    observation: { sizeBytes: String(statsA.size), modifiedAt: statsA.mtime.toISOString() },
  };
  await project.commit({
    files: [
      docA,
      fileInput(fileB, 'dir/b.txt'),
      fileInput(fileC, 'dir/gone.txt'),
      fileInput(fileD, 'dir/linked.txt'),
    ],
  });
  const docTextBefore = await fs.readFile(path.join(root, 'data', 'dir', `a.txt.json`), 'utf8');

  for (const badName of ['', '   ', 'a/b.txt', '../x', 'x.txt.', ' x.txt', 'con', 'a?b.txt', 'a\tb', 'a:b.txt']) {
    const error = await captureError(project.renameFile(fileA, badName, { expectedRevision: 1 }));
    assert.equal(error.code, 'INVALID_INPUT', `名称应被拒绝：${JSON.stringify(badName)}`);
  }
  await assert.rejects(
    project.renameFile(fileA, 'c.txt', { expectedRevision: 2 }),
    (error: unknown) => error instanceof ProjectFilesError && error.code === 'CONFLICT',
  );
  assert.equal(
    (await captureError(project.renameFile('cccccccc-0000-4000-8000-000000000099', 'c.txt', { expectedRevision: 1 }))).code,
    'NOT_FOUND',
  );
  // 目标被另一个受管文件或未纳管原件占用时都拒绝，且不改动任何内容。
  assert.equal((await captureError(project.renameFile(fileA, 'b.txt', { expectedRevision: 1 }))).code, 'CONFLICT');
  assert.equal((await captureError(project.renameFile(fileA, 'loose.txt', { expectedRevision: 1 }))).code, 'CONFLICT');
  assert.equal(await fs.readFile(path.join(root, 'files', 'dir', 'loose.txt'), 'utf8'), 'loose');
  assert.equal(await fs.readFile(path.join(root, 'data', 'dir', `a.txt.json`), 'utf8'), docTextBefore);

  // 原件缺失时拒绝重命名。
  await fs.rm(path.join(root, 'files', 'dir', 'gone.txt'));
  assert.equal((await captureError(project.renameFile(fileC, 'back.txt', { expectedRevision: 1 }))).code, 'NOT_FOUND');

  // 原件路径被链接替换时拒绝，且不触碰项目外内容。
  await fs.rm(path.join(root, 'files', 'dir', 'linked.txt'));
  let linkCreated = true;
  try {
    await fs.symlink(outside, path.join(root, 'files', 'dir', 'linked.txt'), 'junction');
  } catch {
    linkCreated = false;
  }
  if (linkCreated) {
    const error = await captureError(project.renameFile(fileD, 'moved.txt', { expectedRevision: 1 }));
    assert.equal(error.code, 'CONFLICT');
    assert.ok(!error.message.includes(base));
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
    await fs.rm(path.join(root, 'files', 'dir', 'linked.txt'), { recursive: true, force: true });
  }
  await assert.rejects(fs.stat(path.join(root, 'files', 'dir', 'c.txt')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(root, 'files', 'dir', 'moved.txt')), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
});

test('renameFile 支持仅大小写改名并保持原件内容', async (t) => {
  const base = await createTempRoot(t);
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
  });
  t.after(async () => {
    await project.close();
  });
  const fileId = 'cccccccc-0000-4000-8000-000000000061';
  await fs.writeFile(path.join(root, 'files', 'Report.txt'), 'content');
  const stats = await fs.stat(path.join(root, 'files', 'Report.txt'));
  const doc: FileMetadata = {
    ...fileInput(fileId, 'Report.txt', ['重要']),
    observation: { sizeBytes: String(stats.size), modifiedAt: stats.mtime.toISOString() },
  };
  await project.commit({ files: [doc] });

  const renamed = await project.renameFile(fileId, 'report.txt', { expectedRevision: 1 });
  assert.equal(renamed.changed, true);
  assert.equal(renamed.file.relativePath, 'report.txt');
  assert.equal(renamed.file.revision, 2);
  assert.deepEqual(await fs.readdir(path.join(root, 'files')), ['report.txt']);
  assert.equal(await fs.readFile(path.join(root, 'files', 'report.txt'), 'utf8'), 'content');
  assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
  await project.close();
  const reopened = await ProjectFiles.open(root);
  try {
    const snapshot = await reopened.read();
    assert.equal(snapshot.files[0]?.relativePath, 'report.txt');
    assert.deepEqual(snapshot.missingIds, []);
  } finally {
    await reopened.close();
  }
});

test('deleteFile 永久删除在线原件、逐文件文档与缩略图；缺失原件与链接被拒绝', async (t) => {
  const base = await createTempRoot(t);
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
    tags: [{ id: TAG_IMPORTANT, name: '重要' }],
  });
  t.after(async () => {
    await project.close();
  });

  const fileA = 'cccccccc-0000-4000-8000-000000000071';
  const fileB = 'cccccccc-0000-4000-8000-000000000072';
  const fileC = 'cccccccc-0000-4000-8000-000000000073';
  const fileD = 'cccccccc-0000-4000-8000-000000000074';
  const fileE = 'cccccccc-0000-4000-8000-000000000075';
  await fs.writeFile(path.join(root, 'files', 'a.txt'), 'alpha');
  await fs.writeFile(path.join(root, 'files', 'b.txt'), 'beta');
  await fs.writeFile(path.join(root, 'files', 'c.txt'), 'gamma');
  await fs.writeFile(path.join(root, 'files', 'd.txt'), 'delta');
  await fs.writeFile(path.join(root, 'files', 'e.txt'), 'epsilon');
  const statsA = await fs.stat(path.join(root, 'files', 'a.txt'));
  const docA: FileMetadata = {
    ...fileInput(fileA, 'a.txt', ['重要']),
    observation: { sizeBytes: String(statsA.size), modifiedAt: statsA.mtime.toISOString() },
    note: '删除前备注',
  };
  await project.commit({
    files: [
      docA,
      fileInput(fileB, 'b.txt'),
      fileInput(fileC, 'c.txt'),
      fileInput(fileD, 'd.txt'),
      fileInput(fileE, 'e.txt'),
    ],
  });
  for (const fileId of [fileA, fileB, fileD, fileE]) {
    await writeThumbnail(root, fileId, `thumb-${fileId.slice(-2)}`);
  }

  const removed = await project.deleteFile(fileA.toUpperCase(), { expectedRevision: 1 });
  assert.deepEqual(removed, docA);
  await assert.rejects(fs.stat(path.join(root, 'files', 'a.txt')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(root, 'data', `a.txt.json`)), { code: 'ENOENT' });
  await assert.rejects(
    fs.stat(path.join(root, 'config', 'thumbnails', `${fileA}.png`)),
    { code: 'ENOENT' },
  );
  assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
  const snapshot = await project.read();
  assert.deepEqual(
    snapshot.files.map((file) => file.fileId),
    [fileB, fileC, fileD, fileE],
  );
  assert.deepEqual(snapshot.missingIds, []);
  // 其他文件的原件、文档与缩略图不受影响。
  assert.equal(await fs.readFile(path.join(root, 'files', 'b.txt'), 'utf8'), 'beta');
  assert.equal(
    await fs.readFile(path.join(root, 'config', 'thumbnails', `${fileB}.png`), 'utf8'),
    'thumb-72',
  );

  // 修订冲突与不存在的文件。
  assert.equal((await captureError(project.deleteFile(fileB, { expectedRevision: 2 }))).code, 'CONFLICT');
  assert.equal(
    (await captureError(project.deleteFile('cccccccc-0000-4000-8000-000000000099', { expectedRevision: 1 }))).code,
    'NOT_FOUND',
  );
  assert.equal(await fs.readFile(path.join(root, 'files', 'b.txt'), 'utf8'), 'beta');

  // 原件缺失时拒绝删除，保留元数据与缩略图。
  await fs.rm(path.join(root, 'files', 'c.txt'));
  const missingError = await captureError(project.deleteFile(fileC, { expectedRevision: 1 }));
  assert.equal(missingError.code, 'NOT_FOUND');
  assert.ok(await fs.stat(path.join(root, 'data', `c.txt.json`)));

  // 原件路径为链接时拒绝。
  await fs.rm(path.join(root, 'files', 'd.txt'));
  let linkCreated = true;
  try {
    await fs.symlink(outside, path.join(root, 'files', 'd.txt'), 'junction');
  } catch {
    linkCreated = false;
  }
  if (linkCreated) {
    const error = await captureError(project.deleteFile(fileD, { expectedRevision: 1 }));
    assert.equal(error.code, 'CONFLICT');
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
    assert.ok(await fs.stat(path.join(root, 'data', `d.txt.json`)));
    await fs.rm(path.join(root, 'files', 'd.txt'), { recursive: true, force: true });
  }

  // 缩略图缓存为链接时拒绝，原件与文档保持不动。
  const thumbPath = path.join(root, 'config', 'thumbnails', `${fileE}.png`);
  await fs.rm(thumbPath, { force: true });
  let thumbLinkCreated = true;
  try {
    await fs.symlink(outside, thumbPath, 'junction');
  } catch {
    thumbLinkCreated = false;
  }
  if (thumbLinkCreated) {
    const error = await captureError(project.deleteFile(fileE, { expectedRevision: 1 }));
    assert.equal(error.code, 'CONFLICT');
    assert.equal(await fs.readFile(path.join(root, 'files', 'e.txt'), 'utf8'), 'epsilon');
    assert.ok(await fs.stat(path.join(root, 'data', `e.txt.json`)));
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
    await fs.rm(thumbPath, { recursive: true, force: true });
  }
});

test('config/thumbnails 纳入配置目录白名单并拒绝链接或非目录', async (t) => {
  const base = await createTempRoot(t);
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
  const root = path.join(base, 'project');
  const project = await ProjectFiles.initialize(root, {
    name: '示例项目',
    projectId: PROJECT_ID,
  });
  await project.close();

  await writeThumbnail(root, 'cccccccc-0000-4000-8000-000000000081', 'cache');
  const opened = await ProjectFiles.open(root);
  assert.equal((await opened.read()).files.length, 0);
  await opened.close();

  // 缩略图目录为链接时拒绝打开。
  const thumbDir = path.join(root, 'config', 'thumbnails');
  await fs.rm(thumbDir, { recursive: true, force: true });
  let linkCreated = true;
  try {
    await fs.symlink(outside, thumbDir, 'junction');
  } catch {
    linkCreated = false;
  }
  if (linkCreated) {
    assert.equal((await captureError(ProjectFiles.open(root))).code, 'CONFLICT');
    await fs.rm(thumbDir, { recursive: true, force: true });
  }

  // 缩略图路径为普通文件（不是目录）时拒绝打开。
  await fs.writeFile(thumbDir, 'not a directory');
  assert.equal((await captureError(ProjectFiles.open(root))).code, 'INVALID_LAYOUT');
  await fs.rm(thumbDir);

  // 未知配置内容仍被拒绝。
  await fs.writeFile(path.join(root, 'config', 'unknown.txt'), 'x');
  assert.equal((await captureError(ProjectFiles.open(root))).code, 'UNKNOWN_CONTENT');
  await fs.rm(path.join(root, 'config', 'unknown.txt'));
  const reopened = await ProjectFiles.open(root);
  await reopened.close();
});

test('上传与移动：独占发布后中断可重放，失败不覆盖已有原件', async (t) => {
  const root = await createTempRoot(t);
  const project = await ProjectFiles.initialize(root, { name: '拖放' });
  await project.close();
  async function* bytes() { yield Buffer.from('hello'); }
  for (const mode of ['upload', 'move'] as const) {
    const store = await ProjectFiles.open(root);
    const source = mode === 'upload' ? '' : path.join(root, 'files', 'a.txt');
    const unlink = fs.unlink;
    const interruption = t.mock.method(fs, 'unlink', async (target: string) => {
      if (source ? target === source : isTempFileName(path.basename(target)) && (await fs.stat(target)).size === 5) throw new Error('中断');
      return unlink(target);
    });
    try {
      if (mode === 'upload') {
        const failure = await captureError(store.uploadFile('', 'a.txt', bytes(), 5));
        assert.equal(failure.code, 'RECOVERY_REQUIRED');
      } else {
        const file = (await store.read()).files[0]!;
        await store.createSpace('sub');
        await assert.rejects(store.moveFile(file.fileId, 'sub', file.revision + 1), { code: 'CONFLICT' });
        const failure = await captureError(store.moveFile(file.fileId, 'sub', file.revision));
        assert.equal(failure.code, 'RECOVERY_REQUIRED');
      }
    } finally {
      interruption.mock.restore();
      await store.close();
    }
    const recovered = await ProjectFiles.open(root);
    try {
      const directory = source ? 'sub' : '';
      const snapshot = await recovered.read();
      assert.equal(snapshot.files.length, 1);
      assert.deepEqual(snapshot.missingIds, []);
      assert.equal(snapshot.files[0]?.relativePath, source ? 'sub/a.txt' : 'a.txt');
      await assert.rejects(recovered.uploadFile(directory, 'a.txt', bytes(), 5), { code: 'CONFLICT' });
      assert.equal(await fs.readFile(path.join(root, 'files', directory, 'a.txt'), 'utf8'), 'hello');
      assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
    } finally {
      await recovered.close();
    }
  }
});

test('恢复重放：原件改名记录在完成前中断时补完原件改名与文档更新', async (t) => {
  const base = await createTempRoot(t);
  for (const scenario of ['before', 'after-rename', 'after-doc'] as const) {
    const fileId = 'cccccccc-0000-4000-8000-000000000091';
    const { root, files } = await prepareClosedProject(base, scenario, [
      { fileId, relativePath: 'a.txt', content: 'hello' },
    ]);
    const oldFile = files[0] as FileMetadata;
    const newFile: FileMetadata = {
      ...oldFile,
      revision: 2,
      relativePath: 'b.txt',
      updatedAt: '2025-03-04T05:06:07.000Z',
    };
    const oldContent = serializeFileMetadata(oldFile);
    const newContent = serializeFileMetadata(newFile);
    if (scenario === 'after-rename' || scenario === 'after-doc') {
      await fs.rename(path.join(root, 'files', 'a.txt'), path.join(root, 'files', 'b.txt'));
    }
    if (scenario === 'after-doc') {
      await fs.writeFile(path.join(root, 'data', 'b.txt.json'), newContent);
      await fs.rm(path.join(root, 'data', 'a.txt.json'));
    }
    const operationId = randomUUID();
    await writeRecoveryRecord(root, {
      formatVersion: 1,
      operationId,
      projectId: PROJECT_ID,
      createdAt: '2025-03-04T05:06:07.100Z',
      targets: renameDocTargets(oldContent, newContent),
      diskOperations: [renameOriginalOperation(oldFile, 'b.txt')],
    });
    const opened = await ProjectFiles.open(root);
    try {
      const snapshot = await opened.read();
      assert.equal(snapshot.files.length, 1);
      assert.equal(snapshot.files[0]?.fileId, fileId);
      assert.equal(snapshot.files[0]?.relativePath, 'b.txt');
      assert.equal(snapshot.files[0]?.revision, 2);
      assert.deepEqual(snapshot.missingIds, []);
      assert.equal(await fs.readFile(path.join(root, 'files', 'b.txt'), 'utf8'), 'hello');
      await assert.rejects(fs.stat(path.join(root, 'files', 'a.txt')), { code: 'ENOENT' });
      assert.equal(await fs.readFile(path.join(root, 'data', 'b.txt.json'), 'utf8'), newContent);
      assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
    } finally {
      await opened.close();
    }
  }
});

test('恢复重放：永久删除记录在完成前中断时补完原件、缩略图与文档删除', async (t) => {
  const base = await createTempRoot(t);
  for (const scenario of ['before', 'after-original', 'after-all'] as const) {
    const fileId = 'cccccccc-0000-4000-8000-000000000092';
    const { root, files } = await prepareClosedProject(base, scenario, [
      { fileId, relativePath: 'a.txt', content: 'hello' },
    ]);
    const oldFile = files[0] as FileMetadata;
    await writeThumbnail(root, fileId, 'cache');
    if (scenario === 'after-original' || scenario === 'after-all') {
      await fs.rm(path.join(root, 'files', 'a.txt'));
    }
    if (scenario === 'after-all') {
      await fs.rm(path.join(root, 'config', 'thumbnails', `${fileId}.png`));
      await fs.rm(path.join(root, 'data', 'a.txt.json'));
    }
    const operationId = randomUUID();
    await writeRecoveryRecord(root, {
      formatVersion: 1,
      operationId,
      projectId: PROJECT_ID,
      createdAt: '2025-03-04T05:06:07.100Z',
      targets: [deleteDocTarget(serializeFileMetadata(oldFile))],
      diskOperations: [
        {
          kind: 'delete-original',
          fileId,
          path: 'files/a.txt',
          sizeBytes: oldFile.observation?.sizeBytes,
          modifiedAt: oldFile.observation?.modifiedAt,
        },
        {
          kind: 'delete-thumbnail',
          fileId,
          path: `config/thumbnails/${fileId}.png`,
        },
      ],
    });
    const opened = await ProjectFiles.open(root);
    try {
      const snapshot = await opened.read();
      assert.deepEqual(snapshot.files, []);
      assert.deepEqual(snapshot.missingIds, []);
      await assert.rejects(fs.stat(path.join(root, 'files', 'a.txt')), { code: 'ENOENT' });
      await assert.rejects(
        fs.stat(path.join(root, 'config', 'thumbnails', `${fileId}.png`)),
        { code: 'ENOENT' },
      );
      await assert.rejects(fs.stat(path.join(root, 'data', 'a.txt.json')), { code: 'ENOENT' });
      assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
    } finally {
      await opened.close();
    }
  }
});

test('恢复重放：伪造、覆盖、跨文件或指纹不符的磁盘操作保留现场并拒绝', async (t) => {
  const base = await createTempRoot(t);
  const fileA = 'cccccccc-0000-4000-8000-000000000101';
  const fileB = 'cccccccc-0000-4000-8000-000000000102';

  // 场景一：目标路径已被另一个受管文件占用，原件改名不得覆盖。
  {
    const { root, files } = await prepareClosedProject(base, 'occupied', [
      { fileId: fileA, relativePath: 'a.txt', content: 'alpha' },
      { fileId: fileB, relativePath: 'b.txt', content: 'beta' },
    ]);
    const [docA, docB] = files as [FileMetadata, FileMetadata];
    const newA: FileMetadata = { ...docA, revision: 2, relativePath: 'b.txt' };
    const recordPath = await writeRecoveryRecord(root, {
      formatVersion: 1,
      operationId: randomUUID(),
      projectId: PROJECT_ID,
      createdAt: '2025-03-04T05:06:07.100Z',
      targets: renameDocTargets(serializeFileMetadata(docA), serializeFileMetadata(newA)),
      diskOperations: [renameOriginalOperation(docA, 'b.txt')],
    });
    const error = await captureError(ProjectFiles.open(root));
    assert.equal(error.code, 'RECOVERY_CONFLICT');
    assert.equal(await fs.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'alpha');
    assert.equal(await fs.readFile(path.join(root, 'files', 'b.txt'), 'utf8'), 'beta');
    assert.equal(
      await fs.readFile(path.join(root, 'data', 'a.txt.json'), 'utf8'),
      serializeFileMetadata(docA),
    );
    assert.equal(
      await fs.readFile(path.join(root, 'data', 'b.txt.json'), 'utf8'),
      serializeFileMetadata(docB),
    );
    assert.ok(await fs.stat(recordPath));
  }

  // 场景二：记录试图把另一个受管文件的原件改名到自己的新路径。
  {
    const { root, files } = await prepareClosedProject(base, 'steal', [
      { fileId: fileA, relativePath: 'a.txt', content: 'alpha' },
      { fileId: fileB, relativePath: 'victim.txt', content: 'victim' },
    ]);
    const docA = files[0] as FileMetadata;
    const newA: FileMetadata = { ...docA, revision: 2, relativePath: 'b.txt' };
    const recordPath = await writeRecoveryRecord(root, {
      formatVersion: 1,
      operationId: randomUUID(),
      projectId: PROJECT_ID,
      createdAt: '2025-03-04T05:06:07.100Z',
      targets: renameDocTargets(serializeFileMetadata(docA), serializeFileMetadata(newA)),
      diskOperations: [
        {
          ...renameOriginalOperation(docA, 'b.txt'),
          from: 'files/victim.txt',
          to: 'files/b.txt',
        },
      ],
    });
    const error = await captureError(ProjectFiles.open(root));
    assert.equal(error.code, 'RECOVERY_INVALID');
    assert.equal(await fs.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'alpha');
    assert.equal(await fs.readFile(path.join(root, 'files', 'victim.txt'), 'utf8'), 'victim');
    await assert.rejects(fs.stat(path.join(root, 'files', 'b.txt')), { code: 'ENOENT' });
    assert.ok(await fs.stat(recordPath));
  }

  // 场景三：原件在崩溃后被外部改写，指纹不符时拒绝改名。
  {
    const { root, files } = await prepareClosedProject(base, 'fingerprint', [
      { fileId: fileA, relativePath: 'a.txt', content: 'alpha' },
    ]);
    const docA = files[0] as FileMetadata;
    const newA: FileMetadata = { ...docA, revision: 2, relativePath: 'b.txt' };
    await fs.writeFile(path.join(root, 'files', 'a.txt'), 'changed-externally');
    const recordPath = await writeRecoveryRecord(root, {
      formatVersion: 1,
      operationId: randomUUID(),
      projectId: PROJECT_ID,
      createdAt: '2025-03-04T05:06:07.100Z',
      targets: renameDocTargets(serializeFileMetadata(docA), serializeFileMetadata(newA)),
      diskOperations: [renameOriginalOperation(docA, 'b.txt')],
    });
    const error = await captureError(ProjectFiles.open(root));
    assert.equal(error.code, 'RECOVERY_CONFLICT');
    assert.equal(await fs.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'changed-externally');
    await assert.rejects(fs.stat(path.join(root, 'files', 'b.txt')), { code: 'ENOENT' });
    assert.ok(await fs.stat(recordPath));
  }

  // 场景四：离线编辑了 JSON 文档后再重放改名记录：先核对目标摘要，不先移动原件。
  {
    const { root, files } = await prepareClosedProject(base, 'offline-edit', [
      { fileId: fileA, relativePath: 'a.txt', content: 'alpha' },
    ]);
    const docA = files[0] as FileMetadata;
    const newA: FileMetadata = { ...docA, revision: 2, relativePath: 'b.txt' };
    await fs.writeFile(
      path.join(root, 'data', 'a.txt.json'),
      serializeFileMetadata({ ...docA, note: '离线编辑' }),
    );
    const recordPath = await writeRecoveryRecord(root, {
      formatVersion: 1,
      operationId: randomUUID(),
      projectId: PROJECT_ID,
      createdAt: '2025-03-04T05:06:07.100Z',
      targets: renameDocTargets(serializeFileMetadata(docA), serializeFileMetadata(newA)),
      diskOperations: [renameOriginalOperation(docA, 'b.txt')],
    });
    const error = await captureError(ProjectFiles.open(root));
    assert.equal(error.code, 'RECOVERY_CONFLICT');
    assert.equal(await fs.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'alpha');
    await assert.rejects(fs.stat(path.join(root, 'files', 'b.txt')), { code: 'ENOENT' });
    assert.ok(await fs.stat(recordPath));
  }

  // 场景五：删除记录遇到原件指纹不符与缩略图链接时都拒绝，且不产生部分删除。
  {
    const { root, files } = await prepareClosedProject(base, 'delete-conflict', [
      { fileId: fileA, relativePath: 'a.txt', content: 'alpha' },
    ]);
    const docA = files[0] as FileMetadata;
    await writeThumbnail(root, fileA, 'cache');
    const outside = path.join(base, 'delete-outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
    const thumbPath = path.join(root, 'config', 'thumbnails', `${fileA}.png`);
    await fs.rm(thumbPath);
    let linkCreated = true;
    try {
      await fs.symlink(outside, thumbPath, 'junction');
    } catch {
      linkCreated = false;
    }
    const recordPath = await writeRecoveryRecord(root, {
      formatVersion: 1,
      operationId: randomUUID(),
      projectId: PROJECT_ID,
      createdAt: '2025-03-04T05:06:07.100Z',
      targets: [deleteDocTarget(serializeFileMetadata(docA))],
      diskOperations: [
        {
          kind: 'delete-original',
          fileId: fileA,
          path: 'files/a.txt',
          sizeBytes: docA.observation?.sizeBytes,
          modifiedAt: docA.observation?.modifiedAt,
        },
        { kind: 'delete-thumbnail', fileId: fileA, path: `config/thumbnails/${fileA}.png` },
      ],
    });
    if (linkCreated) {
      const error = await captureError(ProjectFiles.open(root));
      assert.equal(error.code, 'RECOVERY_CONFLICT');
      // 缩略图链接冲突时，原件与文档都未被删除。
      assert.equal(await fs.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'alpha');
      assert.ok(await fs.stat(path.join(root, 'data', 'a.txt.json')));
      assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
      assert.ok(await fs.stat(recordPath));
      await fs.rm(thumbPath, { recursive: true, force: true });
      await writeThumbnail(root, fileA, 'cache');
    }
    // 原件被外部改写后指纹不符，同样拒绝且不删除文档与缩略图。
    await fs.writeFile(path.join(root, 'files', 'a.txt'), 'changed-externally');
    const error = await captureError(ProjectFiles.open(root));
    assert.equal(error.code, 'RECOVERY_CONFLICT');
    assert.equal(await fs.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'changed-externally');
    assert.ok(await fs.stat(path.join(root, 'data', 'a.txt.json')));
    assert.ok(await fs.stat(path.join(root, 'config', 'thumbnails', `${fileA}.png`)));
    assert.ok(await fs.stat(recordPath));
  }
});

test('恢复记录里的磁盘操作必须路径合法、同目录且与受管文件文档关联', async (t) => {
  const base = await createTempRoot(t);
  const fileId = 'cccccccc-0000-4000-8000-000000000111';
  const { root, files } = await prepareClosedProject(base, 'invalid-disk-ops', [
    { fileId, relativePath: 'a.txt', content: 'alpha' },
  ]);
  const docA = files[0] as FileMetadata;
  const oldContent = serializeFileMetadata(docA);
  const newA: FileMetadata = { ...docA, revision: 2, relativePath: 'b.txt' };
  const newContent = serializeFileMetadata(newA);
  const renameOp = renameOriginalOperation(docA, 'b.txt');
  const validRenameTargets = renameDocTargets(oldContent, newContent);
  const validDeleteTargets = [deleteDocTarget(oldContent)];

  const invalidRecords: Array<Record<string, unknown>> = [
    { targets: [{ ...validDeleteTargets[0], relativePath: `data/${fileId}.json`, oldContent: undefined }] },
    { targets: [{ ...validDeleteTargets[0], oldContent: undefined }] },
    { targets: [{ ...validRenameTargets[0], relativePath: `data/${fileId}.json` }] },
    { targets: validRenameTargets, diskOperations: {} },
    { targets: validRenameTargets, diskOperations: ['bad'] },
    {
      targets: validRenameTargets,
      diskOperations: [{ ...renameOp, from: 'files/../outside.txt' }],
    },
    {
      targets: validRenameTargets,
      diskOperations: [{ ...renameOp, to: 'config/manifest.json' }],
    },
    {
      targets: validRenameTargets,
      diskOperations: [{ ...renameOp, to: 'files/sub/b.txt' }],
    },
    {
      targets: validRenameTargets,
      diskOperations: [{ ...renameOp, fileId: 'not-a-uuid' }],
    },
    {
      targets: validRenameTargets,
      diskOperations: [{ ...renameOp, to: 'files/c.txt' }],
    },
    {
      targets: validRenameTargets,
      diskOperations: [{ ...renameOp, extra: true }],
    },
    {
      targets: validRenameTargets,
      diskOperations: [{ ...renameOp, sizeBytes: '-1' }],
    },
    {
      targets: validRenameTargets,
      diskOperations: [{ ...renameOp, modifiedAt: 'not-a-time' }],
    },
    {
      targets: validRenameTargets,
      diskOperations: [
        {
          kind: 'delete-original',
          fileId,
          path: 'files/a.txt',
          sizeBytes: docA.observation?.sizeBytes,
          modifiedAt: docA.observation?.modifiedAt,
        },
      ],
    },
    {
      targets: validDeleteTargets,
      diskOperations: [
        {
          kind: 'delete-original',
          fileId,
          path: 'files/../outside.txt',
          sizeBytes: docA.observation?.sizeBytes,
          modifiedAt: docA.observation?.modifiedAt,
        },
      ],
    },
    {
      targets: validDeleteTargets,
      diskOperations: [
        { kind: 'delete-thumbnail', fileId, path: `config/thumbnails/${fileId}.png` },
      ],
    },
    {
      targets: validDeleteTargets,
      diskOperations: [
        {
          kind: 'delete-original',
          fileId,
          path: 'files/a.txt',
          sizeBytes: docA.observation?.sizeBytes,
          modifiedAt: docA.observation?.modifiedAt,
        },
        {
          kind: 'delete-thumbnail',
          fileId,
          path: 'config/thumbnails/cccccccc-0000-4000-8000-000000000999.png',
        },
      ],
    },
    {
      targets: validDeleteTargets,
      diskOperations: [{ kind: 'delete-everything', fileId, path: 'files/a.txt' }],
    },
    {
      targets: validRenameTargets,
      diskOperations: [{ ...renameOp, sizeBytes: docA.observation?.sizeBytes, modifiedAt: docA.observation?.modifiedAt, from: 'files/a.txt', to: 'files/a.txt' }],
    },
  ];

  for (const [index, recordBody] of invalidRecords.entries()) {
    const operationId = randomUUID();
    const recordPath = await writeRecoveryRecord(root, {
      formatVersion: 1,
      operationId,
      projectId: PROJECT_ID,
      createdAt: '2025-03-04T05:06:07.100Z',
      ...recordBody,
    });
    const error = await captureError(ProjectFiles.open(root));
    assert.equal(error.code, 'RECOVERY_INVALID', `第 ${index + 1} 条非法恢复记录应被拒绝`);
    assert.ok(!error.message.includes(base));
    assert.ok(await fs.stat(recordPath), '非法恢复记录原文应保留');
    assert.equal(await fs.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'alpha');
    await fs.rm(recordPath);
  }

  // 清理后项目仍可正常打开。
  const opened = await ProjectFiles.open(root);
  assert.equal((await opened.read()).files.length, 1);
  await opened.close();
});

test('单文件快照隔离变更，纯标签提交不重新扫描无关目录', async (t) => {
  const root = path.join(await createTempRoot(t), 'project');
  const project = await ProjectFiles.initialize(root, { name: '示例项目', projectId: PROJECT_ID });
  t.after(() => project.close());
  for (const name of ['a.txt', 'b.txt']) {
    await fs.writeFile(path.join(root, 'files', name), name);
    await project.adoptFile(name, { confirm: true });
  }
  const [first, second] = project.snapshot.files;
  const single = project.snapshotForFile(first.fileId);
  assert.deepEqual(single.files, [first]);
  single.files[0].tags.push('临时');
  assert.deepEqual(project.snapshotForFile(first.fileId).files, [first]);
  await fs.rename(path.join(root, 'files', 'b.txt'), path.join(root, 'files', 'moved.txt'));
  await project.commit({ files: [{ ...first, revision: first.revision + 1, tags: ['新标签'] }] });
  assert.deepEqual(project.snapshotForFile(second.fileId).missingIds, []);
  await project.refresh();
  assert.deepEqual(project.snapshotForFile(second.fileId).missingIds, [second.fileId]);
  assert.deepEqual(project.snapshotForFile(first.fileId).missingIds, []);
});

test('终止扫描不写入；终止纳管只保留完整文档，重开后可继续', async (t) => {
  const root = path.join(await createTempRoot(t), 'project');
  const project = await ProjectFiles.initialize(root, { name: '终止测试', projectId: PROJECT_ID });
  t.after(() => project.close());
  const paths = Array.from({ length: 12 }, (_, i) => i + '.jpg');
  for (const name of paths) await fs.writeFile(path.join(root, 'files', name), 'test');
  const scan = new MaintenanceTask();
  scan.progress.stopping = true;
  await assert.rejects(project.scanCandidates(scan), /已终止/);
  assert.equal((await project.read()).files.length, 0);

  // 第一个原子替换完成后发出终止，避免按机器速度猜测等待时间。
  const task = new MaintenanceTask();
  Object.defineProperty(task.progress, 'stopping', {
    get: () => task.progress.phase === 'writing' && task.progress.done > 0,
  });
  const saved = await project.adoptFiles(paths, { confirm: true }, task);
  assert.ok(saved.length > 0 && saved.length < paths.length);
  assert.equal(task.progress.done, saved.length);
  await project.close();
  const reopened = await ProjectFiles.open(root);
  t.after(() => reopened.close());
  assert.equal((await reopened.read()).files.length, saved.length);
  const remaining = (await reopened.scanCandidates()).newPaths;
  assert.equal(remaining.length, paths.length - saved.length);
  await reopened.adoptFiles(remaining, { confirm: true }, new MaintenanceTask());
  assert.equal((await reopened.read()).files.length, paths.length);
});

test('完整原名区分扩展名，超长、临时文件名、UUID 和镜像目录冲突回退到文件标识', async (t) => {
  const root = path.join(await createTempRoot(t), 'names');
  const project = await ProjectFiles.initialize(root, { name: '命名' });
  const names = ['日落.jpg', '日落.png', 'data.json', 'README', '景'.repeat(85),
    '.tag-haven-tmp-' + randomUUID(), randomUUID(), 'folder', 'folder.json/note'];
  await fs.mkdir(path.join(root, 'files', 'folder.json'));
  for (const name of names) await fs.writeFile(path.join(root, 'files', name), 'test');
  const files = await project.adoptFiles(names, { confirm: true });
  await project.close();
  const reopened = await ProjectFiles.open(root);
  try {
    assert.equal((await reopened.read()).files.length, names.length);
    for (const [index, file] of files.entries()) {
      const stem = index === 7 ? '.tag-haven-dir-' + file.fileId
        : index >= 4 && index <= 6 ? file.fileId : file.relativePath;
      const text = await fs.readFile(path.join(root, 'data', stem + '.json'), 'utf8');
      assert.deepEqual(JSON.parse(text), file);
    }
  } finally {
    await reopened.close();
  }
});

test('普通原件不接受 UUID 命名的文档，拒绝打开且不搬移或重写', async (t) => {
  const fileId = randomUUID();
  const { root, files } = await prepareClosedProject(await createTempRoot(t), 'unsupported', [
    { fileId, relativePath: 'old.txt', content: '1' },
  ]);
  const data = path.join(root, 'data');
  const legacy = path.join(data, fileId + '.json');
  await fs.rename(path.join(data, 'old.txt.json'), legacy);
  assert.equal((await captureError(ProjectFiles.open(root))).code, 'CONFLICT');
  assert.deepEqual(await fs.readdir(data), [fileId + '.json']);
  assert.equal(await fs.readFile(legacy, 'utf8'), serializeFileMetadata(files[0]!));
});

test('具名文档改名中断后按原文校验旧身份，补完删除并保留新文档', async (t) => {
  const root = path.join(await createTempRoot(t), 'recover');
  const project = await ProjectFiles.initialize(root, { name: '恢复', projectId: PROJECT_ID });
  await fs.writeFile(path.join(root, 'files', 'a.txt'), 'hello');
  const file = await project.adoptFile('a.txt', { confirm: true });
  await project.close();
  const oldContent = serializeFileMetadata(file);
  const content = serializeFileMetadata({ ...file, revision: 2, relativePath: 'b.txt' });
  await fs.rename(path.join(root, 'files', 'a.txt'), path.join(root, 'files', 'b.txt'));
  await fs.writeFile(path.join(root, 'data', 'b.txt.json'), content);
  await writeRecoveryRecord(root, {
    formatVersion: 1, operationId: randomUUID(), projectId: PROJECT_ID,
    createdAt: '2025-03-04T05:06:07.100Z',
    targets: [
      { relativePath: 'data/b.txt.json', oldSha256: null, newSha256: sha256(content), content },
      { relativePath: 'data/a.txt.json', oldSha256: sha256(oldContent), newSha256: null, content: null, oldContent },
    ],
    diskOperations: [renameOriginalOperation(file, 'b.txt')],
  });
  const reopened = await ProjectFiles.open(root);
  try {
    assert.deepEqual(await fs.readdir(path.join(root, 'data')), ['b.txt.json']);
    assert.equal((await reopened.read()).files[0]?.fileId, file.fileId);
  } finally {
    await reopened.close();
  }
});

test('改名目标已有未知 JSON 时拒绝覆盖并保留原件与旧文档', async (t) => {
  const root = path.join(await createTempRoot(t), 'conflict');
  const project = await ProjectFiles.initialize(root, { name: '冲突' });
  try {
    const original = path.join(root, 'files', 'a.txt');
    const occupied = path.join(root, 'data', 'b.txt.json');
    await fs.writeFile(original, 'hello');
    const file = await project.adoptFile('a.txt', { confirm: true });
    await fs.writeFile(occupied, '未知内容');
    const error = await captureError(project.renameFile(file.fileId, 'b.txt', { expectedRevision: 1 }));
    assert.equal(error.code, 'CONFLICT');
    assert.equal(await fs.readFile(original, 'utf8'), 'hello');
    assert.equal(await fs.readFile(occupied, 'utf8'), '未知内容');
    assert.equal(await fs.readFile(path.join(root, 'data', 'a.txt.json'), 'utf8'), serializeFileMetadata(file));
    assert.deepEqual(await fs.readdir(path.join(root, 'config', 'recovery')), []);
  } finally {
    await project.close();
  }
});
