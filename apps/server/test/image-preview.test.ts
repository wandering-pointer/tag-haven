import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_IMAGE_PREVIEW_MAX_BYTES,
  MAX_IMAGE_PREVIEW_MAX_BYTES,
  MAX_PREVIEW_MAX_BYTES,
  PreviewError,
  previewImageFile,
  previewTextFile,
} from '../src/services/preview.js';
import type { PreviewRequest } from '../src/services/preview.js';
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

/** 规范的 UTC 时间。 */
const TIME_TEXT = '2025-01-02T03:04:05.000Z';

/** 构造一张最小 PNG 的文件头与结尾（仅用于文件头识别测试，不是完整可解码图片）。 */
function pngBytes(extra: number[] = []): Buffer {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...extra]);
}

/** 构造 JPEG 文件头字节。 */
function jpegBytes(extra: number[] = []): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...extra]);
}

/** 构造 GIF 文件头字节；`version` 为 '87a' 或 '89a'。 */
function gifBytes(version: '87a' | '89a'): Buffer {
  return Buffer.concat([Buffer.from(`GIF${version}`, 'ascii'), Buffer.from([0x01, 0x00, 0x01, 0x00])]);
}

/** 构造 WebP 文件头字节：RIFF + 4 字节长度 + WEBP。 */
function webpBytes(extra: number[] = []): Buffer {
  return Buffer.from([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, ...extra]);
}

/** 在 .temp 下创建隔离的项目根，测试结束后删除。 */
async function createSandbox(t: {
  after: (fn: () => Promise<void> | void) => void;
}): Promise<{ projectRoot: string; outsideRoot: string }> {
  const tempBase = path.join(WORKSPACE_ROOT, '.temp');
  await fs.mkdir(tempBase, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(tempBase, 'image-preview-test-'));
  const outsideRoot = await fs.mkdtemp(path.join(tempBase, 'image-preview-outside-'));
  t.after(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
    await fs.rm(outsideRoot, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(projectRoot, FILES_DIRECTORY));
  return { projectRoot, outsideRoot };
}

/** 构造一份合法的项目清单。 */
function createManifest(overrides: Partial<ProjectManifest> = {}): ProjectManifest {
  return parseProjectManifest({
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_A,
    revision: 1,
    createdAt: TIME_TEXT,
    updatedAt: TIME_TEXT,
    name: '图片预览测试项目',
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
    relativePath: 'images/photo.png',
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

/** 构造默认请求：使用项目 A 快照与文件 A1，路径为 `relativePath`。 */
function createRequest(
  projectRoot: string,
  relativePath = 'images/photo.png',
  overrides: Partial<PreviewRequest> = {},
): PreviewRequest {
  return {
    root: projectRoot,
    projectId: PROJECT_A,
    snapshot: createSnapshot([createMetadata({ relativePath })]),
    fileId: FILE_A1,
    ...overrides,
  };
}

/** 调用图片预览并断言抛出指定错误码的 PreviewError，返回该错误。 */
async function capturePreviewError(
  request: PreviewRequest,
  code: string,
  statusCode: number,
): Promise<PreviewError> {
  let caught: unknown;
  try {
    await previewImageFile(request);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof PreviewError, `应当抛出 PreviewError（期望 ${code}）`);
  assert.equal(caught.code, code);
  assert.equal(caught.statusCode, statusCode);
  assert.equal(caught.name, 'PreviewError');
  return caught;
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

test('PNG 按文件头识别为 image/png，字节原样返回', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const bytes = pngBytes([0x0d, 0x0a, 0x1a]);
  await writeOriginal(projectRoot, 'images/photo.png', bytes);
  const preview = await previewImageFile(createRequest(projectRoot));
  assert.equal(preview.contentType, 'image/png');
  assert.ok(Buffer.isBuffer(preview.bytes));
  assert.deepEqual(preview.bytes, bytes);
});

test('JPEG 按文件头识别为 image/jpeg', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const bytes = jpegBytes([0x00, 0x10]);
  await writeOriginal(projectRoot, 'images/photo.jpg', bytes);
  const preview = await previewImageFile(createRequest(projectRoot, 'images/photo.jpg'));
  assert.equal(preview.contentType, 'image/jpeg');
  assert.deepEqual(preview.bytes, bytes);
});

test('GIF87a 与 GIF89a 都识别为 image/gif', async (t) => {
  const { projectRoot } = await createSandbox(t);
  for (const version of ['87a', '89a'] as const) {
    const bytes = gifBytes(version);
    await writeOriginal(projectRoot, 'images/anim.gif', bytes);
    const preview = await previewImageFile(createRequest(projectRoot, 'images/anim.gif'));
    assert.equal(preview.contentType, 'image/gif');
    assert.deepEqual(preview.bytes, bytes);
  }
});

test('WebP 按 RIFF 与 WEBP 文件头识别为 image/webp', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const bytes = webpBytes([0x56, 0x50, 0x38]);
  await writeOriginal(projectRoot, 'images/pic.webp', bytes);
  const preview = await previewImageFile(createRequest(projectRoot, 'images/pic.webp'));
  assert.equal(preview.contentType, 'image/webp');
  assert.deepEqual(preview.bytes, bytes);
});

test('MIME 由内容决定，不看扩展名；PNG 内容的 .svg 文件名按 PNG 返回', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const bytes = pngBytes();
  await writeOriginal(projectRoot, 'images/renamed.svg', bytes);
  const preview = await previewImageFile(createRequest(projectRoot, 'images/renamed.svg'));
  assert.equal(preview.contentType, 'image/png');
  assert.deepEqual(preview.bytes, bytes);
});

test('SVG 与 HTML 等活动内容即使扩展名是图片也拒绝', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  await writeOriginal(projectRoot, 'images/evil.png', svg);
  await capturePreviewError(createRequest(projectRoot, 'images/evil.png'), 'UNSUPPORTED_IMAGE', 415);
  await writeOriginal(projectRoot, 'images/page.svg', '<!DOCTYPE html><html></html>');
  await capturePreviewError(createRequest(projectRoot, 'images/page.svg'), 'UNSUPPORTED_IMAGE', 415);
});

