<script setup lang="ts">
/** 图片搜索只按当前项目的文件标识读取预览，查询图片不上传。 */
import { onBeforeUnmount, ref, watch } from 'vue';
import { imageInventory, imagePart, fetchImagePreview, type PublicFile } from '../api/project';
import { t } from '../i18n';
import AppIcon from './AppIcon.vue';

const props = defineProps<{
  files: PublicFile[];
  projectId: string;
  maintenanceOpen: boolean;
  root: string | null;
  locate: (id: string) => Promise<boolean>;
}>();
const open = defineModel<boolean>({ required: true });
const background = defineModel<string>('background', { required: true });
const dialog = ref<HTMLDialogElement>();
const picker = ref<HTMLInputElement>();
const queryUrl = ref('');
const layout = ref(false);
const status = ref('');
const completed = ref(0);
const skipped = ref(0);
const running = ref(false);
const locating = ref(false);
let minimized = false;

// 匹配框采用相对于整幅图的比例坐标。
interface Hit { id: string; box: number[] }
interface Card extends Hit { path: string; url: string }

const cards = ref<Card[]>([]);
// 按当前任务统计磁盘复用量和存储异常。
const reused = ref(0);
const volatile = ref(false);
const legacyFailed = ref(false);
const size = ref<string>();
const maintaining = ref(false);
let controller: AbortController | undefined;
// 页面统一管理调度和计算线程，切换任务时一起释放。
const workers: Worker[] = [];
// 限制并发，给界面与索引读写预留计算资源。
const MAX_SCANNERS = 4;
// 小图库直接在调度线程计算，省去额外启动和消息传递。
const PARALLEL_THRESHOLD = 1000;
let query: Blob | undefined;

/** 有观察值时，单纯改标签、备注或移动文件不必重新解码。 */
function entry(file: PublicFile) {
  const value = file.observation;
  const stamp = value ? [value.sizeBytes, value.modifiedAt, value.sha256]
    : [file.revision, file.updatedAt];
  return { id: file.fileId, stamp: JSON.stringify(stamp) };
}

/** 关闭所有工作线程，保留仍需展示的结果。 */
function terminateWorkers() {
  for (const worker of workers.splice(0)) worker.terminate();
}

/** 终止预览、后台排序和迟到的结果绘制。 */
function stop() {
  controller?.abort();
  terminateWorkers();
  running.value = false;
}

function reset() {
  stop();
  if (queryUrl.value) URL.revokeObjectURL(queryUrl.value);
  queryUrl.value = '';
  query = undefined;
  cards.value = [];
  status.value = '';
  completed.value = skipped.value = reused.value = 0;
  volatile.value = legacyFailed.value = maintaining.value = false;
}

/** 收起时保持预览队列，关闭时停止；切换项目始终销毁。 */
function minimize() {
  minimized = true;
  open.value = false;
}

watch([open, running, completed], () => {
  background.value = minimized
    ? running.value ? Math.floor(completed.value * 100 / Math.max(1, props.files.length)) + '%'
      : t('visual.view')
    : '';
}, { flush: 'post' });

watch(open, (value) => {
  if (value) {
    minimized = false;
    dialog.value?.showModal();
  }
  else {
    dialog.value?.close();
    if (minimized) return;
    reset();
    layout.value = false;
    clearPad();
  }
});
// 后台任务期间发生维护或写入时，不展示旧项目快照的排名。
watch(() => props.files, () => {
  if ((query || running.value || completed.value) && !locating.value) {
    const wasMaintaining = maintaining.value;
    reset();
    maintaining.value = wasMaintaining;
    status.value = t('visual.changed');
  }
});
watch(() => props.root, () => {
  minimized = false;
  reset();
  open.value = false;
});
onBeforeUnmount(() => {
  background.value = '';
  reset();
});

