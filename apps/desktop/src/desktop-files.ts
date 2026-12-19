/**
 * 桌面原件服务：按后端子进程核验得到的原件位置执行复制与缩略图，
 * 渲染进程只提供文件标识，不提供任何路径。
 * 缩略图最长边 96，按原件 mtime 缓存在 `<项目根>/config/thumbnails/<fileId>.png`；
 * 拒绝链接、重解析点、非普通文件以及覆盖未知或非 PNG 的缓存项。
 */
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { DesktopFileRef } from './server-host';

/** 缩略图最长边像素数。 */
export const THUMBNAIL_MAX_EDGE = 96;

/** 缩略图缓存文件允许的最大字节数（256 KiB）；异常大的缓存按未知文件拒绝，不整体读入。 */
const MAX_THUMBNAIL_CACHE_BYTES = 256 * 1024;

/** 单个缩略图编码的最大尝试次数：DIP 尺寸未超限但 PNG 实际像素超限时按实际像素继续缩小。 */
const MAX_THUMBNAIL_ENCODE_ATTEMPTS = 3;

/** 项目根下配置目录名；缩略图缓存位于其 thumbnails 子目录。 */
const PROJECT_CONFIG_DIRECTORY = 'config';

/** 项目根下原件目录名；后端返回的相对路径相对该目录。 */
const PROJECT_FILES_DIRECTORY = 'files';

/** 缩略图缓存子目录名。 */
const THUMBNAIL_DIRECTORY = 'thumbnails';

/** 缩略图缓存文件后缀。 */
const THUMBNAIL_FILE_SUFFIX = '.png';

/** 缩略图缓存临时文件前缀；与目标同目录以保证原子改名。 */
const THUMBNAIL_TEMP_PREFIX = '.tag-haven-thumb-';

/** 缩略图缓存临时文件后缀。 */
const THUMBNAIL_TEMP_SUFFIX = '.tmp';

/** 原件缩略图 data URL 前缀。 */
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

/** 文件标识允许的字符与长度：只接受后端生成的不透明标识，不接受路径字符。 */
const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** 相对路径最大长度，防止异常输入。 */
const MAX_RELATIVE_PATH_LENGTH = 4096;

/** 允许生成缩略图的图片扩展名（小写，含点）。 */
const THUMBNAIL_IMAGE_EXTENSIONS: readonly string[] = [
  '.png',
  '.jpg',
  '.jpeg',
  '.jfif',
  '.jpe',
  '.gif',
  '.webp',
  '.apng',
  '.bmp',
  '.avif',
  '.ico',
  '.tif',
  '.tiff',
  '.heic',
  '.heif',
];

/** 允许生成缩略图的视频扩展名（小写，含点）；能否解码由系统能力决定。 */
const THUMBNAIL_VIDEO_EXTENSIONS: readonly string[] = [
  '.mp4',
  '.m4v',
  '.mov',
  '.mkv',
  '.avi',
  '.webm',
  '.wmv',
  '.flv',
  '.mpg',
  '.mpeg',
  '.3gp',
];

/** PNG 文件签名。 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** PNG 首个块类型 IHDR 的偏移。 */
const PNG_IHDR_TYPE_OFFSET = 12;

/** PNG IHDR 中宽度字段的偏移。 */
const PNG_IHDR_WIDTH_OFFSET = 16;

/** PNG IHDR 中高度字段的偏移。 */
const PNG_IHDR_HEIGHT_OFFSET = 20;

/** 读取 PNG 实际尺寸所需的最小字节数（签名、块长度、块类型与宽高）。 */
const PNG_IHDR_MIN_BYTES = 24;

/** 控制字符（含 NUL）模式；路径中一律拒绝。 */
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

/** 核验通过的原件位置。 */
export interface DesktopFileTarget {
  /** 后端返回的文件标识。 */
  fileId: string;
  /** 规范化后的项目根绝对路径。 */
  root: string;
  /** 相对项目 files 目录的路径，始终以 `/` 分隔。 */
  relativePath: string;
  /** 原件绝对路径。 */
  absolutePath: string;
}

