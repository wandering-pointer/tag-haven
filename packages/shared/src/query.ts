/**
 * 查询语言：文本查询与可视化条件树共用的节点类型、文本解析、序列化与树校验。
 * 语法与 docs/设计/索引与检索.md 的「条件树」一致：
 * 括号优先，其次是一元 `-`，再次是显式 `+` 或相邻项的隐式与，最后是 `|`。
 */

/** 查询叶子节点的类型 */
export type QueryLeafKind = 'tag' | 'keyword' | 'space' | 'dir';

/** 查询叶子节点：标签、关键词、含后代目录或精确目录 */
export interface QueryLeafNode {
  kind: QueryLeafKind;
  value: string;
}

/** 查询组合节点：全部（and）或任一（or） */
export interface QueryGroupNode {
  kind: 'and' | 'or';
  children: QueryNode[];
}

/** 查询否定节点：非 */
export interface QueryNotNode {
  kind: 'not';
  child: QueryNode;
}

/** 有序查询条件树节点 */
export type QueryNode = QueryLeafNode | QueryGroupNode | QueryNotNode;

/** 条件树允许的最大深度（根节点计为第 1 层） */
export const MAX_QUERY_DEPTH = 32;

/** 条件树允许的最大节点数（含叶子与组合节点，按引用次数计） */
export const MAX_QUERY_NODES = 512;

/** 根节点所处的深度 */
const ROOT_DEPTH = 1;

/** 查询字段前缀到叶子节点类型的映射 */
const QUERY_FIELDS: Readonly<Record<string, 'tag' | 'space' | 'dir'>> = {
  tag: 'tag',
  space: 'space',
  dir: 'dir',
};

/** 字段前缀的标识符形式，用于区分未知字段与普通含冒号的关键词 */
const IDENTIFIER_PREFIX_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

/** 空白字符判断 */
const WHITESPACE_PATTERN = /\s/;

