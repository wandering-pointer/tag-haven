<script setup lang="ts">
/** 侧栏与组成员共用的预设编辑弹窗。原生模态层隔离下方管理页的焦点。 */
import { computed, onMounted, ref } from 'vue';
import type { ProjectTag, TagColor } from '../api/project';
import { t } from '../i18n';
import { DEFAULT_TAG_COLOR } from '../workspace/tagPalette';
import type { LexiconController } from '../workspace/useWorkspaceReal';
import AppIcon from './AppIcon.vue';
import TagPalette from './TagPalette.vue';

const props = defineProps<{
  guided?: boolean;
  tag: ProjectTag;
  lexicon: LexiconController;
  busy: boolean;
  indexReady: boolean;
  error: string;
}>();
const emit = defineEmits<{ close: []; saved: [] }>();

/** 本次编辑的临时值，保存成功才关闭。 */
const dialog = ref<HTMLDialogElement>();
const name = ref(props.tag.name);
const color = ref<TagColor>(props.tag.color ?? DEFAULT_TAG_COLOR);
const deleting = ref(false);
const failed = ref(false);
const canWrite = computed(() => props.indexReady && !props.busy);
onMounted(() => dialog.value?.showModal());

/** 同名文件标签独立于预设，编辑前展示使用范围。 */
const fileCount = computed(() => props.lexicon.tagFileCounts.value[props.tag.id] ?? 0);

/** 删除影响文案：只影响常用组与预设建议，不改动文件上已有的标签。 */
const deleteImpactText = computed(() => {
  const impact = props.lexicon.deleteImpact(props.tag.id);
  const groups =
    impact.groupNames.length === 0
      ? t('tagManager.impact.notInGroups')
      : t('tagManager.impact.inGroups', {
          groups: impact.groupNames
            .map((name) => t('tagManager.groupQuoted', { name }))
            .join(t('common.listSeparator')),
        });
  const files =
    impact.fileCount === 0
      ? t('tagManager.impact.noFiles')
      : t('tagManager.impact.files', { count: impact.fileCount });
  return `${groups}${files}`;
});

/** 删除与修改共用提交保护，失败时保留输入。 */
async function submit(): Promise<void> {
  if (!canWrite.value) return;
  failed.value = false;
  const ok = deleting.value
    ? await props.lexicon.deleteTag(props.tag.id)
    : await props.lexicon.renameTag(props.tag.id, name.value, color.value);
  if (ok) {
    if (!deleting.value) emit('saved');
    emit('close');
  } else failed.value = true;
}
</script>

<template>
  <dialog ref="dialog" class="th-modal__panel tag-editor" :aria-label="t('tagManager.editTagAria')"
    @keydown.esc.stop @cancel.prevent="emit('close')" @click.self="emit('close')">
    <header class="th-modal__head">
      <h2 class="th-modal__title">{{ t('tagManager.editTagTitle', { name: tag.name }) }}</h2>
      <button class="th-icon-btn" :aria-label="t('workspace.close')" @click="emit('close')">
        <AppIcon name="x" :size="15" />
      </button>
    </header>
    <form class="th-modal__body" @submit.prevent="submit">
      <slot />
      <template v-if="deleting">
        <strong>{{ t('tagManager.confirmDeleteTagTitle', { name: tag.name }) }}</strong>
        <p>{{ t('tagManager.confirmDeleteTagText', { impact: deleteImpactText }) }}</p>
      </template>
      <template v-else>
        <label>
          {{ t('tagManager.tagFieldsLabel') }}
          <input v-model="name" class="th-input" autofocus autocomplete="off" spellcheck="false" />
        </label>
        <TagPalette v-model="color" :name="name" :disabled="!canWrite" />
        <p>{{ fileCount ? t('tagManager.fileCount.count', { count: fileCount }) : t('tagManager.fileCount.zero') }}</p>
        <p>{{ t('tagManager.savedNote') }}</p>
      </template>
      <p v-if="!indexReady" role="alert">{{ t('tagManager.indexWarning') }}</p>
      <p v-else-if="failed" role="alert">{{ error }}</p>
      <footer>
        <button v-if="!deleting && !guided" type="button" class="th-btn th-btn--ghost" :disabled="!canWrite"
          @click="deleting = true">{{ t('tagManager.delete') }}</button>
        <button type="button" class="th-btn" @click="deleting ? deleting = false : emit('close')">
          {{ t('tagManager.cancel') }}
        </button>
        <button type="submit" class="th-btn" :class="deleting ? 'th-btn--danger' : 'th-btn--primary'" :disabled="!canWrite">
          {{ deleting ? t('tagManager.confirmDelete') : t('tagManager.save') }}
        </button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
.tag-editor { margin: auto; padding: 0; color: var(--th-text); font-size: 13px; }
.tag-editor::backdrop { background: rgb(0 0 0 / 32%); }
.tag-editor label { display: grid; gap: 6px; margin-bottom: 14px; }
.tag-editor p { color: var(--th-text-muted); line-height: 1.6; }
.tag-editor [role="alert"] { color: var(--th-danger); }
.tag-editor footer { display: flex; justify-content: flex-end; gap: 8px; }
.tag-editor .th-btn--ghost { margin-right: auto; color: var(--th-danger); }
</style>
