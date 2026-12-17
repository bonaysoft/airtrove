CREATE TABLE `media_item_artwork_checks` (
	`item_id` text PRIMARY KEY NOT NULL,
	`airmeta_id` text NOT NULL,
	`status` text NOT NULL,
	`next_check_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`item_id`) REFERENCES `jf_media_items`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "media_item_artwork_checks_status_check" CHECK("media_item_artwork_checks"."status" IN ('verified', 'missing', 'unavailable'))
);
