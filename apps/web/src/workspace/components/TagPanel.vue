<script setup lang="ts">
/**
 * 侧栏标签区：可折叠的常用组与已使用标签。
 *
 * - 点击标签：进入标签编辑（打开管理面板里的同名标签编辑或创建调色）。
 * - 标签旁的放大镜：按该标签筛选文件（再点一次取消筛选）。
 * - 拖拽标签或常用组：拖到文件行、网格卡片或右侧预览上赋标。
 * - 把单个标签拖到常用组上：把该标签加入该组（没有同名预设时由状态层创建）。
 * - 标签旁的加号：把该标签赋给当前选中的文件。
 * - 常用组右侧的加号：就地展开输入框，为该组创建新标签或加入同名已有标签。
 * - 常用组与已使用标签的胶囊从左到右自动换行，紧凑排列。
 * - 已使用标签支持按名称搜索过滤。
 * 标签按文件上实际存在的名称展示，不依赖预设；计数来自所有文件上的标签。
 */
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  type ComponentPublicInstance,
} from 'vue';
import AppIcon from '../../components/AppIcon.vue';
import { t } from '../../i18n';
import {
  clearDragPayload,
  getDragPayload,
  setDragPayload,
  startNameDrag,
  takeDragPayload,
  type DragPayload,
} from '../dragState';
import { isTagFilterActive, type UsedTag } from '../model';
import { normalizeText } from '../normalize';
import type { GroupWithTags } from '../types';
import TagPill from './TagPill.vue';

const props = defineProps<{
  /** 快捷组及其展开后的预设标签。 */
  groups: GroupWithTags[];
  /** 文件实际携带的标签与文件数。 */
  usedTags: UsedTag[];
  /** 当前查询文本，用于标出正在筛选的标签。 */
  queryText: string;
  /** 是否正在执行写入。 */
  busy: boolean;
  /** 为快捷组添加标签：已有同名预设则加入，否则先创建；成功返回 true。 */
  addGroupTag: (groupId: string, name: string) => Promise<boolean>;
}>();

const emit = defineEmits<{
  /** 点击标签：进入标签编辑。 */
  editTag: [name: string];
  /** 点击放大镜：按名称筛选。 */
  filterTag: [name: string];
  /** 把标签名称赋给选中的文件。 */
  assignTag: [name: string];
  /** 把拖到常用组上的标签载荷加入该组。 */
  dropTag: [groupId: string, payload: DragPayload];
}>();

/** 已折叠的快捷组标识。 */
const collapsedGroups = ref<Set<string>>(new Set());

/** 正在就地添加标签的快捷组标识；没有时为空串。 */
const addingGroupId = ref('');

/** 就地添加输入框里的标签名。 */
const addTagName = ref('');

/** 是否正在提交就地添加。 */
const addTagBusy = ref(false);

/** 就地添加输入框引用，展开后用于聚焦。 */
const addTagInput = ref<HTMLInputElement | null>(null);

/** 记录就地添加输入框元素；模板里输入框位于 v-for 中，用函数引用避开数组形态。 */
function setAddTagInput(el: Element | ComponentPublicInstance | null): void {
  addTagInput.value = el instanceof HTMLInputElement ? el : null;
}

/** 已使用标签的搜索输入。 */
const usedSearch = ref('');

/** 当前悬停着标签拖拽物的常用组标识。 */
const dropGroupId = ref<string | null>(null);

/** 已使用标签搜索比较键；空白时不过滤。 */
const usedSearchKey = computed(() => normalizeText(usedSearch.value.trim()));

/** 按搜索词过滤后的已使用标签；匹配名称包含搜索词，不区分大小写。 */
const filteredUsedTags = computed<UsedTag[]>(() => {
  const key = usedSearchKey.value;
  if (key === '') {
    return props.usedTags;
  }
  return props.usedTags.filter((entry) => normalizeText(entry.name).includes(key));
});

/** 是否正在搜索已使用标签。 */
const usedSearchActive = computed(() => usedSearchKey.value !== '');

/** 已使用标签区的计数文案：搜索时显示命中数与总数。 */
const usedMetaText = computed(() =>
  usedSearchActive.value
    ? `${filteredUsedTags.value.length} / ${props.usedTags.length}`
    : String(props.usedTags.length),
);

