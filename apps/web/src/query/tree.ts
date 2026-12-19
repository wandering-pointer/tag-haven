/**
 * 可视化查询编辑器的条件树模型与结构操作。
 * 查询语义由 @tag-haven/shared 的 QueryNode 定义；这里只负责可编辑形态、定位与增删移动。
 * 所有操作都不修改传入的节点，而是返回新的根节点；操作不合法时原样返回传入的根节点。
 */
import type { QueryNode } from '@tag-haven/shared';
import { t, type MessageKey } from '../i18n';

/** 根节点标识：根节点是隐含的顶层分组，始终存在，不可删除、移动或包裹。 */
export const ROOT_ID = 0;

/** 根节点之下的第一层深度。 */
const FIRST_LEVEL_DEPTH = 1;

/** 叶子节点种类。 */
export const LEAF_KINDS = ['tag', 'keyword', 'space', 'dir'] as const;

/** 叶子节点种类类型。 */
export type LeafKind = (typeof LEAF_KINDS)[number];

/** 分组节点种类：全部（与）、任一（或）。 */
export type GroupKind = 'and' | 'or';

/** 分组节点种类列表，供下拉框使用。 */
export const GROUP_KINDS = ['and', 'or'] as const;

/** 可编辑节点的种类，与共享条件树一致。 */
export type EditKind = QueryNode['kind'];

/** 节点种类的界面文案。 */
export interface KindMeta {
  /** 种类名称。 */
  label: string;
  /** 种类含义。 */
  hint: string;
  /** 叶子取值的输入提示；分组与非没有取值，为空串。 */
  placeholder: string;
}

/** 各类节点对应的文案键；分隔开的占位文案为空串表示没有取值输入框。 */
const KIND_META_KEYS: Readonly<
  Record<EditKind, { label: MessageKey; hint: MessageKey; placeholder: MessageKey | null }>
> = {
  tag: { label: 'query.kind.tag', hint: 'query.kind.tagHint', placeholder: 'query.kind.tagPlaceholder' },
  keyword: {
    label: 'query.kind.keyword',
    hint: 'query.kind.keywordHint',
    placeholder: 'query.kind.keywordPlaceholder',
  },
  space: {
    label: 'query.kind.space',
    hint: 'query.kind.spaceHint',
    placeholder: 'query.kind.spacePlaceholder',
  },
  dir: { label: 'query.kind.dir', hint: 'query.kind.dirHint', placeholder: 'query.kind.dirPlaceholder' },
  and: { label: 'query.kind.and', hint: 'query.kind.andHint', placeholder: null },
  or: { label: 'query.kind.or', hint: 'query.kind.orHint', placeholder: null },
  not: { label: 'query.kind.not', hint: 'query.kind.notHint', placeholder: null },
};

/** 取节点种类在当前界面语言下的名称、说明与取值提示；在模板与计算属性中调用会随语言切换更新。 */
export function kindMetaOf(kind: EditKind): KindMeta {
  const keys = KIND_META_KEYS[kind];
  return {
    label: t(keys.label),
    hint: t(keys.hint),
    placeholder: keys.placeholder === null ? '' : t(keys.placeholder),
  };
}

/** 可编辑条件节点：叶子用 value，分组与非用 children。 */
export interface EditNode {
  /** 界面内唯一标识，只用于定位与渲染，不参与查询语义。 */
  id: number;
  /** 节点种类。 */
  kind: EditKind;
  /** 叶子取值；分组与非恒为空串。 */
  value: string;
  /** 子节点：分组可多个，非恰好一个，叶子为空。 */
  children: EditNode[];
}

/** 拖放相对位置：同级之前、同级之后、放进分组内部。 */
export type DropPosition = 'before' | 'after' | 'inside';

/** 节点在树中的位置。 */
export interface NodeLocation {
  /** 父节点；根节点没有父节点。 */
  parent: EditNode | null;
  /** 在父节点 children 中的下标；根节点为 0。 */
  index: number;
  /** 节点本身。 */
  node: EditNode;
}

/** 扁平化后的行：按先序排列，用于渲染与键盘导航。 */
export interface RowEntry {
  /** 节点本身。 */
  node: EditNode;
  /** 节点深度，根节点之下的第一层为 1。 */
  depth: number;
  /** 父节点标识。 */
  parentId: number;
  /** 在父节点 children 中的下标。 */
  index: number;
}

/** 节点标识自增计数器。 */
let nodeSeq = 0;

