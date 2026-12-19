/**
 * 查询编辑器条件树结构操作的回归测试。
 *
 * 覆盖范围：文本与条件树的往返序列化、增删、按相对位置重排、缩进与提升、包裹与解除分组、
 * 「非」里的条件整体随「非」移动、非法移动（移入自身子树、移进叶子或「非」、根节点没有前后位置）、
 * 未完成条件的识别、行的先序展开，以及深度与节点数超限时序列化会拦下。
 *
 * 边界：这里只测 `apps/web/src/query/tree.ts` 的纯逻辑，不挂载 Vue 组件，也不验证模板渲染、
 * 拖拽手势与样式；真实窗口里的交互仍需手工或端到端测试，本文件不替代它们。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/query-tree.test.ts`
 * （共享包需已构建，前端源码按相对路径直接引用，不需要构建前端）。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseQuery, serializeQuery, type QueryNode } from '@tag-haven/shared';
import {
  ROOT_ID,
  appendNode,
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
  findLocation,
  findNode,
  indentNode,
  insertNode,
  insertRelative,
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
  toQueryNode,
  unwrapNode,
  updateNode,
  wrapInGroup,
  wrapInNot,
  type DropPosition,
  type EditNode,
} from '../src/query/tree';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 构造测试用的树：根（全部）下 [标签 A, 分组（任一）[关键词 x, 关键词 y], 标签 B]。 */
function makeTree(): EditNode {
  const a = createLeaf('tag', 'A');
  const x = createLeaf('keyword', 'x');
  const y = createLeaf('keyword', 'y');
  const group = createGroup('or', [x, y]);
  const b = createLeaf('tag', 'B');
  return { id: ROOT_ID, kind: 'and', value: '', children: [a, group, b] };
}

/** 用给定子节点构造一个根节点。 */
function rootOf(...children: EditNode[]): EditNode {
  return { id: ROOT_ID, kind: 'and', value: '', children };
}

/** 树的紧凑文本表示，便于断言结构。 */
function shape(node: EditNode): string {
  if (node.children.length === 0) {
    return `${node.kind}:${node.value}`;
  }
  return `${node.kind}(${node.children.map(shape).join(',')})`;
}

/** 三个落点位置，逐个跑同一组断言。 */
const POSITIONS: readonly DropPosition[] = ['before', 'after', 'inside'];

describe('条件树：文本与序列化', () => {
  it('文本 → 条件树 → 文本 往返保持语义', () => {
    const text = 'tag:重要 + 报告';
    const root = buildRoot(parseQuery(text));
    assert.equal(shape(root), 'and(tag:重要,keyword:报告)');
    assert.equal(serializeQuery(rootToQuery(root)), text);
  });

  it('空文本得到空树，序列化回空串', () => {
    assert.equal(parseQuery('   '), null);
    const root = buildRoot(parseQuery('  '));
    assert.equal(shape(root), 'and:');
    assert.equal(rootToQuery(root), null);
    assert.equal(serializeQuery(rootToQuery(root)), '');
  });

  it('顶层分组种类被保留；顶层只有一个条件时沿用上次的根种类', () => {
    assert.equal(shape(buildRoot(parseQuery('a | b'))), 'or(keyword:a,keyword:b)');
    assert.equal(shape(buildRoot(parseQuery('a'), 'or')), 'or(keyword:a)');
    assert.equal(shape(buildRoot(parseQuery('a'))), 'and(keyword:a)');
    assert.equal(shape(buildRoot(parseQuery('-a'))), 'and(not(keyword:a))');
  });

  it('分组往返后查询语义不变，值按需加引号', () => {
    const source: QueryNode = {
      kind: 'and',
      children: [
        { kind: 'tag', value: '重要' },
        {
          kind: 'or',
          children: [
            { kind: 'keyword', value: 'a b' },
            { kind: 'not', child: { kind: 'space', value: 'x/y' } },
          ],
        },
      ],
    };
    const root = buildRoot(source);
    const text = serializeQuery(rootToQuery(root));
    assert.equal(text, 'tag:重要 + ("a b" | -space:x/y)');
    assert.deepEqual(parseQuery(text), source, '再解析得到同一棵条件树');
  });

  it('只有单个子节点的分组仍补括号，保留分组本身', () => {
    const root = rootOf(createLeaf('tag', 'A'), createGroup('or', [createLeaf('keyword', 'x')]));
    assert.equal(serializeQuery(rootToQuery(root)), 'tag:A + (x)');
  });

  it('深度超限时序列化拦下，不生成查询文本', () => {
    let node: EditNode = createLeaf('tag', 'x');
    for (let level = 0; level < 40; level += 1) {
      node = createNot(node);
    }
    assert.throws(() => serializeQuery(rootToQuery(rootOf(node))), /查询条件无效/);
  });

  it('节点数超限时序列化拦下', () => {
    const leaves = Array.from({ length: 600 }, (_unused, index) => createLeaf('tag', `t${index}`));
    assert.throws(() => serializeQuery(rootToQuery(rootOf(...leaves))), /查询条件无效/);
  });

  it('「非」缺少子条件时不能转成共享条件树', () => {
    const broken: EditNode = { id: ROOT_ID, kind: 'and', value: '', children: [] };
    const emptyNot = createNot(createLeaf('tag', 'x'));
    emptyNot.children = [];
    broken.children.push(emptyNot);
    assert.throws(() => toQueryNode(emptyNot), /缺少子条件/);
  });
});

