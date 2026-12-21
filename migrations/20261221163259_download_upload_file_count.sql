-- Added by hand (ADR 0003's precedent): completion treated a stored file recorded without a file count as
-- a download of one file, so backfill nulls with 1 before the column becomes NOT NULL; and clear the stale
-- uploading stage of downloads already stored as completed, leaving other statuses untouched.
UPDATE `download_uploads` SET `file_count` = 1 WHERE `file_count` IS NULL;--> statement-breakpoint
UPDATE `downloads` SET `stage` = NULL WHERE `status` = 'completed';--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_download_uploads` (
	`id` text PRIMARY KEY NOT NULL,
	`download_id` text NOT NULL,
	`storage_id` text NOT NULL,
	`idempotency_key` text,
	`request_hash` text,
	`object_key` text NOT NULL,
	`file_name` text NOT NULL,
	`content_type` text,
	`file_idx` integer,
	`file_count` integer NOT NULL,
	`total_bytes` integer NOT NULL,
	`part_size_bytes` integer NOT NULL,
	`part_count` integer NOT NULL,
	`provider_upload_id` text NOT NULL,
	`status` text NOT NULL,
	`completed_parts_json` text DEFAULT '[]' NOT NULL,
	`result_etag` text,
	`expires_at` integer NOT NULL,
	`completed_at` integer,
	`canceled_at` integer,
	`filing_retry_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`download_id`) REFERENCES `downloads`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`storage_id`) REFERENCES `storages`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "download_uploads_status_check" CHECK("__new_download_uploads"."status" IN ('open', 'completed', 'canceled'))
);
--> statement-breakpoint
INSERT INTO `__new_download_uploads`("id", "download_id", "storage_id", "idempotency_key", "request_hash", "object_key", "file_name", "content_type", "file_idx", "file_count", "total_bytes", "part_size_bytes", "part_count", "provider_upload_id", "status", "completed_parts_json", "result_etag", "expires_at", "completed_at", "canceled_at", "filing_retry_at", "created_at", "updated_at", "deleted_at") SELECT "id", "download_id", "storage_id", "idempotency_key", "request_hash", "object_key", "file_name", "content_type", "file_idx", "file_count", "total_bytes", "part_size_bytes", "part_count", "provider_upload_id", "status", "completed_parts_json", "result_etag", "expires_at", "completed_at", "canceled_at", "filing_retry_at", "created_at", "updated_at", "deleted_at" FROM `download_uploads`;--> statement-breakpoint
DROP TABLE `download_uploads`;--> statement-breakpoint
ALTER TABLE `__new_download_uploads` RENAME TO `download_uploads`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `download_uploads_download_created_live_idx` ON `download_uploads` (`download_id`,`created_at`) WHERE "download_uploads"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `download_uploads_download_idempotency_live_idx` ON `download_uploads` (`download_id`,`idempotency_key`) WHERE "download_uploads"."idempotency_key" IS NOT NULL AND "download_uploads"."deleted_at" IS NULL;