// infinity-meta — the "recipe server" (DESKTOP_PLAN §8): one shared cache of what the Mac app looks up about an artist,
// fetched here from the sources (MusicBrainz, Wikidata, Wikipedia, Deezer, Last.fm) — clients only read, so
// nobody can write a bio for everybody. API keys live here as secrets, never in the app. No photo files: answers carry
// the picture's address and the app downloads it from the source. A request carries the artist name and the language,
// nothing about the user (no IP stored).
//   GET /v1/artist?name=<name>&lang=<en|th|ja|zh|ko>  → the Core's /api/artistinfo shape, photo = URL ({status:'none'} if unknown)
//   GET /v1/genre?name=<name>&lang=…  → {name, status, bio} — a genre page's Wikipedia text (the Core's Metadata::genre shape)
//   GET /v1/album?album=<title>&artist=<name>  → {status, source, date, albumArtist, genre, tracks: [{disc, no, title}]} — an album's
//     own tags from MusicBrainz (CC0), for Library Health › Find missing tags online (InfinityDesktop core/api_tagfill.cpp)
const UA = 'InfinityRecipeServer/1.0 (https://anantarultimate.com)';
const DAY = 86400_000, RETRY_MS = 10 * 60_000, LANGS = ['en', 'th', 'ja', 'zh', 'ko'];
const WHO = new Set(['Q5', 'Q215380', 'Q5741069', 'Q2088357', 'Q9212979', 'Q216337', 'Q641066']);  // people / bands (Wikidata P31)
const SKIP = new Set(['references', 'external links', 'see also', 'notes', 'further reading', 'sources', 'bibliography', 'discography',
  'filmography', 'awards and nominations', 'footnotes', 'citations', 'track listing', 'personnel', 'charts', 'weekly charts',
  'year-end charts', 'certifications', 'certifications and sales', 'release history', 'credits and personnel']);

