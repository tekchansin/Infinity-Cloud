-- Infinity recipe server: shared answers so every Mac does not ask MusicBrainz / Wikipedia the same thing.
-- Whole answers are in R2 (bucket infinity-meta-answers, src/index.js). This table: half answers waiting to be asked again, and
-- until they are moved the whole ones from before 2026-12-21.
CREATE TABLE IF NOT EXISTS answers (
  kind TEXT NOT NULL,      -- artist
  key TEXT NOT NULL,       -- normalized name
  lang TEXT NOT NULL,      -- the UI language asked for (en, th, ja, zh, ko)
  json TEXT NOT NULL,
  fetched INTEGER NOT NULL, -- ms
  partial INTEGER NOT NULL DEFAULT 0,  -- 1 = a source did not answer: the cron asks again (src/index.js scheduled)
  PRIMARY KEY (kind, key, lang)
);
CREATE INDEX IF NOT EXISTS answers_due ON answers (partial, fetched);
CREATE TABLE IF NOT EXISTS throttle (name TEXT PRIMARY KEY, at INTEGER NOT NULL);  -- MusicBrainz: one call a second, all users
INSERT OR IGNORE INTO throttle (name, at) VALUES ('mb', 0);  -- the worker books slots on this row, never creates it
-- The live database, once (2026-11-26), BEFORE deploying the code that writes `partial`:
--   ALTER TABLE answers ADD COLUMN partial INTEGER NOT NULL DEFAULT 0;
--   UPDATE answers SET partial = 1 WHERE kind = 'artist2' AND instr(json, '"partial":true') > 0;
--   CREATE INDEX IF NOT EXISTS answers_due ON answers (partial, fetched);