/** 标签名比较键到文件数的映射。 */
const countByName = computed(() => {
  const map = new Map<string, number>();
  for (const used of props.usedTags) {
    map.set(normalizeText(used.name), used.count);
  }
  return map;
});

/** 取某个标签名的文件数；没有文件使用时为 0。 */
function countOf(name: string): number {
  return countByName.value.get(normalizeText(name)) ?? 0;
}

/** 这个标签是否是当前筛选条件。 */
function isTagActive(name: string): boolean {
  return isTagFilterActive(props.queryText, name);
}

/** 快捷组是否已折叠。 */
function isCollapsed(groupId: string): boolean {
  return collapsedGroups.value.has(groupId);
}

/** 折叠或展开一个快捷组。 */
function toggleGroup(groupId: string): void {
  const next = new Set(collapsedGroups.value);
  if (next.has(groupId)) {
    next.delete(groupId);
  } else {
    next.add(groupId);
  }
  collapsedGroups.value = next;
}

/** 收起就地添加输入框并清空草稿。 */
function closeGroupAdd(): void {
  addingGroupId.value = '';
  addTagName.value = '';
}

/** 展开或收起某个快捷组的就地添加输入框；展开时自动展开已折叠的组并聚焦。 */
async function toggleGroupAdd(groupId: string): Promise<void> {
  if (addingGroupId.value === groupId) {
    closeGroupAdd();
    return;
  }
  if (props.busy) {
    return;
  }
  addingGroupId.value = groupId;
  addTagName.value = '';
  if (isCollapsed(groupId)) {
    toggleGroup(groupId);
  }
  await nextTick();
  addTagInput.value?.focus();
}

/** 提交就地添加：成功后才收起输入框，失败时保留输入便于修改重试。 */
async function submitGroupAdd(groupId: string): Promise<void> {
  if (props.busy || addTagBusy.value) {
    return;
  }
  const name = addTagName.value.trim();
  if (name === '') {
    return;
  }
  addTagBusy.value = true;
  try {
    if (await props.addGroupTag(groupId, name)) {
      closeGroupAdd();
    }
  } finally {
    addTagBusy.value = false;
  }
}

/** 把整个快捷组作为载荷放到拖拽状态里。 */
function startGroupDrag(event: DragEvent, groupId: string, name: string): void {
  setDragPayload({ kind: 'group', groupId });
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('text/plain', name);
  }
}

/** 拖拽载荷是否是单个标签：快捷组不能作为组成员再拖入常用组。 */
function isSingleTagPayload(payload: DragPayload | null): payload is DragPayload {
  return payload !== null && payload.kind !== 'group';
}

/** 标签拖拽物进入一个常用组：显示可放下状态。 */
function onGroupDragOver(event: DragEvent, groupId: string): void {
  if (!isSingleTagPayload(getDragPayload())) {
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy';
  }
  dropGroupId.value = groupId;
}

/** 拖拽物离开常用组：只有真正离开整个组元素才取消高亮。 */
function onGroupDragLeave(event: DragEvent, groupId: string): void {
  const current = event.currentTarget;
  if (
    current instanceof HTMLElement &&
    event.relatedTarget instanceof Node &&
    current.contains(event.relatedTarget)
  ) {
    return;
  }
  if (dropGroupId.value === groupId) {
    dropGroupId.value = null;
  }
}

/** 在常用组上松手：把标签载荷交给上层加入该组。 */
function onGroupDrop(event: DragEvent, groupId: string): void {
  if (!isSingleTagPayload(getDragPayload())) {
    return;
  }
  event.preventDefault();
  dropGroupId.value = null;
  const payload = takeDragPayload();
  if (payload !== null) {
    emit('dropTag', groupId, payload);
  }
}

/** 清空已使用标签搜索。 */
function clearUsedSearch(): void {
  usedSearch.value = '';
}

/** 拖拽结束或取消时清除常用组的可放下高亮。 */
function onWindowDragEnd(): void {
  dropGroupId.value = null;
}

onMounted(() => {
  window.addEventListener('dragend', onWindowDragEnd);
});

onBeforeUnmount(() => {
  window.removeEventListener('dragend', onWindowDragEnd);
});
</script>

