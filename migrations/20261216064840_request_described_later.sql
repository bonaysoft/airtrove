-- Adjusted after generation (as 20261207071744 did): D1 keeps foreign keys on, so dropping `requests` in the
-- table swap runs `downloads.request_id`'s ON DELETE SET NULL. Each download's request is kept aside before the
-- swap and put back once the new `requests` is in place.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__keep_download_requests` AS SELECT `id`, `request_id` FROM `downloads` WHERE `request_id` IS NOT NULL;--> statement-breakpoint
CREATE TABLE `__new_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`requested_by_user_id` text NOT NULL,
	`item_id` text,
	`work_key` text,
	`media_key` text,
	`season_number` integer,
	`book_format` text,
	`status` text NOT NULL,
	`rejection_reason` text,
	`subscription_id` text,
	`source_track_id` text,
	`fulfilment` text,
	`fulfilment_message` text,
	`fulfilment_found` integer,
	`fulfilment_rejections_json` text,
	`last_searched_at` integer,
	`next_search_at` integer,
	`next_air_date` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`requested_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`item_id`) REFERENCES `jf_media_items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`source_track_id`) REFERENCES `jf_media_items`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "requests_status_check" CHECK("__new_requests"."status" IN ('pending', 'approved', 'completed', 'rejected')),
	CONSTRAINT "requests_fulfilment_check" CHECK("__new_requests"."fulfilment" IS NULL OR "__new_requests"."fulfilment" IN ('waiting', 'failed')),
	CONSTRAINT "requests_item_or_work_check" CHECK("__new_requests"."item_id" IS NOT NULL OR ("__new_requests"."work_key" IS NOT NULL AND "__new_requests"."media_key" IS NOT NULL)),
	CONSTRAINT "requests_book_format_check" CHECK("__new_requests"."book_format" IS NULL OR "__new_requests"."book_format" IN ('ebook', 'audiobook'))
);
--> statement-breakpoint
INSERT INTO `__new_requests`("id", "requested_by_user_id", "item_id", "work_key", "media_key", "season_number", "book_format", "status", "rejection_reason", "subscription_id", "source_track_id", "fulfilment", "fulfilment_message", "fulfilment_found", "fulfilment_rejections_json", "last_searched_at", "next_search_at", "next_air_date", "created_at", "updated_at", "deleted_at") SELECT "id", "requested_by_user_id", "item_id", "work_key", "media_key", "season_number", "book_format", "status", "rejection_reason", "subscription_id", "source_track_id", "fulfilment", "fulfilment_message", "fulfilment_found", "fulfilment_rejections_json", "last_searched_at", "next_search_at", "next_air_date", "created_at", "updated_at", "deleted_at" FROM `requests`;--> statement-breakpoint
DROP TABLE `requests`;--> statement-breakpoint
ALTER TABLE `__new_requests` RENAME TO `requests`;--> statement-breakpoint
UPDATE `downloads` SET `request_id` = (SELECT `request_id` FROM `__keep_download_requests` WHERE `__keep_download_requests`.`id` = `downloads`.`id`) WHERE `id` IN (SELECT `id` FROM `__keep_download_requests`);--> statement-breakpoint
DROP TABLE `__keep_download_requests`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `requests_item_open_idx` ON `requests` (`item_id`) WHERE "requests"."status" IN ('pending', 'approved') AND "requests"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `requests_undescribed_open_idx` ON `requests` (`work_key`) WHERE "requests"."item_id" IS NULL AND "requests"."status" IN ('pending', 'approved') AND "requests"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `requests_subscription_idx` ON `requests` (`subscription_id`) WHERE "requests"."subscription_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `requests_requester_created_live_idx` ON `requests` (`requested_by_user_id`,`created_at`) WHERE "requests"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `requests_created_live_idx` ON `requests` (`created_at`) WHERE "requests"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `requests_next_search_live_idx` ON `requests` (`next_search_at`) WHERE "requests"."next_search_at" IS NOT NULL AND "requests"."deleted_at" IS NULL;