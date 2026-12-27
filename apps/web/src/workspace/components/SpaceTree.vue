<script setup lang="ts">
/**
 * 目录树：每个节点的文件数包含所有子目录，根目录覆盖整个项目。
 */
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import AppIcon from '../../components/AppIcon.vue';
import { t } from '../../i18n';
import { ROOT_SPACE_PATH } from '../constants';
import { fileEffect, readFileDrop, type FileDrop } from '../dragState';
import type { SpaceNode } from '../types';

/** 每一层目录的缩进像素。 */
const INDENT_PER_LEVEL = 14;

const props = defineProps<{
  /** 目录树的根节点。 */
  node: SpaceNode;
  /** 当前目录范围；null 表示全部目录。 */
  selectedSpace?: string | null;
  /** 设置页逐目录勾选，父子节点的授权互不影响。 */
  checkedPaths?: ReadonlySet<string>;
  addSpace?: (path: string) => Promise<boolean>;
  busy: boolean;
  allowTransfer: boolean;
  internalOnly?: boolean;
}>();

const emit = defineEmits<{
  /** 选中某个目录；null 表示回到全部目录。 */
  select: [path: string | null];
  check: [path: string];
  transfer: [payload: FileDrop, path: string];
}>();

/** 浏览页初始折叠。设置页展开根目录和已勾选目录的祖先。 */
const expandedPaths = ref<Set<string>>(new Set());
if (props.checkedPaths) {
  expandedPaths.value.add(ROOT_SPACE_PATH);
  for (const path of props.checkedPaths) {
    let parentPath = path;
    while (parentPath.includes('/')) {
      parentPath = parentPath.slice(0, parentPath.lastIndexOf('/'));
      expandedPaths.value.add(parentPath);
    }
  }
}

/** 树里的一行。 */
interface SpaceRow {
  /** 目录路径。 */
  path: string;
  /** 显示名。 */
  name: string;
  /** 层级，根为 0。 */
  depth: number;
  /** 子树内文件数。 */
  fileCount: number;
  /** 是否有子目录。 */
  hasChildren: boolean;
  /** 是否已折叠。 */
  collapsed: boolean;
}

/** 深度优先展开成行；折叠的目录不再展开子节点。 */
function flatten(node: SpaceNode, depth: number, rows: SpaceRow[]): void {
  const collapsed = !expandedPaths.value.has(node.path);
  rows.push({
    path: node.path,
    name: node.path === ROOT_SPACE_PATH ? t('space.root') : node.name,
    depth,
    fileCount: node.fileCount,
    hasChildren: node.children.length > 0,
    collapsed,
  });
  if (collapsed) {
    return;
  }
  for (const child of node.children) {
    flatten(child, depth + 1, rows);
  }
}

const rows = computed(() => {
  const list: SpaceRow[] = [];
  flatten(props.node, 0, list);
  return list;
});

/** 折叠或展开一个目录。 */
function toggleCollapsed(path: string): void {
  const next = new Set(expandedPaths.value);
  if (next.has(path)) {
    next.delete(path);
  } else {
    next.add(path);
  }
  expandedPaths.value = next;
}

/** 这一行是否是当前范围。 */
function isCurrent(path: string): boolean {
  if (props.checkedPaths) return props.checkedPaths.has(path);
  return (props.selectedSpace ?? ROOT_SPACE_PATH) === path;
}

/** 展开目标路径，不改变其他分支的状态。 */
const tree = ref<HTMLElement>();
function reveal(path: string): void {
  let current: string = ROOT_SPACE_PATH;
  expandedPaths.value.add(current);
  for (const segment of path.split('/')) {
    current = current ? `${current}/${segment}` : segment;
    expandedPaths.value.add(current);
  }
  void nextTick(() => tree.value?.querySelector('.is-current')?.scrollIntoView({ block: 'nearest' }));
}
defineExpose({ reveal });

/** 悬停展开折叠节点，拖动途中不改变当前查询。 */
const EXPAND_DELAY_MS = 600;
const hovered = ref<string | null>(null);
let expandTimer: ReturnType<typeof setTimeout> | undefined;
function leaveDirectory(): void {
  clearTimeout(expandTimer);
  hovered.value = null;
}
function overDirectory(event: DragEvent, row: SpaceRow): void {
  const effect = fileEffect(event.dataTransfer);
  if (!effect || !event.dataTransfer) return;
  event.preventDefault();
  if (!props.allowTransfer || props.busy || (props.internalOnly && effect !== 'move')) {
    event.dataTransfer.dropEffect = 'none';
    leaveDirectory();
    return;
  }
  event.dataTransfer.dropEffect = effect;
  if (hovered.value === row.path) return;
  leaveDirectory();
  hovered.value = row.path;
  if (row.hasChildren && row.collapsed) {
    expandTimer = setTimeout(() => expandedPaths.value.add(row.path), EXPAND_DELAY_MS);
  }
}
function dropDirectory(event: DragEvent, path: string): void {
  leaveDirectory();
  if (!event.dataTransfer || !fileEffect(event.dataTransfer)) return;
  event.preventDefault();
  if (!props.allowTransfer || props.busy || (props.internalOnly && fileEffect(event.dataTransfer) !== 'move')) return;
  const payload = readFileDrop(event.dataTransfer);
  if (payload) emit('transfer', payload, path);
}
onBeforeUnmount(leaveDirectory);

