// Infinity Player community share API — Cloudflare Worker + D1.
// Anonymous: submitter gets an owner token back, the only way to delete later.
// Moderation = DELETE with X-Admin-Key (items go live immediately).

const TYPES = ['listening', 'harmonic'];
const DAPS = ['DX340', 'DX340MAX', 'DX320MAX', 'DX320', 'DX270', 'DX260MK2', 'DX180', 'UNKNOWN'];
const MAX_BODY = 32 * 1024;
const MAX_PAYLOAD = 24 * 1024;
const RATE_PER_HOUR = 10; // ponytail: per-IP submit cap via D1 count, move to a rate-limit binding if abused
const PAGE = 50;
const LIST_COLS = 'id, type, name, author, headphone, dap, amp, downloads, created';

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    // ACAO *: everything readable here is public, and the website's Community page reads it from the browser.
    // DELETE needs a preflight we never answer, so browsers still cannot delete cross-site (share cards excepted: their
    // token lives in the Core's browser).
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...extra },
  });
const err = (status, message) => json({ error: message }, status);

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomId(len, alphabet) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

// Printable text only, collapsed whitespace, length-capped. Returns null when empty after cleaning.
function cleanText(v, max, required = true) {
  if (typeof v !== 'string') return required ? null : '';
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return required ? null : '';
  return [...s].slice(0, max).join('');
}

async function list(url, env) {
  const type = url.searchParams.get('type');
  if (!TYPES.includes(type)) return err(400, 'bad type');
  const where = ['type = ?'];
  const args = [type];
  const dap = url.searchParams.get('dap');
  if (dap) {
    if (!DAPS.includes(dap)) return err(400, 'bad dap');
    where.push('dap = ?');
    args.push(dap);
  }
  const q = cleanText(url.searchParams.get('q') || '', 48, false);
  if (q) {
    // Escape LIKE wildcards so a search for "50%" is literal.
    const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    where.push("(name LIKE ? ESCAPE '\\' OR headphone LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\')");
    args.push(like, like, like);
  }
  const order = url.searchParams.get('sort') === 'top' ? 'downloads DESC, created DESC' : 'created DESC';
  const offset = Math.max(0, Math.min(10000, parseInt(url.searchParams.get('offset') || '0', 10) || 0));
  const { results } = await env.DB.prepare(
    `SELECT ${LIST_COLS} FROM shares WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${PAGE + 1} OFFSET ?`
  ).bind(...args, offset).all();
  return json({ items: results.slice(0, PAGE), more: results.length > PAGE });
}

// Viewing the detail page must not count — the app calls /download only when the user imports.
async function getItem(id, env) {
  const row = await env.DB.prepare(`SELECT ${LIST_COLS}, payload FROM shares WHERE id = ?`).bind(id).first();
  if (!row) return err(404, 'not found');
  return json({ ...row, payload: JSON.parse(row.payload) });
}

async function countDownload(id, env) {
  const row = await env.DB.prepare('UPDATE shares SET downloads = downloads + 1 WHERE id = ? RETURNING downloads')
    .bind(id).first();
  return row ? json({ downloads: row.downloads }) : err(404, 'not found');
}

// JSON body capped at max (default MAX_BODY); returns the parsed object or an error Response.
async function readJson(request, max = MAX_BODY) {
  const len = parseInt(request.headers.get('content-length') || '0', 10);
  if (len > max) return err(413, 'too large');
  const raw = await request.text();
  if (raw.length > max) return err(413, 'too large');
  try {
    const body = JSON.parse(raw);
    return body && typeof body === 'object' && !Array.isArray(body) ? body : err(400, 'bad json');
  } catch { return err(400, 'bad json'); }
}

const ipHashOf = async (request, env) =>
  sha256((env.SALT || 'infinity-share') + (request.headers.get('cf-connecting-ip') || 'unknown'));

async function submit(request, env) {
  const body = await readJson(request);
  if (body instanceof Response) return body;

  const type = body.type;
  if (!TYPES.includes(type)) return err(400, 'bad type');
  const dap = body.dap;
  if (!DAPS.includes(dap)) return err(400, 'bad dap');
  const name = cleanText(body.name, 40);
  const author = cleanText(body.author, 32);
  if (!name || !author) return err(400, 'name and author required');
  const headphone = cleanText(body.headphone, 48, type === 'listening');
  if (headphone === null) return err(400, 'headphone required');
  // DAPs without an amp slot (DX270, DX180, …) or with a built-in one (DX340MAX) carry no amp card.
  const ampRaw = cleanText(body.amp, 24, false);
  const amp = /^(unknown|internal\b.*)$/i.test(ampRaw) ? '' : ampRaw;
  if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) return err(400, 'bad payload');
  const payload = JSON.stringify(body.payload);
  if (payload.length > MAX_PAYLOAD) return err(413, 'payload too large');

  const ipHash = await ipHashOf(request, env);
  const now = Date.now();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM shares WHERE ip_hash = ? AND created > ?')
    .bind(ipHash, now - 3600_000).first();
  if (recent.n >= RATE_PER_HOUR) return err(429, 'too many submissions, try again later');

  await purgeIpHashes(env);
  const id = randomId(8, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  const token = randomId(32, '0123456789abcdef');
  await env.DB.prepare(
    'INSERT INTO shares (id, type, name, author, headphone, dap, amp, payload, downloads, created, owner_hash, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)'
  ).bind(id, type, name, author, headphone, dap, amp, payload, now, await sha256(token), ipHash).run();
  return json({ id, token }, 201);
}

