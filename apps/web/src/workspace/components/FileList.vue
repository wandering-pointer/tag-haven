<script setup lang="ts">
/**
 * 文件区：当前结果里的文件，支持列表与网格两种视图。
 *
 * - 行/卡片可勾选（多选）；点击文件主体、标签或行内空白都会激活该行
 *   （Ctrl 切换选中、Shift 连选由上层处理），勾选框自己只切换勾选状态。
 * - 每一行/卡片都是拖拽赋标的落点：把侧栏的标签或常用组拖到文件上即可赋标。
 * - 文件上的彩色标签可拖到搜索栏、常用组等位置，不再点击筛选；标签按实际占据的空间自适应压缩为「+N」。
 * - 支持按常见字段排序，支持无限滚动与分页两种浏览方式；状态由上层通过 browsing 传入，
 *   本组件只读取并通过 browse 事件提交补丁。无限滚动沿用 loadMore 事件。
 * - 缺失原件的文件标出「原件缺失」；空结果显示空状态。
 */
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { canOpenDocument } from '@tag-haven/shared';
import AppIcon from '../../components/AppIcon.vue';
import { t } from '../../i18n';
import { beginMove, endMove, fileEffect, getDragPayload, readFileDrop, type FileDrop, takeDragPayload, type DragPayload } from '../dragState';
import { isRowControlTarget } from '../rowActivation';
import type { FileRowItem } from '../types';
import {
  BROWSING_SORT_OPTIONS,
  BROWSING_SORT_ORDER_LABELS,
  clampPage,
  isBrowsingSortBy,
  nearbyPages,
  pageCountOf,
  pageSizeOptionsOf,
  visibleRange,
  type BrowsingMode,
  type BrowsingSortOrder,
  type BrowsingState,
} from '../useBrowsing';
import FileTagList from './FileTagList.vue';
import { ICON_ID, ICON_URL } from '../demoData';
import FileThumbnail from './FileThumbnail.vue';

const props = defineProps<{
  /** 当前结果里的文件行。 */
  rows: FileRowItem[];
  realProject: boolean;
  allowTransfer: boolean;
  thumbnailEpoch: number;
  renameFile?: (id: string, name: string) => Promise<boolean>;
  deleteFile?: (id: string) => Promise<boolean>;
  operationError?: string;
  /** 选中的文件标识。 */
  selectedIds: string[];
  /** 详情面板正在展示的文件标识。 */
  activeFileId: string | null;
  /** 是否还有下一页。 */
  hasMore: boolean;
  /** 是否正在执行操作。 */
  busy: boolean;
  /** 视图模式：列表或网格。 */
  viewMode: 'list' | 'grid';
  /** 浏览状态：排序、分页与无限滚动；由上层持有，本组件只读取。 */
  browsing: BrowsingState;
}>();

const emit = defineEmits<{
  /** 切换一个文件的选中状态。 */
  toggle: [fileId: string];
  /** 点击文件主体：上层决定独占选中、追加还是连选，并切换详情。 */
  activate: [fileId: string, event: MouseEvent];
  open: [fileId: string];
  editTags: [mode: 'append' | 'remove'];
  feedback: [ok: boolean, message: string];
  /** 拖到某个文件上的载荷；没有有效载荷时为 null。 */
  dropPayload: [fileId: string, payload: DragPayload | null];
  /** 载入下一页。 */
  loadMore: [];
  transfer: [payload: FileDrop];
  /** 请求修改浏览状态的补丁（排序、分页或浏览方式）。 */
  browse: [patch: Partial<BrowsingState>];
}>();

/** 菜单只保存行标识，结果更新后不再操作旧文件。 */
const menu = ref<{ id: string; x: number; y: number } | null>(null);
const menuEl = ref<HTMLElement>();
const target = computed(() => props.rows.find((row) => row.id === menu.value?.id));
function closeMenu(): void {
  menu.value = null;
}
function dismissOutside(event: Event): void {
  if (!event.composedPath().includes(menuEl.value as HTMLElement)) closeMenu();
}
onMounted(() => {
  window.addEventListener('pointerdown', dismissOutside, true);
  window.addEventListener('resize', closeMenu);
  window.addEventListener('blur', closeMenu);
});
onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', dismissOutside, true);
  window.removeEventListener('resize', closeMenu);
  window.removeEventListener('blur', closeMenu);
});
watch(target, (row) => { if (!row) closeMenu(); });

