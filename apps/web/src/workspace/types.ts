/**
 * 工作台展示层的类型定义。
 * 真实项目与内存示例共用这些展示类型；真实数据的来源是 `../api/project`，
 * 示例数据的来源是 `demoData.ts`，两者只在状态层汇合。
 */

import type { ProjectGroup, ProjectTag } from '../api/project';

/** 工作台模式：真实项目或内存示例。 */
export type WorkspaceMode = 'real' | 'demo';

/** 标签面板里的标签及其文件数。 */
export interface TagWithCount {
  /** 标签。 */
  tag: ProjectTag;
  /** 用到这个标签的文件数。 */
  fileCount: number;
}

/** 标签面板里的快捷组及其展开后的在用标签。 */
export interface GroupWithTags {
  /** 快捷组。 */
  group: ProjectGroup;
  /** 组内在用标签，按组内顺序。 */
  tags: ProjectTag[];
}

/** 空间树节点。 */
export interface SpaceNode {
  /** 空间路径；空串表示文件根。 */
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
  /** 原件名。 */
  name: string;
  /** 空间显示名。 */
  spaceText: string;
  /** 大小文案。 */
  sizeText: string;
  /** 业务更新时间文案。 */
  updatedText: string;
  /** 该文件上的在用标签。 */
  tags: Array<{ id: string; name: string }>;
  /** 原件是否在线；缺失原件时只显示基本信息。 */
  present: boolean;
  /** 是否可预览。 */
  previewable: boolean;
}

/** 详情面板的文件展示数据。 */
export interface DetailFile {
  /** 文件标识。 */
  id: string;
  /** 原件名。 */
  name: string;
  /** 所在空间路径。 */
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
