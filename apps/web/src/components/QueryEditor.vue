<script setup lang="ts">
/**
 * 查询编辑器：文本与可视化两种方式编辑同一棵条件树。
 * 文本模式直接发出用户输入的原文；可视化模式把条件树序列化后发出，
 * 两种模式共用 @tag-haven/shared 的 parseQuery 与 serializeQuery，不另写一套查询语义。
 */
import { computed, nextTick, ref, useId, watch } from 'vue';
import { parseQuery, serializeQuery, type QueryNode } from '@tag-haven/shared';
import {
  GROUP_KINDS,
  LEAF_KINDS,
  ROOT_ID,
  buildRoot,
  canIndentNode,
  canInsertRelative,
  canMoveDownNode,
  canMoveNode,
  canMoveUpNode,
  canNegateNode,
  canOutdentNode,
  canUnwrapNode,
  collectIncomplete,
  countLeaves,
  createGroup,
  createLeaf,
  createNot,
  createRoot,
  describeNode,
  findNode,
  indentNode,
  insertRelative,
  isGroupKind,
  isLeafKind,
  kindMetaOf,
  listRows,
  moveDownNode,
  moveNode,
  moveUpNode,
  outdentNode,
  promotedChildren,
  removeNode,
  resolveActionId,
  rootToQuery,
  toGroupKind,
  toLeafKind,
  unwrapNode,
  updateNode,
  wrapInGroup,
  wrapInNot,
  type DropPosition,
  type EditKind,
  type EditNode,
  type GroupKind,
  type RowEntry,
} from '../query/tree';
import { t } from '../i18n';

/** 编辑方式：文本或可视化。 */
type EditorMode = 'text' | 'visual';

/** 拖拽来源：条件树里的现有节点，或添加区里还没放进树的新条件。 */
type DragSource = { type: 'node'; id: number } | { type: 'palette'; kind: EditKind };

/** 拖放落点的提示。 */
interface DropHint {
  /** 目标节点标识；根节点表示放到顶层末尾。 */
  targetId: number;
  /** 相对目标的位置。 */
  position: DropPosition;
}

/** 文本框的行数。 */
const TEXT_AREA_ROWS = 2;

/** 行的上下边缘各占行高的比例：落在这两段里算同级之前或之后。 */
const DROP_EDGE_RATIO = 0.3;

/** 每一层条件缩进的宽度，单位 em。 */
const INDENT_PER_LEVEL = 1.25;

/** 新建「非」时默认带上的条件种类。 */
const NOT_DEFAULT_KIND = 'keyword';

/** 添加区里的可拖拽条件种类。 */
const PALETTE_KINDS: readonly EditKind[] = [...LEAF_KINDS, ...GROUP_KINDS, 'not'];

const props = withDefaults(
  defineProps<{
    /** 查询文本；空串表示浏览全部。 */
    modelValue: string;
    /** 在用标签名，用作标签条件的候选。 */
    tags?: string[];
    /** 目录路径，用作递归与精确目录条件的候选。 */
    spaces?: string[];
  }>(),
  {
    tags: () => [],
    spaces: () => [],
  },
);

const emit = defineEmits<{
  /** 查询文本变化。 */
  'update:modelValue': [value: string];
}>();

/** 组件实例内唯一的标识前缀，用于输入框与候选列表的关联。 */
const instanceId = useId();

/** 文本框的标识。 */
const textAreaId = `${instanceId}-text`;

/** 标签候选列表的标识。 */
const tagListId = `${instanceId}-tags`;

/** 目录候选列表的标识。 */
const spaceListId = `${instanceId}-spaces`;

/** 当前编辑方式。 */
const mode = ref<EditorMode>('text');

/** 可视化模式的条件树；根节点是隐含的顶层分组。 */
const root = ref<EditNode>(createRoot());

/** 当前选中的行；根节点表示没有选中任何条件。 */
const activeId = ref<number>(ROOT_ID);

/** 可视化模式下未能生成查询文本的原因；没有原因时为空串。 */
const visualError = ref('');

/** 用户想切到可视化模式但文本解析失败。 */
const switchBlocked = ref(false);

/** 最近一次由本组件发出的文本，用来区分自己发出的回声与外部改动。 */
const lastEmitted = ref(props.modelValue);

/** 正在拖拽的来源。 */
const dragSource = ref<DragSource | null>(null);

/** 当前的拖放落点提示。 */
const dropHint = ref<DropHint | null>(null);

/** 条件树列表元素。 */
const treeEl = ref<HTMLElement | null>(null);

/** 文本框元素。 */
const textAreaEl = ref<HTMLTextAreaElement | null>(null);