/** 按实际菜单高度夹紧坐标，靠近窗口边缘时向内展开。 */
async function showMenu(event: MouseEvent, row: FileRowItem): Promise<void> {
  if (!isSelected(row.id)) emit('activate', row.id, new MouseEvent('click'));
  menu.value = { id: row.id, x: event.clientX, y: event.clientY };
  await nextTick();
  const el = menuEl.value;
  if (!el || !menu.value) return;
  const inset = 6;
  menu.value.x = Math.max(inset, Math.min(event.clientX, innerWidth - el.offsetWidth - inset));
  menu.value.y = Math.max(inset, Math.min(event.clientY, innerHeight - el.offsetHeight - inset));
  el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
}
/** 双击与右键打开使用同一白名单；服务端再次验证。 */
function canOpen(row: FileRowItem): boolean {
  return props.realProject && row.present && !props.busy && canOpenDocument(row.name);
}
function openRow(row: FileRowItem, event?: MouseEvent): void {
  if (event && (isRowControlTarget(event.target) || event.ctrlKey || event.shiftKey || event.metaKey)) return;
  if (canOpen(row)) emit('open', row.id);
  else if (!props.busy) emit('feedback', false, !props.realProject ? t('fileList.openDemoMissing') :
    !row.present ? t('fileList.openMissing') : t('fileList.openUnsupported'));
}
/** 复制完整的项目内相对路径，不泄露项目绝对路径。 */
async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    emit('feedback', true, t('fileList.copiedText'));
  } catch {
    emit('feedback', false, t('fileList.copyTextFailed'));
  }
}

/** 右键文件操作只对菜单指向的单个原件生效，不扩展到整批选中项。 */
const canCopyFile = typeof window.tagHaven?.copyFile === 'function';
async function copyOriginal(row: FileRowItem): Promise<void> {
  const ok = await window.tagHaven?.copyFile?.(row.id).catch(() => false);
  emit('feedback', !!ok, ok ? t('fileList.copiedFile') : t('fileList.copyFileFailed'));
}

/** 锁定弹窗打开时的文件标识与路径，避免刷新列表后误操作另一行。 */
const dialog = ref<HTMLDialogElement>();
const action = ref<{ kind: 'rename' | 'delete'; row: FileRowItem }>();
const newName = ref('');
const nameField = ref<HTMLInputElement>();
const submitting = ref(false);
const errorText = ref('');
async function beginAction(kind: 'rename' | 'delete', row: FileRowItem): Promise<void> {
  action.value = { kind, row };
  newName.value = row.name;
  errorText.value = '';
  closeMenu();
  await nextTick();
  dialog.value?.showModal();
  if (kind === 'rename') {
    const dot = row.name.lastIndexOf('.');
    nameField.value?.focus();
    nameField.value?.setSelectionRange(0, dot > 0 ? dot : row.name.length);
  } else {
    dialog.value?.querySelector<HTMLButtonElement>('[data-cancel]')?.focus();
  }
}

/** 删除只从显式确认按钮触发，失败时保留上下文和中文提示。 */
async function commitAction(): Promise<void> {
  if (!action.value || submitting.value || props.busy) return;
  const { kind, row } = action.value;
  if (!props.rows.some((item) => item.id === row.id && item.relativePath === row.relativePath && item.present)) {
    errorText.value = t('fileList.changed');
    return;
  }
  submitting.value = true;
  try {
    const ok = kind === 'rename' ? await props.renameFile?.(row.id, newName.value.trim())
      : await props.deleteFile?.(row.id);
    if (ok) dialog.value?.close();
    else errorText.value = props.operationError || t('fileList.operationIncomplete');
  } catch {
    errorText.value = t('fileList.operationRefresh');
  } finally {
    submitting.value = false;
  }
}

/** 当前悬停着拖拽物的文件标识。 */
const dropTargetId = ref<string | null>(null);

/** 文件区滚动容器，用于判断无限滚动是否接近底部。 */
const scrollEl = ref<HTMLElement | null>(null);

/** 是否正在等待上一次 loadMore 的响应，避免滚动时重复触发。 */
let loadMoreRequested = false;

/** 当前是否使用无限滚动。 */
const isInfinite = computed(() => props.browsing.mode === 'infinite');

/** 总页数；页码从 1 开始。 */
const totalPages = computed(() => pageCountOf(props.browsing.total, props.browsing.pageSize));

/** 当前页码；越界时按有效范围显示。 */
const currentPage = computed(() => clampPage(props.browsing.page, totalPages.value));

/** 跳页输入只在提交时生效，切换页码后同步。 */
const jumpPage = ref<number | string>(currentPage.value);
watch(currentPage, (page) => { jumpPage.value = page; });

/** 分页下拉可选的每页条数。 */
const pageSizeOptions = computed(() => pageSizeOptionsOf(props.browsing.pageSize));

/** 当前排序方向的中文文案。 */
const sortOrderLabel = computed(() => BROWSING_SORT_ORDER_LABELS[props.browsing.sortOrder]);