<template>
  <nav class="tag-panel" :aria-label="t('tagPanel.aria')">
    <section class="side-section">
      <header class="side-section__head">
        <AppIcon name="star" :size="14" />
        <h2 class="side-section__title">{{ t('tagPanel.groups') }}</h2>
        <span class="side-section__meta">{{ groups.length }}</span>
      </header>

      <ul v-if="groups.length" class="tag-panel__groups">
        <li
          v-for="entry in groups"
          :key="entry.group.id"
          class="tag-panel__group" :data-group-id="entry.group.id"
          :class="{ 'is-drop-target': entry.group.id === dropGroupId }"
          @dragover="onGroupDragOver($event, entry.group.id)"
          @dragleave="onGroupDragLeave($event, entry.group.id)"
          @drop="onGroupDrop($event, entry.group.id)"
        >
          <div class="tag-panel__group-head">
            <button
              type="button"
              class="tag-panel__toggle"
              :aria-expanded="!isCollapsed(entry.group.id)"
              :aria-label="isCollapsed(entry.group.id) ? t('tagPanel.expandGroup', { name: entry.group.name }) : t('tagPanel.collapseGroup', { name: entry.group.name })"
              @click="toggleGroup(entry.group.id)"
            >
              <AppIcon :name="isCollapsed(entry.group.id) ? 'chevron-right' : 'chevron-down'" :size="12" />
            </button>
            <button
              type="button"
              class="tag-panel__group-name"
              draggable="true"
              :title="t('tagPanel.groupTitle')"
              @click="toggleGroup(entry.group.id)"
              @dragstart="startGroupDrag($event, entry.group.id, entry.group.name)"
              @dragend="clearDragPayload"
            >
              <span class="tag-panel__group-icon" aria-hidden="true"><AppIcon name="folder" :size="14" /></span>
              <span class="tag-panel__group-label">{{ entry.group.name }}</span>
            </button>
            <span class="tag-panel__group-count">{{ entry.tags.length }}</span>
            <button
              type="button"
              class="tag-row__assign"
              :class="{ 'is-active': addingGroupId === entry.group.id }"
              :disabled="busy"
              :title="t('tagPanel.addTagTitle')"
              :aria-label="t('tagPanel.addTagAria', { name: entry.group.name })"
              :aria-expanded="addingGroupId === entry.group.id"
              @click="toggleGroupAdd(entry.group.id)"
            >
              <AppIcon name="plus" :size="13" />
            </button>
          </div>

          <form
            v-if="addingGroupId === entry.group.id"
            class="tag-panel__group-add"
            @submit.prevent="submitGroupAdd(entry.group.id)"
          >
            <input
              :ref="setAddTagInput"
              v-model="addTagName"
              class="tag-panel__group-add-input"
              type="text"
              autocomplete="off"
              spellcheck="false"
              :placeholder="t('tagPanel.addTagPlaceholder')"
              :aria-label="t('tagPanel.addTagPlaceholder')"
              :disabled="busy || addTagBusy"
              @keydown.esc.prevent="closeGroupAdd"
            />
            <button
              type="submit"
              class="tag-panel__group-add-submit"
              :disabled="busy || addTagBusy || addTagName.trim() === ''"
            >
              {{ t('tagPanel.add') }}
            </button>
          </form>

          <ul v-if="!isCollapsed(entry.group.id)" class="tag-panel__group-tags">
            <li v-for="tag in entry.tags" :key="tag.id" class="tag-row" :data-preset-id="tag.id">
              <TagPill
                :name="tag.name"
                :count="countOf(tag.name)"
                :active="isTagActive(tag.name)"
                size="md"
                draggable
                :title="t('tagPanel.editTagTitle', { name: tag.name })"
                @click="emit('editTag', tag.name)"
                @dragstart="startNameDrag($event, tag.name)"
                @dragend="clearDragPayload"
              />
              <span class="tag-row__actions">
                <button
                  type="button"
                  class="tag-row__filter"
                  :class="{ 'is-active': isTagActive(tag.name) }"
                  :disabled="busy"
                  :title="t('tagPanel.filterTitle', { name: tag.name })"
                  :aria-label="t('tagPanel.filterTitle', { name: tag.name })"
                  :aria-pressed="isTagActive(tag.name)"
                  @click="emit('filterTag', tag.name)"
                >
                  <AppIcon name="search" :size="12" />
                </button>
                <button
                  type="button"
                  class="tag-row__assign"
                  :disabled="busy"
                  :title="t('tagPanel.assignTitle', { name: tag.name })"
                  :aria-label="t('tagPanel.assignTitle', { name: tag.name })"
                  @click="emit('assignTag', tag.name)"
                >
                  <AppIcon name="plus" :size="13" />
                </button>
              </span>
            </li>
            <li v-if="entry.tags.length === 0" class="tag-panel__group-empty">{{ t('tagPanel.groupEmpty') }}</li>
          </ul>
        </li>
      </ul>
      <p v-else class="side-empty">{{ t('tagPanel.noGroups') }}</p>
    </section>

    <section class="side-section">
      <header class="side-section__head">
        <AppIcon name="tags" :size="14" />
        <h2 class="side-section__title">{{ t('tagPanel.usedTags') }}</h2>
        <span class="side-section__meta">{{ usedMetaText }}</span>
      </header>

      <div class="tag-panel__search">
        <AppIcon name="search" :size="12" class="tag-panel__search-icon" />
        <input
          v-model="usedSearch"
          class="tag-panel__search-input"
          type="text"
          autocomplete="off"
          spellcheck="false"
          :placeholder="t('tagPanel.searchPlaceholder')"
          :aria-label="t('tagPanel.searchPlaceholder')"
        />
        <button
          v-if="usedSearch !== ''"
          type="button"
          class="tag-panel__search-clear"
          :title="t('workspace.clearSearch')"
          :aria-label="t('tagPanel.clearSearch')"
          @click="clearUsedSearch"
        >
          <AppIcon name="x" :size="11" />
        </button>
      </div>

      <ul v-if="usedTags.length && filteredUsedTags.length" class="tag-panel__used">
        <li v-for="entry in filteredUsedTags" :key="entry.name" class="tag-row">
          <TagPill
            :name="entry.name"
            :count="entry.count"
            :active="isTagActive(entry.name)"
            size="md"
            draggable
            :title="t('tagPanel.editTagTitle', { name: entry.name })"
            @click="emit('editTag', entry.name)"
            @dragstart="startNameDrag($event, entry.name)"
            @dragend="clearDragPayload"
          />
          <span class="tag-row__actions">
            <button
              type="button"
              class="tag-row__filter"
              :data-filter-tag="entry.name"
              :class="{ 'is-active': isTagActive(entry.name) }"
              :disabled="busy"
              :title="t('tagPanel.filterTitle', { name: entry.name })"
              :aria-label="t('tagPanel.filterTitle', { name: entry.name })"
              :aria-pressed="isTagActive(entry.name)"
              @click="emit('filterTag', entry.name)"
            >
              <AppIcon name="search" :size="12" />
            </button>
            <button
              type="button"
              class="tag-row__assign"
              :disabled="busy"
              :title="t('tagPanel.assignTitle', { name: entry.name })"
              :aria-label="t('tagPanel.assignTitle', { name: entry.name })"
              @click="emit('assignTag', entry.name)"
            >
              <AppIcon name="plus" :size="13" />
            </button>
          </span>
        </li>
      </ul>
      <p v-else-if="!usedTags.length" class="side-empty">
        {{ t('tagPanel.noUsedTags') }}
      </p>
      <p v-else class="side-empty">{{ t('tagPanel.noMatch', { query: usedSearch.trim() }) }}</p>
      <p class="side-hint">
        {{ t('tagPanel.hint') }}
      </p>
    </section>
  </nav>
