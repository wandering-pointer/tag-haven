/** 使用合成像素验证局部定位和配色排序，不涉及浏览器文件解码。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { describe, SIDE, search } from '../apps/web/src/workspace/image-search.mjs';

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