/** Electron 原生图像在核心逻辑中需要的最小能力。 */
export interface ThumbnailImageLike {
  /** 图像是否为空。 */
  isEmpty(): boolean;
  /** 原始像素尺寸。 */
  getSize(): { width: number; height: number };
  /** 按指定宽高缩放。 */
  resize(options: {
    width: number;
    height: number;
    quality?: 'good' | 'better' | 'best';
  }): ThumbnailImageLike;
  /** 编码为 PNG 字节。 */
  toPNG(): Buffer;
}

/** 桌面原件服务的注入依赖。 */
export interface DesktopFileServiceOptions {
  /** 通过后端子进程 IPC 解析原件位置；不接收渲染路径。 */
  resolveFile: (fileId: string) => Promise<DesktopFileRef | null>;
  /** 把绝对路径写入系统文件剪贴板（Windows 文件对象，而不是文本）。 */
  writeFileClipboard: (absolutePath: string) => void | Promise<void>;
  /** 用系统能力生成缩略图；失败或不可用时返回 null。 */
  createThumbnail: (
    absolutePath: string,
    size: { width: number; height: number },
  ) => Promise<ThumbnailImageLike | null>;
  /** 异常分支日志；只携带动作、文件标识与错误，不记录路径。 */
  onError?: (action: string, fileId: string, error: unknown) => void;
}

/** 缓存读取结果：命中、缺失、过期或缓存项不安全。 */
type CacheReadResult =
  | { status: 'fresh'; bytes: Buffer }
  | { status: 'missing' | 'stale' | 'unsafe' };

/** 缓存写入结果：已写入、写入期间被删除、缓存项不安全或其他错误。 */
type CacheWriteResult = 'written' | 'deleted' | 'unsafe' | 'error';

/** 读取文件系统错误码。 */
function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/** 判断是否为非数组对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 生成用于路径比较的形式：Windows 下忽略大小写，其余平台保持原样。 */
function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 判断文件标识是否合法：只允许不透明标识字符，杜绝路径分隔与上跳。 */
export function isValidFileId(value: unknown): value is string {
  return typeof value === 'string' && FILE_ID_PATTERN.test(value);
}

/** 判断相对项目 files 目录的路径语法是否合法：禁止绝对路径、反斜杠、冒号、控制字符与空/上跳段。 */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RELATIVE_PATH_LENGTH) {
    return false;
  }
  if (
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    value.includes(':')
  ) {
    return false;
  }
  return value
    .split('/')
    .every(
      (segment) =>
        segment !== '' &&
        segment !== '.' &&
        segment !== '..' &&
        !CONTROL_CHARACTER_PATTERN.test(segment),
    );
}

/** 判断相对路径是否为允许生成缩略图的图片或视频；只按扩展名筛选，解码结果仍由系统决定。 */
export function isThumbnailEligible(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  return [...THUMBNAIL_IMAGE_EXTENSIONS, ...THUMBNAIL_VIDEO_EXTENSIONS].some((extension) =>
    lower.endsWith(extension),
  );
}

/**
 * 根据后端返回的位置信息解析目标路径，只做字符串与路径运算，不访问文件系统。
 * 校验文件标识、绝对路径与相对路径语法；实际的根规范化、包含关系与链接核对在
 * `verifyOriginalFile` 中完成。
 */