/** 把捕获到的异常转成给用户看的中文原因。 */
function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 文本模式下当前文本的语法错误；没有错误时为空串。 */
const textError = computed(() => {
  try {
    parseQuery(props.modelValue);
    return '';
  } catch (err) {
    return toMessage(err);
  }
});

/** 当前需要展示的错误提示。 */
const alertText = computed(() => {
  if (mode.value === 'text') {
    if (!textError.value) {
      return '';
    }
    return switchBlocked.value
      ? t('query.alert.fixBeforeVisual', { error: textError.value })
      : textError.value;
  }
  return visualError.value;
});

/** 条件树里按先序排列的全部行。 */
const rows = computed(() => listRows(root.value));

/** 根节点的分组种类。 */
const rootKind = computed<GroupKind>(() =>
  isGroupKind(root.value.kind) ? root.value.kind : 'and',
);

/** 当前选中的节点；没有选中时为 null。 */
const activeNode = computed(() =>
  activeId.value === ROOT_ID ? null : findNode(root.value, activeId.value),
);

/** 对选中节点执行结构操作时真正作用到的节点（「非」里的条件按整个「非」处理）。 */
const actionId = computed(() =>
  activeId.value === ROOT_ID ? ROOT_ID : resolveActionId(root.value, activeId.value),
);

/** 是否有选中的条件。 */
const hasSelection = computed(() => activeId.value !== ROOT_ID);

/** 选中的条件能否上移。 */
const canMoveUp = computed(
  () => hasSelection.value && canMoveUpNode(root.value, actionId.value),
);

/** 选中的条件能否下移。 */
const canMoveDown = computed(
  () => hasSelection.value && canMoveDownNode(root.value, actionId.value),
);

/** 选中的条件能否缩进到前一个分组里。 */
const canIndent = computed(
  () => hasSelection.value && canIndentNode(root.value, actionId.value),
);

/** 选中的条件能否提升到父分组之后。 */
const canOutdent = computed(
  () => hasSelection.value && canOutdentNode(root.value, actionId.value),
);

/** 选中的条件能否加一层「非」。 */
const canNegate = computed(
  () => hasSelection.value && canNegateNode(root.value, actionId.value),
);

/** 选中的条件能否解除分组。 */
const canUnwrap = computed(
  () => hasSelection.value && canUnwrapNode(root.value, activeId.value),
);

/** 状态说明文案。 */
const statusText = computed(() => {
  if (mode.value === 'text') {
    return props.modelValue.trim() ? '' : t('query.status.empty');
  }
  const count = countLeaves(root.value);
  if (count === 0) {
    return t('query.status.noConditions');
  }
  return t('query.status.count', { count });
});

/** 行的元素标识，供读屏软件定位当前选中项。 */
function rowDomId(id: number): string {
  return `${instanceId}-node-${id}`;
}

/** 这一行执行删除、移动等操作时真正作用到的节点：「非」里的条件按整个「非」处理。 */
function actionNode(id: number): EditNode {
  return findNode(root.value, resolveActionId(root.value, id)) ?? root.value;
}

/** 行的缩进样式。 */
function indentStyle(depth: number): string {
  return `${depth * INDENT_PER_LEVEL}em`;
}

/** 叶子取值输入框关联的候选列表。 */
function suggestionListId(kind: EditKind): string | undefined {
  if (kind === 'tag') {
    return tagListId;
  }
  if (kind === 'space' || kind === 'dir') {
    return spaceListId;
  }
  return undefined;
}

/** 行上的状态类名。 */
function rowClasses(row: RowEntry): Record<string, boolean> {
  const hint = dropHint.value;
  const targeted = hint !== null && hint.targetId === row.node.id;
  return {
    'is-active': row.node.id === activeId.value,
    'is-incomplete': isLeafKind(row.node.kind)
      ? row.node.value.trim() === ''
      : row.node.children.length === 0,
    'is-drop-before': targeted && hint?.position === 'before',
    'is-drop-after': targeted && hint?.position === 'after',
    'is-drop-inside': targeted && hint?.position === 'inside',
  };
}

/** 把新的条件树设为当前树，并尽量保持选中项。 */
function setRoot(next: EditNode): void {
  root.value = next;
  if (activeId.value !== ROOT_ID && !findNode(next, activeId.value)) {
    activeId.value = ROOT_ID;
  }
  syncFromTree(next);
}

