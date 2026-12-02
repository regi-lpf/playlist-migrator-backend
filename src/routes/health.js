import { Router } from 'express';

/**
 * Create Express router for health check endpoint.
 */
export function createHealthRouter() {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  return router;
}