const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', ...extra },
});
export const same = (s) => s.replace(/[‐-—]/g, '-').replace(/\s+/g, ' ').trim();  // case kept: "LiSA" is not "Lisa"
export const norm = (s) => same(s).toLowerCase();
// the same artist written another way: as written, all in small letters ("norah jones"), or a capital at a word's start only
// ("Dead by April" / "Dead By April") — a change inside a word is another artist ("LiSA" J-pop, "LISA" / "Lisa" BLACKPINK)
export function loose(asked, found) {
  const a = same(asked), b = same(found);
  if (a === b) return true;
  if (a.toLowerCase() !== b.toLowerCase()) return false;
  if (a === a.toLowerCase()) return true;
  for (let i = 1; i < a.length; i++) if (a[i] !== b[i] && !/[\s\-(.&/]/.test(a[i - 1])) return false;
  return a[0] === b[0] || a[0].toLowerCase() === b[0].toLowerCase();
}
const get = (url, ms = 12000) => fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
async function getJson(url, ms) {
  try {
    const r = await get(url, ms);
    if (r.ok) return await r.json();
    console.log('upstream', r.status, new URL(url).host)  // error path only (wrangler tail)
  } catch (e) { console.log('upstream failed', new URL(url).host, String(e)) }
  return null;
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
// MusicBrainz asks for one call a second per client; here every user is one client, so the slot is shared through D1.
// One query books the next free slot (1.1 s after the last one booked) and the call waits for it. A queue longer than
// MB_WAIT_MS books nothing → false: the answer is partial at once (the Core asks MusicBrainz itself, the cron heals the
// row) instead of calling anyway and earning a 503 (2026-12-01: the old 300 ms poll ran 64k D1 queries a day).
// The throttle row exists on the live database (schema.sql); without it nothing is booked = every answer partial.
const MB_WAIT_MS = 4000;
async function mbTurn(env) {
  const now = Date.now();
  const at = await env.DB.prepare("UPDATE throttle SET at = max(at + 1100, ?) WHERE name = 'mb' AND at + 1100 <= ? RETURNING at")
    .bind(now, now + MB_WAIT_MS).first('at').catch((e) => console.log('no slot from D1', String(e)));  // e.g. the day's writes used up
  if (at == null) return false;
  if (at > now) await sleep(at - now);
  return true;
}
async function mb(env, path, st) {
  for (let attempt = 0; attempt < 2; attempt++) {  // "busy" (503) is worth one more try, as the Core does (metadata.cpp mbGet)
    if (!await mbTurn(env)) { console.log('mb queue full'); break }
    try {
      const r = await get('https://musicbrainz.org/ws/2/' + path);
      if (r.ok) return await r.json();
      console.log('upstream', r.status, 'musicbrainz.org');  // error path only (wrangler tail)
      if (r.status >= 400 && r.status < 500 && r.status !== 429) return null;  // the question was wrong: asking again will not help
      if (r.status !== 503) break;
    } catch (e) { console.log('upstream failed musicbrainz.org', String(e)); break }
    await sleep(1500);
  }
  st.failed = true;  // busy / no answer: what we got is kept only briefly (refresh())
  return null;
}

// HTML of a Wikipedia article → intro + sections, article links as ⟦title|label⟧ (the Core's wikipediaLinked, same rules)
const text = (h) => h.replace(/<[^>]*>/g, '').replace(/&(#x?[0-9a-f]+|amp|quot|apos|lt|gt|nbsp);/gi, (m, e) => {
  const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }[e.toLowerCase()];
  if (named) return named;
  const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return Number.isFinite(cp) ? String.fromCodePoint(cp === 160 ? 32 : cp) : m;
});
function dropBlocks(h, open, close) {
  for (let a; (a = h.indexOf(open)) !== -1;) {
    let depth = 0, at = a;
    for (;;) {
      const no = h.indexOf(open, at + 1), nc = h.indexOf(close, at + 1);
      if (nc === -1) return h.slice(0, a);
      if (no !== -1 && no < nc) { depth++; at = no; continue }
      if (depth === 0) { h = h.slice(0, a) + h.slice(nc + close.length); break }
      depth--; at = nc;
    }
  }
  return h;
}
export function linkedBio(html) {
  let h = html;
  for (const [o, c] of [['<table', '</table>'], ['<style', '</style>'], ['<sup', '</sup>'], ['<figure', '</figure>']]) h = dropBlocks(h, o, c);
  const titles = new Set();
  h = h.replace(/<a href="\/wiki\/([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (m, target, inner) => {
    const label = text(inner);
    let t;
    try { t = decodeURIComponent(target).replace(/_/g, ' ') } catch { t = target.replace(/_/g, ' ') }
    t = t.split('#')[0];
    if (!t || t.includes(':') || !label) return label;
    titles.add(t);
    return `⟦${t}|${label}⟧`;
  });
  let intro = null, cur = [], curTitle = '', curLevel = 0, skipping = false;
  const sections = [];
  const flush = () => {
    const t = cur.join('\n').trim();
    if (!skipping && t && sections.length < 14) sections.push({ title: curTitle, level: curLevel, text: t });
    cur = [];
  };
  for (const m of h.matchAll(/<(p|h2|h3)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
    if (m[1] === 'p') { const t = text(m[2]).trim(); if (t) cur.push(t); continue }
    const t = text(m[2]).trim();
    if (intro === null) { intro = cur.join('\n').trim(); cur = [] } else flush();
    curTitle = t; curLevel = m[1] === 'h2' ? 2 : 3;
    if (curLevel === 2) skipping = SKIP.has(t.toLowerCase());
  }
  if (intro === null) intro = cur.join('\n').trim(); else flush();
  return { intro, sections, titles: [...titles] };
}

async function wikipedia(lang, title) {
  const v = await getJson(`https://${lang}.wikipedia.org/w/api.php?action=parse&format=json&formatversion=2&redirects=1&prop=text` +
    `&disableeditsection=1&disabletoc=1&page=${encodeURIComponent(title)}`, 15000);
  const html = v?.parse?.text;
  if (!html) return null;
  const b = linkedBio(html);
  if (b.intro.length < 40) return null;
  // which linked titles are people / bands — the batches at once
  const batches = [];
  for (let i = 0; i < b.titles.length && i < 200; i += 50) batches.push(b.titles.slice(i, i + 50));
  const links = {};
  await Promise.all(batches.map(async (batch) => {
    const wd = await getJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=claims|sitelinks&sitefilter=${lang}wiki` +
      `&sites=${lang}wiki&titles=${encodeURIComponent(batch.join('|'))}`, 15000);
    for (const e of Object.values(wd?.entities ?? {})) {
      const person = (e.claims?.P31 ?? []).some((c) => WHO.has(c.mainsnak?.datavalue?.value?.id));
      const t = e.sitelinks?.[lang + 'wiki']?.title;
      if (person && t) links[t] = 'artist';
    }
  }));
  const page = v.parse.title;
  return { lang, title: page, url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(page.replace(/ /g, '_'))}`, intro: b.intro,
    sections: b.sections, links };
}

// the name as written first (owner 2026-11-22: "LiSA" (J-pop) and "Lisa"/"LISA" (BLACKPINK) shared one photo — most fans won
// among the same letters), the most fans among those; none written so, and the letters are several artists' (LiSA, Lisa) →
// no Deezer photo: which one is meant is not known (MusicBrainz → Wikimedia Commons may still know); one spelling only → it
async function deezerPhoto(name, st) {
  const d = await getJson('https://api.deezer.com/search/artist?limit=12&q=' + encodeURIComponent(name));
  if (!d) st.failed = true;  // no answer is not "no photo"
  const want = norm(name), exact = same(name);
  const xs = (d?.data ?? []).filter((x) => norm(x.name) === want && !String(x.picture_xl).includes('/artist//'));
  const mine = xs.filter((x) => same(x.name) === exact), near = xs.filter((x) => loose(name, x.name));
  const pool = mine.length ? mine : new Set(near.map((x) => same(x.name))).size === 1 ? near : [];
  const best = pool.reduce((b, x) => (!b || (x.nb_fan ?? 0) > (b.nb_fan ?? 0) ? x : b), null);
  return best ? best.picture_xl.replace('1000x1000', '1500x1500') : '';
}

// a Wikidata item → its entity and its Wikipedia article in the wanted language, else English (the Core's wikiArticle)
async function wikiArticle(qid, lang) {
  const wd = await getJson(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`);
  const e = wd?.entities?.[qid];
  for (const l of [lang, 'en']) {
    const title = e?.sitelinks?.[l + 'wiki']?.title;
    const bio = title && await wikipedia(l, title);
    if (bio) return { e, bio };
  }
  return { e, bio: null };
}

export async function fetchArtist(env, name, lang, st = { failed: false }) {
  const want = norm(name);
  const out = { name };
  const photo = deezerPhoto(name, st);  // beside the MusicBrainz → Wikipedia chain
  const sr = await mb(env, 'artist/?fmt=json&limit=8&query=' + encodeURIComponent(`artist:"${name}"`), st);
  const good = (sr?.artists ?? []).filter((a) => a.score >= 90);
  const hit = good.find((a) => same(a.name) === same(name)) ??  // the name as written first ("LiSA", not "Lisa")
    good.find((a) => loose(name, a.name) || (a.aliases ?? []).some((al) => loose(name, al.name)));
  let qid = '';
  if (hit) {
    const a = await mb(env, `artist/${hit.id}?fmt=json&inc=url-rels+artist-rels+genres+tags`, st);
    if (a) {
      Object.assign(out, { mbid: hit.id, type: a.type ?? '', disambiguation: a.disambiguation ?? '', begin: a['life-span']?.begin ?? '',
        end: a['life-span']?.end ?? '', ended: !!a['life-span']?.ended, area: a.area?.name ?? '', beginArea: a['begin-area']?.name ?? '',
        endArea: a['end-area']?.name ?? '' });
      out.genres = (a.genres ?? []).sort((x, y) => y.count - x.count).slice(0, 5).map((g) => g.name);
      const people = new Map();
      for (const r of a.relations ?? []) {
        if (r.type !== 'member of band') continue;
        const back = r.direction === 'backward', k = (back ? 'm:' : 'g:') + r.artist.name;
        if (!people.has(k)) people.set(k, { name: r.artist.name, role: back ? 'member' : 'group', stints: [], instruments: [] });
        const p = people.get(k);
        p.stints.push({ begin: r.begin ?? '', end: r.end ?? '', ended: !!r.ended });
        for (const at of r.attributes ?? []) if (at !== 'original' && at !== 'founder' && !p.instruments.includes(at)) p.instruments.push(at);
      }
      out.members = [...people].filter(([k]) => k[0] === 'm').map(([, p]) => p);
      out.groups = [...people].filter(([k]) => k[0] === 'g').map(([, p]) => p);
      out.links = {};
      for (const r of a.relations ?? []) {
        const url = r.url?.resource;
        if (!url) continue;
        if (r.type === 'wikidata') qid = url.slice(url.lastIndexOf('/') + 1);
        else if (['official homepage', 'discogs', 'allmusic', 'last.fm'].includes(r.type) && !out.links[r.type]) out.links[r.type] = url;
      }
    }
  }
  let commons = '';
  if (qid) {
    out.wikidata = qid;
    const { e, bio } = await wikiArticle(qid, lang);
    if (bio) out.bio = bio;
    commons = e?.claims?.P18?.[0]?.mainsnak?.datavalue?.value ?? '';
  }
  // extras that need our key (fanart.tv dropped 2026-11-05 — owner: nothing showed it; Deezer + Commons photos are enough)
  const extras = [];
  if (env.LASTFM_KEY) extras.push(getJson(`https://ws.audioscrobbler.com/2.0/?method=artist.getsimilar&format=json&limit=12&autocorrect=1&artist=` +
    `${encodeURIComponent(name)}&api_key=${env.LASTFM_KEY}`).then((s) => { out.similar = (s?.similarartists?.artist ?? []).map((x) => x.name) }));
  await Promise.all(extras);
  let pic = await photo, source = 'Deezer';
  if (!pic && commons) { pic = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(commons.replace(/ /g, '_'))}?width=1600`; source = 'Wikimedia Commons' }
  if (pic) { out.photoUrl = pic; out.photoSource = source }
  out.status = out.mbid || out.photoUrl ? 'ok' : 'none';
  if (st.failed && !out.mbid) out.partial = true;  // the Core asks the sources itself then (metadata.cpp fetch)
  return out;
}

// a genre's Wikipedia article (the Core's wikiGenre, metadata.cpp — the same titles in the same order, owner 2026-11-26: one
// copy for everybody): a main genre's own article, else "<name> music" / "<name>", through Wikidata (the UI's language when
// that Wikipedia has it), else a search. Wikipedia not reached at all = partial (kept 10 minutes)
const GENRE_MAIN = {
  'Pop/Rock': 'Pop rock', 'R&B': 'Rhythm and blues', 'Stage & Screen': 'Film score', Rap: 'Hip-hop', Vocal: 'Traditional pop',
  International: 'World music', 'Comedy/Spoken': 'Spoken word', "Children's": "Children's music", Holiday: 'Christmas music',
  Religious: 'Christian music', 'Avant-Garde': 'Avant-garde music', 'Easy Listening': 'Easy listening', 'New Age': 'New-age music',
  Electronic: 'Electronic music', Country: 'Country music', Folk: 'Folk music', Classical: 'Classical music', Latin: 'Latin music',
  Reggae: 'Reggae', Blues: 'Blues', Jazz: 'Jazz' };
export async function fetchGenre(env, name, lang) {
  const spaced = name.replace(/\//g, ' ');
  let reached = false;
  for (const t of [...(GENRE_MAIN[name] ? [GENRE_MAIN[name]] : []), spaced + ' music', spaced]) {
    const v = await getJson('https://en.wikipedia.org/w/api.php?action=query&format=json&redirects=1&prop=pageprops' +
      '&ppprop=wikibase_item|disambiguation&titles=' + encodeURIComponent(t), 10000);
    if (!v) continue;
    reached = true;
    for (const p of Object.values(v.query?.pages ?? {})) {
      const qid = p.pageprops?.wikibase_item;
      if ('missing' in p || p.pageprops?.disambiguation !== undefined || p.title === 'Music genre' || !qid) continue;
      const { bio } = await wikiArticle(qid, lang);
      if (bio) return { name, status: 'ok', bio };
    }
  }
  for (const l of new Set([lang, 'en'])) {  // the Core's wikiAbout: "<name> music genre", the first hit
    const s = await getJson(`https://${l}.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=1&srsearch=` +
      encodeURIComponent(name + ' music genre'), 10000);
    const t = s?.query?.search?.[0]?.title, bio = t && await wikipedia(l, t);
    if (bio) return { name, status: 'ok', bio };
  }
  return reached ? { name, status: 'none' } : { name, status: 'none', partial: true };
}