/** 排序按钮的提示：说明当前方向与点击后的方向。 */
const sortOrderTitle = computed(() => {
  const next: BrowsingSortOrder = props.browsing.sortOrder === 'asc' ? 'desc' : 'asc';
  return t('browsing.orderTitle', {
    current: BROWSING_SORT_ORDER_LABELS[props.browsing.sortOrder],
    next: BROWSING_SORT_ORDER_LABELS[next],
  });
});

/** 是否显示分页条：分页模式下始终显示，结果不足一页或因筛选为空也固定在底部。 */
const showPager = computed(() => !isInfinite.value);

/** 拖动图标使用常驻屏外节点，浏览器在拖动开始时截图。 */
const badge = ref<HTMLElement>();
const importing = ref(false);
function startMove(event: DragEvent, id: string): void {
  if (!event.dataTransfer || event.target !== event.currentTarget || !badge.value) return;
  const count = beginMove(event.dataTransfer, id, props.selectedIds);
  badge.value.querySelector('strong')!.textContent = String(count);
  event.dataTransfer.setDragImage(badge.value, 8, 8);
}

/** 文件列表空白处、空状态和文件行均接收外部文件。 */
function overList(event: DragEvent): void {
  if (!event.dataTransfer || fileEffect(event.dataTransfer) !== 'copy') return;
  event.preventDefault();
  importing.value = props.allowTransfer && !props.busy;
  event.dataTransfer.dropEffect = importing.value ? 'copy' : 'none';
}
function dropList(event: DragEvent): void {
  importing.value = false;
  if (!event.dataTransfer || fileEffect(event.dataTransfer) !== 'copy') return;
  event.preventDefault();
  if (!props.allowTransfer || props.busy) return;
  const payload = readFileDrop(event.dataTransfer);
  if (payload) emit('transfer', payload);
}

/** 拖拽物进入一个文件。 */
function onDragOver(event: DragEvent, fileId: string): void {
  if (!getDragPayload()) return;
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy';
  }
  dropTargetId.value = fileId;
}

/** 拖拽物离开一个文件。 */
function onDragLeave(fileId: string): void {
  if (dropTargetId.value === fileId) {
    dropTargetId.value = null;
  }
}

/** 在一个文件上松手：把载荷交给上层。 */
function onDrop(event: DragEvent, fileId: string): void {
  if (!getDragPayload()) return;
  event.preventDefault();
  dropTargetId.value = null;
  emit('dropPayload', fileId, takeDragPayload());
}

/** 点击文件行：勾选框以外的区域都按激活该文件处理。 */
function onRowClick(event: MouseEvent, fileId: string): void {
  if (isRowControlTarget(event.target)) {
    return;
  }
  emit('activate', fileId, event);
}

/** 选择集仅在选择变化时构造一次。 */
const selectedSet = computed(() => new Set(props.selectedIds));

/** 无限滚动按整行裁切，前后保留缓冲，网格列数以实际 CSS 布局为准。 */
const listEl = ref<HTMLElement | null>(null);
const viewportHeight = ref(0);
const scrollTop = ref(0);
const columns = ref(1);
const stride = ref(0);

/** 工具栏在滚动时吸顶，滚动量即被遮住的列表高度。 */
function measureList(): void {
  const list = listEl.value;
  const container = scrollEl.value;
  if (!list || !container) return;
  const style = getComputedStyle(list);
  columns.value = style.display === 'grid' ? style.gridTemplateColumns.split(' ').length : 1;
  stride.value = parseFloat(style.getPropertyValue('--row-height')) + parseFloat(style.rowGap);
  viewportHeight.value = container.clientHeight;
}

watch([listEl, () => props.viewMode, isInfinite], (_, __, cleanup) => {
  if (!listEl.value || !scrollEl.value || !isInfinite.value) return;
  scrollTop.value = scrollEl.value.scrollTop;
  measureList();
  const observer = new ResizeObserver(measureList);
  observer.observe(scrollEl.value);
  observer.observe(listEl.value);
  window.addEventListener('resize', measureList);
  cleanup(() => {
    observer.disconnect();
    window.removeEventListener('resize', measureList);
  });
}, { flush: 'post' });

/** 用上下内边距保留总滚动高度，末行不足一整行时也按一行计算。 */
const windowed = computed(() => {
  const rows = props.rows;
  const step = stride.value;
  if (!isInfinite.value) return { rows, style: undefined };
  // 首次布局先挂载容器，测得列数与行高后再创建可见文件组件。
  if (!step) return { rows: [], style: undefined };
  const range = visibleRange(rows.length, columns.value, step, scrollTop.value, viewportHeight.value);
  return {
    rows: rows.slice(range.start, range.end),
    style: {
      paddingTop: range.above + 'px',
      paddingBottom: `calc(var(--bottom-space) + ${range.below}px)`,
    },
  };
});

