import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_QUERY_DEPTH,
  MAX_QUERY_NODES,
  normalizeQueryText,
  parseQuery,
  serializeQuery,
  validateQuery,
  type QueryNode,
} from '../src/query.js';
import { parseQuery as rootParseQuery, serializeQuery as rootSerializeQuery } from '../src/index.js';

/** 断言调用抛出带中文提示的 Error，并返回错误信息 */
function expectError(fn: () => unknown, pattern?: RegExp): Error {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, '应抛出 Error');
  assert.match(caught.message, /[\u4e00-\u9fff]/, '错误信息应包含中文');
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

describe('查询语言：解析空查询', () => {
  it('空字符串与纯空白返回 null', () => {
    assert.equal(parseQuery(''), null);
    assert.equal(parseQuery('   '), null);
    assert.equal(parseQuery('\t\n\r '), null);
  });

  it('null 条件树序列化为空字符串', () => {
    assert.equal(serializeQuery(null), '');
    assert.doesNotThrow(() => validateQuery(null));
  });

  it('根入口导出解析与序列化函数', () => {
    assert.equal(rootSerializeQuery(rootParseQuery('报告')), '报告');
  });
});

describe('查询语言：叶子节点', () => {
  it('解析关键词与三种字段', () => {
    assert.deepEqual(parseQuery('报告'), { kind: 'keyword', value: '报告' });
    assert.deepEqual(parseQuery('tag:重要'), { kind: 'tag', value: '重要' });
    assert.deepEqual(parseQuery('space:工作/项目'), { kind: 'space', value: '工作/项目' });
    assert.deepEqual(parseQuery('dir:a/b'), { kind: 'dir', value: 'a/b' });
    assert.deepEqual(parseQuery('tag:important'), { kind: 'tag', value: 'important' });
  });

  it('字段值可用双引号保留空白和运算符', () => {
    assert.deepEqual(parseQuery('tag:"重要 文件"'), { kind: 'tag', value: '重要 文件' });
    assert.deepEqual(parseQuery('space:"a (b) | c"'), { kind: 'space', value: 'a (b) | c' });
    assert.deepEqual(parseQuery('dir:"x+y-z"'), { kind: 'dir', value: 'x+y-z' });
    assert.deepEqual(parseQuery('tag:"a:b:c"'), { kind: 'tag', value: 'a:b:c' });
  });

  it('引号内反斜线只转义引号与反斜线', () => {
    assert.deepEqual(parseQuery(String.raw`"a\"b"`), { kind: 'keyword', value: 'a"b' });
    assert.deepEqual(parseQuery(String.raw`"a\\b"`), { kind: 'keyword', value: String.raw`a\b` });
    assert.deepEqual(parseQuery(String.raw`"a\nb"`), { kind: 'keyword', value: String.raw`a\nb` });
    assert.deepEqual(parseQuery(String.raw`tag:"a\  b"`), { kind: 'tag', value: String.raw`a\  b` });
  });

  it('不加引号的值保留原始字符，不规范化', () => {
    assert.deepEqual(parseQuery('tag:ＡＢＣ'), { kind: 'tag', value: 'ＡＢＣ' });
    assert.deepEqual(parseQuery('报告'), { kind: 'keyword', value: '报告' });
    assert.deepEqual(parseQuery('a/b\\c'), { kind: 'keyword', value: 'a/b\\c' });
    assert.deepEqual(parseQuery('"a:b"'), { kind: 'keyword', value: 'a:b' });
    assert.deepEqual(parseQuery('报告:x'), { kind: 'keyword', value: '报告:x' });
  });

  it('括号内单个条件折叠为条件本身', () => {
    assert.deepEqual(parseQuery('(报告)'), { kind: 'keyword', value: '报告' });
    assert.deepEqual(parseQuery('((tag:重要))'), { kind: 'tag', value: '重要' });
  });
});

