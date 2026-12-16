<script setup lang="ts">
/**
 * 标签面板：快捷组、全部标签与手输赋标三条入口，行为一致，都赋给选中的文件。
 * 单个标签和整组都可以拖到文件行上；拖拽只是补充，点按对键盘和触屏同样可用。
 */
import { clearDragPayload, setDragPayload } from '../dragState';
import type { GroupWithTags, TagWithCount } from '../types';

/** 手输框的候选列表标识。 */
const NAME_OPTIONS_ID = 'tag-panel-name-options';

const props = defineProps<{
  /** 在用标签及其文件数。 */
  tags: TagWithCount[];
  /** 快捷组及其展开后的在用标签。 */
  groups: GroupWithTags[];
  /** 手输框内容。 */
  draft: string;
  /** 当前选中的文件数。 */
  selectedCount: number;
}>();

const emit = defineEmits<{
  /** 把一个已有标签赋给选中的文件。 */
  assignTag: [tagId: string];
  /** 把快捷组展开后赋给选中的文件。 */
  assignGroup: [groupId: string];
  /** 提交手输的名称。 */
  submitDraft: [];
  /** 更新手输框内容。 */
  updateDraft: [value: string];
}>();

/** 选中文件数的提示文案。 */
const targetText = () =>
  props.selectedCount > 0 ? `选中的 ${props.selectedCount} 个文件` : '选中的文件';

/** 标签的按钮说明。 */
function tagLabel(name: string): string {
  return `把「${name}」赋给${targetText()}`;
}

/** 快捷组的按钮说明。 */
function groupLabel(name: string, tagCount: number): string {
  return `把快捷组「${name}」的 ${tagCount} 个标签赋给${targetText()}`;
}

/** 开始拖拽一个标签。 */
function onTagDragStart(event: DragEvent, tagId: string, name: string): void {
  setDragPayload({ kind: 'tag', tagId });
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('text/plain', name);
  }
}

/** 开始拖拽一个快捷组。 */
function onGroupDragStart(event: DragEvent, groupId: string, name: string): void {
  setDragPayload({ kind: 'group', groupId });
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('text/plain', name);
  }
}

/** 手输框内容变化。 */
function onDraftInput(event: Event): void {
  const target = event.target;
  if (target instanceof HTMLInputElement) {
    emit('updateDraft', target.value);
  }
}
</script>

<template>
  <section class="tag-panel" aria-label="标签">
    <h2 class="tag-panel__title">快捷组</h2>
    <ul v-if="groups.length" class="tag-panel__groups">
      <li v-for="entry in groups" :key="entry.group.id">
        <button
          type="button"
          class="tag-panel__group"
          draggable="true"
          :aria-label="groupLabel(entry.group.name, entry.tags.length)"
          @click="emit('assignGroup', entry.group.id)"
          @dragstart="onGroupDragStart($event, entry.group.id, entry.group.name)"
          @dragend="clearDragPayload"
        >
          <span class="tag-panel__group-name">{{ entry.group.name }}</span>
          <span class="tag-panel__group-count">{{ entry.tags.length }}</span>
        </button>
      </li>
    </ul>
    <p v-else class="tag-panel__empty">还没有快捷组。</p>

    <h2 class="tag-panel__title">全部标签</h2>
    <ul v-if="tags.length" class="tag-panel__tags">
      <li v-for="entry in tags" :key="entry.tag.id">
        <button
          type="button"
          class="tag-panel__tag"
          draggable="true"
          :aria-label="tagLabel(entry.tag.name)"
          @click="emit('assignTag', entry.tag.id)"
          @dragstart="onTagDragStart($event, entry.tag.id, entry.tag.name)"
          @dragend="clearDragPayload"
        >
          <span class="tag-panel__tag-name">{{ entry.tag.name }}</span>
          <span class="tag-panel__tag-count">{{ entry.fileCount }}</span>
        </button>
      </li>
    </ul>
    <p v-else class="tag-panel__empty">还没有在用标签。</p>

    <form class="tag-panel__form" @submit.prevent="emit('submitDraft')">
      <label class="tag-panel__label" for="tag-panel-name">手输赋标</label>
      <div class="tag-panel__form-row">
        <input
          id="tag-panel-name"
          class="tag-panel__input"
          type="text"
          :value="draft"
          :list="NAME_OPTIONS_ID"
          autocomplete="off"
          placeholder="标签名，回车赋标"
          @input="onDraftInput"
        />
        <datalist :id="NAME_OPTIONS_ID">
          <option v-for="entry in tags" :key="entry.tag.id" :value="entry.tag.name"></option>
        </datalist>
        <button type="submit" class="tag-panel__submit">赋标</button>
      </div>
    </form>

    <p class="tag-panel__hint">
      点一下赋给选中的文件；也可以把标签或快捷组拖到文件行上。同名标签直接复用，没有同名才新建。
    </p>
  </section>
</template>

<style scoped>
.tag-panel__title {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted);
}

.tag-panel__title:not(:first-child) {
  margin-top: 16px;
}

.tag-panel__groups,
.tag-panel__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.tag-panel__group,
.tag-panel__tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 10px;
  border: 1px solid var(--ws-color-border);
  border-radius: 999px;
  background: var(--ws-color-surface);
  color: inherit;
  font: inherit;
  cursor: grab;
}

.tag-panel__group {
  border-color: var(--ws-color-accent);
  background: var(--ws-color-accent-soft);
  color: var(--ws-color-accent);
  font-weight: 600;
}

.tag-panel__group:hover,
.tag-panel__tag:hover {
  border-color: var(--ws-color-accent);
}

.tag-panel__group:active,
.tag-panel__tag:active {
  cursor: grabbing;
}

.tag-panel__group-name,
.tag-panel__tag-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-panel__group-count,
.tag-panel__tag-count {
  flex: none;
  color: var(--ws-color-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.tag-panel__empty {
  margin: 0;
  color: var(--ws-color-muted);
  font-size: 13px;
}

.tag-panel__form {
  margin-top: 16px;
}

.tag-panel__label {
  display: block;
  margin-bottom: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted);
}

.tag-panel__form-row {
  display: flex;
  gap: 6px;
}

.tag-panel__input {
  flex: 1;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-surface);
  color: inherit;
  font: inherit;
}

.tag-panel__submit {
  flex: none;
  padding: 6px 12px;
  border: 1px solid var(--ws-color-accent);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-accent);
  color: var(--ws-color-on-accent);
  font: inherit;
  cursor: pointer;
}

.tag-panel__hint {
  margin: 12px 0 0;
  color: var(--ws-color-muted);
  font-size: 12px;
}
</style>
