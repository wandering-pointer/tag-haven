/**
 * 文件标签的自适应排布：按每个标签实际渲染宽度与当前可用宽度，
 * 计算指定行数内能完整展示几个标签，挤不下的收进「+N」。
 * 纯函数，不读取 DOM；宽度由 FileTagList 测量后传入。
 */

/** 标签之间的间距（像素），与 FileTagList 的样式保持一致。 */
export const TAG_GAP_PX = 4;

/**
 * 计算指定行数内可直接展示的标签数量。
 *
 * - 所有标签加上间距都放得下时返回标签总数，不出现「+N」。
 * - 放不下时预留「+N」的宽度及它与最后一个标签之间的间距，返回能完整放下的标签数；
 *   连第一个标签都放不下时返回 0，只显示「+N」。
 * - 可用宽度还没测出来（不大于 0）时先全部展示，避免首次渲染闪烁。
 */
export function fitTagCount(
  tagWidths: readonly number[],
  availableWidth: number,
  gap: number,
  moreWidth: number,
  maxRows = 1,
): number {
  const total = tagWidths.length;
  if (total === 0) {
    return 0;
  }
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) {
    return total;
  }
  let row = 1;
  let used = 0;
  // 记录仍能容纳「+N」的最长前缀，允许计数胶囊独占下一行。
  let fit = 0;
  for (const [index, width] of tagWidths.entries()) {
    if (width > availableWidth) return fit;
    if (used + gap + width > availableWidth && used > 0) {
      if (++row > maxRows) return fit;
      used = 0;
    }
    used += (used > 0 ? gap : 0) + width;
    if (row < maxRows || used + gap + moreWidth <= availableWidth) fit = index + 1;
  }
  return total;
}
