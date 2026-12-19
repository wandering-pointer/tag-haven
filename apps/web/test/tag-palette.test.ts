/**
 * 标签配色与预设色板回归测试。
 *
 * 覆盖范围：预设色板名称与主色规范唯一、亮黄替换琥珀并与金黄在通道、亮度与色相上明显区别、
 * 每个预设推导出的日间与夜间文字对比度都不低于 WCAG AA，以及亮黄标签样式变量与推导结果一致。
 *
 * 边界：这里只测试纯配色计算，不挂载 Vue 组件，不验证调色板与编辑表单的模板渲染与交互；
 * 真实组件交互由实际窗口与调试页验证。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/tag-palette.test.ts`
 * （共享包需已构建，前端源码按相对路径直接引用，不需要构建前端）。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  contrastRatio,
  createTagColor,
  hexToRgb,
  MIN_TEXT_CONTRAST,
  normalizeTagBase,
  relativeLuminance,
  rgbToHsv,
  TAG_COLOR_PRESETS,
  tagColorStyleVariables,
} from '../src/workspace/tagPalette';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 金黄预设的名称与主色。 */
const GOLDEN_NAME = '金黄';
const GOLDEN_BASE = '#F1B800';

/** 亮黄预设的名称与主色：比金黄更亮、更偏黄绿，用来与金黄明显区分。 */
const BRIGHT_YELLOW_NAME = '亮黄';
const BRIGHT_YELLOW_BASE = '#FFE600';

/** 已被亮黄替换掉的琥珀预设名称与主色。 */
const REMOVED_AMBER_NAME = '琥珀';
const REMOVED_AMBER_BASE = '#DCA000';

/** 亮黄与金黄之间至少拉开的绿通道差值。 */
const MIN_GREEN_CHANNEL_GAP = 40;

/** 亮黄与金黄之间至少拉开的相对亮度差。 */
const MIN_LUMINANCE_GAP = 0.2;

/** 亮黄与金黄之间至少拉开的色相角，单位度。 */
const MIN_HUE_GAP = 8;

describe('标签配色：预设色板', () => {
  it('亮黄替换琥珀并明显区别金黄', () => {
    const bright = TAG_COLOR_PRESETS.find((preset) => preset.name === BRIGHT_YELLOW_NAME);
    const golden = TAG_COLOR_PRESETS.find((preset) => preset.name === GOLDEN_NAME);
    assert.ok(bright, '色板里应有亮黄');
    assert.ok(golden, '色板里应有金黄');
    assert.equal(bright.base, BRIGHT_YELLOW_BASE);
    assert.equal(golden.base, GOLDEN_BASE);

    // 琥珀的名称与主色都不应再留在色板里。
    assert.equal(
      TAG_COLOR_PRESETS.some((preset) => preset.name === REMOVED_AMBER_NAME),
      false,
      '色板里不应再有琥珀',
    );
    assert.equal(
      TAG_COLOR_PRESETS.some((preset) => preset.base === REMOVED_AMBER_BASE),
      false,
      '色板里不应再有琥珀的主色',
    );

    // 亮黄比金黄更亮、更偏黄绿：绿通道、相对亮度与色相都拉开足够差距。
    const brightRgb = hexToRgb(bright.base);
    const goldenRgb = hexToRgb(golden.base);
    assert.ok(
      brightRgb[1] - goldenRgb[1] >= MIN_GREEN_CHANNEL_GAP,
      `亮黄与金黄的绿通道差应不小于 ${MIN_GREEN_CHANNEL_GAP}`,
    );
    assert.ok(
      relativeLuminance(brightRgb) - relativeLuminance(goldenRgb) >= MIN_LUMINANCE_GAP,
      `亮黄与金黄的相对亮度差应不小于 ${MIN_LUMINANCE_GAP}`,
    );
    assert.ok(
      rgbToHsv(brightRgb).h - rgbToHsv(goldenRgb).h >= MIN_HUE_GAP,
      `亮黄与金黄的色相差应不小于 ${MIN_HUE_GAP} 度`,
    );

    // 两者推导出的标签结果色也应是不同的配色。
    const brightColor = createTagColor(bright.base);
    const goldenColor = createTagColor(golden.base);
    assert.notEqual(brightColor.light.fg, goldenColor.light.fg, '日间文字色应不同');
    assert.notEqual(brightColor.dark.bg, goldenColor.dark.bg, '夜间底色应不同');
    assert.notDeepEqual(brightColor, goldenColor);
  });

  it('预设名称与主色都规范且不重复', () => {
    const names = new Set<string>();
    const bases = new Set<string>();
    for (const preset of TAG_COLOR_PRESETS) {
      assert.equal(preset.name.trim(), preset.name, `名称不应带首尾空白：${preset.name}`);
      assert.notEqual(preset.name, '', '预设名称不能为空');
      assert.equal(names.has(preset.name), false, `预设名称重复：${preset.name}`);
      assert.equal(bases.has(preset.base), false, `预设主色重复：${preset.base}`);
      assert.equal(
        normalizeTagBase(preset.base),
        preset.base,
        `${preset.name} 的主色不是规范写法`,
      );
      names.add(preset.name);
      bases.add(preset.base);
    }
  });

  it('每个预设推导出的日间与夜间文字对比度都达到 AA', () => {
    for (const preset of TAG_COLOR_PRESETS) {
      const color = createTagColor(preset.base);
      assert.equal(color.base, preset.base, `${preset.name} 的主色应原样保存`);
      const lightContrast = contrastRatio(hexToRgb(color.light.bg), hexToRgb(color.light.fg));
      const darkContrast = contrastRatio(hexToRgb(color.dark.bg), hexToRgb(color.dark.fg));
      assert.ok(
        lightContrast >= MIN_TEXT_CONTRAST,
        `${preset.name} 日间对比度 ${lightContrast} 低于 ${MIN_TEXT_CONTRAST}`,
      );
      assert.ok(
        darkContrast >= MIN_TEXT_CONTRAST,
        `${preset.name} 夜间对比度 ${darkContrast} 低于 ${MIN_TEXT_CONTRAST}`,
      );
    }
  });

  it('亮黄的标签胶囊样式变量与推导结果一致', () => {
    const color = createTagColor(BRIGHT_YELLOW_BASE);
    assert.deepEqual(tagColorStyleVariables(color), {
      '--tag-bg-light': '#FFFCE0',
      '--tag-fg-light': '#827500',
      '--tag-bg-dark': '#464116',
      '--tag-fg-dark': '#FFE600',
      '--tag-ring-light': 'transparent',
      '--tag-ring-dark': 'transparent',
    });
  });
});