describe('条件树：增删', () => {
  it('追加与按下标插入只在分组里生效', () => {
    const root = makeTree();
    const group = root.children[1];
    assert.equal(
      shape(appendNode(root, group.id, createLeaf('dir', 'd'))),
      'and(tag:A,or(keyword:x,keyword:y,dir:d),tag:B)',
    );
    assert.equal(
      shape(insertNode(root, group.id, 1, createLeaf('space', 's'))),
      'and(tag:A,or(keyword:x,space:s,keyword:y),tag:B)',
    );
    const leaf = root.children[0];
    const extra = createLeaf('dir', 'd');
    assert.equal(insertNode(root, leaf.id, 0, extra), root, '叶子不能容纳子节点');
    assert.equal(insertNode(root, 9999, 0, extra), root, '找不到分组');
  });

  it('按下标插入会把越界下标夹到两端', () => {
    const root = makeTree();
    const group = root.children[1];
    assert.equal(
      shape(insertNode(root, group.id, -5, createLeaf('dir', 'd'))),
      'and(tag:A,or(dir:d,keyword:x,keyword:y),tag:B)',
    );
    assert.equal(
      shape(insertNode(root, group.id, 99, createLeaf('dir', 'd'))),
      'and(tag:A,or(keyword:x,keyword:y,dir:d),tag:B)',
    );
  });

  it('按相对位置插入：分组内部、同级前后与根节点', () => {
    const root = makeTree();
    assert.equal(
      shape(insertRelative(root, ROOT_ID, 'inside', createLeaf('dir', 'd'))),
      'and(tag:A,or(keyword:x,keyword:y),tag:B,dir:d)',
    );
    assert.equal(
      shape(insertRelative(root, root.children[0].id, 'before', createLeaf('space', 's'))),
      'and(space:s,tag:A,or(keyword:x,keyword:y),tag:B)',
    );
    assert.equal(
      shape(insertRelative(root, root.children[0].id, 'after', createLeaf('space', 's'))),
      'and(tag:A,space:s,or(keyword:x,keyword:y),tag:B)',
    );
    assert.equal(
      shape(insertRelative(root, root.children[1].id, 'inside', createLeaf('space', 's'))),
      'and(tag:A,or(keyword:x,keyword:y,space:s),tag:B)',
    );
  });

  it('不能插到根节点前后，也不能插进叶子内部', () => {
    const root = makeTree();
    const leaf = createLeaf('dir', 'd');
    for (const position of ['before', 'after'] as const) {
      assert.equal(canInsertRelative(root, ROOT_ID, position), false);
      assert.equal(insertRelative(root, ROOT_ID, position, leaf), root);
    }
    assert.equal(canInsertRelative(root, root.children[0].id, 'inside'), false);
    assert.equal(insertRelative(root, root.children[0].id, 'inside', leaf), root);
    assert.equal(canInsertRelative(root, 9999, 'after'), false, '找不到目标');
  });

  it('删除返回新的根与被删节点；根节点不可删除', () => {
    const root = makeTree();
    const group = root.children[1];
    const removed = removeNode(root, group.id);
    assert.equal(shape(removed.root), 'and(tag:A,tag:B)');
    assert.equal(shape(removed.removed as EditNode), 'or(keyword:x,keyword:y)');
    assert.equal(shape(root), 'and(tag:A,or(keyword:x,keyword:y),tag:B)', '原树不变');

    const missing = removeNode(root, 9999);
    assert.equal(missing.root, root);
    assert.equal(missing.removed, null);

    const rootRemoved = removeNode(root, ROOT_ID);
    assert.equal(rootRemoved.root, root);
    assert.equal(rootRemoved.removed, null);
  });

  it('修改取值与种类不改变其他节点，也不改原树', () => {
    const root = makeTree();
    const next = updateNode(root, root.children[0].id, (node) => ({ ...node, value: 'Z' }));
    assert.equal(shape(next), 'and(tag:Z,or(keyword:x,keyword:y),tag:B)');
    assert.equal(shape(root), 'and(tag:A,or(keyword:x,keyword:y),tag:B)');

    const swapped = updateNode(root, root.children[1].id, (node) => ({ ...node, kind: 'and' }));
    assert.equal(swapped.children[1].kind, 'and');
    assert.equal(root.children[1].kind, 'or');
    assert.equal(updateNode(root, 9999, (node) => node), root, '找不到节点时原样返回');
  });
});

