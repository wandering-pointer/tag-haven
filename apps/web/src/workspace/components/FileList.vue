<script setup lang="ts">
/**
 * 文件列表：当前结果里的文件行。
 * 行上可以勾选、切换详情，并作为拖拽赋标的落点；窄屏时按卡片布局折行。
 */
import { ref } from 'vue';
import { takeDragPayload } from '../dragState';
import type { FileRowItem } from '../types';

const props = defineProps<{
  /** 当前结果里的文件行。 */
  rows: FileRowItem[];
  /** 选中的文件标识。 */
  selectedIds: string[];
  /** 详情面板正在展示的文件标识。 */
  activeFileId: string | null;
  /** 是否已选中当前结果里的全部文件。 */
  allSelected: boolean;
  /** 已载入的结果数。 */
  loadedCount: number;
  /** 满足条件的总数。 */
  totalCount: number;
  /** 是否还有下一页。 */
  hasMore: boolean;
  /** 是否正在执行操作。 */
  busy: boolean;
}>();

const emit = defineEmits<{
  /** 切换一行的选中状态。 */
  toggle: [fileId: string];
  /** 选中或取消选中全部。 */
  toggleAll: [];
  /** 把详情面板切到某个文件。 */
  activate: [fileId: string];
  /** 拖到某一行上的载荷。 */
  dropPayload: [fileId: string, payload: ReturnType<typeof takeDragPayload>];
  /** 载入下一页。 */
  loadMore: [];
}>();

/** 当前悬停着拖拽物的文件行。 */
const dropTargetId = ref<string | null>(null);

/** 拖拽物进入一行。 */
function onDragOver(event: DragEvent, fileId: string): void {
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy';
  }
  dropTargetId.value = fileId;
}

/** 拖拽物离开一行。 */
function onDragLeave(fileId: string): void {
  if (dropTargetId.value === fileId) {
    dropTargetId.value = null;
  }
}

/** 在一行上松手：把载荷交给上层。 */
function onDrop(event: DragEvent, fileId: string): void {
  event.preventDefault();
  dropTargetId.value = null;
  emit('dropPayload', fileId, takeDragPayload());
}

/** 这一行是否被选中。 */
function isSelected(fileId: string): boolean {
  return props.selectedIds.includes(fileId);
}
</script>

<template>
  <section class="file-list" aria-label="文件">
    <div class="file-list__bar">
      <label class="file-list__select-all">
        <input type="checkbox" :checked="allSelected" @change="emit('toggleAll')" />
        <span>全选当前结果</span>
      </label>
      <span class="file-list__count">
        {{ loadedCount === totalCount ? `共 ${totalCount} 个文件` : `已载入 ${loadedCount} 个，共 ${totalCount} 个` }}
      </span>
    </div>

    <p v-if="rows.length === 0" class="file-list__empty">没有符合条件的文件。</p>

    <ul v-else class="file-list__rows">
      <li
        v-for="row in rows"
        :key="row.id"
        class="file-list__row"
        :class="{
          'is-selected': isSelected(row.id),
          'is-active': row.id === activeFileId,
          'is-drop-target': row.id === dropTargetId,
        }"
        @dragover="onDragOver($event, row.id)"
        @dragleave="onDragLeave(row.id)"
        @drop="onDrop($event, row.id)"
      >
        <input
          class="file-list__check"
          type="checkbox"
          :checked="isSelected(row.id)"
          :aria-label="`选中「${row.name}」`"
          @change="emit('toggle', row.id)"
        />
        <button type="button" class="file-list__main" @click="emit('activate', row.id)">
          <span class="file-list__name">{{ row.name }}</span>
          <span class="file-list__meta">
            <span>{{ row.spaceText }}</span>
            <span>{{ row.sizeText }}</span>
            <span>{{ row.updatedText }}</span>
            <span v-if="!row.present" class="file-list__missing">原件缺失</span>
          </span>
        </button>
        <ul class="file-list__tags">
          <li v-for="tag in row.tags" :key="tag.id" class="file-list__tag">{{ tag.name }}</li>
          <li v-if="row.tags.length === 0" class="file-list__tag file-list__tag--empty">无标签</li>
        </ul>
      </li>
    </ul>

    <button
      v-if="hasMore"
      type="button"
      class="file-list__more"
      :disabled="busy"
      @click="emit('loadMore')"
    >
      {{ busy ? '正在载入…' : '载入更多' }}
    </button>
  </section>
</template>

<style scoped>
.file-list__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
  color: var(--ws-color-muted);
  font-size: 13px;
}

.file-list__select-all {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.file-list__count {
  font-variant-numeric: tabular-nums;
}

.file-list__empty {
  margin: 0;
  padding: 24px 0;
  color: var(--ws-color-muted);
  text-align: center;
}

.file-list__rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.file-list__row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) minmax(0, 12rem);
  align-items: center;
  gap: 12px;
  padding: 8px 12px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-md);
  background: var(--ws-color-surface);
}

.file-list__row.is-selected {
  border-color: var(--ws-color-accent);
  background: var(--ws-color-accent-soft);
}

.file-list__row.is-active {
  box-shadow: inset 3px 0 0 var(--ws-color-accent);
}

.file-list__row.is-drop-target {
  border-color: var(--ws-color-accent);
  outline: 2px dashed var(--ws-color-accent);
  outline-offset: 2px;
}

.file-list__check {
  margin: 0;
}

.file-list__main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.file-list__name {
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-list__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  color: var(--ws-color-muted);
  font-size: 12px;
}

.file-list__tags {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.file-list__tag {
  max-width: 100%;
  padding: 1px 8px;
  border: 1px solid var(--ws-color-border);
  border-radius: 999px;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-list__tag--empty {
  border-style: dashed;
  color: var(--ws-color-muted);
}

.file-list__missing {
  color: var(--ws-color-danger);
}

.file-list__more {
  align-self: center;
  margin-top: 12px;
  padding: 6px 16px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-surface);
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.file-list__more:disabled {
  cursor: default;
  opacity: 0.6;
}

/* 窄屏：标签折到文件名下方，列数收成两列。 */
@media (max-width: 720px) {
  .file-list__row {
    grid-template-columns: auto minmax(0, 1fr);
  }

  .file-list__tags {
    grid-column: 2;
    justify-content: flex-start;
  }
}
</style>
