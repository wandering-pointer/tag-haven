/** 工作线程使用来源私有文件系统，按项目分片，避免在主线程传递整库像素。 */
import { SIDE } from './image-search.mjs';

// 万张图片平均每片约 39 张，单片提交后即可在新任务中复用。
const PARTS = 256;
const PIXEL_BYTES = SIDE * SIDE * 4;
// 每片以四字节头长度、元数据、连续像素和校验摘要组成。
const HEADER_BYTES = 4;
const DIGEST_BYTES = 32;
const encoder = new TextEncoder();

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

/** 不保存原始项目路径，缩图规格变化时更换版本。 */
export async function openIndex(scope, refresh) {
  const root = await navigator.storage.getDirectory();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(scope)));
  const name = 'visual-v1-' + Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
  if (refresh) {
    try {
      await root.removeEntry(name, { recursive: true });
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
    }
  }
  return root.getDirectoryHandle(name, { create: true });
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

/** 关闭写入流后才替换旧片，取消时保留已提交的进度。 */
export async function writePart(directory, name, records) {
  const blob = await encodePart(records);
  const handle = await directory.getFileHandle(name, { create: true });
  const stream = await handle.createWritable();
  try {
    await stream.write(blob);
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
}
