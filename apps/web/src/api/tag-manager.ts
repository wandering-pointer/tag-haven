/**
 * 标签与快捷组管理接口的请求函数。
 *
 * 只覆盖项目清单里词典项的增删改与排序：新建、改名、停用标签，新建、改名、删除快捷组，
 * 替换组成员与重排全部快捷组。每次写入都带调用者所见的清单修订号，版本不一致时服务端返回 409，
 * 由状态层重新载入。类型与 `apps/server/src/services/project.ts` 的响应保持一致；
 * 密钥只通过 `withProjectToken` 附加在这一次请求上，不设置任何全局凭据。
 */
import axios, { type AxiosRequestConfig } from 'axios';
import { ApiNotReadyError, requestApi, withProjectToken } from './client';
import { ProjectRequestError, type LexiconMutationResponse } from './project';

/** 项目接口在 API 基址下的路径前缀。 */
const PROJECT_PREFIX = '/project';

/** 后端表示清单或名称冲突的 HTTP 状态码。 */
export const HTTP_CONFLICT = 409;

/** 带修订号的写入请求公共字段。 */
interface RevisionBody {
  /** 调用者所见的项目清单修订号。 */
  expectedRevision: number;
}

/** 新建或改名时的请求体。 */
interface NameBody extends RevisionBody {
  /** 显示名；服务端按名称规则裁剪并校验。 */
  name: string;
}

/** 新建快捷组时的请求体。 */
interface CreateGroupBody extends NameBody {
  /** 组成员，按组内顺序；省略时为空组。 */
  tagIds?: string[];
}

/** 替换快捷组成员时的请求体。 */
interface GroupTagsBody extends RevisionBody {
  /** 组成员，数组顺序即组内顺序。 */
  tagIds: string[];
}

/** 重排全部快捷组时的请求体。 */
interface GroupOrderBody extends RevisionBody {
  /** 全部现有快捷组标识的一个排列。 */
  groupIds: string[];
}

/** 后端返回的错误体形状。 */
interface ErrorBody {
  /** 状态码。 */
  statusCode?: unknown;
  /** 中文原因。 */
  message?: unknown;
}

/**
 * 把请求异常转成带状态码的项目请求错误；桌面端未就绪错误原样抛出。
 * `api/project.ts` 的同类转换没有导出，这里按同一规则写一份，行为保持一致。
 */
function toLexiconError(error: unknown): unknown {
  if (error instanceof ApiNotReadyError) {
    return error;
  }
  if (axios.isAxiosError(error)) {
    const response = error.response;
    if (response === undefined) {
      return new ProjectRequestError(0, '无法连接本机后端服务');
    }
    const body = (response.data ?? {}) as ErrorBody;
    const message =
      typeof body.message === 'string' && body.message !== ''
        ? body.message
        : `请求失败（${response.status}）`;
    return new ProjectRequestError(response.status, message);
  }
  return new ProjectRequestError(0, error instanceof Error ? error.message : String(error));
}

/** 发一次带密钥的词典写入请求；失败时抛出 `ProjectRequestError` 或 `ApiNotReadyError`。 */
async function send<T>(config: AxiosRequestConfig, token: string): Promise<T> {
  try {
    const { data } = await requestApi<T>(withProjectToken(config, token));
    return data;
  } catch (error) {
    throw toLexiconError(error);
  }
}

/** 标识在路径里的安全写法。 */
function pathOf(identifier: string): string {
  return encodeURIComponent(identifier);
}

/** 新建标签。 */
export function createTag(token: string, body: NameBody): Promise<LexiconMutationResponse> {
  return send<LexiconMutationResponse>(
    { method: 'POST', url: `${PROJECT_PREFIX}/tags`, data: body },
    token,
  );
}

/** 标签改名。 */
export function renameTag(
  token: string,
  tagId: string,
  body: NameBody,
): Promise<LexiconMutationResponse> {
  return send<LexiconMutationResponse>(
    { method: 'PATCH', url: `${PROJECT_PREFIX}/tags/${pathOf(tagId)}`, data: body },
    token,
  );
}

/** 停用标签：保留词典项，并把它移出所有快捷组。 */
export function retireTag(
  token: string,
  tagId: string,
  body: RevisionBody,
): Promise<LexiconMutationResponse> {
  return send<LexiconMutationResponse>(
    { method: 'POST', url: `${PROJECT_PREFIX}/tags/${pathOf(tagId)}/retire`, data: body },
    token,
  );
}

/** 新建快捷组。 */
export function createGroup(
  token: string,
  body: CreateGroupBody,
): Promise<LexiconMutationResponse> {
  return send<LexiconMutationResponse>(
    { method: 'POST', url: `${PROJECT_PREFIX}/groups`, data: body },
    token,
  );
}

/** 快捷组改名。 */
export function renameGroup(
  token: string,
  groupId: string,
  body: NameBody,
): Promise<LexiconMutationResponse> {
  return send<LexiconMutationResponse>(
    { method: 'PATCH', url: `${PROJECT_PREFIX}/groups/${pathOf(groupId)}`, data: body },
    token,
  );
}

/** 整体替换快捷组成员并保持给定顺序。 */
export function setGroupTags(
  token: string,
  groupId: string,
  body: GroupTagsBody,
): Promise<LexiconMutationResponse> {
  return send<LexiconMutationResponse>(
    { method: 'PUT', url: `${PROJECT_PREFIX}/groups/${pathOf(groupId)}/tags`, data: body },
    token,
  );
}

/** 按给定顺序重排全部快捷组。 */
export function reorderGroups(
  token: string,
  body: GroupOrderBody,
): Promise<LexiconMutationResponse> {
  return send<LexiconMutationResponse>(
    { method: 'PUT', url: `${PROJECT_PREFIX}/groups/order`, data: body },
    token,
  );
}

/** 删除快捷组；组内标签与文件上已有的赋标不受影响。 */
export function deleteGroup(
  token: string,
  groupId: string,
  body: RevisionBody,
): Promise<LexiconMutationResponse> {
  return send<LexiconMutationResponse>(
    {
      method: 'DELETE',
      url: `${PROJECT_PREFIX}/groups/${pathOf(groupId)}`,
      data: body,
      headers: { 'Content-Type': 'application/json' },
    },
    token,
  );
}