describe('查询语言：组合与优先级', () => {
  it('显式 + 与相邻词都是隐式与', () => {
    const expected: QueryNode = {
      kind: 'and',
      children: [
        { kind: 'tag', value: '重要' },
        { kind: 'keyword', value: '报告' },
      ],
    };
    assert.deepEqual(parseQuery('tag:重要 + 报告'), expected);
    assert.deepEqual(parseQuery('tag:重要 报告'), expected);
    assert.deepEqual(parseQuery('  tag:重要   报告  '), expected);
  });

  it('| 的优先级低于隐式与', () => {
    assert.deepEqual(parseQuery('a | b c'), {
      kind: 'or',
      children: [
        { kind: 'keyword', value: 'a' },
        {
          kind: 'and',
          children: [
            { kind: 'keyword', value: 'b' },
            { kind: 'keyword', value: 'c' },
          ],
        },
      ],
    });
    assert.deepEqual(parseQuery('a b | c d | e'), {
      kind: 'or',
      children: [
        { kind: 'and', children: [{ kind: 'keyword', value: 'a' }, { kind: 'keyword', value: 'b' }] },
        { kind: 'and', children: [{ kind: 'keyword', value: 'c' }, { kind: 'keyword', value: 'd' }] },
        { kind: 'keyword', value: 'e' },
      ],
    });
  });

  it('一元 - 优先于与、或，可连续使用', () => {
    assert.deepEqual(parseQuery('-a b'), {
      kind: 'and',
      children: [
        { kind: 'not', child: { kind: 'keyword', value: 'a' } },
        { kind: 'keyword', value: 'b' },
      ],
    });
    assert.deepEqual(parseQuery('-a | b'), {
      kind: 'or',
      children: [
        { kind: 'not', child: { kind: 'keyword', value: 'a' } },
        { kind: 'keyword', value: 'b' },
      ],
    });
    assert.deepEqual(parseQuery('--a'), {
      kind: 'not',
      child: { kind: 'not', child: { kind: 'keyword', value: 'a' } },
    });
    assert.deepEqual(parseQuery('-a -b'), {
      kind: 'and',
      children: [
        { kind: 'not', child: { kind: 'keyword', value: 'a' } },
        { kind: 'not', child: { kind: 'keyword', value: 'b' } },
      ],
    });
    assert.deepEqual(parseQuery('-tag:重要'), {
      kind: 'not',
      child: { kind: 'tag', value: '重要' },
    });
  });

  it('括号优先并保留嵌套分组', () => {
    assert.deepEqual(parseQuery('-(a | b)'), {
      kind: 'not',
      child: {
        kind: 'or',
        children: [
          { kind: 'keyword', value: 'a' },
          { kind: 'keyword', value: 'b' },
        ],
      },
    });
    assert.deepEqual(parseQuery('(a | b) c'), {
      kind: 'and',
      children: [
        {
          kind: 'or',
          children: [
            { kind: 'keyword', value: 'a' },
            { kind: 'keyword', value: 'b' },
          ],
        },
        { kind: 'keyword', value: 'c' },
      ],
    });
    assert.deepEqual(parseQuery('a | (b | c)'), {
      kind: 'or',
      children: [
        { kind: 'keyword', value: 'a' },
        {
          kind: 'or',
          children: [
            { kind: 'keyword', value: 'b' },
            { kind: 'keyword', value: 'c' },
          ],
        },
      ],
    });
  });

  it('运算符相邻书写等价于带空白', () => {
    assert.deepEqual(parseQuery('a+b'), parseQuery('a + b'));
    assert.deepEqual(parseQuery('a|b'), parseQuery('a | b'));
    assert.deepEqual(parseQuery('-(a)'), parseQuery('-a'));
  });

  it('设计示例 tag:重要 + 报告 的解析结果', () => {
    assert.deepEqual(parseQuery('tag:重要 + 报告'), {
      kind: 'and',
      children: [
        { kind: 'tag', value: '重要' },
        { kind: 'keyword', value: '报告' },
      ],
    });
  });
});

