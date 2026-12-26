/**
 * 文件列表的浏览状态：排序、分页与无限滚动。
 * WorkspaceView 持有实际状态并传给 FileList；FileList 只读取 `browsing`，
 * 通过 `browse` 事件提交要改动的字段，不直接修改状态。
 */
import { t } from '../i18n';

/** 排序字段：名称、大小、原件修改时间、业务更新时间、路径与文件类型。 */
export type BrowsingSortBy = 'name' | 'size' | 'modifiedAt' | 'updatedAt' | 'path' | 'type';

/** 排序方向：升序或降序。 */
export type BrowsingSortOrder = 'asc' | 'desc';

/** 浏览方式：无限滚动或分页。 */
export type BrowsingMode = 'infinite' | 'pages';

/** 文件列表的浏览状态；页码从 1 开始。 */
export interface BrowsingState {
  /** 排序字段。 */
  sortBy: BrowsingSortBy;
  /** 排序方向。 */
  sortOrder: BrowsingSortOrder;
  /** 浏览方式。 */
  mode: BrowsingMode;
  /** 当前页码，从 1 开始。 */
  page: number;
  /** 满足条件的文件总数。 */
  total: number;
  /** 每页条数。 */
  pageSize: number;
}

/** 排序字段选项与当前界面语言下的标签；label 为读取器，切换语言后重新求值。 */
export const BROWSING_SORT_OPTIONS: ReadonlyArray<{ value: BrowsingSortBy; label: string }> = [
  { value: 'updatedAt', get label() { return t('browsing.sort.updatedAt'); } },
  { value: 'modifiedAt', get label() { return t('browsing.sort.modifiedAt'); } },
  { value: 'name', get label() { return t('browsing.sort.name'); } },
  { value: 'size', get label() { return t('browsing.sort.size'); } },
  { value: 'path', get label() { return t('browsing.sort.path'); } },
  { value: 'type', get label() { return t('browsing.sort.type'); } },
];

/** 默认每页条数，与列表默认载入条数保持一致。 */
export const DEFAULT_BROWSING_PAGE_SIZE = 50;

/** 分页可选每页条数。 */
export const BROWSING_PAGE_SIZE_OPTIONS: readonly number[] = [20, DEFAULT_BROWSING_PAGE_SIZE, 100, 200];

/** 排序方向的当前界面语言文案；读取时求值，切换语言后更新。 */
export const BROWSING_SORT_ORDER_LABELS: Readonly<Record<BrowsingSortOrder, string>> = {
  get asc() {
    return t('browsing.order.asc');
  },
  get desc() {
    return t('browsing.order.desc');
  },
};

/** 默认浏览状态：按原件修改时间降序、无限滚动、第一页、每页 50 条。 */
export const DEFAULT_BROWSING_STATE: Readonly<BrowsingState> = Object.freeze({
  sortBy: 'modifiedAt',
  sortOrder: 'desc',
  mode: 'infinite',
  page: 1,
  total: 0,
  pageSize: DEFAULT_BROWSING_PAGE_SIZE,
});

/** 判断字符串是否是受支持的排序字段，用于表单值的收窄。 */
export function isBrowsingSortBy(value: string): value is BrowsingSortBy {
  return BROWSING_SORT_OPTIONS.some((option) => option.value === value);
}

/** 按总数与每页条数计算总页数；没有数据时仍算第 1 页，每页条数无效时回退默认值。 */
export function pageCountOf(total: number, pageSize: number): number {
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const safeSize =
    Number.isFinite(pageSize) && pageSize > 0
      ? Math.floor(pageSize)
      : DEFAULT_BROWSING_PAGE_SIZE;
  return Math.max(1, Math.ceil(safeTotal / safeSize));
}

/** 把页码收窄到 1 到总页数之间；无效页码按第 1 页处理。 */
export function clampPage(page: number, totalPages: number): number {
  const safePages = Number.isFinite(totalPages) ? Math.max(1, Math.floor(totalPages)) : 1;
  const safePage = Number.isFinite(page) ? Math.floor(page) : 1;
  return Math.min(Math.max(1, safePage), safePages);
}

/** 页码窗口最多五项，接近首尾时向另一侧补足。 */
const PAGE_WINDOW = 5;
export function nearbyPages(page: number, totalPages: number): number[] {
  const count = Math.min(totalPages, PAGE_WINDOW);
  const first = Math.max(1, Math.min(page - Math.floor(count / 2), totalPages - count + 1));
  return Array.from({ length: count }, (_, index) => first + index);
}

/** 分页下拉可选的每页条数；当前值不在默认档位里时补进列表，避免下拉显示为空。 */
export function pageSizeOptionsOf(currentPageSize: number): number[] {
  const size =
    Number.isFinite(currentPageSize) && currentPageSize > 0
      ? Math.floor(currentPageSize)
      : DEFAULT_BROWSING_PAGE_SIZE;
  if (BROWSING_PAGE_SIZE_OPTIONS.includes(size)) {
    return [...BROWSING_PAGE_SIZE_OPTIONS];
  }
  return [...BROWSING_PAGE_SIZE_OPTIONS, size].sort((left, right) => left - right);
}

/** 视口上下额外挂载的行数，滚动时提前准备缩略图。 */
const BUFFER_ROWS = 5;

/** 按整行截取无限列表，网格末行不足一行仍保留高度。 */
export function visibleRange(
  length: number,
  columns: number,
  step: number,
  top: number,
  height: number,
) {
  const count = Math.ceil(length / columns);
  const first = Math.max(0, Math.min(count - 1, Math.floor(top / step)) - BUFFER_ROWS);
  const end = Math.min(count, Math.ceil((Math.max(0, top) + height) / step) + BUFFER_ROWS);
  return {
    start: first * columns,
    end: Math.min(length, end * columns),
    above: first * step,
    below: (count - end) * step,
  };
}
