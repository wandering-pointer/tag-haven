/**
 * 文件列表浏览辅助逻辑的回归测试：本地时间格式化、浏览状态默认值、
 * 页码换算与每页条数选项，以及标签按实际宽度自适应压缩的数量计算。
 *
 * 覆盖范围：`format.ts`、`useBrowsing.ts` 与 `tagFit.ts` 的纯函数行为。
 *
 * 边界：这里没有挂载 Vue 组件，不验证 FileList 的模板渲染、滚动事件、ResizeObserver
 * 测量与浏览器布局；这些交互仍需在真实窗口里手工验证。本文件不替代它们。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/list-browsing.test.ts`
 * （前端源码按相对路径直接引用，不需要构建前端）。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatLocalDateTime } from '../src/workspace/format';
import { fitTagCount, TAG_GAP_PX } from '../src/workspace/tagFit';
import {
  BROWSING_PAGE_SIZE_OPTIONS,
  BROWSING_SORT_OPTIONS,
  BROWSING_SORT_ORDER_LABELS,
  clampPage,
  DEFAULT_BROWSING_PAGE_SIZE,
  DEFAULT_BROWSING_STATE,
  isBrowsingSortBy,
  nearbyPages,
  pageCountOf,
  pageSizeOptionsOf,
  visibleRange,
} from '../src/workspace/useBrowsing';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

describe('列表浏览：本地时间格式化', () => {
  it('把 UTC 时间换算成本地时区的年/月/日 时:分', () => {
    const local = new Date(2025, 2, 14, 10, 5);
    assert.equal(formatLocalDateTime(local.toISOString()), '2025/03/14 10:05');
  });

  it('月、日、时、分不足两位时补零，午夜显示为 00 点', () => {
    const localMidnight = new Date(2025, 0, 2, 0, 7);
    assert.equal(formatLocalDateTime(localMidnight.toISOString()), '2025/01/02 00:07');
  });

  it('跨日期的 UTC 瞬间按本地日期展示，而不是直接截取 UTC 字段', () => {
    const local = new Date(2025, 5, 1, 23, 30);
    const text = formatLocalDateTime(local.toISOString());
    assert.equal(text, '2025/06/01 23:30');
    assert.equal(text.includes('UTC'), false);
  });

  it('解析不了的时间原样返回', () => {
    assert.equal(formatLocalDateTime('不是时间'), '不是时间');
    assert.equal(formatLocalDateTime(''), '');
  });
});

describe('列表浏览：浏览状态与选项', () => {
  it('默认无限滚动、按原件修改时间降序、从第 1 页开始且总数为 0', () => {
    assert.equal(DEFAULT_BROWSING_STATE.mode, 'infinite');
    assert.equal(DEFAULT_BROWSING_STATE.sortBy, 'modifiedAt');
    assert.equal(DEFAULT_BROWSING_STATE.sortOrder, 'desc');
    assert.equal(DEFAULT_BROWSING_STATE.page, 1);
    assert.equal(DEFAULT_BROWSING_STATE.total, 0);
    assert.equal(DEFAULT_BROWSING_STATE.pageSize, DEFAULT_BROWSING_PAGE_SIZE);
    assert.equal(Object.isFrozen(DEFAULT_BROWSING_STATE), true);
  });

  it('排序选项覆盖六种字段且不重复', () => {
    const values = BROWSING_SORT_OPTIONS.map((option) => option.value);
    assert.deepEqual(
      [...values].sort(),
      ['modifiedAt', 'name', 'path', 'size', 'type', 'updatedAt'],
    );
    for (const option of BROWSING_SORT_OPTIONS) {
      assert.notEqual(option.label.trim(), '');
    }
    for (const value of values) {
      assert.equal(isBrowsingSortBy(value), true);
    }
    assert.equal(isBrowsingSortBy('unknown'), false);
  });

  it('排序方向有中文文案，每页条数默认档位包含默认值', () => {
    assert.equal(BROWSING_SORT_ORDER_LABELS.asc, '升序');
    assert.equal(BROWSING_SORT_ORDER_LABELS.desc, '降序');
    assert.equal(BROWSING_PAGE_SIZE_OPTIONS.includes(DEFAULT_BROWSING_PAGE_SIZE), true);
    assert.deepEqual([...BROWSING_PAGE_SIZE_OPTIONS].sort((a, b) => a - b), [
      20,
      DEFAULT_BROWSING_PAGE_SIZE,
      100,
      200,
    ]);
  });
});

describe('列表浏览：页码换算', () => {
  it('总页数按总数与每页条数向上取整，没有数据时仍是第 1 页', () => {
    assert.equal(pageCountOf(0, 50), 1);
    assert.equal(pageCountOf(1, 50), 1);
    assert.equal(pageCountOf(50, 50), 1);
    assert.equal(pageCountOf(51, 50), 2);
    assert.equal(pageCountOf(101, 50), 3);
    assert.equal(pageCountOf(-5, 50), 1);
  });

  it('每页条数无效时回退默认值', () => {
    assert.equal(pageCountOf(51, 0), 2);
    assert.equal(pageCountOf(51, -10), 2);
    assert.equal(pageCountOf(51, Number.NaN), 2);
  });

  it('页码收窄在 1 到总页数之间', () => {
    assert.equal(clampPage(0, 4), 1);
    assert.equal(clampPage(1, 4), 1);
    assert.equal(clampPage(3, 4), 3);
    assert.equal(clampPage(5, 4), 4);
    assert.equal(clampPage(2.9, 4), 2);
    assert.equal(clampPage(Number.NaN, 4), 1);
    assert.equal(clampPage(2, 0), 1);
  });

  it('临近页码在首尾补足，短列表只展示实际页数', () => {
    assert.deepEqual(nearbyPages(1, 1), [1]);
    assert.deepEqual(nearbyPages(2, 3), [1, 2, 3]);
    assert.deepEqual(nearbyPages(1, 10), [1, 2, 3, 4, 5]);
    assert.deepEqual(nearbyPages(5, 10), [3, 4, 5, 6, 7]);
    assert.deepEqual(nearbyPages(10, 10), [6, 7, 8, 9, 10]);
  });

  it('每页条数选项在默认档位之外补上当前值', () => {
    assert.deepEqual(pageSizeOptionsOf(50), [...BROWSING_PAGE_SIZE_OPTIONS]);
    assert.deepEqual(pageSizeOptionsOf(30), [20, 30, 50, 100, 200]);
    assert.deepEqual(pageSizeOptionsOf(0), [...BROWSING_PAGE_SIZE_OPTIONS]);
    assert.deepEqual(pageSizeOptionsOf(25), [20, 25, 50, 100, 200]);
  });
});

describe('列表浏览：标签按实际宽度自适应', () => {
  it('网格第二行也放不下时才预留折叠计数', () => {
    assert.equal(fitTagCount([40, 40, 40, 40], 84, TAG_GAP_PX, 18, 2), 4);
    assert.equal(fitTagCount([40, 40, 40, 40, 40], 84, TAG_GAP_PX, 18, 2), 3);
    assert.equal(fitTagCount([80, 100], 84, TAG_GAP_PX, 18, 2), 1);
  });

  it('没有标签时返回 0', () => {
    assert.equal(fitTagCount([], 200, TAG_GAP_PX, 18), 0);
  });

  it('可用宽度尚未测出时先全部展示，避免首次渲染闪烁', () => {
    assert.equal(fitTagCount([40, 40, 40], 0, TAG_GAP_PX, 18), 3);
    assert.equal(fitTagCount([40, 40, 40], -1, TAG_GAP_PX, 18), 3);
  });

  it('标签实际宽度放得下就全部展示，不显示 +N', () => {
    assert.equal(fitTagCount([40, 40, 40], 128, TAG_GAP_PX, 18), 3);
    assert.equal(fitTagCount([40, 40, 40], 200, TAG_GAP_PX, 18), 3);
  });

  it('挤不下时按实际宽度依次保留能放下的标签，并为 +N 留出宽度与间距', () => {
    // 1 个标签 40 + 间距 4 + 「+3」18 = 62 能放下；2 个标签 40+4+40 + 间距 4 + 18 = 106 放不下。
    assert.equal(fitTagCount([40, 40, 40], 84, TAG_GAP_PX, 18), 1);
    // 恰好放下 2 个标签与「+1」：40+4+40+4+18 = 106。
    assert.equal(fitTagCount([40, 40, 40], 106, TAG_GAP_PX, 18), 2);
    // 再窄 1 像素就只能保留 1 个。
    assert.equal(fitTagCount([40, 40, 40], 105, TAG_GAP_PX, 18), 1);
  });

  it('标签宽度不同时按顺序累加，放不下下一个就停止', () => {
    assert.equal(fitTagCount([20, 60, 20], 90, TAG_GAP_PX, 18), 1);
    assert.equal(fitTagCount([20, 60, 20], 106, TAG_GAP_PX, 18), 2);
    assert.equal(fitTagCount([20, 60, 20], 108, TAG_GAP_PX, 18), 3);
  });

  it('连第一个标签都放不下时只显示 +N', () => {
    assert.equal(fitTagCount([40, 40, 40], 50, TAG_GAP_PX, 18), 0);
    assert.equal(fitTagCount([100], 90, TAG_GAP_PX, 20), 0);
    assert.equal(fitTagCount([100], 104, TAG_GAP_PX, 20), 1);
  });

  it('只有一个标签且放不下时压缩为 +1', () => {
    assert.equal(fitTagCount([100], 90, TAG_GAP_PX, 20), 0);
  });
});

describe('无限滚动窗口', () => {
  it('长列表仅挂载视口与缓冲区，滚动高度保持不变', () => {
    const range = visibleRange(50000, 1, 60, 6000, 600);
    assert.ok(range.start < 100 && range.end > 110);
    assert.ok(range.end - range.start < 30);
    assert.equal(range.above + range.below + (range.end - range.start) * 60, 50000 * 60);
  });

  it('网格按整行裁切，缩短结果时保留最后一个不完整行', () => {
    const range = visibleRange(101, 3, 200, 20000, 600);
    assert.equal(range.start % 3, 0);
    assert.equal(range.end, 101);
    assert.equal(range.below, 0);
    assert.ok(range.start < range.end);
  });
});