/** 生成下一个节点标识。 */
function nextNodeId(): number {
  nodeSeq += 1;
  return nodeSeq;
}

/** 创建叶子节点。 */
export function createLeaf(kind: LeafKind, value = ''): EditNode {
  return { id: nextNodeId(), kind, value, children: [] };
}

/** 创建分组节点。 */
export function createGroup(kind: GroupKind = 'and', children: EditNode[] = []): EditNode {
  return { id: nextNodeId(), kind, value: '', children };
}

/** 创建「非」节点。 */
export function createNot(child: EditNode): EditNode {
  return { id: nextNodeId(), kind: 'not', value: '', children: [child] };
}

/** 创建空的根节点。 */
export function createRoot(): EditNode {
  return { id: ROOT_ID, kind: 'and', value: '', children: [] };
}

/** 是否为叶子种类。 */
export function isLeafKind(kind: EditKind): kind is LeafKind {
  return kind === 'tag' || kind === 'keyword' || kind === 'space' || kind === 'dir';
}

/** 是否为可以容纳多个子节点的分组（全部、任一）。 */
export function isGroupKind(kind: EditKind): kind is GroupKind {
  return kind === 'and' || kind === 'or';
}

/** 把下拉框等控件给出的字符串转成叶子种类；不是叶子种类时返回 null。 */
export function toLeafKind(value: string): LeafKind | null {
  return LEAF_KINDS.find((kind) => kind === value) ?? null;
}

/** 把下拉框等控件给出的字符串转成分组种类；不是分组种类时返回 null。 */
export function toGroupKind(value: string): GroupKind | null {
  return GROUP_KINDS.find((kind) => kind === value) ?? null;
}

/** 共享条件树 → 可编辑节点。 */
export function fromQueryNode(node: QueryNode): EditNode {
  if ('value' in node) {
    return createLeaf(node.kind, node.value);
  }
  if ('children' in node) {
    return createGroup(node.kind, node.children.map(fromQueryNode));
  }
  return createNot(fromQueryNode(node.child));
}

/**
 * 解析结果 → 根节点：顶层分组直接作为根，其余节点包进根分组里。
 * 顶层只有一个条件时文本不保留分组种类，这里用上次的根种类还原。
 */
export function buildRoot(parsed: QueryNode | null, rootKind: GroupKind = 'and'): EditNode {
  if (!parsed) {
    return createRoot();
  }
  if (parsed.kind === 'and' || parsed.kind === 'or') {
    return {
      id: ROOT_ID,
      kind: parsed.kind,
      value: '',
      children: parsed.children.map(fromQueryNode),
    };
  }
  return { id: ROOT_ID, kind: rootKind, value: '', children: [fromQueryNode(parsed)] };
}

/** 可编辑节点 → 共享条件树的叶子节点；节点不是叶子时抛出错误。 */
function toLeafQuery(node: EditNode): QueryNode {
  const kind = node.kind;
  if (isLeafKind(kind)) {
    return { kind, value: node.value };
  }
  throw new Error(t('query.error.notLeaf'));
}

/** 可编辑节点 → 共享条件树。 */
export function toQueryNode(node: EditNode): QueryNode {
  if (node.kind === 'and' || node.kind === 'or') {
    return { kind: node.kind, children: node.children.map(toQueryNode) };
  }
  if (node.kind === 'not') {
    const child = node.children[0];
    if (!child) {
      throw new Error(t('query.error.notChild'));
    }
    return { kind: 'not', child: toQueryNode(child) };
  }
  return toLeafQuery(node);
}

/** 根节点 → 共享条件树；没有任何条件时返回 null，表示浏览全部。 */
export function rootToQuery(root: EditNode): QueryNode | null {
  return root.children.length === 0 ? null : toQueryNode(root);
}

/** 深度优先查找节点。 */
export function findNode(root: EditNode, id: number): EditNode | null {
  if (root.id === id) {
    return root;
  }
  for (const child of root.children) {
    const hit = findNode(child, id);
    if (hit) {
      return hit;
    }
  }
  return null;
}

/** 查找节点及其父节点与下标。 */
export function findLocation(root: EditNode, id: number): NodeLocation | null {
  if (root.id === id) {
    return { parent: null, index: 0, node: root };
  }
  for (let index = 0; index < root.children.length; index += 1) {
    const child = root.children[index];
    if (child.id === id) {
      return { parent: root, index, node: child };
    }
    const deep = findLocation(child, id);
    if (deep) {
      return deep;
    }
  }
  return null;
}