describe('条件树：重排', () => {
  it('同级之前、同级之后与分组内部', () => {
    const root = makeTree();
    const [a, group, b] = root.children;
    assert.equal(
      shape(moveNode(root, b.id, a.id, 'before')),
      'and(tag:B,tag:A,or(keyword:x,keyword:y))',
    );
    assert.equal(
      shape(moveNode(root, a.id, b.id, 'after')),
      'and(or(keyword:x,keyword:y),tag:B,tag:A)',
    );
    assert.equal(
      shape(moveNode(root, b.id, group.id, 'inside')),
      'and(tag:A,or(keyword:x,keyword:y,tag:B))',
    );
    assert.equal(shape(root), 'and(tag:A,or(keyword:x,keyword:y),tag:B)', '原树不变');
  });

  it('移动到根节点内部就是追加到顶层末尾', () => {
    const root = makeTree();
    assert.equal(canMoveNode(root, root.children[0].id, ROOT_ID, 'inside'), true);
    assert.equal(
      shape(moveNode(root, root.children[0].id, ROOT_ID, 'inside')),
      'and(or(keyword:x,keyword:y),tag:B,tag:A)',
    );
  });

  it('上移与下移只交换相邻兄弟，两端与找不到时原样返回', () => {
    const root = makeTree();
    const [a, , b] = root.children;
    assert.equal(canMoveUpNode(root, a.id), false);
    assert.equal(moveUpNode(root, a.id), root);
    assert.equal(canMoveDownNode(root, b.id), false);
    assert.equal(moveDownNode(root, b.id), root);

    assert.equal(shape(moveUpNode(root, b.id)), 'and(tag:A,tag:B,or(keyword:x,keyword:y))');
    assert.equal(shape(moveDownNode(root, a.id)), 'and(or(keyword:x,keyword:y),tag:A,tag:B)');
    assert.equal(moveUpNode(root, 9999), root);
  });

  it('缩进：成为前一个兄弟分组的最后一个子节点', () => {
    const root = makeTree();
    const [a, group, b] = root.children;
    assert.equal(canIndentNode(root, b.id), true);
    assert.equal(shape(indentNode(root, b.id)), 'and(tag:A,or(keyword:x,keyword:y,tag:B))');
    assert.equal(canIndentNode(root, a.id), false, '第一个兄弟前面没有分组');
    assert.equal(indentNode(root, a.id), root);
    assert.equal(canIndentNode(root, group.children[0].id), false, '前一个兄弟是叶子');
    assert.equal(indentNode(root, group.children[0].id), root);
  });

  it('提升：移动到父分组之后；父节点是根时不可提升', () => {
    const root = makeTree();
    const [a, group] = root.children;
    assert.equal(canOutdentNode(root, a.id), false);
    assert.equal(outdentNode(root, a.id), root);
    assert.equal(canOutdentNode(root, group.children[0].id), true);
    assert.equal(
      shape(outdentNode(root, group.children[0].id)),
      'and(tag:A,or(keyword:y),keyword:x,tag:B)',
    );
  });

  it('「非」里的条件整体随「非」移动与删除', () => {
    const inner = createLeaf('tag', 'C');
    const not = createNot(inner);
    const first = createLeaf('tag', 'A');
    const root = rootOf(first, not);

    assert.equal(resolveActionId(root, inner.id), not.id);
    assert.equal(resolveActionId(root, first.id), first.id);
    assert.equal(
      shape(moveNode(root, inner.id, first.id, 'before')),
      'and(not(tag:C),tag:A)',
      '移动的是整个「非」',
    );
    assert.equal(
      shape(removeNode(root, resolveActionId(root, inner.id)).root),
      'and(tag:A)',
    );
  });
});

