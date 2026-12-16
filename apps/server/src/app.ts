/**
 * 应用入口组装：本机限定的请求边界、来源与 Host 校验、中文错误处理、
 * 项目路由挂载点与应用工厂。环境变量的读取只放在入口文件，便于测试直接注入。
 */
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { APP_NAME } from '@tag-haven/shared';
import type { PrismaClient } from '@prisma/client';
import {
  errorBody,
  HTTP_STATUS,
  isLoopbackOrigin,
  registerLocalBoundary,
} from './middleware/local-boundary.js';
import {
  isValidProjectToken,
  registerProjectGuard,
} from './middleware/project-auth.js';

/** 项目路由统一挂载前缀；业务插件在子实例上注册相对路径 */
export const PROJECT_ROUTE_PREFIX = '/api/project';

/** 应用版本号 */
export const APP_VERSION = '0.1.0';

/** 允许的跨域预检缓存时间（秒） */
const CORS_MAX_AGE_SECONDS = 600;

/** 4xx 状态下框架默认英文提示对应的中文文案 */
const CLIENT_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  400: '请求参数无效',
  401: '未授权访问',
  403: '禁止访问',
  404: '接口不存在',
  405: '请求方法不允许',
  408: '请求超时',
  413: '请求体过大',
  415: '不支持的请求类型',
  429: '请求过于频繁',
};

/** 判断文本是否包含中文，用于区分业务中文错误与框架英文错误 */
function containsChinese(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

/**
 * 项目路由注册回调：由业务编排插件提供。
 * 传入的 app 已带 PROJECT_ROUTE_PREFIX 前缀，插件应注册相对路径。
 */
export type RegisterProjectRoutes = (
  app: FastifyInstance,
  deps: { prisma: PrismaClient; root: string },
) => Promise<void>;

/** 创建应用所需选项 */
export interface CreateAppOptions {
  /** 注入的 Prisma Client；模块初始化时创建并复用 */
  prisma: PrismaClient;
  /** 显式配置的项目专属根目录，必须是绝对路径；未配置时为 null */
  projectRoot: string | null;
  /** 显式配置的项目访问密钥；未配置或无效时为 null */
  projectToken: string | null;
  /** 业务路由注册回调；task-11 接线前可为空 */
  registerProjectRoutes?: RegisterProjectRoutes;
  /** 是否启用 Fastify 日志，默认启用；测试可传 false */
  logger?: boolean;
  /** 自定义日志输出目标；测试用来捕获日志并核对不泄漏敏感信息 */
  loggerStream?: { write(message: string): void };
}

/** 应用工厂返回值：Fastify 实例与配置状态 */
export interface CreatedApp {
  /** Fastify 实例 */
  app: FastifyInstance;
  /** 已生效的项目根目录；未配置时为 null */
  projectRoot: string | null;
  /** 已生效的项目访问密钥；未配置或无效时为 null */
  projectToken: string | null;
  /** 项目功能是否已完整接线 */
  projectReady: boolean;
}

/** 判断项目根目录配置是否可用：非空且为绝对路径 */
export function isUsableProjectRoot(root: string | null | undefined): root is string {
  if (typeof root !== 'string' || root.trim() === '') return false;
  return /^([A-Za-z]:[\\/]|\/|\\\\)/.test(root.trim());
}

/**
 * 创建 TagHaven 后端应用。
 * 项目根与密钥缺失或无效时仍启动健康检查与占位接口，但项目路由统一返回 503。
 */
export async function createApp(options: CreateAppOptions): Promise<CreatedApp> {
  const projectRoot = isUsableProjectRoot(options.projectRoot) ? options.projectRoot.trim() : null;
  const projectToken = isValidProjectToken(options.projectToken) ? options.projectToken : null;
  const projectReady = Boolean(projectRoot && projectToken && options.registerProjectRoutes);

  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            // 敏感头不进日志：去掉 Authorization 与 Cookie
            redact: {
              paths: ['req.headers.authorization', 'req.headers.cookie'],
              remove: true,
            },
            stream: options.loggerStream,
          },
    // 不信任 X-Forwarded-*，本机来源必须直接来自 TCP 对端
    trustProxy: false,
  });

  // 统一的错误处理：4xx 原样返回中文文案，5xx 对外只给固定文案。
  app.setErrorHandler((error, request, reply) => {
    const errorWithStatus = error as { statusCode?: unknown; message?: unknown };
    const statusCode =
      typeof errorWithStatus.statusCode === 'number'
        ? errorWithStatus.statusCode
        : HTTP_STATUS.internalError;
    if (statusCode >= 400 && statusCode < 500) {
      const rawMessage =
        typeof errorWithStatus.message === 'string' && errorWithStatus.message !== ''
          ? errorWithStatus.message
          : '请求无效';
      // 业务错误自带中文文案时原样返回；框架的英文内部提示不出现在响应中
      const message = containsChinese(rawMessage)
        ? rawMessage
        : (CLIENT_ERROR_MESSAGES[statusCode] ?? '请求无效');
      return reply.status(statusCode).send(errorBody(statusCode, message));
    }
    request.log.error({ err: error }, '请求处理失败');
    return reply
      .status(HTTP_STATUS.internalError)
      .send(errorBody(HTTP_STATUS.internalError, '服务器内部错误'));
  });

  // 未找到路由时使用统一的中文 404 响应。
  app.setNotFoundHandler((_request, reply) => {
    return reply
      .status(HTTP_STATUS.notFound)
      .send(errorBody(HTTP_STATUS.notFound, '接口不存在'));
  });

  // 来源、Host 与回环校验放在最外层，先于业务与 CORS 生效。
  registerLocalBoundary(app);

  await app.register(cors, {
    origin: (origin, callback) => {
      // 只对明确的本机回环来源放开跨域；不带 Origin 的同源或本机工具请求由边界钩子校验
      callback(null, origin !== undefined && isLoopbackOrigin(origin) ? origin : false);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    credentials: false,
    maxAge: CORS_MAX_AGE_SECONDS,
  });

  // 健康检查与占位接口保持不变。
  app.get('/api/health', async () => {
    return {
      status: 'ok',
      app: APP_NAME,
      version: APP_VERSION,
    };
  });

  app.get('/api/placeholder', async () => {
    // 空程序占位接口，证明后端、Prisma 与共享包链路已打通。
    const meta = await options.prisma.appMeta.upsert({
      where: { id: 'default' },
      update: {},
      create: { id: 'default' },
    });
    return {
      message: 'TagHaven server is ready.',
      appMeta: meta,
    };
  });

  // 项目路径守卫在根实例上按前缀生效，未注册业务路由时也能返回 401/503。
  registerProjectGuard(app, { ready: projectReady, token: projectToken }, PROJECT_ROUTE_PREFIX);

  // 项目路由统一前缀：业务插件注册相对路径。
  await app.register(
    async (instance) => {
      if (projectReady && projectRoot && options.registerProjectRoutes) {
        await options.registerProjectRoutes(instance, {
          prisma: options.prisma,
          root: projectRoot,
        });
      }
    },
    { prefix: PROJECT_ROUTE_PREFIX },
  );

  return {
    app,
    projectRoot,
    projectToken,
    projectReady,
  };
}
