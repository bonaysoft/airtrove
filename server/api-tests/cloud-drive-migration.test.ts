import { applyD1Migrations, env, reset } from 'cloudflare:test'
import { expect, it } from 'vitest'

it('[spec: cloud-drives/accounts] upgrading a populated D1 keeps previous drives, open uploads and scan results intact', async () => {
  const index = env.TEST_MIGRATIONS.findIndex((m) => m.name.includes('cloud_drive_storage_kinds'))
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
      "INSERT INTO storages (id,name,kind,endpoint,bucket,credentials_encrypted,is_default,created_at,updated_at) VALUES ('drive','Library','aliyundrive','https://openapi.alipan.com','resource','v1.sealed',1,1,2)",
    ),
    db.prepare(
      "INSERT INTO storages (id,name,kind,endpoint,bucket,credentials_encrypted,created_at,updated_at,deleted_at) VALUES ('removed','Old','zpan','https://drive.test','default','sealed',1,2,3)",
    ),
    db.prepare(`INSERT INTO downloads (id,user_id,idempotency_key,request_hash,resource_ref,resource_key,downloader_id,storage_id,spec_json,status,created_at,updated_at)
 VALUES ('film','u','idem','fingerprint','resource','tmdb:movie:550','node','drive','{}','running',1,2)`),
    db.prepare(`INSERT INTO download_uploads (id,download_id,storage_id,object_key,file_name,total_bytes,part_size_bytes,part_count,provider_upload_id,status,completed_parts_json,expires_at,created_at,updated_at)
 VALUES ('upload','film','drive','Movies/film.mkv','film.mkv',100,50,2,'sealed','open','[{"partNumber":1,"etag":"etag"}]',900,1,2)`),
    db.prepare(
      "INSERT INTO jobs (id,kind,dedupe_key,payload,status,run_after,created_at,updated_at) VALUES ('job','storage_scan','drive','{}','succeeded',1,1,2)",
    ),
    db.prepare(
      "INSERT INTO storage_scan_snapshots (id,scan_id,storage_id,scope,checkpoint,created_at,updated_at) VALUES ('scan','job','drive','scope','checkpoint',1,2)",
    ),
    db.prepare(
      "INSERT INTO storage_scan_snapshot_entries (snapshot_id,remote_id,path,created_at,updated_at) VALUES ('scan','folder','Movies',1,2)",
    ),
    db.prepare(`INSERT INTO storage_unidentified_files (id,scan_id,storage_id,object_key,path,name,size_bytes,collection_type,status,reason,guess_title,created_at,updated_at)
 VALUES ('unknown','job','drive','f','Movies/f','f',20,'movies','unidentified','failed','Film',1,2)`),
  ])
  const read = async () =>
    (
      await db.batch(
        [
          'storages',
          'downloads',
          'download_uploads',
          'storage_scan_snapshots',
          'storage_scan_snapshot_entries',
          'storage_unidentified_files',
        ].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`)),
      )
    ).map((r) => r.results)
  const before = await read()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(index, index + 1))
  expect(await read()).toEqual(before)
  expect((await db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([])
  const insert = db.prepare(
    "INSERT INTO storages (id,name,kind,endpoint,bucket,credentials_encrypted,is_default,created_at,updated_at) VALUES ('new','New',?,'https://mypikpak.com','','sealed',?,3,3)",
  )
  await expect(insert.bind('pikpak', 1).run()).rejects.toThrow('UNIQUE')
  for (const kind of ['bogus', 'xunlei']) {
    await expect(insert.bind(kind, 0).run()).rejects.toThrow('CHECK')
  }
  expect((await insert.bind('uc', 0).run()).success).toBe(true)
  expect(
    (
      await db
        .prepare(
          "INSERT INTO storages (id,name,kind,endpoint,bucket,credentials_encrypted,is_default,created_at,updated_at) VALUES ('new-pikpak','PikPak','pikpak','https://mypikpak.com','','sealed',0,3,3)",
        )
        .run()
    ).success,
  ).toBe(true)
})