describe('条件树：非法移动', () => {
  it('不能把分组移入自身子树', () => {
    const root = makeTree();
    const group = root.children[1];
    const [x, y] = group.children;

    for (const position of POSITIONS) {
      assert.equal(canMoveNode(root, group.id, group.id, position), false, `自己对自己：${position}`);
      assert.equal(canMoveNode(root, group.id, x.id, position), false, `直接子节点：${position}`);
      assert.equal(canMoveNode(root, group.id, y.id, position), false, `直接子节点：${position}`);
      assert.equal(moveNode(root, group.id, x.id, position), root);
    }
    assert.equal(shape(root), 'and(tag:A,or(keyword:x,keyword:y),tag:B)', '条件树保持原样');
  });

  it('不能把分组移入更深一层的自身后代', () => {
    const deep = createLeaf('keyword', 'deep');
    const inner = createGroup('and', [deep]);
    const outer = createGroup('or', [inner]);
    const root = rootOf(createLeaf('tag', 'A'), outer);

    for (const position of POSITIONS) {
      assert.equal(canMoveNode(root, outer.id, inner.id, position), false);
      assert.equal(canMoveNode(root, outer.id, deep.id, position), false);
      assert.equal(moveNode(root, outer.id, deep.id, position), root);
    }
  });

  it('不能移进叶子或「非」内部', () => {
    const root = makeTree();
    const inner = createLeaf('tag', 'C');
    const not = createNot(inner);
    const tree = rootOf(root.children[0], root.children[1], not);
    const a = tree.children[0];

    assert.equal(canMoveNode(tree, a.id, tree.children[1].children[0].id, 'inside'), false);
    assert.equal(moveNode(tree, a.id, tree.children[1].children[0].id, 'inside'), tree);
    assert.equal(canMoveNode(tree, a.id, not.id, 'inside'), false);
    assert.equal(canMoveNode(tree, a.id, inner.id, 'inside'), false, '「非」的子节点也按「非」处理');
    assert.equal(moveNode(tree, a.id, inner.id, 'inside'), tree);
  });

  it('根节点不能被移动，也没有前后位置', () => {
    const root = makeTree();
    const a = root.children[0];
    for (const position of POSITIONS) {
      assert.equal(canMoveNode(root, ROOT_ID, a.id, position), false);
      assert.equal(moveNode(root, ROOT_ID, a.id, position), root);
    }
    for (const position of ['before', 'after'] as const) {
      assert.equal(canMoveNode(root, a.id, ROOT_ID, position), false);
      assert.equal(moveNode(root, a.id, ROOT_ID, position), root);
    }
  });

  it('把节点移到自己身上、或目标不存在时原样返回', () => {
    const root = makeTree();
    const a = root.children[0];
    assert.equal(canMoveNode(root, a.id, a.id, 'after'), false);
    assert.equal(moveNode(root, a.id, a.id, 'after'), root);
    assert.equal(canMoveNode(root, a.id, 9999, 'after'), false);
    assert.equal(moveNode(root, 9999, a.id, 'after'), root);
  });

  it('移动到「非」里的条件前后时，落点按整个「非」计算', () => {
    const inner = createLeaf('tag', 'C');
    const not = createNot(inner);
    const first = createLeaf('tag', 'A');
    const root = rootOf(first, not);
    // 目标是「非」里的条件，落点解析成「非」本身；来源不同才允许。
    assert.equal(canMoveNode(root, first.id, inner.id, 'after'), true);
    assert.equal(shape(moveNode(root, first.id, inner.id, 'after')), 'and(not(tag:C),tag:A)');
    // 来源也是同一个「非」时不允许。
    assert.equal(canMoveNode(root, inner.id, inner.id, 'after'), false);
  });
});