/** 排名完成后只取候选的预览，缩小后释放原尺寸位图。 */
async function showHits(hits: Hit[], signal: AbortSignal, files: Map<string, PublicFile>) {
  for (const hit of hits) {
    if (signal.aborted) return;
    const file = files.get(hit.id);
    if (!file) continue;
    try {
      const { blob } = await fetchImagePreview(props.root, hit.id, signal);
      const image = await createImageBitmap(blob);
      try {
        if (signal.aborted) return;
        const canvas = document.createElement('canvas');
        const maxSide = 400;
        const scale = maxSide / Math.max(image.width, image.height);
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        const [x, y, w, h] = hit.box;
        if (w < 1 || h < 1) {
          ctx.strokeStyle = '#00e1b6';
          ctx.lineWidth = 4;
          ctx.strokeRect(x * canvas.width, y * canvas.height, w * canvas.width, h * canvas.height);
        }
        cards.value.push({ ...hit, path: file.relativePath, url: canvas.toDataURL() });
      } finally {
        image.close();
      }
    } catch {
      if (!signal.aborted) skipped.value++;
    }
  }
  if (!signal.aborted && !cards.value.length) status.value = t('visual.empty');
}

/** 打开维护或任务完成后重新统计，切换项目时丢弃迟到结果。 */
let inspection = 0;
async function inspect() {
  const seq = ++inspection;
  size.value = undefined;
  if (!props.maintenanceOpen || running.value || !props.projectId) return;
  const info = await imageInventory(props.root, props.projectId).catch(() => undefined);
  if (seq !== inspection) return;
  size.value = info ? t('visual.size', { mb: (info.bytes / (1024 * 1024)).toFixed(2) }) : t('visual.storageError');
}
watch([() => props.maintenanceOpen, () => props.projectId, () => props.root, running], inspect, { immediate: true });

/** 维护与普通搜索共用任务和取消逻辑，避免同一页面并发写入。 */
function maintain(action: 'clear' | 'rebuild' | 'stop') {
  if (action === 'stop') {
    minimized = false;
    background.value = '';
    reset();
    maintaining.value = true;
    status.value = t('visual.stopped');
  } else if (!running.value) {
    minimized = false;
    background.value = '';
    start(null, true, false, action === 'clear');
  }
}
defineExpose({ maintain, running, maintaining, status, size, completed, skipped, legacyFailed });

/** 从本地索引恢复缩图，缺项逐个补齐，允许用新查询打断当前任务。 */
async function start(blob: Blob | null | undefined = query, refresh = false, parallel = true, clearOnly = false) {
  if (blob === undefined || locating.value || (!clearOnly && !props.files.length) || !props.projectId) return;
  reset();
  if (blob) {
    query = blob;
    queryUrl.value = URL.createObjectURL(blob);
  }
  controller = new AbortController();
  const { signal } = controller;
  const files = new Map(props.files.map(file => [file.fileId, file]));
  const scope = JSON.stringify([props.root, props.projectId]);
  maintaining.value = refresh;
  running.value = true;
  status.value = clearOnly ? t('visual.clearing') : blob ? t('visual.searching') : t('visual.index');
  const inventory = await imageInventory(props.root, props.projectId, refresh, signal).catch(() => undefined);
  if (signal.aborted) return;
  if (!inventory && !blob) {
    status.value = t('visual.storageError');
    stop();
    return;
  }

  try {
    const task = new Worker(new URL('../workspace/image-search.worker.mjs', import.meta.url), {
      type: 'module',
    });
    workers.push(task);
    task.onerror = () => {
      if (signal.aborted) return;
      status.value = t('visual.failed');
      stop();
    };
    task.onmessage = async ({ data }) => {
      if (signal.aborted) return;
      if (data.type === 'failed' || data.type === 'invalid') {
        status.value = data.type === 'invalid' ? t('visual.invalid') : t('visual.failed');
        stop();
        return;
      }
      if (data.type === 'done') {
        terminateWorkers();
        if (clearOnly) {
          status.value = t('visual.cleared');
        } else if (blob) {
          status.value = t('visual.results', { n: data.hits.length, ms: data.ms });
          await showHits(data.hits, signal, files);
        } else {
          status.value = volatile.value ? t('visual.storageError') : t('visual.prepared', { n: completed.value - skipped.value });
        }
        if (!signal.aborted) running.value = false;
        return;
      }
      if (data.type === 'progress') {
        completed.value = data.completed;
        reused.value = data.reused;
        skipped.value = data.skipped;
      } else if (data.type === 'part' && inventory) {
        const result = await imagePart(props.root, inventory.epoch, data.part, signal, data.bytes)
          .then(bytes => data.bytes ? true : bytes).catch(() => false);
        if (!signal.aborted) task.postMessage({ type: 'part', part: data.part, result }, result instanceof ArrayBuffer ? [result] : []);
      } else if (data.type === 'legacyFailed') {
        legacyFailed.value = true;
      } else if (data.type === 'volatile') {
        volatile.value = true;
      } else if (data.type === 'load' && files.has(data.id)) {
        const result = await fetchImagePreview(props.root, data.id, signal).catch(() => undefined);
        if (!signal.aborted) task.postMessage({ type: 'preview', blob: result?.blob });
      }
    };
    // 分片通过独立通道直达计算线程，页面只传递端口，不经手缩图。
    const ports: MessagePort[] = [];
    const count = Math.min(MAX_SCANNERS, navigator.hardwareConcurrency - 1);
    if (parallel && blob && !layout.value && !refresh && files.size >= PARALLEL_THRESHOLD && count >= 2) {
      try {
        for (let i = 0; i < count; i++) {
          const scanner = new Worker(new URL('../workspace/image-search.worker.mjs', import.meta.url), {
            type: 'module',
          });
          workers.push(scanner);
          scanner.onerror = () => {
            if (!signal.aborted) start(blob, false, false);
          };
          const channel = new MessageChannel();
          scanner.postMessage({ type: 'connect', port: channel.port1 }, [channel.port1]);
          ports.push(channel.port2);
        }
      } catch {
        start(blob, false, false);
        return;
      }
    }
    task.postMessage({ type: 'start', blob, scope, inventory, refresh, clearOnly, files: props.files.map(entry), layout: layout.value, ports }, ports);
  } catch {
    stop();
    status.value = t('visual.failed');
  }
}

