CREATE TABLE `song_fold` (
	`from_id` text PRIMARY KEY NOT NULL,
	`to_id` text NOT NULL,
	`song_id` text NOT NULL,
	`album_id` text NOT NULL
);
--> statement-breakpoint
INSERT INTO `song_fold` (`from_id`, `to_id`, `song_id`, `album_id`)
SELECT s.`item_id`,
	COALESCE(
		(SELECT x.`item_id` FROM `jf_media_item_external_ids` x
			JOIN `jf_media_items` h ON h.`id` = x.`item_id`
			WHERE x.`provider` IN ('airmeta-song', 'airmeta-standalone-song') AND x.`external_id` = substr(s.`song_key`, 14)
				AND x.`deleted_at` IS NULL AND h.`deleted_at` IS NULL AND h.`type` = 'Audio' AND x.`item_id` <> s.`item_id`
			ORDER BY x.`provider` = 'airmeta-song' DESC, x.`item_id` LIMIT 1),
		(SELECT min(o.`item_id`) FROM `song_identities` o
			JOIN `jf_media_items` k ON k.`id` = o.`item_id`
			WHERE o.`deleted_at` IS NULL AND k.`deleted_at` IS NULL AND k.`type` = 'Audio' AND o.`song_key` = s.`song_key`)
	),
	substr(s.`song_key`, 14),
	substr(s.`album_key`, 15)
FROM `song_identities` s
JOIN `jf_media_items` p ON p.`id` = s.`item_id`
WHERE s.`deleted_at` IS NULL AND p.`deleted_at` IS NULL AND p.`type` = 'Audio'
	AND s.`song_key` LIKE 'airmeta:song:%' AND s.`album_key` LIKE 'airmeta:album:%'
	AND NOT EXISTS (SELECT 1 FROM `jf_media_item_external_ids` own
		WHERE own.`item_id` = s.`item_id` AND own.`provider` IN ('airmeta-song', 'airmeta-standalone-song') AND own.`deleted_at` IS NULL);
