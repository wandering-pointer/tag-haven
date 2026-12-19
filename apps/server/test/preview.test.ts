import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_PREVIEW_MAX_BYTES,
  MAX_PREVIEW_MAX_BYTES,
  PreviewError,
  previewTextFile,
} from '../src/services/preview.js';
import type { PreviewRequest, TextPreview } from '../src/services/preview.js';
import {
  METADATA_FORMAT_VERSION,
  parseFileMetadata,
  parseProjectManifest,
  type FileMetadata,
  type ProjectManifest,
} from '../src/lib/metadata.js';
import type { ProjectSnapshot } from '../src/repositories/project-files.js';

/** 工作区根目录，测试临时数据统一放在 .temp 下。 */
const WORKSPACE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** 项目根下原件的固定子目录名。 */
const FILES_DIRECTORY = 'files';

/** 测试用项目标识 A。 */
const PROJECT_A = '11111111-1111-4111-8111-111111111111';

/** 测试用项目标识 B。 */
const PROJECT_B = '22222222-2222-4222-8222-222222222222';

/** 测试用文件标识。 */
const FILE_A1 = 'cccccccc-0000-4000-8000-000000000001';

/** 测试用文件标识 2。 */
const FILE_A2 = 'cccccccc-0000-4000-8000-000000000002';

/** 规范的 UTC 时间。 */
const TIME_TEXT = '2025-01-02T03:04:05.000Z';

/** 在 .temp 下创建隔离的项目根，测试结束后删除。 */
async function createSandbox(t: {
  after: (fn: () => Promise<void> | void) => void;
}): Promise<{ projectRoot: string; outsideRoot: string }> {
  const tempBase = path.join(WORKSPACE_ROOT, '.temp');
  await fs.mkdir(tempBase, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(tempBase, 'preview-test-'));
  const outsideRoot = await fs.mkdtemp(path.join(tempBase, 'preview-outside-'));
  t.after(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
    await fs.rm(outsideRoot, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(projectRoot, FILES_DIRECTORY));
  return { projectRoot, outsideRoot };
}

/** 构造一份合法的项目清单，项目标识与名称可覆盖。 */
function createManifest(overrides: Partial<ProjectManifest> = {}): ProjectManifest {
  return parseProjectManifest({
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_A,
    revision: 1,
    createdAt: TIME_TEXT,
    updatedAt: TIME_TEXT,
    name: '预览测试项目',
    tags: [],
    groups: [],
    ...overrides,
  });
}

/** 构造一份合法的逐文件元数据。 */
function createMetadata(overrides: Partial<FileMetadata> = {}): FileMetadata {
  return parseFileMetadata({
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_A,
    revision: 1,
    createdAt: TIME_TEXT,
    updatedAt: TIME_TEXT,
    fileId: FILE_A1,
    relativePath: 'docs/readme.md',
    tags: [],
    ...overrides,
  });
}

/** 构造一份项目快照。 */
function createSnapshot(
  files: FileMetadata[],
  options: { manifest?: ProjectManifest; missingIds?: string[] } = {},
): ProjectSnapshot {
  return {
    manifest: options.manifest ?? createManifest(),
    files,
    missingIds: options.missingIds ?? [],
  };
}

/** 在项目根的原件目录写入一个文件（自动创建父目录）。 */
async function writeOriginal(projectRoot: string, relativePath: string, content: string | Buffer): Promise<void> {
  const target = path.join(projectRoot, ...`${FILES_DIRECTORY}/${relativePath}`.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

/** 调用预览并断言抛出指定错误码的 PreviewError，返回该错误。 */
async function capturePreviewError(
  request: PreviewRequest,
  code: string,
  statusCode: number,
): Promise<PreviewError> {
  let caught: unknown;
  try {
    await previewTextFile(request);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof PreviewError, `应当抛出 PreviewError（期望 ${code}）`);
  assert.equal(caught.code, code);
  assert.equal(caught.statusCode, statusCode);
  assert.equal(caught.name, 'PreviewError');
  return caught;
}

/** 构造默认请求：使用项目 A 快照与文件 A1。 */
function createRequest(
  projectRoot: string,
  fileId: string = FILE_A1,
  overrides: Partial<PreviewRequest> = {},
): PreviewRequest {
  return {
    root: projectRoot,
    projectId: PROJECT_A,
    snapshot: createSnapshot([createMetadata({ fileId })]),
    fileId,
    ...overrides,
  };
}

/** 尝试创建目录链接（Windows 用 junction，其他平台用 dir 符号链接）；环境不支持时返回 false。 */
async function createDirectoryLink(target: string, linkPath: string): Promise<boolean> {
  try {
    await fs.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

test('纯文本文件原样返回，截断标记为 false，默认上限为 256 KiB', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', '# 标题\n正文');
  const preview = await previewTextFile(createRequest(projectRoot));
  assert.equal(preview.fileId, FILE_A1);
  assert.equal(preview.relativePath, 'docs/readme.md');
  assert.equal(preview.text, '# 标题\n正文');
  assert.equal(preview.truncated, false);
  assert.equal(preview.maxBytes, DEFAULT_PREVIEW_MAX_BYTES);
  assert.equal(DEFAULT_PREVIEW_MAX_BYTES, 256 * 1024);
});

test('空文件返回空文本且未截断', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', '');
  const preview = await previewTextFile(createRequest(projectRoot));
  assert.equal(preview.text, '');
  assert.equal(preview.truncated, false);
});

test('UTF-8 BOM 被去掉，换行与空白原样保留', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const content = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a\r\nb  ')]);
  await writeOriginal(projectRoot, 'docs/readme.md', content);
  const preview = await previewTextFile(createRequest(projectRoot));
  assert.equal(preview.text, 'a\r\nb  ');
});

test('正好等于字节上限时不截断，超过一个字节时截断并保留前 maxBytes 字节', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const content = 'abcdef';
  await writeOriginal(projectRoot, 'docs/readme.md', content);
  const exact = await previewTextFile(createRequest(projectRoot, FILE_A1, { maxBytes: 6 }));
  assert.equal(exact.text, content);
  assert.equal(exact.truncated, false);
  assert.equal(exact.maxBytes, 6);

  const cut = await previewTextFile(createRequest(projectRoot, FILE_A1, { maxBytes: 4 }));
  assert.equal(cut.text, 'abcd');
  assert.equal(cut.truncated, true);
});

test('截断落在多字节字符中间时丢弃不完整尾字符，不判成二进制内容', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'abc中文');
  const byteLength = Buffer.byteLength('abc中文', 'utf8');
  assert.equal(byteLength, 9);

  const cutInside = await previewTextFile(createRequest(projectRoot, FILE_A1, { maxBytes: 4 }));
  assert.equal(cutInside.text, 'abc');
  assert.equal(cutInside.truncated, true);

  const cutAtCharBoundary = await previewTextFile(createRequest(projectRoot, FILE_A1, { maxBytes: 6 }));
  assert.equal(cutAtCharBoundary.text, 'abc中');
  assert.equal(cutAtCharBoundary.truncated, true);

  const full = await previewTextFile(createRequest(projectRoot, FILE_A1, { maxBytes: 9 }));
  assert.equal(full.text, 'abc中文');
  assert.equal(full.truncated, false);
});

