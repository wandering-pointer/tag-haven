<script setup lang="ts">
/** 文件列表只请求视口附近的缩略图；缩略图不可用时保留原类型图标。 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { FileRowItem } from '../types';
import FileTypeIcon from './FileTypeIcon.vue';
import { enqueueThumbnail } from '../thumbnailQueue';

const props = defineProps<{ row: FileRowItem; sample?: string; enabled: boolean; grid: boolean }>();
/** 图像和视频以外的文件不占用桌面解码队列。 */
const MEDIA = /\.(?:jpe?g|jpe|jfif|png|apng|gif|webp|avif|bmp|ico|heic|heif|tiff?|mp4|m4v|mov|mkv|avi|webm|wmv|flv|3gp|mpe?g)$/i;
const holder = ref<HTMLElement>();
const visible = ref(false);
const source = ref('');
let observer: IntersectionObserver | undefined;

onMounted(() => {
  if (!holder.value || !window.tagHaven?.thumbnail) return;
  observer = new IntersectionObserver(([entry]) => { visible.value = entry.isIntersecting; },
    { rootMargin: '160px' });
  observer.observe(holder.value);
});
onBeforeUnmount(() => observer?.disconnect());

/** 离开视口后释放图像；被替换文件的迟到响应不能写入当前行。 */
watch([visible, () => props.enabled, () => props.row.id, () => props.row.name, () => props.row.thumbnailKey] as const,
  ([near, enabled, id, name], _, cleanup) => {
    source.value = '';
    if (!near || !enabled || !MEDIA.test(name)) return;
    cleanup(enqueueThumbnail(async () => window.tagHaven?.thumbnail?.(id) ?? null,
      (url) => { if (url.startsWith('data:image/png;base64,')) source.value = url; }));
  });
</script>

<template>
  <span ref="holder" class="thumb" :class="{ 'thumb--grid': grid }">
    <img v-if="sample || source" :src="sample || source" alt="" draggable="false" @error="source = ''" />
    <FileTypeIcon v-else :file-name="row.name" :size="grid ? 'lg' : 'md'" />
  </span>
</template>

<style scoped>
.thumb { flex: none; display: grid; place-items: center; width: 36px; height: 36px; }
/* 文件名、标签换行时让出空间，短标题的剩余高度全部用于预览。 */
.thumb--grid { position: relative; flex: 1; width: 100%; min-height: 0; }
.thumb img { width: 36px; height: 36px; object-fit: contain; border-radius: 4px; pointer-events: none; }
.thumb--grid img { position: absolute; inset: 0; width: 100%; height: 100%; border-radius: 6px; }
</style>
