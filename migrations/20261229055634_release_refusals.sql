CREATE TABLE `release_refusals` (
	`id` text PRIMARY KEY NOT NULL,
	`release_key` text NOT NULL,
	`media_key` text NOT NULL,
	`request_id` text,
	`reason` text NOT NULL,
	`file_minutes` integer,
	`film_minutes` integer,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`request_id`) REFERENCES `requests`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "release_refusals_reason_check" CHECK("release_refusals"."reason" IN ('no-matching-files', 'source-refused', 'torrent-stalled', 'far-shorter-than-film'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `release_refusals_request_release_live_idx` ON `release_refusals` (`request_id`,`release_key`) WHERE "release_refusals"."request_id" IS NOT NULL AND "release_refusals"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `release_refusals_media_release_live_idx` ON `release_refusals` (`media_key`,`release_key`) WHERE "release_refusals"."request_id" IS NULL AND "release_refusals"."deleted_at" IS NULL;