test('maxBytes 为最大允许值时仍可正常读取', async (t) => {
  const { projectRoot } = await createSandbox(t);
  assert.equal(MAX_PREVIEW_MAX_BYTES, 1024 * 1024, '文本上限保持 1 MiB');
  await writeOriginal(projectRoot, 'docs/readme.md', 'hello');
  const preview = await previewTextFile(
    createRequest(projectRoot, FILE_A1, { maxBytes: MAX_PREVIEW_MAX_BYTES }),
  );
  assert.equal(preview.maxBytes, MAX_PREVIEW_MAX_BYTES);
  assert.equal(preview.text, 'hello');
});

test('含 NUL 字节的内容被当作二进制拒绝', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', Buffer.from([0x61, 0x00, 0x62]));
  await capturePreviewError(createRequest(projectRoot), 'BINARY_CONTENT', 415);
});

test('非法 UTF-8 字节序列被当作二进制拒绝', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', Buffer.from([0x61, 0xc3, 0x28]));
  await capturePreviewError(createRequest(projectRoot), 'BINARY_CONTENT', 415);
  await writeOriginal(projectRoot, 'docs/readme.md', Buffer.from([0xff, 0xfe]));
  await capturePreviewError(createRequest(projectRoot), 'BINARY_CONTENT', 415);
});

