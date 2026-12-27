/**
 * 受限预览读取服务（纯文本与常见位图图片）。
 *
 * 调用方只传已授权的项目根、当前快照与文件标识；本模块按项目与文件身份重新定位原件，
 * 逐段拒绝链接、重解析点与非普通文件，限制读取字节数（文本上限 1 MiB，图片上限 32 MiB）。
 * 文本按严格 UTF-8 校验并返回截断标记；
 * 图片按文件头识别 PNG/JPEG（含 JFIF/JPE）/GIF/WebP/BMP/AVIF/ICO 并返回带明确 MIME 的字节，
 * 拒绝 SVG 等活动内容。
 * 不渲染 Markdown、不执行源文件、不写盘，也不修改入参。
 */

import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { ProjectSnapshot } from '../repositories/project-files.js';
import {
  PROJECT_FILES_DIRECTORY,
  isPathContained,
  normalizeComparablePath,
  validateRelativePath,
} from '../lib/project-path.js';

/** 预览默认最多读取的字节数（256 KiB）。 */
export const DEFAULT_PREVIEW_MAX_BYTES = 262144;

/** 文本预览允许请求的最大字节数（1 MiB）。 */
export const MAX_PREVIEW_MAX_BYTES = 1048576;

/** 图片预览允许请求的最大字节数（32 MiB）。 */
export const MAX_IMAGE_PREVIEW_MAX_BYTES = 33554432;

/** 图片预览默认最多读取的字节数；图片按完整文件读取，不截断，因此默认取上限 32 MiB。 */
export const DEFAULT_IMAGE_PREVIEW_MAX_BYTES = MAX_IMAGE_PREVIEW_MAX_BYTES;

/** 请求参数错误对应的 HTTP 状态码。 */
const HTTP_BAD_REQUEST = 400;

/** 原件不存在对应的 HTTP 状态码。 */
const HTTP_NOT_FOUND = 404;

/** 项目归属不一致对应的 HTTP 状态码。 */
const HTTP_CONFLICT = 409;

/** 内容不是可安全展示的 UTF-8 文本对应的 HTTP 状态码。 */
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;

/** 请求内容超过允许上限对应的 HTTP 状态码。 */
const HTTP_CONTENT_TOO_LARGE = 413;

/** 仅读打开标志；有 O_NOFOLLOW 的平台额外拒绝最终路径是链接。 */
const READ_ONLY_OPEN_FLAGS =
  fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

/** 预读时在字节上限之外多读的字节数，用于判断文件是否还有后续内容。 */
const TRUNCATION_PROBE_BYTES = 1;

/** 预览错误类别，供接入层区分参数错误、归属不符与二进制内容。 */
export type PreviewErrorCode =
  | 'INVALID_INPUT'
  | 'PROJECT_MISMATCH'
  | 'FILE_NOT_FOUND'
  | 'UNSAFE_PATH'
  | 'UNSAFE_FILE'
  | 'BINARY_CONTENT'
  | 'UNSUPPORTED_IMAGE'
  | 'IMAGE_TOO_LARGE';

/** 每个错误类别对应的 HTTP 状态码。 */
const PREVIEW_ERROR_STATUS_CODES: Readonly<Record<PreviewErrorCode, number>> = {
  INVALID_INPUT: HTTP_BAD_REQUEST,
  PROJECT_MISMATCH: HTTP_CONFLICT,
  FILE_NOT_FOUND: HTTP_NOT_FOUND,
  UNSAFE_PATH: HTTP_BAD_REQUEST,
  UNSAFE_FILE: HTTP_CONFLICT,
  BINARY_CONTENT: HTTP_UNSUPPORTED_MEDIA_TYPE,
  UNSUPPORTED_IMAGE: HTTP_UNSUPPORTED_MEDIA_TYPE,
  IMAGE_TOO_LARGE: HTTP_CONTENT_TOO_LARGE,
};