export function resolveDesktopTarget(ref: unknown, fileId: unknown): DesktopFileTarget | null {
  if (!isValidFileId(fileId) || !isRecord(ref)) return null;
  const { root, absolutePath, relativePath } = ref;
  if (typeof root !== 'string' || root.trim() === '' || !path.isAbsolute(root)) return null;
  if (CONTROL_CHARACTER_PATTERN.test(root)) return null;
  if (typeof absolutePath !== 'string' || absolutePath.trim() === '' || !path.isAbsolute(absolutePath)) {
    return null;
  }
  if (CONTROL_CHARACTER_PATTERN.test(absolutePath)) return null;

  let relative: string;
  if (relativePath === undefined) {
    // 协议允许省略相对路径：仅当绝对路径位于 `<root>/files` 内时反推。
    const filesRoot = path.join(path.resolve(root), PROJECT_FILES_DIRECTORY);
    const derived = path.relative(filesRoot, path.resolve(absolutePath));
    if (derived === '' || derived === '..' || derived.startsWith(`..${path.sep}`) || path.isAbsolute(derived)) {
      return null;
    }
    relative = derived.split(path.sep).join('/');
    if (!isSafeRelativePath(relative)) return null;
  } else {
    if (!isSafeRelativePath(relativePath)) return null;
    relative = relativePath;
  }

  return {
    fileId,
    root: path.resolve(root),
    relativePath: relative,
    absolutePath: path.resolve(absolutePath),
  };
}

/**
 * 逐段核验原件：项目根必须是真实目录；`<根>/files` 与相对路径每一段都不得是链接或重解析点，
 * 中间段必须是目录、最终必须是普通文件，且真实路径与逐段拼接结果一致。
 * 返回规范化根与核验后的目标；任一步失败返回 null。
 */
export async function verifyOriginalFile(
  target: DesktopFileTarget,
): Promise<{ target: DesktopFileTarget; stats: Stats } | null> {
  try {
    const rootStats = await fs.lstat(target.root);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return null;
    const canonicalRoot = await fs.realpath(target.root);
    const expected = path.resolve(
      canonicalRoot,
      PROJECT_FILES_DIRECTORY,
      ...target.relativePath.split('/'),
    );
    if (comparablePath(expected) !== comparablePath(target.absolutePath)) return null;

    const segments = [PROJECT_FILES_DIRECTORY, ...target.relativePath.split('/')];
    let current = canonicalRoot;
    let finalStats: Stats | null = null;
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index] ?? '');
      const stats = await fs.lstat(current);
      if (stats.isSymbolicLink()) return null;
      const real = await fs.realpath(current);
      if (comparablePath(real) !== comparablePath(current)) return null;
      const isLast = index === segments.length - 1;
      if (isLast) {
        if (!stats.isFile()) return null;
        finalStats = stats;
      } else if (!stats.isDirectory()) {
        return null;
      }
    }
    if (finalStats === null) return null;
    return {
      target: { ...target, root: canonicalRoot, absolutePath: current },
      stats: finalStats,
    };
  } catch {
    return null;
  }
}

