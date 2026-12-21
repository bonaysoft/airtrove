PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_indexers` (
	`id` text PRIMARY KEY NOT NULL,
	`description` text,
	`kind` text NOT NULL,
	`endpoint` text NOT NULL,
	`credentials_encrypted` text NOT NULL,
	`options_json` text DEFAULT '{}' NOT NULL,
	`is_enabled` integer DEFAULT true NOT NULL,
	`priority` integer DEFAULT 1 NOT NULL,
	`search_failures` integer DEFAULT 0 NOT NULL,
	`retry_at` integer DEFAULT 0 NOT NULL,
	`health_status` text DEFAULT 'unknown' NOT NULL,
	`health_message` text,
	`health_checked_at` integer,
	`failed_check_count` integer DEFAULT 0 NOT NULL,
	`is_failure_alerted` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT "indexers_kind_check" CHECK("__new_indexers"."kind" IN ('prowlarr', 'knaben', 'jackett', 'torznab', 'newznab', 'anynab', 'yts', 'torrentscsv', 'subsplease')),
	CONSTRAINT "indexers_health_status_check" CHECK("__new_indexers"."health_status" IN ('unknown', 'online', 'offline'))
);
--> statement-breakpoint
INSERT INTO `__new_indexers`("id", "description", "kind", "endpoint", "credentials_encrypted", "options_json", "is_enabled", "priority", "search_failures", "retry_at", "health_status", "health_message", "health_checked_at", "failed_check_count", "is_failure_alerted", "created_at", "updated_at", "deleted_at") SELECT "id", "description", "kind", "endpoint", "credentials_encrypted", "options_json", "is_enabled", "priority", "search_failures", "retry_at", "health_status", "health_message", "health_checked_at", "failed_check_count", "is_failure_alerted", "created_at", "updated_at", "deleted_at" FROM `indexers`;--> statement-breakpoint
DROP TABLE `indexers`;--> statement-breakpoint
ALTER TABLE `__new_indexers` RENAME TO `indexers`;--> statement-breakpoint
PRAGMA foreign_keys=ON;