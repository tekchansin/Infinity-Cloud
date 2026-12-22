// How answers are kept, whole requests, without MusicBrainz: whole ones in R2 (a Map here), half ones in D1 (a real SQLite with
// a page limit, as D1's 500 MB). node test_full.mjs   (Node 22+)
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert';
import fs from 'node:fs';
import worker, { moveOld } from './src/index.js';

const DAY = 86400_000;
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
const r2 = new Map(); let order = [], r2Down = false, d1Down = false, lastPut = new Map();
const env = {
  DB: { prepare: (sql) => {
    if (d1Down && /answers|throttle/.test(sql)) { const no = async () => { throw new Error("D1_ERROR: exceeded D1's free tier daily row write limit") }; const q = { bind: () => q, run: no, all: no, first: no }; return q }
    let a = [];
    const q = { bind: (...x) => { a = x; return q }, run: async () => db.prepare(sql).run(...a), all: async () => ({ results: db.prepare(sql).all(...a) }),
      first: async (c) => { const r = db.prepare(sql).get(...a); return r === undefined ? null : c ? r[c] : r } };
    return q;
  } },
  ANSWERS: {
    get: async (k) => { if (r2Down) throw new Error('R2 down'); const o = r2.get(k); return o ? { customMetadata: o.meta, json: async () => JSON.parse(o.body) } : null },
    head: async (k) => { if (r2Down) throw new Error('R2 down'); return r2.has(k) ? {} : null },
    put: async (k, body, o) => {
      if (r2Down) throw new Error('R2 down');
      if (Date.now() - (lastPut.get(k) ?? 0) < 1000) throw new Error('429: one write a second per object');  // as R2 does
      order.push(k); lastPut.set(k, Date.now()); r2.set(k, { body, meta: o.customMetadata });
    },
  },
};
const edition = (id, date, type = 'Album', status = 'Official') => ({ id, title: 'Blue', date, status, 'release-group': { 'primary-type': type }, 'artist-credit': [{ name: 'Joni' }] });
let found = [edition('r1', '1971')], detail = {}, urls = [];
let asked = 0, mb = 'up';   // MusicBrainz: up / down / knows nothing
globalThis.fetch = async (u) => {
  asked++; urls.push(String(u));
  if (mb === 'down') return new Response('{"error":"busy"}', { status: 500 });
  return Response.json(String(u).includes('limit=10')
    ? { releases: mb === 'none' ? [] : found }
    : { ...detail, id: /release\/(\w+)/.exec(String(u))[1], media: [{ tracks: [{ position: 1, title: 'All I Want' }] }], 'artist-credit': [{ name: 'Joni' }] });
};
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const key = 'Blue\u001fJoni';
const ask = async () => {
  asked = 0; db.exec('UPDATE throttle SET at = 0');
  const waits = [], r = await worker.fetch(new Request('https://x/v1/album?album=Blue&artist=Joni'), env, { waitUntil: (x) => waits.push(x) });
  const v = await r.json(); const now = asked; await Promise.all(waits);
  return { code: r.status, v, asked: now, age: r.headers.get('cache-control') };
};
const rows = (w = '1') => db.prepare(`SELECT count(*) n FROM answers WHERE ${w}`).get().n;
const put1 = (kind, k, json, fetched, partial) => db.prepare('INSERT OR REPLACE INTO answers VALUES (?,?,?,?,?,?)').run(kind, k, 'en', json, fetched, partial);
const reset = () => { db.exec('DELETE FROM answers'); r2.clear(); lastPut.clear(); mb = 'up'; r2Down = false };
const only = () => { assert.equal(r2.size, 1); return [...r2.values()][0] };
const age = (days) => { only().meta.until = String(Date.now() - days * DAY); lastPut.clear() };
const pass = (n) => console.log('PASS', n);

// a new answer: whole → R2 for 90 days, nothing in D1; the next asker reads it
let a = await ask();
assert.deepEqual([a.code, a.v.tracks[0].title, rows()], [200, 'All I Want', 0]);
assert.ok(Math.abs(only().meta.until - Date.now() - 90 * DAY) < 5000);
assert.match([...r2.keys()][0], /^album2\/en\/[0-9a-f]{64}$/);
a = await ask(); assert.deepEqual([a.code, a.v.date, a.asked], [200, '1971', 0]); pass('kept-in-r2');

// the year: the search shows reissues only and a single of that name; the release group knows when the album came out first
found = [edition('single', '1970', 'Single'), edition('boot', '1969', 'Album', 'Bootleg'), edition('cd', '1987'), edition('lp', '2015')];
detail = { date: '1987', 'release-group': { 'first-release-date': '1959-08-17' } };
reset(); urls = []; a = await ask(); assert.equal(a.v.date, '1959'); assert.match(urls[1], /release\/cd\?.*release-groups/, 'the album, not the single or the bootleg');
detail = { 'release-group': { 'first-release-date': '' } }; reset(); found = [edition('cd', '1987'), edition('lp', '1975')];
a = await ask(); assert.equal(a.v.date, '1975', 'no date there: the first of the editions found');
found = [edition('r1', '1971')]; detail = {}; reset(); await ask(); pass('first-year');

// old: served at once, the new one behind it (also when it comes within R2's one write a second)
only().body = '{"status":"ok","date":"1900"}'; age(5);
a = await ask(); assert.equal(a.v.date, '1900');
a = await ask(); assert.deepEqual([a.v.date, a.asked], ['1971', 0]); pass('old-then-new');

