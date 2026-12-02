const QUOTA_EXCEEDED_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded']);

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
