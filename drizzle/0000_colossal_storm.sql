CREATE TABLE "migration_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"youtube_user_id" text NOT NULL,
	"spotify_playlist_id" text NOT NULL,
	"youtube_playlist_id" text,
	"playlist_name" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"encrypted_refresh_token" text,
	"total_tracks" integer DEFAULT 0 NOT NULL,
	"inserted_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"resume_after" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "migration_tracks" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"artist" text NOT NULL,
	"track_name" text NOT NULL,
	"duration_ms" integer,
	"youtube_video_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_message" text
);
--> statement-breakpoint
ALTER TABLE "migration_tracks" ADD CONSTRAINT "migration_tracks_job_id_migration_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."migration_jobs"("id") ON DELETE cascade ON UPDATE no action;