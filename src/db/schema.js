import {
  pgTable,
  uuid,
  text,
  integer,
  serial,
  timestamp
} from 'drizzle-orm/pg-core';

export const migrationJobs = pgTable('migration_jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  youtubeUserId: text('youtube_user_id').notNull(),
  spotifyPlaylistId: text('spotify_playlist_id').notNull(),
  youtubePlaylistId: text('youtube_playlist_id'),
  playlistName: text('playlist_name').notNull(),
  status: text('status').notNull().default('queued'),
  encryptedRefreshToken: text('encrypted_refresh_token'),
  totalTracks: integer('total_tracks').notNull().default(0),
  insertedCount: integer('inserted_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  resumeAfter: timestamp('resume_after', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

export const migrationTracks = pgTable('migration_tracks', {
  id: serial('id').primaryKey(),
  jobId: uuid('job_id')
    .notNull()
    .references(() => migrationJobs.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  artist: text('artist').notNull(),
  trackName: text('track_name').notNull(),
  durationMs: integer('duration_ms'),
  youtubeVideoId: text('youtube_video_id'),
  status: text('status').notNull().default('pending'),
  errorMessage: text('error_message')
});
