import IORedis from 'ioredis';
import { Queue } from 'bullmq';

export const MIGRATION_QUEUE_NAME = 'playlist-migration';

/**
 * Create a Redis connection configured for BullMQ (supports rediss:// TLS for Upstash).
 * @param {string} redisUrl
 * @returns {IORedis}
 */
export function createRedisConnection(redisUrl) {
  if (!redisUrl || typeof redisUrl !== 'string') {
    throw new Error('REDIS_URL is required to create a Redis connection');
  }

  return new IORedis(redisUrl, {
    maxRetriesPerRequest: null,
    tls: redisUrl?.startsWith('rediss://') ? {} : undefined
  });
}

/**
 * Create the BullMQ queue used for asynchronous playlist migration jobs.
 * @param {IORedis} connection
 * @returns {Queue}
 */
export function createMigrationQueue(connection) {
  return new Queue(MIGRATION_QUEUE_NAME, { connection });
}

/**
 * Enqueue or schedule a migration job in BullMQ.
 * Uses a distinct resume jobId when delayed so re-enqueueing from inside an active job never collides.
 * @param {Queue} queue
 * @param {string} jobId
 * @param {number} [delayMs]
 */
export async function enqueueMigrationJob(queue, jobId, delayMs = 0) {
  return queue.add(
    'migrate-playlist',
    { jobId },
    {
      jobId: delayMs > 0 ? `${jobId}:resume:${Date.now()}` : jobId,
      delay: delayMs > 0 ? delayMs : undefined,
      removeOnComplete: true,
      removeOnFail: 100
    }
  );
}
