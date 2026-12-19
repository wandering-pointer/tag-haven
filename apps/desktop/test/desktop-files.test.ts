/**
 * 桌面原件复制与缩略图核心测试：覆盖文件标识与路径校验、链接/重解析点防护、
 * 最长边缩放、按 mtime 的缓存与过期、原子写入与删除冲突、仅图片/视频白名单，
 * 以及 Windows 文件剪贴板固定脚本与环境变量传参。
 * 不启动 Electron 窗口，不写入真实系统剪贴板；剪贴板与缩略图能力用替身注入。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DesktopFileService,
  THUMBNAIL_MAX_EDGE,
  isSafeRelativePath,
  isThumbnailEligible,
  isValidFileId,
  resolveDesktopTarget,
  type ThumbnailImageLike,
} from '../src/desktop-files';
import type { DesktopFileRef } from '../src/server-host';
import {
  FILE_CLIPBOARD_ENV,
  WINDOWS_FILE_CLIPBOARD_SCRIPT,
  WINDOWS_POWERSHELL_ARGS,
  writeWindowsFileClipboard,
} from '../src/windows-clipboard';

/** 合法的 1x1 PNG 字节，用作缩略图输出样本。 */
const PNG_SAMPLE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** 合法的文件标识样本（后端使用 UUID）。 */
const FILE_ID = '11111111-2222-4333-8444-555555555555';

/** 一次缩放调用的记录。 */
interface ResizeCall {
  width: number;
  height: number;
  quality?: 'good' | 'better' | 'best';
}

/** 按生成轮次追加尾字节的 PNG 样本，便于区分是否重新生成。 */
function pngFor(round: number): Buffer {
  return Buffer.concat([PNG_SAMPLE, Buffer.from([round])]);
}

/** 构造只含 PNG 签名与 IHDR 的最小字节，用于精确模拟给定实际像素尺寸的 PNG 输出。 */
function pngHeaderOf(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24);
  PNG_SAMPLE.copy(bytes, 0, 0, 8);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

/** 可控的缩略图替身：记录缩放参数并返回预期尺寸与字节。 */
function createFakeImage(
  width: number,
  height: number,
  bytes: Buffer,
  resizeCalls: ResizeCall[],
  empty = false,
): ThumbnailImageLike {
  return {
    isEmpty: () => empty,
    getSize: () => ({ width, height }),
    resize: (options) => {
      resizeCalls.push({
        width: options.width,
        height: options.height,
        quality: options.quality,
      });
      return createFakeImage(options.width, options.height, bytes, resizeCalls, empty);
    },
    toPNG: () => bytes,
  };
}

/**
 * 模拟高 DPI 缩略图：getSize 返回 DIP 尺寸，toPNG 输出按比例放大后的实际像素 PNG。
 * `ignoreResize` 为 true 时缩放无效，用于验证无法满足实际像素上限时返回 null。
 */
function createHighDpiImage(
  dipWidth: number,
  dipHeight: number,
  ratio: number,
  resizeCalls: ResizeCall[],
  ignoreResize = false,
): ThumbnailImageLike {
  const make = (width: number, height: number): ThumbnailImageLike => ({
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: (options) => {
      resizeCalls.push({
        width: options.width,
        height: options.height,
        quality: options.quality,
      });
      return ignoreResize ? make(width, height) : make(options.width, options.height);
    },
    toPNG: () => pngHeaderOf(Math.round(width * ratio), Math.round(height * ratio)),
  });
  return make(dipWidth, dipHeight);
}

/** 测试项目目录与原件位置。 */
interface ProjectFixture {
  root: string;
  filesDir: string;
  configDir: string;
  thumbnailDir: string;
  fileId: string;
  relativePath: string;
  absolutePath: string;
  ref: DesktopFileRef;
}

/** 创建临时项目根、config 目录、files 目录与一个原件，并登记清理。 */
async function createProjectFixture(
  t: TestContext,
  relativePath = 'photos/sample.png',
): Promise<ProjectFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tag-haven-desktop-files-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filesDir = path.join(root, 'files');
  const configDir = path.join(root, 'config');
  const absolutePath = path.join(filesDir, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(absolutePath, 'original-bytes', 'utf8');
  // 固定 mtime 便于核对缓存判新，避免文件系统时钟粒度影响断言。
  const mtime = new Date(Date.UTC(2025, 0, 2, 3, 4, 5, 678));
  await fs.utimes(absolutePath, mtime, mtime);
  return {
    root,
    filesDir,
    configDir,
    thumbnailDir: path.join(configDir, 'thumbnails'),
    fileId: FILE_ID,
    relativePath,
    absolutePath,
    ref: { root, relativePath, absolutePath },
  };
}

