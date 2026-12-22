-- #664: covers stored before AirMeta's edge route still name the Cover Art Archive, and the metadata refresh never
-- reaches albums with added_at NULL. Map them once to AirMeta's edge, keeping the path after the prefix exactly.
WITH `cover` AS (
  SELECT `id`, `details`, substr(`poster`, length('https://coverartarchive.org/') + 1) AS `path`
  FROM (
    SELECT `id`, `details`,
      CASE WHEN json_valid(`details`) THEN json_extract(`details`, '$.posterPath') END AS `poster`
    FROM `jf_media_items`
  )
  WHERE substr(`poster`, 1, length('https://coverartarchive.org/')) = 'https://coverartarchive.org/'
),
`parts` AS (
  SELECT `id`, `path`, `kind`, `mbid`, `image`
  FROM (
    SELECT `id`, `path`,
      substr(`path`, 1, instr(`path`, '/') - 1) AS `kind`,
      substr(substr(`path`, instr(`path`, '/') + 1), 1,
        instr(substr(`path`, instr(`path`, '/') + 1), '/') - 1) AS `mbid`,
      substr(substr(`path`, instr(`path`, '/') + 1),
        instr(substr(`path`, instr(`path`, '/') + 1), '/') + 1) AS `image`
    FROM `cover`
    WHERE instr(`path`, '/') > 0
  )
  WHERE instr(substr(`path`, instr(`path`, '/') + 1), '/') > 0
),
`valid` AS (
  SELECT `id`, `path`, `kind`, `image`
  FROM `parts`
  WHERE length(`mbid`) = 36
    AND `mbid` GLOB '????????-????-????-????-????????????'
    AND replace(`mbid`, '-', '') NOT GLOB '*[^0-9a-fA-F]*'
    AND length(replace(`mbid`, '-', '')) = 32
),
`stems` AS (
  SELECT `id`, `digits`
  FROM (
    SELECT `id`,
      CASE
        WHEN substr(`stem`, -5) = '-1200' THEN substr(`stem`, 1, length(`stem`) - 5)
        WHEN substr(`stem`, -4) IN ('-250', '-500') THEN substr(`stem`, 1, length(`stem`) - 4)
        ELSE `stem`
      END AS `digits`
    FROM (
      SELECT `id`, substr(`image`, 1, length(`image`) - 4) AS `stem`
      FROM `valid`
      WHERE `kind` = 'release' AND length(`image`) > 4 AND substr(`image`, -4) = '.jpg'
    )
  )
)
UPDATE `jf_media_items`
SET `details` = json_set(`details`, '$.posterPath',
    'https://airmeta.tftt.cc/api/music/covers/' || (SELECT `path` FROM `valid` WHERE `valid`.`id` = `jf_media_items`.`id`)),
  `updated_at` = strftime('%s', 'now') * 1000
WHERE `id` IN (
  SELECT `id` FROM `valid`
  WHERE `kind` IN ('release', 'release-group')
    AND `image` IN ('front', 'back', 'front-250', 'front-500', 'front-1200', 'back-250', 'back-500', 'back-1200')
  UNION
  SELECT `id` FROM `stems`
  WHERE length(`digits`) > 0 AND `digits` NOT GLOB '*[^0-9]*'
);
