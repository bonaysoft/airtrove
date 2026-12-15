-- A liked song is a Jellyfin favorite, no longer an entry of a per-member "Liked songs" playlist,
-- whose id was a UUIDv5 of the member (the 13th hex digit is 5; generated ids are UUIDv7).
INSERT INTO `jf_user_playback` (`user_id`, `item_id`, `favorited_at`, `created_at`, `updated_at`)
SELECT `user_id`, `item_id`, `liked_at`, `liked_at`, `liked_at` FROM (
  SELECT `l`.`owner_user_id` AS `user_id`, `i`.`item_id` AS `item_id`, min(`i`.`created_at`) AS `liked_at`
  FROM `jf_custom_list_items` `i` JOIN `jf_custom_lists` `l` ON `l`.`id` = `i`.`list_id`
  WHERE `l`.`kind` = 'Playlist' AND `l`.`name` = 'Liked songs' AND substr(`l`.`id`, 13, 1) = '5'
    AND `l`.`owner_user_id` IS NOT NULL AND `l`.`deleted_at` IS NULL AND `i`.`deleted_at` IS NULL
  GROUP BY `l`.`owner_user_id`, `i`.`item_id`
) WHERE true
ON CONFLICT (`user_id`, `item_id`) DO UPDATE SET
  `favorited_at` = CASE
    WHEN `jf_user_playback`.`deleted_at` IS NULL AND `jf_user_playback`.`favorited_at` IS NOT NULL
    THEN `jf_user_playback`.`favorited_at`
    ELSE `excluded`.`favorited_at`
  END,
  `updated_at` = max(`jf_user_playback`.`updated_at`, `excluded`.`updated_at`),
  `deleted_at` = NULL;--> statement-breakpoint
UPDATE `jf_custom_list_items` SET `deleted_at` = strftime('%s', 'now') * 1000, `updated_at` = strftime('%s', 'now') * 1000
WHERE `deleted_at` IS NULL AND `list_id` IN (
  SELECT `id` FROM `jf_custom_lists`
  WHERE `kind` = 'Playlist' AND `name` = 'Liked songs' AND substr(`id`, 13, 1) = '5' AND `deleted_at` IS NULL
);--> statement-breakpoint
UPDATE `jf_custom_lists` SET `deleted_at` = strftime('%s', 'now') * 1000, `updated_at` = strftime('%s', 'now') * 1000
WHERE `kind` = 'Playlist' AND `name` = 'Liked songs' AND substr(`id`, 13, 1) = '5' AND `deleted_at` IS NULL;--> statement-breakpoint
-- A playlist is requested once from its page; it no longer requests on its own.
UPDATE `subscriptions` SET `action` = 'mark', `updated_at` = strftime('%s', 'now') * 1000
WHERE `source` = 'playlist' AND `action` = 'request';