/** 文本预览可预期错误；消息为中文且不包含绝对路径，可直接交给统一错误处理。 */
export class PreviewError extends Error {
  /** 错误类别。 */
  readonly code: PreviewErrorCode;

  /** 建议的 HTTP 状态码。 */
  readonly statusCode: number;

  constructor(code: PreviewErrorCode, message: string) {
    super(message);
    this.name = 'PreviewError';
    this.code = code;
    this.statusCode = PREVIEW_ERROR_STATUS_CODES[code];
  }
}

/** 受限文本预览请求；只接受服务端已授权的根、当前项目快照与文件标识。 */
export interface PreviewRequest {
  /** 服务端显式配置的项目根绝对路径；不来自客户端。 */
  readonly root: string;
  /** 当前会话的项目标识；必须与快照清单和文件元数据一致。 */
  readonly projectId: string;
  /** 当前项目快照（清单、逐文件元数据与缺失原件标识）。 */
  readonly snapshot: ProjectSnapshot;
  /** 要预览的文件标识，必须存在于快照的逐文件元数据中。 */
  readonly fileId: string;
  /** 最多读取的字节数，缺省为 DEFAULT_PREVIEW_MAX_BYTES。 */
  readonly maxBytes?: number;
}

/** 受限文本预览结果；文本是已校验的 UTF-8 纯文本，未做 Markdown 渲染或 HTML 清理。 */
export interface TextPreview {
  /** 被预览文件的项目内标识。 */
  readonly fileId: string;
  /** 被预览文件的相对路径（相对文件根，使用 `/` 分段）。 */
  readonly relativePath: string;
  /** 纯文本内容；截断时只保留完整字符，并已去掉 BOM。 */
  readonly text: string;
  /** 文件是否还有超出读取上限的内容。 */
  readonly truncated: boolean;
  /** 本次实际使用的字节上限。 */
  readonly maxBytes: number;
}

/** 图片预览支持的 MIME 类型；由文件头识别，不看扩展名。 */
export type ImagePreviewContentType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'image/bmp'
  | 'image/avif'
  | 'image/x-icon';

/** 受限图片预览结果：只能是受支持的位图格式，字节完整且未截断。 */
export interface ImagePreview {
  /** 原件字节；完整图片内容，不截断。 */
  readonly bytes: Buffer;
  /** 由文件头明确识别的图片 MIME 类型。 */
  readonly contentType: ImagePreviewContentType;
}

/** PNG 文件头签名（8 字节）。 */
const PNG_SIGNATURE: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** JPEG 文件头：SOI 标记后紧接段起始标记 0xFF。 */
const JPEG_SIGNATURE: readonly number[] = [0xff, 0xd8, 0xff];

/** WebP 文件头：`RIFF` + 4 字节长度 + `WEBP`，共 12 字节。 */
const RIFF_SIGNATURE: readonly number[] = [0x52, 0x49, 0x46, 0x46];
const WEBP_SIGNATURE: readonly number[] = [0x57, 0x45, 0x42, 0x50];
const WEBP_HEADER_LENGTH = 12;