test('未截断时末尾不完整的 UTF-8 序列被拒绝，截断时仅丢弃被切断的尾部', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', Buffer.from([0x61, 0xe4, 0xb8]));
  // 文件只有 3 字节且未截断：残缺的多字节序列不是有效文本。
  await capturePreviewError(createRequest(projectRoot, FILE_A1, { maxBytes: 10 }), 'BINARY_CONTENT', 415);
  // 截断时该序列只是被上限切断，只返回完整字符「a」。
  const preview = await previewTextFile(createRequest(projectRoot, FILE_A1, { maxBytes: 1 }));
  assert.equal(preview.text, 'a');
  assert.equal(preview.truncated, true);
});

test('请求上限非法时返回 INVALID_INPUT', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'hello');
  for (const maxBytes of [0, -1, 1.5, Number.NaN, MAX_PREVIEW_MAX_BYTES + 1]) {
    const error = await capturePreviewError(
      createRequest(projectRoot, FILE_A1, { maxBytes }),
      'INVALID_INPUT',
      400,
    );
    assert.ok(!error.message.includes(projectRoot));
    assert.match(error.message, new RegExp(String(MAX_PREVIEW_MAX_BYTES)));
  }
});

test('快照中没有该文件标识或标记为缺失时返回 FILE_NOT_FOUND', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'hello');
  await capturePreviewError(
    {
      ...createRequest(projectRoot),
      snapshot: createSnapshot([createMetadata({ fileId: FILE_A2 })]),
    },
    'FILE_NOT_FOUND',
    404,
  );
  await capturePreviewError(
    {
      ...createRequest(projectRoot),
      snapshot: createSnapshot([createMetadata()], { missingIds: [FILE_A1] }),
    },
    'FILE_NOT_FOUND',
    404,
  );
});

test('元数据存在但磁盘原件缺失时返回 FILE_NOT_FOUND，且不泄露绝对路径', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const error = await capturePreviewError(createRequest(projectRoot), 'FILE_NOT_FOUND', 404);
  assert.ok(!error.message.includes(projectRoot));
  assert.ok(!error.message.includes(path.sep));
});

test('请求项目与清单不一致时返回 PROJECT_MISMATCH', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'hello');
  await capturePreviewError(
    createRequest(projectRoot, FILE_A1, {
      snapshot: createSnapshot([createMetadata()], { manifest: createManifest({ projectId: PROJECT_B }) }),
    }),
    'PROJECT_MISMATCH',
    409,
  );
});

test('目标文件元数据属于其他项目时返回 PROJECT_MISMATCH', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'hello');
  await capturePreviewError(
    createRequest(projectRoot, FILE_A1, {
      snapshot: createSnapshot([createMetadata({ projectId: PROJECT_B })]),
    }),
    'PROJECT_MISMATCH',
    409,
  );
});

test('请求项目与清单不一致的检查优先于文件缺失检查', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await capturePreviewError(
    createRequest(projectRoot, FILE_A1, {
      snapshot: createSnapshot([], { manifest: createManifest({ projectId: PROJECT_B }) }),
    }),
    'PROJECT_MISMATCH',
    409,
  );
});

test('重复文件标识的快照被拒绝为 INVALID_INPUT', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'hello');
  await capturePreviewError(
    createRequest(projectRoot, FILE_A1, {
      snapshot: createSnapshot([createMetadata(), createMetadata()]),
    }),
    'INVALID_INPUT',
    400,
  );
});

test('非法相对路径（上跳、绝对路径、反斜杠、冒号）返回 UNSAFE_PATH', async (t) => {
  const { projectRoot } = await createSandbox(t);
  for (const relativePath of ['../secret.txt', '/etc/passwd', 'docs\\a.txt', 'C:/a.txt', 'docs//a.txt']) {
    const snapshot = {
      ...createSnapshot([]),
      files: [
        {
          ...createMetadata(),
          relativePath,
        },
      ],
    };
    await capturePreviewError(
      { root: projectRoot, projectId: PROJECT_A, snapshot, fileId: FILE_A1 },
      'UNSAFE_PATH',
      400,
    );
  }
});

test('文件位置是目录而非普通文件时返回 UNSAFE_FILE', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await fs.mkdir(path.join(projectRoot, FILES_DIRECTORY, 'docs', 'readme.md'), { recursive: true });
  await capturePreviewError(createRequest(projectRoot), 'UNSAFE_FILE', 409);
});

test('路径中间层不是目录时返回 UNSAFE_FILE', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'x');
  const snapshot = createSnapshot([createMetadata({ relativePath: 'docs/readme.md/inner.txt' })]);
  await capturePreviewError(
    { root: projectRoot, projectId: PROJECT_A, snapshot, fileId: FILE_A1 },
    'UNSAFE_FILE',
    409,
  );
});

