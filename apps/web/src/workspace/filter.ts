/**
 * 内存示例的查询求值。
 * 条件树来自共享包的 `parseQuery`，这里只按设计语义在内存里求值，用来演示筛选；
 * 真实检索由后端在项目范围内执行，本文件不复制后端的分页、索引与权限逻辑。
 */

import { parseQuery, type QueryNode } from '@tag-haven/shared';
import { isInSpace, normalizeText } from './normalize';
import type { ProjectTag, PublicFile } from '../api/project';

/** 查询求值结果。 */
export interface FilterResult {
  /** 命中文件标识；空查询时是全部文件。 */
  ids: Set<string>;
  /** 解析失败时的中文原因；成功时为 null。 */
  error: string | null;
}

/** 求值所需的只读数据。 */
export interface FilterContext {
  /** 全部文件，按列表顺序排列。 */
  files: PublicFile[];
  /** 全部标签，含停用项，用于解析标签名。 */
  tags: ProjectTag[];
}

/** 判断条件树节点是否命中某个文件。 */
function matchesNode(node: QueryNode, file: PublicFile, context: FilterContext): boolean {
  switch (node.kind) {
    case 'tag':
      return matchesTag(node.value, file, context.tags);
    case 'keyword':
      return matchesKeyword(node.value, file);
    case 'space':
      return isInSpace(spaceOf(file), node.value, true);
    case 'dir':
      return isInSpace(spaceOf(file), node.value, false);
    case 'not':
      return !matchesNode(node.child, file, context);
    case 'and':
      return node.children.every((child) => matchesNode(child, file, context));
    case 'or':
      return node.children.some((child) => matchesNode(child, file, context));
  }
}

/** 取文件所在空间（相对目录）；根层文件是空串。 */
function spaceOf(file: PublicFile): string {
  const index = file.relativePath.lastIndexOf('/');
  return index === -1 ? '' : file.relativePath.slice(0, index);
}

/** 标签叶子：按名称比较键精确解析为在用标签，未知或停用名称命中空集。 */
function matchesTag(value: string, file: PublicFile, tags: ProjectTag[]): boolean {
  const target = normalizeText(value);
  const hit = tags.find((tag) => !tag.retired && normalizeText(tag.name) === target);
  return hit !== undefined && file.tagIds.includes(hit.id);
}

/** 关键词叶子：在文件名、相对目录或网页标题任一字段做规范化连续子串匹配，不跨字段拼接。 */
function matchesKeyword(value: string, file: PublicFile): boolean {
  const target = normalizeText(value);
  if (target === '') {
    return false;
  }
  const name = file.relativePath.slice(file.relativePath.lastIndexOf('/') + 1);
  const fields = [name, spaceOf(file), file.source?.title ?? ''];
  return fields.some((field) => normalizeText(field).includes(target));
}

/**
 * 按查询文本筛出文件标识。
 * 空查询浏览全部；解析失败时不降级成全选，结果为空并给出原因，由界面提示修正查询。
 */
export function filterFileIds(queryText: string, context: FilterContext): FilterResult {
  let tree: QueryNode | null;
  try {
    tree = parseQuery(queryText);
  } catch (err) {
    return { ids: new Set<string>(), error: toErrorMessage(err) };
  }
  if (tree === null) {
    return { ids: new Set(context.files.map((file) => file.fileId)), error: null };
  }
  const ids = new Set(
    context.files.filter((file) => matchesNode(tree, file, context)).map((file) => file.fileId),
  );
  return { ids, error: null };
}

/** 把捕获到的异常转成给用户看的中文原因。 */
function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
