import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getEnvConfig, validateEnv } from './src/config/env.js';
import { createDb } from './src/db/index.js';
import { createJobsRepository } from './src/db/jobsRepository.js';
import { createRedisConnection, createMigrationQueue } from './src/queue/migrationQueue.js';
import { startMigrationWorker, createShutdownHandler } from './src/worker.js';
export { createShutdownHandler };
import { createHealthRouter } from './src/routes/health.js';
import { createAuthRouter } from './src/routes/auth.js';
import { createMigrateRouter } from './src/routes/migrate.js';
import { createJobsRouter } from './src/routes/jobs.js';

/**
 * Create and configure the Express application.
 * @param {object} [deps]
 */
export function createApp(deps = {}) {
  const config = deps.config || getEnvConfig();
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const allowedOriginSet = new Set(
    Array.isArray(config.allowedOrigins) && config.allowedOrigins.length > 0
      ? config.allowedOrigins
      : [String(config.frontendUrl || '').replace(/\/+$/, '')].filter(Boolean)
  );

  app.use(cookieParser());
  app.use(cors({
    origin(origin, cb) {
      if (!origin || allowedOriginSet.has(origin)) {
        return cb(null, true);
      }
      return cb(null, false);
    },
    credentials: true
  }));
  app.use(express.json({ limit: '16kb' }));

  app.use(createHealthRouter());
  app.use(createAuthRouter({ ...deps, config }));
  app.use(createMigrateRouter({ ...deps, config }));
  app.use(createJobsRouter({ ...deps, config }));

  return app;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  validateEnv();
  const config = getEnvConfig();
  const { pool, db } = createDb(config.databaseUrl);
  const jobsRepo = createJobsRepository(db);
  const redisConnection = createRedisConnection(config.redisUrl);
  const migrationQueue = createMigrationQueue(redisConnection);

  const app = createApp({ config, pool, db, jobsRepo, migrationQueue, redis: redisConnection });

  let worker = null;
  let workerConnection = null;
  if (config.runWorker) {
    workerConnection = createRedisConnection(config.redisUrl);
    worker = startMigrationWorker({
      config,
      jobsRepo,
      migrationQueue,
      connection: workerConnection,
      redis: redisConnection
    });
  }

  const server = app.listen(config.port, () => {
    console.log(`Servidor rodando em ${config.port}`);
  });

  const shutdown = createShutdownHandler({
    server,
    worker,
    migrationQueue,
    redisConnections: [redisConnection, workerConnection].filter(Boolean),
    pool
  });

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      shutdown(signal).then(
        () => process.exit(0),
        (err) => {
          console.error(`Error during ${signal} shutdown:`, err);
          process.exit(1);
        }
      );
    });
  }
}
