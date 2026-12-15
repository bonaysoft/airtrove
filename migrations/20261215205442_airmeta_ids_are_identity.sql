-- ADR 0036: AirMeta ids are the identity of music and books. Every MusicBrainz and Open Library id has the AirMeta id
-- `mb-<mbid>` or `ol-<olid>`, so this migration carries every row keyed by one. A book filed only under a Douban book or
-- an ISBN has a minted `am-` id that only AirMeta can answer: the item refresher reads it by its old id after deploy,
-- retrying while AirMeta is busy, and files the AirMeta id beside it (it is made due here).
--
-- The MusicBrainz artist, release group, release and recording ids stay on their items: they are the provider ids
-- Jellyfin clients read. Each item gets its AirMeta id beside them.
INSERT OR IGNORE INTO `jf_media_item_external_ids` (`id`, `item_id`, `provider`, `external_id`, `created_at`, `updated_at`)
SELECT lower(hex(randomblob(16))), `item_id`,
  CASE `provider`
    WHEN 'musicbrainz-artist' THEN 'airmeta-artist'
    WHEN 'musicbrainz-release-group' THEN 'airmeta-album'
    ELSE 'airmeta-song'
  END,
  'mb-' || lower(`external_id`), `created_at`, strftime('%s', 'now') * 1000
FROM `jf_media_item_external_ids`
WHERE `provider` IN ('musicbrainz-artist', 'musicbrainz-release-group', 'musicbrainz-recording') AND `deleted_at` IS NULL;--> statement-breakpoint
-- An album track is kept under its album's AirMeta id and its place, or under its album item and its AirMeta song.
UPDATE `jf_media_item_external_ids`
SET `provider` = 'airmeta-album-track',
  `external_id` = CASE
    WHEN instr(`external_id`, '/recording/') > 0
    THEN substr(`external_id`, 1, instr(`external_id`, '/recording/') + 10) || 'mb-'
      || lower(substr(`external_id`, instr(`external_id`, '/recording/') + 11))
    ELSE 'mb-' || lower(substr(`external_id`, 1, instr(`external_id`, '/') - 1)) || substr(`external_id`, instr(`external_id`, '/'))
  END,
  `updated_at` = strftime('%s', 'now') * 1000
WHERE `provider` = 'musicbrainz-release-group-track' AND instr(`external_id`, '/') > 0;--> statement-breakpoint
UPDATE `jf_media_item_external_ids`
SET `provider` = 'airmeta-standalone-song', `external_id` = 'mb-' || lower(`external_id`),
  `updated_at` = strftime('%s', 'now') * 1000
WHERE `provider` = 'airtrove-standalone-recording';--> statement-breakpoint
UPDATE `jf_media_item_external_ids`
SET `provider` = CASE `provider`
    WHEN 'openlibrary-work' THEN 'airmeta-book'
    WHEN 'openlibrary-work-audiobook' THEN 'airmeta-book-audiobook'
    ELSE 'airmeta-author'
  END,
  `external_id` = 'ol-' || `external_id`, `updated_at` = strftime('%s', 'now') * 1000
WHERE `provider` IN ('openlibrary-work', 'openlibrary-work-audiobook', 'openlibrary-author');--> statement-breakpoint
-- A book card names its authors by their AirMeta ids. An Open Library author's is derived here; any other author, and
-- every book filed only under a Douban book or an ISBN, is read again by the item refresher.
UPDATE `jf_media_items`
SET `details` = replace(`details`, '"id":"OL', '"id":"ol-OL'), `updated_at` = strftime('%s', 'now') * 1000
WHERE `type` IN ('Book', 'AudioBook') AND `details` LIKE '%"id":"OL%';--> statement-breakpoint
UPDATE `jf_media_items` SET `refreshed_at` = NULL
WHERE `type` IN ('Book', 'AudioBook') AND `deleted_at` IS NULL AND (
  `details` LIKE '%"id":"douban-%' OR `id` IN (
    SELECT `item_id` FROM `jf_media_item_external_ids`
    WHERE `deleted_at` IS NULL AND `provider` IN ('douban-book', 'douban-book-audiobook', 'isbn', 'isbn-audiobook')
  )
);--> statement-breakpoint
-- A synced song is identified by its AirMeta song and album. One AirMeta could not answer is asked again at once.
UPDATE `song_matches`
SET `recording_key` = 'airmeta:song:mb-' || lower(substr(`recording_key`, length('musicbrainz:recording:') + 1)),
  `updated_at` = strftime('%s', 'now') * 1000
WHERE `recording_key` LIKE 'musicbrainz:recording:%';--> statement-breakpoint
UPDATE `song_matches`
SET `album_key` = 'airmeta:album:mb-' || lower(substr(`album_key`, length('musicbrainz:release-group:') + 1)),
  `updated_at` = strftime('%s', 'now') * 1000
WHERE `album_key` LIKE 'musicbrainz:release-group:%';--> statement-breakpoint
UPDATE `song_matches` SET `checked_at` = 0, `updated_at` = strftime('%s', 'now') * 1000
WHERE `recording_key` IS NULL AND `deleted_at` IS NULL;--> statement-breakpoint
UPDATE `subscriptions`
SET `source_key` = CASE
    WHEN `source_key` LIKE 'musicbrainz:artist:%'
    THEN 'airmeta:artist:mb-' || lower(substr(`source_key`, length('musicbrainz:artist:') + 1))
    ELSE 'airmeta:author:ol-' || substr(`source_key`, length('openlibrary:author:') + 1)
  END,
  `updated_at` = strftime('%s', 'now') * 1000
WHERE `source_key` LIKE 'musicbrainz:artist:%' OR `source_key` LIKE 'openlibrary:author:%';--> statement-breakpoint
UPDATE `downloads`
SET `resource_key` = CASE
    WHEN `resource_key` LIKE 'musicbrainz:release-group:%'
    THEN 'airmeta:album:mb-' || lower(substr(`resource_key`, length('musicbrainz:release-group:') + 1))
    ELSE 'airmeta:book:ol-' || substr(`resource_key`, length('openlibrary:work:') + 1)
  END,
  `spec_json` = replace(replace(`spec_json`, '"musicbrainz:release-group:', '"airmeta:album:mb-'), '"openlibrary:work:', '"airmeta:book:ol-')
WHERE `resource_key` LIKE 'musicbrainz:release-group:%' OR `resource_key` LIKE 'openlibrary:work:%';--> statement-breakpoint
UPDATE `storage_unidentified_files`
SET `match_key` = CASE
    WHEN `match_key` LIKE 'musicbrainz:release-group:%'
    THEN 'airmeta:album:mb-' || lower(substr(`match_key`, length('musicbrainz:release-group:') + 1))
    ELSE 'airmeta:book:ol-' || substr(`match_key`, length('openlibrary:work:') + 1)
  END
WHERE `match_key` LIKE 'musicbrainz:release-group:%' OR `match_key` LIKE 'openlibrary:work:%';--> statement-breakpoint
UPDATE `jobs`
SET `payload` = replace(replace(replace(replace(`payload`,
    '"musicbrainz:release-group:', '"airmeta:album:mb-'),
    '"musicbrainz:recording:', '"airmeta:song:mb-'),
    '"musicbrainz:artist:', '"airmeta:artist:mb-'),
    '"openlibrary:work:', '"airmeta:book:ol-')
WHERE `payload` LIKE '%"musicbrainz:%' OR `payload` LIKE '%"openlibrary:work:%';
