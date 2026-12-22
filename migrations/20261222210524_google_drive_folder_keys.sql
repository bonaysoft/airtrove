-- #998: a Google Drive key names its folder by id, so old Drive keys gain their storage's folder marker.
UPDATE `jf_media_files`
SET `remote_id` = (
  SELECT 'folder-id:' || CASE WHEN trim(`storages`.`bucket`) = '' THEN 'root' ELSE trim(`storages`.`bucket`) END || '/' || ltrim(`jf_media_files`.`remote_id`, '/')
  FROM `storages`
  WHERE `storages`.`id` = `jf_media_files`.`storage_id`
)
WHERE `storage_id` IN (SELECT `id` FROM `storages` WHERE `kind` = 'google_drive')
  AND substr(`remote_id`, 1, 10) <> 'folder-id:';
--> statement-breakpoint
UPDATE `jf_media_files`
SET `remote_path` = (
  SELECT 'folder-id:' || CASE WHEN trim(`storages`.`bucket`) = '' THEN 'root' ELSE trim(`storages`.`bucket`) END || '/' || ltrim(`jf_media_files`.`remote_path`, '/')
  FROM `storages`
  WHERE `storages`.`id` = `jf_media_files`.`storage_id`
)
WHERE `storage_id` IN (SELECT `id` FROM `storages` WHERE `kind` = 'google_drive')
  AND substr(`remote_path`, 1, 10) <> 'folder-id:';
--> statement-breakpoint
UPDATE `jf_media_subtitles`
SET `remote_id` = (
  SELECT 'folder-id:' || CASE WHEN trim(`storages`.`bucket`) = '' THEN 'root' ELSE trim(`storages`.`bucket`) END || '/' || ltrim(`jf_media_subtitles`.`remote_id`, '/')
  FROM `storages`
  WHERE `storages`.`id` = `jf_media_subtitles`.`storage_id`
)
WHERE `storage_id` IN (SELECT `id` FROM `storages` WHERE `kind` = 'google_drive')
  AND substr(`remote_id`, 1, 10) <> 'folder-id:';
--> statement-breakpoint
UPDATE `jf_media_subtitles`
SET `remote_path` = (
  SELECT 'folder-id:' || CASE WHEN trim(`storages`.`bucket`) = '' THEN 'root' ELSE trim(`storages`.`bucket`) END || '/' || ltrim(`jf_media_subtitles`.`remote_path`, '/')
  FROM `storages`
  WHERE `storages`.`id` = `jf_media_subtitles`.`storage_id`
)
WHERE `storage_id` IN (SELECT `id` FROM `storages` WHERE `kind` = 'google_drive')
  AND substr(`remote_path`, 1, 10) <> 'folder-id:';
--> statement-breakpoint
UPDATE `download_uploads`
SET `object_key` = (
  SELECT 'folder-id:' || CASE WHEN trim(`storages`.`bucket`) = '' THEN 'root' ELSE trim(`storages`.`bucket`) END || '/' || ltrim(`download_uploads`.`object_key`, '/')
  FROM `storages`
  WHERE `storages`.`id` = `download_uploads`.`storage_id`
)
WHERE `storage_id` IN (SELECT `id` FROM `storages` WHERE `kind` = 'google_drive')
  AND substr(`object_key`, 1, 10) <> 'folder-id:';
--> statement-breakpoint
UPDATE `storage_unidentified_files`
SET `object_key` = (
  SELECT 'folder-id:' || CASE WHEN trim(`storages`.`bucket`) = '' THEN 'root' ELSE trim(`storages`.`bucket`) END || '/' || ltrim(`storage_unidentified_files`.`object_key`, '/')
  FROM `storages`
  WHERE `storages`.`id` = `storage_unidentified_files`.`storage_id`
)
WHERE `storage_id` IN (SELECT `id` FROM `storages` WHERE `kind` = 'google_drive')
  AND substr(`object_key`, 1, 10) <> 'folder-id:';
--> statement-breakpoint
UPDATE `storage_unidentified_files`
SET `path` = (
  SELECT 'folder-id:' || CASE WHEN trim(`storages`.`bucket`) = '' THEN 'root' ELSE trim(`storages`.`bucket`) END || '/' || ltrim(`storage_unidentified_files`.`path`, '/')
  FROM `storages`
  WHERE `storages`.`id` = `storage_unidentified_files`.`storage_id`
)
WHERE `storage_id` IN (SELECT `id` FROM `storages` WHERE `kind` = 'google_drive')
  AND substr(`path`, 1, 10) <> 'folder-id:';
--> statement-breakpoint
UPDATE `media_file_lyrics`
SET `stem` = (
  SELECT 'folder-id:' || lower(CASE WHEN trim(`storages`.`bucket`) = '' THEN 'root' ELSE trim(`storages`.`bucket`) END) || '/' || ltrim(`media_file_lyrics`.`stem`, '/')
  FROM `jf_media_files`
  JOIN `storages` ON `storages`.`id` = `jf_media_files`.`storage_id`
  WHERE `jf_media_files`.`id` = `media_file_lyrics`.`file_id`
    AND `storages`.`kind` = 'google_drive'
)
WHERE `file_id` IN (
  SELECT `jf_media_files`.`id`
  FROM `jf_media_files`
  JOIN `storages` ON `storages`.`id` = `jf_media_files`.`storage_id`
  WHERE `storages`.`kind` = 'google_drive'
)
  AND substr(`stem`, 1, 10) <> 'folder-id:';