test('原件目录中指向外部的目录链接被拒绝，不能读到链接另一侧的文件', async (t) => {
  const { projectRoot, outsideRoot } = await createSandbox(t);
  await fs.writeFile(path.join(outsideRoot, 'secret.txt'), '机密内容');
  const linkCreated = await createDirectoryLink(outsideRoot, path.join(projectRoot, FILES_DIRECTORY, 'linked'));
  if (!linkCreated) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  const snapshot = createSnapshot([createMetadata({ relativePath: 'linked/secret.txt' })]);
  await capturePreviewError(
    { root: projectRoot, projectId: PROJECT_A, snapshot, fileId: FILE_A1 },
    'UNSAFE_FILE',
    409,
  );
});

test('项目根是链接时返回 INVALID_INPUT', async (t) => {
  const { projectRoot, outsideRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'hello');
  const linkedRoot = path.join(outsideRoot, 'project-link');
  const linkCreated = await createDirectoryLink(projectRoot, linkedRoot);
  if (!linkCreated) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  await capturePreviewError(
    { ...createRequest(projectRoot), root: linkedRoot },
    'INVALID_INPUT',
    400,
  );
});

test('项目根非法（相对路径、不存在、文件、空串）返回 INVALID_INPUT', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'hello');
  const fileAsRoot = path.join(projectRoot, FILES_DIRECTORY, 'docs', 'readme.md');
  for (const root of ['relative/path', path.join(projectRoot, 'missing-root'), fileAsRoot, '', '   ']) {
    await capturePreviewError(
      { ...createRequest(projectRoot), root },
      'INVALID_INPUT',
      400,
    );
  }
});

test('快照或请求结构非法时返回 INVALID_INPUT', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', 'hello');
  for (const snapshot of [
    { manifest: {}, files: [], missingIds: [] },
    { manifest: createManifest(), files: 'not-array', missingIds: [] },
    { manifest: createManifest(), files: [], missingIds: 'not-array' },
  ]) {
    await capturePreviewError(
      {
        root: projectRoot,
        projectId: PROJECT_A,
        snapshot: snapshot as unknown as ProjectSnapshot,
        fileId: FILE_A1,
      },
      'INVALID_INPUT',
      400,
    );
  }
  await capturePreviewError(
    createRequest(projectRoot, FILE_A1, { fileId: '' }),
    'INVALID_INPUT',
    400,
  );
  await capturePreviewError(
    createRequest(projectRoot, FILE_A1, { projectId: '' }),
    'INVALID_INPUT',
    400,
  );
  await capturePreviewError(
    null as unknown as PreviewRequest,
    'INVALID_INPUT',
    400,
  );
});

test('嵌套目录与中文文件名可正常预览', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, '项目文档/报告.md', '季度报告内容');
  const snapshot = createSnapshot([createMetadata({ relativePath: '项目文档/报告.md' })]);
  const preview = await previewTextFile({
    root: projectRoot,
    projectId: PROJECT_A,
    snapshot,
    fileId: FILE_A1,
  });
  assert.equal(preview.relativePath, '项目文档/报告.md');
  assert.equal(preview.text, '季度报告内容');
});

test('只读预览不修改快照与磁盘文件', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const content = '保持不变';
  await writeOriginal(projectRoot, 'docs/readme.md', content);
  const snapshot = createSnapshot([createMetadata()]);
  const before = JSON.stringify(snapshot);
  const preview = await previewTextFile({
    root: projectRoot,
    projectId: PROJECT_A,
    snapshot,
    fileId: FILE_A1,
  });
  assert.equal(preview.text, content);
  assert.equal(JSON.stringify(snapshot), before);
  const diskAfter = await fs.readFile(path.join(projectRoot, FILES_DIRECTORY, 'docs', 'readme.md'), 'utf8');
  assert.equal(diskAfter, content);
});

test('返回值不包含未请求的其他字段，文本保持字符串', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'docs/readme.md', '<script>alert(1)</script>');
  const preview: TextPreview = await previewTextFile(createRequest(projectRoot));
  assert.deepEqual(Object.keys(preview).sort(), [
    'fileId',
    'maxBytes',
    'relativePath',
    'text',
    'truncated',
  ]);
  // 服务层不做渲染或清理，前端负责按纯文本展示与 Markdown 清理。
  assert.equal(preview.text, '<script>alert(1)</script>');
});
