/**
 * 标签配色：从主色推导日间与夜间的标签底色、文字颜色，提供预设色板，并向工作台组件注入按名称查色的调色板。
 *
 * 推导规则与配色实验室一致：日间把主色与纯白按 88% 混合，夜间把主色与深灰 #18181B 按 80% 混合；
 * 文字与圆点从主色出发，向黑或白按最小比例混合到对比度不低于 4.5:1，圆点继承文字颜色。
 * 结果色（主色、日间底色与文字、夜间底色与文字）直接随标签保存，展示时按 html.dark 切换。
 * 没有匹配预设的标签（例如快捷赋标直接写在文件上的名称）统一使用纯白主色。
 */
import { computed, inject, provide, type ComputedRef, type InjectionKey } from 'vue';
import type { ProjectTag, TagColor } from '../api/project';
import type { MessageKey } from '../i18n';
import { normalizeText } from './normalize';

/** RGB 三元组，取值 0 到 255。 */
export type RgbColor = readonly [number, number, number];

/** 色相、饱和度与明度；色相 0 到 360，饱和度与明度 0 到 1。 */
export interface HsvColor {
  /** 色相，0 到 360。 */
  h: number;
  /** 饱和度，0 到 1。 */
  s: number;
  /** 明度，0 到 1。 */
  v: number;
}

/** 纯白。 */
export const WHITE_RGB: RgbColor = [255, 255, 255];

/** 纯黑。 */
export const BLACK_RGB: RgbColor = [0, 0, 0];

/** 夜间配色时与主色混合的深灰底色。 */
export const DARK_SURFACE_RGB: RgbColor = [24, 24, 27];

/** 日间标签底色与纯白的混合比例。 */
export const LIGHT_BG_MIX = 0.88;

/** 夜间标签底色与深灰的混合比例。 */
export const DARK_BG_MIX = 0.8;

/** 文字与背景至少达到的对比度（WCAG AA）。 */
export const MIN_TEXT_CONTRAST = 4.5;

/** 向黑或白混合时二分搜索的迭代次数。 */
const READABLE_SEARCH_STEPS = 16;

/** 判断颜色是否接近纯白的相对亮度阈值。 */
export const WHITE_LIKE_LUMINANCE = 0.965;

/** 夜间主色与页面底色的对比度低于该值时，标签需要一圈描边。 */
export const DARK_SURFACE_LOW_CONTRAST = 1.15;

/** 接近纯白的标签在日间使用的描边色。 */
export const LIGHT_TAG_RING = '#DDE2EB';

/** 夜间低对比标签使用的描边色。 */
export const DARK_TAG_RING = '#42434C';

/** 纯白主色：快捷赋标与未选色的新标签默认使用它。 */
export const DEFAULT_TAG_BASE = '#FFFFFF';

/** sRGB 转线性光时的低段阈值。 */
const SRGB_LINEAR_THRESHOLD = 0.04045;

/** sRGB 转线性光低段的分母。 */
const SRGB_LINEAR_DIVISOR = 12.92;

/** sRGB 转线性光高段的偏移。 */
const SRGB_GAMMA_OFFSET = 0.055;

/** sRGB 转线性光高段的分母。 */
const SRGB_GAMMA_DIVISOR = 1.055;

/** sRGB 转线性光高段的指数。 */
const SRGB_GAMMA_EXPONENT = 2.4;

/** 相对亮度里红、绿、蓝三通道的权重。 */
const LUMINANCE_WEIGHTS: RgbColor = [0.2126, 0.7152, 0.0722];

/** 单通道最大值。 */
const CHANNEL_MAX = 255;

/** 十六进制单个通道的字符长度。 */
const HEX_CHANNEL_LENGTH = 2;

/** 十六进制基数。 */
const HEX_RADIX = 16;

/** 色相整圈的角度，也是色相滑杆与 HSL 的上限。 */
export const HUE_FULL_CIRCLE = 360;

/** 色相滑杆的步长（度）。 */
export const HUE_SLIDER_STEP = 0.1;

/** 色相每个扇区的角度。 */
const HUE_SECTOR = 60;