// an admin key, compared in constant time (this code is public: github.com/tekchansin/Infinity-Cloud)
function sameKey(given, want) {
  if (!given || !want) return false;
  const a = new TextEncoder().encode(given), b = new TextEncoder().encode(want);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

async function remove(request, id, env) {
  if (sameKey(request.headers.get('x-admin-key'), env.ADMIN_KEY)) {
    await env.DB.prepare('DELETE FROM shares WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return err(401, 'missing token');
  const res = await env.DB.prepare('DELETE FROM shares WHERE id = ? AND owner_hash = ?').bind(id, await sha256(token)).run();
  return res.meta.changes ? json({ ok: true }) : err(403, 'not owner');
}

// ── Website reviews ─────────────────────────────────────────────
// Written on anantarultimate.com/reviews.html, public only after an admin approves them.
const REVIEW_RATE_PER_HOUR = 3;
const REVIEW_COLS = 'id, author, dap, headphone, text, created';
// The form posts JSON and the admin page sends X-Admin-Key, so browsers preflight /v1/reviews*.
// Only those paths answer OPTIONS: Community DELETE (Authorization header) stays browser-proof.
const PREFLIGHT = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE',
  'access-control-allow-headers': 'content-type, x-admin-key',
  'access-control-max-age': '86400',
};

// REVIEW_ADMIN_KEY is the one kept in a browser (admin page), so it cannot delete Community shares.
const isReviewAdmin = (request, env) => {
  const k = request.headers.get('x-admin-key');
  return sameKey(k, env.REVIEW_ADMIN_KEY) || sameKey(k, env.ADMIN_KEY);
};

// Like cleanText but keeps paragraphs: line breaks survive, runs of blank lines collapse to one.
function cleanLong(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s ? [...s].slice(0, max).join('') : null;
}

async function submitReview(request, env) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  if (body.website) return json({ ok: true }, 201); // honeypot: only bots fill the hidden field — drop it quietly
  const author = cleanText(body.author, 32);
  const text = cleanLong(body.text, 2000);
  if (!author || !text) return err(400, 'name and review required');
  if ([...text].length < 20) return err(400, 'review too short');
  const dap = body.dap || '';
  if (dap && (!DAPS.includes(dap) || dap === 'UNKNOWN')) return err(400, 'bad dap');
  const headphone = cleanText(body.headphone, 48, false);

  const ipHash = await ipHashOf(request, env);
  const now = Date.now();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM reviews WHERE ip_hash = ? AND created > ?')
    .bind(ipHash, now - 3600_000).first();
  if (recent.n >= REVIEW_RATE_PER_HOUR) return err(429, 'too many reviews, try again later');

  await purgeIpHashes(env);
  await env.DB.prepare(
    "INSERT INTO reviews (id, author, dap, headphone, text, status, created, ip_hash) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)"
  ).bind(randomId(8, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'), author, dap, headphone, text, now, ipHash).run();
  return json({ ok: true }, 201);
}

async function listReviews(env, status) {
  const { results } = await env.DB.prepare(
    `SELECT ${REVIEW_COLS} FROM reviews WHERE status = ? ORDER BY created DESC LIMIT 500` // ponytail: no paging, add when approved > 500
  ).bind(status).all();
  return json({ items: results });
}

async function reviewAdmin(request, url, env) {
  if (!isReviewAdmin(request, env)) return err(403, 'admin only');
  if (request.method === 'GET' && url.pathname === '/v1/reviews/pending') return listReviews(env, 'pending');
  const m = url.pathname.match(/^\/v1\/reviews\/([A-Z2-9]{8})(\/approve)?$/);
  if (!m) return err(404, 'not found');
  const res = request.method === 'POST' && m[2]
    ? await env.DB.prepare("UPDATE reviews SET status = 'approved' WHERE id = ?").bind(m[1]).run()
    : request.method === 'DELETE' && !m[2]
      ? await env.DB.prepare('DELETE FROM reviews WHERE id = ?').bind(m[1]).run()
      : null;
  if (!res) return err(404, 'not found');
  return res.meta.changes ? json({ ok: true }) : err(404, 'not found');
}

// ── Log reports ─────────────────────────────────────────────────
// Settings › Send Log Report on debug/beta app builds (release builds have no button).
// May hold song file names → readable only with ADMIN_KEY (not REVIEW_ADMIN_KEY), kept 30 days.
const MAX_LOG_BODY = 2 * 1024 * 1024; // raw JSON: escaping + UTF-8 can double the report size
const MAX_REPORT = 768 * 1024; // Infinity for Mac 1.0-beta2 sends up to 700 KB (D1 row limit 2 MB)
const LOG_RATE_PER_HOUR = 5;
const LOG_KEEP_MS = 30 * 86400_000;
const isAdmin = (request, env) => sameKey(request.headers.get('x-admin-key'), env.ADMIN_KEY);

async function submitLog(request, env) {
  const body = await readJson(request, MAX_LOG_BODY);
  if (body instanceof Response) return body;
  if (!DAPS.includes(body.dap)) return err(400, 'bad dap');
  const version = cleanText(body.version, 64);
  if (!version) return err(400, 'version required');
  const note = cleanLong(body.note, 1000) || '';
  if (typeof body.report !== 'string' || !body.report) return err(400, 'report required');
  if (body.report.length > MAX_REPORT) return err(413, 'report too large');

  const ipHash = await ipHashOf(request, env);
  const now = Date.now();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM logs WHERE ip_hash = ? AND created > ?')
    .bind(ipHash, now - 3600_000).first();
  if (recent.n >= LOG_RATE_PER_HOUR) return err(429, 'too many reports, try again later');

  await purgeIpHashes(env);
  const id = randomId(8, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  await env.DB.prepare('INSERT INTO logs (id, dap, version, note, report, created, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, body.dap, version, note, body.report, now, ipHash).run();
  return json({ id }, 201);
}

async function logAdmin(request, url, env) {
  if (!isAdmin(request, env)) return err(403, 'admin only');
  if (request.method === 'GET' && url.pathname === '/v1/logs') {
    const { results } = await env.DB.prepare(
      'SELECT id, dap, version, note, created, length(report) AS size FROM logs ORDER BY created DESC LIMIT 200'
    ).all();
    return json({ items: results });
  }
  const m = url.pathname.match(/^\/v1\/logs\/([A-Z2-9]{8})$/);
  if (!m) return err(404, 'not found');
  if (request.method === 'DELETE') {
    const res = await env.DB.prepare('DELETE FROM logs WHERE id = ?').bind(m[1]).run();
    return res.meta.changes ? json({ ok: true }) : err(404, 'not found');
  }
  if (request.method !== 'GET') return err(404, 'not found');
  const row = await env.DB.prepare('SELECT * FROM logs WHERE id = ?').bind(m[1]).first();
  if (!row) return err(404, 'not found');
  const head = `${row.id}  ${row.dap}  ${row.version}  ${new Date(row.created).toISOString()}\nNote: ${row.note}\n\n`;
  return new Response(head + row.report, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}

// GDPR: ip_hash exists only for the 1-hour submit rate limit — blank it once it is older than that.
// Runs hourly (cron) and on every submit, so the app can promise "erased within 1 hour".
const purgeIpHashes = (env) => {
  const cutoff = Date.now() - 3600_000;
  return env.DB.batch(['shares', 'reviews', 'logs', 'dac_reports', 'player_reports', 'android_reports', 'cards'].map((t) =>
    env.DB.prepare(`UPDATE ${t} SET ip_hash = '' WHERE ip_hash != '' AND created < ?`).bind(cutoff))
    .concat(env.DB.prepare('DELETE FROM card_reports WHERE created < ?').bind(cutoff)));
};

// ── DAC Check (Infinity Core: test a USB DAC → Send result) ─────
// Many users' results mark a DAC model "Verified" for DoP. One current vote per computer, DAC and kind: `install` is a
// random id the Core makes once; only sha256(SALT + 'dac:' + install) is stored — the raw id never reaches D1, and
// without the secret SALT a hash cannot be matched to a computer. (Changing SALT lets each computer count once more.)
const DAC_ID = /^[0-9a-f]{4}:[0-9a-f]{4}$/;
const DAC_STATUS = ['verified', 'reported', 'nodop', 'conflict'];
const DAC_PROBLEMS = ['dsd_noise', 'no_sound_rates', 'clicks'];
const DAC_DSD_MAX = [0, 64, 128, 256, 512, 1024];  // DSD rate / 44100
const DAC_RATE_PER_HOUR = 20; // ponytail: a re-sent vote replaces its row and is not counted again — fine at this volume
const DAC_LIST_KEY = 'https://share.anantarultimate.com/v1/dac/list'; // Cloudflare cache key (this data centre)
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isRate = (v) => Number.isInteger(v) && v >= 8000 && v <= 6144000;

// Like cleanText, but an over-long value is refused (400), not cut. null = refused.
function dacText(v, max, required) {
  if (typeof v !== 'string') return v === undefined && !required ? '' : null;
  const s = cleanText(v, Infinity, required);
  return s === null || [...s].length > max ? null : s;
}

// The report as stored, or an error string.
function parseDac(b) {
  if (typeof b.install !== 'string' || !/^[0-9a-f]{16}$/.test(b.install)) return 'bad install';
  // an iPhone / iPad has no USB ID for the DAC (iOS gives its name strings only): it comes without `id` and is matched
  // by name to a DAC already in the list (submitDac — owner 2026-12-02, way (a))
  const byName = b.os === 'ios' && b.id === undefined;
  if (!byName && (typeof b.id !== 'string' || !DAC_ID.test(b.id))) return 'bad id';
  const name = dacText(b.name, 120, true), maker = dacText(b.maker, 80, false), core = dacText(b.core, 40, true);
  if (name === null) return 'bad name';
  if (maker === null) return 'bad maker';
  if (core === null) return 'bad core';
  // android / ios (owner 2026-12-02): a USB DAC on the Infinity Core app on a phone or an Android DAP — DoP votes with Mac and
  // Windows (DSD inside PCM), Android's own USB driver's native DSD with Linux
  if (!['mac', 'windows', 'linux', 'android', 'ios'].includes(b.os)) return 'bad os';
  if (!['check', 'problem'].includes(b.kind)) return 'bad kind';
  if (!Array.isArray(b.rates) || b.rates.length > 20 || !b.rates.every(isRate)) return 'bad rates';
  if (b.bits !== undefined) {
    const e = isObj(b.bits) ? Object.entries(b.bits) : null;
    if (!e || e.length > 20 || !e.every(([k, v]) => /^\d{4,7}$/.test(k) && Number.isInteger(v) && v >= 8 && v <= 64)) return 'bad bits';
  }
  if (b.hires !== undefined && !(isObj(b.hires) && isRate(b.hires.top) && typeof b.hires.ok === 'boolean')) return 'bad hires';
  if (b.dsd !== undefined && !(isObj(b.dsd) && ['yes', 'no', 'untested'].includes(b.dsd.dop) &&
    (b.dsd.max === undefined || DAC_DSD_MAX.includes(b.dsd.max)) && (b.dsd.native === undefined || b.dsd.native === -1 || DAC_DSD_MAX.includes(b.dsd.native)))) return 'bad dsd';
  let note = '';
  if (b.note !== undefined) {
    if (typeof b.note !== 'string' || [...b.note].length > 500) return 'bad note';
    note = cleanLong(b.note, 500) || '';
  }
  const problems = b.problems === undefined ? [] : b.problems;
  if (!Array.isArray(problems) || !problems.every((p) => DAC_PROBLEMS.includes(p))) return 'bad problems';
  if (b.kind === 'check' && problems.length) return 'problems only in a problem report';
  if (b.kind === 'problem' && !problems.length && !note) return 'problem report needs a problem or a note';
  return {
    id: byName ? null : b.id, kind: b.kind, name, maker, os: b.os, core,
    rates: JSON.stringify(b.rates), bits: JSON.stringify(b.bits ?? {}), hires: JSON.stringify(b.hires ?? null),
    dop: b.dsd?.dop ?? '', dop_max: b.dsd?.max ?? 0, dsd_native: b.dsd?.native ?? 0, problems: JSON.stringify([...new Set(problems)]), note,
  };
}

async function submitDac(request, env) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const r = parseDac(body);
  if (typeof r === 'string') return err(400, r);
  if (r.id === null) {
    r.id = await dacIdByName(env, r.name, r.maker);
    if (!r.id) return json({ ok: true, matched: false });  // not in the list yet, or the name fits several: not counted
  }

  const ipHash = await ipHashOf(request, env);
  const now = Date.now();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM dac_reports WHERE ip_hash = ? AND created > ?')
    .bind(ipHash, now - 3600_000).first();
  if (recent.n >= DAC_RATE_PER_HOUR) return err(429, 'too many reports, try again later');

  await purgeIpHashes(env);
  // PRIMARY KEY (install_hash, id, kind): a newer report from the same computer replaces its earlier one
  await env.DB.prepare(
    'INSERT OR REPLACE INTO dac_reports (install_hash, id, kind, name, maker, os, core, rates, bits, hires, dop, dop_max, dsd_native, problems, note, created, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(await sha256((env.SALT || 'infinity-share') + 'dac:' + body.install), r.id, r.kind, r.name, r.maker, r.os, r.core,
    r.rates, r.bits, r.hires, r.dop, r.dop_max, r.dsd_native, r.problems, r.note, now, ipHash).run();
  await caches.default.delete(DAC_LIST_KEY);
  return json({ ok: true });
}

// The one DAC whose name (as Mac / Windows / Linux / Android sent it, or an override's) is this one — with or without the
// maker in front, letters and digits only, any case. null = none, or several (a generic "USB Audio": never guessed)
const normName = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
async function dacIdByName(env, name, maker) {
  const want = new Set([normName(name), normName(maker + name)].filter((x) => x.length >= 3));
  const [rows, over] = await env.DB.batch([
    env.DB.prepare("SELECT DISTINCT id, name, maker, os FROM dac_reports WHERE os != 'ios'"),
    env.DB.prepare('SELECT id, name, maker FROM dac_overrides'),
  ]);
  const ids = new Set();
  for (const r of [...rows.results, ...over.results]) {
    const n = plainName({ os: r.os, name: r.name || '' }), m = r.maker || '';
    if (n && (want.has(normName(n)) || want.has(normName(m + n)))) ids.add(r.id);
  }
  return ids.size === 1 ? [...ids][0] : null;
}

// Most common value; a tie goes to the one that reached the count first (rows come newest first).
function mode(values) {
  const n = new Map();
  let best, bn = 0;
  for (const v of values) { const c = (n.get(v) || 0) + 1; n.set(v, c); if (c > bn) { best = v; bn = c; } }
  return best;
}

// One DAC's rows (newest first) + its override → what the list shows.
// the DSD these check results agree on: native first (Linux), else the DSD-in-PCM answers; most common value, ties newest
function osDsd(rows, native) {
  const nat = native ? rows.map((r) => r.dsd_native).filter((x) => x > 0) : [];
  if (nat.length) return mode(nat);
  if (native && rows.some((r) => r.dsd_native < 0)) return -1;  // native DSD heard as noise
  const yes = rows.filter((r) => r.dop === 'yes').map((r) => r.dop_max).filter((x) => x > 0);
  const no = rows.filter((r) => r.dop === 'no').length;
  return yes.length >= no ? (mode(yes) ?? 0) : -1;
}

// Windows names an output "<jack> (<n>- <DAC>)" — "Speakers (AudioQuest DragonFly Black v1.5)", "Headphones (2- FiiO K7)":
// the DAC's own name (InfinityDesktop core/dac_db.h plainName; Core sends it so from 2026-12-02)
const plainName = (r) => (r.os === 'windows' ? r.name.replace(/^[^()]+ \((?:\d+- )?([^()]+)\)$/, '$1') : r.name);

function dacSummary(rows, o) {
  const checks = rows.filter((r) => r.kind === 'check');
  const yes = checks.filter((r) => r.dop === 'yes');
  const probs = rows.filter((r) => r.kind === 'problem');
  // one vote per computer: its check's DSD answer, or "no" when it reported DSD as noise. Two of three agreeing decide it
  // by itself (owner 2026-12-02: we are not many — no one should have to press anything)
  // Native DSD (Linux) votes on its own (owner 2026-12-02): it says nothing about DSD inside PCM, and the other way round.
  // ponytail: a problem report from Linux counts as a native vote — it does not say which way its DSD went
  const vote = new Map(), nvote = new Map();
  for (const r of checks) {
    if (r.dop === 'yes' || r.dop === 'no') vote.set(r.install_hash, r.dop);
    if (r.dsd_native) nvote.set(r.install_hash, r.dsd_native > 0 ? 'yes' : 'no');
  }
  for (const r of probs) if (JSON.parse(r.problems).includes('dsd_noise')) (r.os === 'linux' ? nvote : vote).set(r.install_hash, 'no');
  const nativeRows = (r) => r.os === 'linux' || (r.os === 'android' && r.dsd_native !== 0);  // the Native DSD column
  const decide = (v, no) => {
    const nYes = [...v.values()].filter((x) => x === 'yes').length, nNo = v.size - nYes;
    return nYes >= 2 && nYes >= 2 * nNo ? 'verified' : nNo >= 2 && nNo >= 2 * nYes ? no : nYes && nNo ? 'conflict' : 'reported';
  };
  const status = decide(vote, 'nodop');
  const s = {
    status, dop: status === 'verified' ? 'yes' : status === 'nodop' ? 'no' : '',
    dopMax: mode(yes.map((r) => r.dop_max)) ?? 0, reports: rows.length, problems: probs.length,
    name: mode(rows.map(plainName)) ?? '', maker: mode(rows.map((r) => r.maker).filter(Boolean)) ?? '',
    native: mode(checks.map((r) => r.dsd_native).filter((x) => x > 0)) ?? 0,  // native DSD (Linux / a maker's driver), DSD rate / 44100
    // per system (owner 2026-12-01, the website's two DSD columns): a Mac and Windows send DSD inside PCM alike (the DAC's
    // top PCM rate is the limit); Linux plays it native where the kernel can. DSD rate / 44100, -1 = PCM only (noise heard),
    // 0 = no result from there. os = check results per system
    mwDsd: osDsd(checks.filter((r) => r.os !== 'linux'), false),
    linuxDsd: osDsd(checks.filter(nativeRows), true),
    linuxNative: checks.some((r) => nativeRows(r) && r.dsd_native > 0),
    os: Object.fromEntries(['mac', 'windows', 'linux', 'android', 'ios'].map((o) => [o, checks.filter((r) => r.os === o).length])),
    // PCM (owner 2026-12-01: "not only DSD"): the top rate that played a clean tone, and the deepest bits the DAC ran at
    pcm: mode(checks.map((r) => JSON.parse(r.hires || 'null')).filter((h) => h && h.ok && h.top > 0).map((h) => h.top)) ?? 0,
    bits: mode(checks.map((r) => Math.max(0, ...Object.values(JSON.parse(r.bits || '{}')))).filter((b) => b > 0)) ?? 0,
    nativeStatus: nvote.size ? decide(nvote, 'nodsd') : '',  // the same rule over the native DSD votes, '' = none yet
  };
  if (!o) return s;
  return { ...s, status: o.status, dop: o.dop, dopMax: o.dop_max || s.dopMax, name: o.name || s.name, maker: o.maker || s.maker };
}

// ponytail: every row read and grouped here, behind the 1-hour edge cache — a GROUP BY query when rows reach ~100K
async function dacTables(env, cols) {
  const [reports, overrides] = await env.DB.batch([
    env.DB.prepare(`SELECT ${cols} FROM dac_reports ORDER BY created DESC`),
    env.DB.prepare('SELECT * FROM dac_overrides'),
  ]);
  const byId = new Map();
  for (const r of reports.results) (byId.get(r.id) || byId.set(r.id, []).get(r.id)).push(r);
  const over = new Map(overrides.results.map((o) => [o.id, o]));
  for (const id of over.keys()) if (!byId.has(id)) byId.set(id, []);
  return { byId, over };
}

async function listDacs(env, ctx) {
  const hit = await caches.default.match(DAC_LIST_KEY);
  if (hit) return hit;
  const { byId, over } = await dacTables(env, 'id, install_hash, kind, name, maker, os, hires, bits, dop, dop_max, dsd_native, problems');
  const dacs = {};
  for (const [id, rows] of byId) dacs[id] = dacSummary(rows, over.get(id));
  const res = json({ v: 1, at: Math.floor(Date.now() / 1000), dacs }, 200, { 'cache-control': 'public, max-age=300' });  // 5 min: a result just sent shows on the website soon (each data centre keeps its own copy)
  ctx.waitUntil(caches.default.put(DAC_LIST_KEY, res.clone()));
  return res;
}

async function dacAdmin(request, env) {
  if (!isAdmin(request, env)) return err(403, 'admin only');
  if (request.method === 'GET') {
    const { byId, over } = await dacTables(env,
      'id, install_hash, kind, name, maker, os, core, rates, bits, hires, dop, dop_max, dsd_native, problems, note, created'); // install_hash: votes only, never shown; never ip_hash
    const dacs = {};
    for (const [id, rows] of byId) {
      const checks = rows.filter((r) => r.kind === 'check');
      const problemCounts = Object.fromEntries(DAC_PROBLEMS.map((p) => [p, 0]));
      for (const r of rows) for (const p of JSON.parse(r.problems)) problemCounts[p]++;
      dacs[id] = {
        ...dacSummary(rows, over.get(id)), computed: dacSummary(rows).status, override: over.get(id) || null,
        yes: checks.filter((r) => r.dop === 'yes').length, no: checks.filter((r) => r.dop === 'no').length,
        untested: checks.filter((r) => r.dop === 'untested' || r.dop === '').length, problemCounts,
        recent: rows.slice(0, 20).map(({ install_hash, ...r }) => ({ ...r, rates: JSON.parse(r.rates), bits: JSON.parse(r.bits), hires: JSON.parse(r.hires), problems: JSON.parse(r.problems) })),
      };
    }
    return json({ dacs });
  }
  if (request.method !== 'POST') return err(404, 'not found');
  const b = await readJson(request);
  if (b instanceof Response) return b;
  if (typeof b.id !== 'string' || !DAC_ID.test(b.id)) return err(400, 'bad id');
  if (b.status === null) {
    await env.DB.prepare('DELETE FROM dac_overrides WHERE id = ?').bind(b.id).run();
  } else {
    if (!DAC_STATUS.includes(b.status)) return err(400, 'bad status');
    const dop = b.dop ?? (b.status === 'verified' ? 'yes' : b.status === 'nodop' ? 'no' : '');
    if (!['yes', 'no', ''].includes(dop)) return err(400, 'bad dop');
    const dopMax = b.dopMax ?? 0;
    if (!DAC_DSD_MAX.includes(dopMax)) return err(400, 'bad dopMax');
    const name = dacText(b.name, 120, false), maker = dacText(b.maker, 80, false);
    if (name === null || maker === null) return err(400, 'bad name');
    await env.DB.prepare('INSERT OR REPLACE INTO dac_overrides (id, status, dop, dop_max, name, maker, updated) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(b.id, b.status, dop, dopMax, name, maker, Date.now()).run();
  }
  await caches.default.delete(DAC_LIST_KEY);
  return json({ ok: true });
}

// ── Extensions we list (Infinity Core › Settings › Extensions › Find extensions; MusicApp/docs/EXTENSIONS_PLAN.md §9) ──
// Public read; written by us only (X-Admin-Key). Listing rules: https, a privacy statement, no scraping — open or closed
// source, free or `paid` (owner 2026-11-25).
const EXT_ID = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const EXT_COLS = 'id, kind, name, publisher, description, homepage, address, provides, uses, paid, added';
async function listExtensions(env) {
  const r = await env.DB.prepare(`SELECT ${EXT_COLS} FROM extensions ORDER BY name COLLATE NOCASE`).all();
  return json({ items: r.results.map((x) => ({ ...x, provides: JSON.parse(x.provides), uses: JSON.parse(x.uses), paid: x.paid === 1 })) });
}
async function extensionAdmin(request, id, env) {
  if (!sameKey(request.headers.get('x-admin-key'), env.ADMIN_KEY)) return err(403, 'forbidden');
  if (!EXT_ID.test(id) || id.length > 100) return err(400, 'id');
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM extensions WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  const b = await request.json().catch(() => null);
  const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && /^[a-z_.]{1,30}$/.test(x)).slice(0, 12) : []);
  if (!b || !['program', 'web'].includes(b.kind)) return err(400, 'kind');
  const homepage = str(b.homepage, 300), address = str(b.address, 300);
  if (!homepage.startsWith('https://') || (b.kind === 'web' && !address.startsWith('https://'))) return err(400, 'https');
  if (!str(b.name, 40) || !str(b.publisher, 60)) return err(400, 'name');
  await env.DB.prepare(`INSERT OR REPLACE INTO extensions (${EXT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, b.kind, str(b.name, 40), str(b.publisher, 60), str(b.description, 200), homepage, b.kind === 'web' ? address : '',
      JSON.stringify(list(b.provides)), JSON.stringify(list(b.uses)), b.paid === true ? 1 : 0, Date.now()).run();
  return json({ ok: true });
}

// ── Network player list (Infinity Core › a UPnP player: what it plays, learned while people listened) ─────
// owner 2026-12-02: UPnP players differ (Sonos 48 kHz, WAV 16-bit; Bose SoundTouch 48k / 16); the Core finds out by
// playing and asks before it sends. One current row per computer and model (install hashed as for DAC Check, 'player:').
// A model = maker + model name + model number as the player announces them (Sonos S1 and S2 apart); never its name in
// the home, its UDN or address. The same model key in InfinityDesktop core/player_db.cpp (playerKey).
const PLAYER_RATE_PER_HOUR = 20;
const PLAYER_LIST_KEY = 'https://share.anantarultimate.com/v1/player/list';
const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
// a renderer that is software (upmpdcli, gmrender-resurrect) announces the software, not the box: an iFi ZEN Stream, a
// Volumio / moOde Pi and a Pi on a 48 kHz HAT are all "JF Light Industries UpMPD" — one says nothing about the next (the
// entry had cap 88.2 kHz and played 192 kHz from six). Not on the list (owner 2026-12-08): a report of one is taken and
// dropped (an older Core's Send shows no error), the list never shows one. The same list as InfinityDesktop
// core/player_db.cpp software()
const softRenderer = (maker, model) => asciiLower(maker) === 'jf light industries' || ['upmpd', 'upmpdcli', 'gmediarender', 'gmrender-resurrect'].includes(asciiLower(model));
const playerKey = (maker, model, number) => [maker, model, number].map(asciiLower).join('|');

function parsePlayer(b) {
  if (typeof b.install !== 'string' || !/^[0-9a-f]{16}$/.test(b.install)) return 'bad install';
  const maker = dacText(b.maker, 80, true), model = dacText(b.model, 80, true), number = dacText(b.number, 40, false), core = dacText(b.core, 40, true);
  if (maker === null || model === null || number === null) return 'bad name';
  if (core === null) return 'bad core';
  const rate = (v) => v === 0 || isRate(v);
  if (!rate(b.cap ?? 0) || !rate(b.played ?? 0)) return 'bad rate';
  // a PCM sample rate only: Cores up to 14.0-beta39 sent a DSD file's bit rate (2822400) as played — dropped, not refused
  if ((b.cap ?? 0) > 768000) b.cap = 0;
  if ((b.played ?? 0) > 768000) b.played = 0;
  if (![0, 16, 24].includes(b.wav ?? 0)) return 'bad wav';
  if (!['yes', 'no', ''].includes(b.flac24 ?? '')) return 'bad flac24';
  if (!(b.cap || b.played || b.wav || b.flac24)) return 'nothing to report';
  if (softRenderer(maker, model)) return { soft: true };
  return { id: playerKey(maker, model, number), maker, model, number, core, cap: b.cap ?? 0, played: b.played ?? 0, wav: b.wav ?? 0, flac24: b.flac24 ?? '' };
}

async function submitPlayer(request, env) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const r = parsePlayer(body);
  if (typeof r === 'string') return err(400, r);
  if (r.soft) return json({ ok: true });
  const ipHash = await ipHashOf(request, env);
  const now = Date.now();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM player_reports WHERE ip_hash = ? AND created > ?').bind(ipHash, now - 3600_000).first();
  if (recent.n >= PLAYER_RATE_PER_HOUR) return err(429, 'too many reports, try again later');
  await purgeIpHashes(env);
  await env.DB.prepare('INSERT OR REPLACE INTO player_reports (install_hash, id, maker, model, number, core, cap, played, wav, flac24, created, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256((env.SALT || 'infinity-share') + 'player:' + body.install), r.id, r.maker, r.model, r.number, r.core, r.cap, r.played, r.wav, r.flac24, now, ipHash).run();
  await caches.default.delete(PLAYER_LIST_KEY);
  return json({ ok: true });
}

// One model's rows (one per computer, newest first) → the list entry. Each value votes on its own: the highest rate it
// takes (only a computer that saw it refuse a higher one knows — cap), WAV bits (16 = refused 24), FLAC 24-bit. 2 of 3
// agreeing decides a value (as DACs, owner 2026-12-02); ok = the values decided — the only ones a Core acts on. Verified =
// one decided and none in conflict. played = the highest rate anyone heard (people's music differs: never a conflict)
function playerSummary(rows) {
  const field = (vals) => {
    const v = vals.filter((x) => x !== 0 && x !== '');
    if (!v.length) return { value: 0, state: '' };
    const best = mode(v), n = v.filter((x) => x === best).length, other = v.length - n;
    return { value: best, state: n >= 2 && n >= 2 * other ? 'verified' : other ? 'conflict' : 'reported' };
  };
  const cap = field(rows.map((r) => r.cap)), wav = field(rows.map((r) => r.wav)), flac = field(rows.map((r) => r.flac24));
  const fs = [cap, wav, flac];
  const ok = ['cap', 'wav', 'flac24'].filter((_, i) => fs[i].state === 'verified');
  const status = fs.some((f) => f.state === 'conflict') ? 'conflict' : ok.length ? 'verified' : 'reported';
  return {
    status, maker: mode(rows.map((r) => r.maker)) ?? '', model: mode(rows.map((r) => r.model)) ?? '', number: mode(rows.map((r) => r.number)) ?? '',
    cap: cap.value, played: Math.max(0, ...rows.map((r) => r.played).filter((x) => x <= 768000)), wav: wav.value || 0, flac24: flac.value || '', reports: rows.length, ok,
  };
}

async function playerTables(env, cols) {
  const { results } = await env.DB.prepare(`SELECT ${cols} FROM player_reports ORDER BY created DESC`).all();
  const byId = new Map();
  for (const r of results) (byId.get(r.id) || byId.set(r.id, []).get(r.id)).push(r);
  return byId;
}

async function listPlayers(env, ctx) {
  const hit = await caches.default.match(PLAYER_LIST_KEY);
  if (hit) return hit;
  const players = {};
  for (const [id, rows] of await playerTables(env, 'id, maker, model, number, cap, played, wav, flac24'))
    if (!softRenderer(rows[0].maker, rows[0].model)) players[id] = playerSummary(rows);  // rows sent before 12-08
  const res = json({ v: 1, at: Math.floor(Date.now() / 1000), players }, 200, { 'cache-control': 'public, max-age=300' });
  ctx.waitUntil(caches.default.put(PLAYER_LIST_KEY, res.clone()));
  return res;
}

async function playerAdmin(request, env) {
  if (!isAdmin(request, env)) return err(403, 'admin only');
  const players = {};
  for (const [id, rows] of await playerTables(env, 'id, maker, model, number, core, cap, played, wav, flac24, created'))  // never install / ip hash
    players[id] = { ...playerSummary(rows), recent: rows.slice(0, 20) };
  return json({ players });
}

// ── Android device list (Infinity Core for Mobile on an Android DAP or phone: what its own output plays) ─────
// owner 2026-12-02: an Android DAP is a player too — which output path it takes, the PCM it really plays, native DSD and
// DoP, as heard. One current row per app install and model (install hashed as for DAC Check, 'android:'). A model =
// make + model name + Android's major version (a firmware update to a new Android can bring bit-perfect: rows apart).
// Every rate votes on its own, yes / no, 2 of 3 agreeing decides it (DAC Check's rule); playing a PCM rate for 30 s
// counts as yes. Never the device's name, serial or address. The same key in InfinityRemote android DeviceList.key.
const ANDROID_RATE_PER_HOUR = 20;
const ANDROID_LIST_KEY = 'https://share.anantarultimate.com/v1/android/list';
const ANDROID_PATHS = ['bitperfect', 'direct', 'device', 'mixer'];
const isDsd = (v) => Number.isInteger(v) && v >= 2822400 && v <= 49152000 && (v % 2822400 === 0 || v % 3072000 === 0);
const androidKey = (maker, model, android) => `${asciiLower(maker)}|${asciiLower(model)}|${android}`;

// {yes: [rates], no: [rates]} or null = refused
function rateSets(v, ok) {
  if (v === undefined) return { yes: [], no: [] };
  if (!isObj(v)) return null;
  const yes = v.yes ?? [], no = v.no ?? [];
  if (![yes, no].every((a) => Array.isArray(a) && a.length <= 20 && a.every(ok))) return null;
  if (yes.some((r) => no.includes(r))) return null;
  return { yes: [...new Set(yes)], no: [...new Set(no)] };
}

function parseAndroid(b) {
  if (typeof b.install !== 'string' || !/^[0-9a-f]{16}$/.test(b.install)) return 'bad install';
  const maker = dacText(b.maker, 60, true), model = dacText(b.model, 80, true), app = dacText(b.app, 40, true);
  if (maker === null || model === null) return 'bad name';
  if (app === null) return 'bad app';
  if (!Number.isInteger(b.android) || b.android < 5 || b.android > 99) return 'bad android';
  if (!ANDROID_PATHS.includes(b.path)) return 'bad path';
  if (!((b.played ?? 0) === 0 || isRate(b.played))) return 'bad played';
  if (![0, 16, 24, 32].includes(b.bits ?? 0)) return 'bad bits';
  if (!((b.mixer ?? 0) === 0 || isRate(b.mixer))) return 'bad mixer';
  const pcm = rateSets(b.pcm, isRate), native = rateSets(b.native, isDsd), dop = rateSets(b.dop, isDsd);
  if (!pcm || !native || !dop) return 'bad rates';
  if (!(b.played || [pcm, native, dop].some((s) => s.yes.length || s.no.length))) return 'nothing to report';
  return {
    id: androidKey(maker, model, b.android), maker, model, android: b.android, app, path: b.path, played: b.played ?? 0, bits: b.bits ?? 0, mixer: b.mixer ?? 0,
    pcm: JSON.stringify(pcm), native: JSON.stringify(native), dop: JSON.stringify(dop),
  };
}

async function submitAndroid(request, env) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const r = parseAndroid(body);
  if (typeof r === 'string') return err(400, r);
  const ipHash = await ipHashOf(request, env);
  const now = Date.now();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM android_reports WHERE ip_hash = ? AND created > ?').bind(ipHash, now - 3600_000).first();
  if (recent.n >= ANDROID_RATE_PER_HOUR) return err(429, 'too many reports, try again later');
  await purgeIpHashes(env);
  await env.DB.prepare('INSERT OR REPLACE INTO android_reports (install_hash, id, maker, model, android, app, path, played, bits, mixer, pcm, native, dop, created, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256((env.SALT || 'infinity-share') + 'android:' + body.install), r.id, r.maker, r.model, r.android, r.app, r.path, r.played, r.bits, r.mixer, r.pcm, r.native, r.dop, now, ipHash).run();
  await caches.default.delete(ANDROID_LIST_KEY);
  return json({ ok: true });
}

// one model's rows (one per install, newest first) → the list entry. Per kind (pcm / native / dop) and rate: yes = the
// rates 2 of 3 heard clean (an app acts on these only), no = the rates 2 of 3 heard as noise, conflict = neither while
// both were said; seen = any yes. path: the output path most use, decided as a value. top = the highest decided yes, else
// the highest any one heard (the website marks which)
function androidSummary(rows) {
  const decide = (y, n) => (y >= 2 && y >= 2 * n ? 'yes' : n >= 2 && n >= 2 * y ? 'no' : y && n ? 'conflict' : '');
  const kinds = {};
  let conflict = false, decided = false;
  for (const k of ['pcm', 'native', 'dop']) {
    const votes = new Map();  // rate → [yes, no]
    for (const r of rows) {
      const s = JSON.parse(r[k]);
      const yes = k === 'pcm' && r.played ? [...new Set([...s.yes, r.played])] : s.yes;
      for (const x of yes) (votes.get(x) || votes.set(x, [0, 0]).get(x))[0]++;
      for (const x of s.no) if (!yes.includes(x)) (votes.get(x) || votes.set(x, [0, 0]).get(x))[1]++;
    }
    const out = { yes: [], no: [], conflict: [], seen: [], heardNo: [] };  // heardNo: any one said noise (one owner so far)
    for (const [x, [y, n]] of [...votes].sort((a, b) => a[0] - b[0])) {
      const d = decide(y, n);
      if (d) out[d].push(x);
      if (y) out.seen.push(x);
      if (n) out.heardNo.push(x);
    }
    out.top = out.yes.length ? Math.max(...out.yes) : out.seen.length ? Math.max(...out.seen) : 0;
    out.verified = out.yes.length > 0;
    conflict ||= out.conflict.length > 0;
    decided ||= out.yes.length > 0 || out.no.length > 0;
    kinds[k] = out;
  }
  const paths = rows.map((r) => r.path), path = mode(paths), pn = paths.filter((p) => p === path).length;
  const pathState = pn >= 2 && pn >= 2 * (paths.length - pn) ? 'verified' : paths.length > pn ? 'conflict' : 'reported';
  return {
    status: conflict || pathState === 'conflict' ? 'conflict' : decided ? 'verified' : 'reported',
    maker: mode(rows.map((r) => r.maker)) ?? '', model: mode(rows.map((r) => r.model)) ?? '', android: rows[0]?.android ?? 0,
    path, pathState, bits: mode(rows.map((r) => r.bits).filter((b) => b > 0)) ?? 0, reports: rows.length,
    // Android's mixer converts every rate to this one (a phone: 48 kHz) — the PCM rates above are what was sent, not played
    mixer: mode(rows.map((r) => r.mixer).filter((m) => m > 0)) ?? 0, ...kinds,
  };
}

async function androidTables(env, cols) {
  const { results } = await env.DB.prepare(`SELECT ${cols} FROM android_reports ORDER BY created DESC`).all();
  const byId = new Map();
  for (const r of results) (byId.get(r.id) || byId.set(r.id, []).get(r.id)).push(r);
  return byId;
}

async function listAndroid(env, ctx) {
  const hit = await caches.default.match(ANDROID_LIST_KEY);
  if (hit) return hit;
  const devices = {};
  for (const [id, rows] of await androidTables(env, 'id, maker, model, android, path, played, bits, mixer, pcm, native, dop')) devices[id] = androidSummary(rows);
  const res = json({ v: 1, at: Math.floor(Date.now() / 1000), devices }, 200, { 'cache-control': 'public, max-age=300' });
  ctx.waitUntil(caches.default.put(ANDROID_LIST_KEY, res.clone()));
  return res;
}

async function androidAdmin(request, env) {
  if (!isAdmin(request, env)) return err(403, 'admin only');
  const devices = {};
  for (const [id, rows] of await androidTables(env, 'id, maker, model, android, app, path, played, bits, mixer, pcm, native, dop, created'))  // never install / ip hash
    devices[id] = { ...androidSummary(rows), recent: rows.slice(0, 20).map((r) => ({ ...r, pcm: JSON.parse(r.pcm), native: JSON.parse(r.native), dop: JSON.parse(r.dop) })) };
  return json({ devices });
}

// ── Share cards (Infinity Core › Share: a picture of what is playing, for X / Threads / Facebook) ──────
// owner 2026-12-04: those show a picture only from a link's og:image, so the Core uploads the card here and posts the
// link. Anonymous like Community Share: the owner token is the only way to delete. Pictures in R2 (CARDS), deleted after
// 120 days by the hourly cron. 3 reports hide a card (page + pictures 404) until an admin deletes or clears it.
const CARD_KEEP_MS = 120 * 86400_000;
const CARD_RATE_PER_HOUR = 20;
const CARD_HIDE_AT = 3;
const CARD_BASE = 'https://share.anantarultimate.com';
// The token lives in the Core's browser, so DELETE must work cross-site (unlike Community items)
const CARD_PREFLIGHT = { ...PREFLIGHT, 'access-control-allow-methods': 'POST, DELETE', 'access-control-allow-headers': 'authorization, content-type' };
const cardKeys = (id) => [`c/${id}/card.jpg`, `c/${id}/og.jpg`];

// A JPEG upload's bytes, or an error message
async function jpegOf(f, max, name) {
  if (!f || typeof f === 'string') return `${name} required`;
  if (f.size > max) return `${name} too large`;
  const b = new Uint8Array(await f.arrayBuffer());
  return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? b : `${name} must be a JPEG`;
}

// [width, height] from the JPEG's SOF marker, or null
function jpegSize(b) {
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }  // fill byte
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [(b[i + 7] << 8) | b[i + 8], (b[i + 5] << 8) | b[i + 6]];
    i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return null;
}

async function submitCard(request, env) {
  if (parseInt(request.headers.get('content-length') || '0', 10) > 3 * 1024 * 1024) return err(413, 'too large');
  let form;
  try { form = await request.formData(); } catch { return err(400, 'bad form'); }
  const card = await jpegOf(form.get('card'), 1536 * 1024, 'card'), og = await jpegOf(form.get('og'), 1024 * 1024, 'og');
  for (const b of [card, og]) if (typeof b === 'string') return err(b.endsWith('large') ? 413 : 400, b);
  const size = jpegSize(card);
  if (!size || !size[0] || !size[1]) return err(400, 'card must be a JPEG');
  const title = cleanText(form.get('title'), 140), text = cleanText(form.get('text'), 300, false);
  if (!title) return err(400, 'title required');
  const lang = form.get('lang') || 'en';
  if (!CARD_WORDS[lang]) return err(400, 'bad lang');

  const ipHash = await ipHashOf(request, env);
  const now = Date.now();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM cards WHERE ip_hash = ? AND created > ?').bind(ipHash, now - 3600_000).first();
  if (recent.n >= CARD_RATE_PER_HOUR) return err(429, 'too many cards, try again later');

  await purgeIpHashes(env);
  const id = randomId(8, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  const token = randomId(32, '0123456789abcdef');
  const meta = { httpMetadata: { contentType: 'image/jpeg' } };
  const [cardKey, ogKey] = cardKeys(id);
  await Promise.all([env.CARDS.put(cardKey, card, meta), env.CARDS.put(ogKey, og, meta)]);  // pictures first: a row never points at nothing
  await env.DB.prepare('INSERT INTO cards (id, title, text, lang, card_h, reports, created, owner_hash, ip_hash) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)')
    .bind(id, title, text, lang, Math.round((size[1] * 1080) / size[0]), now, await sha256(token), ipHash).run();
  return json({ id, token, url: `${CARD_BASE}/c/${id}` }, 201);
}

const cardRow = (env, id) => env.DB.prepare('SELECT id, title, text, lang, card_h, reports, created FROM cards WHERE id = ?').bind(id).first();
// not hidden by reports, not past 120 days (the cron deletes it within the hour)
const cardLive = (row) => !!row && row.reports < CARD_HIDE_AT && row.created > Date.now() - CARD_KEEP_MS;

async function removeCard(request, id, env) {
  if (isAdmin(request, env)) {
    await env.DB.prepare('DELETE FROM cards WHERE id = ?').bind(id).run();
  } else {
    const auth = request.headers.get('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token) return err(401, 'missing token');
    const res = await env.DB.prepare('DELETE FROM cards WHERE id = ? AND owner_hash = ?').bind(id, await sha256(token)).run();
    if (!res.meta.changes) return err(403, 'not owner');
  }
  await env.CARDS.delete(cardKeys(id));
  await env.DB.prepare('DELETE FROM card_reports WHERE id = ?').bind(id).run();
  return json({ ok: true });
}

// One report per address an hour: card_reports rows go with the other ip hashes (purgeIpHashes)
async function reportCard(request, id, env) {
  if (!cardLive(await cardRow(env, id))) return err(404, 'not found');
  const ipHash = await ipHashOf(request, env);
  await purgeIpHashes(env);
  const res = await env.DB.prepare('INSERT OR IGNORE INTO card_reports (id, ip_hash, created) VALUES (?, ?, ?)').bind(id, ipHash, Date.now()).run();
  if (res.meta.changes) await env.DB.prepare('UPDATE cards SET reports = reports + 1 WHERE id = ?').bind(id).run();
  return json({ ok: true });
}

async function expireCards(env) {
  // ponytail: 500 an hour — raise it if uploads ever pass that
  const { results } = await env.DB.prepare('SELECT id FROM cards WHERE created < ? LIMIT 500').bind(Date.now() - CARD_KEEP_MS).all();
  if (!results.length) return;
  await env.CARDS.delete(results.flatMap((r) => cardKeys(r.id)));  // ≤ 1000 keys a call
  await env.DB.batch(results.map((r) => env.DB.prepare('DELETE FROM cards WHERE id = ?').bind(r.id)));
}

// The landing page's fixed words. p = privacy.html's ?lang=
const CARD_WORDS = {
  en: { p: 'en', over: 'A listener shared this', from: ' — shared from Infinity Core', get: 'Get Infinity Core', join: 'Join the community',
    pitch: 'Infinity Core plays your own music library on a Mac, a Windows PC or a home server, bit-perfect, to the DAC you already own. Always free.',
    kept: 'Shared cards are deleted after 120 days.', privacy: 'Privacy', report: 'Report this card', thanks: 'Thanks — we will look at it.', gone: 'This card is no longer here' },
  th: { p: 'th', over: 'ผู้ฟังคนหนึ่งแชร์มา', from: ' — แชร์จาก Infinity Core', get: 'ดาวน์โหลด Infinity Core', join: 'เข้าร่วมคอมมูนิตี้',
    pitch: 'Infinity Core เล่นคลังเพลงของคุณเองบน Mac, PC Windows หรือโฮมเซิร์ฟเวอร์ แบบ bit-perfect ไปยัง DAC ที่คุณมีอยู่แล้ว ฟรีตลอดไป',
    kept: 'การ์ดที่แชร์จะถูกลบหลัง 120 วัน', privacy: 'ความเป็นส่วนตัว', report: 'รายงานการ์ดนี้', thanks: 'ขอบคุณ — เราจะตรวจสอบให้', gone: 'การ์ดนี้ไม่อยู่แล้ว' },
  ja: { p: 'ja', over: 'リスナーがシェアしました', from: ' — Infinity Core からシェア', get: 'Infinity Core を入手', join: 'コミュニティに参加',
    pitch: 'Infinity Core は、あなたの音楽ライブラリを Mac、Windows PC、ホームサーバーで再生し、お手持ちの DAC へビットパーフェクトで届けます。ずっと無料。',
    kept: 'シェアされたカードは 120 日後に削除されます。', privacy: 'プライバシー', report: 'このカードを報告', thanks: 'ありがとうございます。確認します。', gone: 'このカードはもうありません' },
  ko: { p: 'ko', over: '한 리스너가 공유했습니다', from: ' — Infinity Core에서 공유', get: 'Infinity Core 받기', join: '커뮤니티 참여하기',
    pitch: 'Infinity Core는 Mac, Windows PC, 홈 서버에서 내 음악 라이브러리를 재생해, 이미 가진 DAC로 비트 퍼펙트하게 보냅니다. 언제나 무료.',
    kept: '공유된 카드는 120일 후 삭제됩니다.', privacy: '개인정보', report: '이 카드 신고', thanks: '감사합니다. 확인하겠습니다.', gone: '이 카드는 더 이상 없습니다' },
  'zh-Hans': { p: 'zh', over: '一位听众分享了这张卡片', from: ' — 来自 Infinity Core 的分享', get: '获取 Infinity Core', join: '加入社区',
    pitch: 'Infinity Core 在 Mac、Windows 电脑或家用服务器上播放你自己的曲库，比特完美地送到你已有的 DAC。永久免费。',
    kept: '分享的卡片会在 120 天后删除。', privacy: '隐私', report: '举报这张卡片', thanks: '谢谢，我们会查看。', gone: '这张卡片已不在了' },
  'zh-Hant': { p: 'zhtw', over: '一位聽眾分享了這張卡片', from: ' — 來自 Infinity Core 的分享', get: '取得 Infinity Core', join: '加入社群',
    pitch: 'Infinity Core 在 Mac、Windows 電腦或家用伺服器上播放你自己的音樂庫，位元完美地送到你已有的 DAC。永久免費。',
    kept: '分享的卡片會在 120 天後刪除。', privacy: '隱私權', report: '檢舉這張卡片', thanks: '謝謝，我們會查看。', gone: '這張卡片已經不在了' },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const CARD_CSS = `:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;background:#141416;color:#fff;font:16px/1.55 "Source Sans 3","Source Sans Pro",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans",sans-serif}
header,main,footer{max-width:1040px;margin:0 auto;padding:20px 16px}
header a{display:inline-flex;align-items:center;gap:10px;color:#fff;text-decoration:none;font-weight:600}
.mark{color:#d4af37;font-size:30px;line-height:1}
main{display:flex;flex-wrap:wrap;gap:40px;align-items:center;padding-bottom:48px}
main img{flex:0 1 480px;min-width:0;max-width:100%;height:auto;border-radius:6px;box-shadow:0 18px 50px rgba(0,0,0,.55)}
.txt{flex:1 1 300px;min-width:0}
.over{color:#e2c25a;font-size:13px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;margin:0 0 10px}
h1{font-family:"Source Serif 4","Source Serif Pro",Georgia,"Noto Serif",serif;font-weight:600;font-size:clamp(28px,5vw,42px);line-height:1.15;margin:0 0 12px;overflow-wrap:anywhere}
.meta{color:#e2c25a;font-size:14px;margin:0 0 18px;overflow-wrap:anywhere}
.pitch{color:rgba(255,255,255,.62);margin:0 0 24px;max-width:46ch}
.btns{display:flex;flex-wrap:wrap;gap:12px}
.btn{display:inline-block;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:600;color:#fff;border:1px solid rgba(255,255,255,.25)}
.btn.gold{background:#d4af37;border-color:#d4af37;color:#141416}
footer{border-top:1px solid rgba(255,255,255,.08);color:rgba(255,255,255,.62);font-size:13px;display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center}
footer a{color:inherit}
footer button{background:none;border:0;color:inherit;font:inherit;text-decoration:underline;cursor:pointer;padding:0}`;

// GET /c/<id>: what X / Threads / Facebook read for the link preview, and where a tap lands
function cardPage(row) {
  const live = cardLive(row);
  const lang = row && CARD_WORDS[row.lang] ? row.lang : 'en', w = CARD_WORDS[lang];
  const site = 'https://anantarultimate.com/';
  const get = `<a class="btn gold" href="${site}infinity-core.html">${w.get}</a>`;
  const title = live ? esc(row.title + w.from) : `${esc(w.gone)} · Infinity Core`;
  const og = live ? `${CARD_BASE}/c/${row.id}/og.jpg` : '';
  const head = live ? `
<meta name="description" content="${esc(row.text || w.pitch)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${CARD_BASE}/c/${row.id}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${esc(row.text || w.pitch)}">
<meta property="og:image" content="${og}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${og}">` : '';
  const main = live ? `
<main>
<img src="/c/${row.id}/card.jpg" width="1080" height="${row.card_h}" alt="${esc(row.title)}">
<div class="txt">
<p class="over">${w.over}</p>
<h1>${esc(row.title)}</h1>
${row.text ? `<p class="meta">${esc(row.text)}</p>` : ''}
<p class="pitch">${w.pitch}</p>
<div class="btns">${get}<a class="btn" href="https://discord.gg/Z9T8VfshVs">${w.join}</a></div>
</div>
</main>
<footer><span>${w.kept}</span><a href="${site}privacy.html?lang=${w.p}#cards">${w.privacy}</a><button type="button" id="report">${w.report}</button></footer>
<script>document.getElementById('report').onclick=function(){var b=this;b.disabled=true;fetch('/v1/cards/${row.id}/report',{method:'POST'}).then(function(r){if(r.ok)b.textContent=${JSON.stringify(w.thanks)};else b.disabled=false},function(){b.disabled=false})}</script>` : `
<main><div class="txt"><h1>${w.gone}</h1><p class="pitch">${w.pitch}</p><div class="btns">${get}</div></div></main>`;
  const html = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>${head}
<style>${CARD_CSS}</style>
</head>
<body>
<header><a href="${site}"><span class="mark">∞</span>Infinity Core</a></header>${main}
</body>
</html>`;
  return new Response(html, {
    status: live ? 200 : 404,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300',
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
    },
  });
}

async function cards(request, url, env) {
  const p = url.pathname, method = request.method;
  if (p.startsWith('/v1/cards') && method === 'OPTIONS') return new Response(null, { status: 204, headers: CARD_PREFLIGHT });
  if (p === '/v1/cards' && method === 'POST') return submitCard(request, env);
  if (p === '/v1/cards/admin' && method === 'GET') {
    if (!isAdmin(request, env)) return err(403, 'admin only');
    const { results } = await env.DB.prepare('SELECT id, title, reports, created FROM cards WHERE reports > 0 ORDER BY reports DESC, created DESC LIMIT 200').all();
    return json({ items: results });
  }
  let m = p.match(/^\/v1\/cards\/([A-Z2-9]{8})(\/report|\/clear)?$/);
  if (m && method === 'DELETE' && !m[2]) return removeCard(request, m[1], env);
  if (m && method === 'POST' && m[2] === '/report') return reportCard(request, m[1], env);
  if (m && method === 'POST' && m[2] === '/clear') {  // an admin looked and kept it: shown again
    if (!isAdmin(request, env)) return err(403, 'admin only');
    await env.DB.batch([env.DB.prepare('UPDATE cards SET reports = 0 WHERE id = ?').bind(m[1]), env.DB.prepare('DELETE FROM card_reports WHERE id = ?').bind(m[1])]);
    return json({ ok: true });
  }
  m = p.match(/^\/c\/([A-Z2-9]{8})(?:\/(card|og)\.jpg)?$/);
  if (m && method === 'GET') {
    const row = await cardRow(env, m[1]);
    if (!m[2]) return cardPage(row);
    const obj = cardLive(row) && (await env.CARDS.get(`c/${m[1]}/${m[2]}.jpg`));
    if (!obj) return err(404, 'not found');
    return new Response(obj.body, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400', 'access-control-allow-origin': '*' } });
  }
  return err(404, 'not found');
}

export default {
  async scheduled(event, env) {
    await purgeIpHashes(env);
    await env.DB.prepare('DELETE FROM logs WHERE created < ?').bind(Date.now() - LOG_KEEP_MS).run();
    await expireCards(env);
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/v1\/item\/([A-Z2-9]{8})$/);
    const dl = url.pathname.match(/^\/v1\/item\/([A-Z2-9]{8})\/download$/);
    try {
      // SOURCE_SHA256 = shasum -a 256 src/index.js at deploy (deploy.sh): the published copy hashes the same
      if (url.pathname === '/v1/health') return json({ ok: true, source: env.SOURCE_SHA256 ?? null });
      if (request.method === 'GET' && url.pathname === '/v1/list') return await list(url, env);
      if (request.method === 'GET' && url.pathname === '/v1/ext') return await listExtensions(env);
      const ex = url.pathname.match(/^\/v1\/ext\/([^/]{1,100})$/);
      if (ex && (request.method === 'PUT' || request.method === 'DELETE')) return await extensionAdmin(request, decodeURIComponent(ex[1]), env);
      if (request.method === 'GET' && m) return await getItem(m[1], env);
      if (request.method === 'POST' && dl) return await countDownload(dl[1], env);
      if (request.method === 'POST' && url.pathname === '/v1/submit') return await submit(request, env);
      if (request.method === 'DELETE' && m) return await remove(request, m[1], env);
      if (request.method === 'POST' && url.pathname === '/v1/logs') return await submitLog(request, env);
      if (request.method === 'POST' && url.pathname === '/v1/dac/report') return await submitDac(request, env);
      if (request.method === 'GET' && url.pathname === '/v1/dac/list') return await listDacs(env, ctx);
      if (url.pathname === '/v1/dac/admin') return await dacAdmin(request, env);
      if (request.method === 'POST' && url.pathname === '/v1/player/report') return await submitPlayer(request, env);
      if (request.method === 'GET' && url.pathname === '/v1/player/list') return await listPlayers(env, ctx);
      if (request.method === 'GET' && url.pathname === '/v1/player/admin') return await playerAdmin(request, env);
      if (request.method === 'POST' && url.pathname === '/v1/android/report') return await submitAndroid(request, env);
      if (request.method === 'GET' && url.pathname === '/v1/android/list') return await listAndroid(env, ctx);
      if (request.method === 'GET' && url.pathname === '/v1/android/admin') return await androidAdmin(request, env);
      if (url.pathname.startsWith('/v1/cards') || url.pathname.startsWith('/c/')) return await cards(request, url, env);
      if (url.pathname.startsWith('/v1/logs')) return await logAdmin(request, url, env);
      if (url.pathname.startsWith('/v1/reviews')) {
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: PREFLIGHT });
        if (request.method === 'GET' && url.pathname === '/v1/reviews') return await listReviews(env, 'approved');
        if (request.method === 'POST' && url.pathname === '/v1/reviews') return await submitReview(request, env);
        return await reviewAdmin(request, url, env);
      }
      return err(404, 'not found');
    } catch (e) {
      return err(500, 'server error');
    }
  },
};