test('纯文本与未知二进制不被当作图片返回', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'images/notes.txt', 'hello');
  await capturePreviewError(createRequest(projectRoot, 'images/notes.txt'), 'UNSUPPORTED_IMAGE', 415);
  await writeOriginal(projectRoot, 'images/unknown.bin', Buffer.from([0x42, 0x4d, 0x00, 0x01]));
  await capturePreviewError(createRequest(projectRoot, 'images/unknown.bin'), 'UNSUPPORTED_IMAGE', 415);
  // 只有 PNG 签名的一部分同样不识别。
  await writeOriginal(projectRoot, 'images/partial.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await capturePreviewError(createRequest(projectRoot, 'images/partial.png'), 'UNSUPPORTED_IMAGE', 415);
});

test('图片默认上限为 32 MiB，正好等于上限时完整返回，文本上限保持 1 MiB', async (t) => {
  const { projectRoot } = await createSandbox(t);
  assert.equal(MAX_PREVIEW_MAX_BYTES, 1024 * 1024, '文本上限保持 1 MiB');
  assert.equal(MAX_IMAGE_PREVIEW_MAX_BYTES, 32 * 1024 * 1024);
  assert.equal(DEFAULT_IMAGE_PREVIEW_MAX_BYTES, MAX_IMAGE_PREVIEW_MAX_BYTES);
  const header = pngBytes();
  const bytes = Buffer.concat([header, Buffer.alloc(DEFAULT_IMAGE_PREVIEW_MAX_BYTES - header.length, 0x41)]);
  await writeOriginal(projectRoot, 'images/big.png', bytes);
  const preview = await previewImageFile(createRequest(projectRoot, 'images/big.png'));
  assert.equal(preview.contentType, 'image/png');
  assert.equal(preview.bytes.length, DEFAULT_IMAGE_PREVIEW_MAX_BYTES);
});

test('超过文本上限但未超过图片上限的图片完整返回', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const header = pngBytes();
  const size = MAX_PREVIEW_MAX_BYTES + 1024;
  const bytes = Buffer.concat([header, Buffer.alloc(size - header.length, 0x41)]);
  await writeOriginal(projectRoot, 'images/large.png', bytes);
  const preview = await previewImageFile(createRequest(projectRoot, 'images/large.png'));
  assert.equal(preview.contentType, 'image/png');
  assert.equal(preview.bytes.length, size);
});