/** 这一行是否被选中。 */
function isSelected(fileId: string): boolean {
  return selectedSet.value.has(fileId);
}

/** 切换排序字段：回到第 1 页，方向保持不变。 */
function onSortByChange(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) {
    return;
  }
  const value = target.value;
  if (!isBrowsingSortBy(value) || value === props.browsing.sortBy) {
    return;
  }
  emit('browse', { sortBy: value, page: 1 });
}

/** 切换排序方向：升序与降序互换，回到第 1 页。 */
function toggleSortOrder(): void {
  const sortOrder: BrowsingSortOrder = props.browsing.sortOrder === 'asc' ? 'desc' : 'asc';
  emit('browse', { sortOrder, page: 1 });
}

/** 切换浏览方式：无限滚动或分页。 */
function setMode(mode: BrowsingMode): void {
  if (mode === props.browsing.mode) {
    return;
  }
  emit('browse', { mode });
}

/** 修改每页条数：回到第 1 页。 */
function onPageSizeChange(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) {
    return;
  }
  const value = Number(target.value);
  if (!Number.isFinite(value) || value <= 0 || value === props.browsing.pageSize) {
    return;
  }
  emit('browse', { pageSize: value, page: 1 });
}

/** 跳到指定页；越界页码自动收窄，当前页不变时不重复提交。 */
function goToPage(nextPage: number): void {
  const target = clampPage(nextPage, totalPages.value);
  if (target === props.browsing.page) {
    return;
  }
  if (scrollEl.value) scrollEl.value.scrollTop = 0;
  emit('browse', { page: target });
}

/** 只有向下滚动才提前一屏加载，追加后仅在无法滚动时继续补齐。 */
function maybeRequestMore(scrolling = false): void {
  const el = scrollEl.value;
  if (!el || !isInfinite.value || !props.hasMore || !el.clientHeight) return;
  const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
  if (scrolling ? remaining <= el.clientHeight : el.scrollHeight <= el.clientHeight) {
    requestMore();
  }
}

/** 记录滚动方向，避免回滚或布局变化反复触发续读。 */
function onScroll(): void {
  const top = scrollEl.value?.scrollTop ?? 0;
  const down = top > scrollTop.value;
  scrollTop.value = top;
  closeMenu();
  if (down) maybeRequestMore(true);
}

/** 手动点击「载入更多」：沿用同一个 loadMore 事件。 */
function requestMore(): void {
  if (props.busy || loadMoreRequested) {
    return;
  }
  loadMoreRequested = true;
  emit('loadMore');
}

watch([listEl, () => props.rows, () => props.busy, () => props.hasMore, isInfinite],
  async () => {
    loadMoreRequested = false;
    await nextTick();
    maybeRequestMore();
  }, { flush: 'post' },
);

/** 虚拟列表先移到目标行，分页则直接定位已渲染的文件。 */
function revealActive(): void {
  const el = scrollEl.value;
  if (!el) return;
  if (isInfinite.value) {
    measureList();
    const index = props.rows.findIndex((row) => row.id === props.activeFileId);
    if (index < 0) return;
    el.scrollTop = Math.floor(index / columns.value) * stride.value
      - Math.max(0, (el.clientHeight - stride.value) / 2);
    scrollTop.value = el.scrollTop;
  } else {
    listEl.value?.querySelector('.is-active')?.scrollIntoView({ block: 'center' });
  }
}
defineExpose({ revealActive });
</script>