/** 未加引号的词遇到这些字符时结束（含空白、括号、运算符与引号） */
const TOKEN_DELIMITER_PATTERN = /[\s()|+\-"]/;

/** 序列化时需要加引号的值：空白、括号、运算符、引号或反斜线 */
const QUOTE_REQUIRED_PATTERN = /[\s()|+\-"\\]/;

/** 形如字段前缀的 ASCII 关键词，序列化时加引号以免被再次当作字段 */
const FIELD_LIKE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*:/;

/** 闭合引号之后允许紧跟的字符：空白、括号或运算符 */
const QUOTED_BOUNDARY_PATTERN = /[\s()|+\-]/;

/** 引号字符串中需要反斜线转义的字符 */
const ESCAPE_REQUIRED_PATTERN = /[\\"]/g;

/** 叶子节点允许的属性 */
const LEAF_KEYS: readonly string[] = ['kind', 'value'];

/** 组合节点允许的属性 */
const GROUP_KEYS: readonly string[] = ['kind', 'children'];

/** 否定节点允许的属性 */
const NOT_KEYS: readonly string[] = ['kind', 'child'];

/** 生成带中文前缀的查询语法错误 */
function syntaxError(message: string): Error {
  return new Error(`查询语法错误：${message}`);
}

/** 生成带中文前缀的查询条件校验错误 */
function validationError(message: string): Error {
  return new Error(`查询条件无效：${message}`);
}

/** 判断字符是否为空白 */
function isWhitespace(ch: string): boolean {
  return WHITESPACE_PATTERN.test(ch);
}

/** 基于单个输入文本的递归下降解析器 */
class QueryTextParser {
  /** 当前读取位置 */
  private position = 0;

  /** 已创建的节点数，用于限制条件树规模 */
  private nodeCount = 0;

  /** 当前括号嵌套层数，用于限制文本嵌套并避免栈溢出 */
  private parenDepth = 0;

  /** 当前连续一元非的层数，用于限制递归并避免栈溢出 */
  private unaryDepth = 0;

  /** 待解析文本 */
  constructor(private readonly text: string) {}

  /** 解析整段文本；空文本返回 null，否则返回已校验的条件树 */
  parse(): QueryNode | null {
    this.skipWhitespace();
    if (this.isEnd()) return null;
    const node = this.parseOr();
    this.skipWhitespace();
    if (!this.isEnd()) {
      const ch = this.peek() ?? '';
      if (ch === ')') throw syntaxError('多余的右括号');
      throw syntaxError(`无法识别的字符「${ch}」`);
    }
    validateQuery(node);
    return node;
  }

  /** 读取当前位置的字符，到达末尾时为 undefined */
  private peek(): string | undefined {
    return this.position < this.text.length ? this.text[this.position] : undefined;
  }

  /** 判断是否已读到末尾 */
  private isEnd(): boolean {
    return this.position >= this.text.length;
  }

  /** 跳过空白 */
  private skipWhitespace(): void {
    while (!this.isEnd() && isWhitespace(this.peek() ?? '')) {
      this.position += 1;
    }
  }

  /** 创建节点并检查节点数上限 */
  private createNode(node: QueryNode): QueryNode {
    this.nodeCount += 1;
    if (this.nodeCount > MAX_QUERY_NODES) {
      throw syntaxError(`条件节点数超过上限（${MAX_QUERY_NODES}）`);
    }
    return node;
  }

  /** 创建叶子节点；空值或纯空白值视为缺少操作数 */
  private createLeaf(kind: QueryLeafKind, value: string): QueryNode {
    if (value.trim() === '') {
      const message =
        kind === 'keyword' ? '缺少操作数：关键词不能为空' : `字段「${kind}」缺少值`;
      throw syntaxError(message);
    }
    return this.createNode({ kind, value });
  }

  /** 创建组合节点；只有一个子节点时折叠为该子节点 */
  private createGroup(kind: 'and' | 'or', children: QueryNode[]): QueryNode {
    if (children.length === 1) return children[0];
    return this.createNode({ kind, children });
  }

  /** 解析 | 连接的一组各项；| 的优先级最低 */
  private parseOr(): QueryNode {
    const children: QueryNode[] = [this.parseAnd()];
    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== '|') break;
      this.position += 1;
      this.skipWhitespace();
      children.push(this.parseAnd());
    }
    return this.createGroup('or', children);
  }

  /** 解析由显式 + 或相邻项隐式连接的一组必选条件 */
  private parseAnd(): QueryNode {
    const children: QueryNode[] = [this.parseNot()];
    for (;;) {
      this.skipWhitespace();
      const ch = this.peek();
      if (ch === undefined || ch === ')' || ch === '|') break;
      if (ch === '+') {
        this.position += 1;
        this.skipWhitespace();
        if (this.isEnd()) throw syntaxError('运算符「+」缺少操作数');
      }
      children.push(this.parseNot());
    }
    return this.createGroup('and', children);
  }

  /** 解析一元非与普通项；一元 - 的优先级高于与、或 */
  private parseNot(): QueryNode {
    this.skipWhitespace();
    if (this.peek() === '-') {
      this.position += 1;
      this.skipWhitespace();
      this.unaryDepth += 1;
      if (this.unaryDepth >= MAX_QUERY_DEPTH) {
        throw syntaxError(`一元非嵌套超过上限（${MAX_QUERY_DEPTH}）`);
      }
      try {
        const child = this.parseNot();
        return this.createNode({ kind: 'not', child });
      } finally {
        this.unaryDepth -= 1;
      }
    }
    return this.parsePrimary();
  }

  /** 解析括号分组、引号关键词或未加引号的词与字段 */
  private parsePrimary(): QueryNode {
    this.skipWhitespace();
    if (this.isEnd()) throw syntaxError('缺少操作数');
    const ch = this.peek();
    if (ch === ')') throw syntaxError('缺少操作数');
    if (ch === '|' || ch === '+') throw syntaxError(`运算符「${ch}」缺少操作数`);
    if (ch === '(') {
      this.parenDepth += 1;
      if (this.parenDepth > MAX_QUERY_DEPTH) {
        throw syntaxError(`括号嵌套超过上限（${MAX_QUERY_DEPTH}）`);
      }
      this.position += 1;
      this.skipWhitespace();
      if (this.peek() === ')') throw syntaxError('括号内缺少操作数');
      const node = this.parseOr();
      this.skipWhitespace();
      if (this.peek() !== ')') throw syntaxError('括号未闭合');
      this.position += 1;
      this.parenDepth -= 1;
      return node;
    }
    if (ch === '"') {
      const value = this.parseQuoted();
      this.ensureQuotedBoundary();
      return this.createLeaf('keyword', value);
    }
    return this.parseWordOrField();
  }

  /** 解析未加引号的词；识别 tag:/space:/dir: 字段并拒绝未知字段 */
  private parseWordOrField(): QueryNode {
    const start = this.position;
    while (!this.isEnd()) {
      const ch = this.peek() ?? '';
      if (TOKEN_DELIMITER_PATTERN.test(ch)) break;
      this.position += 1;
    }
    const token = this.text.slice(start, this.position);
    if (token === '') {
      throw syntaxError(`无法识别的字符「${this.peek() ?? ''}」`);
    }
    const colonIndex = token.indexOf(':');
    if (colonIndex >= 0) {
      const prefix = token.slice(0, colonIndex);
      const fieldKind = QUERY_FIELDS[prefix];
      if (fieldKind !== undefined) {
        let value = token.slice(colonIndex + 1);
        if (value === '') {
          if (this.peek() === '"') {
            value = this.parseQuoted();
            this.ensureQuotedBoundary();
          } else {
            throw syntaxError(`字段「${prefix}」缺少值`);
          }
        } else if (this.peek() === '"') {
          throw syntaxError('字段值引号前缺少分隔符');
        }
        return this.createLeaf(fieldKind, value);
      }
      if (IDENTIFIER_PREFIX_PATTERN.test(prefix)) {
        throw syntaxError(`未知字段：${prefix}`);
      }
    }
    if (this.peek() === '"') throw syntaxError('引号前缺少分隔符');
    return this.createLeaf('keyword', token);
  }

  /** 读取以双引号包围的字符串；反斜线只转义引号与反斜线 */
  private parseQuoted(): string {
    if (this.peek() !== '"') throw syntaxError('缺少双引号');
    this.position += 1;
    let value = '';
    while (!this.isEnd()) {
      const ch = this.peek() ?? '';
      if (ch === '\\') {
        const next = this.position + 1 < this.text.length ? this.text[this.position + 1] : '';
        if (next === '"' || next === '\\') {
          value += next;
          this.position += 2;
        } else {
          value += ch;
          this.position += 1;
        }
        continue;
      }
      if (ch === '"') {
        this.position += 1;
        return value;
      }
      value += ch;
      this.position += 1;
    }
    throw syntaxError('引号未闭合');
  }

  /** 检查闭合引号后是否紧跟合法边界，拒绝 `"a"b` 这类粘连写法 */
  private ensureQuotedBoundary(): void {
    const ch = this.peek();
    if (ch === undefined || QUOTED_BOUNDARY_PATTERN.test(ch)) return;
    throw syntaxError('引号后缺少分隔符');
  }
}

/**
 * 解析查询文本为条件树。
 * 空字符串或只含空白的文本返回 null，表示浏览全部；语法错误抛出中文 Error。
 */
export function parseQuery(text: string): QueryNode | null {
  if (typeof text !== 'string') {
    throw syntaxError('查询文本必须是字符串');
  }
  return new QueryTextParser(text).parse();
}

/** 校验过程中的计数与环检测状态 */
interface ValidationState {
  /** 已访问的节点引用次数 */
  count: number;
  /** 当前递归路径上的对象，用于识别循环引用 */
  path: Set<object>;
}

/** 检查节点是否只包含允许的属性 */
function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw validationError(`条件节点包含未知属性「${key}」`);
    }
  }
}