/** 服务的测试装配与调用记录。 */
interface ServiceHarness {
  service: DesktopFileService;
  clipboardWrites: string[];
  generateCalls: string[];
  resizeCalls: ResizeCall[];
  resolveCalls: string[];
  errors: { action: string; fileId: string }[];
}

/** 构造可观测的桌面文件服务；默认缩略图为 200x100 的图片。 */
function createHarness(options: {
  ref?: DesktopFileRef | null;
  resolveFile?: (fileId: string) => Promise<DesktopFileRef | null>;
  createThumbnail?: (
    absolutePath: string,
    size: { width: number; height: number },
  ) => Promise<ThumbnailImageLike | null>;
  writeFileClipboard?: (absolutePath: string) => void | Promise<void>;
}): ServiceHarness {
  const clipboardWrites: string[] = [];
  const generateCalls: string[] = [];
  const resizeCalls: ResizeCall[] = [];
  const resolveCalls: string[] = [];
  const errors: { action: string; fileId: string }[] = [];
  let generation = 0;
  const service = new DesktopFileService({
    resolveFile: async (fileId) => {
      resolveCalls.push(fileId);
      if (options.resolveFile) return options.resolveFile(fileId);
      return options.ref ?? null;
    },
    writeFileClipboard: async (absolutePath) => {
      clipboardWrites.push(absolutePath);
      if (options.writeFileClipboard) await options.writeFileClipboard(absolutePath);
    },
    createThumbnail: async (absolutePath, size) => {
      generateCalls.push(absolutePath);
      if (options.createThumbnail) return options.createThumbnail(absolutePath, size);
      generation += 1;
      return createFakeImage(200, 100, pngFor(generation), resizeCalls);
    },
    onError: (action, fileId) => {
      errors.push({ action, fileId });
    },
  });
  return { service, clipboardWrites, generateCalls, resizeCalls, resolveCalls, errors };
}

