/** 以归一化坐标扫描候选区域，长宽比单独保存，避免把方形截图当成整幅长图。 */
export const SIDE = 48;
// 积分图预留首行首列，区域求和无需处理边界分支。
const STRIDE = SIDE + 1;
const CHANNELS = 3;
// 粗排比较大色块，精排再看局部细节。
const COARSE = 4;
const FINE = 8;
const SHORTLIST = 32;
// 单格差异封顶，限制涂鸦或水印对总距离的影响。
const MAX_ERROR = 105;
// 长边相对于原图对应边的比例。
const SCALES = [1, 0.84, 0.7, 0.58, 0.48, 0.4, 0.33, 0.27, 0.22];
const FULL = { x: 0, y: 0, w: SIDE, h: SIDE };

/** 从白底缩略图生成三通道积分图。 */
export function describe(rgba, aspect) {
  const sums = new Int32Array(STRIDE * STRIDE * CHANNELS);
  for (let y = 1; y <= SIDE; y++) {
    for (let x = 1; x <= SIDE; x++) {
      const at = (y * STRIDE + x) * CHANNELS;
      const pixel = ((y - 1) * SIDE + x - 1) * 4;
      for (let c = 0; c < CHANNELS; c++) {
        const i = at + c;
        sums[i] = rgba[pixel + c] + sums[i - CHANNELS] +
          sums[i - STRIDE * CHANNELS] - sums[i - (STRIDE + 1) * CHANNELS];
      }
    }
  }
  return { sums, aspect };
}

/** 将查询图压成等面积网格。 */
function grid({ sums }, size) {
  const step = SIDE / size;
  const values = [];
  for (let y = 0; y < SIDE; y += step) {
    for (let x = 0; x < SIDE; x += step) {
      const start = (y * STRIDE + x) * CHANNELS;
      for (let c = 0; c < CHANNELS; c++) {
        const a = start + c;
        const b = a + step * CHANNELS;
        values.push((sums[a] - sums[b] - sums[a + step * STRIDE * CHANNELS] +
          sums[b + step * STRIDE * CHANNELS]) / (step * step));
      }
    }
  }
  return values;
}

/** 同尺寸窗口共用每格的四角偏移与面积，按行存储以保持原有求和顺序。 */
function windowGrid(size, w, h) {
  const cells = [];
  for (let row = 0; row < size; row++) {
    const top = Math.round(row * h / size);
    const bottom = Math.round((row + 1) * h / size);
    for (let col = 0; col < size; col++) {
      const left = Math.round(col * w / size);
      const right = Math.round((col + 1) * w / size);
      const a = (top * STRIDE + left) * CHANNELS;
      const b = (top * STRIDE + right) * CHANNELS;
      const offset = (bottom - top) * STRIDE * CHANNELS;
      cells.push(a, b, a + offset, b + offset, (right - left) * (bottom - top));
    }
  }
  return new Int32Array(cells);
}

// 粗排反复使用相同尺寸，精排只在少量入围窗口中调整边界。
const grids = new Map();
function cellsFor(size, w, h) {
  const key = (size * STRIDE + w) * STRIDE + h;
  let cells = grids.get(key);
  if (!cells) {
    cells = windowGrid(size, w, h);
    grids.set(key, cells);
  }
  return cells;
}

/** 三通道共用角点地址，保留逐通道除法避免舍入误差影响同分排名。 */
function distance(sums, target, cells, origin, limit) {
  let error = 0;
  let index = 0;
  for (let i = 0; i < cells.length;) {
    const a = origin + cells[i++];
    const b = origin + cells[i++];
    const c = origin + cells[i++];
    const d = origin + cells[i++];
    const area = cells[i++];
    const red = sums[a] - sums[b] - sums[c] + sums[d];
    const green = sums[a + 1] - sums[b + 1] - sums[c + 1] + sums[d + 1];
    const blue = sums[a + 2] - sums[b + 2] - sums[c + 2] + sums[d + 2];
    const delta = Math.abs(red / area - target[index++]) +
      Math.abs(green / area - target[index++]) + Math.abs(blue / area - target[index++]);
    error += Math.min(MAX_ERROR, delta);
    if (error >= limit) return Infinity;
  }
  return error;
}