/** 校验并准备缩略图缓存目录：`<root>/config/thumbnails` 各级都必须是非链接目录；缺失时只创建 thumbnails。 */
async function ensureThumbnailDirectory(root: string): Promise<string | null> {
  try {
    const configDir = path.join(root, PROJECT_CONFIG_DIRECTORY);
    const configStats = await fs.lstat(configDir);
    if (configStats.isSymbolicLink() || !configStats.isDirectory()) return null;
    if (comparablePath(await fs.realpath(configDir)) !== comparablePath(configDir)) return null;

    const thumbnailDir = path.join(configDir, THUMBNAIL_DIRECTORY);
    let stats: Stats | null = null;
    try {
      stats = await fs.lstat(thumbnailDir);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return null;
    }
    if (stats === null) {
      try {
        await fs.mkdir(thumbnailDir);
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') return null;
      }
      try {
        stats = await fs.lstat(thumbnailDir);
      } catch {
        return null;
      }
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    if (comparablePath(await fs.realpath(thumbnailDir)) !== comparablePath(thumbnailDir)) return null;
    return thumbnailDir;
  } catch {
    return null;
  }
}

/** 判断字节是否以 PNG 签名开头。 */
function hasPngSignature(bytes: Buffer): boolean {
  return (
    bytes.length >= PNG_SIGNATURE.length &&
    bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  );
}

/** 解析 PNG 首块 IHDR 中的实际像素尺寸；结构不符合时返回 null。 */
function readPngDimensions(png: Buffer): { width: number; height: number } | null {
  if (!hasPngSignature(png) || png.length < PNG_IHDR_MIN_BYTES) return null;
  if (png.toString('ascii', PNG_IHDR_TYPE_OFFSET, PNG_IHDR_TYPE_OFFSET + 4) !== 'IHDR') {
    return null;
  }
  const width = png.readUInt32BE(PNG_IHDR_WIDTH_OFFSET);
  const height = png.readUInt32BE(PNG_IHDR_HEIGHT_OFFSET);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

/** 读取已打开缓存文件的开头，判断是否为 PNG 签名；用于区分已知缓存与未知文件。 */
async function readPngSignature(handle: FileHandle): Promise<boolean> {
  const head = Buffer.alloc(PNG_SIGNATURE.length);
  const { bytesRead } = await handle.read(head, 0, head.length, 0);
  return bytesRead === PNG_SIGNATURE.length && head.equals(PNG_SIGNATURE);
}

/**
 * 读取缓存：缓存项必须是普通文件且不是链接、内容以 PNG 签名开头，才算已知缓存；
 * 其中 mtime 与原件一致才视为命中，mtime 不同视为过期。
 * 非链接的普通文件若内容不是 PNG，则按未知文件返回 unsafe，不覆盖也不读取。
 */
async function readFreshCache(cachePath: string, sourceMtimeMs: number): Promise<CacheReadResult> {
  let entryStats: Stats;
  try {
    entryStats = await fs.lstat(cachePath);
  } catch (error) {
    return { status: errorCode(error) === 'ENOENT' ? 'missing' : 'unsafe' };
  }
  if (entryStats.isSymbolicLink() || !entryStats.isFile()) return { status: 'unsafe' };

  let handle: FileHandle | null = null;
  try {
    handle = await fs.open(cachePath, 'r');
    const openedStats = await handle.stat();
    // 读取前再次核对打开的文件就是刚核验的普通缓存文件，避免路径被替换。
    if (
      !openedStats.isFile() ||
      openedStats.ino !== entryStats.ino ||
      openedStats.dev !== entryStats.dev
    ) {
      return { status: 'unsafe' };
    }
    if (openedStats.size <= 0 || openedStats.size > MAX_THUMBNAIL_CACHE_BYTES) {
      return { status: 'unsafe' };
    }
    if (!(await readPngSignature(handle))) return { status: 'unsafe' };
    if (Math.floor(openedStats.mtimeMs) !== sourceMtimeMs) return { status: 'stale' };
    // 按已核对的文件大小有界读取，避免异常文件在检查后变大时被整体读入。
    const bytes = Buffer.alloc(openedStats.size);
    let readTotal = 0;
    while (readTotal < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        readTotal,
        bytes.length - readTotal,
        readTotal,
      );
      if (bytesRead === 0) break;
      readTotal += bytesRead;
    }
    if (readTotal !== bytes.length) return { status: 'stale' };
    const dimensions = readPngDimensions(bytes);
    if (
      dimensions === null ||
      Math.max(dimensions.width, dimensions.height) > THUMBNAIL_MAX_EDGE
    ) {
      // 旧版本可能留下实际像素超限的缓存；视为过期并重新生成。
      return { status: 'stale' };
    }
    return { status: 'fresh', bytes };
  } catch (error) {
    return { status: errorCode(error) === 'ENOENT' ? 'missing' : 'unsafe' };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * 原子写入缩略图缓存：同目录临时文件以独占方式创建，改名替换前再次确认目标不是链接或非普通文件，
 * 最后把缓存 mtime 设为原件 mtime 供后续判新。目录或目标在过程中被删除时按冲突结果返回，不抛出。
 */
async function writeThumbnailCache(
  cachePath: string,
  png: Buffer,
  sourceMtimeMs: number,
): Promise<CacheWriteResult> {
  const tempPath = path.join(
    path.dirname(cachePath),
    `${THUMBNAIL_TEMP_PREFIX}${randomUUID()}${THUMBNAIL_TEMP_SUFFIX}`,
  );
  let tempExists = false;
  try {
    const handle = await fs.open(tempPath, 'wx');
    tempExists = true;
    try {
      await handle.writeFile(png);
    } finally {
      await handle.close();
    }

    let existing: Stats | null = null;
    try {
      existing = await fs.lstat(cachePath);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return 'unsafe';
    }
    if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
      return 'unsafe';
    }
    if (existing !== null) {
      // 已有缓存必须是本服务写过的 PNG；未知的普通文件同样拒绝覆盖。
      let existingHandle: FileHandle | null = null;
      try {
        existingHandle = await fs.open(cachePath, 'r');
        const openedStats = await existingHandle.stat();
        if (
          !openedStats.isFile() ||
          openedStats.ino !== existing.ino ||
          openedStats.dev !== existing.dev ||
          !(await readPngSignature(existingHandle))
        ) {
          return 'unsafe';
        }
      } catch (error) {
        return errorCode(error) === 'ENOENT' ? 'deleted' : 'unsafe';
      } finally {
        await existingHandle?.close().catch(() => undefined);
      }
    }

    await fs.rename(tempPath, cachePath);
    tempExists = false;

    const stamp = new Date(sourceMtimeMs);
    try {
      await fs.utimes(cachePath, stamp, stamp);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return 'deleted';
      // 无法写入判新用的 mtime 时移除缓存，避免留下每次都显得陈旧的项。
      await fs.unlink(cachePath).catch(() => undefined);
      return 'error';
    }
    return 'written';
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? 'deleted' : 'error';
  } finally {
    if (tempExists) await fs.unlink(tempPath).catch(() => undefined);
  }
}

/**
 * 把图像缩放到最长边不超过 96 像素并编码为 PNG；同时核对 PNG 实际像素尺寸，
 * 兼容高 DPI 下 DIP 尺寸与真实像素不一致的情况，按实际像素继续缩小后重试。
 * 失败返回 null。
 */
function encodeThumbnailPng(image: ThumbnailImageLike): Buffer | null {
  try {
    if (image.isEmpty()) return null;
    let current = image;
    for (let attempt = 0; attempt < MAX_THUMBNAIL_ENCODE_ATTEMPTS; attempt += 1) {
      if (current.isEmpty()) return null;
      const size = current.getSize();
      if (
        !Number.isFinite(size.width) ||
        !Number.isFinite(size.height) ||
        size.width <= 0 ||
        size.height <= 0
      ) {
        return null;
      }
      const longest = Math.max(size.width, size.height);
      if (longest > THUMBNAIL_MAX_EDGE) {
        const scale = THUMBNAIL_MAX_EDGE / longest;
        const width = Math.max(
          1,
          Math.min(THUMBNAIL_MAX_EDGE, Math.round(size.width * scale)),
        );
        const height = Math.max(
          1,
          Math.min(THUMBNAIL_MAX_EDGE, Math.round(size.height * scale)),
        );
        current = current.resize({ width, height, quality: 'best' });
        continue;
      }
      const png = current.toPNG();
      if (
        !Buffer.isBuffer(png) ||
        png.length === 0 ||
        png.length > MAX_THUMBNAIL_CACHE_BYTES
      ) {
        return null;
      }
      const dimensions = readPngDimensions(png);
      if (dimensions === null) return null;
      const actualLongest = Math.max(dimensions.width, dimensions.height);
      if (actualLongest <= THUMBNAIL_MAX_EDGE) return png;
      // DIP 尺寸未超限但实际像素超限：按实际像素比例缩小 DIP 尺寸后重试。
      const pixelScale = THUMBNAIL_MAX_EDGE / actualLongest;
      const width = Math.floor(size.width * pixelScale);
      const height = Math.floor(size.height * pixelScale);
      if (width < 1 || height < 1) return null;
      if (width >= size.width && height >= size.height) return null;
      current = current.resize({ width, height, quality: 'best' });
    }
    return null;
  } catch {
    return null;
  }
}

/** 把 PNG 字节编码为 data URL。 */
function toDataUrl(png: Buffer): string {
  return `${PNG_DATA_URL_PREFIX}${png.toString('base64')}`;
}

/**
 * 桌面原件服务：复制原件到系统文件剪贴板、读取或生成缩略图。
 * 所有入口都先经后端解析文件标识，再逐段核验原件路径；不接收也不信任渲染进程给出的路径。
 */
export class DesktopFileService {
  private readonly options: DesktopFileServiceOptions;

  constructor(options: DesktopFileServiceOptions) {
    this.options = options;
  }

  /** 通过后端子进程解析文件标识；失败时记日志并返回 null。 */
  private async resolveRef(fileId: string): Promise<DesktopFileRef | null> {
    try {
      return await this.options.resolveFile(fileId);
    } catch (error) {
      this.options.onError?.('resolve', fileId, error);
      return null;
    }
  }

  /** 复制项目原件为 Windows 文件剪贴板对象；成功返回 true，任何校验或写入失败返回 false。 */
  async copyFile(fileId: unknown): Promise<boolean> {
    if (!isValidFileId(fileId)) return false;
    const ref = await this.resolveRef(fileId);
    if (ref === null) return false;
    const target = resolveDesktopTarget(ref, fileId);
    if (target === null) return false;
    const verified = await verifyOriginalFile(target);
    if (verified === null) return false;
    try {
      await this.options.writeFileClipboard(verified.target.absolutePath);
      return true;
    } catch (error) {
      this.options.onError?.('copy', fileId, error);
      return false;
    }
  }

  /**
   * 读取或生成缩略图，返回 `data:image/png;base64,...`；无效标识、缺失原件、
   * 链接或不安全缓存项返回 null。缓存按原件 mtime 判新并原子替换。
   */
  async thumbnail(fileId: unknown): Promise<string | null> {
    if (!isValidFileId(fileId)) return null;
    const ref = await this.resolveRef(fileId);
    if (ref === null) return null;
    const target = resolveDesktopTarget(ref, fileId);
    if (target === null) return null;
    if (!isThumbnailEligible(target.relativePath)) return null;
    const initial = await verifyOriginalFile(target);
    if (initial === null) return null;
    const sourceMtimeMs = Math.floor(initial.stats.mtimeMs);

    const directory = await ensureThumbnailDirectory(initial.target.root);
    if (directory === null) return null;
    const cachePath = path.join(directory, `${fileId}${THUMBNAIL_FILE_SUFFIX}`);

    const cached = await readFreshCache(cachePath, sourceMtimeMs);
    if (cached.status === 'unsafe') return null;
    if (cached.status === 'fresh') return toDataUrl(cached.bytes);

    const size = { width: THUMBNAIL_MAX_EDGE, height: THUMBNAIL_MAX_EDGE };
    let image: ThumbnailImageLike | null;
    try {
      image = await this.options.createThumbnail(initial.target.absolutePath, size);
    } catch (error) {
      this.options.onError?.('thumbnail', fileId, error);
      return null;
    }
    if (image === null || image === undefined) return null;
    const png = encodeThumbnailPng(image);
    if (png === null) return null;
    const dataUrl = toDataUrl(png);

    // 生成期间原件可能被修改或删除：变化时不缓存旧图，删除时不返回结果。
    const current = await verifyOriginalFile(initial.target);
    if (current === null) return null;
    if (Math.floor(current.stats.mtimeMs) !== sourceMtimeMs) return dataUrl;

    const written = await writeThumbnailCache(cachePath, png, sourceMtimeMs);
    if (written === 'unsafe') return null;
    if (written === 'error') this.options.onError?.('thumbnail-cache', fileId, new Error('缓存写入失败'));
    return dataUrl;
  }
}