/** 条件树完整时生成查询文本并发出；不完整或超出限制时只提示，不发文本。 */
function syncFromTree(next: EditNode): void {
  const incomplete = collectIncomplete(next);
  if (incomplete.length > 0) {
    visualError.value = t('query.visual.incomplete', { count: incomplete.length });
    return;
  }
  try {
    const text = serializeQuery(rootToQuery(next));
    visualError.value = '';
    if (text !== props.modelValue) {
      lastEmitted.value = text;
      emit('update:modelValue', text);
    }
  } catch (err) {
    visualError.value = toMessage(err);
  }
}

/** 按文本重建条件树；文本无法解析时退回文本模式，让用户先修正。 */
function rebuildFromText(text: string): void {
  let parsed: QueryNode | null;
  try {
    parsed = parseQuery(text);
  } catch {
    mode.value = 'text';
    return;
  }
  root.value = buildRoot(parsed, rootKind.value);
  visualError.value = '';
  activeId.value = listRows(root.value)[0]?.node.id ?? ROOT_ID;
}

watch(
  () => props.modelValue,
  (value) => {
    if (value === lastEmitted.value) {
      return;
    }
    lastEmitted.value = value;
    switchBlocked.value = false;
    if (mode.value === 'visual') {
      rebuildFromText(value);
    }
  },
);

/** 切换编辑方式；文本无法解析时不允许切到可视化。 */
function switchMode(next: EditorMode): void {
  if (next === mode.value) {
    return;
  }
  if (next === 'text') {
    mode.value = 'text';
    switchBlocked.value = false;
    return;
  }
  let parsed: QueryNode | null;
  try {
    parsed = parseQuery(props.modelValue);
  } catch {
    switchBlocked.value = true;
    textAreaEl.value?.focus();
    return;
  }
  switchBlocked.value = false;
  root.value = buildRoot(parsed, rootKind.value);
  visualError.value = '';
  activeId.value = listRows(root.value)[0]?.node.id ?? ROOT_ID;
  mode.value = 'visual';
}

/** 文本框内容变化：原样发出，不做裁剪或规范化。 */
function onTextInput(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLTextAreaElement)) {
    return;
  }
  switchBlocked.value = false;
  lastEmitted.value = target.value;
  emit('update:modelValue', target.value);
}

/** 选中一行；选中根节点表示取消选中。 */
function activate(id: number): void {
  activeId.value = id;
}

/** 事件是否发生在输入框、下拉框或按钮上。 */
function isOnControl(event: Event): boolean {
  let node = event.target instanceof HTMLElement ? event.target : null;
  while (node) {
    const tag = node.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON') {
      return true;
    }
    node = node.parentNode instanceof HTMLElement ? node.parentNode : null;
  }
  return false;
}

/** 把键盘焦点放回条件树列表。 */
function focusTree(): void {
  treeEl.value?.focus();
}

/** 把焦点放到指定行的取值输入框；该行没有输入框时放到列表上。 */
function focusRow(id: number): void {
  void nextTick(() => {
    const input = treeEl.value?.querySelector<HTMLElement>(`[data-node-id="${id}"] input`);
    if (input) {
      input.focus();
    } else {
      treeEl.value?.focus();
    }
  });
}

/** 新条件默认落在哪里：选中分组里，或选中条件之后。 */
function insertionTarget(): DropHint {
  const node = activeNode.value;
  if (!node) {
    return { targetId: ROOT_ID, position: 'inside' };
  }
  if (isGroupKind(node.kind)) {
    return { targetId: node.id, position: 'inside' };
  }
  return { targetId: resolveActionId(root.value, node.id), position: 'after' };
}

/** 按种类创建一个还没有填写的新条件。 */
function createFromKind(kind: EditKind): EditNode {
  if (isLeafKind(kind)) {
    return createLeaf(kind);
  }
  if (isGroupKind(kind)) {
    return createGroup(kind);
  }
  return createNot(createLeaf(NOT_DEFAULT_KIND));
}

/** 添加一个新条件并选中它。 */
function addCondition(kind: EditKind): void {
  const node = createFromKind(kind);
  const target = insertionTarget();
  setRoot(insertRelative(root.value, target.targetId, target.position, node));
  activeId.value = node.id;
  focusRow(node.id);
}

/** 修改叶子的种类或分组的连接方式。 */
function onKindChange(id: number, event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) {
    return;
  }
  const leaf = toLeafKind(target.value);
  const group = toGroupKind(target.value);
  setRoot(
    updateNode(root.value, id, (node) => {
      if (leaf && isLeafKind(node.kind)) {
        return { ...node, kind: leaf };
      }
      if (group && isGroupKind(node.kind)) {
        return { ...node, kind: group };
      }
      return node;
    }),
  );
}

/** 修改叶子的取值。 */
function onValueInput(id: number, event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) {
    return;
  }
  setRoot(updateNode(root.value, id, (node) => ({ ...node, value: target.value })));
}