/** 覆盖两端，并让相邻采样点间距不超过窗口边长的六分之一（最小两像素）。 */
function positions(length) {
  const count = Math.ceil((SIDE - length) / Math.max(2, length / 6));
  return Array.from({ length: count + 1 }, (_, i) =>
    Math.round(i * (SIDE - length) / (count || 1)));
}

// 同一尺寸的扫描位置在全库复用。
const POSITIONS = Array.from({ length: SIDE + 1 }, (_, i) => positions(i));

/** 每幅图只保留一个粗排位置，保证候选不会被同一张图占满。 */
function locate(item, target, aspect, whole, limit) {
  let best = distance(item.sums, target, cellsFor(COARSE, SIDE, SIDE), 0, limit);
  let box = FULL;
  best = Math.min(best, limit);
  if (!whole && best > 0) {
    const ratio = aspect / item.aspect;
    for (const scale of SCALES) {
      const w = Math.round(SIDE * scale * Math.min(1, ratio));
      const h = Math.round(SIDE * scale * Math.min(1, 1 / ratio));
      if (Math.min(w, h) < FINE) break;
      const cells = cellsFor(COARSE, w, h);
      const xs = POSITIONS[w];
      for (const y of POSITIONS[h]) {
        for (const x of xs) {
          const error = distance(item.sums, target, cells, (y * STRIDE + x) * CHANNELS, best);
          if (error < best) {
            best = error;
            box = { x, y, w, h };
          }
        }
      }
    }
  }
  return { item, box, error: best };
}

/** 小范围调整四条边，补偿粗排时的尺度和位移误差。 */
function refine(hit, target) {
  let { x, y, w, h } = hit.box;
  let best = Infinity;
  // 从粗到细分别优化横向和纵向边界。
  for (const step of [2, 1]) {
    for (const horizontal of [true, false]) {
      const start = horizontal ? x : y;
      const end = start + (horizontal ? w : h);
      for (let a = start - step; a <= start + step; a += step) {
        for (let b = end - step; b <= end + step; b += step) {
          if (a < 0 || b > SIDE || b - a < FINE) continue;
          const region = horizontal ? [a, y, b - a, h] : [x, a, w, b - a];
          const [left, top, width, height] = region;
          const error = distance(hit.item.sums, target, cellsFor(FINE, width, height),
            (top * STRIDE + left) * CHANNELS, best);
          if (error < best) {
            best = error;
            [x, y, w, h] = region;
          }
        }
      }
    }
  }
  return { item: hit.item, box: { x, y, w, h }, error: best };
}

/** 分批扫描时只保留全局前 32 张的积分图，按原清单顺序打破平局。 */
export function createRanking(query, whole = false) {
  const coarse = grid(query, COARSE);
  const fine = grid(query, FINE);
  const hits = [];
  const byError = (a, b) => a.error - b.error || a.order - b.order;
  // 每个分区的前 32 名覆盖全局前 32 名，合并后才能精排。
  function merge(candidates) {
    hits.push(...candidates);
    hits.sort(byError);
    if (hits.length > SHORTLIST) hits.length = SHORTLIST;
  }
  return {
    merge,
    candidates: () => hits.slice(),
    add(item, order) {
      const last = hits.length === SHORTLIST ? hits.at(-1) : undefined;
      // 后来的同分项若原本排在前面，必须允许精确算到同分。
      const cutoff = last?.error ?? Infinity;
      const limit = last && order < last.order
        ? cutoff + Number.EPSILON * Math.max(1, cutoff)
        : cutoff;
      const hit = locate(item, coarse, query.aspect, whole, limit);
      if (hit.error >= limit) return;
      hit.order = order;
      merge([hit]);
    },
    finish() {
      // 精排同分时保持粗排顺序。
      return whole ? hits : hits.map(hit => refine(hit, fine)).sort((a, b) => a.error - b.error);
    },
  };
}

/** 对内存中的小批量图片使用相同的排名逻辑。 */
export function search(items, query, whole = false) {
  const ranking = createRanking(query, whole);
  items.forEach((item, index) => ranking.add(item, index));
  return ranking.finish();
}
