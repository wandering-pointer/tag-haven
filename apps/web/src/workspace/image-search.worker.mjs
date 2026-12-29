/** 工作台图片检索。线程每次只处理一个查询，取消时直接销毁。 */
import { SIDE, describe, createRanking } from './image-search.mjs';
import { LEGACY_INDEX_VERSION, legacyIndex, partition, readPart, decodePart, encodePart } from './image-index.mjs';

// 查询和原件均按白底缩放，保持颜色特征一致。
let ctx;
// 工作台只展示前十二项。
const RESULT_LIMIT = 12;
let receive;

/** 缓存原始缩图像素，重建积分图比缓存积分图节省约三分之二空间。 */
async function pixels(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    ctx ??= new OffscreenCanvas(SIDE, SIDE).getContext('2d', { willReadFrequently: true });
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

/** 单线程和并行分片使用同一套扫描逻辑。 */
function scan(ranking, records) {
  for (const { id, rgba, aspect, order } of records) {
    ranking.add({ id, ...describe(rgba, aspect) }, order);
  }
}

/** 同一端口同时只处理一个分片，确认完成后才分配下一片。 */
function createScanner(port, query) {
  const slot = {
    ready: Promise.resolve(),
    send(message, buffers = []) {
      slot.ready = new Promise(resolve => {
        port.onmessage = ({ data }) => resolve(data);
        port.postMessage(message, buffers);
      });
    },
  };
  slot.send({ type: 'init', query });
  return slot;
}

// 少量预读让本机请求和计算重叠，按分片编号匹配回复，同一片先读后写。
const READ_AHEAD = 3;
const pending = new Map();

/** 页面沿用项目请求客户端，工作线程按片等待读写完成。 */
function exchange(part, bytes) {
  return new Promise(resolve => {
    pending.set(part, resolve);
    self.postMessage({ type: 'part', part, bytes }, bytes ? [bytes] : []);
  });
}

/** 旧缓存只用于首次迁移，所有新写入均通过项目服务。 */
async function run({ blob, files, scope, inventory, refresh, clearOnly, layout, ports = [] }) {
  const start = performance.now();
  let ranking;
  let pool = [];
  if (blob) {
    const query = await pixels(blob).catch(() => undefined);
    if (!query) {
      self.postMessage({ type: 'invalid' });
      return;
    }
    const target = describe(query.rgba, query.aspect);
    ranking = createRanking(target, layout);
    pool = ports.map(port => createScanner(port, target));
  }
  const parts = new Set(inventory?.parts);
  let legacy;
  let failed = !inventory;
  if (refresh) {
    await legacyIndex(scope, true).catch(() => self.postMessage({ type: 'legacyFailed' }));
  } else if (inventory && !inventory.exists) {
    legacy = await legacyIndex(scope).catch(() => undefined);
    if (legacy && inventory.version !== LEGACY_INDEX_VERSION) {
      self.postMessage({ type: 'incompatible', version: LEGACY_INDEX_VERSION });
      return;
    }
  }
  if (clearOnly) {
    self.postMessage({ type: 'done' });
    return;
  }
  let completed = 0;
  let reused = 0;
  let skipped = 0;
  const groups = partition(files);
  const names = groups.map((_, index) => index.toString(16).padStart(2, '0'));
  const reads = new Map();
  let next = 0;
  for (const [index, group] of groups.entries()) {
    while (next < names.length && reads.size < READ_AHEAD) {
      const part = names[next++];
      if (parts.has(part)) reads.set(part, exchange(part));
    }
    const name = names[index];
    let previous = new Map();
    if (parts.has(name)) {
      const bytes = await reads.get(name);
      reads.delete(name);
      if (bytes) previous = await decodePart(bytes).catch(() => new Map());
      else failed = true;
    } else if (legacy && group.length) {
      previous = await readPart(legacy, String(index)).catch(() => new Map());
    }
    const records = [];
    let dirty = previous.size !== group.length || (!!legacy && group.length > 0);
    for (const { id, stamp, order } of group) {
      let image = previous.get(id);
      if (image?.stamp === stamp) {
        reused++;
      } else {
        dirty = true;
        image = await load(id);
      }
      if (image) {
        records.push({ id, stamp, ...image, order });
      } else {
        skipped++;
      }
      completed++;
      if (dirty) self.postMessage({ type: 'progress', completed, reused, skipped });
    }
    if (inventory && dirty) {
      const bytes = await (await encodePart(records)).arrayBuffer();
      if (!await exchange(name, bytes)) failed = true;
    }
    if (ranking && records.length) {
      if (pool.length) {
        // 每个子线程一次只接收一片，避免积压整库缩图。
        const slot = await Promise.race(pool.map(slot => slot.ready.then(() => slot)));
        // 同一分片的多张缩图共享缓冲区，完成写盘后再转移。
        const buffers = [...new Set(records.map(record => record.rgba.buffer))];
        slot.send({ type: 'scan', records }, buffers);
      } else {
        scan(ranking, records);
      }
    }
    if (group.length && !dirty) self.postMessage({ type: 'progress', completed, reused, skipped });
  }
  await Promise.all(pool.map(async slot => {
    await slot.ready;
    slot.send({ type: 'collect' });
    ranking.merge(await slot.ready);
  }));
  if (failed) self.postMessage({ type: 'volatile' });
  if (legacy && !failed && !skipped) {
    await legacyIndex(scope, true).catch(() => self.postMessage({ type: 'legacyFailed' }));
  }
  const hits = ranking?.finish().slice(0, RESULT_LIMIT)
    .map(({ item, box }) => ({ id: item.id, box: [box.x, box.y, box.w, box.h].map(v => v / SIDE) }));
  self.postMessage({ type: 'done', hits, ms: Math.round(performance.now() - start) });
}

// 计算线程只参与粗排，不访问项目、磁盘或页面。
function connect(port) {
  let local;
  port.onmessage = ({ data }) => {
    if (data.type === 'init') {
      local = createRanking(data.query);
      port.postMessage(null);
    } else if (data.type === 'scan') {
      scan(local, data.records);
      port.postMessage(null);
    } else if (data.type === 'collect') {
      const candidates = local.candidates();
      port.postMessage(candidates, candidates.map(hit => hit.item.sums.buffer));
    }
  };
}

self.onmessage = ({ data }) => {
  if (data.type === 'connect') {
    connect(data.port);
  } else if (data.type === 'start') {
    run(data).catch(() => self.postMessage({ type: 'failed' }));
  } else if (data.type === 'part') {
    pending.get(data.part)?.(data.result);
    pending.delete(data.part);
  } else if (data.type === 'preview') {
    receive(data.blob);
  }
};
