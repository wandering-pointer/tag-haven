/** 工作台图片检索。线程每次只处理一个查询，取消时直接销毁。 */
import { SIDE, describe, createRanking } from './image-search.mjs';
import { openIndex, partition, readPart, writePart } from './image-index.mjs';

// 查询和原件均按白底缩放，保持颜色特征一致。
const ctx = new OffscreenCanvas(SIDE, SIDE).getContext('2d', { willReadFrequently: true });
// 工作台只展示前十二项。
const RESULT_LIMIT = 12;
let receive;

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

/** 仅缺失或变更时向页面索取原件，每次最多保留一个待解码预览。 */
async function load(id) {
  const blob = await new Promise(resolve => {
    receive = resolve;
    self.postMessage({ type: 'load', id });
  });
  if (!blob) return;
  try {
    return await pixels(blob);
  } catch {
    return;
  }
}

/** 存储不可用时仍完成当次搜索，并提示用户。 */
async function run({ blob, files, scope, refresh, layout }) {
  const start = performance.now();
  let ranking;
  if (blob) {
    const query = await pixels(blob).catch(() => undefined);
    if (!query) {
      self.postMessage({ type: 'invalid' });
      return;
    }
    ranking = createRanking(describe(query.rgba, query.aspect), layout);
  }
  let directory;
  try {
    directory = await openIndex(scope, refresh);
  } catch {
    self.postMessage({ type: 'volatile' });
  }
  let completed = 0;
  let reused = 0;
  let skipped = 0;
  for (const [index, group] of partition(files).entries()) {
    const name = String(index);
    let previous = new Map();
    if (directory) {
      try {
        previous = await readPart(directory, name);
      } catch {
        self.postMessage({ type: 'volatile' });
      }
    }
    const records = [];
    let dirty = previous.size !== group.length;
    for (const { id, stamp, order } of group) {
      let image = previous.get(id);
      if (image?.stamp === stamp) {
        reused++;
      } else {
        dirty = true;
        image = await load(id);
      }
      if (image) {
        records.push({ id, stamp, ...image });
        ranking?.add({ id, ...describe(image.rgba, image.aspect) }, order);
      } else {
        skipped++;
      }
      completed++;
      if (dirty) self.postMessage({ type: 'progress', completed, reused, skipped });
    }
    if (directory && dirty) {
      try {
        await writePart(directory, name, records);
      } catch {
        self.postMessage({ type: 'volatile' });
      }
    }
    if (group.length && !dirty) self.postMessage({ type: 'progress', completed, reused, skipped });
  }
  const hits = ranking?.finish().slice(0, RESULT_LIMIT)
    .map(({ item, box }) => ({ id: item.id, box: [box.x, box.y, box.w, box.h].map(v => v / SIDE) }));
  self.postMessage({ type: 'done', hits, ms: Math.round(performance.now() - start) });
}

self.onmessage = ({ data }) => {
  if (data.type === 'start') {
    run(data).catch(() => self.postMessage({ type: 'failed' }));
  } else if (data.type === 'preview') {
    receive(data.blob);
  }
};
