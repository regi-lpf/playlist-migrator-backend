const QUOTA_EXCEEDED_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded']);
const QUOTA_KEY_TTL_SECONDS = 172800;

const pacificDateTimeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});

/**
 * Extract Pacific wall-clock date/time components from a Date instance.
 * @param {Date} date
 */
function getPacificParts(date) {
  const parts = pacificDateTimeFormatter.formatToParts(date);
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return map;
}

/**
 * Determine whether an error represents a YouTube API 403 quota exhaustion error.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isQuotaExceededError(error) {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const statusCode = error.code ?? error.status ?? error.response?.status;
  if (statusCode !== 403) {
    return false;
  }

  const apiErrors = error.errors || error.response?.data?.error?.errors || [];
  if (Array.isArray(apiErrors) && apiErrors.some((entry) => QUOTA_EXCEEDED_REASONS.has(entry?.reason))) {
    return true;
  }

  return typeof error.message === 'string' && /quota/i.test(error.message);
}

/**
 * Compute the next 00:00:00 in America/Los_Angeles (handling PST and PDT) plus optional jitter.
 * @param {Date} [now]
 * @param {number} [jitterMs]
 * @returns {Date}
 */
export function getNextMidnightPacificDate(now = new Date(), jitterMs = 30000) {
  const { year, month, day } = getPacificParts(now);
  const targetPacificAsUtc = Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0);

  // Start at 08:00 UTC (PST midnight) and adjust using the actual America/Los_Angeles offset at that instant.
  let candidateMs = targetPacificAsUtc + 8 * 60 * 60 * 1000;
  const actualParts = getPacificParts(new Date(candidateMs));
  const actualPacificAsUtc = Date.UTC(
    actualParts.year,
    actualParts.month - 1,
    actualParts.day,
    actualParts.hour % 24,
    actualParts.minute,
    actualParts.second
  );

  candidateMs -= actualPacificAsUtc - targetPacificAsUtc;
  return new Date(candidateMs + jitterMs);
}

/**
 * Format a Date into its Pacific calendar date key (`YYYY-MM-DD`).
 * @param {Date} [now]
 * @returns {string}
 */
export function getPacificDateKey(now = new Date()) {
  const { year, month, day } = getPacificParts(now);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Create a daily YouTube quota tracker backed by Redis or an in-memory fallback Map.
 * @param {{ get: (key: string) => Promise<string | null>, incrby: (key: string, amount: number) => Promise<number>, expire: (key: string, seconds: number) => Promise<number> } | null} [redis]
 */
export function createQuotaTracker(redis = null) {
  const memoryCounters = new Map();

  const buildKey = (now = new Date()) => `quota:youtube:${getPacificDateKey(now)}`;

  async function getUsed(now = new Date()) {
    const key = buildKey(now);
    if (redis) {
      const raw = await redis.get(key);
      const parsed = Number.parseInt(raw ?? '0', 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    return memoryCounters.get(key) || 0;
  }

  async function canSpend(units, dailyLimit, now = new Date()) {
    if (!(dailyLimit > 0)) {
      return true;
    }
    return (await getUsed(now)) + units <= dailyLimit;
  }

  async function recordSpend(units, now = new Date()) {
    const key = buildKey(now);
    if (redis) {
      const nextTotal = await redis.incrby(key, units);
      await redis.expire(key, QUOTA_KEY_TTL_SECONDS);
      return nextTotal;
    }
    const nextTotal = (memoryCounters.get(key) || 0) + units;
    memoryCounters.set(key, nextTotal);
    return nextTotal;
  }

  return {
    getUsed,
    canSpend,
    recordSpend
  };
}
