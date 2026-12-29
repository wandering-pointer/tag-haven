<script setup lang="ts">
/**
 * 项目维护对话框：索引重建、重新扫描、未纳管原件纳管与缺失原件重新绑定。
 *
 * 所有会改动项目状态的操作都要用户明确点击才发生：新原件只列为候选，不自动纳管；
 * 缺失原件必须逐个选择新路径并二次确认，不移动也不删除任何原件。
 */
import { IMAGE_INDEX_VERSION, type MaintenanceProgress } from '@tag-haven/shared';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppIcon from './AppIcon.vue';
import { t } from '../i18n';

/** 缺失文件的最小展示信息；界面只需要标识与旧路径。 */
interface MissingFileItem {
  /** 文件标识。 */
  fileId: string;
  /** 清单里记录的旧相对路径。 */
  relativePath: string;
}

const props = defineProps<{
  /** 独立于关系投影的搜图索引任务。 */
  imageIndex?: {
    running: boolean; maintaining: boolean; status: string; size?: string;
    completed: number; skipped: number; legacyFailed: boolean;
    versionWarning: string; serviceMismatch: boolean;
  };
  imageCount?: number;
  /** 原件缺失的文件列表。 */
  missingFiles: MissingFileItem[];
  /** 示例只展示候选扫描与勾选纳管区域。 */
  simulation?: boolean;
  /** 已扫描出的未纳管原件路径。 */
  candidates: string[];
  /** 是否已经扫描过未纳管原件。 */
  candidatesScanned: boolean;
  /** 是否正在执行操作。 */
  busy: boolean;
  /** 维护任务的实际进度。 */
  progress: MaintenanceProgress | null;
  /** 索引是否可用。 */
  indexReady: boolean;
  /** 最近一次操作反馈。 */
  feedback: { ok: boolean; message: string } | null;
}>();

const emit = defineEmits<{
  /** 关闭对话框。 */
  close: [];
  imageAction: [action: 'clear' | 'rebuild' | 'stop'];
  stop: [];
  /** 重新扫描原件并同步索引。 */
  refresh: [];
  /** 列出未纳管原件。 */
  loadCandidates: [];
  /** 确认纳入勾选的原件。 */
  adopt: [paths: string[]];
  /** 重建索引。 */
  rebuild: [];
  /** 提交缺失原件的重新绑定。 */
  rebind: [fileId: string, relativePath: string];
}>();

/** 二次确认避免误清空大图库的索引。 */
const pendingImage = ref<'clear' | 'rebuild'>();
function confirmImage() {
  if (pendingImage.value && !props.busy && !props.imageIndex?.running) emit('imageAction', pendingImage.value);
  pendingImage.value = undefined;
}

/** 只渲染当前页，勾选集合和全选仍覆盖全部候选。 */
const PAGE_SIZE = 100;
const page = ref(1);
const pages = computed(() => Math.ceil(props.candidates.length / PAGE_SIZE));
const pagePaths = computed(() => props.candidates.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));

/** 按后端计数展示进度，不估算尚未遍历的文件数。 */
const progressText = computed(() => {
  const current = props.progress;
  if (!current) return '';
  if (current.stopping && current.phase !== 'indexing') return t('maint.stopping');
  return t(`maint.${current.phase}`, { done: current.done, total: current.total });
});

/** 不默认选中新扫描出的文件。 */
const checked = ref(new Set<string>());
function toggleAll(): void {
  checked.value = checked.value.size === props.candidates.length ? new Set() : new Set(props.candidates);
}

/** 每个缺失文件当前选中的新路径，按文件标识记录。 */
const rebindChoices = ref<Record<string, string>>({});

/** 等待二次确认的重新绑定：旧路径与新路径都确定后才出现确认区。 */
const pendingRebind = ref<{ fileId: string; relativePath: string } | null>(null);

