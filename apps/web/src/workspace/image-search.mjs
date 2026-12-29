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
// 通道跨度接近满量程时，均匀灰层的可能遮盖率很低，沿用抗遮挡的颜色粗排。
const FILTER_RANGE = 218;
// 最低保留两成对比度，防止靠压平任意图案匹配近乎纯色的查询。
const MIN_GAIN = 0.2;
// 对偏离原始亮度和对比度的拟合略加惩罚，优先保留原色匹配。
const CENTER = 128;
const BIAS_WEIGHT = 0.03;
const GAIN_WEIGHT = 8 ** 2;
// 粗排位置误差相差不足一成时，精排同时复核第二个位置。
const RUNNER_UP_RATIO = 1.1;
// 精排时使用相邻网格的有向亮度差，限制水印附近的突变。
const EDGE_WEIGHT = 0.6;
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

/** 判断查询缩图能否由较浓的均匀灰层产生，忽略透明度通道。 */
function mayHaveFilter({ sums }) {
  let low = 255;
  let high = 0;
  const row = STRIDE * CHANNELS;
  for (let y = 1; y <= SIDE; y++) {
    for (let i = y * row + CHANNELS; i < (y + 1) * row; i++) {
      const value = sums[i] - sums[i - CHANNELS] - sums[i - row] + sums[i - row - CHANNELS];
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
  }
  return high - low < FILTER_RANGE;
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
  return new Float64Array(values);
}

/** 预存每行末尾的累计统计量，扫描时可逐行提前排除误差过大的窗口。 */
function targetGrid(query, size, filtered) {
  const values = grid(query, size);
  const rows = [];
  let sum = 0;
  let squares = GAIN_WEIGHT;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] - CENTER;
    sum += v;
    squares += v * v;
    if ((i + 1) % (size * CHANNELS) === 0) {
      const inverse = 1 / (i + 1 + BIAS_WEIGHT);
      rows.push({ inverse, mean: sum * inverse, variance: squares - sum * sum * inverse });
    }
  }
  return {
    values, rows, filtered, size,
    pixels: new Float64Array(values.length),
    previous: new Float64Array(size),
  };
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
function colorDistance(sums, target, cells, origin, limit) {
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

/** 灰层对三个通道施加相同的缩放和平移。按行拟合，部分行的最小残差是全窗下界。 */
function fittedDistance(sums, target, cells, origin, limit) {
  const { rows, values, pixels, size } = target;
  const fine = size === FINE;
  const squaredLimit = limit * limit / values.length;
  let colorError = 0;
  let sum = 0;
  let squares = GAIN_WEIGHT;
  let product = GAIN_WEIGHT;
  let gain = 1;
  let bias = 0;
  let error = 0;
  let index = 0;
  let i = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const a = origin + cells[i++];
      const b = origin + cells[i++];
      const c = origin + cells[i++];
      const d = origin + cells[i++];
      const area = cells[i++];
      const red = (sums[a] - sums[b] - sums[c] + sums[d]) / area - CENTER;
      const green = (sums[a + 1] - sums[b + 1] - sums[c + 1] + sums[d + 1]) / area - CENTER;
      const blue = (sums[a + 2] - sums[b + 2] - sums[c + 2] + sums[d + 2]) / area - CENTER;
      const qr = values[index] - CENTER;
      const qg = values[index + 1] - CENTER;
      const qb = values[index + 2] - CENTER;
      if (fine) {
        pixels[index] = red;
        pixels[index + 1] = green;
        pixels[index + 2] = blue;
      } else {
        // 局部涂改会干扰全窗拟合，保留原色误差作为另一条入围途径。
        const delta = Math.abs(red - qr) + Math.abs(green - qg) + Math.abs(blue - qb);
        colorError += Math.min(MAX_ERROR, delta);
      }
      index += CHANNELS;
      sum += red + green + blue;
      squares += red * red + green * green + blue * blue;
      product += red * qr + green * qg + blue * qb;
    }
    if (fine && y + 1 < size) continue;
    const row = rows[y];
    const variance = squares - sum * sum * row.inverse;
    const covariance = product - sum * row.mean;
    gain = Math.min(1, Math.max(MIN_GAIN, covariance / variance));
    bias = row.mean - gain * sum * row.inverse;
    error = row.variance + gain * (gain * variance - 2 * covariance);
    if (!fine && error >= squaredLimit && colorError >= limit) return Infinity;
  }
  // 将均方根误差换算成全窗通道误差之和，与原色距离比较。
  if (!fine) return Math.min(colorError, Math.sqrt(Math.max(0, error) * values.length));
  const plain = edgeDistance(target, 1, 0);
  return target.filtered ? Math.min(plain, edgeDistance(target, gain, bias)) : plain;
}

