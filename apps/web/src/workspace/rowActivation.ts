/**
 * 文件行点击判定。
 * 勾选框等行内控件自己处理点击；文件主体、标签与行内空白都算激活该行。
 * 抽成纯函数便于在不挂载 Vue 组件的测试里核对判定边界。
 */

/** 行内自带交互控件的标记属性名，由 FileList 的勾选框容器提供。 */
const ROW_CONTROL_ATTRIBUTE = 'data-row-control';

/** 行内交互控件的选择器。 */
const ROW_CONTROL_SELECTOR = `[${ROW_CONTROL_ATTRIBUTE}]`;

/**
 * 判断点击目标是否落在行内控件里。
 * 只依赖 DOM 元素的 closest 能力；纯文本节点或没有 DOM 能力的对象按普通区域处理。
 */
export function isRowControlTarget(target: unknown): boolean {
  if (target === null || typeof target !== 'object') {
    return false;
  }
  const candidate = target as { closest?: unknown };
  if (typeof candidate.closest !== 'function') {
    return false;
  }
  return (candidate.closest as (selector: string) => unknown).call(target, ROW_CONTROL_SELECTOR) !== null;
}
