#!/bin/bash
# Local test: wrangler dev (local D1, real sources) + curl. Run: ./test.sh
set -u
cd "$(dirname "$0")"
rm -rf .wrangler/state
# --command, not --file: wrangler 4 on Node 26 fails on --file ("FileHandle object was closed during garbage collection")
wrangler d1 execute infinity-meta --local --command "$(sed 's/--.*$//' schema.sql | tr '\n' ' ')" >/dev/null || exit 1
wrangler dev --local --test-scheduled --port 8798 >/tmp/meta-dev.log 2>&1 &
PID=$!; trap 'kill $PID 2>/dev/null' EXIT
for i in $(seq 1 60); do curl -s localhost:8798/v1/health | grep -q ok && break; sleep 1; done
B=http://localhost:8798
fail=0; node test_full.mjs || { echo "FAIL full-database"; fail=1; }
check() { if echo "$2" | grep -q "$3"; then echo "PASS $1"; else echo "FAIL $1: ${2:0:300}"; fail=1; fi; }
t0=$(date +%s); R=$(curl -s "$B/v1/artist?name=Jennifer%20Warnes&lang=en"); t1=$(date +%s)
check artist-ok "$R" '"status":"ok"'
check artist-bio "$R" '"intro":'
check artist-links "$R" '⟦'
check artist-photo "$R" '"photoUrl":"https://'
echo "  cold: $((t1 - t0)) s"
t0=$(date +%s); R2=$(curl -s "$B/v1/artist?name=Jennifer%20Warnes&lang=en"); t1=$(date +%s)
check cached "$R2" '"mbid"'
echo "  cached: $((t1 - t0)) s"
# names that differ in case only are two artists: their own photo each (LiSA, J-pop; Lisa / LISA, BLACKPINK)
P1=$(curl -s "$B/v1/artist?name=LiSA&lang=en" | grep -o '"photoUrl":"[^"]*"'); P2=$(curl -s "$B/v1/artist?name=LISA&lang=en" | grep -o '"photoUrl":"[^"]*"')
if [ -n "$P1" ] && [ "$P1" != "$P2" ]; then echo "PASS case-apart"; else echo "FAIL case-apart: '$P1' vs '$P2'"; fail=1; fi
check thai "$(curl -s "$B/v1/artist?name=Bodyslam&lang=th")" '"lang":"th"'
check unknown "$(curl -s "$B/v1/artist?name=zzqqxx%20nobody&lang=en")" '"status":"none"'
check no-name "$(curl -s "$B/v1/artist")" 'name required'
# genres (Wikipedia only): a subgenre, a main genre by its own article (Rap → Hip-hop), the Thai article, none
check genre "$(curl -s "$B/v1/genre?name=Cloud%20Rap&lang=en")" '"intro":'
check genre-main "$(curl -s "$B/v1/genre?name=Rap&lang=en")" '"title":"Hip-hop"'
check genre-thai "$(curl -s "$B/v1/genre?name=Jazz&lang=th")" '"lang":"th"'
check genre-none "$(curl -s "$B/v1/genre?name=zzqqxx%20nonsense&lang=en")" '"status":"none"'
sql() { wrangler d1 execute infinity-meta --local --json --command "$1" 2>/dev/null; }
OLD=$(( ($(date +%s) - 91 * 86400) * 1000 ))
n_of() { sql "SELECT count(*) AS n FROM answers WHERE $1" | grep -o '"n": *[0-9]*' | grep -o '[0-9]*$'; }
check whole-not-in-d1 "rows: $(n_of 'partial = 0')" 'rows: 0'
# an old answer: at once, the new one behind it
sql "INSERT OR REPLACE INTO answers VALUES ('artist2', 'Norah Jones', 'en', '{\"name\":\"Norah Jones\",\"status\":\"ok\",\"stale\":1}', $OLD, 0)" >/dev/null
t0=$(date +%s); R=$(curl -s "$B/v1/artist?name=Norah%20Jones&lang=en"); t1=$(date +%s)
check stale-now "$R" '"stale":1'
echo "  stale: $((t1 - t0)) s"
check stale-moved "rows: $(n_of "key = 'Norah Jones'")" 'rows: 0'
# a half answer: asked again at once (the asker waits for the whole one)
sql "INSERT OR REPLACE INTO answers VALUES ('artist2', 'Diana Krall', 'en', '{\"name\":\"Diana Krall\",\"status\":\"none\",\"partial\":true}', $OLD, 1)" >/dev/null
check partial-asked "$(curl -s "$B/v1/artist?name=Diana%20Krall&lang=en")" '"mbid"'
# the cron: a half answer nobody asks for is made whole
sql "INSERT OR REPLACE INTO answers VALUES ('artist2', 'Norah Jones', 'ja', '{\"name\":\"Norah Jones\",\"status\":\"none\",\"partial\":true}', $OLD, 1)" >/dev/null
curl -s "$B/__scheduled?cron=*+*+*+*+*" >/dev/null
check cron-heal "rows: $(n_of "key = 'Norah Jones' AND partial = 1") $(curl -s "$B/v1/artist?name=Norah%20Jones&lang=ja")" 'rows: 0 .*"mbid"'
# answers from before R2: the cron moves the whole ones there; kinds nobody reads any more just go
NOW=$(( ($(date +%s) - 86400) * 1000 ))
sql "INSERT OR REPLACE INTO answers VALUES ('genre', 'Test Genre', 'en', '{\"name\":\"Test Genre\",\"status\":\"ok\",\"moved\":1}', $NOW, 0), ('artist', 'dead', 'en', '{}', 1, 0)" >/dev/null
curl -s "$B/__scheduled?cron=*+*+*+*+*" >/dev/null
check moved "rows: $(n_of 'partial = 0') $(curl -s "$B/v1/genre?name=Test%20Genre&lang=en")" 'rows: 0 .*"moved":1'
# MusicBrainz queue longer than MB_WAIT_MS: a half answer at once, no MusicBrainz call (the Core asks itself)
sql "UPDATE throttle SET at = $(( ($(date +%s) + 60) * 1000 )) WHERE name = 'mb'" >/dev/null
t0=$(date +%s); R=$(curl -s "$B/v1/artist?name=Melody%20Gardot&lang=en"); t1=$(date +%s)
check queue-full "$R" '"partial":true'
[ $((t1 - t0)) -le 8 ] && echo "PASS queue-full-fast ($((t1 - t0)) s)" || { echo "FAIL queue-full-fast: $((t1 - t0)) s"; fail=1; }
sql "UPDATE throttle SET at = 0 WHERE name = 'mb'" >/dev/null
# an album's tags (Library Health › Find missing tags online): the first release's year, not a reissue's; its track list
R=$(curl -s "$B/v1/album?album=Come%20Away%20With%20Me&artist=Norah%20Jones")
check album-ok "$R" '"status":"ok"'
check album-first-year "$R" '"date":"2002"'
check album-first-of-many "$(curl -s "$B/v1/album?album=Kind%20of%20Blue&artist=Miles%20Davis")" '"date":"1959"'
check album-tracks "$R" '"title":"Don'
check album-none "$(curl -s "$B/v1/album?album=Not%20An%20Album%20xq7&artist=Nobody%20zz9")" '"status":"none"'
check album-needs-both "$(curl -s "$B/v1/album?album=Come%20Away%20With%20Me")" 'required'
exit $fail