/** 文件选择、粘贴及拖入均只使用首张图片。 */
function choose(files?: FileList | null) {
  if (files?.length) start(files[0]);
  if (picker.value) picker.value.value = '';
}

/** 定位成功后由工作台收起弹窗。 */
async function locate(id: string) {
  if (locating.value) return;
  locating.value = true;
  stop();
  try {
    if (!await props.locate(id)) status.value = t('visual.missing');
  } finally {
    locating.value = false;
  }
}

// 色块直接绘制到不含分隔线的画布，空格按白色计算。
const SIDE = 4;
const CELL = 48;
const ink = ref('#4388dc');
const cells = ref<string[]>([]);
function clearPad() {
  cells.value = Array(SIDE * SIDE).fill('#ffffff');
}
clearPad();
function sketch() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIDE * CELL;
  const ctx = canvas.getContext('2d')!;
  cells.value.forEach((color, i) => {
    ctx.fillStyle = color;
    ctx.fillRect(i % SIDE * CELL, Math.floor(i / SIDE) * CELL, CELL, CELL);
  });
  canvas.toBlob((blob) => {
    if (open.value && blob) {
      layout.value = true;
      start(blob);
    }
  });
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="visual-title" @cancel.prevent="!locating && (open = false)"
    @drop.prevent.stop="choose($event.dataTransfer?.files)" @dragover.prevent.stop
    @paste="choose($event.clipboardData?.files)">
    <header>
      <h2 id="visual-title">{{ t('visual.title') }}</h2>
      <button v-if="running && !locating" class="th-btn th-btn--sm" @click="minimize">
        {{ t('visual.background') }}
      </button>
      <button class="th-btn th-btn--ghost" :aria-label="t('workspace.close')" :disabled="locating"
        @click="open = false"><AppIcon name="x" :size="17" /></button>
    </header>
    <div class="body">
      <aside>
        <input ref="picker" type="file" accept="image/*" hidden @change="choose(picker?.files)" />
        <button class="drop" :disabled="!files.length || locating" @click="picker?.click()">
          <img v-if="queryUrl" :src="queryUrl" alt="" />
          <AppIcon v-else name="image" :size="32" />
          {{ t('visual.open') }}
        </button>
        <p>{{ t('visual.paste') }}</p>
        <label><input v-model="layout" type="checkbox" @change="start()" />{{ t('visual.layout') }}</label>
        <details>
          <summary>{{ t('visual.sketch') }}</summary>
          <div class="tools">
            <input v-model="ink" type="color" :aria-label="t('visual.paint')" />
            <button class="th-btn th-btn--sm" @click="clearPad">{{ t('visual.clear') }}</button>
          </div>
          <div class="pad">
            <button v-for="(color, i) in cells" :key="i" :style="{ background: color }"
              :aria-label="String(i + 1)" @click="cells[i] = ink" @pointerdown="cells[i] = ink"
              @pointerenter="($event.buttons & 1) && (cells[i] = ink)" />
          </div>
          <button class="th-btn" :disabled="!files.length || locating" @click="sketch">{{ t('visual.draw') }}</button>
        </details>
        <button v-if="!query && !running" class="th-btn th-btn--sm" :disabled="!files.length || locating"
          @click="start(null)">{{ t('visual.prepare') }}</button>

      </aside>
      <section>
        <div role="status">
          <strong>{{ locating ? t('visual.locating') : status || (files.length
            ? t('visual.scope', { n: files.length }) : t('visual.empty')) }}</strong>
          <span v-if="running"> · {{ completed }} / {{ files.length }}</span>
          <span v-if="reused"> · {{ t('visual.reused', { n: reused }) }}</span>
          <p v-if="legacyFailed">{{ t('visual.legacyFailed') }}</p>
          <p v-if="volatile">{{ t('visual.volatile') }}</p>
          <span v-if="skipped"> · {{ t('visual.skipped', { n: skipped }) }}</span>
          <progress v-if="running" :max="files.length" :value="completed" />
          <p>{{ cards.length ? t('visual.hits') : t('visual.help') }}</p>
        </div>
        <div class="cards">
          <button v-for="card in cards" :key="card.id" :disabled="locating" :title="card.path"
            @click="locate(card.id)">
            <img :src="card.url" alt="" />
            <span>{{ card.path }}</span>
          </button>
        </div>
      </section>
    </div>
  </dialog>
