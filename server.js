import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getEnvConfig, validateEnv } from './src/config/env.js';
import { createAuthRouter } from './src/routes/auth.js';
import { createMigrateRouter } from './src/routes/migrate.js';

/**
 * Create and configure the Express application.
 * @param {object} [deps]
 */
export function createApp(deps = {}) {
  const config = deps.config || getEnvConfig();
  const app = express();

  app.use(cookieParser());
  app.use(cors({
    origin: config.frontendUrl,
    credentials: true
  }));
  app.use(express.json());

  app.use(createAuthRouter({ ...deps, config }));
  app.use(createMigrateRouter({ ...deps, config }));

  return app;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  validateEnv();
  const config = getEnvConfig();
  const app = createApp({ config });
  app.listen(config.port, () => {
    console.log(`Servidor rodando em ${config.port}`);
  });
}