/** 打开表单时固定父目录，避免选中项切换导致误建。 */
const parent = ref<string | null>(null);
const name = ref('');
async function create(): Promise<void> {
  const leaf = name.value.trim();
  if (!leaf || parent.value === null || props.busy) return;
  const path = parent.value ? `${parent.value}/${leaf}` : leaf;
  if (await props.addSpace?.(path)) {
    reveal(path);
    parent.value = null;
    name.value = '';
  }
}
</script>

<template>
  <section class="space-tree" :class="{ 'side-section': !checkedPaths }" :aria-label="t('spaceTree.aria')">
    <header v-if="!checkedPaths" class="side-section__head">
      <AppIcon name="folder" :size="14" />
      <h2 class="side-section__title">{{ t('spaceTree.title') }}</h2>
      <button class="th-btn th-btn--ghost th-btn--sm" :disabled="busy"
        @click="parent = selectedSpace ?? ''; name = ''"><AppIcon name="plus" :size="13" />{{ t('spaceTree.new') }}</button>
    </header>
    <form v-if="parent !== null" class="create-space" @submit.prevent="create" @keydown.esc="parent = null">
      <span>{{ t('spaceTree.parent', { parent: parent || t('space.root') }) }}</span>
      <input v-model="name" class="th-input" :aria-label="t('spaceTree.nameAria')" :placeholder="t('spaceTree.namePlaceholder')" autocomplete="off" spellcheck="false" />
      <div><button class="th-btn th-btn--primary th-btn--sm" :disabled="busy || !name.trim()">{{ t('spaceTree.create') }}</button>
        <button class="th-btn th-btn--ghost th-btn--sm" type="button" @click="parent = null">{{ t('spaceTree.cancel') }}</button></div>
    </form>
    <ul ref="tree" class="space-tree__list">
      <li v-for="row in rows" :key="row.path" class="space-tree__item">
        <div
          class="space-tree__row" :data-folder="row.path"
          @dragover="overDirectory($event, row)"
          @dragleave="hovered === row.path && !($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node | null) && leaveDirectory()"
          @drop="dropDirectory($event, row.path)"
          :style="{ paddingInlineStart: `${row.depth * INDENT_PER_LEVEL}px` }"
          :class="{ 'is-current': isCurrent(row.path), 'is-root': row.depth === 0, 'is-hovered': hovered === row.path }"
        >
          <button
            v-if="row.hasChildren"
            type="button"
            class="space-tree__toggle"
            :aria-expanded="!row.collapsed"
            :aria-label="row.collapsed ? t('spaceTree.expand', { name: row.name }) : t('spaceTree.collapse', { name: row.name })"
            @click="toggleCollapsed(row.path)"
          >
            <AppIcon :name="row.collapsed ? 'chevron-right' : 'chevron-down'" :size="12" />
          </button>
          <span v-else class="space-tree__toggle space-tree__toggle--empty" aria-hidden="true"></span>
          <label v-if="checkedPaths" class="space-tree__name" :class="{ 'is-current': isCurrent(row.path) }"
            :title="row.path || row.name">
            <span class="space-tree__icon" aria-hidden="true">
              <AppIcon :name="row.depth === 0 ? 'library' : row.collapsed ? 'folder' : 'folder-open'"
                :size="15" />
            </span>
            <span class="space-tree__label">{{ row.name }}</span>
            <input type="checkbox" :checked="checkedPaths.has(row.path)" :disabled="busy"
              :aria-label="row.path || row.name" @change="emit('check', row.path)" />
          </label>
          <button
            v-else
            type="button"
            class="space-tree__name"
            :class="{ 'is-current': isCurrent(row.path) }"
            :aria-current="isCurrent(row.path) ? 'true' : undefined"
            :title="row.path || t('space.root')"
            @click="emit('select', row.path)"
          >
            <span class="space-tree__icon" aria-hidden="true">
              <AppIcon
                :name="row.depth === 0 ? 'library' : row.collapsed ? 'folder' : 'folder-open'"
                :size="15"
              />
            </span>
            <span class="space-tree__label">{{ row.name }}</span>
            <span class="space-tree__count">{{ row.fileCount }}</span>
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.space-tree__row.is-hovered {
  outline: 2px solid var(--th-accent); outline-offset: -2px; background: var(--th-accent-soft);
}
.create-space { display: grid; gap: 6px; padding: 8px; font-size: 12px; overflow-wrap: anywhere; }
.create-space input { min-width: 0; }
.space-tree__list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.space-tree__row {
  display: flex;
  align-items: center;
  gap: 0;
  border-radius: var(--th-radius-sm);
}

.space-tree__row:hover {
  background: var(--th-nav-hover);
}

.space-tree__toggle {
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

.space-tree__toggle:hover {
  color: var(--th-text);
}

.space-tree__toggle--empty {
  display: inline-block;
  cursor: default;
}

.space-tree__name {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 7px;
  min-width: 0;
  height: 28px;
  padding-inline-end: 8px;
  border: 0;
  border-radius: var(--th-radius-sm);
  background: transparent;
  color: var(--th-text);
  font: inherit;
  font-size: 13px;
  text-align: start;
  cursor: pointer;
}

.space-tree__name.is-current {
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
  font-weight: 600;
}

.space-tree__icon {
  display: inline-flex;
  flex: none;
  color: var(--th-text-faint);
}

.space-tree__row.is-current .space-tree__icon,
.space-tree__name.is-current .space-tree__icon {
  color: var(--th-accent);
}

.space-tree__label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.space-tree__name input {
  flex: none;
  margin: 0;
  accent-color: var(--th-accent);
}

.space-tree__count {
  flex: none;
  color: var(--th-text-faint);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

.space-tree__name.is-current .space-tree__count {
  color: var(--th-accent-strong);
}
</style>