test('图片超过字节上限时拒绝，不截断返回', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const bytes = pngBytes([0x41, 0x42, 0x43]);
  await writeOriginal(projectRoot, 'images/big.png', bytes);
  // 自定义上限小于文件大小。
  await capturePreviewError(
    createRequest(projectRoot, 'images/big.png', { maxBytes: bytes.length - 1 }),
    'IMAGE_TOO_LARGE',
    413,
  );
  // 上限非法（0、非整数、越界）仍按参数错误处理。
  for (const maxBytes of [0, 1.5, MAX_IMAGE_PREVIEW_MAX_BYTES + 1]) {
    await capturePreviewError(
      createRequest(projectRoot, 'images/big.png', { maxBytes }),
      'INVALID_INPUT',
      400,
    );
  }
});

test('超过默认上限的图片同样被拒绝', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const header = pngBytes();
  const bytes = Buffer.concat([header, Buffer.alloc(DEFAULT_IMAGE_PREVIEW_MAX_BYTES - header.length + 1, 0x41)]);
  await writeOriginal(projectRoot, 'images/huge.png', bytes);
  const error = await capturePreviewError(
    createRequest(projectRoot, 'images/huge.png'),
    'IMAGE_TOO_LARGE',
    413,
  );
  assert.ok(!error.message.includes(projectRoot));
});

test('快照中没有该文件标识或标记为缺失时返回 FILE_NOT_FOUND', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'images/photo.png', pngBytes());
  await capturePreviewError(
    {
      ...createRequest(projectRoot),
      snapshot: createSnapshot([createMetadata({ fileId: 'ffffffff-0000-4000-8000-000000000001' })]),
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

test('元数据存在但磁盘原件缺失时返回 FILE_NOT_FOUND，不泄露绝对路径', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const error = await capturePreviewError(createRequest(projectRoot), 'FILE_NOT_FOUND', 404);
  assert.ok(!error.message.includes(projectRoot));
});

test('请求项目与清单不一致时返回 PROJECT_MISMATCH', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'images/photo.png', pngBytes());
  await capturePreviewError(
    createRequest(projectRoot, 'images/photo.png', {
      snapshot: createSnapshot([createMetadata()], {
        manifest: createManifest({ projectId: PROJECT_B }),
      }),
    }),
    'PROJECT_MISMATCH',
    409,
  );
});

test('目标文件元数据属于其他项目时返回 PROJECT_MISMATCH', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'images/photo.png', pngBytes());
  await capturePreviewError(
    createRequest(projectRoot, 'images/photo.png', {
      snapshot: createSnapshot([createMetadata({ projectId: PROJECT_B })]),
    }),
    'PROJECT_MISMATCH',
    409,
  );
});

test('请求项目与清单不一致优先于文件缺失', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await capturePreviewError(
    createRequest(projectRoot, 'images/photo.png', {
      snapshot: createSnapshot([], { manifest: createManifest({ projectId: PROJECT_B }) }),
    }),
    'PROJECT_MISMATCH',
    409,
  );
});

test('非法相对路径返回 UNSAFE_PATH，不使用客户端任意路径', async (t) => {
  const { projectRoot, outsideRoot } = await createSandbox(t);
  const outsideImage = path.join(outsideRoot, 'outside.png');
  await fs.writeFile(outsideImage, pngBytes());
  for (const relativePath of [
    '../outside.png',
    outsideImage,
    'images\\photo.png',
    'C:/images/photo.png',
    'images//photo.png',
  ]) {
    const snapshot = {
      ...createSnapshot([]),
      files: [{ ...createMetadata(), relativePath }],
    };
    await capturePreviewError(
      { root: projectRoot, projectId: PROJECT_A, snapshot, fileId: FILE_A1 },
      'UNSAFE_PATH',
      400,
    );
  }
});

test('路径位置是目录或中间层不是目录时返回 UNSAFE_FILE', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await fs.mkdir(path.join(projectRoot, FILES_DIRECTORY, 'images', 'photo.png'), { recursive: true });
  await capturePreviewError(createRequest(projectRoot), 'UNSAFE_FILE', 409);

  await writeOriginal(projectRoot, 'images/real.png', pngBytes());
  const nested = createSnapshot([createMetadata({ relativePath: 'images/real.png/inner.png' })]);
  await capturePreviewError(
    { root: projectRoot, projectId: PROJECT_A, snapshot: nested, fileId: FILE_A1 },
    'UNSAFE_FILE',
    409,
  );
});