</template>

<style scoped>
.tag-panel {
  display: flex;
  flex-direction: column;
}

.tag-panel__groups,
.tag-panel__group-tags,
.tag-panel__used {
  margin: 0;
  padding: 0;
  list-style: none;
}

.tag-panel__groups {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.tag-panel__group-tags,
.tag-panel__used {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 4px;
}

.tag-panel__group {
  display: flex;
  flex-direction: column;
  border-radius: var(--th-radius-sm);
}

.tag-panel__group.is-drop-target {
  background: var(--th-accent-softer);
  outline: 2px dashed var(--th-accent);
  outline-offset: -2px;
}

.tag-panel__group-head {
  display: flex;
  align-items: center;
  gap: 2px;
  min-height: 30px;
  padding-inline-end: 2px;
  border-radius: var(--th-radius-sm);
}

.tag-panel__group-head:hover {
  background: var(--th-nav-hover);
}

.tag-panel__toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  height: 28px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--th-text-faint);
  cursor: pointer;
}

.tag-panel__toggle:hover {
  color: var(--th-text);
}

.tag-panel__group-name {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 28px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--th-text);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  text-align: start;
  cursor: pointer;
}

.tag-panel__group-icon {
  display: inline-flex;
  flex: none;
  color: var(--th-accent);
}