describe('查询语言：语法错误', () => {
  it('拒绝缺少操作数的运算符', () => {
    for (const text of ['| a', 'a |', 'a | | b', '+ a', 'a +', 'a + + b', '-', 'a -', '- | a', 'a | + b']) {
      expectError(() => parseQuery(text), /^查询语法错误：/);
    }
  });

  it('拒绝空括号与未闭合括号', () => {
    for (const text of ['()', '(   )', 'a | ()', '(', '(a', 'a (b', '(a | )', '(a) |', 'a -()']) {
      expectError(() => parseQuery(text), /^查询语法错误：/);
    }
  });

  it('拒绝多余右括号', () => {
    for (const text of [')', 'a)', '(a))', 'a | b)']) {
      expectError(() => parseQuery(text), /^查询语法错误：/);
    }
  });

  it('拒绝未知字段与大小写不符的字段', () => {
    for (const text of ['foo:bar', 'tagx:a', 'TAG:a', 'Tag:"a"', 'https://example.com', 'a foo:b', 'a:b']) {
      expectError(() => parseQuery(text), /未知字段/);
    }
  });

  it('拒绝字段缺少值或字段与引号之间夹空白', () => {
    for (const text of ['tag:', 'space:', 'dir:', 'tag: + a', 'tag: "a"', 'space: | a', 'tag: )']) {
      expectError(() => parseQuery(text), /缺少/);
    }
  });

  it('拒绝空引号值与纯空白值', () => {
    for (const text of ['""', '"   "', 'tag:""', 'space:"  "', 'a | ""', '-""']) {
      expectError(() => parseQuery(text), /缺少操作数|缺少值/);
    }
  });

  it('拒绝未闭合引号', () => {
    for (const text of ['"abc', 'tag:"abc', 'a | "b', '"a\\"', 'dir:"x']) {
      expectError(() => parseQuery(text), /^查询语法错误：/);
    }
  });

  it('拒绝引号粘连与字段值内嵌引号', () => {
    for (const text of ['"a"b', 'a"b"', 'tag:"a"b', 'tag:a"b"', 'tag:a"b', 'space:"x""y"']) {
      expectError(() => parseQuery(text), /引号/);
    }
  });

  it('拒绝非法输入类型', () => {
    expectError(() => parseQuery(123 as unknown as string), /字符串/);
    expectError(() => parseQuery(null as unknown as string), /字符串/);
  });

  it('错误不会降级为空查询或部分结果', () => {
    assert.throws(() => parseQuery('tag:重要 + '));
    assert.throws(() => parseQuery('foo:bar'));
  });
});

describe('查询语言：序列化', () => {
  it('按层级补括号并保留分组', () => {
    const cases: Array<[QueryNode, string]> = [
      [{ kind: 'keyword', value: '报告' }, '报告'],
      [{ kind: 'tag', value: '重要' }, 'tag:重要'],
      [{ kind: 'space', value: '工作/项目' }, 'space:工作/项目'],
      [{ kind: 'dir', value: 'a/b' }, 'dir:a/b'],
      [
        {
          kind: 'and',
          children: [
            { kind: 'tag', value: '重要' },
            { kind: 'keyword', value: '报告' },
          ],
        },
        'tag:重要 + 报告',
      ],
      [
        {
          kind: 'or',
          children: [
            { kind: 'keyword', value: 'a' },
            {
              kind: 'and',
              children: [
                { kind: 'keyword', value: 'b' },
                { kind: 'keyword', value: 'c' },
              ],
            },
          ],
        },
        'a | b + c',
      ],
      [
        {
          kind: 'and',
          children: [
            {
              kind: 'or',
              children: [
                { kind: 'keyword', value: 'a' },
                { kind: 'keyword', value: 'b' },
              ],
            },
            { kind: 'keyword', value: 'c' },
          ],
        },
        '(a | b) + c',
      ],
      [
        {
          kind: 'not',
          child: {
            kind: 'or',
            children: [
              { kind: 'keyword', value: 'a' },
              { kind: 'keyword', value: 'b' },
            ],
          },
        },
        '-(a | b)',
      ],
      [
        {
          kind: 'not',
          child: { kind: 'not', child: { kind: 'keyword', value: 'a' } },
        },
        '-(-a)',
      ],
      [
        {
          kind: 'and',
          children: [
            { kind: 'not', child: { kind: 'keyword', value: 'a' } },
            { kind: 'keyword', value: 'b' },
          ],
        },
        '-a + b',
      ],
    ];
    for (const [node, expected] of cases) {
      assert.equal(serializeQuery(node), expected);
    }
  });

  it('为含空白、运算符、引号、反斜线的值加引号转义', () => {
    assert.equal(serializeQuery({ kind: 'keyword', value: 'a b' }), '"a b"');
    assert.equal(serializeQuery({ kind: 'keyword', value: '-a' }), '"-a"');
    assert.equal(serializeQuery({ kind: 'keyword', value: 'a|b' }), '"a|b"');
    assert.equal(serializeQuery({ kind: 'keyword', value: 'a+b' }), '"a+b"');
    assert.equal(serializeQuery({ kind: 'keyword', value: 'a(b)' }), '"a(b)"');
    assert.equal(serializeQuery({ kind: 'keyword', value: 'a"b' }), '"a\\"b"');
    assert.equal(serializeQuery({ kind: 'keyword', value: 'a\\b' }), '"a\\\\b"');
    assert.equal(serializeQuery({ kind: 'keyword', value: 'tag:x' }), '"tag:x"');
    assert.equal(serializeQuery({ kind: 'keyword', value: 'foo:' }), '"foo:"');
    assert.equal(serializeQuery({ kind: 'tag', value: '重要 文件' }), 'tag:"重要 文件"');
    assert.equal(serializeQuery({ kind: 'space', value: 'a|b' }), 'space:"a|b"');
    assert.equal(serializeQuery({ kind: 'dir', value: 'a"b' }), 'dir:"a\\"b"');
    assert.equal(serializeQuery({ kind: 'keyword', value: 'a/b' }), 'a/b');
    assert.equal(serializeQuery({ kind: 'keyword', value: '报告:x' }), '报告:x');
    assert.equal(serializeQuery({ kind: 'tag', value: 'a:b' }), 'tag:a:b');
    assert.equal(serializeQuery({ kind: 'keyword', value: 'a:b' }), '"a:b"');
  });

  it('单子节点组合序列化为子节点', () => {
    assert.equal(
      serializeQuery({ kind: 'and', children: [{ kind: 'keyword', value: 'a' }] }),
      'a',
    );
    assert.equal(
      serializeQuery({ kind: 'or', children: [{ kind: 'keyword', value: 'a' }] }),
      'a',
    );
  });

  it('拒绝非法条件树', () => {
    expectError(() => serializeQuery('a' as unknown as QueryNode), /查询条件无效：/);
    expectError(
      () => serializeQuery({ kind: 'keyword', value: '' } as QueryNode),
      /查询条件无效：/,
    );
  });
});

