/**
 * 图片预览缩放的纯换算：缩放档位、按钮步进、展示区域换算、适应面板的展示尺寸与百分比文案。
 * 缩放 1 表示适应面板可用区域；上限与下限避免缩到看不清或放大到失控。
 */

/** 最小缩放倍数（25%）。 */
export const IMAGE_ZOOM_MIN = 0.25;

/** 最大缩放倍数（400%）。 */
export const IMAGE_ZOOM_MAX = 4;

/** 每次点击放大或缩小的步进。 */
export const IMAGE_ZOOM_STEP = 0.25;

/** 缩放倍数保留的精度；避免 0.1 + 0.2 之类的浮点尾巴。 */
const ZOOM_PRECISION = 100;

/** 图片原始像素尺寸。 */
export interface ImageNaturalSize {
  /** 原始宽度，像素。 */
  width: number;
  /** 原始高度，像素。 */
  height: number;
}

/** 适应面板时可用的最大展示区域。 */
export interface ImageFitBox {
  /** 最大宽度，像素。 */
  maxWidth: number;
  /** 最大高度，像素。 */
  maxHeight: number;
}

/** 图片展示区域的外框尺寸。 */
export interface ImageStageFrame {
  /** 外框宽度（border-box，含边框），像素；不随内部滚动条出现变化。 */
  width: number;
  /** 外框最大高度（border-box，含边框），像素。 */
  maxHeight: number;
  /** 单侧边框宽度，像素。 */
  borderWidth: number;
}

/** 图片在面板中的展示尺寸。 */
export interface ImageDisplaySize {
  /** 展示宽度，像素。 */
  width: number;
  /** 展示高度，像素。 */
  height: number;
}

/** 去掉浮点误差后的缩放倍数，供状态比较与步进使用。 */
export function roundImageZoom(zoom: number): number {
  return Math.round(zoom * ZOOM_PRECISION) / ZOOM_PRECISION;
}

/** 把缩放倍数收窄到允许范围；无效值按 1 倍处理。 */
export function clampImageZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) {
    return 1;
  }
  return roundImageZoom(Math.min(IMAGE_ZOOM_MAX, Math.max(IMAGE_ZOOM_MIN, zoom)));
}

/** 按方向放大或缩小一档；到达边界时保持不变。 */
export function stepImageZoom(zoom: number, direction: 1 | -1): number {
  return clampImageZoom(zoom + direction * IMAGE_ZOOM_STEP);
}

/** 缩放百分比文案，例如「150%」。 */
export function formatImageZoom(zoom: number): string {
  return `${Math.round(clampImageZoom(zoom) * 100)}%`;
}

/**
 * 把展示区域外框换算成适应面板的可用内容区域：扣除四周边框。
 * 宽度只取外框尺寸，不读取会被内部滚动条挤占的内容宽度，避免滚动条与图片尺寸互相触发。
 */
export function imageStageFitBox(frame: ImageStageFrame): ImageFitBox {
  const border =
    Number.isFinite(frame.borderWidth) && frame.borderWidth > 0 ? frame.borderWidth : 0;
  const width = Number.isFinite(frame.width) && frame.width > 0 ? frame.width : 0;
  const maxHeight = Number.isFinite(frame.maxHeight) && frame.maxHeight > 0 ? frame.maxHeight : 0;
  return {
    maxWidth: Math.max(0, width - border * 2),
    maxHeight: Math.max(0, maxHeight - border * 2),
  };
}

/**
 * 按面板可用区域计算「适应面板」时的展示尺寸：只在原始尺寸超出区域时等比缩小，不放大。
 * 原始尺寸或区域无效时返回 0，由界面退回 CSS 自适应展示。
 * 结果向下取整，保证不超过可用区域，避免刚好溢出而撑出滚动条。
 */
export function fitImageSize(natural: ImageNaturalSize, box: ImageFitBox): ImageDisplaySize {
  if (
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    natural.width <= 0 ||
    natural.height <= 0 ||
    !Number.isFinite(box.maxWidth) ||
    !Number.isFinite(box.maxHeight) ||
    box.maxWidth <= 0 ||
    box.maxHeight <= 0
  ) {
    return { width: 0, height: 0 };
  }
  const ratio = Math.min(1, box.maxWidth / natural.width, box.maxHeight / natural.height);
  return {
    width: Math.max(1, Math.floor(natural.width * ratio)),
    height: Math.max(1, Math.floor(natural.height * ratio)),
  };
}

/** 把适应面板的尺寸按当前缩放倍数换算成最终展示尺寸；无法计算时返回 null。 */
export function zoomedImageSize(
  natural: ImageNaturalSize,
  box: ImageFitBox,
  zoom: number,
): ImageDisplaySize | null {
  const fitted = fitImageSize(natural, box);
  if (fitted.width <= 0 || fitted.height <= 0) {
    return null;
  }
  const scale = clampImageZoom(zoom);
  return {
    width: Math.max(1, Math.round(fitted.width * scale)),
    height: Math.max(1, Math.round(fitted.height * scale)),
  };
}