/** HSV 六段公式的扇区总数。 */
const HUE_SECTOR_COUNT = 6;

/** RGB 转 HSV 时绿色最大对应的扇区偏移。 */
const GREEN_SECTOR_OFFSET = 2;

/** RGB 转 HSV 时蓝色最大对应的扇区偏移。 */
const BLUE_SECTOR_OFFSET = 4;

/** WCAG 对比度公式里两侧亮度都加上的偏移。 */
const CONTRAST_LUMINANCE_BIAS = 0.05;

/** HSV 六段公式里红、绿、蓝三通道的偏移量。 */
const HSV_CHANNEL_OFFSETS = [5, 3, 1] as const;

/** 满明度对应的通道值。 */
const HSV_MAX_CHANNEL = 255;

/** HSV 明度与饱和度的键盘调整步长。 */
export const HSV_KEY_STEP = 0.01;

/** 主色规范写法：井号加六位大写十六进制。 */
const HEX_BASE_PATTERN = /^[0-9a-f]{6}$/;

/** 预设色板里的一个主色。 */
export interface TagColorPreset {
  /** 预设中文规范名，作为稳定标识与测试键，不随界面语言变化。 */
  name: string;
  /** 界面展示名称的文案键；展示时按当前语言翻译，避免切换语言改变保存的数据。 */
  labelKey: MessageKey;
  /** 预设主色，规范写法。 */
  base: string;
}

/** 预设主色色板，取参考页的示例主色；亮黄比金黄更亮、更偏黄绿，用来明显区分两者。 */
export const TAG_COLOR_PRESETS: readonly TagColorPreset[] = [
  { name: '金黄', labelKey: 'palette.color.gold', base: '#F1B800' },
  { name: '橙色', labelKey: 'palette.color.orange', base: '#FF832A' },
  { name: '青蓝', labelKey: 'palette.color.cyan', base: '#09B3D0' },
  { name: '靛紫', labelKey: 'palette.color.indigo', base: '#7367EF' },
  { name: '亮黄', labelKey: 'palette.color.brightYellow', base: '#FFE600' },
  { name: '翠绿', labelKey: 'palette.color.green', base: '#50B343' },
  { name: '墨黑', labelKey: 'palette.color.black', base: '#000000' },
  { name: '纯白', labelKey: 'palette.color.white', base: '#FFFFFF' },
];