describe('查询语言：往返', () => {
  const samples = [
    '报告',
    'tag:重要 + 报告',
    'tag:重要 报告 | dir:"a b" -space:"x|y"',
    String.raw`-("a\"b" | "a\\b") tag:"重要 文件"`,
    'a | b + c | -(d + e)',
    '(((tag:重要)))',
    '--a',
    'tag:"tag:x" + "tag:y"',
    String.raw`"a\nb"`,
    'space:"a b/c" | dir:"x(y)"',
    'a+b|c-d',
  ];

  it('解析 → 序列化 → 解析 保持同一条件树', () => {
    for (const text of samples) {
      const once = parseQuery(text);
      assert.notEqual(once, null, text);
      const serialized = serializeQuery(once);
      const twice = parseQuery(serialized);
      assert.deepEqual(twice, once, text);
    }
  });

  it('序列化结果再次序列化保持稳定', () => {
    for (const text of samples) {
      const first = serializeQuery(parseQuery(text));
      const second = serializeQuery(parseQuery(first));
      assert.equal(second, first, text);
      assert.equal(first, serializeQuery(parseQuery(first)));
    }
  });

  it('完整条件树（含单子分组）往返保持一致或折叠', () => {
    const tree: QueryNode = {
      kind: 'and',
      children: [
        { kind: 'tag', value: '重要' },
        {
          kind: 'or',
          children: [
            { kind: 'keyword', value: '报告' },
            { kind: 'dir', value: '工作 项目' },
          ],
        },
        { kind: 'not', child: { kind: 'not', child: { kind: 'space', value: '归档' } } },
      ],
    };
    assert.deepEqual(parseQuery(serializeQuery(tree)), tree);
    const single: QueryNode = {
      kind: 'or',
      children: [{ kind: 'and', children: [{ kind: 'tag', value: 'a' }] }],
    };
    assert.deepEqual(parseQuery(serializeQuery(single)), { kind: 'tag', value: 'a' });
  });
});