/**
 * 若节点的父节点是「非」，返回该「非」节点的标识，否则返回自身标识。
 * 删除、移动、包裹、解除分组都应作用于整个「非」，否则会留下没有子节点或多个子节点的「非」。
 */
export function resolveActionId(root: EditNode, id: number): number {
  const location = findLocation(root, id);
  return location?.parent?.kind === 'not' ? location.parent.id : id;
}

/** 用 updater 的结果替换指定节点，返回新的根；找不到节点时原样返回。 */
export function updateNode(
  root: EditNode,
  id: number,
  updater: (node: EditNode) => EditNode,
): EditNode {
  if (root.id === id) {
    return updater(root);
  }
  if (root.children.length === 0) {
    return root;
  }
  let changed = false;
  const children = root.children.map((child) => {
    const next = updateNode(child, id, updater);
    if (next !== child) {
      changed = true;
    }
    return next;
  });
  return changed ? { ...root, children } : root;
}

/** 用新节点替换指定节点；根节点不可替换。 */
function replaceNode(root: EditNode, id: number, replacement: EditNode): EditNode {
  if (id === root.id) {
    return root;
  }
  return updateNode(root, id, () => replacement);
}

/** 在分组节点的指定下标处插入节点；目标不是分组或找不到时原样返回。 */
export function insertNode(
  root: EditNode,
  groupId: number,
  index: number,
  node: EditNode,
): EditNode {
  const group = findNode(root, groupId);
  if (!group || !isGroupKind(group.kind)) {
    return root;
  }
  return updateNode(root, groupId, (target) => {
    const position = Math.max(0, Math.min(index, target.children.length));
    const children = [...target.children];
    children.splice(position, 0, node);
    return { ...target, children };
  });
}

/** 把节点追加到分组末尾。 */
export function appendNode(root: EditNode, groupId: number, node: EditNode): EditNode {
  const group = findNode(root, groupId);
  if (!group) {
    return root;
  }
  return insertNode(root, groupId, group.children.length, node);
}

/** 能否在目标的相对位置插入新节点：inside 只能落在分组里，根节点没有前后位置。 */
export function canInsertRelative(
  root: EditNode,
  targetId: number,
  position: DropPosition,
): boolean {
  const target = findNode(root, targetId);
  if (!target) {
    return false;
  }
  if (position === 'inside') {
    return isGroupKind(target.kind);
  }
  return resolveActionId(root, targetId) !== root.id;
}

/** 在目标的相对位置插入新节点；不允许插入时原样返回。 */
export function insertRelative(
  root: EditNode,
  targetId: number,
  position: DropPosition,
  node: EditNode,
): EditNode {
  if (!canInsertRelative(root, targetId, position)) {
    return root;
  }
  if (position === 'inside') {
    return appendNode(root, targetId, node);
  }
  const location = findLocation(root, resolveActionId(root, targetId));
  if (!location || !location.parent) {
    return root;
  }
  const index = position === 'before' ? location.index : location.index + 1;
  return insertNode(root, location.parent.id, index, node);
}

/** 删除指定节点，返回新的根与被删除的节点；根节点不可删除。 */
export function removeNode(
  root: EditNode,
  id: number,
): { root: EditNode; removed: EditNode | null } {
  const location = findLocation(root, id);
  if (!location || !location.parent) {
    return { root, removed: null };
  }
  const next = updateNode(root, location.parent.id, (parent) => ({
    ...parent,
    children: parent.children.filter((child) => child.id !== id),
  }));
  return { root: next, removed: location.node };
}

/**
 * 能否把节点移动到目标的相对位置。
 * 「非」的子节点整体随「非」移动；不能移入自身子树，不能移入「非」或叶子内部，根节点没有前后位置。
 */
export function canMoveNode(
  root: EditNode,
  dragId: number,
  targetId: number,
  position: DropPosition,
): boolean {
  const sourceId = resolveActionId(root, dragId);
  const source = findNode(root, sourceId);
  const target = findNode(root, targetId);
  if (!source || !target || sourceId === root.id) {
    return false;
  }
  if (findNode(source, targetId)) {
    return false;
  }
  if (position === 'inside') {
    return isGroupKind(target.kind);
  }
  const resolvedTargetId = resolveActionId(root, targetId);
  return resolvedTargetId !== sourceId && resolvedTargetId !== root.id;
}