/** 修改顶层分组的连接方式。 */
function onRootKindChange(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) {
    return;
  }
  const kind = toGroupKind(target.value);
  if (!kind) {
    return;
  }
  setRoot(updateNode(root.value, ROOT_ID, (node) => ({ ...node, kind })));
}

/** 对选中的条件执行一次结构操作；操作没有改变条件树时什么都不做。 */
function runMove(operation: (root: EditNode, id: number) => EditNode): void {
  if (!hasSelection.value) {
    return;
  }
  const next = operation(root.value, actionId.value);
  if (next === root.value) {
    return;
  }
  setRoot(next);
  focusTree();
}

/** 删除指定条件，并选中它原来的下一行。 */
function removeById(id: number): void {
  if (id === ROOT_ID) {
    return;
  }
  const targetId = resolveActionId(root.value, id);
  const position = rows.value.findIndex((row) => row.node.id === targetId);
  const { root: next } = removeNode(root.value, targetId);
  const remaining = listRows(next);
  setRoot(next);
  activeId.value = remaining[Math.min(position, remaining.length - 1)]?.node.id ?? ROOT_ID;
  focusTree();
}

/** 删除选中的条件。 */
function removeActive(): void {
  removeById(activeId.value);
}

/** 给选中的条件加一层「非」。 */
function negateActive(): void {
  if (!hasSelection.value) {
    return;
  }
  const next = wrapInNot(root.value, activeId.value);
  if (next === root.value) {
    return;
  }
  setRoot(next);
  focusTree();
}

/** 把选中的条件包进一个新的「全部」分组。 */
function wrapActive(): void {
  if (!hasSelection.value) {
    return;
  }
  const next = wrapInGroup(root.value, actionId.value);
  if (next === root.value) {
    return;
  }
  setRoot(next);
  focusTree();
}

/** 解除选中条件的分组。 */
function unwrapActive(): void {
  if (!hasSelection.value) {
    return;
  }
  const promoted = promotedChildren(actionNode(activeId.value))[0];
  const next = unwrapNode(root.value, activeId.value);
  if (next === root.value) {
    return;
  }
  setRoot(next);
  // 分组消失后，选中被提升上来的第一个子条件。
  if (promoted && findNode(next, promoted.id)) {
    activeId.value = promoted.id;
  }
  focusTree();
}

/** 拖拽来源能否落在目标的相对位置。 */
function canDrop(targetId: number, position: DropPosition): boolean {
  const source = dragSource.value;
  if (!source) {
    return false;
  }
  return source.type === 'node'
    ? canMoveNode(root.value, source.id, targetId, position)
    : canInsertRelative(root.value, targetId, position);
}

/** 根据指针在行内的纵向位置判断落点。 */
function resolvePosition(event: DragEvent, row: RowEntry): DropPosition {
  const element = event.currentTarget;
  if (!(element instanceof HTMLElement)) {
    return 'after';
  }
  const rect = element.getBoundingClientRect();
  const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 1;
  if (ratio < DROP_EDGE_RATIO) {
    return 'before';
  }
  if (ratio > 1 - DROP_EDGE_RATIO) {
    return 'after';
  }
  return isGroupKind(row.node.kind) ? 'inside' : ratio < 0.5 ? 'before' : 'after';
}

/** 记录拖放落点；不可放置时清除提示并让浏览器显示禁止光标。 */
function updateDropHint(event: DragEvent, targetId: number, position: DropPosition): void {
  if (!dragSource.value) {
    return;
  }
  if (!canDrop(targetId, position)) {
    dropHint.value = null;
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'none';
    }
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = dragSource.value.type === 'node' ? 'move' : 'copy';
  }
  dropHint.value = { targetId, position };
}

/** 指针在某一行上移动。 */
function onRowDragOver(event: DragEvent, row: RowEntry): void {
  updateDropHint(event, row.node.id, resolvePosition(event, row));
}

/** 指针移到行的子元素上不算离开。 */
function onDragLeave(event: DragEvent, targetId: number): void {
  const element = event.currentTarget;
  if (element instanceof HTMLElement && event.relatedTarget instanceof Node) {
    if (element.contains(event.relatedTarget)) {
      return;
    }
  }
  if (dropHint.value?.targetId === targetId) {
    dropHint.value = null;
  }
}

/** 指针落在列表空白处：追加到顶层末尾。 */
function onTreeDragOver(event: DragEvent): void {
  const target = event.target;
  const onBlank =
    target === event.currentTarget ||
    (target instanceof HTMLElement && target.hasAttribute('data-tree-empty'));
  if (!onBlank) {
    return;
  }
  updateDropHint(event, ROOT_ID, 'inside');
}