<template>
  <section
    ref="scrollEl"
    class="file-list"
    :class="[`file-list--${props.viewMode}`, { 'is-importing': importing }]"
    @dragover="overList"
    @dragleave="!scrollEl?.contains($event.relatedTarget as Node | null) && (importing = false)"
    @drop="dropList"
    :aria-label="t('fileList.aria')"
    @scroll.passive="onScroll"
  >
    <div ref="badge" class="move-badge" aria-hidden="true"><AppIcon name="file" :size="20" /><strong /></div>
    <div v-if="props.rows.length > 0" class="file-list__toolbar">
      <div class="file-list__sort" role="group" :aria-label="t('fileList.sortAria')">
        <label class="file-list__field">
          <span class="file-list__field-label">{{ t('fileList.sortLabel') }}</span>
          <select
            class="file-list__select"
            :value="props.browsing.sortBy"
            :aria-label="t('fileList.sortFieldAria')"
            @change="onSortByChange"
          >
            <option v-for="option in BROWSING_SORT_OPTIONS" :key="option.value" :value="option.value">
              {{ option.label }}
            </option>
          </select>
        </label>
        <button
          type="button"
          class="file-list__order"
          :aria-label="sortOrderTitle"
          :title="sortOrderTitle"
          @click="toggleSortOrder"
        >
          <AppIcon
            :name="props.browsing.sortOrder === 'asc' ? 'chevron-up' : 'chevron-down'"
            :size="13"
          />
          <span>{{ sortOrderLabel }}</span>
        </button>
      </div>

      <div class="file-list__modes" role="group" :aria-label="t('fileList.browseModeAria')">
        <button
          type="button"
          class="file-list__mode"
          :class="{ 'is-active': isInfinite }"
          :aria-pressed="isInfinite"
          :title="t('fileList.infiniteTitle')"
          @click="setMode('infinite')"
        >
          {{ t('fileList.infinite') }}
        </button>
        <button
          type="button"
          class="file-list__mode"
          :class="{ 'is-active': !isInfinite }"
          :aria-pressed="!isInfinite"
          :title="t('fileList.pagesTitle')"
          @click="setMode('pages')"
        >
          {{ t('fileList.pages') }}
        </button>
      </div>
    </div>

    <div v-if="props.rows.length === 0" class="file-list__empty">
      <span class="file-list__empty-icon" aria-hidden="true"><AppIcon name="inbox" :size="30" /></span>
      <slot name="empty">
        <p class="file-list__empty-title">{{ t('fileList.emptyTitle') }}</p>
        <p class="file-list__empty-hint">{{ t('fileList.emptyHint') }}</p>
      </slot>
    </div>

    <ul v-else ref="listEl" class="file-list__items" :class="{ 'is-windowed': isInfinite }"
      :style="windowed.style">
      <li
        v-for="row in windowed.rows"
        :key="row.id"
        class="file-item"
        :draggable="(!realProject || allowTransfer) && row.present && !busy"
        @dragstart="startMove($event, row.id)"
        @dragend="endMove"
        :class="{
          'is-selected': isSelected(row.id),
          'is-active': row.id === props.activeFileId,
          'is-drop-target': row.id === dropTargetId,
          'is-missing': !row.present,
        }"
        @dragover="onDragOver($event, row.id)"
        @dragleave="onDragLeave(row.id)"
        @drop="onDrop($event, row.id)"
        @click="onRowClick($event, row.id)"
        @dblclick="openRow(row, $event)"
        @contextmenu.prevent="showMenu($event, row)"
      >
        <label class="file-item__check" :title="t('fileList.selectTitle', { name: row.name })" data-row-control>
          <input
            class="file-item__checkbox"
            type="checkbox"
            :checked="isSelected(row.id)"
            :aria-label="t('fileList.selectTitle', { name: row.name })"
            @change="emit('toggle', row.id)"
          />
        </label>

        <button
          type="button"
          class="file-item__main"
          :data-file-id="row.id"
          :aria-current="row.id === props.activeFileId ? 'true' : undefined"
          :title="row.name"
        >
          <FileThumbnail :sample="!realProject && row.id === ICON_ID ? ICON_URL : undefined" :key="thumbnailEpoch" :row="row" :enabled="realProject && row.present" :grid="viewMode === 'grid'" />
          <span class="file-item__info">
            <span class="file-item__name">{{ row.name }}</span>
            <span class="file-item__meta">
              <span class="file-item__space" :title="row.spaceText">
                <AppIcon name="folder" :size="11" />
                <span>{{ row.spaceText }}</span>
              </span>
              <span>{{ row.sizeText }}</span>
              <span class="file-item__time">{{ row.updatedText }}</span>
            </span>
            <span v-if="!row.present" class="file-item__missing">
              <AppIcon name="alert" :size="11" />
              {{ t('file.originalMissing') }}
            </span>
          </span>
        </button>

        <FileTagList class="file-item__tags" :tags="row.tags" :grid="viewMode === 'grid'" />
      </li>
    </ul>

    <div v-if="isInfinite && props.hasMore" class="file-list__more-wrap">
      <button
        type="button"
        class="th-btn file-list__more"
        :disabled="props.busy"
        @click="requestMore"
      >
        <AppIcon name="chevron-down" :size="14" />
        {{ props.busy ? t('fileList.loadingMore') : t('fileList.loadMore') }}
      </button>
    </div>
    <div v-else-if="showPager" class="file-list__pager" role="navigation" :aria-label="t('fileList.pagerAria')">
      <label class="file-list__field">
        <span class="file-list__field-label">{{ t('fileList.perPage') }}</span>
        <select
          class="file-list__select"
          :value="props.browsing.pageSize"
          :aria-label="t('fileList.pageSizeAria')"
          @change="onPageSizeChange"
        >
          <option v-for="size in pageSizeOptions" :key="size" :value="size">{{ t('fileList.pageSizeOption', { size }) }}</option>
        </select>
      </label>
      <div class="file-list__page-nav">
        <button
          type="button"
          class="th-btn th-btn--sm file-list__page-btn"
          :disabled="props.busy || currentPage <= 1"
          :aria-label="t('fileList.prev')"
          @click="goToPage(currentPage - 1)"
        >
          <AppIcon name="chevron-left" :size="13" />
        </button>
        <button
          v-for="page in nearbyPages(currentPage, totalPages)"
          :key="page"
          type="button"
          class="th-btn th-btn--sm file-list__page-btn"
          :class="{ 'th-btn--primary': page === currentPage }"
          :aria-current="page === currentPage ? 'page' : undefined"
          :disabled="props.busy"
          @click="goToPage(page)"
        >{{ page }}</button>
        <button
          type="button"
          class="th-btn th-btn--sm file-list__page-btn"
          :disabled="props.busy || currentPage >= totalPages"
          :aria-label="t('fileList.next')"
          @click="goToPage(currentPage + 1)"
        >
          <AppIcon name="chevron-right" :size="13" />
        </button>
      </div>
      <form class="file-list__field" @submit.prevent="goToPage(Number(jumpPage))">
        <input v-model.number="jumpPage" class="file-list__select file-list__jump" type="number"
          min="1" :max="totalPages" required :aria-label="t('fileList.jumpPage')" @focus="($event.target as HTMLInputElement).select()" />
        <span class="file-list__page-info">/ {{ totalPages }}</span>
        <button class="th-btn th-btn--sm" :disabled="props.busy">{{ t('fileList.jump') }}</button>
      </form>
    </div>
  </section>
  <Teleport to="body">
    <div v-if="menu && target" ref="menuEl" class="file-menu" role="group" :aria-label="t('fileList.menuAria')"
      :style="{ left: `${menu.x}px`, top: `${menu.y}px` }"
      @click="closeMenu" @contextmenu.prevent @keydown.esc.stop="closeMenu"
      @focusout="!menuEl?.contains($event.relatedTarget as Node | null) && closeMenu()">
      <button :disabled="!canOpen(target)" @click="openRow(target)">{{ t('fileList.open') }}</button>
      <button @click="emit('activate', target.id, $event)">{{ t('fileList.details') }}</button>
      <hr />
      <button :disabled="busy || !realProject || !target.present || !canCopyFile" @click="copyOriginal(target)">{{ t('fileList.copyFile') }}</button>
      <button @click="copyText(target.name)">{{ t('fileList.copyName') }}</button>
      <button @click="copyText(target.relativePath)">{{ t('fileList.copyPath') }}</button>
      <hr />
      <button :disabled="busy" @click="emit('editTags', 'append')">{{ t('fileList.addTags') }}</button>
      <button :disabled="busy" @click="emit('editTags', 'remove')">{{ t('fileList.removeTags') }}</button>
      <hr />
      <button :disabled="busy || !realProject || !target.present" @click="beginAction('rename', target)">{{ t('fileList.rename') }}</button>
      <button class="danger" :disabled="busy || !realProject || !target.present" @click="beginAction('delete', target)">{{ t('fileList.delete') }}</button>
    </div>
    <dialog v-if="action" ref="dialog" class="original-dialog" aria-labelledby="original-title"
      @keydown.stop @cancel="submitting && $event.preventDefault()" @close="action = undefined">
      <h3 id="original-title">{{ action.kind === 'rename' ? t('fileList.renameTitle') : t('fileList.deleteTitle') }}</h3>
      <p class="original-path">{{ action.row.relativePath }}</p>
      <input v-if="action.kind === 'rename'" ref="nameField" v-model="newName" class="th-input"
        :aria-label="t('fileList.newNameAria')" autocomplete="off" spellcheck="false" :disabled="submitting" @keydown.enter.prevent="!$event.isComposing && commitAction()" />
      <p v-else>{{ t('fileList.deleteWarning') }}</p>
      <p v-if="errorText" role="alert" class="danger">{{ errorText }}</p>
      <footer>
        <button class="th-btn" data-cancel :disabled="submitting" @click="dialog?.close()">{{ t('fileList.cancel') }}</button>
        <button class="th-btn th-btn--primary" :class="{ 'delete-confirm': action.kind === 'delete' }"
          :disabled="submitting || busy || (action.kind === 'rename' && (!newName.trim() || newName.trim() === action.row.name))"
          @click="commitAction">{{ action.kind === 'delete' ? t('fileList.confirmDelete') : t('fileList.saveName') }}</button>
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped>
.move-badge {
  position: fixed; left: -1000px; top: 0; pointer-events: none;
  display: flex; gap: 6px; align-items: center; padding: 6px 10px;
  background: var(--th-accent); color: white; border-radius: 8px;
}
.file-list.is-importing { outline: 2px dashed var(--th-accent); outline-offset: -3px; }
.file-list__items, .file-menu { user-select: none; }
.original-dialog {
  width: min(390px, 90vw); padding: 22px; background: var(--th-surface); color: var(--th-text);
  border: 1px solid var(--th-border); border-radius: 14px; box-shadow: 0 18px 60px #0003;
  font-size: 14px; line-height: 1.6; overflow-wrap: anywhere; margin: auto;
}
.original-dialog::backdrop { background: #11182766; }
.original-dialog h3 { margin: 0; font-size: 17px; }
.original-dialog p { margin: 12px 0; }
.original-path { font-weight: 600; }
.original-dialog input { width: 100%; }
.original-dialog footer { display: flex; gap: 10px; justify-content: flex-end; margin-top: 20px; }
.original-dialog .delete-confirm { color: white; background: #bc303b; border-color: #bc303b; }
.file-menu button.danger, .original-dialog .danger { color: var(--th-danger); }
.file-menu {
  position: fixed; z-index: 3000; display: grid; padding: 5px; min-width: 166px;
  max-height: calc(100vh - 12px); overflow: auto; border: 1px solid var(--th-border);
  border-radius: 10px; background: var(--th-surface); box-shadow: 0 8px 28px #0002;
}
.file-menu button {
  font: inherit; font-size: 13px; text-align: left; padding: 7px 13px; border-radius: 6px;
  border: 0; background: transparent; color: var(--th-text); cursor: pointer;
}
.file-menu button:disabled { opacity: .45; cursor: default; }
.file-menu button:enabled:hover, .file-menu button:focus-visible { background: var(--th-accent-soft); }
.file-menu hr { width: 100%; margin: 4px 0; border: 0; border-top: 1px solid var(--th-border); }
.file-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: none;
  padding: 0 10px;
  display: flex;
  flex-direction: column;
}

.file-list__toolbar {
  flex: none;
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  margin-inline: -10px;
  padding: 6px 14px;
  background: var(--th-surface);
}

.file-list__sort,
.file-list__modes {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.file-list__field {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--th-text-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.file-list__select {
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text);
  font-size: 12px;
  cursor: pointer;
}

.file-list__select:hover {
  border-color: var(--th-border-strong);
}

.file-list__order,
.file-list__mode {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text-muted);
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color 0.12s ease,
    border-color 0.12s ease,
    color 0.12s ease;
}

.file-list__order:hover,
.file-list__mode:hover {
  border-color: var(--th-border-strong);
  background: var(--th-surface-muted);
  color: var(--th-text);
}

.file-list__mode.is-active {
  border-color: var(--th-accent);
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
  font-weight: 500;
}

.file-list__empty {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 260px;
  padding: 32px 16px 40px;
  color: var(--th-text-muted);
  text-align: center;
}

.file-list__empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 58px;
  height: 58px;
  margin-bottom: 8px;
  border-radius: 50%;
  background: var(--th-surface-muted);
  color: var(--th-text-faint);
}

