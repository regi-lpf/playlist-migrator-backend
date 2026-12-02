import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { migrationJobs, migrationTracks } from './schema.js';

const ACTIVE_JOB_STATUSES = ['queued', 'running', 'paused_quota'];
const FAILED_TRACK_STATUSES = ['failed', 'not_found'];

/**
 * Update fields on a migration job row and bump updatedAt.
 * @param {object} db
 * @param {string} jobId
 * @param {object} fields
 */
async function updateJobFields(db, jobId, fields) {
  const [updated] = await db
    .update(migrationJobs)
    .set({
      ...fields,
      updatedAt: new Date()
    })
    .where(eq(migrationJobs.id, jobId))
    .returning();

  return updated ?? null;
}

/**
 * Create a repository for migration jobs and their tracks backed by Drizzle ORM.
 * @param {object} db
 */
export function createJobsRepository(db) {
  if (!db) {
    throw new Error('A Drizzle db instance is required to create the jobs repository');
  }

  return {
    /**
     * Create a migration job and insert its initial tracks in a single transaction.
     */
    async createJobWithTracks({
      youtubeUserId,
      spotifyPlaylistId,
      youtubePlaylistId = null,
      playlistName,
      encryptedRefreshToken = null,
      tracks = []
    }) {
      return db.transaction(async (tx) => {
        const [job] = await tx
          .insert(migrationJobs)
          .values({
            youtubeUserId,
            spotifyPlaylistId,
            youtubePlaylistId,
            playlistName,
            status: 'queued',
            encryptedRefreshToken,
            totalTracks: tracks.length
          })
          .returning();

        if (tracks.length > 0) {
          const trackRows = tracks.map((track, index) => ({
            jobId: job.id,
            position: track.position ?? index,
            artist: track.artist ?? '',
            trackName: track.trackName ?? track.track,
            durationMs: track.durationMs ?? null,
            status: 'pending'
          }));

          await tx.insert(migrationTracks).values(trackRows);
        }

        return job;
      });
    },

    /**
     * Find an active (queued, running, or paused_quota) migration job for a YouTube user.
     */
    async findActiveJobForUser(youtubeUserId) {
      const rows = await db
        .select()
        .from(migrationJobs)
        .where(
          and(
            eq(migrationJobs.youtubeUserId, youtubeUserId),
            inArray(migrationJobs.status, ACTIVE_JOB_STATUSES)
          )
        )
        .orderBy(desc(migrationJobs.createdAt))
        .limit(1);

      return rows[0] ?? null;
    },

    /**
     * Fetch a migration job by ID.
     */
    async getJobById(jobId) {
      const rows = await db
        .select()
        .from(migrationJobs)
        .where(eq(migrationJobs.id, jobId))
        .limit(1);

      return rows[0] ?? null;
    },

    /**
     * Fetch public status for a job, including failed/not_found tracks, without exposing tokens.
     */
    async getJobStatus(jobId) {
      const [job] = await db
        .select({
          id: migrationJobs.id,
          status: migrationJobs.status,
          playlistName: migrationJobs.playlistName,
          totalTracks: migrationJobs.totalTracks,
          insertedCount: migrationJobs.insertedCount,
          failedCount: migrationJobs.failedCount,
          youtubePlaylistId: migrationJobs.youtubePlaylistId,
          resumeAfter: migrationJobs.resumeAfter,
          errorMessage: migrationJobs.errorMessage
        })
        .from(migrationJobs)
        .where(eq(migrationJobs.id, jobId))
        .limit(1);

      if (!job) {
        return null;
      }

      const failedTracks = await db
        .select({
          position: migrationTracks.position,
          artist: migrationTracks.artist,
          trackName: migrationTracks.trackName,
          status: migrationTracks.status,
          errorMessage: migrationTracks.errorMessage
        })
        .from(migrationTracks)
        .where(
          and(
            eq(migrationTracks.jobId, jobId),
            inArray(migrationTracks.status, FAILED_TRACK_STATUSES)
          )
        )
        .orderBy(asc(migrationTracks.position));

      return {
        jobId: job.id,
        status: job.status,
        playlistName: job.playlistName,
        totalTracks: job.totalTracks,
        insertedCount: job.insertedCount,
        failedCount: job.failedCount,
        youtubePlaylistUrl: job.youtubePlaylistId
          ? `https://www.youtube.com/playlist?list=${job.youtubePlaylistId}`
          : null,
        resumeAfter: job.resumeAfter ?? null,
        errorMessage: job.errorMessage ?? null,
        failedTracks
      };
    },

    /**
     * Transition a job to running status.
     */
    async setJobRunning(jobId) {
      return updateJobFields(db, jobId, {
        status: 'running',
        errorMessage: null
      });
    },

    /**
     * Store the created or resolved YouTube playlist ID on the job.
     */
    async setYoutubePlaylistId(jobId, youtubePlaylistId) {
      return updateJobFields(db, jobId, { youtubePlaylistId });
    },

    /**
     * Fetch the next batch of pending tracks ordered by position ascending.
     */
    async getNextPendingTracks(jobId, limit = 50) {
      return db
        .select()
        .from(migrationTracks)
        .where(
          and(
            eq(migrationTracks.jobId, jobId),
            eq(migrationTracks.status, 'pending')
          )
        )
        .orderBy(asc(migrationTracks.position))
        .limit(limit);
    },

    /**
     * Update a track's status and atomically increment the job's inserted or failed counter.
     */
    async markTrackStatus(jobId, trackId, { status, youtubeVideoId = null, errorMessage = null }) {
      return db.transaction(async (tx) => {
        const [updatedTrack] = await tx
          .update(migrationTracks)
          .set({
            status,
            youtubeVideoId,
            errorMessage
          })
          .where(
            and(
              eq(migrationTracks.id, trackId),
              eq(migrationTracks.jobId, jobId)
            )
          )
          .returning();

        if (!updatedTrack) {
          return null;
        }

        const jobUpdate = { updatedAt: new Date() };
        if (status === 'inserted') {
          jobUpdate.insertedCount = sql`${migrationJobs.insertedCount} + 1`;
        } else if (FAILED_TRACK_STATUSES.includes(status)) {
          jobUpdate.failedCount = sql`${migrationJobs.failedCount} + 1`;
        }

        await tx
          .update(migrationJobs)
          .set(jobUpdate)
          .where(eq(migrationJobs.id, jobId));

        return updatedTrack;
      });
    },

    /**
     * Pause a job due to YouTube API quota exhaustion and record when it can resume.
     */
    async pauseJobForQuota(jobId, resumeAfterDate) {
      return updateJobFields(db, jobId, {
        status: 'paused_quota',
        resumeAfter: resumeAfterDate
      });
    },

    /**
     * Mark a job completed and clear sensitive or transient scheduling fields.
     */
    async completeJob(jobId) {
      return updateJobFields(db, jobId, {
        status: 'completed',
        errorMessage: null,
        encryptedRefreshToken: null,
        resumeAfter: null
      });
    },

    /**
     * Mark a job failed and clear sensitive or transient scheduling fields.
     */
    async failJob(jobId, errorMessage = null) {
      return updateJobFields(db, jobId, {
        status: 'failed',
        errorMessage,
        encryptedRefreshToken: null,
        resumeAfter: null
      });
    }
  };
}
