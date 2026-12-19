ALTER TABLE `request_share_transfers` RENAME TO `share_transfers`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_share_transfers` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text,
	`indexer_id` text,
	`storage_id` text NOT NULL,
	`media_key` text NOT NULL,
	`category` text,
	`release_id` text NOT NULL,
	`release_title` text NOT NULL,
	`share_url` text NOT NULL,
	`passcode` text,
	`status` text NOT NULL,
	`error` text,
	`progress_json` text DEFAULT '{}' NOT NULL,
	`filed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`request_id`) REFERENCES `requests`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`indexer_id`) REFERENCES `indexers`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`storage_id`) REFERENCES `storages`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "share_transfers_status_check" CHECK("__new_share_transfers"."status" IN ('transferring', 'completed', 'failed'))
);
--> statement-breakpoint
INSERT INTO `__new_share_transfers`("id", "request_id", "indexer_id", "storage_id", "media_key", "category", "release_id", "release_title", "share_url", "passcode", "status", "error", "progress_json", "filed_at", "created_at", "updated_at", "deleted_at") SELECT "id", "request_id", "indexer_id", "storage_id", "media_key", "category", "release_id", "release_title", "share_url", "passcode", "status", "error", "progress_json", "filed_at", "created_at", "updated_at", "deleted_at" FROM `share_transfers`;--> statement-breakpoint
DROP TABLE `share_transfers`;--> statement-breakpoint
ALTER TABLE `__new_share_transfers` RENAME TO `share_transfers`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `share_transfers_request_created_live_idx` ON `share_transfers` (`request_id`,`created_at`) WHERE "share_transfers"."request_id" IS NOT NULL AND "share_transfers"."deleted_at" IS NULL;