CREATE TABLE `request_share_transfers` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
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
	FOREIGN KEY (`request_id`) REFERENCES `requests`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`indexer_id`) REFERENCES `indexers`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`storage_id`) REFERENCES `storages`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "request_share_transfers_status_check" CHECK("request_share_transfers"."status" IN ('transferring', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `request_share_transfers_request_created_live_idx` ON `request_share_transfers` (`request_id`,`created_at`) WHERE "request_share_transfers"."deleted_at" IS NULL;