/** 工作台图片检索。线程每次只处理一个查询，取消时直接销毁。 */
import { SIDE, describe, search } from './image-search.mjs';

// 查询和原件均按白底缩放，保持颜色特征一致。
const ctx = new OffscreenCanvas(SIDE, SIDE).getContext('2d', { willReadFrequently: true });
const items = [];
const RESULT_LIMIT = 12;
let query;

/** 缓存原始缩图像素，重建积分图比缓存积分图节省约三分之二空间。 */
async function pixels(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, SIDE, SIDE);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, SIDE, SIDE);
    return { rgba: ctx.getImageData(0, 0, SIDE, SIDE).data, aspect: bitmap.width / bitmap.height };
  } finally {
    bitmap.close();
  }
}

/** 主线程逐张提供预览，避免同时解码大量原图。 */
self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'start') {
      const image = await pixels(data.blob);
      query = describe(image.rgba, image.aspect);
      for (const { id, rgba, aspect } of data.cached) {
        items.push({ id, ...describe(rgba, aspect) });
      }
      self.postMessage({ type: 'next' });
    } else if (data.type === 'add') {
      const image = await pixels(data.blob);
      items.push({ id: data.id, ...describe(image.rgba, image.aspect) });
      self.postMessage({ type: 'next', image }, [image.rgba.buffer]);
    } else if (data.type === 'rank') {
      const start = performance.now();
      const hits = search(items, query, data.layout).slice(0, RESULT_LIMIT)
        .map(({ item, box }) => ({ id: item.id, box: [box.x, box.y, box.w, box.h].map(v => v / SIDE) }));
      self.postMessage({ type: 'done', hits, ms: Math.round(performance.now() - start) });
    }
  } catch {
    self.postMessage({ type: data.type === 'add' ? 'skip' : 'failed' });
  }
};
