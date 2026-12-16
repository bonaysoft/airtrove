CREATE TABLE `song_identities` (
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`song_key` text NOT NULL,
	`album_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`item_id`) REFERENCES `jf_media_items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `song_identities_item_live_idx` ON `song_identities` (`item_id`) WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX `song_identities_song_live_idx` ON `song_identities` (`song_key`) WHERE deleted_at IS NULL;--> statement-breakpoint
INSERT INTO `song_identities` (`id`, `item_id`, `song_key`, `album_key`, `created_at`, `updated_at`)
SELECT `id`, `item_id`, `recording_key`, `album_key`, `created_at`, `updated_at` FROM `song_matches`
WHERE `deleted_at` IS NULL AND `recording_key` IS NOT NULL AND `album_key` IS NOT NULL;
--> statement-breakpoint
DROP TABLE `song_matches`;
