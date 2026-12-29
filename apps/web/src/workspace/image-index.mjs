/** 项目搜图分片格式及旧版本地缓存迁移。 */
import { SIDE } from './image-search.mjs';

// 万张图片平均每片约 39 张，单片提交后即可在新任务中复用。
const PARTS = 256;
const PIXEL_BYTES = SIDE * SIDE * 4;
// 每片以四字节头长度、元数据、连续像素和校验摘要组成。
const HEADER_BYTES = 4;
const DIGEST_BYTES = 32;
const encoder = new TextEncoder();
// 浏览器私有缓存只发布过 v1，项目索引升版时不能跟随改变。
export const LEGACY_INDEX_VERSION = 1;

/** 按稳定标识分配文件，增删或改变排序不影响其余分片。 */
export function partition(files) {
  const groups = Array.from({ length: PARTS }, () => []);
  files.forEach(({ id, stamp }, order) => {
    let hash = 0;
    // 字符串滚动散列，仅用于分桶。
    for (const char of id) hash = Math.imul(hash, 31) + char.charCodeAt(0);
    groups[hash & (PARTS - 1)].push({ id, stamp, order });
  });
  return groups;
}

/** 只访问当前来源、当前项目对应的旧缓存，不再向浏览器写入新分片。 */
export async function legacyIndex(scope, remove = false) {
  if (!navigator.storage?.getDirectory) return;
  const root = await navigator.storage.getDirectory();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(scope)));
  const name = `visual-v${LEGACY_INDEX_VERSION}-` + Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
  try {
    if (remove) return await root.removeEntry(name, { recursive: true });
    return await root.getDirectoryHandle(name);
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }
}

/** 头部只保存标识、观察值签名和宽高比。 */
export async function encodePart(records) {
  const header = encoder.encode(JSON.stringify(records.map(({ id, stamp, aspect }) => [id, stamp, aspect])));
  const data = new Uint8Array(HEADER_BYTES + header.length + records.length * PIXEL_BYTES);
  new DataView(data.buffer).setUint32(0, header.length);
  data.set(header, HEADER_BYTES);
  records.forEach(({ rgba }, i) => data.set(rgba, HEADER_BYTES + header.length + i * PIXEL_BYTES));
  return new Blob([data, await crypto.subtle.digest('SHA-256', data)]);
}

/** 损坏的分片视为空，下一次成功写入即可修复。 */
export async function decodePart(buffer) {
  const size = buffer.byteLength - DIGEST_BYTES;
  const records = new Map();
  if (size < HEADER_BYTES) return records;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(buffer, 0, size)));
  const saved = new Uint8Array(buffer, size);
  if (!digest.every((byte, i) => byte === saved[i])) return records;
  const length = new DataView(buffer).getUint32(0);
  const offset = HEADER_BYTES + length;
  if (offset > size) return records;
  const rows = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, HEADER_BYTES, length)));
  if (offset + rows.length * PIXEL_BYTES !== size) return records;
  rows.forEach(([id, stamp, aspect], i) => {
    if (Number.isFinite(aspect) && aspect > 0) {
      records.set(id, { id, stamp, aspect, rgba: new Uint8ClampedArray(buffer, offset + i * PIXEL_BYTES, PIXEL_BYTES) });
    }
  });
  return records;
}

/** 只读取已存在的分片。 */
export async function readPart(directory, name) {
  try {
    const handle = await directory.getFileHandle(name);
    return await decodePart(await (await handle.getFile()).arrayBuffer());
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    return new Map();
  }
}