</template>

<style scoped>
dialog { width: min(980px, 94vw); padding: 0; border: 1px solid var(--th-border);
  border-radius: 14px; color: var(--th-text); background: var(--th-surface); font-size: 13px; }
dialog::backdrop { background: rgb(12 26 36 / 42%); }
header, .tools { display: flex; align-items: center; justify-content: space-between; }
header { padding: 12px 18px; border-bottom: 1px solid var(--th-border); }
h2 { font-size: 16px; margin: 0 auto 0 0; }
.body { display: grid; grid-template-columns: 226px 1fr; height: min(68vh, 660px); }
aside, section { padding: 18px; overflow: auto; }
aside { background: var(--th-surface-muted); }
p { color: var(--th-text-muted); line-height: 1.6; margin: 10px 0 16px; }
button, summary { cursor: pointer; }
.drop, .cards button { border-radius: 9px; background: var(--th-surface); color: var(--th-text);
  font: inherit; padding: 8px; border: 1px solid var(--th-border); }
.drop { width: 100%; min-height: 130px; display: grid; place-items: center; gap: 8px;
  border: 1px dashed var(--th-accent); color: var(--th-accent-strong); }
img { width: 100%; height: 132px; object-fit: contain; display: block; }
details { margin: 18px 0; }
.tools { margin: 10px 0; }
.pad { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1px; margin-bottom: 10px;
  background: var(--th-border); padding: 1px; }
.pad button { border: 0; aspect-ratio: 1; }
progress { width: 100%; accent-color: var(--th-accent); display: block; margin-top: 10px; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(145px, 1fr)); gap: 10px; }
.cards button { min-width: 0; }
.cards button:hover, .drop:hover { border-color: var(--th-accent); background: var(--th-accent-soft); }
.cards span { display: block; margin-top: 6px; overflow: hidden; white-space: nowrap;
  text-overflow: ellipsis; direction: rtl; text-align: left; }
</style>