test('原件目录中的目录链接被拒绝，不能读取链接另一侧的图片', async (t) => {
  const { projectRoot, outsideRoot } = await createSandbox(t);
  await fs.writeFile(path.join(outsideRoot, 'outside.png'), pngBytes());
  const linkCreated = await createDirectoryLink(
    outsideRoot,
    path.join(projectRoot, FILES_DIRECTORY, 'linked'),
  );
  if (!linkCreated) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  const snapshot = createSnapshot([createMetadata({ relativePath: 'linked/outside.png' })]);
  await capturePreviewError(
    { root: projectRoot, projectId: PROJECT_A, snapshot, fileId: FILE_A1 },
    'UNSAFE_FILE',
    409,
  );
});

test('项目根是链接或非法时返回 INVALID_INPUT', async (t) => {
  const { projectRoot, outsideRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'images/photo.png', pngBytes());
  const linkedRoot = path.join(outsideRoot, 'project-link');
  const linkCreated = await createDirectoryLink(projectRoot, linkedRoot);
  if (linkCreated) {
    await capturePreviewError(
      { ...createRequest(projectRoot), root: linkedRoot },
      'INVALID_INPUT',
      400,
    );
  }
  for (const root of ['relative/path', path.join(projectRoot, 'missing-root'), '']) {
    await capturePreviewError({ ...createRequest(projectRoot), root }, 'INVALID_INPUT', 400);
  }
});

test('请求与快照结构非法时返回 INVALID_INPUT', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'images/photo.png', pngBytes());
  await capturePreviewError(
    createRequest(projectRoot, 'images/photo.png', { fileId: '' }),
    'INVALID_INPUT',
    400,
  );
  await capturePreviewError(
    createRequest(projectRoot, 'images/photo.png', {
      snapshot: { manifest: createManifest(), files: 'bad', missingIds: [] } as unknown as ProjectSnapshot,
    }),
    'INVALID_INPUT',
    400,
  );
  await capturePreviewError(
    createRequest(projectRoot, 'images/photo.png', {
      snapshot: createSnapshot([createMetadata(), createMetadata()]),
    }),
    'INVALID_INPUT',
    400,
  );
  await capturePreviewError(null as unknown as PreviewRequest, 'INVALID_INPUT', 400);
});

test('文本预览行为不受图片改造影响：同一份图片文件作为文本返回二进制错误', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, 'images/photo.png', Buffer.from([0x61, 0x00, 0x62]));
  await previewImageFile(createRequest(projectRoot)).then(
    () => assert.fail('含 NUL 的内容不应被识别为图片'),
    (error: unknown) => {
      assert.ok(error instanceof PreviewError);
      assert.equal(error.code, 'UNSUPPORTED_IMAGE');
    },
  );
  await previewTextFile(createRequest(projectRoot)).then(
    () => assert.fail('含 NUL 的内容不应作为文本返回'),
    (error: unknown) => {
      assert.ok(error instanceof PreviewError);
      assert.equal(error.code, 'BINARY_CONTENT');
    },
  );
});

test('嵌套目录图片可读取，文本预览读取文本不受影响', async (t) => {
  const { projectRoot } = await createSandbox(t);
  await writeOriginal(projectRoot, '相册/截图.png', pngBytes());
  const imageRequest = createRequest(projectRoot, '相册/截图.png');
  const preview = await previewImageFile(imageRequest);
  assert.equal(preview.contentType, 'image/png');
  // 文本预览对同一 PNG 内容返回文本或二进制拒绝均可，但不应抛非 PreviewError。
  await previewTextFile(imageRequest).catch((error: unknown) => {
    assert.ok(error instanceof PreviewError);
  });

  await writeOriginal(projectRoot, 'docs/readme.md', '# 标题');
  const textRequest = createRequest(projectRoot, 'docs/readme.md');
  const textPreview = await previewTextFile(textRequest);
  assert.equal(textPreview.text, '# 标题');
  await capturePreviewError(textRequest, 'UNSUPPORTED_IMAGE', 415);
});