/** 相邻格亮度残差之差等于两图有向边缘之差，均匀亮度偏移在相减时抵消。 */
function edgeDistance({ pixels, values, size, previous }, gain, bias) {
  let error = 0;
  let left = 0;
  for (let i = 0, x = 0; i < values.length; i += CHANNELS, x = (x + 1) % size) {
    const r = pixels[i] * gain + bias + CENTER - values[i];
    const g = pixels[i + 1] * gain + bias + CENTER - values[i + 1];
    const b = pixels[i + 2] * gain + bias + CENTER - values[i + 2];
    const light = (r + 2 * g + b) / 4;
    const dx = x ? Math.abs(light - left) : 0;
    const dy = i >= size * CHANNELS ? Math.abs(light - previous[x]) : 0;
    error += Math.min(MAX_ERROR, Math.abs(r) + Math.abs(g) + Math.abs(b)) +
      EDGE_WEIGHT * Math.min(MAX_ERROR, dx + dy);
    previous[x] = left = light;
  }
  return error;
}

/** 仅在需要补偿滤镜时启用拟合粗排。 */
function distance(sums, target, cells, origin, limit) {
  return target.filtered
    ? fittedDistance(sums, target, cells, origin, limit)
    : colorDistance(sums, target.values, cells, origin, limit);
}

/** 覆盖两端，并让相邻采样点间距不超过窗口边长的六分之一（最小两像素）。 */
function positions(length) {
  const count = Math.ceil((SIDE - length) / Math.max(2, length / 6));
  return Array.from({ length: count + 1 }, (_, i) =>
    Math.round(i * (SIDE - length) / (count || 1)));
}

// 同一尺寸的扫描位置在全库复用。
const POSITIONS = Array.from({ length: SIDE + 1 }, (_, i) => positions(i));

/** 一张图只占一个名额。放宽初始上界，让不同分区都能保留误差接近的备选位置。 */
function locate(item, target, aspect, whole, limit) {
  let bound = whole ? limit : limit * RUNNER_UP_RATIO;
  let best = distance(item.sums, target, cellsFor(COARSE, SIDE, SIDE), 0, bound);
  let box = FULL;
  let alternate;
  bound = Math.min(bound, best * RUNNER_UP_RATIO);
  if (!whole && best > 0) {
    const ratio = aspect / item.aspect;
    for (const scale of SCALES) {
      const w = Math.round(SIDE * scale * Math.min(1, ratio));
      const h = Math.round(SIDE * scale * Math.min(1, 1 / ratio));
      if (Math.min(w, h) < FINE) break;
      if (w === SIDE && h === SIDE) continue;
      const cells = cellsFor(COARSE, w, h);
      const xs = POSITIONS[w];
      for (const y of POSITIONS[h]) {
        for (const x of xs) {
          const error = distance(item.sums, target, cells, (y * STRIDE + x) * CHANNELS, bound);
          if (error >= bound) continue;
          if (error < best) {
            bound = Math.min(best, error * RUNNER_UP_RATIO);
            alternate = best < error * RUNNER_UP_RATIO ? box : undefined;
            best = error;
            box = { x, y, w, h };
          } else {
            alternate = { x, y, w, h };
            bound = error;
          }
        }
      }
    }
  }
  return { item, box, error: best, alternate };
}

/** 灰层可能使不同位置的均色相近，按细节选择更可靠的位置。 */
function refine(hit, target) {
  const first = refineBox(hit.item, hit.box, target);
  if (!hit.alternate) return first;
  const second = refineBox(hit.item, hit.alternate, target);
  return first.error <= second.error ? first : second;
}

/** 小范围调整四条边，补偿粗排时的尺度和位移误差。 */
function refineBox(item, { x, y, w, h }, target) {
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
          const error = fittedDistance(item.sums, target, cellsFor(FINE, width, height),
            (top * STRIDE + left) * CHANNELS, best);
          if (error < best) {
            best = error;
            [x, y, w, h] = region;
          }
        }
      }
    }
  }
  return { item, box: { x, y, w, h }, error: best };
}

/** 分批扫描时只保留全局前 32 张的积分图，按原清单顺序打破平局。 */
export function createRanking(query, whole = false) {
  const filtered = !whole && mayHaveFilter(query);
  const coarse = targetGrid(query, COARSE, filtered);
  const fine = targetGrid(query, FINE, filtered);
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
