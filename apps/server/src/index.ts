import Fastify from 'fastify';
import cors from '@fastify/cors';
import { APP_NAME } from '@tag-haven/shared';
import { PrismaClient } from '@prisma/client';

const app = Fastify({
  logger: {
    transport:
      process.env.NODE_ENV === 'production'
        ? undefined
        : {
            target: 'pino-pretty',
            options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
          },
  },
});

const prisma = new PrismaClient();

await app.register(cors, {
  // 空程序阶段先放开本地跨域；Web 部署时按文档改为严格 CORS 配置。
  origin: true,
});

app.get('/api/health', async () => {
  return {
    status: 'ok',
    app: APP_NAME,
    version: '0.1.0',
  };
});

app.get('/api/placeholder', async () => {
  // 空程序占位接口，证明后端、Prisma 与共享包链路已打通。
  const meta = await prisma.appMeta.upsert({
    where: { id: 'default' },
    update: {},
    create: { id: 'default' },
  });
  return {
    message: 'TagHaven server is ready.',
    appMeta: meta,
  };
});

const port = Number(process.env.PORT ?? (process.env.APP_MODE === 'electron' ? 0 : 3000));
const host = process.env.HOST ?? '127.0.0.1';

try {
  await app.listen({ port, host });
  const address = app.server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`TagHaven server listening on http://${host}:${actualPort}`);
} catch (err) {
  app.log.error(err);
  await prisma.$disconnect();
  process.exit(1);
}

const shutdown = async () => {
  await app.close();
  await prisma.$disconnect();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