// 缺失文件集合变化后（重新扫描、重绑定、换项目），作废已不在集合里的选择与待确认项。
watch(
  () => props.missingFiles,
  (files) => {
    const ids = new Set(files.map((file) => file.fileId));
    const next: Record<string, string> = {};
    for (const [fileId, path] of Object.entries(rebindChoices.value)) {
      if (ids.has(fileId)) {
        next[fileId] = path;
      }
    }
    rebindChoices.value = next;
    if (pendingRebind.value !== null && !ids.has(pendingRebind.value.fileId)) {
      pendingRebind.value = null;
    }
  },
);

// 候选变化后，作废不在候选里的选择与待确认项：不能用过期路径继续提交。
watch(
  () => props.candidates,
  (paths) => {
    page.value = 1;
    const available = new Set(paths);
    checked.value = new Set([...checked.value].filter((path) => available.has(path)));
    const next: Record<string, string> = {};
    for (const [fileId, path] of Object.entries(rebindChoices.value)) {
      if (available.has(path)) {
        next[fileId] = path;
      }
    }
    rebindChoices.value = next;
    if (pendingRebind.value !== null && !available.has(pendingRebind.value.relativePath)) {
      pendingRebind.value = null;
    }
  },
);

/** 某个缺失文件选中的新路径。 */
function rebindChoiceOf(fileId: string): string {
  return rebindChoices.value[fileId] ?? '';
}

/** 记录某个缺失文件选中的新路径；换选择时撤掉待确认项，必须重新确认。 */
function setRebindChoice(fileId: string, event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) {
    return;
  }
  rebindChoices.value = { ...rebindChoices.value, [fileId]: target.value };
  if (pendingRebind.value?.fileId === fileId) {
    pendingRebind.value = null;
  }
}

/** 进入二次确认：先把旧路径与新路径都摆出来。 */
function askRebind(fileId: string, relativePath: string): void {
  pendingRebind.value = { fileId, relativePath };
}

/** 取消二次确认。 */
function cancelRebind(): void {
  pendingRebind.value = null;
}

/** 确认后提交重新绑定；成功后由候选/缺失集合变化自动收起确认区。 */
function confirmRebind(): void {
  const pending = pendingRebind.value;
  if (pending === null || props.busy) {
    return;
  }
  emit('rebind', pending.fileId, pending.relativePath);
}

/** 缺失文件旧路径的显示文案。 */
function missingPathText(relativePath: string): string {
  return relativePath === '' ? t('maint.root') : relativePath;
}

