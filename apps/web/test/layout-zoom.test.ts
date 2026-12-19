/**
 * 工作台布局与图片缩放的纯函数回归：三栏最小宽度、拖动时的收窄换算、
 * 窗口变窄后的重新约束，以及图片缩放档位、步进、展示区域换算、适应面板尺寸、
 * 边界取整与百分比文案。
 *
 * 覆盖范围：`apps/web/src/workspace/layout.ts` 与 `imageZoom.ts`。
 *
 * 边界：不挂载 Vue 组件，不验证真实指针拖动、分隔线渲染、ResizeObserver 回调、
 * 真实滚动条布局与图片解码；这些交互仍需在真实窗口里手工验证。本文件不替代它们。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/layout-zoom.test.ts`。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  clampPreviewWidth,
  clampSidebarWidth,
  clampWorkspaceWidths,
  KEYBOARD_RESIZE_STEP,
  MAIN_MIN_WIDTH,
  PREVIEW_DEFAULT_WIDTH,
  PREVIEW_MAX_WIDTH,
  PREVIEW_MIN_WIDTH,
  RESIZER_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  workspaceAvailableWidth,
} from '../src/workspace/layout';
import {
  clampImageZoom,
  fitImageSize,
  formatImageZoom,
  IMAGE_ZOOM_MAX,
  IMAGE_ZOOM_MIN,
  IMAGE_ZOOM_STEP,
  imageStageFitBox,
  stepImageZoom,
  zoomedImageSize,
} from '../src/workspace/imageZoom';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

describe('工作台布局：三栏最小宽度', () => {
  it('默认宽度在允许范围内，最小宽度之和决定需要的最小可用宽度', () => {
    assert.ok(SIDEBAR_DEFAULT_WIDTH >= SIDEBAR_MIN_WIDTH);
    assert.ok(SIDEBAR_DEFAULT_WIDTH <= SIDEBAR_MAX_WIDTH);
    assert.ok(PREVIEW_DEFAULT_WIDTH >= PREVIEW_MIN_WIDTH);
    assert.ok(PREVIEW_DEFAULT_WIDTH <= PREVIEW_MAX_WIDTH);
    assert.equal(MAIN_MIN_WIDTH, 360);
    assert.equal(SIDEBAR_MIN_WIDTH, 180);
    assert.equal(PREVIEW_MIN_WIDTH, 260);
    assert.equal(KEYBOARD_RESIZE_STEP > 0, true);
  });

  it('可用宽度扣除两条分隔线', () => {
    assert.equal(workspaceAvailableWidth(1000), 1000 - RESIZER_WIDTH * 2);
    assert.equal(workspaceAvailableWidth(0), 0);
    assert.equal(workspaceAvailableWidth(Number.NaN), 0);
  });

  it('尚未测出总宽度时只按固定上下限收窄，不误缩到最小值', () => {
    assert.equal(clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH, 0, PREVIEW_DEFAULT_WIDTH), SIDEBAR_DEFAULT_WIDTH);
    assert.equal(clampPreviewWidth(PREVIEW_DEFAULT_WIDTH, 0, SIDEBAR_DEFAULT_WIDTH), PREVIEW_DEFAULT_WIDTH);
    assert.deepEqual(
      clampWorkspaceWidths({ sidebar: 9999, preview: 9999 }, 0),
      { sidebar: SIDEBAR_MAX_WIDTH, preview: PREVIEW_MAX_WIDTH },
    );
    assert.deepEqual(
      clampWorkspaceWidths({ sidebar: 10, preview: 10 }, 0),
      { sidebar: SIDEBAR_MIN_WIDTH, preview: PREVIEW_MIN_WIDTH },
    );
  });

  it('左侧栏拖动时保持预览栏不变，并给文件区留最小宽度', () => {
    // 可用宽度 988，预览栏 336，文件区最小 360，因此侧栏最多 292。
    assert.equal(clampSidebarWidth(292, 1000, 336), 292);
    assert.equal(clampSidebarWidth(500, 1000, 336), 292);
    assert.equal(clampSidebarWidth(50, 1000, 336), SIDEBAR_MIN_WIDTH);
  });

  it('右侧预览栏拖动时保持侧栏不变，并给文件区留最小宽度', () => {
    // 可用宽度 988，侧栏 236，文件区最小 360，因此预览栏最多 392。
    assert.equal(clampPreviewWidth(392, 1000, 236), 392);
    assert.equal(clampPreviewWidth(700, 1000, 236), 392);
    assert.equal(clampPreviewWidth(10, 1000, 236), PREVIEW_MIN_WIDTH);
  });

  it('窗口变窄时优先收窄预览栏，再收窄侧栏，最后保住三栏最小值', () => {
    // 可用宽度 988；两侧栏与文件区合计 1260，溢出 272：先收预览栏 240，再收侧栏 32。
    assert.deepEqual(clampWorkspaceWidths({ sidebar: 400, preview: 500 }, 1000), {
      sidebar: 368,
      preview: PREVIEW_MIN_WIDTH,
    });
    // 足够宽时保持用户设置。
    assert.deepEqual(clampWorkspaceWidths({ sidebar: 236, preview: 336 }, 1000), {
      sidebar: 236,
      preview: 336,
    });
    // 总宽度不足以容纳三栏最小值时两侧栏收到最小，剩余由横向滚动兜底。
    assert.deepEqual(clampWorkspaceWidths({ sidebar: 300, preview: 400 }, 800), {
      sidebar: SIDEBAR_MIN_WIDTH,
      preview: PREVIEW_MIN_WIDTH,
    });
  });
});

describe('图片缩放：档位与换算', () => {
  it('缩放倍数收窄在 25% 到 400% 之间，无效值回到 100%', () => {
    assert.equal(IMAGE_ZOOM_MIN, 0.25);
    assert.equal(IMAGE_ZOOM_MAX, 4);
    assert.equal(IMAGE_ZOOM_STEP, 0.25);
    assert.equal(clampImageZoom(0.1), 0.25);
    assert.equal(clampImageZoom(10), 4);
    assert.equal(clampImageZoom(Number.NaN), 1);
    assert.equal(clampImageZoom(1.3), 1.3);
  });

  it('按方向步进一档，到达上下限后不再变化', () => {
    assert.equal(stepImageZoom(1, 1), 1.25);
    assert.equal(stepImageZoom(1, -1), 0.75);
    assert.equal(stepImageZoom(IMAGE_ZOOM_MIN, -1), IMAGE_ZOOM_MIN);
    assert.equal(stepImageZoom(IMAGE_ZOOM_MAX, 1), IMAGE_ZOOM_MAX);
    assert.equal(stepImageZoom(0.25, 1), 0.5);
  });

  it('百分比文案取整到整数百分比', () => {
    assert.equal(formatImageZoom(1), '100%');
    assert.equal(formatImageZoom(1.25), '125%');
    assert.equal(formatImageZoom(0.25), '25%');
    assert.equal(formatImageZoom(Number.NaN), '100%');
  });

  it('适应面板时只在超出区域时等比缩小，不放大小图', () => {
    assert.deepEqual(fitImageSize({ width: 800, height: 400 }, { maxWidth: 300, maxHeight: 300 }), {
      width: 300,
      height: 150,
    });
    assert.deepEqual(fitImageSize({ width: 400, height: 800 }, { maxWidth: 300, maxHeight: 300 }), {
      width: 150,
      height: 300,
    });
    assert.deepEqual(fitImageSize({ width: 100, height: 50 }, { maxWidth: 300, maxHeight: 300 }), {
      width: 100,
      height: 50,
    });
  });

  it('展示区域按外框扣除边框换算，宽度不读取会被滚动条挤占的内容宽度', () => {
    // 外框 308×300、单侧 1px 边框：内容区域为 306×298。
    assert.deepEqual(imageStageFitBox({ width: 308, maxHeight: 300, borderWidth: 1 }), {
      maxWidth: 306,
      maxHeight: 298,
    });
    // 无效外框或高度回退到 0，界面据此退回 CSS 自适应。
    assert.deepEqual(imageStageFitBox({ width: 0, maxHeight: 300, borderWidth: 1 }), {
      maxWidth: 0,
      maxHeight: 298,
    });
    assert.deepEqual(imageStageFitBox({ width: 308, maxHeight: Number.NaN, borderWidth: 1 }), {
      maxWidth: 306,
      maxHeight: 0,
    });
  });

  it('适应面板的尺寸不超过扣除边框后的区域，避免滚动条出现后与图片尺寸互相反馈', () => {
    const images = [
      { width: 1600, height: 1600 },
      { width: 1540, height: 1490 },
      { width: 800, height: 1600 },
    ];
    for (const stageOuterWidth of [240, 260, 280, 308, 320, 360]) {
      const box = imageStageFitBox({ width: stageOuterWidth, maxHeight: 300, borderWidth: 1 });
      for (const natural of images) {
        const size = zoomedImageSize(natural, box, 1);
        assert.ok(size !== null, `外框宽度 ${stageOuterWidth} 应能换算展示尺寸`);
        assert.ok(
          size.width <= box.maxWidth,
          `${natural.width}×${natural.height} 宽 ${size.width} 不应超过 ${box.maxWidth}`,
        );
        assert.ok(
          size.height <= box.maxHeight,
          `${natural.width}×${natural.height} 高 ${size.height} 不应超过 ${box.maxHeight}`,
        );
      }
    }
  });

  it('可用区域带小数时向下取整，不向上越过边界', () => {
    const box = { maxWidth: 300.6, maxHeight: 300.6 };
    const fitted = fitImageSize({ width: 800, height: 800 }, box);
    assert.deepEqual(fitted, { width: 300, height: 300 });
    assert.ok(fitted.width <= box.maxWidth);
    assert.ok(fitted.height <= box.maxHeight);
  });

  it('无效尺寸或区域返回 0，界面据此退回 CSS 自适应', () => {
    assert.deepEqual(fitImageSize({ width: 0, height: 100 }, { maxWidth: 300, maxHeight: 300 }), {
      width: 0,
      height: 0,
    });
    assert.deepEqual(fitImageSize({ width: 100, height: 100 }, { maxWidth: 0, maxHeight: 300 }), {
      width: 0,
      height: 0,
    });
    assert.equal(zoomedImageSize({ width: 100, height: 100 }, { maxWidth: 0, maxHeight: 300 }, 2), null);
  });

  it('缩放后的展示尺寸按适应尺寸的倍数换算', () => {
    assert.deepEqual(
      zoomedImageSize({ width: 800, height: 400 }, { maxWidth: 300, maxHeight: 300 }, 2),
      { width: 600, height: 300 },
    );
    assert.deepEqual(
      zoomedImageSize({ width: 800, height: 400 }, { maxWidth: 300, maxHeight: 300 }, 0.5),
      { width: 150, height: 75 },
    );
  });
});
