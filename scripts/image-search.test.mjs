/** 使用合成像素验证局部定位和配色排序，不涉及浏览器文件解码。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePart, encodePart, partition } from '../apps/web/src/workspace/image-index.mjs';
import { createRanking, describe, SIDE, search } from '../apps/web/src/workspace/image-search.mjs';

/** 构造方形测试缩略图。 */
function sample(color) {
  const data = new Uint8ClampedArray(SIDE * SIDE * 4);
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      data.set([...color(x, y), 255], (y * SIDE + x) * 4);
    }
  }
  return describe(data, 1);
}

// 查询和干扰项拥有相同颜色，但左右位置互换。
const RED = [230, 40, 40];
const BLUE = [20, 40, 225];
const WHITE = [255, 255, 255];
const query = sample((x) => x < SIDE / 2 ? RED : BLUE);
const reverse = sample((x) => x < SIDE / 2 ? BLUE : RED);

test('色块比较保留空间顺序，空图库无结果', () => {
  assert.deepEqual(search([], query), []);
  const [hit] = search([reverse, query], query, true);
  assert.equal(hit.item, query);
  assert.equal(hit.error, 0);
});

test('局部模式可以找到贴右下边界的截取区域', () => {
  const original = sample((x, y) => {
    if (x < SIDE / 2 || y < SIDE / 2) return WHITE;
    return x < SIDE * 3 / 4 ? RED : BLUE;
  });
  const [hit] = search([reverse, original], query);
  assert.equal(hit.item, original);
  assert.ok(Math.abs(hit.box.x - SIDE / 2) <= 2);
  assert.ok(Math.abs(hit.box.y - SIDE / 2) <= 2);
  assert.ok(hit.box.w + hit.box.x <= SIDE);
  assert.ok(hit.box.h + hit.box.y <= SIDE);
});

test('局部遮挡后仍优先返回原布局', () => {
  const covered = sample((x, y) => {
    if (y < SIDE / 8) return WHITE;
    return x < SIDE / 2 ? RED : BLUE;
  });
  assert.equal(search([reverse, query], covered)[0].item, query);
});

test('灰层下的局部轮廓能越过 32 张近似配色干扰图，整图布局仍按原色搜索', () => {
  // 右下角的亮色折线与底色在叠加深灰后均变暗。
  const pattern = (x, y) => x < 12 || y >= 12 ? [236, 208, 176] : [28, 48, 76];
  const original = sample((x, y) =>
    x >= 24 && y >= 24 ? pattern(x - 24, y - 24) : WHITE);
  const filtered = sample((x, y) =>
    pattern(x / 2, y / 2).map(value => Math.round(value * 0.4 + 48 * 0.6)));
  const distractors = Array.from({ length: 40 }, (_, i) => sample(() => [80 + i, 95, 90]));
  const gallery = [...distractors, original];
  const [hit] = search(gallery, filtered);
  assert.equal(hit.item, original);
  assert.ok(Math.abs(hit.box.x - 24) <= 2 && Math.abs(hit.box.y - 24) <= 2);
  assert.notEqual(search(gallery, filtered, true)[0].item, original);
});

test('低对比度查询保留原色优先级，灰色平坦区域的得分有限', () => {
  const flat = sample(() => [128, 128, 128]);
  const similar = sample(() => [138, 138, 138]);
  const hits = search([similar, flat], flat);
  assert.equal(hits[0].item, flat);
  assert.equal(hits[0].error, 0);
  assert.ok(Number.isFinite(hits[1].error) && hits[1].error > 0);
});

test('精排用有向边缘区分均匀偏亮与带有额外条纹的近色图', () => {
  const gray = v => [v, v, v];
  const level = (x, y) => (x % 24 < 12) === (y % 24 < 12) ? 10 : 240;
  const source = sample((x, y) => gray(level(x, y)));
  const brighter = sample((x, y) => gray(level(x, y) + 8));
  // 条纹图逐格颜色更接近，但多出横向边缘。
  const stripes = sample((x, y) => gray(level(x, y) + (y % 12 < 6 ? 7 : -7)));
  assert.ok(search([stripes, brighter], source)[0].item === brighter);
});

test('分片往返保留像素、观察值和宽高比，截断或像素损坏时拒绝复用', async () => {
  const rgba = new Uint8ClampedArray(SIDE * SIDE * 4).fill(123);
  const images = [
    { id: 'a', stamp: '1', aspect: 2, rgba },
    { id: 'b', stamp: '2', aspect: 0.5, rgba: rgba.slice().fill(50) },
  ];
  const buffer = await (await encodePart(images)).arrayBuffer();
  assert.deepEqual([...(await decodePart(buffer)).values()], images);
  assert.equal((await decodePart(buffer.slice(0, -1))).size, 0);
  new Uint8Array(buffer)[buffer.byteLength / 2 | 0] ^= 1;
  assert.equal((await decodePart(buffer)).size, 0);
});

test('万条清单增删、调序或更新观察值不改变已有文件的分片', () => {
  const files = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), stamp: '1' }));
  const groups = partition(files);
  const changed = partition([{ id: 'new', stamp: '2' }, ...files.slice(1).reverse()]);
  assert.equal(groups.flat().length, files.length);
  changed.forEach((group, i) => {
    const ids = new Set(groups[i].map(file => file.id));
    assert.ok(group.every(file => file.id === 'new' || ids.has(file.id)));
  });
});

test('分片逆序输入也保留原顺序的前 32 个同分项', () => {
  const rank = createRanking(query, true);
  for (let i = 99; i >= 0; i--) rank.add({ ...query, id: i }, i);
  assert.deepEqual(rank.finish().map(hit => hit.item.id), Array.from({ length: 32 }, (_, i) => i));
});

test('多个分区各自截断再乱序合并，局部精排的顺序、误差和匹配框与串行一致', () => {
  const single = createRanking(query);
  const parts = Array.from({ length: 4 }, () => createRanking(query));
  // 使用非整数宽高比、相同颜色和不同边界覆盖同分截断与非均匀分格。
  for (let id = 159; id >= 0; id--) {
    const split = SIDE / 2 + id % 7;
    const source = sample((x, y) => y < id % 5 ? WHITE : x < split ? RED : BLUE);
    const item = { ...source, id, aspect: 0.7 + (id % 3) / 4 };
    single.add(item, id);
    parts[id % parts.length].add(item, id);
  }
  const merged = createRanking(query);
  for (const part of parts.reverse()) merged.merge(part.candidates());
  const summary = hits => hits.map(({ item, error, box }) => [item.id, error, box]);
  assert.deepEqual(summary(merged.candidates()), summary(single.candidates()));
  assert.deepEqual(summary(merged.finish()), summary(single.finish()));
});
