CREATE TABLE IF NOT EXISTS shares (
  id         TEXT PRIMARY KEY,
  type       TEXT NOT NULL,            -- 'listening' | 'harmonic'
  name       TEXT NOT NULL,
  author     TEXT NOT NULL,
  headphone  TEXT NOT NULL DEFAULT '',
  dap        TEXT NOT NULL,            -- DapModel enum name, e.g. DX340MAX
  amp        TEXT NOT NULL DEFAULT '', -- AmpCard label, e.g. Amp16
  payload    TEXT NOT NULL,            -- app-defined JSON, validated again on import
  downloads  INTEGER NOT NULL DEFAULT 0,
  created    INTEGER NOT NULL,         -- epoch ms
  owner_hash TEXT NOT NULL,            -- sha256(owner token)
  ip_hash    TEXT NOT NULL             -- sha256(salt + ip), rate limit only
);
CREATE INDEX IF NOT EXISTS idx_shares_type_created ON shares(type, created DESC);
CREATE INDEX IF NOT EXISTS idx_shares_type_downloads ON shares(type, downloads DESC);
CREATE INDEX IF NOT EXISTS idx_shares_ip_created ON shares(ip_hash, created);

-- Website reviews (anantarultimate.com/reviews.html). Hidden until an admin approves them.
CREATE TABLE IF NOT EXISTS reviews (
  id         TEXT PRIMARY KEY,
  author     TEXT NOT NULL,
  dap        TEXT NOT NULL DEFAULT '',  -- DapModel name or '' (not given)
  headphone  TEXT NOT NULL DEFAULT '',
  text       TEXT NOT NULL,
  status     TEXT NOT NULL,             -- 'pending' | 'approved'
  created    INTEGER NOT NULL,          -- epoch ms
  ip_hash    TEXT NOT NULL              -- sha256(salt + ip), rate limit only, blanked after 1 h
);
CREATE INDEX IF NOT EXISTS idx_reviews_status_created ON reviews(status, created DESC);
CREATE INDEX IF NOT EXISTS idx_reviews_ip_created ON reviews(ip_hash, created);

-- Log reports from debug/beta app builds (Settings › Send Log Report; release builds have no button).
-- Admin-only (ADMIN_KEY), deleted after 30 days by the hourly cron.
CREATE TABLE IF NOT EXISTS logs (
  id         TEXT PRIMARY KEY,
  dap        TEXT NOT NULL,             -- DapModel name
  version    TEXT NOT NULL,             -- app versionName, e.g. 12.1-60916d1c-beta
  note       TEXT NOT NULL DEFAULT '',
  report     TEXT NOT NULL,             -- plain text: device info, scan status, thread dump, log tails
  created    INTEGER NOT NULL,          -- epoch ms
  ip_hash    TEXT NOT NULL              -- sha256(salt + ip), rate limit only, blanked after 1 h
);
CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created);
CREATE INDEX IF NOT EXISTS idx_logs_ip_created ON logs(ip_hash, created);

-- Extensions we list (Infinity Core › Settings › Extensions › Find extensions). Public read, written by us (ADMIN_KEY).
CREATE TABLE IF NOT EXISTS extensions (
  id          TEXT PRIMARY KEY,           -- the extension's own reverse-DNS id
  kind        TEXT NOT NULL,              -- 'program' | 'web'
  name        TEXT NOT NULL,
  publisher   TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  homepage    TEXT NOT NULL,              -- https: where to get it and how to run it (open or closed source, free or paid)
  address     TEXT NOT NULL DEFAULT '',   -- a web source's https address
  provides    TEXT NOT NULL DEFAULT '[]', -- JSON array (SPEC §7)
  uses        TEXT NOT NULL DEFAULT '[]', -- JSON array (SPEC §4)
  paid        INTEGER NOT NULL DEFAULT 0, -- 1 = costs money (Find extensions shows "Paid")
  added       INTEGER NOT NULL            -- epoch ms
);