/** GIF 文件头允许的两种版本标识。 */
const GIF_SIGNATURES: ReadonlyArray<readonly number[]> = [
  [0x47, 0x49, 0x46, 0x38, 0x37, 0x61],
  [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
];

/** BMP 文件头：`BM` 签名。 */
const BMP_SIGNATURE: readonly number[] = [0x42, 0x4d];

/** BMP 文件头最小长度：14 字节文件头 + 4 字节 DIB 头长度。 */
const BMP_HEADER_MIN_BYTES = 18;

/** BMP 常见 DIB 头长度集合，用于降低误判。 */
const BMP_DIB_HEADER_SIZES: ReadonlySet<number> = new Set([12, 40, 52, 56, 64, 108, 124]);

/** BMP 位图文件头中 DIB 头长度字段的偏移。 */
const BMP_DIB_SIZE_OFFSET = 14;

/** AVIF 的 ISO BMFF `ftyp` 品牌标识。 */
const AVIF_BRANDS: readonly string[] = ['avif', 'avis'];

/** ISO BMFF `ftyp` 盒类型标识。 */
const FTYP_SIGNATURE: readonly number[] = [0x66, 0x74, 0x79, 0x70];

/** ISO BMFF 盒头的固定长度：4 字节大小 + 4 字节类型。 */
const BMFF_HEADER_LENGTH = 8;

/** ISO BMFF `ftyp` 盒的最小长度：盒头 + 主品牌 + 次版本号。 */
const FTYP_MIN_LENGTH = 16;

/** AVIF 品牌字符串长度。 */
const BRAND_LENGTH = 4;

/** ICO 文件头的固定长度：保留 2 字节 + 类型 2 字节 + 数量 2 字节。 */
const ICO_HEADER_LENGTH = 6;

/** ICO 每个目录项的固定长度。 */
const ICO_ENTRY_LENGTH = 16;

/** ICO 类型字段取值：1 表示图标。 */
const ICO_TYPE_ICON = 1;

/** 某个位置是否以给定签名字节序列开头；越界或不足时返回 false。 */
function matchesBytesAt(data: Buffer, offset: number, signature: readonly number[]): boolean {
  if (data.length < offset + signature.length) {
    return false;
  }
  for (let index = 0; index < signature.length; index += 1) {
    if (data[offset + index] !== signature[index]) {
      return false;
    }
  }
  return true;
}

/**
 * 按文件头识别受支持的位图格式，返回明确 MIME；不认识的内容（含 SVG、HTML 与文本）返回 null。
 * 接受 PNG、JPEG（含 JFIF/JPE）、GIF、WebP、BMP、AVIF 与 ICO，扩展名不参与判断。
 */
export function detectImageContentType(data: Buffer): ImagePreviewContentType | null {
  if (matchesBytesAt(data, 0, PNG_SIGNATURE)) {
    return 'image/png';
  }
  if (matchesBytesAt(data, 0, JPEG_SIGNATURE)) {
    return 'image/jpeg';
  }
  if (GIF_SIGNATURES.some((signature) => matchesBytesAt(data, 0, signature))) {
    return 'image/gif';
  }
  if (
    data.length >= WEBP_HEADER_LENGTH &&
    matchesBytesAt(data, 0, RIFF_SIGNATURE) &&
    matchesBytesAt(data, 8, WEBP_SIGNATURE)
  ) {
    return 'image/webp';
  }
  if (isBmp(data)) {
    return 'image/bmp';
  }
  if (isAvif(data)) {
    return 'image/avif';
  }
  if (isIco(data)) {
    return 'image/x-icon';
  }
  return null;
}

/** 判断是否为 BMP：`BM` 签名、完整文件头与已知 DIB 头长度。 */
function isBmp(data: Buffer): boolean {
  if (data.length < BMP_HEADER_MIN_BYTES || !matchesBytesAt(data, 0, BMP_SIGNATURE)) {
    return false;
  }
  return BMP_DIB_HEADER_SIZES.has(data.readUInt32LE(BMP_DIB_SIZE_OFFSET));
}

/** 判断是否为 AVIF：`ftyp` 盒的主品牌或兼容品牌包含 avif/avis。 */
function isAvif(data: Buffer): boolean {
  if (
    data.length < FTYP_MIN_LENGTH ||
    !matchesBytesAt(data, 4, FTYP_SIGNATURE)
  ) {
    return false;
  }
  const boxSize = data.readUInt32BE(0);
  if (boxSize < FTYP_MIN_LENGTH || boxSize > data.length) {
    return false;
  }
  const majorBrand = data.toString('latin1', BMFF_HEADER_LENGTH, BMFF_HEADER_LENGTH + BRAND_LENGTH);
  if (AVIF_BRANDS.includes(majorBrand)) {
    return true;
  }
  for (
    let offset = BMFF_HEADER_LENGTH + BRAND_LENGTH + BRAND_LENGTH;
    offset + BRAND_LENGTH <= boxSize;
    offset += BRAND_LENGTH
  ) {
    const brand = data.toString('latin1', offset, offset + BRAND_LENGTH);
    if (AVIF_BRANDS.includes(brand)) {
      return true;
    }
  }
  return false;
}

/** 判断是否为 ICO：保留字段为 0、类型为图标、数量至少为 1 且目录项完整。 */
function isIco(data: Buffer): boolean {
  if (data.length < ICO_HEADER_LENGTH) {
    return false;
  }
  if (data.readUInt16LE(0) !== 0 || data.readUInt16LE(2) !== ICO_TYPE_ICON) {
    return false;
  }
  const count = data.readUInt16LE(4);
  return count >= 1 && data.length >= ICO_HEADER_LENGTH + count * ICO_ENTRY_LENGTH;
}

/** 判断值是否为非数组的普通对象，用于运行时核对外部传入的结构。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 执行 lstat，不存在时返回 null，其他错误原样抛出。 */
async function lstatOrNull(targetPath: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

/** 校验并返回字节上限：缺省取给定默认值，必须为 1 到 maxAllowedBytes 的整数。 */
function resolveMaxBytes(
  maxBytes: number | undefined,
  defaultBytes: number,
  maxAllowedBytes: number,
): number {
  if (maxBytes === undefined) {
    return defaultBytes;
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > maxAllowedBytes) {
    throw new PreviewError(
      'INVALID_INPUT',
      `预览字节上限必须为 1 到 ${maxAllowedBytes} 的整数`,
    );
  }
  return maxBytes;
}

/** 校验项目根：必须为已存在、非链接的绝对目录，返回其规范路径。 */
async function resolveAuthorizedRoot(root: unknown): Promise<string> {
  if (typeof root !== 'string' || root.trim().length === 0 || !path.isAbsolute(root)) {
    throw new PreviewError('INVALID_INPUT', '项目根必须为已存在的绝对路径');
  }
  const resolved = path.resolve(root);
  let stats: import('node:fs').Stats | null;
  try {
    stats = await lstatOrNull(resolved);
  } catch {
    throw new PreviewError('INVALID_INPUT', '项目根不可访问');
  }
  if (stats === null) {
    throw new PreviewError('INVALID_INPUT', '项目根不存在');
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new PreviewError('INVALID_INPUT', '项目根必须为非链接目录');
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(resolved);
  } catch {
    throw new PreviewError('INVALID_INPUT', '项目根不可访问');
  }
  return canonicalRoot;
}

/** 核对快照顶层结构，避免畸形快照导致后续按错误身份读取；不合法时抛出 INVALID_INPUT。 */
function assertSnapshotShape(snapshot: unknown): asserts snapshot is ProjectSnapshot {
  if (!isRecord(snapshot)) {
    throw new PreviewError('INVALID_INPUT', '项目快照必须为对象');
  }
  if (!isRecord(snapshot.manifest) || typeof snapshot.manifest.projectId !== 'string') {
    throw new PreviewError('INVALID_INPUT', '项目快照缺少有效的项目清单');
  }
  if (!Array.isArray(snapshot.files)) {
    throw new PreviewError('INVALID_INPUT', '项目快照的文件列表必须为数组');
  }
  if (!Array.isArray(snapshot.missingIds)) {
    throw new PreviewError('INVALID_INPUT', '项目快照的缺失列表必须为数组');
  }
}

/** 核对快照清单与请求项目一致，且快照内目标文件身份唯一并属于该项目。 */
function locateFile(
  snapshot: ProjectSnapshot,
  projectId: string,
  fileId: string,
): { relativePath: string } {
  if (snapshot.manifest.projectId !== projectId) {
    throw new PreviewError('PROJECT_MISMATCH', '请求项目与项目清单不一致');
  }
  if (snapshot.missingIds.includes(fileId)) {
    throw new PreviewError('FILE_NOT_FOUND', '原件不存在或已被标记缺失');
  }
  const matches = snapshot.files.filter(
    (file) => isRecord(file) && (file as { fileId?: unknown }).fileId === fileId,
  );
  if (matches.length === 0) {
    throw new PreviewError('FILE_NOT_FOUND', '文件中不存在该文件标识');
  }
  if (matches.length > 1) {
    throw new PreviewError('INVALID_INPUT', '项目快照包含重复的文件标识');
  }
  const file = matches[0] as {
    projectId?: unknown;
    fileId?: unknown;
    relativePath?: unknown;
  };
  if (file.projectId !== projectId) {
    throw new PreviewError('PROJECT_MISMATCH', '目标文件不属于当前项目');
  }
  if (typeof file.relativePath !== 'string') {
    throw new PreviewError('INVALID_INPUT', '目标文件的相对路径无效');
  }
  return { relativePath: file.relativePath };
}

/**
 * 在已授权的项目根内逐段定位原件：拒绝链接、重解析点、非目录中间层与非普通最终文件。
 * 返回可打开的绝对路径；任何路径越界都视为不安全路径。
 */
async function resolveOriginalPath(canonicalRoot: string, relativePath: string): Promise<string> {
  try {
    validateRelativePath(relativePath);
  } catch {
    throw new PreviewError('UNSAFE_PATH', '文件相对路径不合法或越出授权范围');
  }
  const rootRelativePath = `${PROJECT_FILES_DIRECTORY}/${relativePath}`;
  const segments = rootRelativePath.split('/');
  let current = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? '';
    current = path.join(current, segment);
    if (!isPathContained(canonicalRoot, current)) {
      throw new PreviewError('UNSAFE_PATH', '文件相对路径越出授权范围');
    }
    let stats: import('node:fs').Stats | null;
    try {
      stats = await lstatOrNull(current);
    } catch {
      throw new PreviewError('UNSAFE_FILE', '原件路径不可访问');
    }
    if (stats === null) {
      throw new PreviewError('FILE_NOT_FOUND', '原件不存在');
    }
    if (stats.isSymbolicLink()) {
      throw new PreviewError('UNSAFE_FILE', '原件路径包含链接或重解析点');
    }
    let real: string;
    try {
      real = await fs.realpath(current);
    } catch {
      throw new PreviewError('UNSAFE_FILE', '原件路径无法确认');
    }
    if (normalizeComparablePath(real) !== normalizeComparablePath(current)) {
      throw new PreviewError('UNSAFE_FILE', '原件路径包含链接或重解析点');
    }
    const isLast = index === segments.length - 1;
    if (!isLast) {
      if (!stats.isDirectory()) {
        throw new PreviewError('UNSAFE_FILE', '原件路径包含非目录中间层');
      }
    } else if (!stats.isFile()) {
      throw new PreviewError('UNSAFE_FILE', '原件路径不是普通文件');
    }
  }
  return current;
}

/** 从已打开文件按上限读取字节，返回是否还有超出上限的后续内容。 */
async function readLimited(
  handle: import('node:fs/promises').FileHandle,
  maxBytes: number,
): Promise<{ data: Buffer; truncated: boolean }> {
  const readLimit = maxBytes + TRUNCATION_PROBE_BYTES;
  const buffer = Buffer.allocUnsafe(readLimit);
  let total = 0;
  while (total < readLimit) {
    const { bytesRead } = await handle.read(buffer, total, readLimit - total, null);
    if (bytesRead === 0) {
      break;
    }
    total += bytesRead;
  }
  const truncated = total > maxBytes;
  return { data: buffer.subarray(0, truncated ? maxBytes : total), truncated };
}

/**
 * 把已读取的字节严格解码为 UTF-8 文本。
 * 含 NUL 字节或非法 UTF-8 序列时视为二进制内容拒绝；截断导致的末尾不完整字符被丢弃。
 */
function decodeStrictUtf8(data: Buffer, truncated: boolean): string {
  if (data.includes(0)) {
    throw new PreviewError('BINARY_CONTENT', '文件内容不是可展示的文本');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    // 截断时用流式模式只输出完整字符，末尾被切断的多字节序列保留不输出；
    // 未截断时必须完整解码，任何残缺序列都判为非法 UTF-8。
    return truncated ? decoder.decode(data, { stream: true }) : decoder.decode(data);
  } catch {
    throw new PreviewError('BINARY_CONTENT', '文件内容不是可展示的文本');
  }
}

/** 已打开并核对过的原件。 */
interface OpenOriginal {
  /** 只读文件句柄，调用方负责关闭。 */
  handle: import('node:fs/promises').FileHandle;
  /** 文件相对文件根的路径。 */
  relativePath: string;
  /** 本次允许读取的字节上限。 */
  maxBytes: number;
}

/** 定位原件所需的请求：与预览共用项目、文件身份与授权根，不需要字节上限。 */
export type OriginalLocateRequest = Pick<PreviewRequest, 'root' | 'projectId' | 'snapshot' | 'fileId'>;

/** 已核验的安全原件路径；绝对路径只留在服务端，不返回给客户端。 */
export interface LocatedOriginal {
  /** 原件绝对路径，已确认位于项目 files 目录内且不含链接或重解析点。 */
  absolutePath: string;
  /** 原件相对文件根的路径。 */
  relativePath: string;
}

/**
 * 按项目快照、文件标识与授权根定位原件，完成与预览相同的路径安全核对：
 * 请求结构 → 请求项目与清单一致 → 文件标识存在且唯一、属于该项目、未被标记缺失 →
 * 相对路径语法 → 授权根内逐段链接、重解析点与普通文件核对。
 * 只返回已核验的路径，不打开文件；系统默认程序打开与预览共用此入口。
 */
export async function resolveProjectOriginal(
  request: OriginalLocateRequest,
): Promise<LocatedOriginal> {
  if (!isRecord(request)) {
    throw new PreviewError('INVALID_INPUT', '预览请求必须为对象');
  }
  const { root, projectId, snapshot, fileId } = request;
  if (typeof projectId !== 'string' || projectId.trim().length === 0) {
    throw new PreviewError('INVALID_INPUT', '项目标识无效');
  }
  if (typeof fileId !== 'string' || fileId.trim().length === 0) {
    throw new PreviewError('INVALID_INPUT', '文件标识无效');
  }
  assertSnapshotShape(snapshot);
  const target = locateFile(snapshot, projectId, fileId);
  const canonicalRoot = await resolveAuthorizedRoot(root);
  const absolutePath = await resolveOriginalPath(canonicalRoot, target.relativePath);
  return { absolutePath, relativePath: target.relativePath };
}

/**
 * 校验请求并按项目快照、文件标识与授权根定位并打开原件，完成全部路径与类型安全核对。
 * 文本与图片预览共用此入口：请求结构 → 请求项目与清单一致 → 文件标识存在且唯一、
 * 属于该项目、未被标记缺失 → 相对路径语法 → 授权根内逐段链接、重解析点与普通文件核对 →
 * 只读打开并核对打开后的目标仍在同一路径。失败时抛出带 code 与 statusCode 的 PreviewError。
 */
async function openOriginal(
  request: PreviewRequest,
  defaultMaxBytes: number,
  maxAllowedBytes: number,
): Promise<OpenOriginal> {
  if (!isRecord(request)) {
    throw new PreviewError('INVALID_INPUT', '预览请求必须为对象');
  }
  const maxBytes = resolveMaxBytes(request.maxBytes, defaultMaxBytes, maxAllowedBytes);
  const { absolutePath, relativePath } = await resolveProjectOriginal(request);

  let handle: import('node:fs/promises').FileHandle;
  try {
    handle = await fs.open(absolutePath, READ_ONLY_OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new PreviewError('FILE_NOT_FOUND', '原件不存在');
    }
    throw new PreviewError('UNSAFE_FILE', '原件无法打开或路径不受支持');
  }

  try {
    let stats: import('node:fs').Stats;
    try {
      stats = await handle.stat();
    } catch {
      throw new PreviewError('UNSAFE_FILE', '原件无法确认');
    }
    if (!stats.isFile()) {
      throw new PreviewError('UNSAFE_FILE', '原件路径不是普通文件');
    }
    let realAfterOpen: string;
    try {
      realAfterOpen = await fs.realpath(absolutePath);
    } catch {
      throw new PreviewError('UNSAFE_FILE', '原件路径无法确认');
    }
    if (normalizeComparablePath(realAfterOpen) !== normalizeComparablePath(absolutePath)) {
      throw new PreviewError('UNSAFE_FILE', '原件路径包含链接或重解析点');
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  return { handle, relativePath, maxBytes };
}

/**
 * 受限读取项目内某个文件的纯文本预览。
 *
 * 校验顺序：共用安全打开（请求与快照结构、项目一致、文件标识、相对路径、授权根内逐段链接与
 * 类型核对、只读打开）→ 限制字节数读取 → 严格 UTF-8 与 NUL 检查。
 * 任何失败抛出带 code 与 statusCode 的 PreviewError；不写盘。
 */
export async function previewTextFile(request: PreviewRequest): Promise<TextPreview> {
  const { handle, relativePath, maxBytes } = await openOriginal(
    request,
    DEFAULT_PREVIEW_MAX_BYTES,
    MAX_PREVIEW_MAX_BYTES,
  );
  try {
    let readResult: { data: Buffer; truncated: boolean };
    try {
      readResult = await readLimited(handle, maxBytes);
    } catch {
      throw new PreviewError('UNSAFE_FILE', '原件无法读取');
    }
    const text = decodeStrictUtf8(readResult.data, readResult.truncated);
    return {
      fileId: request.fileId,
      relativePath,
      text,
      truncated: readResult.truncated,
      maxBytes,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * 受限读取项目内某个位图图片的预览。
 *
 * 与 previewTextFile 使用同一请求参数（授权根、项目标识、当前快照、文件标识与可选字节上限）。
 * 图片上限为 32 MiB（文本上限保持 1 MiB）；图片必须按完整文件读取，超出上限时拒绝而不是截断；
 * 按文件头只识别 PNG、JPEG（含 JFIF/JPE）、
 * GIF、WebP、BMP、AVIF 与 ICO，SVG、HTML 等活动内容与其他格式一律拒绝，返回明确 MIME 与原始字节。
 * 任何失败抛出带 code 与 statusCode 的 PreviewError；不写盘。
 */
export async function previewImageFile(request: PreviewRequest): Promise<ImagePreview> {
  const { handle, maxBytes } = await openOriginal(
    request,
    DEFAULT_IMAGE_PREVIEW_MAX_BYTES,
    MAX_IMAGE_PREVIEW_MAX_BYTES,
  );
  try {
    let stats: import('node:fs').Stats;
    try {
      stats = await handle.stat();
    } catch {
      throw new PreviewError('UNSAFE_FILE', '原件无法确认');
    }
    if (!stats.isFile()) {
      throw new PreviewError('UNSAFE_FILE', '原件路径不是普通文件');
    }
    if (stats.size > maxBytes) {
      throw new PreviewError(
        'IMAGE_TOO_LARGE',
        `图片大小超过预览上限（${maxBytes} 字节）`,
      );
    }
    let readResult: { data: Buffer; truncated: boolean };
    try {
      readResult = await readLimited(handle, maxBytes);
    } catch {
      throw new PreviewError('UNSAFE_FILE', '原件无法读取');
    }
    if (readResult.truncated) {
      throw new PreviewError(
        'IMAGE_TOO_LARGE',
        `图片大小超过预览上限（${maxBytes} 字节）`,
      );
    }
    const contentType = detectImageContentType(readResult.data);
    if (contentType === null) {
      throw new PreviewError(
        'UNSUPPORTED_IMAGE',
        '不支持的图片格式，仅支持 PNG、JPEG、GIF、WebP、BMP、AVIF 与 ICO',
      );
    }
    return { bytes: readResult.data, contentType };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