/** 开始拖拽一个已有条件。 */
function onNodeDragStart(event: DragEvent, id: number): void {
  dragSource.value = { type: 'node', id };
  dropHint.value = null;
  const node = findNode(root.value, id);
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', node ? describeNode(node) : '');
  }
}

/** 开始拖拽一个还没放进树的新条件。 */
function onPaletteDragStart(event: DragEvent, kind: EditKind): void {
  dragSource.value = { type: 'palette', kind };
  dropHint.value = null;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'copy';
  event.dataTransfer.setData('text/plain', kindMetaOf(kind).label);
  }
}

/** 拖拽结束或取消。 */
function onDragEnd(): void {
  dragSource.value = null;
  dropHint.value = null;
}

/** 在当前落点放下：移动已有条件，或插入新条件。 */
function onDrop(event: DragEvent): void {
  const source = dragSource.value;
  const hint = dropHint.value;
  dragSource.value = null;
  dropHint.value = null;
  if (!source || !hint) {
    return;
  }
  event.preventDefault();
  if (source.type === 'node') {
    const next = moveNode(root.value, source.id, hint.targetId, hint.position);
    if (next === root.value) {
      return;
    }
    setRoot(next);
    activeId.value = resolveActionId(root.value, source.id);
    focusTree();
    return;
  }
  const node = createFromKind(source.kind);
  setRoot(insertRelative(root.value, hint.targetId, hint.position, node));
  activeId.value = node.id;
  focusRow(node.id);
}

/** 条件树列表上的键盘操作；输入框里的按键不受影响。 */
function onTreeKeydown(event: KeyboardEvent): void {
  if (event.target !== event.currentTarget) {
    return;
  }
  const list = rows.value;
  if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    event.preventDefault();
    runMove(event.key === 'ArrowUp' ? moveUpNode : moveDownNode);
    return;
  }
  const index = list.findIndex((row) => row.node.id === activeId.value);
  switch (event.key) {
    case 'ArrowDown':
      activateRow(list[Math.min(index + 1, list.length - 1)]);
      break;
    case 'ArrowUp':
      activateRow(list[Math.max(index - 1, 0)]);
      break;
    case 'Home':
      activateRow(list[0]);
      break;
    case 'End':
      activateRow(list[list.length - 1]);
      break;
    case 'ArrowRight': {
      const node = activeNode.value;
      const firstChild = node?.children[0];
      if (node && isGroupKind(node.kind) && firstChild) {
        activateRow(list.find((row) => row.node.id === firstChild.id));
      } else {
        runMove(indentNode);
      }
      break;
    }
    case 'ArrowLeft':
      runMove(outdentNode);
      break;
    case 'Delete':
    case 'Backspace':
      removeActive();
      break;
    case 'Enter':
      if (activeId.value !== ROOT_ID) {
        focusRow(activeId.value);
      }
      break;
    default:
      return;
  }
  event.preventDefault();
}

/** 选中一行并把焦点留在列表上。 */
function activateRow(row: RowEntry | undefined): void {
  if (!row) {
    return;
  }
  activeId.value = row.node.id;
  focusTree();
}

/** 点一行：选中它；点在行的空白处时把焦点放到列表上，方便接着用方向键。 */
function onRowClick(event: MouseEvent, id: number): void {
  activate(id);
  if (!isOnControl(event)) {
    focusTree();
  }
}
</script>