-- Infinity Core › DAC Check results (POST /v1/dac/report); public only as per-model counts (GET /v1/dac/list).
-- One current row per computer, DAC and kind: a newer report from the same computer replaces its earlier one.
CREATE TABLE IF NOT EXISTS dac_reports (
  install_hash TEXT NOT NULL,            -- sha256(SALT + 'dac:' + the Core's random install id); the raw id is never stored
  id           TEXT NOT NULL,            -- USB vendor:product, lowercase hex, e.g. 0644:806b
  kind         TEXT NOT NULL,            -- 'check' | 'problem'
  name         TEXT NOT NULL,            -- the name the OS reports
  maker        TEXT NOT NULL DEFAULT '',
  os           TEXT NOT NULL,            -- 'mac' | 'windows' | 'linux'
  core         TEXT NOT NULL,            -- Infinity Core version
  rates        TEXT NOT NULL DEFAULT '[]',   -- JSON: sample rates the DAC accepts
  bits         TEXT NOT NULL DEFAULT '{}',   -- JSON: {"44100": 24, …}
  hires        TEXT NOT NULL DEFAULT 'null', -- JSON: {"top": 384000, "ok": true} or null
  dop          TEXT NOT NULL DEFAULT '',     -- 'yes' | 'no' | 'untested' | '' (no DSD answer); only check rows vote
  dop_max      INTEGER NOT NULL DEFAULT 0,   -- 0 | 64 | 128 | 256 | 512 | 1024 (DSD rate / 44100)
  dsd_native   INTEGER NOT NULL DEFAULT 0,   -- native DSD that played clean (Linux), same scale; 0 = not tested
  problems     TEXT NOT NULL DEFAULT '[]',   -- JSON: ticked problems (problem rows)
  note         TEXT NOT NULL DEFAULT '',
  created      INTEGER NOT NULL,             -- epoch ms
  ip_hash      TEXT NOT NULL,                -- sha256(salt + ip), rate limit only, blanked after 1 h
  PRIMARY KEY (install_hash, id, kind)
);
CREATE INDEX IF NOT EXISTS idx_dac_reports_id ON dac_reports(id);
CREATE INDEX IF NOT EXISTS idx_dac_reports_ip_created ON dac_reports(ip_hash, created);

-- Our word on a DAC model (X-Admin-Key, POST /v1/dac/admin); wins over the votes.
CREATE TABLE IF NOT EXISTS dac_overrides (
  id       TEXT PRIMARY KEY,               -- USB vendor:product
  status   TEXT NOT NULL,                  -- 'verified' | 'reported' | 'nodop' | 'conflict'
  dop      TEXT NOT NULL DEFAULT '',       -- 'yes' | 'no' | ''
  dop_max  INTEGER NOT NULL DEFAULT 0,     -- 0 = use the votes'
  name     TEXT NOT NULL DEFAULT '',       -- '' = use the most reported
  maker    TEXT NOT NULL DEFAULT '',
  updated  INTEGER NOT NULL                -- epoch ms
);

-- Infinity Core › Network player list (POST /v1/player/report, owner 2026-12-02): what a UPnP player model plays, learned
-- while people listened and sent when they said so. One current row per computer and model.
CREATE TABLE IF NOT EXISTS player_reports (
  install_hash TEXT NOT NULL,            -- sha256(SALT + 'player:' + the Core's random install id)
  id           TEXT NOT NULL,            -- lower(maker)|lower(model)|lower(number) — the model, never one player
  maker        TEXT NOT NULL,            -- <manufacturer> as the player announces it
  model        TEXT NOT NULL,            -- <modelName>
  number       TEXT NOT NULL DEFAULT '', -- <modelNumber> (Sonos S1 / S2 differ)
  core         TEXT NOT NULL,
  cap          INTEGER NOT NULL DEFAULT 0, -- the highest rate it took after refusing a higher one; 0 = it never refused
  played       INTEGER NOT NULL DEFAULT 0, -- the highest rate heard playing
  wav          INTEGER NOT NULL DEFAULT 0, -- 16 = refused WAV 24-bit, 24 = played it, 0 = not known
  flac24       TEXT NOT NULL DEFAULT '',   -- 'yes' | 'no' | '' — FLAC at 24-bit
  created      INTEGER NOT NULL,
  ip_hash      TEXT NOT NULL,              -- rate limit only, blanked after 1 h
  PRIMARY KEY (install_hash, id)
);
CREATE INDEX IF NOT EXISTS idx_player_reports_ip_created ON player_reports(ip_hash, created);

-- Android device list (Infinity Core for Mobile on an Android DAP / phone — its own output, owner 2026-12-02). One row
-- per app install and model; the website's Android tab and every app read the summary (/v1/android/list)
CREATE TABLE IF NOT EXISTS android_reports (
  install_hash TEXT NOT NULL,            -- sha256(SALT + 'android:' + the app's random install id)
  id           TEXT NOT NULL,            -- lower(maker)|lower(model)|android major — the model, never one device
  maker        TEXT NOT NULL,            -- Build.MANUFACTURER
  model        TEXT NOT NULL,            -- Build.MODEL
  android      INTEGER NOT NULL,         -- Android's major version
  app          TEXT NOT NULL,            -- the app's version
  path         TEXT NOT NULL,            -- bitperfect | direct | device | mixer: the output path it played through
  played       INTEGER NOT NULL DEFAULT 0, -- the highest PCM rate played 30 s (0 = none yet)
  bits         INTEGER NOT NULL DEFAULT 0, -- … at this depth
  mixer        INTEGER NOT NULL DEFAULT 0, -- the rate Android's mixer converted to (a phone: 48000); 0 = played as sent
  pcm          TEXT NOT NULL DEFAULT '{"yes":[],"no":[]}', -- Test tone answers: rates heard clean / as noise or nothing
  native       TEXT NOT NULL DEFAULT '{"yes":[],"no":[]}', -- Test DSD (native) answers: DSD rates
  dop          TEXT NOT NULL DEFAULT '{"yes":[],"no":[]}', -- Test DSD (DoP) answers: DSD rates
  created      INTEGER NOT NULL,
  ip_hash      TEXT NOT NULL,              -- rate limit only, blanked after 1 h
  PRIMARY KEY (install_hash, id)
);
CREATE INDEX IF NOT EXISTS idx_android_reports_ip_created ON android_reports(ip_hash, created);

-- Share cards (Infinity Core › Share, owner 2026-12-04): a picture of what is playing, linked from X / Threads / Facebook /
-- LINE as share.anantarultimate.com/c/<id>. Pictures in R2 (CARDS: c/<id>/card.jpg + og.jpg); row + pictures deleted
-- after 120 days by the hourly cron. Anonymous: the owner token is the only way to delete.
CREATE TABLE IF NOT EXISTS cards (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,             -- e.g. "Quiet Hours · Lena Arvo"
  text       TEXT NOT NULL DEFAULT '',  -- e.g. "FLAC 24-bit / 96 kHz · Mac mini → RME ADI-2 DAC → HD 650"
  lang       TEXT NOT NULL DEFAULT 'en', -- the landing page's words: en | th | ja | ko | zh-Hans | zh-Hant
  card_h     INTEGER NOT NULL,          -- the card's height at 1080 wide (1080 square, 1920 story)
  reports    INTEGER NOT NULL DEFAULT 0, -- 3 = hidden until an admin deletes or clears it
  created    INTEGER NOT NULL,          -- epoch ms
  owner_hash TEXT NOT NULL,             -- sha256(owner token)
  ip_hash    TEXT NOT NULL              -- sha256(salt + ip), rate limit only, blanked after 1 h
);
CREATE INDEX IF NOT EXISTS idx_cards_created ON cards(created);
CREATE INDEX IF NOT EXISTS idx_cards_ip_created ON cards(ip_hash, created);
CREATE INDEX IF NOT EXISTS idx_cards_reports ON cards(reports) WHERE reports > 0;

-- One report per address and card an hour; rows deleted after 1 h with the other ip hashes.
CREATE TABLE IF NOT EXISTS card_reports (
  id      TEXT NOT NULL,                -- cards.id
  ip_hash TEXT NOT NULL,                -- sha256(salt + ip)
  created INTEGER NOT NULL,             -- epoch ms
  PRIMARY KEY (id, ip_hash)
);
CREATE INDEX IF NOT EXISTS idx_card_reports_created ON card_reports(created);
