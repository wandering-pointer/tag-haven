/**
 * 应用入口组装：本机限定的请求边界、可信来源与 Host 校验、中文错误处理、
 * 项目路由挂载点与应用工厂。环境变量的读取只放在入口文件，便于测试直接注入。
 */
import { registerCaptureRoutes } from './routes/capture.js';
import type { ProjectRouteDeps, ProjectServicePool } from './routes/project.js';
import type { ProjectService } from './services/project.js';
import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { APP_NAME } from '@tag-haven/shared';
import type { PrismaClient } from '@prisma/client';
import { RecentProjects } from './repositories/recent-projects.js';
import { parseLocaleTag } from './lib/locale-config.js';
import { hasProjectClientHeader, PROJECT_CLIENT_HEADER } from './middleware/project-auth.js';
import {
  errorBody,
  HTTP_STATUS,
  isTrustedOrigin,
  normalizeTrustedOrigins,
  registerLocalBoundary,
} from './middleware/local-boundary.js';
import {
  isUsableProjectRoot,
  registerProjectGuard,
} from './middleware/project-auth.js';

export { isUsableProjectRoot } from './middleware/project-auth.js';

/** 项目路由统一挂载前缀；业务插件在子实例上注册相对路径 */
export const PROJECT_ROUTE_PREFIX = '/api/project';

/** 开发态直接读取根清单，编译后的独立服务只依赖随包生成的版本标记。 */
export const APP_VERSION: string = import.meta.url.endsWith('.ts')
  ? JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version
  : readFileSync(new URL('./version.txt', import.meta.url), 'utf8').trim();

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
 * `root` 是启动配置的默认项目根目录；单个请求的实际根目录由请求头解析后绑定到请求上。
 */
export type RegisterProjectRoutes = (
  app: FastifyInstance,
  deps: Pick<ProjectRouteDeps, 'prisma' | 'root' | 'recent' | 'bindCapturePool'>,
) => Promise<void>;

/** 创建应用所需选项 */
export interface CreateAppOptions {
  /** 测试专用的临时库；生产不注入全局连接。 */
  prisma?: PrismaClient;
  /** 本机最近项目记录目录，测试未指定时不读写用户配置。 */
  globalDirectory?: string;
  /** 桌面托管模式会记住常驻项目的连接端口。 */
  desktop?: boolean;
  /** 显式配置的默认项目根目录，必须是绝对路径；未配置时为 null */
  projectRoot: string | null;
  /** 可信页面来源列表；未提供时只信任默认的 Vite 开发页面来源 */
  trustedOrigins?: readonly string[];
  /** 业务路由注册回调；未提供时项目前缀统一返回 503 */
  registerProjectRoutes?: RegisterProjectRoutes;
  /** 是否启用 Fastify 日志，默认启用；测试可传 false */
  logger?: boolean;
  /** 自定义日志输出目标；测试用来捕获日志并核对不泄漏敏感信息 */
  loggerStream?: { write(message: string): void };
  /** 界面语言配置的原始语言标签；未配置、无效或省略时为 null */
  locale?: string | null;
}

/** 应用工厂返回值：Fastify 实例与配置状态 */
export interface CreatedApp {
  /** Fastify 实例 */
  app: FastifyInstance;
  /** 已生效的默认项目根目录；未配置时为 null */
  projectRoot: string | null;
  /** 项目功能是否已完整接线 */
  projectReady: boolean;
}

/**
 * 创建 TagHaven 后端应用。
 * 默认项目根未配置或无效时仍启动健康检查、占位接口与项目路由，
 * 但请求既未带项目根头、也没有默认根时项目接口返回 503。
 */
export async function createApp(options: CreateAppOptions): Promise<CreatedApp> {
  const projectRoot = isUsableProjectRoot(options.projectRoot) ? options.projectRoot.trim() : null;
  const projectReady = Boolean(options.registerProjectRoutes);
  const trustedOrigins = normalizeTrustedOrigins(options.trustedOrigins);
  const configuredLocale = parseLocaleTag(options.locale) ?? null;

  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            // 敏感头不进日志：去掉 Cookie 与携带绝对路径的项目根目录头
            redact: {
              paths: ['req.headers.cookie', 'req.headers["x-taghaven-root"]'],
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
  registerLocalBoundary(app, trustedOrigins);

  await app.register(cors, {
    origin: (origin, callback) => {
      // 只对显式可信的回环来源放开跨域，不放行任意回环端口
      callback(null, origin !== undefined && isTrustedOrigin(origin, trustedOrigins) ? origin : false);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Taghaven-Client', 'X-Taghaven-Root'],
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

  // 界面语言配置与健康检查同级：不要求项目请求头，由页面在缺少桌面桥接时读取。
  app.get('/api/locale', async () => {
    return { locale: configuredLocale };
  });

  const testClient = options.prisma;
  if (testClient) app.get('/api/placeholder', async () => {
    // 空程序占位接口，证明后端、Prisma 与共享包链路已打通。
    const meta = await testClient.appMeta.upsert({
      where: { id: 'default' },
      update: {},
      create: { id: 'default' },
    });
    return {
      message: 'TagHaven server is ready.',
      appMeta: meta,
    };
  });

  const recent = options.globalDirectory ? new RecentProjects(options.globalDirectory) : undefined;
  if (recent) {
    await app.register(async (instance) => {
      instance.addHook('onRequest', async (request, reply) => {
        if (!hasProjectClientHeader(request.headers[PROJECT_CLIENT_HEADER])) {
          return reply.code(403).send(errorBody(403, '仅允许本机客户端访问最近项目'));
        }
        reply.header('Cache-Control', 'no-store');
      });
      instance.get('/api/recent-projects', async () => recent.list());
      instance.delete('/api/recent-projects', async (request, reply) => {
        const root = (request.body as { root?: string } | null)?.root;
        if (!isUsableProjectRoot(root)) return reply.code(400).send(errorBody(400, '项目路径无效'));
        return recent.update(root);
      });
    });
  }

  // 项目路径守卫在根实例上按前缀生效，即使未接入业务路由也能给出稳定状态码。
  registerProjectGuard(
    app,
    { ready: projectReady, defaultRoot: projectRoot },
    PROJECT_ROUTE_PREFIX,
  );

  // 项目路由统一前缀：业务插件注册相对路径。
  if (projectReady && options.registerProjectRoutes) {
    const registerRoutes = options.registerProjectRoutes;
    const directory = options.globalDirectory;
    let pool: ProjectServicePool<ProjectService> | undefined;
    await app.register(
      async (instance) => {
        await registerRoutes(instance, {
          prisma: options.prisma,
          recent,
          bindCapturePool: (value) => { pool = value; },
          root: projectRoot,
        });
      },
      { prefix: PROJECT_ROUTE_PREFIX },
    );
    if (directory && pool) registerCaptureRoutes(app, directory, pool, options.desktop);
  }

  return {
    app,
    projectRoot,
    projectReady,
  };
}