/** 把节点移动到目标的相对位置；不允许移动时原样返回。 */
export function moveNode(
  root: EditNode,
  dragId: number,
  targetId: number,
  position: DropPosition,
): EditNode {
  if (!canMoveNode(root, dragId, targetId, position)) {
    return root;
  }
  const sourceId = resolveActionId(root, dragId);
  const { root: withoutSource, removed } = removeNode(root, sourceId);
  if (!removed) {
    return root;
  }
  const resolvedTargetId = position === 'inside' ? targetId : resolveActionId(root, targetId);
  const location = findLocation(withoutSource, resolvedTargetId);
  if (!location) {
    return root;
  }
  if (position === 'inside') {
    return insertNode(withoutSource, resolvedTargetId, location.node.children.length, removed);
  }
  if (!location.parent) {
    return root;
  }
  const index = position === 'before' ? location.index : location.index + 1;
  return insertNode(withoutSource, location.parent.id, index, removed);
}

/** 能否缩进：前一个兄弟必须是分组。 */
export function canIndentNode(root: EditNode, id: number): boolean {
  const targetId = resolveActionId(root, id);
  const location = findLocation(root, targetId);
  if (!location || !location.parent || location.index === 0) {
    return false;
  }
  const previous = location.parent.children[location.index - 1];
  return canMoveNode(root, targetId, previous.id, 'inside');
}

/** 缩进：成为前一个兄弟分组的最后一个子节点；不可缩进时原样返回。 */
export function indentNode(root: EditNode, id: number): EditNode {
  if (!canIndentNode(root, id)) {
    return root;
  }
  const targetId = resolveActionId(root, id);
  const location = findLocation(root, targetId);
  if (!location?.parent) {
    return root;
  }
  const previous = location.parent.children[location.index - 1];
  return moveNode(root, targetId, previous.id, 'inside');
}

/** 能否提升：父节点不能是根节点。 */
export function canOutdentNode(root: EditNode, id: number): boolean {
  const targetId = resolveActionId(root, id);
  const location = findLocation(root, targetId);
  if (!location?.parent || location.parent.id === root.id) {
    return false;
  }
  return canMoveNode(root, targetId, location.parent.id, 'after');
}

/** 提升：移动到父分组之后；不可提升时原样返回。 */
export function outdentNode(root: EditNode, id: number): EditNode {
  if (!canOutdentNode(root, id)) {
    return root;
  }
  const targetId = resolveActionId(root, id);
  const location = findLocation(root, targetId);
  if (!location?.parent) {
    return root;
  }
  return moveNode(root, targetId, location.parent.id, 'after');
}

/** 能否上移：同级中前面还有节点。 */
export function canMoveUpNode(root: EditNode, id: number): boolean {
  const targetId = resolveActionId(root, id);
  const location = findLocation(root, targetId);
  if (!location?.parent || location.index === 0) {
    return false;
  }
  return canMoveNode(root, targetId, location.parent.children[location.index - 1].id, 'before');
}

/** 上移：与前一个兄弟交换位置；不可上移时原样返回。 */
export function moveUpNode(root: EditNode, id: number): EditNode {
  if (!canMoveUpNode(root, id)) {
    return root;
  }
  const targetId = resolveActionId(root, id);
  const location = findLocation(root, targetId);
  if (!location?.parent) {
    return root;
  }
  return moveNode(root, targetId, location.parent.children[location.index - 1].id, 'before');
}

/** 能否下移：同级中后面还有节点。 */
export function canMoveDownNode(root: EditNode, id: number): boolean {
  const targetId = resolveActionId(root, id);
  const location = findLocation(root, targetId);
  const following = location?.parent?.children[location.index + 1];
  if (!location?.parent || !following) {
    return false;
  }
  return canMoveNode(root, targetId, following.id, 'after');
}

/** 下移：与后一个兄弟交换位置；不可下移时原样返回。 */
export function moveDownNode(root: EditNode, id: number): EditNode {
  if (!canMoveDownNode(root, id)) {
    return root;
  }
  const targetId = resolveActionId(root, id);
  const location = findLocation(root, targetId);
  const following = location?.parent?.children[location.index + 1];
  if (!location?.parent || !following) {
    return root;
  }
  return moveNode(root, targetId, following.id, 'after');
}

