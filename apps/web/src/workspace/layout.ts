/**
 * 工作台三栏布局的尺寸约束与拖动换算。
 * 左侧栏与右侧预览栏可以拖动分隔线改变宽度；中间文件区始终保留最小宽度，
 * 窗口变窄时先收窄两侧栏，仍放不下时由工作台横向滚动兜底。
 */

/** 左侧栏最小宽度（像素）。与 WorkspaceView 的样式保持一致。 */
export const SIDEBAR_MIN_WIDTH = 180;

/** 左侧栏默认宽度（像素）。 */
export const SIDEBAR_DEFAULT_WIDTH = 236;

/** 左侧栏最大宽度（像素），避免侧栏吞掉整个文件区。 */
export const SIDEBAR_MAX_WIDTH = 420;

/** 中间文件区最小宽度（像素）。 */
export const MAIN_MIN_WIDTH = 360;

/** 右侧预览栏最小宽度（像素）。 */
export const PREVIEW_MIN_WIDTH = 260;

/** 右侧预览栏默认宽度（像素）。 */
export const PREVIEW_DEFAULT_WIDTH = 336;

/** 右侧预览栏最大宽度（像素）。 */
export const PREVIEW_MAX_WIDTH = 560;

/** 每条分隔线占用的宽度（像素）；两条合计计入三栏可用宽度。 */
export const RESIZER_WIDTH = 6;

/** 键盘方向键每次调整的宽度（像素）。 */
export const KEYBOARD_RESIZE_STEP = 16;

/** 按住 Shift 时方向键的加速倍数。 */
export const KEYBOARD_RESIZE_FAST_FACTOR = 3;

/** 两侧栏当前宽度。 */
export interface WorkspaceWidths {
  /** 左侧栏宽度，像素。 */
  sidebar: number;
  /** 右侧预览栏宽度，像素。 */
  preview: number;
}

/** 三栏布局扣除两条分隔线之后可分配给三栏的宽度。 */
export function workspaceAvailableWidth(totalWidth: number): number {
  const total = Number.isFinite(totalWidth) && totalWidth > 0 ? totalWidth : 0;
  return Math.max(0, total - RESIZER_WIDTH * 2);
}

/** 把宽度收窄到 [min, max] 并取整；无效数值回退到 min。 */
function clampWidth(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** 计算左侧栏允许的最大宽度：给预览栏与文件区各留最小宽度。 */
export function sidebarWidthLimit(totalWidth: number, previewWidth: number): number {
  const available = workspaceAvailableWidth(totalWidth);
  const preview = clampWidth(previewWidth, PREVIEW_MIN_WIDTH, PREVIEW_MAX_WIDTH);
  if (available <= 0) {
    return SIDEBAR_MAX_WIDTH;
  }
  return Math.min(
    SIDEBAR_MAX_WIDTH,
    Math.max(SIDEBAR_MIN_WIDTH, available - preview - MAIN_MIN_WIDTH),
  );
}

/** 计算右侧预览栏允许的最大宽度：给侧栏与文件区各留最小宽度。 */
export function previewWidthLimit(totalWidth: number, sidebarWidth: number): number {
  const available = workspaceAvailableWidth(totalWidth);
  const sidebar = clampWidth(sidebarWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
  if (available <= 0) {
    return PREVIEW_MAX_WIDTH;
  }
  return Math.min(
    PREVIEW_MAX_WIDTH,
    Math.max(PREVIEW_MIN_WIDTH, available - sidebar - MAIN_MIN_WIDTH),
  );
}

/** 收窄左侧栏宽度：保持预览栏不变，文件区不窄于最小宽度；尚未测出总宽度时只做固定范围收窄。 */
export function clampSidebarWidth(
  desired: number,
  totalWidth: number,
  previewWidth: number,
): number {
  const limit = sidebarWidthLimit(totalWidth, previewWidth);
  return clampWidth(desired, SIDEBAR_MIN_WIDTH, limit);
}

/** 收窄右侧预览栏宽度：保持侧栏不变，文件区不窄于最小宽度；尚未测出总宽度时只做固定范围收窄。 */
export function clampPreviewWidth(
  desired: number,
  totalWidth: number,
  sidebarWidth: number,
): number {
  const limit = previewWidthLimit(totalWidth, sidebarWidth);
  return clampWidth(desired, PREVIEW_MIN_WIDTH, limit);
}

/**
 * 窗口尺寸变化后重新约束两侧栏：优先收窄预览栏，再收窄侧栏，让中间文件区保住最小宽度。
 * 总宽度不足以容纳三栏最小宽度时返回两侧栏最小值，由外层横向滚动兜底。
 */
export function clampWorkspaceWidths(
  widths: WorkspaceWidths,
  totalWidth: number,
): WorkspaceWidths {
  const available = workspaceAvailableWidth(totalWidth);
  if (available <= 0) {
    return {
      sidebar: clampWidth(widths.sidebar, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH),
      preview: clampWidth(widths.preview, PREVIEW_MIN_WIDTH, PREVIEW_MAX_WIDTH),
    };
  }
  if (available <= SIDEBAR_MIN_WIDTH + MAIN_MIN_WIDTH + PREVIEW_MIN_WIDTH) {
    return { sidebar: SIDEBAR_MIN_WIDTH, preview: PREVIEW_MIN_WIDTH };
  }
  let sidebar = clampWidth(widths.sidebar, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
  let preview = clampWidth(widths.preview, PREVIEW_MIN_WIDTH, PREVIEW_MAX_WIDTH);
  const overflow = sidebar + preview + MAIN_MIN_WIDTH - available;
  if (overflow > 0) {
    const previewCut = Math.min(overflow, preview - PREVIEW_MIN_WIDTH);
    preview -= previewCut;
    const rest = overflow - previewCut;
    sidebar -= Math.min(rest, sidebar - SIDEBAR_MIN_WIDTH);
  }
  return { sidebar, preview };
}
