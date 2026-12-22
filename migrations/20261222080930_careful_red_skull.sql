CREATE TABLE `film_match_corrections` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`source_id` text NOT NULL,
	`media_key` text,
	`corrected_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`corrected_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "film_match_corrections_source_check" CHECK("film_match_corrections"."source" IN ('douban', 'letterboxd'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `film_match_corrections_source_source_id_live_idx` ON `film_match_corrections` (`source`,`source_id`) WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX `film_match_corrections_media_key_live_idx` ON `film_match_corrections` (`media_key`) WHERE media_key IS NOT NULL AND deleted_at IS NULL;