.tag-panel__group-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-panel__group-count {
  flex: none;
  min-width: 18px;
  color: var(--th-text-faint);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  text-align: end;
}

.tag-panel__group-tags {
  margin: 1px 0 4px 18px;
  padding-inline-start: 8px;
  border-inline-start: 1px solid var(--th-border);
}

.tag-panel__group-empty {
  flex-basis: 100%;
  padding: 3px 4px;
  color: var(--th-text-faint);
  font-size: 12px;
}

.tag-panel__group-add {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 2px 2px 4px 18px;
}

.tag-panel__group-add-input {
  flex: 1;
  min-width: 0;
  height: 26px;
  padding: 0 7px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text);
  font: inherit;
  font-size: 12px;
  outline: none;
  transition:
    border-color 0.12s ease,
    box-shadow 0.12s ease;
}

.tag-panel__group-add-input:focus {
  border-color: var(--th-accent);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.tag-panel__group-add-input::placeholder {
  color: var(--th-text-faint);
}

.tag-panel__group-add-input:disabled {
  opacity: 0.55;
}

.tag-panel__group-add-submit {
  flex: none;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--th-border-strong);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text-muted);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}

.tag-panel__group-add-submit:hover:not(:disabled) {
  border-color: var(--th-accent);
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
}

.tag-panel__group-add-submit:disabled {
  cursor: default;
  opacity: 0.45;
}

.tag-panel__search {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  margin: 0 2px 4px;
  padding: 0 6px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  transition:
    border-color 0.12s ease,
    box-shadow 0.12s ease;
}

.tag-panel__search:focus-within {
  border-color: var(--th-accent);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.tag-panel__search-icon {
  flex: none;
  color: var(--th-text-faint);
}

.tag-panel__search-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--th-text);
  font-size: 12px;
  outline: none;
}

.tag-panel__search-input::placeholder {
  color: var(--th-text-faint);
}

.tag-panel__search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--th-text-faint);
  cursor: pointer;
}

.tag-panel__search-clear:hover {
  background: var(--th-nav-hover);
  color: var(--th-text);
}

.tag-row {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
  border-radius: var(--th-radius-sm);
}

.tag-row > :first-child {
  min-width: 0;
}

.tag-row__actions {
  position: absolute;
  bottom: 100%;
  right: -2px;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 0;
  padding: 0 1px;
  border: 1px solid var(--th-border);
  border-radius: 999px;
  background: var(--th-surface);
  box-shadow: var(--th-shadow-sm);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}

/* 教程期间将目标放大镜固定在对应标签旁，避免浮层盖住上一行。 */
.tag-row__actions:has([data-guided]) {
  position: static;
  margin-left: 4px;
  opacity: 1;
  pointer-events: auto;
  transition: none;
}
.tag-row__actions:has([data-guided]) .tag-row__assign {
  display: none;
}
.tag-row__filter[data-guided] {
  color: var(--th-accent-strong);
}

.tag-row:hover .tag-row__actions,
.tag-row:focus-within .tag-row__actions {
  opacity: 1;
  pointer-events: auto;
}

.tag-row__assign,
.tag-row__filter {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--th-text-faint);
  cursor: pointer;
  transition:
    opacity 0.12s ease,
    background-color 0.12s ease,
    color 0.12s ease;
}

.tag-row__assign {
  opacity: 0;
}

.tag-row__actions .tag-row__assign {
  opacity: 1;
}

.tag-panel__group-head:hover .tag-row__assign,
.tag-row__assign:focus-visible,
.tag-row__assign.is-active {
  opacity: 1;
}

.tag-row__assign.is-active {
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
}

.tag-row__filter.is-active {
  color: var(--th-accent-strong);
}

.tag-row__filter:hover:not(:disabled),
.tag-row__assign:hover:not(:disabled) {
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
}

.tag-row__filter:disabled,
.tag-row__assign:disabled {
  cursor: default;
  opacity: 0.35;
}

.side-hint {
  margin: 6px 2px 0;
  color: var(--th-text-faint);
  font-size: 11.5px;
  line-height: 1.55;
}
</style>