.file-list__empty-title {
  margin: 0;
  color: var(--th-text);
  font-size: 14px;
  font-weight: 600;
}

.file-list__empty-hint {
  margin: 0;
  font-size: 12.5px;
}

/* ---------- 列表视图 ---------- */

/* 固定行高为缺失提示、窄屏换行和双行网格标题留出空间。 */
.file-list__items {
  --bottom-space: 14px;
  --row-height: 64px;
}

.file-list--grid .file-list__items {
  --row-height: 196px;
}

.file-list__items.is-windowed .file-item {
  box-sizing: border-box;
  height: var(--row-height);
}

.file-list--list .file-list__items {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 1px;
  margin: 0;
  padding: 0 0 var(--bottom-space);
  list-style: none;
}

.file-list--list .file-item {
  position: relative;
  display: grid;
  /* 文件名和元信息按内容取宽，短名称空出的区域全部留给标签。 */
  grid-template-columns: auto fit-content(58%) minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  min-height: 46px;
  padding: 5px 10px 5px 6px;
  border-radius: 7px;
  cursor: pointer;
}

.file-list--list .file-item:hover {
  background: var(--th-surface-hover);
}

.file-list--list .file-item.is-selected {
  background: var(--th-accent-soft);
}

.file-list--list .file-item.is-active {
  box-shadow: inset 3px 0 0 var(--th-accent);
}