// old, and MusicBrainz is down: the old one, and nobody asks again for 10 minutes; it is still there a year of trouble later
only().body = '{"status":"ok","date":"1900"}'; age(300); mb = 'down';
a = await ask(); assert.deepEqual([a.code, a.v.date], [200, '1900']);
a = await ask(); assert.deepEqual([a.v.date, a.asked], ['1900', 0]);
assert.ok(only().meta.until - Date.now() <= 600_000 && rows() === 0); pass('old-while-down');

// found once and not now: the old one stays
age(5); mb = 'none'; await ask(); a = await ask(); assert.deepEqual([a.v.date, a.asked], ['1900', 0]); pass('never-worse');

// "none" is asked again after 30 days, not 90
reset(); mb = 'none'; a = await ask(); assert.equal(a.v.status, 'none');
assert.ok(Math.abs(only().meta.until - Date.now() - 30 * DAY) < 5000); pass('none-30-days');

// new, and MusicBrainz is down: a half answer in D1 for 10 minutes, made whole by the cron → R2, D1 empty again
reset(); mb = 'down'; a = await ask();
assert.deepEqual([a.code, a.v.partial, rows('partial = 1'), r2.size], [200, true, 1, 0]);
a = await ask(); assert.equal(a.asked, 0);
mb = 'up'; await worker.scheduled({}, env); assert.equal(r2.size, 0, 'not before its 10 minutes');
db.exec(`UPDATE answers SET fetched = fetched - 660000`); db.exec('UPDATE throttle SET at = 0');
await worker.scheduled({}, env); assert.deepEqual([rows(), JSON.parse(only().body).date], [0, '1971']); pass('half-then-whole');

// from before R2: read from D1 as it is (whole = 90 days from when it was fetched), moved by the cron; unread kinds just go
reset(); put1('album2', key, '{"status":"ok","date":"1950"}', Date.now() - 60 * DAY, 0);
a = await ask(); assert.deepEqual([a.v.date, a.asked], ['1950', 0]);
for (let i = 0; i < 30; i++) put1('artist', 'dead ' + i, '{"status":"ok"}', i, 0);
for (const n of [10, 10, 10, 1, 0]) assert.equal(await moveOld(env), n);
assert.deepEqual([rows(), r2.size], [0, 1]);
assert.ok(Math.abs(only().meta.until - Date.now() - 30 * DAY) < 5000);
a = await ask(); assert.deepEqual([a.v.date, a.asked], ['1950', 0]); pass('moved-from-d1');
// a half answer of a kind nobody reads any more does not stand in the cron's way
put1('album', 'x', '{}', 1, 1); put1('album', 'y', '{}', 2, 1); await worker.scheduled({}, env); assert.equal(rows(), 0); pass('dead-half-ones');
// a newer answer in R2 is not put back to the old one
put1('album2', key, '{"status":"ok","date":"1111"}', 5, 0); await moveOld(env); assert.equal(JSON.parse(only().body).date, '1950'); pass('newer-stays');
// one run of the cron does both, the half answer before the move; one going wrong does not stop the other
reset(); order = []; put1('album2', key, '{"status":"none","partial":true}', 1, 1); put1('genre', 'Old', '{"status":"ok"}', Date.now(), 0);
db.exec('UPDATE throttle SET at = 0'); await worker.scheduled({}, env);
assert.deepEqual([rows(), r2.size, order.map((k) => k.split('/')[0])], [0, 2, ['album2', 'genre']]);
reset(); put1('album2', key, 'not json', 1, 1); put1('genre', 'Old', '{"status":"ok"}', Date.now(), 0);
await worker.scheduled({}, env); assert.equal(r2.size, 1); pass('cron-order');

// D1 full to its last small row (as it was on 12-21): whole and half answers both reach the asker, whole ones are kept
reset(); db.exec('PRAGMA max_page_count = 800');
for (const b of [JSON.stringify({ status: 'ok', pad: 'x'.repeat(3000) }), '{}'])
  for (let i = 0; ; i++) try { put1('artist2', b.length + ' fill ' + i, b, 5000 + i, 0) } catch (e) { assert.match(String(e), /full/); break }
a = await ask(); assert.deepEqual([a.code, a.v.date, r2.size], [200, '1971', 1]);
r2.clear(); lastPut.clear(); mb = 'down'; a = await ask(); assert.deepEqual([a.code, a.v.partial], [200, true]); pass('d1-full');

// R2 down: the asker has the answer all the same, and nothing old is lost from D1
mb = 'up'; r2Down = true; const before = rows(); a = await ask(); assert.deepEqual([a.code, a.v.date], [200, '1971']);
assert.equal(await moveOld(env), 0); assert.equal(rows(), before); pass('r2-down');

// D1 gives nothing (its daily limit): what is in R2 is served as ever, a new one is a half answer — the Core asks by itself
r2Down = false; r2.clear(); lastPut.clear(); await ask(); d1Down = true;
a = await ask().catch((e) => ({ threw: String(e) })); assert.deepEqual([a.code, a.v.date], [200, '1971']);
r2.clear(); a = await ask(); assert.deepEqual([a.code, a.v.partial], [200, true]); pass('d1-down');