--> statement-breakpoint
UPDATE `jf_user_playback` SET
	`position_ticks` = max(CASE WHEN `deleted_at` IS NULL THEN `position_ticks` ELSE 0 END, COALESCE((SELECT max(s.`position_ticks`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL), 0)),
	`text_position` = COALESCE(CASE WHEN `deleted_at` IS NULL THEN `text_position` END, (SELECT max(s.`text_position`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL)),
	`is_played` = max(CASE WHEN `deleted_at` IS NULL THEN `is_played` ELSE 0 END, COALESCE((SELECT max(s.`is_played`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL), 0)),
	`favorited_at` = CASE
		WHEN CASE WHEN `deleted_at` IS NULL THEN `favorited_at` ELSE NULL END IS NULL THEN (SELECT min(s.`favorited_at`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL)
		WHEN (SELECT min(s.`favorited_at`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL) IS NULL THEN CASE WHEN `deleted_at` IS NULL THEN `favorited_at` ELSE NULL END
		ELSE min(CASE WHEN `deleted_at` IS NULL THEN `favorited_at` ELSE NULL END, (SELECT min(s.`favorited_at`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL)) END,
	`play_count` = CASE WHEN `deleted_at` IS NULL THEN `play_count` ELSE 0 END + COALESCE((SELECT sum(s.`play_count`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL), 0),
	`last_played_at` = CASE
		WHEN CASE WHEN `deleted_at` IS NULL THEN `last_played_at` ELSE NULL END IS NULL THEN (SELECT max(s.`last_played_at`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL)
		WHEN (SELECT max(s.`last_played_at`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL) IS NULL THEN CASE WHEN `deleted_at` IS NULL THEN `last_played_at` ELSE NULL END
		ELSE max(CASE WHEN `deleted_at` IS NULL THEN `last_played_at` ELSE NULL END, (SELECT max(s.`last_played_at`) FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL)) END,
	`deleted_at` = NULL,
	`updated_at` = (strftime('%s', 'now') * 1000)
WHERE EXISTS (SELECT 1 FROM `jf_user_playback` s JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
		WHERE f.`to_id` = `jf_user_playback`.`item_id` AND s.`user_id` = `jf_user_playback`.`user_id` AND s.`deleted_at` IS NULL);
--> statement-breakpoint
INSERT INTO `jf_user_playback` (`user_id`, `item_id`, `position_ticks`, `text_position`, `is_played`, `favorited_at`, `play_count`, `last_played_at`, `created_at`, `updated_at`)
SELECT s.`user_id`, f.`to_id`, max(s.`position_ticks`), max(s.`text_position`), max(s.`is_played`), min(s.`favorited_at`), sum(s.`play_count`), max(s.`last_played_at`), min(s.`created_at`), (strftime('%s', 'now') * 1000)
FROM `jf_user_playback` s
JOIN `song_fold` f ON f.`from_id` = s.`item_id` AND f.`to_id` <> f.`from_id`
WHERE s.`deleted_at` IS NULL
	AND NOT EXISTS (SELECT 1 FROM `jf_user_playback` t WHERE t.`user_id` = s.`user_id` AND t.`item_id` = f.`to_id`)
GROUP BY s.`user_id`, f.`to_id`;
--> statement-breakpoint
DELETE FROM `jf_user_playback` WHERE `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
UPDATE `jf_custom_list_items` SET `item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `item_id`), `updated_at` = (strftime('%s', 'now') * 1000) WHERE `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
UPDATE `jf_playback_history` SET `item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `item_id`) WHERE `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
UPDATE `requests` SET `deleted_at` = (strftime('%s', 'now') * 1000), `updated_at` = (strftime('%s', 'now') * 1000)
WHERE `deleted_at` IS NULL AND `status` IN ('pending', 'approved') AND `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`)
	AND (EXISTS (SELECT 1 FROM `requests` t WHERE t.`deleted_at` IS NULL AND t.`status` IN ('pending', 'approved') AND t.`item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `requests`.`item_id`))
		OR EXISTS (SELECT 1 FROM `requests` t JOIN `song_fold` g ON g.`from_id` = t.`item_id` AND g.`to_id` <> g.`from_id`
			WHERE t.`id` < `requests`.`id` AND t.`deleted_at` IS NULL AND t.`status` IN ('pending', 'approved') AND g.`to_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `requests`.`item_id`)));
--> statement-breakpoint
UPDATE `requests` SET `source_track_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `source_track_id`) WHERE `source_track_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
UPDATE `requests` SET `item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `item_id`), `updated_at` = (strftime('%s', 'now') * 1000) WHERE `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
UPDATE `subscription_items` SET `deleted_at` = (strftime('%s', 'now') * 1000), `updated_at` = (strftime('%s', 'now') * 1000)
WHERE `deleted_at` IS NULL AND `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`)
	AND (EXISTS (SELECT 1 FROM `subscription_items` t WHERE t.`subscription_id` = `subscription_items`.`subscription_id` AND t.`deleted_at` IS NULL AND t.`item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `subscription_items`.`item_id`))
		OR EXISTS (SELECT 1 FROM `subscription_items` t JOIN `song_fold` g ON g.`from_id` = t.`item_id` AND g.`to_id` <> g.`from_id`
			WHERE t.`subscription_id` = `subscription_items`.`subscription_id` AND t.`id` < `subscription_items`.`id` AND t.`deleted_at` IS NULL AND g.`to_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `subscription_items`.`item_id`)));
--> statement-breakpoint
UPDATE `subscription_items` SET `item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `item_id`), `updated_at` = (strftime('%s', 'now') * 1000) WHERE `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
UPDATE `subscriptions` SET `item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `item_id`), `updated_at` = (strftime('%s', 'now') * 1000) WHERE `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
DELETE FROM `music_source_availabilities`
WHERE `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`)
	AND (EXISTS (SELECT 1 FROM `music_source_availabilities` t WHERE t.`music_source_id` = `music_source_availabilities`.`music_source_id` AND t.`deleted_at` IS NULL AND t.`item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `music_source_availabilities`.`item_id`))
		OR EXISTS (SELECT 1 FROM `music_source_availabilities` t JOIN `song_fold` g ON g.`from_id` = t.`item_id` AND g.`to_id` <> g.`from_id`
			WHERE t.`music_source_id` = `music_source_availabilities`.`music_source_id` AND t.`id` < `music_source_availabilities`.`id` AND t.`deleted_at` IS NULL AND g.`to_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `music_source_availabilities`.`item_id`)));
--> statement-breakpoint
UPDATE `music_source_availabilities` SET `item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `item_id`), `updated_at` = (strftime('%s', 'now') * 1000) WHERE `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
UPDATE `jf_media_files` SET `item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `item_id`) WHERE `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
UPDATE `jf_media_item_external_ids` SET `item_id` = (SELECT f.`to_id` FROM `song_fold` f WHERE f.`from_id` = `item_id`), `updated_at` = (strftime('%s', 'now') * 1000) WHERE `deleted_at` IS NULL AND `item_id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
UPDATE `jf_media_items` SET `deleted_at` = (strftime('%s', 'now') * 1000), `updated_at` = (strftime('%s', 'now') * 1000) WHERE `id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` <> `from_id`);
--> statement-breakpoint
INSERT INTO `jf_media_item_external_ids` (`id`, `item_id`, `provider`, `external_id`, `created_at`, `updated_at`)
SELECT lower(hex(randomblob(16))), `from_id`, 'airmeta-song', `song_id`, (strftime('%s', 'now') * 1000), (strftime('%s', 'now') * 1000)
FROM `song_fold` WHERE `to_id` = `from_id`;
--> statement-breakpoint
CREATE TABLE `song_fold_album` (
	`album_id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`template_id` text
);
--> statement-breakpoint
INSERT INTO `song_fold_album` (`album_id`, `item_id`, `template_id`)
SELECT k.`album_id`, x.`item_id`, NULL
FROM (SELECT DISTINCT `album_id` FROM `song_fold` WHERE `to_id` = `from_id`) k
JOIN `jf_media_item_external_ids` x ON x.`provider` = 'airmeta-album' AND x.`external_id` = k.`album_id` AND x.`deleted_at` IS NULL
JOIN `jf_media_items` a ON a.`id` = x.`item_id` AND a.`deleted_at` IS NULL AND a.`type` = 'MusicAlbum';
--> statement-breakpoint
INSERT INTO `song_fold_album` (`album_id`, `item_id`, `template_id`)
SELECT k.`album_id`, lower(hex(randomblob(16))),
	(SELECT p.`parent_id` FROM `song_fold` c JOIN `jf_media_items` p ON p.`id` = c.`from_id`
		JOIN `jf_media_items` pa ON pa.`id` = p.`parent_id` AND pa.`type` = 'MusicAlbum' AND pa.`deleted_at` IS NULL
		WHERE c.`to_id` = c.`from_id` AND c.`album_id` = k.`album_id` ORDER BY c.`from_id` LIMIT 1)
FROM (SELECT DISTINCT `album_id` FROM `song_fold` WHERE `to_id` = `from_id`) k
WHERE k.`album_id` NOT IN (SELECT `album_id` FROM `song_fold_album`);
--> statement-breakpoint
DELETE FROM `song_fold_album` WHERE `template_id` IS NULL AND `item_id` NOT IN (SELECT `id` FROM `jf_media_items`);
--> statement-breakpoint
INSERT INTO `jf_media_items` (`id`, `library_id`, `parent_id`, `root_id`, `type`, `title`, `sort_title`, `year`, `premiere_date`, `details`, `created_at`, `updated_at`)
SELECT n.`item_id`, NULL, NULL, NULL, 'MusicAlbum', t.`title`, t.`sort_title`, t.`year`, t.`premiere_date`, t.`details`, (strftime('%s', 'now') * 1000), (strftime('%s', 'now') * 1000)
FROM `song_fold_album` n JOIN `jf_media_items` t ON t.`id` = n.`template_id`
WHERE n.`template_id` IS NOT NULL;
--> statement-breakpoint
INSERT INTO `jf_media_item_external_ids` (`id`, `item_id`, `provider`, `external_id`, `created_at`, `updated_at`)
SELECT lower(hex(randomblob(16))), `item_id`, 'airmeta-album', `album_id`, (strftime('%s', 'now') * 1000), (strftime('%s', 'now') * 1000)
FROM `song_fold_album` WHERE `template_id` IS NOT NULL;
--> statement-breakpoint
UPDATE `jf_media_items` SET
	`parent_id` = (SELECT a.`item_id` FROM `song_fold_album` a JOIN `song_fold` f ON f.`album_id` = a.`album_id` WHERE f.`from_id` = `jf_media_items`.`id`),
	`root_id` = (SELECT COALESCE(al.`root_id`, al.`id`) FROM `song_fold_album` a JOIN `song_fold` f ON f.`album_id` = a.`album_id` JOIN `jf_media_items` al ON al.`id` = a.`item_id` WHERE f.`from_id` = `jf_media_items`.`id`),
	`library_id` = COALESCE((SELECT al.`library_id` FROM `song_fold_album` a JOIN `song_fold` f ON f.`album_id` = a.`album_id` JOIN `jf_media_items` al ON al.`id` = a.`item_id` WHERE f.`from_id` = `jf_media_items`.`id`), `library_id`),
	`index_number` = NULL,
	`parent_index_number` = NULL,
	`updated_at` = (strftime('%s', 'now') * 1000)
WHERE `id` IN (SELECT `from_id` FROM `song_fold` WHERE `to_id` = `from_id`)
	AND EXISTS (SELECT 1 FROM `song_fold_album` a JOIN `song_fold` f ON f.`album_id` = a.`album_id` WHERE f.`from_id` = `jf_media_items`.`id` AND a.`item_id` IS NOT COALESCE(`jf_media_items`.`parent_id`, ''));
--> statement-breakpoint
DROP TABLE `song_fold_album`;
--> statement-breakpoint
DROP TABLE `song_fold`;
--> statement-breakpoint
DROP TABLE `song_identities`;