test('图片读取只读，不修改快照与磁盘文件', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const bytes = pngBytes([0x01, 0x02]);
  await writeOriginal(projectRoot, 'images/photo.png', bytes);
  const snapshot = createSnapshot([createMetadata()]);
  const before = JSON.stringify(snapshot);
  const preview = await previewImageFile({
    root: projectRoot,
    projectId: PROJECT_A,
    snapshot,
    fileId: FILE_A1,
  });
  assert.deepEqual(preview.bytes, bytes);
  assert.equal(JSON.stringify(snapshot), before);
  const diskAfter = await fs.readFile(path.join(projectRoot, FILES_DIRECTORY, 'images', 'photo.png'));
  assert.deepEqual(diskAfter, bytes);
});

/** 构造带完整文件头与已知 DIB 头长度的最小 BMP 字节。 */
function bmpBytes(): Buffer {
  const bytes = Buffer.alloc(26);
  bytes.write('BM', 0, 'latin1');
  bytes.writeUInt32LE(26, 2);
  bytes.writeUInt32LE(40, 14);
  return bytes;
}

/** 构造 ftyp 主品牌为 avif 的最小 AVIF 容器头。 */
function avifBytes(): Buffer {
  const bytes = Buffer.alloc(20);
  bytes.writeUInt32BE(20, 0);
  bytes.write('ftyp', 4, 'latin1');
  bytes.write('avif', 8, 'latin1');
  bytes.write('mif1', 16, 'latin1');
  return bytes;
}

/** 构造带一个目录项头的 ICO 字节。 */
function icoBytes(): Buffer {
  const bytes = Buffer.alloc(6 + 16);
  bytes.writeUInt16LE(0, 0);
  bytes.writeUInt16LE(1, 2);
  bytes.writeUInt16LE(1, 4);
  return bytes;
}

test('JFIF/JPE 扩展名的 JPEG 内容识别为 image/jpeg', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const bytes = jpegBytes([0x00, 0x10]);
  for (const relativePath of ['images/photo.jfif', 'images/photo.JPE', 'images/photo.jpeg']) {
    await writeOriginal(projectRoot, relativePath, bytes);
    const preview = await previewImageFile(createRequest(projectRoot, relativePath));
    assert.equal(preview.contentType, 'image/jpeg');
    assert.deepEqual(preview.bytes, bytes);
  }
});

test('BMP、AVIF 与 ICO 按文件头识别并返回明确 MIME', async (t) => {
  const { projectRoot } = await createSandbox(t);
  const cases: Array<{ relativePath: string; bytes: Buffer; contentType: string }> = [
    { relativePath: 'images/bitmap.bmp', bytes: bmpBytes(), contentType: 'image/bmp' },
    { relativePath: 'images/photo.avif', bytes: avifBytes(), contentType: 'image/avif' },
    { relativePath: 'images/icon.ico', bytes: icoBytes(), contentType: 'image/x-icon' },
  ];
  for (const item of cases) {
    await writeOriginal(projectRoot, item.relativePath, item.bytes);
    const preview = await previewImageFile(createRequest(projectRoot, item.relativePath));
    assert.equal(preview.contentType, item.contentType);
    assert.deepEqual(preview.bytes, item.bytes);
  }

  // 只有 BM 字样、缺少合法 BMP 头的输入仍被拒绝
  await writeOriginal(projectRoot, 'images/fake.bmp', Buffer.from('BM-not-a-bitmap', 'latin1'));
  await capturePreviewError(createRequest(projectRoot, 'images/fake.bmp'), 'UNSUPPORTED_IMAGE', 415);
  // 非 AVIF 的 ftyp 容器与不完整 ICO 头也不识别
  const otherFtyp = Buffer.alloc(20);
  otherFtyp.writeUInt32BE(20, 0);
  otherFtyp.write('ftyp', 4, 'latin1');
  otherFtyp.write('isom', 8, 'latin1');
  await writeOriginal(projectRoot, 'images/other.avif', otherFtyp);
  await capturePreviewError(createRequest(projectRoot, 'images/other.avif'), 'UNSUPPORTED_IMAGE', 415);
  await writeOriginal(projectRoot, 'images/broken.ico', Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]));
  await capturePreviewError(createRequest(projectRoot, 'images/broken.ico'), 'UNSUPPORTED_IMAGE', 415);
});
