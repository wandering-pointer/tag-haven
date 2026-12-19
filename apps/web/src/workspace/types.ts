/**
 * 工作台展示层的类型定义。
 * 真实项目与内存示例共用这些展示类型；真实数据的来源是 `../api/project`，
 * 示例数据的来源是 `demoData.ts`，两者只在状态层汇合。
 */

import type { ProjectGroup, ProjectTag } from '../api/project';

/** 工作台模式：真实项目或内存示例。 */
export type WorkspaceMode = 'real' | 'demo';

/** 标签面板里的预设标签及其同名文件数。 */
export interface TagWithCount {
  /** 预设标签。 */
  tag: ProjectTag;
  /** 文件标签与预设同名的文件数。 */
  fileCount: number;
}

/** 标签面板里的快捷组及其展开后的在用预设标签。 */
export interface GroupWithTags {
  /** 快捷组。 */
  group: ProjectGroup;
  /** 组内在用标签，按组内顺序。 */
  tags: ProjectTag[];
}

/** 目录树节点。 */
export interface SpaceNode {
  /** 目录路径；空串表示根目录。 */
  path: string;
  /** 目录显示名。 */
  name: string;
  /** 子目录。 */
  children: SpaceNode[];
  /** 子树内文件数，含本目录直接包含的文件。 */
  fileCount: number;
}

/** 文件列表的一行展示数据。 */
export interface FileRowItem {
  /** 文件标识。 */
  id: string;
  /** 相对文件根的完整路径；供复制路径等操作使用。 */
  relativePath: string;
  /** 原件名。 */
  name: string;
  /** 相对当前所选目录的所在目录文案；直属文件为「当前目录」，未限定目录时为完整目录。 */
  spaceText: string;
  /** 大小文案。 */
  sizeText: string;
  /** 业务更新时间文案。 */
  updatedText: string;
  /**
   * 原件缩略图刷新键：原件修改时间与大小组成，仅在原件在线时非空。
   * 原件变化后该值随之变化，界面据此重新请求缩略图；缺失原件时为空串。
   */
  thumbnailKey: string;
  /** 该文件自己的标签；id 与 name 都是标签名，不依赖预设。 */
  tags: Array<{ id: string; name: string }>;
  /** 原件是否在线；缺失原件时只显示基本信息。 */
  present: boolean;
  /** 是否可预览。 */
  previewable: boolean;
}

/** 详情面板的文件展示数据。 */
export interface DetailFile {
  /** 该文件的单条文本备注。 */
  note?: string;
  /** 文件标识。 */
  id: string;
  /** 相对文件根的完整路径。 */
  relativePath: string;
  /** 原件名。 */
  name: string;
  /** 所在目录路径。 */
  space: string;
  /** 大小文案。 */
  sizeText: string;
  /** 原件修改时间文案。 */
  modifiedText: string;
  /** 业务更新时间文案。 */
  updatedText: string;
  /** 原件是否在线。 */
  present: boolean;
  /** 是否可预览。 */
  previewable: boolean;
  /** 采集来源。 */
  source?: { title: string; url: string; capturedText: string };
}

/** 预览状态；图片预览用对象 URL 承载，切换或卸载时必须释放。 */
export type PreviewState =
  | { kind: 'none' }
  | { kind: 'loading' }
  | { kind: 'ready'; text: string; truncated: boolean }
  | { kind: 'image'; objectUrl: string; mimeType: string }
  | { kind: 'failed'; message: string };

/** 操作反馈：给用户看的一句话结果。 */
export interface Feedback {
  /** 是否成功。 */
  ok: boolean;
  /** 反馈文案。 */
  message: string;
}

/** 项目尚未初始化时展示的入口。 */
export interface InitializeForm {
  /** 项目显示名。 */
  name: string;
}
