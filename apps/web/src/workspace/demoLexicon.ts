/** 示例预设和常用组的修改只作用于本次会话清单，不改文件上的标签名称。 */
import { computed, type Ref } from 'vue';
import type { ProjectManifest, PublicFile } from '../api/project';
import { t } from '../i18n';
import { tagCountsOf, usedTagsOf } from './model';
import { normalizeText, sanitizeTagName } from './normalize';
import type { Feedback } from './types';
import { deleteImpactOf, movedGroupIds, type LexiconController } from './useWorkspaceReal';

/** 复用工作台编辑器需要的操作，不调用项目请求。 */
export function demoLexicon(
  manifest: Ref<ProjectManifest>, files: Ref<PublicFile[]>, feedback: Ref<Feedback | null>,
): LexiconController {
  const tags = computed(() => manifest.value.tags);
  const groups = computed(() => manifest.value.groups);
  let serial = 0;

  /** 校验当前集合内的名称，改名时忽略自身。 */
  function validName(raw: string, items: { id: string; name: string }[], id?: string) {
    const name = sanitizeTagName(raw);
    if (!name || items.some((item) => item.id !== id && normalizeText(item.name) === normalizeText(name))) {
      feedback.value = { ok: false, message: t('demo.invalidName') };
      return null;
    }
    return name;
  }

  /** 同步清单版本与工作台反馈。 */
  function saved(message: string): true {
    manifest.value.revision++;
    manifest.value.updatedAt = new Date().toISOString();
    feedback.value = { ok: true, message };
    return true;
  }

  return {
    tags, groups,
    tagFileCounts: computed(() => Object.fromEntries(
      tagCountsOf(manifest.value, usedTagsOf(files.value)).map(({ tag, fileCount }) => [tag.id, fileCount]),
    )),
    deleteImpact: (id) => deleteImpactOf(manifest.value, files.value, id),
    async createTag(raw, color) {
      const name = validName(raw, tags.value);
      if (!name) return false;
      tags.value.push({ id: `demo-tag-${++serial}`, name, color });
      return saved(t('real.tagCreated', { name }));
    },
    async renameTag(id, raw, color) {
      const tag = tags.value.find((item) => item.id === id);
      const name = validName(raw, tags.value, id);
      if (!tag || !name) return false;
      tag.name = name;
      if (color) tag.color = color;
      return saved(t('real.tagUpdated', { name }));
    },
    async deleteTag(id) {
      const tag = tags.value.find((item) => item.id === id);
      if (!tag) return false;
      manifest.value.tags = tags.value.filter((item) => item.id !== id);
      for (const group of groups.value) group.tagIds = group.tagIds.filter((key) => key !== id);
      return saved(t('real.tagDeleted', { name: tag.name }));
    },
    async createGroup(raw) {
      const name = validName(raw, groups.value);
      if (!name) return false;
      groups.value.push({ id: `demo-group-${++serial}`, name, tagIds: [] });
      return saved(t('real.groupCreated', { name }));
    },
    async renameGroup(id, raw) {
      const group = groups.value.find((item) => item.id === id);
      const name = validName(raw, groups.value, id);
      if (!group || !name) return false;
      group.name = name;
      return saved(t('real.groupRenamed', { name }));
    },
    async setGroupTags(id, ids) {
      const group = groups.value.find((item) => item.id === id);
      if (!group || ids.some((key) => !tags.value.some((item) => item.id === key))) return false;
      group.tagIds = [...new Set(ids)];
      return saved(t('real.groupMembersUpdated', { name: group.name }));
    },
    async moveGroup(id, direction) {
      const order = movedGroupIds(groups.value.map((group) => group.id), id, direction);
      if (!order) return false;
      const byId = new Map(groups.value.map((group) => [group.id, group]));
      manifest.value.groups = order.map((key) => byId.get(key)!);
      return saved(t('real.groupOrderAdjusted'));
    },
    async deleteGroup(id) {
      const group = groups.value.find((item) => item.id === id);
      if (!group) return false;
      manifest.value.groups = groups.value.filter((item) => item.id !== id);
      return saved(t('real.groupDeleted', { name: group.name }));
    },
  };
}