/** 把数值限制在 0 到 1 之间。 */
export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** 把主色输入规范成 `#RRGGBB`；不是六位十六进制时返回 null。 */
export function normalizeTagBase(input: string): string | null {
  const digits = input.trim().replace(/^#/, '');
  if (!HEX_BASE_PATTERN.test(digits.toLowerCase())) {
    return null;
  }
  return `#${digits.toUpperCase()}`;
}

/** 把 RGB 转成 `#RRGGBB` 规范写法。 */
export function rgbToHex(rgb: RgbColor): string {
  const channelHex = (value: number): string =>
    Math.round(value).toString(HEX_RADIX).padStart(HEX_CHANNEL_LENGTH, '0');
  return `#${channelHex(rgb[0])}${channelHex(rgb[1])}${channelHex(rgb[2])}`.toUpperCase();
}

/** 把主色解析成 RGB；无法解析时按纯白处理。 */
export function hexToRgb(hex: string): RgbColor {
  const normalized = normalizeTagBase(hex) ?? DEFAULT_TAG_BASE;
  const digits = normalized.slice(1);
  return [
    parseInt(digits.slice(0, HEX_CHANNEL_LENGTH), HEX_RADIX),
    parseInt(digits.slice(HEX_CHANNEL_LENGTH, HEX_CHANNEL_LENGTH * 2), HEX_RADIX),
    parseInt(digits.slice(HEX_CHANNEL_LENGTH * 2, HEX_CHANNEL_LENGTH * 3), HEX_RADIX),
  ];
}

/** 按比例把颜色 `from` 向颜色 `to` 混合，结果四舍五入到整数通道。 */
export function mixRgb(from: RgbColor, to: RgbColor, ratio: number): RgbColor {
  return [
    Math.round(from[0] + (to[0] - from[0]) * ratio),
    Math.round(from[1] + (to[1] - from[1]) * ratio),
    Math.round(from[2] + (to[2] - from[2]) * ratio),
  ];
}

/** 计算颜色的相对亮度（WCAG 定义）。 */
export function relativeLuminance(rgb: RgbColor): number {
  const linearize = (value: number): number => {
    const normalized = value / CHANNEL_MAX;
    return normalized <= SRGB_LINEAR_THRESHOLD
      ? normalized / SRGB_LINEAR_DIVISOR
      : ((normalized + SRGB_GAMMA_OFFSET) / SRGB_GAMMA_DIVISOR) ** SRGB_GAMMA_EXPONENT;
  };
  return (
    LUMINANCE_WEIGHTS[0] * linearize(rgb[0]) +
    LUMINANCE_WEIGHTS[1] * linearize(rgb[1]) +
    LUMINANCE_WEIGHTS[2] * linearize(rgb[2])
  );
}

/** 计算两种颜色的对比度；使用未舍入的亮度。 */
export function contrastRatio(left: RgbColor, right: RgbColor): number {
  const leftLuminance = relativeLuminance(left);
  const rightLuminance = relativeLuminance(right);
  return (
    (Math.max(leftLuminance, rightLuminance) + CONTRAST_LUMINANCE_BIAS) /
    (Math.min(leftLuminance, rightLuminance) + CONTRAST_LUMINANCE_BIAS)
  );
}

/**
 * 取在背景上可读的文字颜色：主色本身对比度达标时直接用它，否则从主色向黑或白混到刚达标为止。
 * 在向黑与向白两种方案里取混合比例最小的那个。
 */
export function readableRgb(base: RgbColor, background: RgbColor): RgbColor {
  if (contrastRatio(base, background) >= MIN_TEXT_CONTRAST) {
    return base;
  }
  let bestRatio = Number.POSITIVE_INFINITY;
  let result: RgbColor = BLACK_RGB;
  for (const end of [BLACK_RGB, WHITE_RGB]) {
    if (contrastRatio(end, background) < MIN_TEXT_CONTRAST) {
      continue;
    }
    let low = 0;
    let high = 1;
    for (let step = 0; step < READABLE_SEARCH_STEPS; step += 1) {
      const middle = (low + high) / 2;
      if (contrastRatio(mixRgb(base, end, middle), background) >= MIN_TEXT_CONTRAST) {
        high = middle;
      } else {
        low = middle;
      }
    }
    if (high < bestRatio) {
      bestRatio = high;
      result = mixRgb(base, end, high);
    }
  }
  return result;
}

/**
 * 由一个主色生成随标签保存的结果色：主色、日间底色与文字、夜间底色与文字。
 * 主色不合法时回退为纯白。
 */
export function createTagColor(base: string): TagColor {
  const normalized = normalizeTagBase(base) ?? DEFAULT_TAG_BASE;
  const baseRgb = hexToRgb(normalized);
  const lightBackground = mixRgb(baseRgb, WHITE_RGB, LIGHT_BG_MIX);
  const darkBackground = mixRgb(baseRgb, DARK_SURFACE_RGB, DARK_BG_MIX);
  return {
    base: normalized,
    light: {
      bg: rgbToHex(lightBackground),
      fg: rgbToHex(readableRgb(baseRgb, lightBackground)),
    },
    dark: {
      bg: rgbToHex(darkBackground),
      fg: rgbToHex(readableRgb(baseRgb, darkBackground)),
    },
  };
}

/** 默认标签配色：纯白主色，用于快捷赋标与未选色的新标签。 */
export const DEFAULT_TAG_COLOR: TagColor = createTagColor(DEFAULT_TAG_BASE);

/**
 * 计算标签在两种主题下是否需要描边：接近纯白的标签在日间需要描边，
 * 夜间主色与页面底色太接近时用深色描边，否则同样是接近纯白时用浅色描边。
 */
export function tagRingColors(base: string): { light: string | null; dark: string | null } {
  const baseRgb = hexToRgb(base);
  const bright = relativeLuminance(baseRgb) > WHITE_LIKE_LUMINANCE;
  const light = bright ? LIGHT_TAG_RING : null;
  const dark =
    contrastRatio(baseRgb, DARK_SURFACE_RGB) < DARK_SURFACE_LOW_CONTRAST
      ? DARK_TAG_RING
      : bright
        ? LIGHT_TAG_RING
        : null;
  return { light, dark };
}

/**
 * 标签胶囊的样式变量：日间与夜间各一组底色、文字色与描边色。
 * 组件用 `html.dark` 选择切换，不依赖脚本判断当前主题。
 */
export function tagColorStyleVariables(color: TagColor): Record<string, string> {
  const ring = tagRingColors(color.base);
  return {
    '--tag-bg-light': color.light.bg,
    '--tag-fg-light': color.light.fg,
    '--tag-bg-dark': color.dark.bg,
    '--tag-fg-dark': color.dark.fg,
    '--tag-ring-light': ring.light ?? 'transparent',
    '--tag-ring-dark': ring.dark ?? 'transparent',
  };
}

/** 把 RGB 转成 HSV。 */
export function rgbToHsv(rgb: RgbColor): HsvColor {
  const [red, green, blue] = rgb;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const delta = max - min;
  const v = max / HSV_MAX_CHANNEL;
  const s = max === 0 ? 0 : delta / max;
  if (delta === 0) {
    return { h: 0, s, v };
  }
  const sector =
    max === red
      ? (green - blue) / delta
      : max === green
        ? GREEN_SECTOR_OFFSET + (blue - red) / delta
        : BLUE_SECTOR_OFFSET + (red - green) / delta;
  const h = HUE_SECTOR * ((HUE_SECTOR_COUNT + sector) % HUE_SECTOR_COUNT);
  return { h, s, v };
}

/** 取 HSV 六段公式里某个通道的值。 */
function hsvChannel(h: number, s: number, v: number, offset: number): number {
  const k = (offset + h / HUE_SECTOR) % HUE_SECTOR_COUNT;
  const factor = Math.max(0, Math.min(k, 4 - k, 1));
  return Math.round(HSV_MAX_CHANNEL * v * (1 - s * factor));
}

/** 把 HSV 转成 RGB。 */
export function hsvToRgb(hsv: HsvColor): RgbColor {
  const { h, s, v } = hsv;
  return HSV_CHANNEL_OFFSETS.map((offset) => hsvChannel(h, s, v, offset)) as unknown as RgbColor;
}

/** 调色板来源的一项：带颜色的标签；通常来自工作台的 `tagsInUse`。 */
export interface TagPaletteSourceEntry {
  /** 预设标签。 */
  tag: ProjectTag;
}

/** 调色板查询：按标签名取显示用的结果色。 */
export interface TagPaletteLookup {
  /** 取标签名对应的结果色；没有匹配预设时返回纯白。 */
  colorOf: (name: string) => TagColor;
}

/** 调色板注入键：名称比较键到结果色的映射。 */
const TAG_PALETTE_KEY: InjectionKey<ComputedRef<ReadonlyMap<string, TagColor>>> =
  Symbol('tag-palette');

/**
 * 在工作台根组件提供标签调色板：按名称比较键查找预设标签的颜色，
 * 没有颜色的预设与找不到的标签都按纯白处理。
 */
export function provideTagPalette(source: () => ReadonlyArray<TagPaletteSourceEntry>): void {
  const colors = computed<ReadonlyMap<string, TagColor>>(() => {
    const map = new Map<string, TagColor>();
    for (const entry of source()) {
      const key = normalizeText(entry.tag.name);
      if (!map.has(key)) {
        map.set(key, entry.tag.color ?? DEFAULT_TAG_COLOR);
      }
    }
    return map;
  });
  provide(TAG_PALETTE_KEY, colors);
}

/** 取当前注入的标签调色板；没有提供者时所有标签都按纯白显示。 */
export function useTagPalette(): TagPaletteLookup {
  const colors = inject(TAG_PALETTE_KEY, null);
  return {
    colorOf(name: string): TagColor {
      return colors?.value.get(normalizeText(name)) ?? DEFAULT_TAG_COLOR;
    },
  };
}