/** 创建目录链接：Windows 用 junction，其它平台用目录符号链接。 */
async function createDirectoryLink(target: string, linkPath: string): Promise<void> {
  await fs.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

/** 读取文件 mtime 的整毫秒值，与缓存判新口径一致。 */
async function mtimeMsOf(target: string): Promise<number> {
  const stats: Stats = await fs.stat(target);
  return Math.floor(stats.mtimeMs);
}

test('文件标识、相对路径与缩略图扩展名白名单校验', () => {
  assert.equal(isValidFileId(FILE_ID), true);
  assert.equal(isValidFileId('a_b-c9'), true);
  assert.equal(isValidFileId(''), false);
  assert.equal(isValidFileId('.'), false);
  assert.equal(isValidFileId('..'), false);
  assert.equal(isValidFileId('../outside.png'), false);
  assert.equal(isValidFileId('dir/file'), false);
  assert.equal(isValidFileId('dir\\file'), false);
  assert.equal(isValidFileId('file.png'), false);
  assert.equal(isValidFileId(`${'a'.repeat(129)}`), false);
  assert.equal(isValidFileId(123), false);

  assert.equal(isSafeRelativePath('a.png'), true);
  assert.equal(isSafeRelativePath('目录/图片 1.png'), true);
  assert.equal(isSafeRelativePath(''), false);
  assert.equal(isSafeRelativePath('/abs.png'), false);
  assert.equal(isSafeRelativePath('dir/'), false);
  assert.equal(isSafeRelativePath('dir\\a.png'), false);
  assert.equal(isSafeRelativePath('c:a.png'), false);
  assert.equal(isSafeRelativePath('a//b.png'), false);
  assert.equal(isSafeRelativePath('../a.png'), false);
  assert.equal(isSafeRelativePath('a/../b.png'), false);
  assert.equal(isSafeRelativePath('a/./b.png'), false);
  assert.equal(isSafeRelativePath('a/\u0000b.png'), false);

  assert.equal(isThumbnailEligible('photo.PNG'), true);
  assert.equal(isThumbnailEligible('dir/clip.MP4'), true);
  assert.equal(isThumbnailEligible('dir/movie.mov'), true);
  assert.equal(isThumbnailEligible('dir/movie.webm'), true);
  assert.equal(isThumbnailEligible('readme.txt'), false);
  assert.equal(isThumbnailEligible('notes.ts'), false);
  assert.equal(isThumbnailEligible('photo.png.txt'), false);
  assert.equal(isThumbnailEligible('sound.mp3'), false);
});

test('原件目标解析拒绝越界与畸形字段，允许省略相对路径', () => {
  const root = path.resolve('/tmp/tag-haven-project');
  const absolutePath = path.join(root, 'files', 'sub', 'a.png');
  const parsed = resolveDesktopTarget(
    { root, absolutePath, relativePath: 'sub/a.png' },
    FILE_ID,
  );
  assert.deepEqual(parsed, {
    fileId: FILE_ID,
    root,
    relativePath: 'sub/a.png',
    absolutePath,
  });

  const derived = resolveDesktopTarget({ root, absolutePath }, FILE_ID);
  assert.equal(derived?.relativePath, 'sub/a.png');

  assert.equal(resolveDesktopTarget({ root, absolutePath, relativePath: '../a.png' }, FILE_ID), null);
  assert.equal(resolveDesktopTarget({ root, absolutePath, relativePath: '/a.png' }, FILE_ID), null);
  assert.equal(
    resolveDesktopTarget({ root, absolutePath, relativePath: 'sub\\a.png' }, FILE_ID),
    null,
  );
  assert.equal(resolveDesktopTarget({ root: 'relative', absolutePath }, FILE_ID), null);
  assert.equal(
    resolveDesktopTarget({ root, absolutePath: 'files/a.png', relativePath: 'a.png' }, FILE_ID),
    null,
  );
  assert.equal(resolveDesktopTarget({ root, absolutePath }, '../a.png'), null);
  assert.equal(resolveDesktopTarget(null, FILE_ID), null);
  assert.equal(resolveDesktopTarget({ root, absolutePath: 123 }, FILE_ID), null);
  // 反推时绝对路径必须在 root/files 内。
  const outside = path.join(root, 'config', 'secret.png');
  assert.equal(resolveDesktopTarget({ root, absolutePath: outside }, FILE_ID), null);
});

test('复制原件只使用后端返回的路径并写入文件剪贴板', async (t) => {
  const fixture = await createProjectFixture(t);
  const harness = createHarness({ ref: fixture.ref });
  assert.equal(await harness.service.copyFile(fixture.fileId), true);
  assert.deepEqual(harness.resolveCalls, [fixture.fileId]);
  assert.deepEqual(harness.clipboardWrites, [fixture.absolutePath]);

  // 非图片/视频的普通原件同样可以复制。
  const text = await createProjectFixture(t, 'docs/note.txt');
  const textHarness = createHarness({ ref: text.ref });
  assert.equal(await textHarness.service.copyFile(text.fileId), true);
  assert.deepEqual(textHarness.clipboardWrites, [text.absolutePath]);
});

test('复制拒绝非法标识、后端失败、路径不匹配、目录与缺失原件', async (t) => {
  const fixture = await createProjectFixture(t);

  const invalid = createHarness({ ref: fixture.ref });
  assert.equal(await invalid.service.copyFile('../outside.png'), false);
  assert.equal(await invalid.service.copyFile(path.join(fixture.root, 'files', 'a.png')), false);
  assert.equal(await invalid.service.copyFile(42), false);
  assert.deepEqual(invalid.resolveCalls, []);
  assert.deepEqual(invalid.clipboardWrites, []);

  const missingRef = createHarness({ ref: null });
  assert.equal(await missingRef.service.copyFile(fixture.fileId), false);
  assert.deepEqual(missingRef.clipboardWrites, []);

  const mismatch = createHarness({
    ref: {
      root: fixture.root,
      relativePath: 'photos/sample.png',
      absolutePath: path.join(fixture.root, 'config', 'secret.png'),
    },
  });
  assert.equal(await mismatch.service.copyFile(fixture.fileId), false);
  assert.deepEqual(mismatch.clipboardWrites, []);

  const directoryRef: DesktopFileRef = {
    root: fixture.root,
    relativePath: 'photos',
    absolutePath: path.join(fixture.filesDir, 'photos'),
  };
  const directory = createHarness({ ref: directoryRef });
  assert.equal(await directory.service.copyFile(fixture.fileId), false);
  assert.deepEqual(directory.clipboardWrites, []);

  const missingSource = await createProjectFixture(t);
  await fs.rm(missingSource.absolutePath);
  const missing = createHarness({ ref: missingSource.ref });
  assert.equal(await missing.service.copyFile(missingSource.fileId), false);
  assert.deepEqual(missing.clipboardWrites, []);

  const throwing = createHarness({
    ref: fixture.ref,
    writeFileClipboard: async () => {
      throw new Error('剪贴板不可用');
    },
  });
  assert.equal(await throwing.service.copyFile(fixture.fileId), false);
  assert.equal(throwing.errors.some((entry) => entry.action === 'copy'), true);
});

test('复制与缩略图拒绝经过链接或重解析点的原件，非法标识不询问后端', async (t) => {
  const fixture = await createProjectFixture(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'tag-haven-link-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'secret.png'), 'outside', 'utf8');
  // 以目录形式链接，链接名使用目录名，内部放原件。
  await createDirectoryLink(outside, path.join(fixture.filesDir, 'linked'));
  const linkedRef: DesktopFileRef = {
    root: fixture.root,
    relativePath: 'linked/secret.png',
    absolutePath: path.join(fixture.filesDir, 'linked', 'secret.png'),
  };

  const linked = createHarness({ ref: linkedRef });
  assert.equal(await linked.service.copyFile(fixture.fileId), false);
  assert.equal(await linked.service.thumbnail(fixture.fileId), null);
  assert.deepEqual(linked.clipboardWrites, []);
  assert.deepEqual(linked.generateCalls, []);

  // 项目根本身是链接时同样拒绝。
  const rootLink = `${fixture.root}-link`;
  await createDirectoryLink(fixture.root, rootLink);
  t.after(() => fs.rm(rootLink, { recursive: true, force: true }));
  const rootLinkRef: DesktopFileRef = {
    root: rootLink,
    relativePath: fixture.relativePath,
    absolutePath: path.join(rootLink, 'files', ...fixture.relativePath.split('/')),
  };
  const linkedRoot = createHarness({ ref: rootLinkRef });
  assert.equal(await linkedRoot.service.copyFile(fixture.fileId), false);
  assert.equal(await linkedRoot.service.thumbnail(fixture.fileId), null);

  // 非法文件标识直接失败，不触发后端解析。
  assert.equal(await linked.service.copyFile('../escape'), false);
  assert.equal(await linked.service.thumbnail('../escape'), null);
  assert.equal(linked.resolveCalls.includes('../escape'), false);
});

test('缩略图按最长边 96 缩放、写入缓存并按原件 mtime 判新', async (t) => {
  const fixture = await createProjectFixture(t);
  const harness = createHarness({ ref: fixture.ref });
  const sourceMtimeMs = await mtimeMsOf(fixture.absolutePath);

  const first = await harness.service.thumbnail(fixture.fileId);
  assert.ok(first !== null);
  assert.equal(first.startsWith('data:image/png;base64,'), true);
  assert.deepEqual(Buffer.from(first.slice('data:image/png;base64,'.length), 'base64'), pngFor(1));
  assert.deepEqual(harness.generateCalls, [fixture.absolutePath]);
  assert.deepEqual(harness.resizeCalls, [
    { width: THUMBNAIL_MAX_EDGE, height: 48, quality: 'best' },
  ]);

  const cachePath = path.join(fixture.thumbnailDir, `${fixture.fileId}.png`);
  const cacheBytes = await fs.readFile(cachePath);
  assert.deepEqual(cacheBytes, pngFor(1));
  assert.equal(await mtimeMsOf(cachePath), sourceMtimeMs);
  assert.deepEqual(
    (await fs.readdir(fixture.thumbnailDir)).sort(),
    [`${fixture.fileId}.png`],
  );

  // 第二次命中缓存，不重新生成。
  const second = await harness.service.thumbnail(fixture.fileId);
  assert.equal(second, first);
  assert.equal(harness.generateCalls.length, 1);

  // 原件 mtime 变新后缓存过期并重新生成。
  const later = new Date(sourceMtimeMs + 5000);
  await fs.utimes(fixture.absolutePath, later, later);
  const third = await harness.service.thumbnail(fixture.fileId);
  assert.ok(third !== null);
  assert.notEqual(third, first);
  assert.deepEqual(Buffer.from(third.slice('data:image/png;base64,'.length), 'base64'), pngFor(2));
  assert.equal(harness.generateCalls.length, 2);
  assert.deepEqual(await fs.readFile(cachePath), pngFor(2));
  assert.equal(await mtimeMsOf(cachePath), await mtimeMsOf(fixture.absolutePath));
});

test('缩略图只处理图片与视频白名单，小图不放大，缺失配置目录时不创建', async (t) => {
  const text = await createProjectFixture(t, 'docs/readme.txt');
  const textHarness = createHarness({ ref: text.ref });
  assert.equal(await textHarness.service.thumbnail(text.fileId), null);
  assert.deepEqual(textHarness.generateCalls, []);
  await assert.rejects(fs.stat(text.thumbnailDir));

  const fixture = await createProjectFixture(t);
  const small = createHarness({
    ref: fixture.ref,
    createThumbnail: async () =>
      createFakeImage(80, 40, PNG_SAMPLE, []),
  });
  const dataUrl = await small.service.thumbnail(fixture.fileId);
  assert.ok(dataUrl !== null);
  assert.equal(dataUrl.startsWith('data:image/png;base64,'), true);
  assert.deepEqual(
    await fs.readFile(path.join(fixture.thumbnailDir, `${fixture.fileId}.png`)),
    PNG_SAMPLE,
  );

  // 配置目录缺失时返回 null，不擅自创建项目配置结构。
  const noConfig = await createProjectFixture(t);
  await fs.rm(noConfig.configDir, { recursive: true, force: true });
  const noConfigHarness = createHarness({ ref: noConfig.ref });
  assert.equal(await noConfigHarness.service.thumbnail(noConfig.fileId), null);
  assert.deepEqual(noConfigHarness.generateCalls, []);
  await assert.rejects(fs.stat(noConfig.configDir));
});

test('缩略图生成失败、非 PNG、空图与缺失原件均返回 null 且不写缓存', async (t) => {
  const fixture = await createProjectFixture(t);
  const cachePath = path.join(fixture.thumbnailDir, `${fixture.fileId}.png`);

  const throwing = createHarness({
    ref: fixture.ref,
    createThumbnail: async () => {
      throw new Error('系统无法解码');
    },
  });
  assert.equal(await throwing.service.thumbnail(fixture.fileId), null);
  assert.equal(throwing.errors.some((entry) => entry.action === 'thumbnail'), true);
  await assert.rejects(fs.stat(cachePath));

  const empty = createHarness({
    ref: fixture.ref,
    createThumbnail: async () => createFakeImage(100, 100, PNG_SAMPLE, [], true),
  });
  assert.equal(await empty.service.thumbnail(fixture.fileId), null);
  await assert.rejects(fs.stat(cachePath));

  const nonPng = createHarness({
    ref: fixture.ref,
    createThumbnail: async () =>
      createFakeImage(100, 100, Buffer.from('not a png'), []),
  });
  assert.equal(await nonPng.service.thumbnail(fixture.fileId), null);
  await assert.rejects(fs.stat(cachePath));

  const oversized = createHarness({
    ref: fixture.ref,
    createThumbnail: async () => {
      // 缩放调用返回尺寸仍然超过上限的异常图像，应拒绝而不是写出超大缩略图。
      const image: ThumbnailImageLike = {
        isEmpty: () => false,
        getSize: () => ({ width: 200, height: 100 }),
        resize: () => image,
        toPNG: () => PNG_SAMPLE,
      };
      return image;
    },
  });
  assert.equal(await oversized.service.thumbnail(fixture.fileId), null);
  await assert.rejects(fs.stat(cachePath));

  const missing = await createProjectFixture(t);
  await fs.rm(missing.absolutePath);
  const missingHarness = createHarness({ ref: missing.ref });
  assert.equal(await missingHarness.service.thumbnail(missing.fileId), null);
  assert.deepEqual(missingHarness.generateCalls, []);
  await assert.rejects(fs.stat(missing.thumbnailDir));
});

test('缓存位置为非 PNG 未知文件时拒绝覆盖，删除后才重新生成且临时文件不残留', async (t) => {
  const fixture = await createProjectFixture(t);
  const harness = createHarness({ ref: fixture.ref });
  assert.ok((await harness.service.thumbnail(fixture.fileId)) !== null);
  const cachePath = path.join(fixture.thumbnailDir, `${fixture.fileId}.png`);
  const sourceMtimeMs = await mtimeMsOf(fixture.absolutePath);

  // 缓存位置被非 PNG 普通文件占用：按未知文件拒绝，不生成也不覆盖。
  await fs.writeFile(cachePath, 'corrupted', 'utf8');
  const stamp = new Date(sourceMtimeMs);
  await fs.utimes(cachePath, stamp, stamp);
  assert.equal(await harness.service.thumbnail(fixture.fileId), null);
  assert.equal(harness.generateCalls.length, 1);
  assert.equal(await fs.readFile(cachePath, 'utf8'), 'corrupted');

  // 缓存文件 mtime 与原件不一致但内容是 PNG：属于过期缓存，可以重新生成并覆盖。
  await fs.writeFile(cachePath, PNG_SAMPLE);
  await fs.utimes(cachePath, new Date(sourceMtimeMs - 5000), new Date(sourceMtimeMs - 5000));
  const regenerated = await harness.service.thumbnail(fixture.fileId);
  assert.ok(regenerated !== null);
  assert.equal(harness.generateCalls.length, 2);
  assert.deepEqual(await fs.readFile(cachePath), pngFor(2));

  // 删除缓存后再次请求会重新生成，且目录中只剩目标缓存文件。
  await fs.rm(cachePath);
  assert.ok((await harness.service.thumbnail(fixture.fileId)) !== null);
  assert.equal(harness.generateCalls.length, 3);
  assert.deepEqual(await fs.readdir(fixture.thumbnailDir), [`${fixture.fileId}.png`]);
});

test('缓存目录为链接时拒绝写入，不跟随链接覆盖外部文件', async (t) => {
  const fixture = await createProjectFixture(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'tag-haven-cache-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await createDirectoryLink(outside, fixture.thumbnailDir);
  const harness = createHarness({ ref: fixture.ref });
  assert.equal(await harness.service.thumbnail(fixture.fileId), null);
  assert.deepEqual(harness.generateCalls, []);
  assert.deepEqual(await fs.readdir(outside), []);
});

test('缓存位置被普通目录占用时不覆盖；生成期间出现非普通项时清理临时文件', async (t) => {
  const fixture = await createProjectFixture(t);
  const cachePath = path.join(fixture.thumbnailDir, `${fixture.fileId}.png`);
  await fs.mkdir(fixture.thumbnailDir, { recursive: true });
  await fs.mkdir(cachePath);
  const occupied = createHarness({ ref: fixture.ref });
  assert.equal(await occupied.service.thumbnail(fixture.fileId), null);
  assert.deepEqual(occupied.generateCalls, []);
  assert.equal((await fs.stat(cachePath)).isDirectory(), true);

  const raceFixture = await createProjectFixture(t);
  const raceCachePath = path.join(raceFixture.thumbnailDir, `${raceFixture.fileId}.png`);
  const race = createHarness({
    ref: raceFixture.ref,
    createThumbnail: async () => {
      // 生成期间目标位置被替换为目录：不得覆盖，且要清理本次临时文件。
      await fs.mkdir(raceCachePath, { recursive: true });
      return createFakeImage(100, 100, PNG_SAMPLE, []);
    },
  });
  assert.equal(await race.service.thumbnail(raceFixture.fileId), null);
  assert.equal((await fs.stat(raceCachePath)).isDirectory(), true);
  assert.deepEqual(await fs.readdir(raceFixture.thumbnailDir), [`${raceFixture.fileId}.png`]);

  // 生成期间出现未知普通文件时同样拒绝覆盖并清理临时文件。
  const foreignFixture = await createProjectFixture(t);
  const foreignCachePath = path.join(foreignFixture.thumbnailDir, `${foreignFixture.fileId}.png`);
  const foreign = createHarness({
    ref: foreignFixture.ref,
    createThumbnail: async () => {
      await fs.writeFile(foreignCachePath, 'foreign-file', 'utf8');
      return createFakeImage(100, 100, PNG_SAMPLE, []);
    },
  });
  assert.equal(await foreign.service.thumbnail(foreignFixture.fileId), null);
  assert.equal(await fs.readFile(foreignCachePath, 'utf8'), 'foreign-file');
  assert.deepEqual(await fs.readdir(foreignFixture.thumbnailDir), [
    `${foreignFixture.fileId}.png`,
  ]);
});

test('高 DPI 下按 PNG 实际像素继续缩小到最长边 96，无法缩小时返回 null', async (t) => {
  const fixture = await createProjectFixture(t);
  const resizeCalls: ResizeCall[] = [];
  const highDpi = createHarness({
    ref: fixture.ref,
    createThumbnail: async () => createHighDpiImage(96, 48, 1.5, resizeCalls),
  });
  const dataUrl = await highDpi.service.thumbnail(fixture.fileId);
  assert.ok(dataUrl !== null);
  const png = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
  assert.equal(png.readUInt32BE(16), 96);
  assert.equal(png.readUInt32BE(20), 48);
  assert.deepEqual(resizeCalls, [{ width: 64, height: 32, quality: 'best' }]);
  const cached = await fs.readFile(path.join(fixture.thumbnailDir, `${fixture.fileId}.png`));
  assert.equal(cached.readUInt32BE(16), 96);
  assert.equal(cached.readUInt32BE(20), 48);

  const stuckFixture = await createProjectFixture(t);
  const stuck = createHarness({
    ref: stuckFixture.ref,
    createThumbnail: async () => createHighDpiImage(96, 48, 1.5, [], true),
  });
  assert.equal(await stuck.service.thumbnail(stuckFixture.fileId), null);
  await assert.rejects(
    fs.stat(path.join(stuckFixture.thumbnailDir, `${stuckFixture.fileId}.png`)),
  );

  // 旧版本留下的实际像素超限缓存即使 mtime 匹配也按过期重新生成。
  const oldFixture = await createProjectFixture(t);
  await fs.mkdir(oldFixture.thumbnailDir, { recursive: true });
  const oldCache = path.join(oldFixture.thumbnailDir, `${oldFixture.fileId}.png`);
  await fs.writeFile(oldCache, pngHeaderOf(144, 72));
  const sourceMtimeMs = await mtimeMsOf(oldFixture.absolutePath);
  await fs.utimes(oldCache, new Date(sourceMtimeMs), new Date(sourceMtimeMs));
  const oldCacheHarness = createHarness({ ref: oldFixture.ref });
  assert.ok((await oldCacheHarness.service.thumbnail(oldFixture.fileId)) !== null);
  assert.equal(oldCacheHarness.generateCalls.length, 1);
  assert.deepEqual(await fs.readFile(oldCache), pngFor(1));
});

test('异常大的缓存文件不整体读入，按未知缓存拒绝且不覆盖', async (t) => {
  const fixture = await createProjectFixture(t);
  const harness = createHarness({ ref: fixture.ref });
  assert.ok((await harness.service.thumbnail(fixture.fileId)) !== null);
  const cachePath = path.join(fixture.thumbnailDir, `${fixture.fileId}.png`);
  const oversized = Buffer.concat([PNG_SAMPLE, Buffer.alloc(256 * 1024)]);
  await fs.writeFile(cachePath, oversized);
  const sourceMtimeMs = await mtimeMsOf(fixture.absolutePath);
  await fs.utimes(cachePath, new Date(sourceMtimeMs), new Date(sourceMtimeMs));
  const generated = harness.generateCalls.length;
  assert.equal(await harness.service.thumbnail(fixture.fileId), null);
  assert.equal(harness.generateCalls.length, generated);
  assert.equal((await fs.stat(cachePath)).size, oversized.length);

  // 删除异常缓存后可正常重新生成。
  await fs.rm(cachePath);
  assert.ok((await harness.service.thumbnail(fixture.fileId)) !== null);
  assert.equal(harness.generateCalls.length, generated + 1);
});

test('缓存项为文件符号链接时拒绝覆盖（环境允许创建符号链接时验证）', async (t) => {
  const fixture = await createProjectFixture(t);
  await fs.mkdir(fixture.thumbnailDir, { recursive: true });
  const victim = path.join(fixture.root, 'victim.txt');
  await fs.writeFile(victim, 'keep-me', 'utf8');
  const cachePath = path.join(fixture.thumbnailDir, `${fixture.fileId}.png`);
  try {
    await fs.symlink(victim, cachePath, 'file');
  } catch {
    t.skip('当前环境无法创建文件符号链接');
    return;
  }
  const harness = createHarness({ ref: fixture.ref });
  assert.equal(await harness.service.thumbnail(fixture.fileId), null);
  assert.deepEqual(harness.generateCalls, []);
  assert.equal(await fs.readFile(victim, 'utf8'), 'keep-me');
  assert.equal((await fs.lstat(cachePath)).isSymbolicLink(), true);
});

test('生成期间原件变化不写旧缓存，原件被删除返回 null，缓存目录消失时仍返回本次结果', async (t) => {
  const modified = await createProjectFixture(t);
  const modifiedCache = path.join(modified.thumbnailDir, `${modified.fileId}.png`);
  let touched = false;
  const modifier = createHarness({
    ref: modified.ref,
    createThumbnail: async () => {
      if (!touched) {
        touched = true;
        const later = new Date(Date.now() + 60_000);
        await fs.utimes(modified.absolutePath, later, later);
      }
      return createFakeImage(200, 100, pngFor(1), []);
    },
  });
  const modifiedResult = await modifier.service.thumbnail(modified.fileId);
  assert.ok(modifiedResult !== null);
  await assert.rejects(fs.stat(modifiedCache));
  // 下一次请求按新的 mtime 正常生成并缓存。
  assert.ok((await modifier.service.thumbnail(modified.fileId)) !== null);
  assert.equal((await fs.stat(modifiedCache)).isFile(), true);

  const deleted = await createProjectFixture(t);
  const deleting = createHarness({
    ref: deleted.ref,
    createThumbnail: async () => {
      await fs.rm(deleted.absolutePath);
      return createFakeImage(200, 100, pngFor(1), []);
    },
  });
  assert.equal(await deleting.service.thumbnail(deleted.fileId), null);
  await assert.rejects(fs.stat(path.join(deleted.thumbnailDir, `${deleted.fileId}.png`)));
  assert.deepEqual(await fs.readdir(deleted.thumbnailDir), []);

  const removedDir = await createProjectFixture(t);
  const remover = createHarness({
    ref: removedDir.ref,
    createThumbnail: async () => {
      await fs.rm(removedDir.thumbnailDir, { recursive: true, force: true });
      return createFakeImage(200, 100, pngFor(1), []);
    },
  });
  const removedResult = await remover.service.thumbnail(removedDir.fileId);
  assert.ok(removedResult !== null);
  assert.equal(removedResult.startsWith('data:image/png;base64,'), true);
  await assert.rejects(fs.stat(removedDir.thumbnailDir));
});

test('后端解析异常时记录日志并按失败返回', async (t) => {
  const fixture = await createProjectFixture(t);
  const resolving = createHarness({
    resolveFile: async () => {
      throw new Error('后端未就绪');
    },
  });
  assert.equal(await resolving.service.copyFile(fixture.fileId), false);
  assert.equal(await resolving.service.thumbnail(fixture.fileId), null);
  assert.equal(resolving.errors.filter((entry) => entry.action === 'resolve').length, 2);
});

test('Windows 文件剪贴板使用固定脚本，路径只经环境变量传递', async () => {
  if (process.platform !== 'win32') {
    t.skip('仅 Windows 支持文件剪贴板');
    return;
  }
  const target = 'C:\\项目\\带 空格;与[方括号]\\原件.png';
  const calls: {
    executable: string;
    args: readonly string[];
    env: NodeJS.ProcessEnv;
  }[] = [];
  await writeWindowsFileClipboard(target, async (executable, args, env) => {
    calls.push({ executable, args, env });
  });
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.match(call.executable, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.deepEqual(call.args, WINDOWS_POWERSHELL_ARGS);
  assert.equal(call.args.includes('-STA'), true);
  assert.equal(call.args.includes('-NoProfile'), true);
  assert.equal(call.args[call.args.length - 1], WINDOWS_FILE_CLIPBOARD_SCRIPT);
  assert.equal(call.env[FILE_CLIPBOARD_ENV], target);
  // 脚本固定不变，不包含本次路径；并使用真正的文件剪贴板 API。
  assert.equal(WINDOWS_FILE_CLIPBOARD_SCRIPT.includes(target), false);
  assert.equal(WINDOWS_FILE_CLIPBOARD_SCRIPT.includes('SetFileDropList'), true);
  assert.equal(WINDOWS_FILE_CLIPBOARD_SCRIPT.includes(FILE_CLIPBOARD_ENV), true);
  assert.equal(WINDOWS_FILE_CLIPBOARD_SCRIPT.includes('writeBuffer'), false);

  await assert.rejects(
    writeWindowsFileClipboard('', async () => undefined),
    /复制路径无效/,
  );
  await assert.rejects(
    writeWindowsFileClipboard('C:\\a\0b', async () => undefined),
    /复制路径无效/,
  );
  await assert.rejects(
    writeWindowsFileClipboard(target, async () => {
      throw new Error('写入系统文件剪贴板失败');
    }),
    /写入系统文件剪贴板失败/,
  );
});
