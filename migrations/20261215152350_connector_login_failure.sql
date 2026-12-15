PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_connector_login_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`purpose` text DEFAULT 'connector' NOT NULL,
	`method` text NOT NULL,
	`state_encrypted` text,
	`challenge_json` text,
	`response_hash` text,
	`response_submitted_at` integer,
	`status` text DEFAULT 'pending' NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "connector_login_attempts_purpose_check" CHECK("__new_connector_login_attempts"."purpose" IN ('connector', 'music_source')),
	CONSTRAINT "connector_login_attempts_status_check" CHECK("__new_connector_login_attempts"."status" IN ('pending', 'connected', 'expired', 'failed'))
);
--> statement-breakpoint
INSERT INTO `__new_connector_login_attempts`("id", "user_id", "kind", "purpose", "method", "state_encrypted", "challenge_json", "response_hash", "response_submitted_at", "status", "expires_at", "created_at", "updated_at", "deleted_at") SELECT "id", "user_id", "kind", "purpose", "method", "state_encrypted", "challenge_json", "response_hash", "response_submitted_at", "status", "expires_at", "created_at", "updated_at", "deleted_at" FROM `connector_login_attempts`;--> statement-breakpoint
DROP TABLE `connector_login_attempts`;--> statement-breakpoint
ALTER TABLE `__new_connector_login_attempts` RENAME TO `connector_login_attempts`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `connector_login_attempts_user_idx` ON `connector_login_attempts` (`user_id`);