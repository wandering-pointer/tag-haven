/**
 * 拖拽载荷。
 * 浏览器在 dragover 阶段读不到 dataTransfer 的内容，所以用模块级变量在组件之间传递，
 * 让「标签面板 → 文件行」的拖拽赋标成立。
 */

/** 拖拽载荷：单个标签或整个快捷组。 */
export type DragPayload =
  | { kind: 'tag'; tagId: string }
  | { kind: 'name'; name: string }
  | { kind: 'group'; groupId: string };

/** 当前正在拖拽的载荷；没有拖拽时为 null。 */
let currentPayload: DragPayload | null = null;

/** 记下拖拽开始时的载荷。 */
export function setDragPayload(payload: DragPayload): void {
  currentPayload = payload;
}

/** 把单个标签名作为拖拽载荷；文件标签、侧栏标签等起点共用同一写法。 */
export function startNameDrag(event: DragEvent, name: string): void {
  setDragPayload({ kind: 'name', name });
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('text/plain', name);
  }
}

/** 读取当前载荷，不清除。 */
export function getDragPayload(): DragPayload | null {
  return currentPayload;
}

/** 取出当前载荷并清除，用于 drop。 */
export function takeDragPayload(): DragPayload | null {
  const payload = currentPayload;
  currentPayload = null;
  return payload;
}

/** 清除当前载荷，用于 dragend。 */
export function clearDragPayload(): void {
  currentPayload = null;
}

/** 系统文件通过浏览器读取，内部拖动只在当前窗口保存标识。 */
export type FileDrop = { files: File[] } | { ids: string[] };
const MOVE_TYPE = 'application/x-tag-haven-move';
let moving: string[] = [];

/** 从勾选项起拖时携带整组，优先定位起拖文件。 */
export function beginMove(data: DataTransfer, id: string, selected: readonly string[]): number {
  moving = selected.includes(id) ? [id, ...selected.filter((item) => item !== id)] : [id];
  data.effectAllowed = 'move';
  data.setData(MOVE_TYPE, 'move');
  return moving.length;
}

export function endMove(): void {
  moving = [];
}

/** 拖动经过时只检查类型，避免读取受保护的文件列表。 */
export function fileEffect(data: DataTransfer | null): 'move' | 'copy' | null {
  if (data?.types.includes('Files')) return 'copy';
  return moving.length && data?.types.includes(MOVE_TYPE) ? 'move' : null;
}

/** 松手后同步取出文件，跳过浏览器提供的目录占位项。 */
export function readFileDrop(data: DataTransfer): FileDrop | null {
  const effect = fileEffect(data);
  if (effect === 'move') {
    const ids = moving;
    endMove();
    return { ids };
  }
  if (effect !== 'copy') return null;
  const entries = Array.from(data.items).filter((item) => item.kind === 'file');
  const files = Array.from(data.files).filter((_, i) => !entries[i]?.webkitGetAsEntry?.()?.isDirectory);
  return { files };
}
