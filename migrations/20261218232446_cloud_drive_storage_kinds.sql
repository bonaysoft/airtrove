PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_site_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text,
	`value_encrypted` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT "site_settings_key_check" CHECK("__new_site_settings"."key" IN ('instance_secret', 'site_origin', 'mail_from', 'trakt_app', 'stremio_live_stream_limit', 'downloader_order', 'storage_routing', 'cookie_cloud_config', 'cookie_cloud_sessions', 'pause_limit_minutes', 'metadata_busy_until', 'item_sweep_after', 'fulfilment_rules', 'metadata_preferences', 'subtitle_preferences', 'subtitle_translation_key', 'notification_routes', 'cloud_registration', 'cloud_registration_key', 'license_certificate_image')),
	CONSTRAINT "site_settings_value_check" CHECK(("__new_site_settings"."value" IS NULL) <> ("__new_site_settings"."value_encrypted" IS NULL))
);
--> statement-breakpoint
INSERT INTO `__new_site_settings`("key", "value", "value_encrypted", "created_at", "updated_at", "deleted_at") SELECT "key", "value", "value_encrypted", "created_at", "updated_at", "deleted_at" FROM `site_settings`;--> statement-breakpoint
DROP TABLE `site_settings`;--> statement-breakpoint
ALTER TABLE `__new_site_settings` RENAME TO `site_settings`;--> statement-breakpoint
CREATE TABLE `__keep_downloads` AS SELECT * FROM `downloads`;--> statement-breakpoint
CREATE TABLE `__keep_download_uploads` AS SELECT * FROM `download_uploads`;--> statement-breakpoint
CREATE TABLE `__keep_storage_scan_snapshots` AS SELECT * FROM `storage_scan_snapshots`;--> statement-breakpoint
CREATE TABLE `__keep_storage_scan_snapshot_entries` AS SELECT * FROM `storage_scan_snapshot_entries`;--> statement-breakpoint
CREATE TABLE `__keep_storage_unidentified_files` AS SELECT * FROM `storage_unidentified_files`;--> statement-breakpoint
DELETE FROM `download_uploads`;--> statement-breakpoint
DELETE FROM `downloads`;--> statement-breakpoint
DELETE FROM `storage_scan_snapshot_entries`;--> statement-breakpoint
DELETE FROM `storage_scan_snapshots`;--> statement-breakpoint
DELETE FROM `storage_unidentified_files`;--> statement-breakpoint
CREATE TABLE `__new_storages` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`endpoint` text NOT NULL,
	`bucket` text NOT NULL,
	`region` text DEFAULT 'auto' NOT NULL,
	`prefix` text,
	`capacity_bytes` integer,
	`credentials_encrypted` text NOT NULL,
	`options_json` text DEFAULT '{}' NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`is_enabled` integer DEFAULT true NOT NULL,
	`health_status` text DEFAULT 'unknown' NOT NULL,
	`health_message` text,
	`health_checked_at` integer,
	`failed_check_count` integer DEFAULT 0 NOT NULL,
	`is_failure_alerted` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT "storages_kind_check" CHECK("__new_storages"."kind" IN ('s3', 'zpan', 'google_drive', 'onedrive', 'aliyundrive', 'quark', 'uc', '115', 'baidu', '123pan', 'tianyi', 'mobile', 'pikpak', 'guangya')),
	CONSTRAINT "storages_health_status_check" CHECK("__new_storages"."health_status" IN ('unknown', 'online', 'offline'))
);
--> statement-breakpoint
INSERT INTO `__new_storages`("id", "name", "kind", "endpoint", "bucket", "region", "prefix", "capacity_bytes", "credentials_encrypted", "options_json", "is_default", "is_enabled", "health_status", "health_message", "health_checked_at", "failed_check_count", "is_failure_alerted", "created_at", "updated_at", "deleted_at") SELECT "id", "name", "kind", "endpoint", "bucket", "region", "prefix", "capacity_bytes", "credentials_encrypted", "options_json", "is_default", "is_enabled", "health_status", "health_message", "health_checked_at", "failed_check_count", "is_failure_alerted", "created_at", "updated_at", "deleted_at" FROM `storages`;--> statement-breakpoint
DROP TABLE `storages`;--> statement-breakpoint
ALTER TABLE `__new_storages` RENAME TO `storages`;--> statement-breakpoint
INSERT INTO `downloads` SELECT * FROM `__keep_downloads`;--> statement-breakpoint
INSERT INTO `download_uploads` SELECT * FROM `__keep_download_uploads`;--> statement-breakpoint
INSERT INTO `storage_scan_snapshots` SELECT * FROM `__keep_storage_scan_snapshots`;--> statement-breakpoint
INSERT INTO `storage_scan_snapshot_entries` SELECT * FROM `__keep_storage_scan_snapshot_entries`;--> statement-breakpoint
INSERT INTO `storage_unidentified_files` SELECT * FROM `__keep_storage_unidentified_files`;--> statement-breakpoint
DROP TABLE `__keep_downloads`;--> statement-breakpoint
DROP TABLE `__keep_download_uploads`;--> statement-breakpoint
DROP TABLE `__keep_storage_scan_snapshots`;--> statement-breakpoint
DROP TABLE `__keep_storage_scan_snapshot_entries`;--> statement-breakpoint
DROP TABLE `__keep_storage_unidentified_files`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `storages_created_live_idx` ON `storages` (`created_at`) WHERE "storages"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `storages_default_live_idx` ON `storages` (`is_default`) WHERE "storages"."is_default" = 1 AND "storages"."deleted_at" IS NULL;