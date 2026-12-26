<script setup lang="ts">
/** 仅展示维护操作顺序。候选来自固定样例，不持有工作台或后端控制器。 */
import { computed, ref } from 'vue';
import MaintenanceDialog from '../../components/MaintenanceDialog.vue';
import { t } from '../../i18n';

defineProps<{ guided: boolean }>();
defineEmits<{ close: []; finish: []; skip: []; exit: [] }>();

/** 示例结果只在弹窗内存在，确认后不加入文件列表。 */
const samples = ['报告/下季度计划.md', '设计/配色说明.txt', '会议日程.md'];
const scanned = ref(false);
const selected = ref<string[]>([]);
const candidates = computed(() => scanned.value
  ? samples.filter((path) => !selected.value.includes(path)) : []);
const phase = computed(() => selected.value.length ? 'result' : scanned.value ? 'choose' : 'intro');

/** 再次演示扫描时恢复原始候选。 */
function showSamples(): void {
  selected.value = [];
  scanned.value = true;
}
</script>

<template>
  <MaintenanceDialog simulation :missing-files="[]" :candidates="candidates"
    :candidates-scanned="scanned" :busy="false" :progress="null" index-ready :feedback="null"
    @load-candidates="showSamples" @adopt="selected = [...selected, ...$event]"
    @close="selected.length ? $emit('finish') : $emit('close')">
    <div class="sample-guide" role="status">
      <strong>{{ t('tutorial.simulation') }}</strong>
      <p>{{ t(`tutorial.scan.${phase}`, { count: selected.length }) }}</p>
      <button v-if="guided" class="th-btn th-btn--sm" @click="$emit('skip')">{{ t('tutorial.skip') }}</button>
      <button v-if="guided" class="th-btn th-btn--sm" @click="$emit('exit')">{{ t('tutorial.exit') }}</button>
      <button v-if="selected.length" class="th-btn th-btn--primary th-btn--sm" @click="$emit('finish')">
        {{ t('tutorial.scan.finish') }}
      </button>
    </div>
  </MaintenanceDialog>
</template>

<style scoped>
.sample-guide { padding: 12px 18px; background: var(--th-accent-softer); color: var(--th-text); }
.sample-guide strong { color: var(--th-accent-strong); }
.sample-guide p { margin: 4px 0 8px; }
.sample-guide button { margin-right: 6px; }
</style>