// an album's tags (2026-12-02): the best release that matches the title and the artist (an album before a single of that name),
// and the date its release group came out first: the best match is often a reissue, and a search shows 10 of its editions
// (2026-12-21: Kind of Blue read 1987, not 1959). key = "<album>\u001f<artist>". MusicBrainz only: its data is CC0; the Core asks
// iTunes / Kugou / the stores itself
const titleKey = (s) => norm(s).replace(/[\u2018\u2019\u201c\u201d\u2026'".,!?()\[\]:;\-–—\s]/g, '');
export async function fetchAlbum(env, key) {
  const [album, artist] = key.split('\u001f');
  const st = {};
  const esc = (x) => x.replace(/["\\]/g, '\\$&');
  const sr = await mb(env, 'release/?fmt=json&limit=10&query=' + encodeURIComponent(`release:"${esc(album)}" AND artist:"${esc(artist)}"`), st);
  if (!sr) return { status: 'none', ...(st.failed ? { partial: true } : {}) };
  const a = titleKey(album), b = titleKey(artist);
  const credit = (ac) => (ac ?? []).map((c) => c.name + (c.joinphrase ?? '')).join('');
  const hits = (sr.releases ?? []).filter((r) => titleKey(r.title) === a && (titleKey(credit(r['artist-credit'])).includes(b) || b.includes(titleKey(credit(r['artist-credit'])))));
  if (!hits.length) return { status: 'none' };
  const first = hits.map((r) => r.date ?? '').filter((d) => /^\d{4}/.test(d)).sort()[0] ?? '';
  const official = hits.filter((r) => r.status === 'Official');
  const best = official.find((r) => r['release-group']?.['primary-type'] === 'Album') ?? official[0] ?? hits[0];
  const rel = await mb(env, `release/${best.id}?fmt=json&inc=recordings+artist-credits+genres+release-groups`, st);
  if (!rel) return { status: 'ok', source: 'MusicBrainz', date: first.slice(0, 4), albumArtist: credit(best['artist-credit']), genre: '', tracks: [], partial: st.failed || undefined };
  const tracks = [];
  (rel.media ?? []).forEach((m, i) => (m.tracks ?? []).forEach((t) => tracks.push({ disc: i + 1, no: t.position, title: t.title })));
  const born = rel['release-group']?.['first-release-date'] ?? '';
  return { status: 'ok', source: 'MusicBrainz', date: (/^\d{4}/.test(born) ? born : first).slice(0, 4), albumArtist: credit(rel['artist-credit']), genre: rel.genres?.[0]?.name ?? '', tracks };
}

// kind 'artist2' (2026-11-22): the key keeps the name's case — the old lowercase 'artist' rows age out (cron, 60 days);
// 'genre' (2026-11-26); 'album2' (2026-12-21): the old 'album' answers can hold a reissue's year. Each path's kind and what asks
// the sources for it — a kind that is not here is dropped by the cron
const KINDS = { '/v1/artist': 'artist2', '/v1/genre': 'genre', '/v1/album': 'album2' };
const FETCH = { artist2: fetchArtist, genre: fetchGenre, album2: fetchAlbum };
// Where answers are kept (2026-12-21: D1 alone was full at the Free plan's 500 MB, 100k answers):
//   whole ones in R2, <kind>/<lang>/<sha256 of the key>, `until` = when the sources are asked again. Not touched for a year =
//   gone (the bucket's lifecycle rule). An old one is still served while the new one is fetched, or when no source answers.
//   half ones (partial: a source did not answer) in D1, asked again after 10 minutes by the next asker or the cron.
const lasts = (v) => (v.status === 'ok' ? 90 : 30) * DAY;  // "none" sooner: the artist may be in MusicBrainz by then
const D1_MS = 30 * DAY;  // a D1 row is due when `fetched` is this old; a half answer's is set back so that is in 10 minutes
const halfAt = () => Date.now() - D1_MS + RETRY_MS;
const WHERE = 'WHERE kind = ? AND key = ? AND lang = ?';
async function place(kind, key, lang) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));  // a key can be longer than R2 allows
  return `${kind}/${lang}/${[...h].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
const putR2 = async (env, kind, key, lang, body, until) => env.ANSWERS.put(await place(kind, key, lang), body,
  { httpMetadata: { contentType: 'application/json' }, customMetadata: { until: String(until) } });

// { v, until } or null
async function kept(env, kind, key, lang) {
  const o = await env.ANSWERS.get(await place(kind, key, lang)).catch((e) => console.log('R2 not read', String(e)));
  if (o) return { v: await o.json(), until: Number(o.customMetadata?.until) || 0 };
  const row = await env.DB.prepare(`SELECT json, fetched FROM answers ${WHERE}`).bind(kind, key, lang).first()
    .catch((e) => console.log('D1 not read', String(e)));
  if (!row) return null;
  const v = JSON.parse(row.json);
  return { v, until: row.fetched + (v.partial ? D1_MS : lasts(v)) };  // whole: from before R2, not moved yet (scheduled())
}

// Keeping an answer never fails the asker, who has it already (2026-12-21: every new answer was a 500).
export async function keep(env, kind, key, lang, v, until) {
  try {
    if (v.partial) {
      await env.DB.prepare('INSERT OR REPLACE INTO answers (kind, key, lang, json, fetched, partial) VALUES (?, ?, ?, ?, ?, 1)')
        .bind(kind, key, lang, JSON.stringify(v), halfAt()).run();
      return;
    }
    const put = () => putR2(env, kind, key, lang, JSON.stringify(v), until);
    await put().catch(async () => { await sleep(1200); await put() });  // R2 takes one write a second per object (the claim, then this)
    await env.DB.prepare(`DELETE FROM answers ${WHERE}`).bind(kind, key, lang).run();  // its half answer, or its row from before R2
  } catch (e) { console.log('answer not kept', String(e)) }
}

// the next 10 minutes' askers take the kept answer instead of asking the sources as well (nothing kept: nothing happens)
async function claim(env, kind, key, lang, v) {
  if (v && !v.partial) return keep(env, kind, key, lang, v, Date.now() + RETRY_MS);
  if (v) await env.DB.prepare(`UPDATE answers SET fetched = ? ${WHERE}`).bind(halfAt(), kind, key, lang).run().catch((e) => console.log('claim failed', String(e)));
}

// ask the sources, keep what they said. Never trades a whole answer for a worse one: a source's blip leaves the old one
// (the claim asks again in 10 minutes); one found once and not now keeps the old answer as long again.
export async function refresh(env, kind, key, lang, cached) {
  let v = await FETCH[kind](env, key, lang);
  if (v.partial && cached && !cached.partial) return cached;
  if (!v.partial && cached?.status === 'ok' && v.status !== 'ok') {
    v = { ...cached };
    delete v.partial;
  }
  await keep(env, kind, key, lang, v, Date.now() + lasts(v));
  return v;
}

// kept and young → it; kept and old → it now, a new one behind it (stale-while-revalidate: nobody waits for a refresh);
// nothing kept, or only a half answer → the sources now. ttl = seconds Cloudflare's cache may keep this answer.
async function answer(env, ctx, kind, key, lang) {
  const k = await kept(env, kind, key, lang), left = k ? k.until - Date.now() : 0;
  const ttl = (v, ms) => v.partial ? RETRY_MS / 1000 : Math.max(60, Math.min(86400, Math.floor(ms / 1000)));
  if (left > 0) return { v: k.v, ttl: ttl(k.v, left) };
  await claim(env, kind, key, lang, k?.v);
  if (k && !k.v.partial) {
    ctx.waitUntil(refresh(env, kind, key, lang, k.v));
    return { v: k.v, ttl: RETRY_MS / 1000 };
  }
  const v = await refresh(env, kind, key, lang, k?.v);
  return { v, ttl: ttl(v, lasts(v)) };
}

// the whole answers from before R2, oldest first, 10 a minute (the Free plan: 10 ms of CPU a run, 100k row writes a day; done
// in a week). Kinds nobody reads any more just go. Delete this function once `SELECT count(*) FROM answers WHERE partial = 0` is 0.
export async function moveOld(env) {
  const { results } = await env.DB.prepare('SELECT rowid AS id, kind, key, lang, json, fetched FROM answers WHERE partial = 0 ORDER BY fetched LIMIT 10').all();
  const done = [];
  await Promise.all(results.map(async (x) => {
    try {
      if (FETCH[x.kind] && !await env.ANSWERS.head(await place(x.kind, x.key, x.lang)))  // a newer one is there already: that one stays
        await putR2(env, x.kind, x.key, x.lang, x.json, x.fetched + lasts({ status: x.json.includes('"status":"ok"') ? 'ok' : 'none' }));
      done.push(x.id);
    } catch (e) { console.log('not moved', x.kind, String(e)) }
  }));
  if (done.length) await env.DB.prepare(`DELETE FROM answers WHERE rowid IN (${done.map(() => '?')})`).bind(...done).run();
  return done.length;
}

async function lookup(kind, url, env, ctx) {
  // an album: its title and its artist, one key (the language does not change an album's tags)
  const name = kind === 'album2'
    ? ((a, b) => a && b ? a + '\u001f' + b : '')((url.searchParams.get('album') ?? '').trim().slice(0, 200), (url.searchParams.get('artist') ?? '').trim().slice(0, 200))
    : (url.searchParams.get('name') ?? '').trim().slice(0, 200);
  const lang = kind === 'album2' ? 'en' : LANGS.includes(url.searchParams.get('lang')) ? url.searchParams.get('lang') : 'en';
  if (!name) return json({ error: kind === 'album2' ? 'album and artist required' : 'name required' }, 400);
  const key = same(name);
  // Cloudflare's cache in this data centre first: a hit never reaches R2 or D1 (a day at most, a half answer 10 minutes)
  const ck = new Request(`https://meta.anantarultimate.com/${kind}?lang=${lang}&name=${encodeURIComponent(key)}`);
  const hit = await caches.default.match(ck);
  if (hit) return hit;
  const { v, ttl } = await answer(env, ctx, kind, key, lang);
  const res = json(v, 200, { 'cache-control': `public, max-age=${ttl}` });
  ctx.waitUntil(caches.default.put(ck, res.clone()));
  return res;
}

// one half answer asked again, so the next asker gets the whole one (oldest first, 10 minutes after it was kept — one a minute
// keeps a request's 50 D1 queries / 50 fetches)
async function heal(env) {
  const due = await env.DB.prepare('SELECT kind, key, lang, json FROM answers WHERE partial = 1 AND fetched < ? ORDER BY fetched LIMIT 1')
    .bind(Date.now() - D1_MS).first();
  if (!due) return;
  if (!FETCH[due.kind]) return env.DB.prepare('DELETE FROM answers WHERE partial = 1 AND kind = ?').bind(due.kind).run();  // or it is first in line for ever
  const v = JSON.parse(due.json);
  await claim(env, due.kind, due.key, due.lang, v);
  await refresh(env, due.kind, due.key, due.lang, v);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && KINDS[url.pathname]) return await lookup(KINDS[url.pathname], url, env, ctx);
      // SOURCE_SHA256 = shasum -a 256 src/index.js at deploy (deploy.sh): the published copy hashes the same
      if (url.pathname === '/v1/health') return json({ ok: true, source: env.SOURCE_SHA256 ?? null });
      return json({ error: 'not found' }, 404);
    } catch (e) {
      console.log('server error', url.pathname, String(e));
      return json({ error: 'server error' }, 500);
    }
  },
  // every minute; the half answer first: people wait for that one, the move can be cut short by the CPU limit
  async scheduled(event, env) {
    await heal(env).catch((e) => console.log('heal failed', String(e)));
    await moveOld(env).catch((e) => console.log('move failed', String(e)));
  },
};
