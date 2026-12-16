-- Adjusted after generation (as 20261207071744 did): D1 keeps foreign keys on, so dropping `downloads` in the
-- table swap cascades to `download_uploads`. Its rows are kept aside and put back once `downloads` is in place.
-- A download a music source started is kept as a release download.
UPDATE `downloads` SET `resource_kind` = 'release' WHERE `resource_kind` = 'music_track';--> statement-breakpoint
CREATE TABLE `__keep_download_uploads` AS SELECT * FROM `download_uploads`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_downloads` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`request_hash` text NOT NULL,
	`resource_ref` text NOT NULL,
	`resource_kind` text NOT NULL,
	`resource_key` text NOT NULL,
	`downloader_id` text NOT NULL,
	`storage_id` text,
	`info_hash` text,
	`spec_json` text NOT NULL,
	`status` text NOT NULL,
	`stage` text,
	`downloaded_bytes` integer DEFAULT 0 NOT NULL,
	`storage_uploaded_bytes` integer DEFAULT 0 NOT NULL,
	`total_bytes` integer,
	`download_bps` integer DEFAULT 0 NOT NULL,
	`storage_upload_bps` integer DEFAULT 0 NOT NULL,
	`result_object_id` text,
	`result_name` text,
	`result_target_folder` text,
	`error` text,
	`left_out_files_json` text DEFAULT '[]' NOT NULL,
	`suspension_created_at` integer,
	`cancellation_created_at` integer,
	`downloader_node_id` text,
	`queue_reason` text,
	`is_auto_routed` integer DEFAULT false NOT NULL,
	`request_id` text,
	`for_user_id` text,
	`indexer_id` text,
	`completed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`downloader_id`) REFERENCES `downloaders`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`storage_id`) REFERENCES `storages`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`downloader_node_id`) REFERENCES `downloader_nodes`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`request_id`) REFERENCES `requests`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`for_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`indexer_id`) REFERENCES `indexers`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "downloads_status_check" CHECK("__new_downloads"."status" IN ('queued', 'submitting', 'submissionUnknown', 'submitted', 'running', 'pausing', 'paused', 'resuming', 'completed', 'failed', 'canceled')),
	CONSTRAINT "downloads_resource_kind_check" CHECK("__new_downloads"."resource_kind" IN ('release')),
	CONSTRAINT "downloads_stage_check" CHECK("__new_downloads"."stage" IS NULL OR "__new_downloads"."stage" IN ('downloading', 'uploading')),
	CONSTRAINT "downloads_queue_reason_check" CHECK("__new_downloads"."queue_reason" IS NULL OR "__new_downloads"."queue_reason" IN ('account-limit', 'pool-full'))
);
--> statement-breakpoint
INSERT INTO `__new_downloads`("id", "user_id", "idempotency_key", "request_hash", "resource_ref", "resource_kind", "resource_key", "downloader_id", "storage_id", "info_hash", "spec_json", "status", "stage", "downloaded_bytes", "storage_uploaded_bytes", "total_bytes", "download_bps", "storage_upload_bps", "result_object_id", "result_name", "result_target_folder", "error", "left_out_files_json", "suspension_created_at", "cancellation_created_at", "downloader_node_id", "queue_reason", "is_auto_routed", "request_id", "for_user_id", "indexer_id", "completed_at", "created_at", "updated_at", "deleted_at") SELECT "id", "user_id", "idempotency_key", "request_hash", "resource_ref", "resource_kind", "resource_key", "downloader_id", "storage_id", "info_hash", "spec_json", "status", "stage", "downloaded_bytes", "storage_uploaded_bytes", "total_bytes", "download_bps", "storage_upload_bps", "result_object_id", "result_name", "result_target_folder", "error", "left_out_files_json", "suspension_created_at", "cancellation_created_at", "downloader_node_id", "queue_reason", "is_auto_routed", "request_id", "for_user_id", "indexer_id", "completed_at", "created_at", "updated_at", "deleted_at" FROM `downloads`;--> statement-breakpoint
DROP TABLE `downloads`;--> statement-breakpoint
ALTER TABLE `__new_downloads` RENAME TO `downloads`;--> statement-breakpoint
INSERT INTO `download_uploads` SELECT * FROM `__keep_download_uploads`;--> statement-breakpoint
DROP TABLE `__keep_download_uploads`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `downloads_user_idempotency_live_idx` ON `downloads` (`user_id`,`idempotency_key`) WHERE "downloads"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `downloads_user_created_idx` ON `downloads` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `downloads_status_updated_idx` ON `downloads` (`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `downloads_downloader_node_idx` ON `downloads` (`downloader_node_id`) WHERE "downloads"."downloader_node_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `downloads_for_user_idx` ON `downloads` (`for_user_id`) WHERE "downloads"."for_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `downloads_request_created_idx` ON `downloads` (`request_id`,`created_at`) WHERE "downloads"."request_id" IS NOT NULL AND "downloads"."deleted_at" IS NULL;