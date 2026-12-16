/**
 * 示例用的名称规则与查询文本拼装。
 * 文本比较键直接用共享包的 `normalizeQueryText`，不在前端另写一份；
 * 标签名的空白与控制字符规则是词典自身的名称规则，与查询比较键无关。
 */

import { normalizeQueryText } from '@tag-haven/shared';

/** 路径分段分隔符。 */
export const PATH_SEPARATOR = '/';

/** 控制字符：标签名不接受。 */
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/;

/** 换行类控制字符：在单行输入框里出现时按换行处理。 */
const LINE_BREAK_CHARACTERS = /\r\n?|\n/g;

/** 名称比较键。 */
export function normalizeText(value: string): string {
  return normalizeQueryText(value);
}

/** 校验标签名：去首尾空白后非空且不含控制字符；通过返回名称，否则返回 null。 */
export function sanitizeTagName(input: string): string | null {
  const name = input.replace(LINE_BREAK_CHARACTERS, ' ').trim();
  if (name === '' || CONTROL_CHARACTERS.test(name)) {
    return null;
  }
  return name;
}

/** 把空间路径拆成比较键分段，忽略空段。 */
export function toSpaceSegments(path: string): string[] {
  return path.split(PATH_SEPARATOR).filter((segment) => segment !== '').map(normalizeText);
}

/**
 * 判断文件所在空间是否落在目标空间内，按完整路径段比较。
 * `inclusive` 为真时含后代目录（`space:`），否则只含本目录（`dir:`）。
 */
export function isInSpace(fileSpace: string, target: string, inclusive: boolean): boolean {
  const fileSegments = toSpaceSegments(fileSpace);
  const targetSegments = toSpaceSegments(target);
  if (fileSegments.length < targetSegments.length) {
    return false;
  }
  if (!targetSegments.every((segment, index) => fileSegments[index] === segment)) {
    return false;
  }
  return inclusive || fileSegments.length === targetSegments.length;
}

/** 把值写成查询文本里的引号叶子：保留空白与运算符，转义引号与反斜线。 */
export function toQuotedLeaf(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
