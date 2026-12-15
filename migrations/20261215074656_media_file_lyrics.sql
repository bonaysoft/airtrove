CREATE TABLE `media_file_lyrics` (
	`file_id` text PRIMARY KEY NOT NULL,
	`stem` text NOT NULL,
	`state` text NOT NULL,
	`source` text,
	`synced` integer DEFAULT false NOT NULL,
	`text` text,
	`translation` text,
	`checked_at` integer NOT NULL,
	`retry_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`file_id`) REFERENCES `jf_media_files`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "media_file_lyrics_state_check" CHECK("media_file_lyrics"."state" IN ('found', 'missing', 'failed')),
	CONSTRAINT "media_file_lyrics_source_check" CHECK("media_file_lyrics"."source" IN ('sidecar', 'tags', 'netease', 'qqmusic', 'kugou', 'kuwo', 'lrclib'))
);
--> statement-breakpoint
CREATE INDEX `media_file_lyrics_stem_idx` ON `media_file_lyrics` (`stem`);