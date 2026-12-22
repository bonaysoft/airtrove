import { applyD1Migrations, env, reset } from 'cloudflare:test'
import { expect, it } from 'vitest'

it('case 15 prefixes Google Drive keys with their folder marker once and leaves everything else unchanged [spec: storages/folder-change-keeps-playing]', async () => {
  const index = env.TEST_MIGRATIONS.findIndex((m) => m.name.includes('google_drive_folder_keys'))
  expect(index).toBeGreaterThan(0)
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, index))
  const db = env.DB
  const storageIds = ['drive-a', 'drive-root', 'drive-gone', 's3']
  const statements: D1PreparedStatement[] = [
    db.prepare(
      "INSERT INTO users (id,name,email,role,created_at,updated_at) VALUES ('u','Reader','test@app.test','admin',1,2)",
    ),
    db.prepare(
      "INSERT INTO downloaders (id,kind,endpoint,credentials_encrypted,created_at,updated_at) VALUES ('node','agent','','sealed',1,2)",
    ),
    db.prepare(
      `INSERT INTO storages (id,name,kind,endpoint,bucket,prefix,credentials_encrypted,is_default,created_at,updated_at,deleted_at)
       VALUES ('drive-a','Drive A','google_drive','https://www.googleapis.com','A',NULL,'sealed',0,1,2,NULL)`,
    ),
    db.prepare(
      `INSERT INTO storages (id,name,kind,endpoint,bucket,prefix,credentials_encrypted,is_default,created_at,updated_at,deleted_at)
       VALUES ('drive-root','Drive Root','google_drive','https://www.googleapis.com','',NULL,'sealed',0,1,2,NULL)`,
    ),
    db.prepare(
      `INSERT INTO storages (id,name,kind,endpoint,bucket,prefix,credentials_encrypted,is_default,created_at,updated_at,deleted_at)
       VALUES ('drive-gone','Drive Gone','google_drive','https://www.googleapis.com','Gone',NULL,'sealed',0,1,2,5)`,
    ),
    db.prepare(
      `INSERT INTO storages (id,name,kind,endpoint,bucket,prefix,credentials_encrypted,is_default,created_at,updated_at,deleted_at)
       VALUES ('s3','Media S3','s3','https://s3.test','media','library','sealed',0,1,2,NULL)`,
    ),
    db.prepare(
      `INSERT INTO jf_media_items (id,type,title,sort_title,details,created_at,updated_at)
       VALUES ('item-1','Movie','Film','film','{}',1,2)`,
    ),
    ...storageIds.map((id) =>
      db
        .prepare(
          `INSERT INTO jobs (id,kind,dedupe_key,payload,status,run_after,created_at,updated_at)
           VALUES (?,'storage_scan',NULL,'{}','succeeded',1,1,2)`,
        )
        .bind(`job-${id}`),
    ),
    ...storageIds.map((id) =>
      db
        .prepare(
          `INSERT INTO downloads (id,user_id,idempotency_key,request_hash,resource_ref,resource_key,downloader_id,storage_id,spec_json,status,result_object_id,created_at,updated_at)
           VALUES (?,'u',?,'hash','resource','tmdb:movie:550','node',?,'{}','completed','Movies/Result.mkv',1,2)`,
        )
        .bind(`dl-${id}`, `idem-${id}`, id),
    ),
    db.prepare(
      `INSERT INTO jf_media_files (id,item_id,storage_id,remote_id,remote_path,file_name,size,container,created_at,updated_at)
       VALUES ('file-drive-a','item-1','drive-a','/Movies/Slash.mkv','/Movies/Slash.mkv','Slash.mkv',10,'mkv',1,2)`,
    ),
    db.prepare(
      `INSERT INTO jf_media_files (id,item_id,storage_id,remote_id,remote_path,file_name,size,container,created_at,updated_at)
       VALUES ('file-drive-root','item-1','drive-root','folder-id:root/Movies/Marked.mkv','folder-id:root/Movies/Marked.mkv','Marked.mkv',10,'mkv',1,2)`,
    ),
    db.prepare(
      `INSERT INTO jf_media_files (id,item_id,storage_id,remote_id,remote_path,file_name,size,container,created_at,updated_at)
       VALUES ('file-drive-gone','item-1','drive-gone','Movies/Gone.mkv','Movies/Gone.mkv','Gone.mkv',10,'mkv',1,2)`,
    ),
    db.prepare(
      `INSERT INTO jf_media_files (id,item_id,storage_id,remote_id,remote_path,file_name,size,container,created_at,updated_at)
       VALUES ('file-s3','item-1','s3','library/Movies/Kept.mkv','library/Movies/Kept.mkv','Kept.mkv',10,'mkv',1,2)`,
    ),
    db.prepare(
      `INSERT INTO jf_media_subtitles (id,item_id,file_id,storage_id,remote_id,remote_path,file_name,display_title,codec,created_at,updated_at)
       VALUES ('sub-drive-a','item-1','file-drive-a','drive-a','/Movies/Slash.srt','/Movies/Slash.srt','Slash.srt','English','srt',1,2)`,
    ),
    db.prepare(
      `INSERT INTO jf_media_subtitles (id,item_id,file_id,storage_id,remote_id,remote_path,file_name,display_title,codec,created_at,updated_at)
       VALUES ('sub-drive-root','item-1','file-drive-root','drive-root','Movies/Marked.srt','Movies/Marked.srt','Marked.srt','English','srt',1,2)`,
    ),
    db.prepare(
      `INSERT INTO jf_media_subtitles (id,item_id,file_id,storage_id,remote_id,remote_path,file_name,display_title,codec,created_at,updated_at)
       VALUES ('sub-drive-gone','item-1','file-drive-gone','drive-gone','Movies/Gone.srt','Movies/Gone.srt','Gone.srt','English','srt',1,2)`,
    ),
    db.prepare(
      `INSERT INTO jf_media_subtitles (id,item_id,file_id,storage_id,remote_id,remote_path,file_name,display_title,codec,created_at,updated_at)
       VALUES ('sub-s3','item-1','file-s3','s3','library/Movies/Kept.srt','library/Movies/Kept.srt','Kept.srt','English','srt',1,2)`,
    ),
    ...(
      [
        ['drive-a', 'done', '/Movies/UploadDone.mkv', 'completed'],
        ['drive-a', 'open', '/Movies/UploadOpen.mkv', 'open'],
        ['drive-root', 'done', 'folder-id:root/Movies/MarkedUpload.mkv', 'completed'],
        ['drive-root', 'open', 'Movies/RootUpload.mkv', 'open'],
        ['drive-gone', 'done', 'Movies/GoneUpload.mkv', 'completed'],
        ['drive-gone', 'open', 'Movies/GoneOpen.mkv', 'open'],
        ['s3', 'done', 'library/Movies/S3Done.mkv', 'completed'],
        ['s3', 'open', 'library/Movies/S3Open.mkv', 'open'],
      ] as const
    ).map(([storage, suffix, objectKey, status]) =>
      db
        .prepare(
          `INSERT INTO download_uploads (id,download_id,storage_id,idempotency_key,request_hash,object_key,file_name,file_idx,file_count,total_bytes,part_size_bytes,part_count,provider_upload_id,status,completed_parts_json,expires_at,completed_at,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,0,1,100,50,2,'provider',?,'[]',900,?,1,2)`,
        )
        .bind(
          `upload-${storage}-${suffix}`,
          `dl-${storage}`,
          storage,
          `idem-${storage}-${suffix}`,
          `hash-${suffix}`,
          objectKey,
          `${suffix}.mkv`,
          status,
          status === 'completed' ? 800 : null,
        ),
    ),
    ...(
      [
        ['drive-a', '/Movies/Unknown.mkv', '/Movies/Unknown.mkv'],
        ['drive-root', 'folder-id:root/Movies/MarkedUnknown.mkv', 'folder-id:root/Movies/MarkedUnknown.mkv'],
        ['drive-gone', 'Movies/GoneUnknown.mkv', 'Movies/GoneUnknown.mkv'],
        ['s3', 'library/Movies/KeptUnknown.mkv', 'library/Movies/KeptUnknown.mkv'],
      ] as const
    ).map(([storage, objectKey, path]) =>
      db
        .prepare(
          `INSERT INTO storage_unidentified_files (id,scan_id,storage_id,object_key,path,name,size_bytes,collection_type,status,reason,guess_title,created_at,updated_at)
           VALUES (?,?,?,?,?,?,10,'movies','unidentified','no_match','Unknown',1,2)`,
        )
        .bind(`unknown-${storage}`, `job-${storage}`, storage, objectKey, path, `${storage}.mkv`),
    ),
    db.prepare(
      `INSERT INTO media_file_lyrics (file_id,stem,state,source,checked_at,created_at,updated_at)
       VALUES ('file-drive-a','/movies/slash','found','tags',1,1,2)`,
    ),
    db.prepare(
      `INSERT INTO media_file_lyrics (file_id,stem,state,source,checked_at,created_at,updated_at)
       VALUES ('file-drive-root','folder-id:root/movies/marked','found','tags',1,1,2)`,
    ),
    db.prepare(
      `INSERT INTO media_file_lyrics (file_id,stem,state,source,checked_at,created_at,updated_at)
       VALUES ('file-drive-gone','movies/gone','found','tags',1,1,2)`,
    ),
    db.prepare(
      `INSERT INTO media_file_lyrics (file_id,stem,state,source,checked_at,created_at,updated_at)
       VALUES ('file-s3','library/movies/kept','found','tags',1,1,2)`,
    ),
  ]
  await db.batch(statements)

  const read = async () => ({
    storages: (await db.prepare('SELECT * FROM storages ORDER BY 1').all()).results,
    downloads: (await db.prepare('SELECT * FROM downloads ORDER BY 1').all()).results,
    jf_media_files: (await db.prepare('SELECT * FROM jf_media_files ORDER BY 1').all()).results,
    jf_media_subtitles: (await db.prepare('SELECT * FROM jf_media_subtitles ORDER BY 1').all()).results,
    download_uploads: (await db.prepare('SELECT * FROM download_uploads ORDER BY 1').all()).results,
    storage_unidentified_files: (await db.prepare('SELECT * FROM storage_unidentified_files ORDER BY 1').all()).results,
    media_file_lyrics: (await db.prepare('SELECT * FROM media_file_lyrics ORDER BY 1').all()).results,
  })
  const before = await read()
  const buckets = new Map<string, string | null>([
    ['drive-a', 'A'],
    ['drive-root', ''],
    ['drive-gone', 'Gone'],
    ['s3', null],
  ])
  const prefixOf = (storageId: string) => {
    const bucket = buckets.get(storageId)
    return bucket === null || bucket === undefined ? null : `folder-id:${bucket.trim() || 'root'}/`
  }
  const markedKey = (storageId: string, value: string) => {
    const prefix = prefixOf(storageId)
    if (prefix === null || value.startsWith('folder-id:')) return value
    return `${prefix}${value.replace(/^\/+/u, '')}`
  }
  const markedStem = (storageId: string, value: string) => {
    const prefix = prefixOf(storageId)
    if (prefix === null || value.startsWith('folder-id:')) return value
    return `${prefix.toLowerCase()}${value.replace(/^\/+/u, '')}`
  }
  const mediaStorage = new Map(
    (before.jf_media_files as Array<{ id: string; storage_id: string }>).map((row) => [row.id, row.storage_id]),
  )
  const expected = {
    ...before,
    jf_media_files: (before.jf_media_files as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      remote_id: markedKey(row.storage_id as string, row.remote_id as string),
      remote_path: markedKey(row.storage_id as string, row.remote_path as string),
    })),
    jf_media_subtitles: (before.jf_media_subtitles as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      remote_id: markedKey(row.storage_id as string, row.remote_id as string),
      remote_path: markedKey(row.storage_id as string, row.remote_path as string),
    })),
    download_uploads: (before.download_uploads as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      object_key: markedKey(row.storage_id as string, row.object_key as string),
    })),
    storage_unidentified_files: (before.storage_unidentified_files as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      object_key: markedKey(row.storage_id as string, row.object_key as string),
      path: markedKey(row.storage_id as string, row.path as string),
    })),
    media_file_lyrics: (before.media_file_lyrics as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      stem: markedStem(mediaStorage.get(row.file_id as string) as string, row.stem as string),
    })),
  }

  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(index, index + 1))
  const after = await read()
  expect(after).toEqual(expected)
  expect(
    (after.jf_media_files as Array<Record<string, unknown>>).find((row) => row.id === 'file-drive-a'),
  ).toMatchObject({
    remote_id: 'folder-id:A/Movies/Slash.mkv',
    remote_path: 'folder-id:A/Movies/Slash.mkv',
  })
  expect(
    (after.jf_media_files as Array<Record<string, unknown>>).find((row) => row.id === 'file-drive-root'),
  ).toMatchObject({
    remote_id: 'folder-id:root/Movies/Marked.mkv',
    remote_path: 'folder-id:root/Movies/Marked.mkv',
  })
  expect(
    (after.media_file_lyrics as Array<Record<string, unknown>>).find((row) => row.file_id === 'file-drive-gone'),
  ).toMatchObject({
    stem: 'folder-id:gone/movies/gone',
  })
  expect((after.jf_media_files as Array<Record<string, unknown>>).filter((row) => row.storage_id === 's3')).toEqual(
    (before.jf_media_files as Array<Record<string, unknown>>).filter((row) => row.storage_id === 's3'),
  )
  expect(
    (after.downloads as Array<Record<string, unknown>>).every((row) => row.result_object_id === 'Movies/Result.mkv'),
  ).toBe(true)
  expect((await db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([])

  for (const query of env.TEST_MIGRATIONS[index]!.queries) await db.prepare(query).run()
  expect(await read()).toEqual(after)
})
