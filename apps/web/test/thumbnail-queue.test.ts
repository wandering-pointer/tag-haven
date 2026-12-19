/** 缩略图并发、滚动取消及解码失败回归。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { enqueueThumbnail } from '../src/workspace/thumbnailQueue';

test('只解码视口内待处理项，取消后不展示迟到结果，失败仍释放队列', async () => {
  const started: number[] = [];
  const shown: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const cancel = Array.from({ length: 6 }, (_, index) => enqueueThumbnail(async () => {
    started.push(index);
    await gate;
    if (index === 1) throw new Error('无解码器');
    return String(index);
  }, (url) => shown.push(url)));
  assert.deepEqual(started, [0, 1, 2]);
  cancel[0]();
  cancel[3]();
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [0, 1, 2, 4, 5]);
  assert.deepEqual(shown, ['2', '4', '5']);
});