/** 递归校验单个节点 */
function validateNode(node: unknown, depth: number, state: ValidationState): void {
  if (depth > MAX_QUERY_DEPTH) {
    throw validationError(`条件嵌套深度超过上限（${MAX_QUERY_DEPTH}）`);
  }
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    throw validationError('条件节点必须是对象');
  }
  state.count += 1;
  if (state.count > MAX_QUERY_NODES) {
    throw validationError(`条件节点数超过上限（${MAX_QUERY_NODES}）`);
  }
  if (state.path.has(node)) {
    throw validationError('条件节点存在循环引用');
  }
  state.path.add(node);
  try {
    const record = node as Record<string, unknown>;
    const kind = record.kind;
    if (kind === 'tag' || kind === 'keyword' || kind === 'space' || kind === 'dir') {
      assertAllowedKeys(record, LEAF_KEYS);
      const value = record.value;
      if (typeof value !== 'string' || value.trim() === '') {
        throw validationError(`「${kind}」条件的值必须是非空字符串`);
      }
      return;
    }
    if (kind === 'and' || kind === 'or') {
      assertAllowedKeys(record, GROUP_KEYS);
      const children = record.children;
      if (!Array.isArray(children)) {
        throw validationError(`「${kind}」条件的 children 必须是数组`);
      }
      if (children.length === 0) {
        throw validationError(`「${kind}」条件至少需要一个子条件`);
      }
      for (const child of children) {
        validateNode(child, depth + 1, state);
      }
      return;
    }
    if (kind === 'not') {
      assertAllowedKeys(record, NOT_KEYS);
      if (!('child' in record)) {
        throw validationError('「非」条件缺少子条件');
      }
      validateNode(record.child, depth + 1, state);
      return;
    }
    throw validationError(`未知的条件类型：${String(kind)}`);
  } finally {
    state.path.delete(node);
  }
}