describe('条件树：包裹与解除分组', () => {
  it('包进新的分组；根节点不可包裹', () => {
    const root = makeTree();
    const a = root.children[0];
    assert.equal(
      shape(wrapInGroup(root, a.id, 'or')),
      'and(or(tag:A),or(keyword:x,keyword:y),tag:B)',
    );
    assert.equal(
      shape(wrapInGroup(root, a.id)),
      'and(and(tag:A),or(keyword:x,keyword:y),tag:B)',
      '默认包进「全部」',
    );
    assert.equal(wrapInGroup(root, ROOT_ID, 'or'), root);
    assert.equal(wrapInGroup(root, 9999, 'or'), root);
  });

  it('加一层「非」；根节点、已是「非」或已在「非」里的节点不行', () => {
    const root = makeTree();
    const a = root.children[0];
    assert.equal(
      shape(wrapInNot(root, a.id)),
      'and(not(tag:A),or(keyword:x,keyword:y),tag:B)',
    );
    assert.equal(canNegateNode(root, ROOT_ID), false);
    assert.equal(wrapInNot(root, ROOT_ID), root);

    const inner = createLeaf('tag', 'C');
    const not = createNot(inner);
    const tree = rootOf(not);
    assert.equal(canNegateNode(tree, not.id), false, '已是「非」');
    assert.equal(canNegateNode(tree, inner.id), false, '已在「非」里');
    assert.equal(wrapInNot(tree, inner.id), tree);
  });

  it('解除分组把子节点提升到父级；叶子与根节点不可解除', () => {
    const root = makeTree();
    const [a, group] = root.children;
    assert.equal(shape(unwrapNode(root, group.id)), 'and(tag:A,keyword:x,keyword:y,tag:B)');
    assert.equal(canUnwrapNode(root, a.id), false, '叶子没有分组可解除');
    assert.equal(unwrapNode(root, a.id), root);
    assert.equal(canUnwrapNode(root, ROOT_ID), false);
    assert.equal(unwrapNode(root, ROOT_ID), root);
  });

  it('解除「非」只保留一个子节点；选中「非」里的条件时作用于整个「非」', () => {
    const leaf = createLeaf('tag', 'C');
    const single = rootOf(createNot(leaf));
    assert.equal(canUnwrapNode(single, leaf.id), true);
    assert.equal(shape(unwrapNode(single, leaf.id)), 'and(tag:C)');
    assert.deepEqual(
      promotedChildren(createNot(leaf)).map((node) => node.id),
      [leaf.id],
    );

    const root = makeTree();
    const group = root.children[1];
    const wrapped = wrapInNot(root, group.id);
    assert.equal(shape(wrapped), 'and(tag:A,not(or(keyword:x,keyword:y)),tag:B)');
    assert.equal(canUnwrapNode(wrapped, group.id), true);
    assert.equal(shape(unwrapNode(wrapped, group.id)), shape(root));
  });

  it('「非」里的多子节点分组不会就地解除：解除的是整个「非」，分组整体提升', () => {
    const innerGroup = createGroup('or', [createLeaf('keyword', 'x'), createLeaf('keyword', 'y')]);
    const direct = rootOf(createNot(innerGroup));
    const not = direct.children[0];

    // 作用对象是整个「非」，分组不会被就地拆开，因此「非」不会留下多个子节点。
    assert.equal(resolveActionId(direct, innerGroup.id), not.id);
    assert.equal(canUnwrapNode(direct, innerGroup.id), true);
    assert.equal(shape(unwrapNode(direct, innerGroup.id)), 'and(or(keyword:x,keyword:y))');

    // 「非」套「非」：内层「非」被解除后，外层「非」仍只有一个子节点。
    const nested = rootOf(createNot(createNot(innerGroup)));
    assert.equal(canUnwrapNode(nested, innerGroup.id), true);
    assert.equal(shape(unwrapNode(nested, innerGroup.id)), 'and(not(or(keyword:x,keyword:y)))');
  });
});

