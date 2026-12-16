<script setup lang="ts">
/**
 * 空间树：把示例里的空间路径整理成一棵可折叠的目录树。
 * 根行代表「全部空间」，选中后取消空间范围。
 */
import { computed, ref } from 'vue';
import { ROOT_SPACE_PATH } from '../constants';
import type { SpaceNode } from '../types';

/** 每一层目录的缩进像素。 */
const INDENT_PER_LEVEL = 14;

const props = defineProps<{
  /** 空间树的根节点。 */
  node: SpaceNode;
  /** 当前空间范围；null 表示全部空间。 */
  selectedSpace: string | null;
}>();

const emit = defineEmits<{
  /** 选中某个空间；null 表示回到全部空间。 */
  select: [path: string | null];
}>();

/** 已折叠的目录路径。 */
const collapsedPaths = ref<Set<string>>(new Set());

/** 树里的一行。 */
interface SpaceRow {
  /** 空间路径。 */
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
  const collapsed = collapsedPaths.value.has(node.path);
  rows.push({
    path: node.path,
    name: node.name,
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
  const next = new Set(collapsedPaths.value);
  if (next.has(path)) {
    next.delete(path);
  } else {
    next.add(path);
  }
  collapsedPaths.value = next;
}

/** 这一行是否是当前范围。 */
function isCurrent(path: string): boolean {
  return path === ROOT_SPACE_PATH ? props.selectedSpace === null : props.selectedSpace === path;
}

/** 选中这一行；根行回到全部空间。 */
function select(path: string): void {
  emit('select', path === ROOT_SPACE_PATH ? null : path);
}
</script>

<template>
  <section class="space-tree" aria-label="空间">
    <h2 class="space-tree__title">空间</h2>
    <ul class="space-tree__list">
      <li v-for="row in rows" :key="row.path" class="space-tree__item">
        <div class="space-tree__row" :style="{ paddingInlineStart: `${row.depth * INDENT_PER_LEVEL}px` }">
          <button
            v-if="row.hasChildren"
            type="button"
            class="space-tree__toggle"
            :aria-expanded="!row.collapsed"
            :aria-label="row.collapsed ? `展开「${row.name}」` : `折叠「${row.name}」`"
            @click="toggleCollapsed(row.path)"
          >
            {{ row.collapsed ? '▸' : '▾' }}
          </button>
          <span v-else class="space-tree__toggle space-tree__toggle--empty" aria-hidden="true"></span>
          <button
            type="button"
            class="space-tree__name"
            :class="{ 'is-current': isCurrent(row.path) }"
            :aria-current="isCurrent(row.path) ? 'true' : undefined"
            @click="select(row.path)"
          >
            <span class="space-tree__label">{{ row.name }}</span>
            <span class="space-tree__count">{{ row.fileCount }}</span>
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.space-tree__title {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted);
}

.space-tree__list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.space-tree__row {
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: var(--ws-radius-sm);
}

.space-tree__row:hover {
  background: var(--ws-color-surface-muted);
}

.space-tree__toggle {
  flex: none;
  width: 20px;
  height: 24px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--ws-color-muted);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}

.space-tree__toggle--empty {
  display: inline-block;
  cursor: default;
}

.space-tree__name {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  padding: 4px 8px;
  border: 0;
  border-radius: var(--ws-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.space-tree__name.is-current {
  background: var(--ws-color-accent-soft);
  color: var(--ws-color-accent);
  font-weight: 600;
}

.space-tree__label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.space-tree__count {
  flex: none;
  color: var(--ws-color-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
</style>
