<script setup lang="ts">
/**
 * 批量赋标工具条：只保留输入框与已选标签，不展示下方候选列表；
 * 已有标签名即便含逗号也不会被拆开。
 */
import { computed, ref } from 'vue';
import { splitTagNames } from '../../components/ui';
import { t } from '../../i18n';

const props = defineProps<{
  selectedCount: number;
  busy: boolean;
  apply: (names: string[], mode: 'append' | 'remove') => Promise<boolean>;
}>();
defineEmits<{ clearSelection: [] }>();

/** 未提交时可切换操作，不改动文件。 */
const input = ref('');
/** 已加入本次批量操作的标签名。 */
const picked = ref<string[]>([]);
/** 当前操作：添加或移除。 */
const mode = ref<'append' | 'remove'>('append');
/** 右键菜单只切换编辑模式，不直接提交。 */
const field = ref<HTMLInputElement>();
function begin(operation: 'append' | 'remove'): void {
  mode.value = operation;
  field.value?.focus();
}
defineExpose({ begin });
/** 去重后的待提交标签名。 */
const names = computed(() => [...new Set([...picked.value, ...splitTagNames(input.value)])]);

/** 操作失败时保留输入，方便修改后重试。 */
async function submit(): Promise<void> {
  if (props.busy || !names.value.length) return;
  if (await props.apply(names.value, mode.value)) {
    input.value = '';
    picked.value = [];
  }
}
</script>

<template>
  <form class="batch-bar" :aria-label="t('batch.aria')" @submit.prevent="submit">
    <div class="batch-bar__row">
      <strong>{{ t('batch.selected', { count: selectedCount }) }}</strong>
      <select v-model="mode" class="th-input" :aria-label="t('batch.modeAria')" :disabled="busy">
        <option value="append">{{ t('batch.add') }}</option><option value="remove">{{ t('batch.remove') }}</option>
      </select>
      <input ref="field" v-model="input" class="th-input batch-bar__input" :aria-label="t('batch.inputAria')" :disabled="busy"
        :placeholder="t('batch.placeholder')" autocomplete="off" spellcheck="false" />
      <button class="th-btn th-btn--primary th-btn--sm" :disabled="busy || !names.length">
        {{ mode === 'append' ? t('batch.submitAdd') : t('batch.submitRemove') }}{{ names.length ? ` (${names.length})` : '' }}
      </button>
      <button type="button" class="th-btn th-btn--ghost th-btn--sm" @click="$emit('clearSelection')">{{ t('batch.clear') }}</button>
    </div>
    <div v-if="picked.length" class="batch-bar__tags">
      <button v-for="name in picked" :key="name" type="button" class="picked" :disabled="busy"
        @click="picked = picked.filter(item => item !== name)">{{ name }} ×</button>
    </div>
  </form>
</template>

<style scoped>
.batch-bar { padding: 8px 12px; background: var(--th-accent-soft); border-bottom: 1px solid var(--th-border); font-size: 12px; }
.batch-bar__row, .batch-bar__tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.batch-bar__row select { width: auto; height: 28px; }
.batch-bar__input { flex: 1 1 155px; min-width: 0; height: 28px; }
.batch-bar__tags { margin-top: 6px; max-height: 58px; overflow-y: auto; }
.batch-bar__tags button { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border: 1px solid var(--th-border); background: var(--th-surface); color: var(--th-text); padding: 3px 9px; border-radius: 20px; cursor: pointer; font: inherit; }
.batch-bar__tags button:hover, .batch-bar__tags .picked { color: var(--th-accent-strong); border-color: var(--th-accent); }
</style>
