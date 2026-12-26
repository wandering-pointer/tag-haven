/** 教程只观察当前示例的业务状态，操作仍由原工作台完成。 */
import { computed, ref, watch } from 'vue';
import { t } from '../i18n';
import { normalizeText } from './normalize';
import { IMPORTANT_ID, MEETING_ID, REPORT_FOLDER } from './demoData';
import type { DemoWorkspace } from './useWorkspaceDemo';
import { isTagFilterActive } from './model';

/** 介绍和实操共用进度，完成页不计入步数。 */
export const STEPS = [
  'welcome', 'select', 'preview', 'assign', 'filter', 'clear', 'dragTag', 'dragFile',
  'edit', 'manage', 'createGroup', 'dragGroup', 'scan',
] as const;
type Step = (typeof STEPS)[number] | 'done' | 'free';

/** 一次示例会话对应一个教程，跳过后停止观察操作。 */
export function useTutorial(workspace: DemoWorkspace) {
  const step = ref<Step>('welcome');
  // 记录初始组标识，创建练习组时允许任意有效名称。
  const originalGroups = new Set(workspace.lexicon.groups.value.map((group) => group.id));
  const newGroup = computed(() => workspace.lexicon.groups.value.find((group) => !originalGroups.has(group.id)));
  const preset = computed(() => workspace.lexicon.tags.value.find((item) => item.id === IMPORTANT_ID));
  // 开始时确定练习名称，避免中途切换语言导致已有标签失效。
  const tag = t('tutorial.tag');
  /** 匹配沿用工作台规则，定位和筛选沿用用户实际输入的大小写。 */
  const assigned = computed(() => workspace.activeFileTags.value.find(
    (item) => normalizeText(item.name) === normalizeText(tag),
  )?.name);
  const progress = computed(() => STEPS.findIndex((item) => item === step.value) + 1);
  const wrongTag = computed(() => step.value === 'assign' && !!workspace.feedback.value?.ok);

  /** 仅在当前任务的实际结果达到要求时推进。 */
  watch((): Step => {
    switch (step.value) {
      case 'select':
        if (workspace.activeFileId.value === MEETING_ID) return 'preview';
        break;
      case 'assign':
        if (workspace.activeFileId.value === MEETING_ID && assigned.value) return 'filter';
        break;
      case 'filter':
        if (isTagFilterActive(workspace.queryText.value, assigned.value ?? tag) &&
            workspace.rows.value.some((row) => row.id === MEETING_ID)) return 'clear';
        break;
      case 'clear':
        if (!workspace.queryText.value && !workspace.untagged.value) return 'dragTag';
        break;
      case 'dragTag':
        if (workspace.activeFileId.value === MEETING_ID &&
            workspace.activeFileTags.value.some((item) => item.name === preset.value?.name)) return 'dragFile';
        break;
      case 'dragFile':
        if (workspace.activeFile.value?.id === MEETING_ID &&
            workspace.activeFile.value.space === REPORT_FOLDER) return 'edit';
        break;
      case 'createGroup':
        if (newGroup.value) return 'dragGroup';
        break;
      case 'dragGroup':
        if (newGroup.value?.tagIds.includes(IMPORTANT_ID)) return 'scan';
        break;
    }
    return step.value;
  }, (nextStep) => { step.value = nextStep; });

  /** 只有介绍步骤允许手动推进。 */
  function next(): void {
    if (step.value === 'welcome') step.value = 'select';
    else if (step.value === 'preview') step.value = 'assign';
  }

  /** 无法使用鼠标拖放时，在同一内存工作台执行对应操作。 */
  function demonstrate(): void {
    if (step.value === 'dragTag') workspace.dropOnFile(MEETING_ID, { kind: 'tag', tagId: IMPORTANT_ID });
    if (step.value === 'dragFile') workspace.moveFiles([MEETING_ID], REPORT_FOLDER);
    if (step.value === 'dragGroup' && newGroup.value && preset.value) {
      void workspace.addTagToGroup(newGroup.value.id, preset.value.name);
    }
  }

  return {
    step, tag, assigned, progress, wrongTag, next, newGroup, preset, demonstrate,
    feedback: workspace.feedback,
    savedTag() { if (step.value === 'edit') step.value = 'manage'; },
    openManager() { if (step.value === 'manage') step.value = 'createGroup'; },
    finishScan() { if (step.value === 'scan') step.value = 'done'; },
    skip() { step.value = 'free'; },
  };
}
