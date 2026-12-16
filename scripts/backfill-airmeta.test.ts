import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { plan, scans } from './backfill-airmeta'

const mbid = 'b1392450-e666-3926-a536-22c65f834433'
const song = '01a27caf-ed01-7b2b-a870-ba20936ac3c3'
const album = '01a27caf-ed01-7b2b-a870-ba20936ac3c4'
function library() {
  const db = new DatabaseSync(':memory:')
  for (const file of readdirSync('migrations')
    .filter((file) => file.endsWith('.sql'))
    .sort())
    db.exec(readFileSync('migrations/' + file, 'utf8'))
  db.exec(`INSERT INTO jf_media_items (id,type,title,sort_title,created_at,updated_at,details) VALUES
    ('a','MusicAlbum','Album', '',1,1,'{}'),('t','Audio','Song', '',1,1,'{}'),
    ('b','Book','Book', '',1,1,'{"authorRefs":[{"id":"ol-OL123A"}]}');
    INSERT INTO jf_media_item_external_ids (id,item_id,provider,external_id,created_at,updated_at) VALUES
    ('1','a','airmeta-album','mb-${mbid}',1,1),('2','t','airmeta-song','am-${song}',1,1),
    ('3','t','airmeta-album-track','mb-${mbid}/1/2',1,1),('4','t','airmeta-album-track','a/recording/am-${song}',1,1),
    ('5','a','musicbrainz-release-group','${mbid}',1,1);`)
  return { db, scan: () => scans.flatMap((sql) => db.prepare(sql).all()) as Parameters<typeof plan>[0] }
}
test('rekeys the existing items, track positions and author references exactly once', async () => {
  const { db, scan } = library()
  db.exec(`INSERT INTO users (id,name,created_at,updated_at) VALUES ('u','Member',1,1);
    INSERT INTO requests (id,requested_by_user_id,item_id,status,created_at,updated_at) VALUES ('r','u','t','pending',1,1);
    INSERT INTO jf_custom_lists (id,kind,name,details,created_at,updated_at) VALUES ('l','Playlist','Music','{}',1,1);
    INSERT INTO jf_custom_list_items (id,list_id,item_id,position,created_at,updated_at) VALUES ('p','l','t',9,1,1);
    INSERT INTO jf_user_playback (user_id,item_id,position_ticks,favorited_at,created_at,updated_at) VALUES ('u','t',23,7,1,1);
    INSERT INTO jf_media_files (id,item_id,storage_id,remote_id,remote_path,file_name,container,created_at,updated_at)
      VALUES ('f','t','s','file','/song.flac','song.flac','flac',1,1);
    INSERT INTO jobs (id,kind,payload,status,run_after,created_at,updated_at)
      VALUES ('j','background_task','{"key":"airmeta:album:mb-${mbid}","title":"mb-${mbid}","url":"/music/songs/am-${song}"}','queued',1,1,1);`)
  const result = await plan(scan(), async (refs) =>
    refs.map(({ kind }) => ({
      id: kind === 'album' ? album : kind === 'song' ? song : '01a27caf-ed01-7b2b-a870-ba20936ac3c5',
    })),
  )
  assert.equal(result.identities, 3)
  db.exec(result.sql)
  assert.deepEqual(
    db
      .prepare("SELECT external_id FROM jf_media_item_external_ids WHERE id IN ('1','2','3','4','5') ORDER BY id")
      .all()
      .map((row) => row.external_id),
    [album, song, album + '/1/2', 'a/recording/' + song, mbid],
  )
  assert.equal(
    db.prepare("SELECT item_id FROM jf_media_item_external_ids WHERE provider='legacy-airmeta-song'").get()?.item_id,
    't',
  )
  assert.equal(
    db.prepare("SELECT json_extract(details,'$.authorRefs[0].id') id FROM jf_media_items WHERE id='b'").get()?.id,
    '01a27caf-ed01-7b2b-a870-ba20936ac3c5',
  )
  const row = db
    .prepare(`SELECT position,position_ticks,favorited_at,r.id AS request,f.id AS file
    FROM jf_media_item_external_ids x JOIN jf_custom_list_items USING(item_id)
    JOIN jf_user_playback USING(item_id) JOIN requests r USING(item_id) JOIN jf_media_files f USING(item_id)
    WHERE x.provider='airmeta-song' AND x.external_id=?`)
    .get(song)
  assert.deepEqual({ ...row }, { position: 9, position_ticks: 23, favorited_at: 7, request: 'r', file: 'f' })
  assert.deepEqual(JSON.parse(String(db.prepare('SELECT payload FROM jobs').get()?.payload)), {
    key: 'airmeta:album:' + album,
    title: 'mb-' + mbid,
    url: '/music/songs/' + song,
  })
  assert.equal((await plan(scan(), async () => [])).cells, 0)
  db.close()
})
test('refuses incomplete mappings and rolls back a collision', async () => {
  const { db, scan } = library()
  await assert.rejects(
    plan(scan(), async () => []),
    /Incomplete/,
  )
  await assert.rejects(
    plan(scan(), async (refs) => refs.map(() => ({ id: mbid }))),
    /Unresolved/,
  )
  db.exec(
    `INSERT INTO jf_media_item_external_ids (id,item_id,provider,external_id,created_at,updated_at) VALUES ('6','t','airmeta-album','${album}',1,1)`,
  )
  const result = await plan(scan(), async (refs) => refs.map(() => ({ id: album })))
  assert.throws(() => db.exec('BEGIN;' + result.sql + 'COMMIT;'), /UNIQUE/)
  db.exec('ROLLBACK')
  assert.equal(scan().length, 5)
  db.close()
})
