/**
 * 界面层共用的纯函数与小类型：图标名、标签配色、文件类型与查询文本匹配。
 * 不依赖组件实例，方便被多个展示组件复用，也方便单独核对。
 */
import { t, type MessageKey } from '../i18n';

/** 统一图标集合的名称。 */
export type IconName =
  | 'chevron-right'
  | 'chevron-down'
  | 'chevron-left'
  | 'chevron-up'
  | 'folder'
  | 'folder-open'
  | 'folder-plus'
  | 'home'
  | 'library'
  | 'tag'
  | 'tags'
  | 'hash'
  | 'star'
  | 'grid'
  | 'list'
  | 'search'
  | 'sliders'
  | 'filter'
  | 'plus'
  | 'minus'
  | 'x'
  | 'check'
  | 'trash'
  | 'edit'
  | 'refresh'
  | 'settings'
  | 'wrench'
  | 'alert'
  | 'info'
  | 'eye'
  | 'clock'
  | 'hard-drive'
  | 'link'
  | 'inbox'
  | 'monitor'
  | 'power'
  | 'more'
  | 'arrow-left'
  | 'arrow-right'
  | 'arrow-up'
  | 'image'
  | 'file'
  | 'file-text'
  | 'file-code'
  | 'file-pdf'
  | 'file-spreadsheet'
  | 'file-archive'
  | 'video'
  | 'audio'
  | 'presentation';

/** 文件大类：用于选择统一图标与图标底色。 */
export type FileKind =
  | 'image'
  | 'pdf'
  | 'markdown'
  | 'doc'
  | 'sheet'
  | 'slide'
  | 'archive'
  | 'code'
  | 'video'
  | 'audio'
  | 'text'
  | 'file';

/** 扩展名到文件大类的对照表；未列出的扩展名归为通用文件。 */
const EXTENSION_KINDS: Readonly<Record<string, FileKind>> = {
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  jfif: 'image',
  jpe: 'image',
  avif: 'image',
  apng: 'image',
  gif: 'image',
  webp: 'image',
  bmp: 'image',
  svg: 'image',
  ico: 'image',
  pdf: 'pdf',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  doc: 'doc',
  docx: 'doc',
  rtf: 'doc',
  odt: 'doc',
  xls: 'sheet',
  xlsx: 'sheet',
  csv: 'sheet',
  ods: 'sheet',
  ppt: 'slide',
  pptx: 'slide',
  odp: 'slide',
  key: 'slide',
  zip: 'archive',
  rar: 'archive',
  '7z': 'archive',
  tar: 'archive',
  gz: 'archive',
  bz2: 'archive',
  ts: 'code',
  tsx: 'code',
  js: 'code',
  jsx: 'code',
  mjs: 'code',
  cjs: 'code',
  json: 'code',
  html: 'code',
  htm: 'code',
  css: 'code',
  scss: 'code',
  less: 'code',
  vue: 'code',
  py: 'code',
  java: 'code',
  go: 'code',
  rs: 'code',
  c: 'code',
  cpp: 'code',
  h: 'code',
  sh: 'code',
  yml: 'code',
  yaml: 'code',
  xml: 'code',
  sql: 'code',
  toml: 'code',
  mp4: 'video',
  mov: 'video',
  mkv: 'video',
  avi: 'video',
  webm: 'video',
  mp3: 'audio',
  wav: 'audio',
  flac: 'audio',
  ogg: 'audio',
  m4a: 'audio',
  txt: 'text',
  log: 'text',
};

/** 文件大类对应的统一图标。 */
export const FILE_KIND_ICONS: Readonly<Record<FileKind, IconName>> = {
  image: 'image',
  pdf: 'file-pdf',
  markdown: 'file-text',
  doc: 'file-text',
  sheet: 'file-spreadsheet',
  slide: 'presentation',
  archive: 'file-archive',
  code: 'file-code',
  video: 'video',
  audio: 'audio',
  text: 'file-text',
  file: 'file',
};

/** 文件大类对应的文案键。 */
const FILE_KIND_LABEL_KEYS: Readonly<Record<FileKind, MessageKey>> = {
  image: 'fileKind.image',
  pdf: 'fileKind.pdf',
  markdown: 'fileKind.markdown',
  doc: 'fileKind.doc',
  sheet: 'fileKind.sheet',
  slide: 'fileKind.slide',
  archive: 'fileKind.archive',
  code: 'fileKind.code',
  video: 'fileKind.video',
  audio: 'fileKind.audio',
  text: 'fileKind.text',
  file: 'fileKind.file',
};

/** 取文件大类在当前界面语言下的显示名，用作图标提示与详情展示。 */
export function fileKindLabel(kind: FileKind): string {
  return t(FILE_KIND_LABEL_KEYS[kind]);
}

/** 标签配色数量。 */
export const TAG_TONE_COUNT = 10;

/** 文件扩展名最大长度，超过时视为通用文件，避免把长后缀当类型。 */
const MAX_EXTENSION_LENGTH = 12;

/** 按文件名后缀取文件大类；没有扩展名或扩展名过长时为通用文件。 */
export function fileKindOf(fileName: string): FileKind {
  const dotIndex = fileName.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
    return 'file';
  }
  const extension = fileName.slice(dotIndex + 1).toLowerCase();
  if (extension.length > MAX_EXTENSION_LENGTH) {
    return 'file';
  }
  return EXTENSION_KINDS[extension] ?? 'file';
}

/** 取文件大类的统一图标名。 */
export function fileIconOf(fileName: string): IconName {
  return FILE_KIND_ICONS[fileKindOf(fileName)];
}

/**
 * 按标签名稳定地选一个配色序号（0 到 TAG_TONE_COUNT-1）。
 * 同名标签始终同色；大小写与首尾空白不影响配色。
 */
export function tagToneOf(name: string): number {
  let hash = 0;
  for (const char of name.trim().toLowerCase()) {
    const code = char.codePointAt(0) ?? 0;
    hash = (hash * 31 + code) >>> 0;
  }
  return hash % TAG_TONE_COUNT;
}

/** 标签配色对应的样式类名；与 TagPill 的 tone-* 规则配套。 */
export function tagToneClass(name: string): string {
  return `tone-${tagToneOf(name)}`;
}

/** 批量输入的分隔符：英文逗号、中文逗号、分号与换行。 */
const TAG_INPUT_SEPARATOR = /[,，;；\n]+/;

/** 把批量输入拆成标签名数组：去首尾空白、丢弃空项，保留原始写法。 */
export function splitTagNames(input: string): string[] {
  return input
    .split(TAG_INPUT_SEPARATOR)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/** 把绝对目录路径拆成路径段；兼容正斜线与反斜线。 */
export function pathSegmentsOf(path: string): string[] {
  return path.split(/[\\/]+/).filter((segment) => segment !== '');
}

/** 取绝对目录路径的最后一段作为显示名；根目录回退原路径。 */
export function directoryNameOf(path: string): string {
  const segments = pathSegmentsOf(path);
  return segments.length === 0 ? path : (segments[segments.length - 1] ?? path);
}