.file-list--list .file-item.is-active.is-selected {
  background: #dff2f1;
}

.file-list--list .file-item.is-drop-target {
  background: var(--th-accent-softer);
  outline: 2px dashed var(--th-accent);
  outline-offset: -2px;
}

.file-item__check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 30px;
  cursor: pointer;
}

.file-item__checkbox {
  width: 15px;
  height: 15px;
  margin: 0;
  accent-color: var(--th-accent);
  cursor: pointer;
}

.file-item__main {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.file-item__info {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.file-item__name {
  overflow: hidden;
  color: var(--th-text);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-item.is-active .file-item__name {
  color: var(--th-accent-strong);
  font-weight: 600;
}

.file-item__meta {
  display: flex;
  align-items: center;
  gap: 4px 10px;
  min-width: 0;
  overflow: hidden;
  color: var(--th-text-faint);
  font-size: 11.5px;
  line-height: 1.4;
  white-space: nowrap;
}

.file-item__space {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.file-item__missing {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--th-danger);
  font-size: 11.5px;
}

.file-item__tags {
  justify-self: stretch;
  min-width: 0;
  max-width: 100%;
}

.file-list--list .file-item__tags {
  justify-content: flex-end;
}

.file-list--grid .file-item__tags {
  flex: none;
  justify-content: center;
}

.file-item.is-drop-target :deep(.file-tag-list__empty) {
  color: var(--th-accent-strong);
}

/* ---------- 网格视图 ---------- */

.file-list--grid .file-list__items {
  display: grid;
  flex: none;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 196px), 1fr));
  gap: 10px;
  margin: 0;
  padding: 0 0 var(--bottom-space);
  list-style: none;
}

