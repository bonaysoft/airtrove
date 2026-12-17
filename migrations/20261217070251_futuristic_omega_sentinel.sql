ALTER TABLE `indexers` ADD `search_failures` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `indexers` ADD `retry_at` integer DEFAULT 0 NOT NULL;