/** 是否可以加一层「非」：根节点、已是「非」或已处于「非」中的节点不行。 */
export function canNegateNode(root: EditNode, id: number): boolean {
  const location = findLocation(root, id);
  if (!location || id === root.id) {
    return false;
  }
  return location.node.kind !== 'not' && location.parent?.kind !== 'not';
}

/** 给节点加一层「非」；不可以时原样返回。 */
export function wrapInNot(root: EditNode, id: number): EditNode {
  if (!canNegateNode(root, id)) {
    return root;
  }
  const location = findLocation(root, id);
  if (!location) {
    return root;
  }
  return replaceNode(root, id, createNot(location.node));
}

/** 把节点包进一个新的分组；根节点不可包裹。 */
export function wrapInGroup(root: EditNode, id: number, kind: GroupKind = 'and'): EditNode {
  const node = findNode(root, id);
  if (!node || id === root.id) {
    return root;
  }
  return replaceNode(root, id, createGroup(kind, [node]));
}

/**
 * 是否可以解除分组：只对分组与非有意义；选中「非」里的条件时作用于整个「非」。
 * 解除后提升的节点在父节点是「非」时必须恰好一个。
 */
export function canUnwrapNode(root: EditNode, id: number): boolean {
  const targetId = resolveActionId(root, id);
  const location = findLocation(root, targetId);
  if (!location || !location.parent || targetId === root.id) {
    return false;
  }
  const node = location.node;
  if (isLeafKind(node.kind)) {
    return false;
  }
  if (location.parent.kind !== 'not') {
    return true;
  }
  return (node.kind === 'not' ? 1 : node.children.length) === 1;
}

/** 解除分组后会被提升到父级的节点：「非」只保留一个子节点。 */
export function promotedChildren(node: EditNode): EditNode[] {
  return node.kind === 'not' ? node.children.slice(0, 1) : node.children;
}

/** 解除分组：把子节点提升到父级；不可以时原样返回。 */
export function unwrapNode(root: EditNode, id: number): EditNode {
  if (!canUnwrapNode(root, id)) {
    return root;
  }
  const location = findLocation(root, resolveActionId(root, id));
  if (!location?.parent) {
    return root;
  }
  const { parent, index, node } = location;
  const promoted = promotedChildren(node);
  return updateNode(root, parent.id, (target) => {
    const children = [...target.children];
    children.splice(index, 1, ...promoted);
    return { ...target, children };
  });
}

/** 统计可编辑树里的叶子条件数量。 */
export function countLeaves(node: EditNode): number {
  if (node.children.length === 0) {
    return isLeafKind(node.kind) ? 1 : 0;
  }
  return node.children.reduce((total, child) => total + countLeaves(child), 0);
}

/**
 * 未完成的节点：取值为空的叶子、没有子节点的分组。
 * 根节点为空表示空查询，不算未完成。未完成的树不应生成查询文本。
 */
export function collectIncomplete(root: EditNode): EditNode[] {
  const result: EditNode[] = [];
  const walk = (node: EditNode): void => {
    if (node.id !== ROOT_ID) {
      const unfinished = isLeafKind(node.kind)
        ? node.value.trim() === ''
        : node.children.length === 0;
      if (unfinished) {
        result.push(node);
      }
    }
    for (const child of node.children) {
      walk(child);
    }
  };
  walk(root);
  return result;
}

/** 按先序展开节点及其全部后代。 */
function flatten(node: EditNode, depth: number, parentId: number, index: number): RowEntry[] {
  const rows: RowEntry[] = [{ node, depth, parentId, index }];
  node.children.forEach((child, childIndex) => {
    rows.push(...flatten(child, depth + 1, node.id, childIndex));
  });
  return rows;
}

/** 根节点之下的全部行（先序），用于渲染与键盘上下移动。 */
export function listRows(root: EditNode): RowEntry[] {
  return root.children.flatMap((child, index) =>
    flatten(child, FIRST_LEVEL_DEPTH, root.id, index),
  );
}

/** 节点的读屏与提示文案。 */
export function describeNode(node: EditNode): string {
  if (isLeafKind(node.kind)) {
    const label = kindMetaOf(node.kind).label;
    return node.value.trim()
      ? t('query.describe.leaf', { label, value: node.value })
      : t('query.describe.leafEmpty', { label });
  }
  if (node.kind === 'not') {
    return t('query.kind.not');
  }
  return t('query.describe.group', {
    label: kindMetaOf(node.kind).label,
    count: node.children.length,
  });
}