<template>
  <div class="query-editor" :data-mode="mode">
    <div class="query-editor__header">
      <div class="query-editor__modes" role="group" :aria-label="t('query.modesAria')">
        <button
          type="button"
          class="query-editor__mode"
          :class="{ 'is-current': mode === 'text' }"
          :aria-pressed="mode === 'text'"
          @click="switchMode('text')"
        >
          {{ t('query.modeText') }}
        </button>
        <button
          type="button"
          class="query-editor__mode"
          :class="{ 'is-current': mode === 'visual' }"
          :aria-pressed="mode === 'visual'"
          @click="switchMode('visual')"
        >
          {{ t('query.modeVisual') }}
        </button>
      </div>
      <p class="query-editor__status">{{ statusText }}</p>
    </div>

    <div v-if="mode === 'text'" class="query-editor__text">
      <label class="query-editor__label" :for="textAreaId">{{ t('query.textareaLabel') }}</label>
      <textarea
        :id="textAreaId"
        ref="textAreaEl"
        class="query-editor__textarea"
        :class="{ 'is-invalid': Boolean(textError) }"
        :rows="TEXT_AREA_ROWS"
        :value="modelValue"
        :aria-invalid="textError ? 'true' : undefined"
        spellcheck="false"
        :placeholder="t('query.placeholder')"
        @input="onTextInput"
      ></textarea>
      <p class="query-editor__syntax">{{ t('query.syntax.example') }}</p>
      <p class="query-editor__syntax">{{ t('query.syntax.quotes') }}</p>
    </div>

    <div v-else class="query-editor__visual">
      <div class="query-editor__palette" role="group" :aria-label="t('query.addGroupAria')">
        <button
          v-for="kind in PALETTE_KINDS"
          :key="kind"
          type="button"
          class="query-editor__chip"
          :class="`query-editor__chip--${kind}`"
          draggable="true"
          :title="t('query.kindTitle', { hint: kindMetaOf(kind).hint })"
          @click="addCondition(kind)"
          @dragstart="onPaletteDragStart($event, kind)"
          @dragend="onDragEnd"
        >
          {{ kindMetaOf(kind).label }}
        </button>
      </div>

      <div class="query-editor__toolbar" role="group" :aria-label="t('query.toolbarAria')">
        <button
          type="button"
          class="query-editor__action"
          :disabled="!canMoveUp"
          @click="runMove(moveUpNode)"
        >
          {{ t('query.action.moveUp') }}
        </button>
        <button
          type="button"
          class="query-editor__action"
          :disabled="!canMoveDown"
          @click="runMove(moveDownNode)"
        >
          {{ t('query.action.moveDown') }}
        </button>
        <button
          type="button"
          class="query-editor__action"
          :disabled="!canIndent"
          @click="runMove(indentNode)"
        >
          {{ t('query.action.indent') }}
        </button>
        <button
          type="button"
          class="query-editor__action"
          :disabled="!canOutdent"
          @click="runMove(outdentNode)"
        >
          {{ t('query.action.outdent') }}
        </button>
        <button
          type="button"
          class="query-editor__action"
          :disabled="!canNegate"
          @click="negateActive"
        >
          {{ t('query.action.negate') }}
        </button>
        <button
          type="button"
          class="query-editor__action"
          :disabled="!hasSelection"
          @click="wrapActive"
        >
          {{ t('query.action.wrap') }}
        </button>
        <button
          type="button"
          class="query-editor__action"
          :disabled="!canUnwrap"
          @click="unwrapActive"
        >
          {{ t('query.action.unwrap') }}
        </button>
        <button
          type="button"
          class="query-editor__action"
          :disabled="!hasSelection"
          @click="removeActive"
        >
          {{ t('query.action.remove') }}
        </button>
      </div>

      <ul
        ref="treeEl"
        class="query-editor__tree"
        :class="{ 'is-drop-inside': dropHint?.targetId === ROOT_ID }"
        tabindex="0"
        :aria-label="t('query.treeAria')"
        @keydown="onTreeKeydown"
        @click.self="activate(ROOT_ID)"
        @dragover="onTreeDragOver"
        @dragleave="onDragLeave($event, ROOT_ID)"
        @drop="onDrop"
      >
        <li
          v-for="row in rows"
          :id="rowDomId(row.node.id)"
          :key="row.node.id"
          class="query-node"
          :class="rowClasses(row)"
          :style="{ paddingInlineStart: indentStyle(row.depth) }"
          :data-node-id="row.node.id"
          :aria-current="row.node.id === activeId ? 'true' : undefined"
          @click="onRowClick($event, row.node.id)"
          @dragover="onRowDragOver($event, row)"
          @dragleave="onDragLeave($event, row.node.id)"
          @drop="onDrop"
        >
          <button
            type="button"
            class="query-node__handle"
            draggable="true"
            tabindex="-1"
            :aria-label="t('query.dragAria', { node: describeNode(actionNode(row.node.id)) })"
            @dragstart="onNodeDragStart($event, row.node.id)"
            @dragend="onDragEnd"
          >
            ⠿
          </button>

          <select
            v-if="isLeafKind(row.node.kind)"
            class="query-node__kind"
            :value="row.node.kind"
            :aria-label="t('query.kindSelectAria', { label: kindMetaOf(row.node.kind).label })"
            @change="onKindChange(row.node.id, $event)"
          >
            <option v-for="kind in LEAF_KINDS" :key="kind" :value="kind">
              {{ kindMetaOf(kind).label }}
            </option>
          </select>
          <select
            v-else-if="isGroupKind(row.node.kind)"
            class="query-node__kind"
            :value="row.node.kind"
            :aria-label="t('query.groupSelectAria', { label: kindMetaOf(row.node.kind).label })"
            @change="onKindChange(row.node.id, $event)"
          >
            <option v-for="kind in GROUP_KINDS" :key="kind" :value="kind">
              {{ kindMetaOf(kind).label }}
            </option>
          </select>
          <span v-else class="query-node__badge">{{ t('query.kind.not') }}</span>

          <input
            v-if="isLeafKind(row.node.kind)"
            class="query-node__value"
            type="text"
            :value="row.node.value"
            :list="suggestionListId(row.node.kind)"
            :placeholder="kindMetaOf(row.node.kind).placeholder"
            :aria-label="t('query.valueAria', { label: kindMetaOf(row.node.kind).label })"
            :aria-invalid="row.node.value.trim() === '' ? 'true' : undefined"
            spellcheck="false"
            @input="onValueInput(row.node.id, $event)"
            @keydown.esc.stop="focusTree"
          />
          <span v-else class="query-node__summary">{{ kindMetaOf(row.node.kind).hint }}</span>

          <span class="query-editor__visually-hidden">{{ t('query.level', { depth: row.depth }) }}</span>

          <button
            type="button"
            class="query-node__remove"
            tabindex="-1"
            :aria-label="t('query.deleteAria', { node: describeNode(actionNode(row.node.id)) })"
            @click.stop="removeById(row.node.id)"
          >
            ×
          </button>
        </li>
        <li v-if="rows.length === 0" class="query-editor__empty" data-tree-empty>
          {{ t('query.emptyTree') }}
        </li>
      </ul>

      <div class="query-editor__root">
        <label class="query-editor__root-label">
          <span>{{ t('query.rootRelation') }}</span>
          <select class="query-node__kind" :value="rootKind" @change="onRootKindChange">
            <option v-for="kind in GROUP_KINDS" :key="kind" :value="kind">
              {{ kindMetaOf(kind).label }}
            </option>
          </select>
        </label>
        <p class="query-editor__preview">
          {{ t('query.equivalentText') }}<code>{{ modelValue || t('query.emptyText') }}</code>
        </p>
      </div>

      <p class="query-editor__help">
        {{ t('query.keyboardHelp') }}
      </p>

      <datalist :id="tagListId">
        <option v-for="tag in tags" :key="tag" :value="tag"></option>
      </datalist>
      <datalist :id="spaceListId">
        <option v-for="space in spaces" :key="space" :value="space"></option>
      </datalist>
    </div>

    <p v-if="alertText" class="query-editor__error" role="alert">{{ alertText }}</p>
  </div>