/** 按 Esc 关闭对话框。 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && !props.busy) {
    emit('close');
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <Teleport to="body">
    <div class="th-modal" role="presentation" @click.self="!progress && emit('close')">
      <section
        class="th-modal__panel maint-panel"
        role="dialog"
        aria-modal="true"
        :aria-label="t('maint.aria')"
      >
        <header class="th-modal__head">
          <h2 class="th-modal__title">
            <AppIcon name="wrench" :size="16" />
            {{ t('maint.title') }}
          </h2>
          <button
            type="button"
            class="th-icon-btn"
            :aria-label="t('maint.closeAria')"
            :title="t('maint.close')"
            :disabled="!!progress" @click="emit('close')"
          >
            <AppIcon name="x" :size="15" />
          </button>
        </header>

        <slot />
        <div v-if="progress" class="maint-progress">
          <div role="status">
            {{ progressText }}
            <div class="maint-track" role="progressbar" :aria-label="progressText"
              :aria-valuenow="progress.total && progress.phase !== 'indexing' ? progress.done : undefined"
              :aria-valuemax="progress.total || undefined">
              <span v-if="progress.total && progress.phase !== 'indexing'" key="known"
                :style="{ transform: 'scaleX(' + progress.done / progress.total + ')' }" />
              <span v-else key="pending" class="is-pending" />
            </div>
          </div>
          <button type="button" class="th-btn th-btn--sm"
            :disabled="progress.stopping || progress.phase === 'indexing'" @click="emit('stop')">
            {{ t('maint.stop') }}
          </button>
        </div>
        <div class="th-modal__body">
          <div
            v-if="props.feedback"
            class="th-alert maint-feedback"
            :class="props.feedback.ok ? 'th-alert--success' : 'th-alert--error'"
            role="status"
          >
            <AppIcon :name="props.feedback.ok ? 'check' : 'alert'" :size="15" />
            <span>{{ props.feedback.message }}</span>
          </div>

          <section v-if="!simulation" class="maint-block" :aria-label="t('maint.index.aria')">
            <div class="maint-block__head">
              <h3>{{ t('maint.index.title') }}</h3>
              <span class="th-badge" :class="{ 'th-badge--warn': !props.indexReady }">
                {{ props.indexReady ? t('maint.index.ready') : t('maint.index.notReady') }}
              </span>
            </div>
            <p v-if="props.indexReady" class="maint-text">
              {{ t('maint.index.readyText') }}
            </p>
            <p v-else class="maint-warn" role="alert">
              {{ t('maint.index.notReadyText') }}
            </p>
            <div class="maint-actions">
              <button
                type="button"
                class="th-btn th-btn--sm"
                :class="{ 'th-btn--primary': !props.indexReady }"
                :disabled="props.busy"
                @click="emit('rebuild')"
              >
                <AppIcon name="refresh" :size="13" />
                {{ t('maint.index.rebuild') }}
              </button>
            </div>
          </section>

          <section v-if="!simulation && imageIndex" class="maint-block" :aria-label="t('visual.maintenance')">
            <div class="maint-block__head">
              <h3>{{ t('visual.maintenance') }} · v{{ IMAGE_INDEX_VERSION }}</h3>
              <span v-if="imageIndex.size" class="th-badge">{{ imageIndex.size }}</span>
            </div>
            <p class="maint-text">{{ t('visual.description', { n: imageCount ?? 0 }) }}</p>
            <p v-if="imageIndex.versionWarning" class="maint-warn" role="alert">
              {{ imageIndex.versionWarning }}
            </p>
            <div v-if="imageIndex.running || imageIndex.maintaining" role="status" class="maint-text">
              {{ imageIndex.status }}
              <span v-if="imageIndex.running"> · {{ imageIndex.completed }} / {{ imageCount }}</span>
              <span v-if="imageIndex.skipped"> · {{ t('visual.skipped', { n: imageIndex.skipped }) }}</span>
              <p v-if="imageIndex.legacyFailed">{{ t('visual.legacyFailed') }}</p>
            </div>
            <div v-if="imageIndex.running" class="maint-actions">
              <button class="th-btn th-btn--sm" @click="emit('imageAction', 'stop')">{{ t('maint.stop') }}</button>
            </div>
            <template v-else-if="pendingImage && !imageIndex.serviceMismatch">
              <p class="maint-warn">{{ pendingImage === 'clear' ? t('visual.confirmClear') : t('visual.confirmRebuild') }}</p>
              <div class="maint-actions">
                <button class="th-btn th-btn--sm th-btn--primary" :disabled="busy" @click="confirmImage">
                  {{ pendingImage === 'clear' ? t('visual.purge') : t('visual.rebuild') }}
                </button>
                <button class="th-btn th-btn--sm" @click="pendingImage = undefined">{{ t('visual.cancel') }}</button>
              </div>
            </template>
            <div v-else-if="!imageIndex.serviceMismatch" class="maint-actions">
              <button class="th-btn th-btn--sm" :disabled="busy" @click="pendingImage = 'clear'">{{ t('visual.purge') }}</button>
              <button class="th-btn th-btn--sm" :disabled="busy || !imageCount" @click="pendingImage = 'rebuild'">
                {{ t('visual.rebuild') }}
              </button>
            </div>
          </section>

          <section class="maint-block" :aria-label="t('maint.scan.aria')">
            <div class="maint-block__head">
              <h3>{{ t('maint.scan.title') }}</h3>
            </div>
            <p class="maint-text">
              {{ t('maint.scan.text') }}
            </p>
            <div class="maint-actions">
              <button v-if="!simulation" type="button" class="th-btn th-btn--sm" :disabled="props.busy" @click="emit('refresh')">
                <AppIcon name="refresh" :size="13" />
                {{ t('maint.scan.refresh') }}
              </button>
              <button
                type="button"
                class="th-btn th-btn--sm"
                :disabled="props.busy"
                @click="emit('loadCandidates')"
              >
                <AppIcon name="inbox" :size="13" />
                {{ t('maint.scan.load') }}
              </button>
            </div>

            <div class="maint-sub">
              <h4 class="maint-sub__title">
                {{ t('maint.scan.unmanaged') }}
                <span v-if="props.candidates.length > 0" class="th-badge">{{ props.candidates.length }}</span>
              </h4>
              <p v-if="!props.candidatesScanned" class="maint-text">
                {{ t('maint.scan.hint') }}
              </p>
              <p v-else-if="props.candidates.length === 0" class="maint-text">
                {{ t('maint.scan.empty') }}
              </p>
              <template v-else>
                <div class="maint-block__head">
                  <label><input type="checkbox" :checked="checked.size === candidates.length"
                    :indeterminate.prop="checked.size > 0 && checked.size < candidates.length"
                    :disabled="busy" @change="toggleAll" /> {{ t('maint.scan.selectAll', { count: checked.size }) }}</label>
                  <button class="th-btn th-btn--primary th-btn--sm" :disabled="busy || !indexReady || !checked.size"
                    @click="emit('adopt', [...checked])">{{ t('maint.scan.adopt') }}
                  </button>
                </div>
                <div v-if="pages > 1" class="maint-actions">
                  <button class="th-btn th-btn--sm" :disabled="page === 1" @click="page--">{{ t('fileList.prev') }}</button>
                  {{ t('fileList.pageInfo', { page, total: pages }) }}
                  <button class="th-btn th-btn--sm" :disabled="page === pages" @click="page++">{{ t('fileList.next') }}</button>
                </div>
                <ul :key="page" class="maint-list" style="max-height: 32vh; overflow: auto">
                  <li v-for="path in pagePaths" :key="path">
                    <label class="maint-candidate" style="cursor: pointer; justify-content: flex-start">
                      <input v-model="checked" type="checkbox" :value="path" :disabled="busy" />
                      <span class="maint-candidate__path">{{ path }}</span>
                    </label>
                  </li>
                </ul>
              </template>
            </div>
          </section>

          <section v-if="!simulation" class="maint-block" :aria-label="t('maint.rebind.aria')">
            <div class="maint-block__head">
              <h3>{{ t('maint.rebind.title') }}</h3>
              <span v-if="props.missingFiles.length > 0" class="th-badge th-badge--warn">
                {{ props.missingFiles.length }}
              </span>
            </div>
            <p class="maint-text">
              {{ t('maint.rebind.text') }}
            </p>
            <p v-if="props.missingFiles.length === 0" class="maint-text">
              {{ t('maint.rebind.empty') }}
            </p>
            <template v-else>
              <p v-if="props.candidates.length === 0" class="maint-text">
                {{ t('maint.rebind.noCandidates') }}
              </p>
              <ul class="maint-list">
                <li v-for="file in props.missingFiles" :key="file.fileId" class="maint-rebind">
                  <p class="maint-rebind__old">{{ t('maint.rebind.oldPath', { path: missingPathText(file.relativePath) }) }}</p>
                  <div class="maint-rebind__row">
                    <label class="maint-label" :for="`rebind-${file.fileId}`">{{ t('maint.rebind.newPath') }}</label>
                    <select
                      :id="`rebind-${file.fileId}`"
                      class="maint-select"
                      :value="rebindChoiceOf(file.fileId)"
                      :disabled="props.busy || props.candidates.length === 0"
                      @change="setRebindChoice(file.fileId, $event)"
                    >
                      <option value="">{{ t('maint.rebind.select') }}</option>
                      <option v-for="path in props.candidates" :key="path" :value="path">
                        {{ path }}
                      </option>
                    </select>
                    <button
                      type="button"
                      class="th-btn th-btn--sm"
                      :disabled="props.busy || rebindChoiceOf(file.fileId) === ''"
                      @click="askRebind(file.fileId, rebindChoiceOf(file.fileId))"
                    >
                      {{ t('maint.rebind.action') }}
                    </button>
                  </div>
                  <div
                    v-if="pendingRebind?.fileId === file.fileId"
                    class="maint-confirm"
                    role="group"
                    :aria-label="t('maint.rebind.confirmAria', { path: missingPathText(file.relativePath) })"
                  >
                    <p class="maint-confirm__text">
                      {{ t('maint.rebind.confirmText', {
                        oldPath: missingPathText(file.relativePath),
                        newPath: pendingRebind.relativePath,
                      }) }}
                    </p>
                    <div class="maint-actions">
                      <button
                        type="button"
                        class="th-btn th-btn--primary th-btn--sm"
                        :disabled="props.busy"
                        @click="confirmRebind"
                      >
                        {{ t('maint.rebind.confirm') }}
                      </button>
                      <button type="button" class="th-btn th-btn--sm" @click="cancelRebind">{{ t('maint.rebind.cancel') }}</button>
                    </div>
                  </div>
                </li>
              </ul>
            </template>
          </section>
        </div>

        <footer class="th-modal__foot">
          <button type="button" class="th-btn" :disabled="!!progress" @click="emit('close')">{{ t('maint.footer.close') }}</button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.maint-panel {
  width: min(720px, 100%);
}

.maint-progress {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 20px;
  background: var(--th-surface-muted);
}

.maint-progress div { flex: 1; }
.maint-track {
  margin-top: 6px;
  height: 5px;
  border-radius: 4px;
  background: var(--th-border);
  overflow: hidden;
}
.maint-track span {
  display: block;
  height: 100%;
  background: var(--th-accent);
  border-radius: inherit;
  transform-origin: left;
  transition: transform 400ms linear;
}
.maint-track .is-pending {
  width: 36%;
  animation: sweep 1.4s ease-in-out infinite alternate;
}
@keyframes sweep {
  to { transform: translateX(177.78%); }
}
@media (prefers-reduced-motion: reduce) {
  .maint-track span { transition: none; }
  .maint-track .is-pending { animation: none; margin: auto; }
}

.maint-feedback {
  margin-bottom: 12px;
}

.maint-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 0 14px;
  border-bottom: 1px solid var(--th-border);
}

.maint-block:first-of-type {
  padding-top: 2px;
}

.maint-block:last-child {
  padding-bottom: 2px;
  border-bottom: 0;
}

.maint-block__head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.maint-block__head h3 {
  margin: 0;
  color: var(--th-text);
  font-size: 13px;
  font-weight: 600;
}

.maint-text {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.maint-warn {
  margin: 0;
  padding: 7px 10px;
  border-radius: var(--th-radius-sm);
  background: var(--th-warning-soft);
  color: var(--th-warning);
  font-size: 12.5px;
  line-height: 1.6;
}

.maint-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.maint-sub {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
  padding: 10px 12px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-md);
  background: var(--th-surface-muted);
}

.maint-sub__title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--th-text);
  font-size: 12.5px;
  font-weight: 600;
}

.maint-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.maint-candidate {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 8px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
}

.maint-candidate__path {
  overflow-wrap: anywhere;
  color: var(--th-text);
  font-size: 12.5px;
}

.maint-rebind {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
}

.maint-rebind__old {
  margin: 0;
  color: var(--th-text);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}

.maint-rebind__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}

.maint-label {
  color: var(--th-text-muted);
  font-size: 12px;
  font-weight: 600;
}

.maint-select {
  flex: 1 1 200px;
  min-width: 0;
  height: 29px;
  padding: 0 8px;
  border: 1px solid var(--th-border-strong);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text);
  font-size: 12.5px;
}

.maint-select:focus {
  border-color: var(--th-accent);
  outline: none;
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.maint-confirm {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border: 1px solid #a9d6d4;
  border-radius: var(--th-radius-sm);
  background: var(--th-accent-soft);
}

.maint-confirm__text {
  margin: 0;
  color: #15524f;
  font-size: 12.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
</style>