/**
 * 校验未知值是否为合法的条件树（或 null）。
 * 只校验形状、属性、深度与节点数，不校验标签是否存在或项目归属；非法时抛出中文 Error。
 */
export function validateQuery(node: unknown): asserts node is QueryNode | null {
  if (node === null) return;
  validateNode(node, ROOT_DEPTH, { count: 0, path: new Set<object>() });
}

/** 为叶子值加双引号并转义反斜线与双引号 */
function quoteValue(value: string): string {
  return `"${value.replace(ESCAPE_REQUIRED_PATTERN, '\\$&')}"`;
}

/** 序列化叶子节点；关键词与字段值按需加引号 */
function serializeNode(node: QueryNode): string {
  switch (node.kind) {
    case 'tag':
    case 'keyword':
    case 'space':
    case 'dir': {
      const needsQuote =
        QUOTE_REQUIRED_PATTERN.test(node.value) ||
        (node.kind === 'keyword' && FIELD_LIKE_PATTERN.test(node.value));
      const text = needsQuote ? quoteValue(node.value) : node.value;
      return node.kind === 'keyword' ? text : `${node.kind}:${text}`;
    }
    case 'not': {
      const child = node.child;
      const childText = serializeNode(child);
      const needsParens = child.kind === 'and' || child.kind === 'or' || child.kind === 'not';
      return needsParens ? `-(${childText})` : `-${childText}`;
    }
    case 'and': {
      if (node.children.length === 1) return serializeNode(node.children[0]);
      const parts = node.children.map((child) => {
        const text = serializeNode(child);
        return child.kind === 'and' || child.kind === 'or' ? `(${text})` : text;
      });
      return parts.join(' + ');
    }
    case 'or': {
      if (node.children.length === 1) return serializeNode(node.children[0]);
      const parts = node.children.map((child) => {
        const text = serializeNode(child);
        return child.kind === 'or' ? `(${text})` : text;
      });
      return parts.join(' | ');
    }
    default:
      throw validationError('未知的条件类型');
  }
}

/**
 * 把条件树序列化为查询文本；null 序列化为空字符串。
 * 子节点按优先级补括号以保留分组；非法节点抛出中文 Error。
 */
export function serializeQuery(node: QueryNode | null): string {
  validateQuery(node);
  if (node === null) return '';
  return serializeNode(node);
}

/**
 * 生成查询比较键：先做 Unicode NFKC 归一化，再做不依赖地区的小写转换。
 * 不做首尾空白裁剪；标签与组名的裁剪由名称规则另行处理。
 */
export function normalizeQueryText(text: string): string {
  if (typeof text !== 'string') {
    throw new Error('待规范化的文本必须是字符串');
  }
  return text.normalize('NFKC').toLowerCase();
}