</template>

<style scoped>
/* 主题变量：定义在根元素上，外层容器可以用更高优先级覆盖。 */
.query-editor {
  --qe-color-surface: var(--th-surface, #ffffff);
  --qe-color-surface-muted: var(--th-surface-muted, #f6f8fa);
  --qe-color-border: var(--th-border, #e1e7ec);
  --qe-color-text: var(--th-text, #1f2a33);
  --qe-color-muted: var(--th-text-muted, #5f6c78);
  --qe-color-accent: var(--th-accent, #0d8a8a);
  --qe-color-accent-soft: var(--th-accent-soft, #e6f5f4);
  --qe-color-danger: var(--th-danger, #c44545);
  --qe-color-danger-soft: var(--th-danger-soft, #fdeeee);
  --qe-radius: var(--th-radius-sm, 6px);
  --qe-gap: 8px;

  display: flex;
  flex-direction: column;
  gap: var(--qe-gap);
  min-width: 0;
  color: var(--qe-color-text);
  font-size: 12.5px;
}

.query-editor__header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--qe-gap);
}

.query-editor__modes {
  display: inline-flex;
  border: 1px solid var(--qe-color-border);
  border-radius: var(--qe-radius);
  overflow: hidden;
}

.query-editor__mode {
  padding: 4px 12px;
  border: 0;
  background: var(--qe-color-surface);
  color: var(--qe-color-muted);
  font: inherit;
  cursor: pointer;
}

.query-editor__mode.is-current {
  background: var(--qe-color-accent);
  color: #ffffff;
}

.query-editor__status {
  margin: 0;
  color: var(--qe-color-muted);
  font-size: 0.9em;
}

.query-editor__text,
.query-editor__visual {
  display: flex;
  flex-direction: column;
  gap: var(--qe-gap);
  min-width: 0;
}

.query-editor__label {
  color: var(--qe-color-muted);
  font-size: 0.9em;
}

.query-editor__textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border: 1px solid var(--qe-color-border);
  border-radius: var(--qe-radius);
  background: var(--qe-color-surface);
  color: inherit;
  font: inherit;
  font-family: 'Cascadia Mono', 'Consolas', 'Courier New', monospace;
  resize: vertical;
}

.query-editor__textarea.is-invalid {
  border-color: var(--qe-color-danger);
}

.query-editor__syntax,
.query-editor__help,
.query-editor__preview {
  margin: 0;
  color: var(--qe-color-muted);
  font-size: 0.85em;
}

.query-editor__syntax code,
.query-editor__preview code {
  padding: 0 2px;
  border-radius: 2px;
  background: var(--qe-color-surface-muted);
  font-family: 'Cascadia Mono', 'Consolas', 'Courier New', monospace;
}

.query-editor__preview code {
  overflow-wrap: anywhere;
}

.query-editor__palette,
.query-editor__toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.query-editor__chip,
.query-editor__action {
  padding: 3px 10px;
  border: 1px solid var(--qe-color-border);
  border-radius: 999px;
  background: var(--qe-color-surface);
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.query-editor__chip {
  border-color: var(--qe-color-accent);
  background: var(--qe-color-accent-soft);
  color: var(--qe-color-accent);
}

.query-editor__chip:active {
  cursor: grabbing;
}

.query-editor__action {
  border-radius: var(--qe-radius);
}

.query-editor__action:disabled {
  color: var(--qe-color-border);
  cursor: not-allowed;
}

.query-editor__tree {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 3rem;
  margin: 0;
  padding: 4px;
  border: 1px dashed var(--qe-color-border);
  border-radius: var(--qe-radius);
  background: var(--qe-color-surface);
  list-style: none;
}

.query-editor__tree.is-drop-inside {
  border-color: var(--qe-color-accent);
  background: var(--qe-color-accent-soft);
}

.query-editor__empty {
  margin: 0;
  padding: 6px 4px;
  color: var(--qe-color-muted);
  font-size: 0.9em;
}

.query-editor__root {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--qe-gap);
}

.query-editor__root-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--qe-color-muted);
  font-size: 0.9em;
}

.query-editor__error {
  margin: 0;
  padding: 6px 10px;
  border-radius: var(--qe-radius);
  background: var(--qe-color-danger-soft);
  color: var(--qe-color-danger);
}

.query-editor__visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.query-node {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
  padding: 2px 4px;
  border: 1px solid transparent;
  border-radius: var(--qe-radius);
}

.query-node:hover {
  background: var(--qe-color-surface-muted);
}

.query-node.is-active {
  border-color: var(--qe-color-accent);
  background: var(--qe-color-accent-soft);
}

.query-node.is-drop-before {
  border-top-color: var(--qe-color-accent);
}

.query-node.is-drop-after {
  border-bottom-color: var(--qe-color-accent);
}

.query-node.is-drop-inside {
  border-color: var(--qe-color-accent);
}

.query-node__handle,
.query-node__remove {
  flex: none;
  width: 1.75em;
  height: 1.75em;
  padding: 0;
  border: 0;
  border-radius: var(--qe-radius);
  background: transparent;
  color: var(--qe-color-muted);
  font: inherit;
  line-height: 1;
  cursor: grab;
}

.query-node__remove {
  cursor: pointer;
}

.query-node__handle:active {
  cursor: grabbing;
}

.query-node__kind {
  flex: none;
  max-width: 100%;
  padding: 2px 4px;
  border: 1px solid var(--qe-color-border);
  border-radius: var(--qe-radius);
  background: var(--qe-color-surface);
  color: inherit;
  font: inherit;
}

.query-node__badge {
  flex: none;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--qe-color-danger-soft);
  color: var(--qe-color-danger);
  font-weight: 600;
}

.query-node__value {
  flex: 1 1 8em;
  min-width: 0;
  padding: 3px 6px;
  border: 1px solid var(--qe-color-border);
  border-radius: var(--qe-radius);
  background: var(--qe-color-surface);
  color: inherit;
  font: inherit;
}

.query-node.is-incomplete .query-node__value {
  border-color: var(--qe-color-danger);
}

.query-node__summary {
  flex: 1 1 8em;
  min-width: 0;
  color: var(--qe-color-muted);
  font-size: 0.85em;
}

.query-editor__mode:focus-visible,
.query-editor__chip:focus-visible,
.query-editor__action:focus-visible,
.query-editor__tree:focus-visible,
.query-node__handle:focus-visible,
.query-node__remove:focus-visible,
.query-node__kind:focus-visible,
.query-node__value:focus-visible,
.query-editor__textarea:focus-visible {
  outline: 2px solid var(--qe-color-accent);
  outline-offset: 1px;
}

/* 窄屏：行的内容换行，取值框独占一行。 */
@media (max-width: 480px) {
  .query-node__value,
  .query-node__summary {
    flex-basis: 100%;
  }
}
</style>
