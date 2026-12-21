import { applyD1Migrations, env, reset } from 'cloudflare:test'
import { expect, it } from 'vitest'

it('[spec: downloads/tasks/archive/upgrade-clears-completed-stage] upgrading clears the stage of completed downloads and counts files without a file count as one', async () => {
  const index = env.TEST_MIGRATIONS.findIndex((m) => m.name.includes('download_upload_file_count'))
  expect(index).toBeGreaterThan(0)
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, index))
  const db = env.DB
  await db.batch([
    db.prepare(
      "INSERT INTO users (id,name,email,role,created_at,updated_at) VALUES ('u','Reader','test@app.test','admin',1,2)",
    ),
    db.prepare(
      "INSERT INTO downloaders (id,kind,endpoint,credentials_encrypted,created_at,updated_at) VALUES ('node','agent','','sealed',1,2)",
    ),
    db.prepare(
      "INSERT INTO storages (id,name,kind,endpoint,bucket,credentials_encrypted,is_default,created_at,updated_at) VALUES ('drive','Library','s3','https://s3.test','media','sealed',1,1,2)",
    ),
    db.prepare(`INSERT INTO downloads (id,user_id,idempotency_key,request_hash,resource_ref,resource_key,downloader_id,storage_id,spec_json,status,stage,created_at,updated_at)
 VALUES ('done','u','idem-done','hash-done','resource-done','tmdb:movie:550','node','drive','{}','completed','uploading',1,2)`),
    db.prepare(`INSERT INTO downloads (id,user_id,idempotency_key,request_hash,resource_ref,resource_key,downloader_id,storage_id,spec_json,status,stage,created_at,updated_at)
 VALUES ('busy','u','idem-busy','hash-busy','resource-busy','tmdb:tv:95396','node','drive','{}','running','uploading',1,2)`),
    db.prepare(`INSERT INTO downloads (id,user_id,idempotency_key,request_hash,resource_ref,resource_key,downloader_id,storage_id,spec_json,status,stage,created_at,updated_at)
 VALUES ('lost','u','idem-lost','hash-lost','resource-lost','tmdb:movie:551','node','drive','{}','failed','uploading',1,2)`),
    db.prepare(`INSERT INTO download_uploads (id,download_id,storage_id,idempotency_key,request_hash,object_key,file_name,content_type,file_idx,file_count,total_bytes,part_size_bytes,part_count,provider_upload_id,status,completed_parts_json,result_etag,expires_at,completed_at,canceled_at,filing_retry_at,created_at,updated_at,deleted_at)
 VALUES ('legacy','done','drive','idem-legacy','hash-legacy','Movies/Legacy.mkv','Legacy.mkv','video/x-matroska',0,NULL,100,50,2,'provider-legacy','completed','[{"partNumber":1,"etag":"e1"}]','"etag-legacy"',900,800,NULL,NULL,1,2,NULL)`),
    db.prepare(`INSERT INTO download_uploads (id,download_id,storage_id,idempotency_key,request_hash,object_key,file_name,content_type,file_idx,file_count,total_bytes,part_size_bytes,part_count,provider_upload_id,status,completed_parts_json,result_etag,expires_at,completed_at,canceled_at,filing_retry_at,created_at,updated_at,deleted_at)
 VALUES ('season','busy','drive','idem-season','hash-season','Series/S01E01.mkv','S01E01.mkv',NULL,0,2,200,100,2,'provider-season','open','[]',NULL,900,NULL,NULL,NULL,1,2,NULL)`),
  ])
  const downloadsBefore = (await db.prepare('SELECT * FROM downloads ORDER BY id').all()).results
  const uploadsBefore = (await db.prepare('SELECT * FROM download_uploads ORDER BY id').all()).results

  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(index, index + 1))

  const downloadsAfter = (await db.prepare('SELECT * FROM downloads ORDER BY id').all()).results
  const uploadsAfter = (await db.prepare('SELECT * FROM download_uploads ORDER BY id').all()).results
  expect(downloadsAfter).toEqual(downloadsBefore.map((row) => (row.id === 'done' ? { ...row, stage: null } : row)))
  expect(downloadsAfter).toEqual([
    expect.objectContaining({ id: 'busy', status: 'running', stage: 'uploading' }),
    expect.objectContaining({ id: 'done', status: 'completed', stage: null }),
    expect.objectContaining({ id: 'lost', status: 'failed', stage: 'uploading' }),
  ])
  expect(uploadsAfter).toEqual(uploadsBefore.map((row) => (row.id === 'legacy' ? { ...row, file_count: 1 } : row)))
  expect(uploadsAfter).toEqual([
    expect.objectContaining({ id: 'legacy', download_id: 'done', file_count: 1 }),
    expect.objectContaining({ id: 'season', download_id: 'busy', file_count: 2 }),
  ])
  expect((await db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([])
  await expect(
    db
      .prepare(
        `INSERT INTO download_uploads (id,download_id,storage_id,object_key,file_name,total_bytes,part_size_bytes,part_count,provider_upload_id,status,expires_at,created_at,updated_at)
 VALUES ('no-count','busy','drive','Movies/NoCount.mkv','NoCount.mkv',100,50,2,'provider-no-count','open',900,1,2)`,
      )
      .run(),
  ).rejects.toThrow('NOT NULL')
})
