<script setup lang="ts">
/**
 * 文件类型图标：按扩展名取统一图标，并给不同大类配不同底色。
 * 列表、网格与右侧预览共用，保证同一文件在各处图标一致。
 */
import { computed } from 'vue';
import AppIcon from '../../components/AppIcon.vue';
import { fileIconOf, fileKindLabel, fileKindOf } from '../../components/ui';

/** 尺寸档位对应的图标像素。 */
const ICON_SIZES = { sm: 14, md: 19, lg: 26 } as const;

const props = withDefaults(
  defineProps<{
    /** 文件名（含扩展名）。 */
    fileName: string;
    /** 图标容器尺寸档位。 */
    size?: 'sm' | 'md' | 'lg';
  }>(),
  { size: 'sm' },
);

/** 文件大类。 */
const kind = computed(() => fileKindOf(props.fileName));

/** 统一图标名。 */
const icon = computed(() => fileIconOf(props.fileName));

/** 实际图标像素。 */
const iconSize = computed(() => ICON_SIZES[props.size]);

/** 悬浮提示：当前界面语言下的文件类型名。 */
const label = computed(() => fileKindLabel(kind.value));
</script>

<template>
  <span
    class="file-icon"
    :class="[`file-icon--${kind}`, `file-icon--${props.size}`]"
    :title="label"
    role="img"
    :aria-label="label"
  >
    <AppIcon :name="icon" :size="iconSize" />
  </span>
</template>

<style scoped>
.file-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  border-radius: 7px;
  background: #eef1f4;
  color: #6b7885;
}

.file-icon--sm {
  width: 26px;
  height: 26px;
  border-radius: 6px;
}

.file-icon--md {
  width: 34px;
  height: 34px;
  border-radius: 8px;
}

.file-icon--lg {
  width: 48px;
  height: 48px;
  border-radius: 11px;
}

.file-icon--image {
  background: #e4f2fb;
  color: #2a7fc4;
}

.file-icon--pdf {
  background: #fdeaea;
  color: #c44545;
}

.file-icon--markdown {
  background: #e0f4f2;
  color: #0d8a8a;
}

.file-icon--doc {
  background: #e4f0fb;
  color: #2a6fb8;
}

.file-icon--sheet {
  background: #e6f5e2;
  color: #3f8a2c;
}

.file-icon--slide {
  background: #fdf0e1;
  color: #c7772c;
}

.file-icon--archive {
  background: #fbf4d6;
  color: #a3811a;
}

.file-icon--code {
  background: #ebeafc;
  color: #5b55c0;
}

.file-icon--video {
  background: #fbe8f1;
  color: #b03a7a;
}

.file-icon--audio {
  background: #f4e9fb;
  color: #8445b0;
}

.file-icon--text {
  background: #eef1f4;
  color: #5f6c78;
}

.file-icon--file {
  background: #eef1f4;
  color: #6b7885;
}
</style>
