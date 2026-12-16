<script setup lang="ts">
/**
 * 详情与预览：展示一个文件的身份、位置、时间、标签与纯文本预览。
 * 预览文本按原样展示，不解析、不执行，也不当作可检索内容。
 */
import { computed } from 'vue';
import { ROOT_SPACE_PATH, ROOT_SPACE_TEXT } from '../constants';
import type { ProjectTag } from '../../api/project';
import type { DetailFile, PreviewState } from '../types';

const props = defineProps<{
  /** 正在展示的文件。 */
  file: DetailFile | null;
  /** 文件上的在用标签。 */
  tags: ProjectTag[];
  /** 预览状态。 */
  preview: PreviewState;
}>();

const emit = defineEmits<{
  /** 解除一个标签。 */
  removeTag: [tagId: string];
}>();

/** 文件所在空间的显示名。 */
const spaceText = computed(() =>
  props.file && props.file.space !== ROOT_SPACE_PATH ? props.file.space : ROOT_SPACE_TEXT,
);

/** 详情行。 */
const details = computed(() => {
  const file = props.file;
  if (!file) {
    return [];
  }
  const rows = [
    { label: '空间', value: spaceText.value },
    { label: '大小', value: file.sizeText },
    { label: '原件修改时间', value: file.modifiedText },
    { label: '业务更新时间', value: file.updatedText },
    { label: '文件标识', value: file.id },
    { label: '原件', value: file.present ? '在线' : '缺失（只显示元数据）' },
  ];
  if (file.source) {
    rows.push({ label: '采集标题', value: file.source.title });
    rows.push({ label: '采集地址', value: file.source.url });
    rows.push({ label: '采集时间', value: file.source.capturedText });
  }
  return rows;
});
</script>

<template>
  <section class="detail" aria-label="详情与预览">
    <h2 class="detail__title">详情与预览</h2>
    <p v-if="!file" class="detail__empty">选中一个文件查看详情。</p>

    <template v-else>
      <h3 class="detail__name">{{ file.name }}</h3>

      <dl class="detail__list">
        <div v-for="item in details" :key="item.label" class="detail__pair">
          <dt>{{ item.label }}</dt>
          <dd>{{ item.value }}</dd>
        </div>
      </dl>

      <div class="detail__tags">
        <h3 class="detail__subtitle">标签</h3>
        <ul v-if="tags.length" class="detail__tag-list">
          <li v-for="tag in tags" :key="tag.id" class="detail__tag">
            <span class="detail__tag-name">{{ tag.name }}</span>
            <button
              type="button"
              class="detail__tag-remove"
              :aria-label="`解除「${tag.name}」`"
              @click="emit('removeTag', tag.id)"
            >
              ×
            </button>
          </li>
        </ul>
        <p v-else class="detail__empty">这个文件还没有标签。</p>
      </div>

      <div class="detail__preview">
        <h3 class="detail__subtitle">预览</h3>
        <p v-if="preview.kind === 'loading'" class="detail__empty">正在读取预览…</p>
        <p v-else-if="preview.kind === 'failed'" class="detail__empty">{{ preview.message }}</p>
        <template v-else-if="preview.kind === 'ready'">
          <pre class="detail__preview-text">{{ preview.text }}</pre>
          <p v-if="preview.truncated" class="detail__empty">内容较长，只显示开头部分。</p>
        </template>
        <figure v-else-if="preview.kind === 'image'" class="detail__preview-image">
          <img :src="preview.objectUrl" :alt="`「${file.name}」的图片预览`" />
          <figcaption class="detail__empty">{{ preview.mimeType }}</figcaption>
        </figure>
        <p v-else class="detail__empty">选中一个文件后显示预览。</p>
      </div>
    </template>
  </section>
</template>

<style scoped>
.detail__title {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted);
}

.detail__name {
  margin: 0 0 12px;
  font-size: 15px;
  overflow-wrap: anywhere;
}

.detail__subtitle {
  margin: 16px 0 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted);
}

.detail__list {
  display: grid;
  gap: 4px;
  margin: 0;
}

.detail__pair {
  display: grid;
  grid-template-columns: 7rem minmax(0, 1fr);
  gap: 8px;
  font-size: 13px;
}

.detail__pair dt {
  color: var(--ws-color-muted);
}

.detail__pair dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.detail__tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.detail__tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px 2px 10px;
  border: 1px solid var(--ws-color-border);
  border-radius: 999px;
  font-size: 13px;
}

.detail__tag-remove {
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--ws-color-muted);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}

.detail__tag-remove:hover {
  background: var(--ws-color-danger-soft);
  color: var(--ws-color-danger);
}

.detail__preview-text {
  max-height: 20rem;
  margin: 0;
  padding: 12px;
  overflow: auto;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-md);
  background: var(--ws-color-surface-muted);
  font-family: var(--ws-font-mono);
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.detail__preview-image {
  margin: 0;
}

.detail__preview-image img {
  display: block;
  max-width: 100%;
  max-height: 20rem;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-md);
  background: var(--ws-color-surface-muted);
}

.detail__empty {
  margin: 0;
  color: var(--ws-color-muted);
  font-size: 13px;
}
</style>