.file-list--grid .file-item {
  height: var(--row-height);
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 4px 8px 3px;
  border: 1px solid var(--th-border);
  border-radius: 10px;
  background: var(--th-surface);
  cursor: pointer;
  transition:
    border-color 0.12s ease,
    box-shadow 0.12s ease,
    background-color 0.12s ease;
}

.file-list--grid .file-item:hover {
  border-color: var(--th-border-strong);
  box-shadow: var(--th-shadow-sm);
}

.file-list--grid .file-item.is-selected {
  border-color: #9fd4d2;
  background: var(--th-accent-softer);
}

.file-list--grid .file-item.is-active {
  border-color: var(--th-accent);
  box-shadow: 0 0 0 2px var(--th-accent-ring);
}

.file-list--grid .file-item.is-drop-target {
  border-color: var(--th-accent);
  background: var(--th-accent-softer);
  outline: 2px dashed var(--th-accent);
  outline-offset: -3px;
}

.file-list--grid .file-item__check {
  position: absolute;
  top: 5px;
  left: 5px;
  z-index: 1;
  width: 24px;
  height: 24px;
  border-radius: 6px;
}

.file-list--grid .file-item__main {
  flex: 1;
  min-height: 0;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  width: 100%;
  text-align: center;
}

.file-list--grid .file-item__info {
  flex: none;
  align-items: center;
  width: 100%;
  gap: 1px;
}

.file-list--grid .file-item__name {
  display: -webkit-box;
  width: 100%;
  overflow: hidden;
  font-size: 12.5px;
  white-space: normal;
  word-break: break-all;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
}

.file-list--grid .file-item__meta {
  max-width: 100%;
  justify-content: center;
  gap: 1px 8px;
  white-space: nowrap;
}

.file-list--grid .file-item__time {
  display: none;
}

.file-list--grid :deep(.file-tag-list__empty) {
  display: none;
}

.file-list--grid .file-item__missing {
  position: absolute;
  top: 8px;
  right: 8px;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--th-surface);
}

.file-list__more-wrap {
  display: flex;
  flex: none;
  justify-content: center;
  padding: 14px 0 18px;
}

.file-list__pager {
  position: sticky;
  bottom: 0;
  z-index: 1;
  flex: none;
  margin-top: auto;
  background: var(--th-surface);
  border-top: 1px solid var(--th-border);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 10px;
  padding: 10px 4px 8px;
}

.file-list__page-nav {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px;
  margin-inline: auto;
}

.file-list__page-btn {
  min-width: 26px;
  padding-inline: 5px;
}

.file-list__jump {
  width: 5em;
}

.file-list__page-info {
  color: var(--th-text-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* 窄屏：列表行标签换到名称下方。 */
@media (max-width: 760px) {
  .file-list--list .file-list__items {
    --row-height: 98px;
  }

  .file-list--list .file-item {
    grid-template-columns: auto minmax(0, 1fr);
  }

  .file-list--list .file-item__tags {
    grid-column: 2;
    justify-content: flex-start;
    justify-self: stretch;
  }
}
</style>
