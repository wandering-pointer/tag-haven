/**
 * 标签拖拽落点规则。
 * 从拖拽载荷解析单个标签名；只做纯计算，不读写响应式状态，
 * 供工作台组件与测试共用。
 */

import type { DragPayload } from './dragState';
import { sanitizeTagName } from './normalize';

/** 可解析为单个标签名的标签记录：预设与文件标签都只用到标识与名称。 */
export interface NamedTag {
  /** 标签标识。 */
  id: string;
  /** 标签显示名。 */
  name: string;
}

/**
 * 从拖拽载荷解析单个标签名。
 * 标签名载荷直接使用名称；预设标签载荷按标识查找；快捷组载荷与空名称返回 null。
 */
export function tagNameOfDragPayload(
  payload: DragPayload | null,
  tags: ReadonlyArray<NamedTag>,
): string | null {
  if (payload === null) {
    return null;
  }
  if (payload.kind === 'name') {
    return sanitizeTagName(payload.name);
  }
  if (payload.kind === 'tag') {
    const tag = tags.find((item) => item.id === payload.tagId);
    return tag === undefined ? null : tag.name;
  }
  return null;
}
