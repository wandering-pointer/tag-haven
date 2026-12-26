<script setup lang="ts">
/**
 * 统一图标组件：全部图标来自同一套 24×24 线性路径，用 currentColor 着色。
 * 界面里不混用字符图标（▸、×、＋ 等）与第三方图标库，尺寸与线宽由 props 统一控制。
 */
import type { IconName } from './ui';

/** 图标名到路径集合的对照表；点状细节用极短路径配合圆头线帽绘制。 */
const ICON_PATHS: Readonly<Record<IconName, readonly string[]>> = {
  'chevron-right': ['M9 6l6 6-6 6'],
  'chevron-down': ['M6 9l6 6 6-6'],
  'chevron-left': ['M15 6l-6 6 6 6'],
  'chevron-up': ['M6 15l6-6 6 6'],
  folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  'folder-open': [
    'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
    'M3 10.5h18',
  ],
  'folder-plus': [
    'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
    'M12 11.5v5',
    'M9.5 14h5',
  ],
  home: ['M3 10.5 12 3l9 7.5', 'M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5'],
  library: ['M4 5h4v14H4z', 'M10 5h4v14h-4z', 'M16.5 6l3 13'],
  tag: [
    'M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z',
    'M7.5 6a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3',
  ],
  tags: [
    'M9.5 4H4v5.5l7.6 7.6a1.8 1.8 0 0 0 2.6 0l2.9-2.9a1.8 1.8 0 0 0 0-2.6z',
    'M11 20.5l7.6-7.6a1.8 1.8 0 0 0 0-2.6L15 7',
    'M7 8.2a1 1 0 1 0 0 2a1 1 0 1 0 0-2',
  ],
  hash: ['M5 9h14', 'M5 15h14', 'M10 4 8 20', 'M16 4l-2 16'],
  star: ['M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 17l-5.2 2.6 1-5.8L3.5 9.7l5.9-.9z'],
  grid: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
  list: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3.5 6h.01', 'M3.5 12h.01', 'M3.5 18h.01'],
  search: ['M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14', 'M20.5 20.5 16 16'],
  sliders: ['M4 7h9', 'M17 7h3', 'M4 17h3', 'M11 17h9', 'M15 4.5v5', 'M9 14.5v5'],
  filter: ['M3 5h18l-7 8v6l-4 2v-8z'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  x: ['M6 6l12 12', 'M18 6 6 18'],
  check: ['M5 12.5l4.5 4.5L19 6.5'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13', 'M10 11v6', 'M14 11v6'],
  edit: ['M4 20h4L19 9l-4-4L4 16z', 'M13.5 6.5l4 4'],
  refresh: [
    'M20 11a8 8 0 0 0-14.6-4.2',
    'M4 4v4h4',
    'M4 13a8 8 0 0 0 14.6 4.2',
    'M20 20v-4h-4',
  ],
  settings: [
    'M12 8.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7',
    'M10 2h4l.6 2.5 2.6 1.5 2.5-.7 2 3.4L20 10.5v3l1.7 1.8-2 3.4-2.5-.7-2.6 1.5L14 22h-4l-.6-2.5L6.8 18l-2.5.7-2-3.4L4 13.5v-3L2.3 8.7l2-3.4 2.5.7 2.6-1.5Z',
  ],
  wrench: [
    'M21.4 6.2a6 6 0 0 1-7.7 7.7l-7.1 7.2a2.6 2.6 0 0 1-3.7-3.7l7.2-7.1a6 6 0 0 1 7.7-7.7L14 6.4l3.6 3.6z',
  ],
  alert: ['M12 3.5l9.5 16.5h-19z', 'M12 9.5v4.5', 'M12 17h.01'],
  info: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18', 'M12 11v5', 'M12 8h.01'],
  eye: [
    'M2.5 12S6.5 5.5 12 5.5 21.5 12 21.5 12 17.5 18.5 12 18.5 2.5 12 2.5 12z',
    'M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6',
  ],
  clock: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18', 'M12 7.5V12l3 2'],
  'hard-drive': ['M4 4h16v16H4z', 'M4 13h16', 'M7 16.5h.01', 'M10.5 16.5h.01'],
  link: [
    'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.3 1.3',
    'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.3-1.3',
  ],
  inbox: ['M22 12h-6l-2 3h-4l-2-3H2', 'M5.5 5h13L22 12v7H2v-7z'],
  monitor: ['M3 4h18v12H3z', 'M8 20h8', 'M12 16v4'],
  power: ['M12 3v9', 'M6.3 6.8a8 8 0 1 0 11.4 0'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  'arrow-left': ['M19 12H5', 'M11 6l-6 6 6 6'],
  'arrow-right': ['M5 12h14', 'M13 6l6 6-6 6'],
  'arrow-up': ['M12 19V5', 'M6 11l6-6 6 6'],
  image: ['M4 5h16v14H4z', 'M4 16l5-5 4 4 3-3 4 4', 'M9 8.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3'],
  file: ['M6 3h8l5 5v13H6z', 'M14 3v5h5'],
  'file-text': ['M6 3h8l5 5v13H6z', 'M14 3v5h5', 'M9 13h7', 'M9 17h7', 'M9 9h3'],
  'file-code': ['M6 3h8l5 5v13H6z', 'M14 3v5h5', 'M10.5 13l-2 2 2 2', 'M14.5 13l2 2-2 2'],
  'file-pdf': ['M6 3h8l5 5v13H6z', 'M14 3v5h5', 'M9 13h6', 'M9 16h4'],
  'file-spreadsheet': ['M6 3h8l5 5v13H6z', 'M14 3v5h5', 'M9 12.5h6v5H9z', 'M9 15h6', 'M12 12.5v5'],
  'file-archive': ['M6 3h8l5 5v13H6z', 'M14 3v5h5', 'M10.5 8v2', 'M12.5 11v2', 'M10.5 14v2'],
  video: ['M3 6h13v12H3z', 'M16 10l5-3v10l-5-3z'],
  audio: [
    'M9 18V5l11-2v13',
    'M9 18a3 3 0 1 1-3-3a3 3 0 0 1 3 3z',
    'M20 16a3 3 0 1 1-3-3a3 3 0 0 1 3 3z',
  ],
  presentation: ['M4 4h16v11H4z', 'M8 20h8', 'M12 15v5'],
};

const props = withDefaults(
  defineProps<{
    /** 图标名。 */
    name: IconName;
    /** 边长（像素）。 */
    size?: number;
    /** 线宽。 */
    strokeWidth?: number;
  }>(),
  { size: 16, strokeWidth: 1.8 },
);
</script>

<template>
  <svg
    class="app-icon"
    :width="props.size"
    :height="props.size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    :stroke-width="props.strokeWidth"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path v-for="(path, index) in ICON_PATHS[props.name]" :key="index" :d="path" />
  </svg>
</template>

<style scoped>
.app-icon {
  display: inline-block;
  flex: none;
  vertical-align: middle;
}
</style>