describe('条件树：未完成与展示', () => {
  it('未完成的条件会被找出来，空根不算未完成', () => {
    assert.deepEqual(collectIncomplete(createRoot()), []);
    const root = makeTree();
    root.children[0].value = '  ';
    const emptyGroup = createGroup('and');
    const emptyLeaf = createLeaf('keyword');
    root.children.push(emptyGroup, emptyLeaf);

    assert.deepEqual(
      collectIncomplete(root).map((node) => node.id),
      [root.children[0].id, emptyGroup.id, emptyLeaf.id],
    );
    // 叶子 A、x、y、B 与未填写的关键词共 5 个；空分组不计。
    assert.equal(countLeaves(root), 5);
  });

  it('行的先序展开与定位', () => {
    const root = makeTree();
    const rows = listRows(root);
    assert.deepEqual(
      rows.map((row) => `${row.depth}:${shape(row.node)}`),
      ['1:tag:A', '1:or(keyword:x,keyword:y)', '2:keyword:x', '2:keyword:y', '1:tag:B'],
    );
    const located = findLocation(root, rows[2].node.id);
    assert.equal(located?.parent?.id, root.children[1].id);
    assert.equal(located?.index, 0);
    assert.equal(findNode(root, 9999), null);
    assert.equal(findLocation(root, ROOT_ID)?.parent, null);
    assert.deepEqual(listRows(createRoot()), []);
  });

  it('节点文案区分叶子、分组与未填写', () => {
    assert.equal(describeNode(createLeaf('tag', '重要')), '标签：重要');
    assert.equal(describeNode(createLeaf('keyword', '  ')), '关键词（未填写）');
    assert.equal(describeNode(createNot(createLeaf('tag', 'A'))), '非');
    assert.equal(
      describeNode(createGroup('or', [createLeaf('tag', 'A'), createLeaf('tag', 'B')])),
      '任一（2 个子条件）',
    );
  });

  it('下拉框给出的字符串只接受已知种类', () => {
    assert.equal(toLeafKind('space'), 'space');
    assert.equal(toLeafKind('and'), null);
    assert.equal(toLeafKind(''), null);
    assert.equal(toGroupKind('or'), 'or');
    assert.equal(toGroupKind('not'), null);
  });
});