describe('查询语言：校验与复杂度上限', () => {
  it('接受合法树并拒绝 null 以外的原始值', () => {
    assert.doesNotThrow(() => validateQuery({ kind: 'not', child: { kind: 'tag', value: 'a' } }));
    for (const value of [undefined, 'a', 1, true, [], [null], {}]) {
      expectError(() => validateQuery(value), /查询条件无效：/);
    }
  });

  it('拒绝未知类型、未知属性与缺失字段', () => {
    const invalid: unknown[] = [
      { kind: 'unknown', value: 'a' },
      { kind: 'tag', value: 'a', extra: true },
      { kind: 'keyword' },
      { kind: 'keyword', value: 1 },
      { kind: 'keyword', value: '   ' },
      { kind: 'and' },
      { kind: 'and', children: 'a' },
      { kind: 'and', children: [] },
      { kind: 'and', children: [null] },
      { kind: 'or', children: [undefined] },
      { kind: 'or', children: [{ kind: 'keyword', value: 'a' }], extra: 1 },
      { kind: 'not' },
      { kind: 'not', child: null },
      { kind: 'not', child: { kind: 'keyword', value: 'a' }, extra: 1 },
    ];
    for (const value of invalid) {
      expectError(() => validateQuery(value), /查询条件无效：/);
    }
  });

  it('拒绝循环引用', () => {
    const node: { kind: 'not'; child?: unknown } = { kind: 'not' };
    node.child = node;
    expectError(() => validateQuery(node), /循环引用|上限/);
  });

  it('深度上限接受 ' + MAX_QUERY_DEPTH + ' 层，拒绝更深', () => {
    let ok: QueryNode = { kind: 'keyword', value: 'a' };
    for (let i = 1; i < MAX_QUERY_DEPTH; i += 1) {
      ok = { kind: 'not', child: ok };
    }
    assert.doesNotThrow(() => validateQuery(ok));
    assert.throws(() => validateQuery({ kind: 'not', child: ok }));

    let parsed = 'a';
    for (let i = 1; i < MAX_QUERY_DEPTH; i += 1) parsed = `-${parsed}`;
    assert.doesNotThrow(() => parseQuery(parsed));
    expectError(() => parseQuery(`-${parsed}`), /上限/);
  });

  it('文本括号与一元非嵌套受深度上限限制', () => {
    const nestedParens = `${'('.repeat(MAX_QUERY_DEPTH)}a${')'.repeat(MAX_QUERY_DEPTH)}`;
    assert.deepEqual(parseQuery(nestedParens), { kind: 'keyword', value: 'a' });
    expectError(
      () => parseQuery(`(${nestedParens})`),
      /上限/,
    );
    const unary = `${'-'.repeat(MAX_QUERY_DEPTH - 1)}a`;
    assert.doesNotThrow(() => parseQuery(unary));
    expectError(() => parseQuery(`-${unary}`), /上限/);
  });

  it('文本解析拒绝超过节点上限', () => {
    const leaves = Array.from({ length: MAX_QUERY_NODES - 1 }, (_, i) => `k${i}`);
    const fits = leaves.join(' ');
    const parsed = parseQuery(fits);
    assert.notEqual(parsed, null);
    assert.equal(parsed?.kind, 'and');
    expectError(() => parseQuery([...leaves, 'extra'].join(' ')), /上限/);
    const orTerms = leaves.join(' | ');
    assert.doesNotThrow(() => parseQuery(orTerms));
    expectError(() => parseQuery([...leaves, 'extra'].join(' | ')), /上限/);
  });

  it('文本解析对组合节点计数', () => {
    const words = (count: number) => Array.from({ length: count }, (_, i) => `k${i}`).join(' ');
    const single = parseQuery(words(MAX_QUERY_NODES - 1));
    assert.equal(serializeQuery(single), words(MAX_QUERY_NODES - 1).replace(/ /g, ' + '));
    expectError(() => parseQuery(words(MAX_QUERY_NODES)), /上限/);
  });

  it('validateQuery 拒绝超过节点总数上限', () => {
    const leaves = Array.from({ length: MAX_QUERY_NODES - 1 }, (_, i) => ({
      kind: 'keyword' as const,
      value: `k${i}`,
    }));
    assert.doesNotThrow(() => validateQuery({ kind: 'and', children: leaves }));
    expectError(
      () => validateQuery({ kind: 'and', children: [...leaves, { kind: 'keyword', value: 'x' }] }),
      /上限/,
    );
  });
});

describe('查询语言：规范化', () => {
  it('先做 NFKC 再转小写', () => {
    assert.equal(normalizeQueryText('ＡＢＣ'), 'abc');
    assert.equal(normalizeQueryText('Straße'), 'straße');
    assert.equal(normalizeQueryText('İ'), 'i\u0307');
    assert.equal(normalizeQueryText('㍿'), '株式会社');
    assert.equal(normalizeQueryText('报告 Report'), '报告 report');
  });

  it('不裁剪空白', () => {
    assert.equal(normalizeQueryText('  A b '), '  a b ');
    assert.equal(normalizeQueryText(''), '');
  });

  it('非字符串输入抛出中文错误', () => {
    expectError(() => normalizeQueryText(null as unknown as string), /字符串/);
  });
});
