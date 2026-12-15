ALTER TABLE `requests` ADD COLUMN `source_track_id` text REFERENCES `jf_media_items`(`id`) ON DELETE SET NULL;
