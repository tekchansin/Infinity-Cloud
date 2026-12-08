#!/bin/bash
# Local smoke test: wrangler dev (local D1) + curl. Run: ./test.sh
set -u
cd "$(dirname "$0")"
rm -rf .wrangler/state  # fresh local D1 each run (rate-limit rows would carry over)
wrangler d1 execute infinity-share --local --file=schema.sql >/dev/null || exit 1
wrangler dev --local --test-scheduled --port 8799 --var ADMIN_KEY:testadmin --var REVIEW_ADMIN_KEY:testreview >/tmp/share-dev.log 2>&1 &
PID=$!; trap 'kill $PID 2>/dev/null' EXIT
for i in $(seq 1 60); do curl -s localhost:8799/v1/list?type=harmonic >/dev/null && break; sleep 1; done
B=http://localhost:8799
fail=0; check() { if echo "$2" | grep -q "$3"; then echo "PASS $1"; else echo "FAIL $1: $2"; fail=1; fi; }

R=$(curl -s -X POST $B/v1/submit -H 'content-type: application/json' \
  -d '{"type":"listening","name":"  HD800S‮ warm ","author":"Tek","headphone":"HD800S","dap":"DX340MAX","amp":"Internal","payload":{"v":1}}')
check submit "$R" '"token"'
ID=$(echo "$R" | sed -E 's/.*"id":"([A-Z0-9]+)".*/\1/'); TOK=$(echo "$R" | sed -E 's/.*"token":"([a-f0-9]+)".*/\1/')
check list "$(curl -s "$B/v1/list?type=listening&dap=DX340MAX")" "\"id\":\"$ID\""
check clean-name "$(curl -s "$B/v1/list?type=listening")" '"name":"HD800S warm"'
check search "$(curl -s "$B/v1/list?type=listening&q=800")" "$ID"
check search-miss "$(curl -s "$B/v1/list?type=listening&q=zzz")" '"items":\[\]'
check cors "$(curl -si "$B/v1/list?type=listening" | tr A-Z a-z)" 'access-control-allow-origin: \*'
check item-no-count "$(curl -s $B/v1/item/$ID)" '"downloads":0'
check payload "$(curl -s $B/v1/item/$ID)" '"payload":{"v":1}'
check download "$(curl -s -X POST $B/v1/item/$ID/download)" '"downloads":1'
check download-404 "$(curl -s -X POST $B/v1/item/ZZZZZZZZ/download)" 'not found'
check ext-empty "$(curl -s $B/v1/ext)" '"items":\[\]'
check ext-noadmin "$(curl -s -X PUT $B/v1/ext/org.example.lyrics -H 'content-type: application/json' -d '{"kind":"web"}')" 'forbidden'
check ext-https "$(curl -s -X PUT $B/v1/ext/org.example.lyrics -H 'x-admin-key: testadmin' -H 'content-type: application/json' -d '{"kind":"web","name":"L","publisher":"p","homepage":"http://x","address":"https://l.example"}')" 'https'
check ext-add "$(curl -s -X PUT $B/v1/ext/org.example.lyrics -H 'x-admin-key: testadmin' -H 'content-type: application/json' -d '{"kind":"web","name":"Lyrics Plus","publisher":"lyric-tools","homepage":"https://github.com/x/y","address":"https://l.example","provides":["lyrics","BAD!"],"paid":true}')" '"ok":true'
check ext-list "$(curl -s $B/v1/ext)" '"provides":\["lyrics"\]'
check ext-paid "$(curl -s $B/v1/ext)" '"paid":true'
check ext-cors "$(curl -si $B/v1/ext | tr A-Z a-z)" 'access-control-allow-origin: \*'
check ext-del "$(curl -s -X DELETE $B/v1/ext/org.example.lyrics -H 'x-admin-key: testadmin')" '"ok":true'
check ext-gone "$(curl -s $B/v1/ext)" '"items":\[\]'
check dx320-list "$(curl -s "$B/v1/list?type=listening&dap=DX320")" '"items"'
check bad-dap "$(curl -s -X POST $B/v1/submit -d '{"type":"listening","name":"a","author":"b","headphone":"c","dap":"iPhone","payload":{}}')" 'bad dap'
check no-headphone "$(curl -s -X POST $B/v1/submit -d '{"type":"listening","name":"a","author":"b","dap":"DX340","payload":{}}')" 'headphone required'
check amp-unknown-dropped "$(curl -s -X POST $B/v1/submit -d '{"type":"harmonic","name":"u","author":"b","dap":"DX270","amp":"Unknown","payload":{"v":1}}' >/dev/null; curl -s "$B/v1/list?type=harmonic&dap=DX270")" '"amp":""'
check harmonic-no-hp "$(curl -s -X POST $B/v1/submit -d '{"type":"harmonic","name":"a","author":"b","dap":"DX340","payload":{"v":1}}')" '"token"'
check not-owner "$(curl -s -X DELETE $B/v1/item/$ID -H 'authorization: Bearer deadbeef')" 'not owner'
check owner-del "$(curl -s -X DELETE $B/v1/item/$ID -H "authorization: Bearer $TOK")" '"ok":true'
check gone "$(curl -s $B/v1/item/$ID)" 'not found'
H=$(curl -s "$B/v1/list?type=harmonic" | sed -E 's/.*"id":"([A-Z0-9]+)".*/\1/')
check admin-del "$(curl -s -X DELETE $B/v1/item/$H -H 'x-admin-key: testadmin')" '"ok":true'
# ── website reviews ──
J='content-type: application/json'
check rv-preflight "$(curl -si -X OPTIONS $B/v1/reviews | tr A-Z a-z)" 'access-control-allow-headers: content-type, x-admin-key'
check rv-submit "$(curl -s -X POST $B/v1/reviews -H "$J" -d '{"author":"Tek","dap":"DX340","headphone":"HD800S","text":"Great mod, sounds amazing on my DX340!\n\n\n\nSecond paragraph."}')" '"ok":true'
check rv-hidden-until-approved "$(curl -s $B/v1/reviews)" '"items":\[\]'
check rv-short "$(curl -s -X POST $B/v1/reviews -H "$J" -d '{"author":"a","text":"too short"}')" 'too short'
check rv-bad-dap "$(curl -s -X POST $B/v1/reviews -H "$J" -d '{"author":"a","dap":"iPhone","text":"long enough review text here"}')" 'bad dap'
check rv-honeypot "$(curl -s -X POST $B/v1/reviews -H "$J" -d '{"author":"bot","website":"x","text":"buy cheap watches buy cheap watches"}')" '"ok":true'
check rv-pending-noauth "$(curl -s $B/v1/reviews/pending)" 'admin only'
P=$(curl -s $B/v1/reviews/pending -H 'x-admin-key: testreview')
check rv-pending "$P" '"author":"Tek"'
check rv-honeypot-dropped "$(echo "$P" | grep -c '"author":"bot"')" '^0$'
check rv-paragraphs "$P" 'DX340!\\n\\nSecond'
RV=$(echo "$P" | sed -E 's/.*"id":"([A-Z0-9]+)".*/\1/')
SID=$(curl -s -X POST $B/v1/submit -d '{"type":"harmonic","name":"k","author":"b","dap":"DX340","payload":{"v":1}}' | sed -E 's/.*"id":"([A-Z0-9]+)".*/\1/')
check rv-key-cannot-delete-shares "$(curl -s -X DELETE $B/v1/item/$SID -H 'x-admin-key: testreview')" 'missing token'
check rv-approve "$(curl -s -X POST $B/v1/reviews/$RV/approve -H 'x-admin-key: testreview')" '"ok":true'
check rv-public "$(curl -s $B/v1/reviews)" '"author":"Tek"'
check rv-public-no-ip "$(curl -s $B/v1/reviews | grep -c ip_hash)" '^0$'
check rv-delete "$(curl -s -X DELETE $B/v1/reviews/$RV -H 'x-admin-key: testreview')" '"ok":true'
check rv-gone "$(curl -s $B/v1/reviews)" '"items":\[\]'
for i in 1 2 3 4; do RL=$(curl -s -X POST $B/v1/reviews -H "$J" -d '{"author":"r","text":"another long enough review"}'); done
check rv-rate-limit "$RL" 'too many'
for i in $(seq 1 12); do L=$(curl -s -X POST $B/v1/submit -d '{"type":"harmonic","name":"r","author":"b","dap":"DX340","payload":{"v":1}}'); done
check rate-limit "$L" 'too many'
# ── log reports ──
LR=$(curl -s -X POST $B/v1/logs -H "$J" -d '{"dap":"DX340","version":"12.1-abc-beta","note":"scan stuck","report":"THREADS\n\"main\" WAITING\nline2"}')
check log-submit "$LR" '"id"'
LID=$(echo "$LR" | sed -E 's/.*"id":"([A-Z0-9]+)".*/\1/')
check log-list-noauth "$(curl -s $B/v1/logs)" 'admin only'
check log-get-noauth "$(curl -s $B/v1/logs/$LID)" 'admin only'
check log-review-key-denied "$(curl -s $B/v1/logs -H 'x-admin-key: testreview')" 'admin only'
check log-list "$(curl -s $B/v1/logs -H 'x-admin-key: testadmin')" "\"id\":\"$LID\""
check log-get "$(curl -s $B/v1/logs/$LID -H 'x-admin-key: testadmin')" 'Note: scan stuck'
check log-get-body "$(curl -s $B/v1/logs/$LID -H 'x-admin-key: testadmin')" '"main" WAITING'
check log-bad-dap "$(curl -s -X POST $B/v1/logs -H "$J" -d '{"dap":"iPhone","version":"1","report":"x"}')" 'bad dap'
check log-no-report "$(curl -s -X POST $B/v1/logs -H "$J" -d '{"dap":"DX340","version":"1"}')" 'report required'
printf '{"dap":"DX340","version":"1","report":"%s"}' "$(head -c 800000 /dev/zero | tr '\0' a)" >/tmp/share-biglog.json
check log-too-large "$(curl -s -X POST $B/v1/logs -H "$J" --data-binary @/tmp/share-biglog.json)" 'report too large'
check log-delete "$(curl -s -X DELETE $B/v1/logs/$LID -H 'x-admin-key: testadmin')" '"ok":true'
check log-gone "$(curl -s $B/v1/logs/$LID -H 'x-admin-key: testadmin')" 'not found'
for i in $(seq 1 6); do LL=$(curl -s -X POST $B/v1/logs -H "$J" -d '{"dap":"DX340","version":"1","report":"x"}'); done
check log-rate-limit "$LL" 'too many'
# ── DAC Check ──
dac() { curl -s -X POST $B/v1/dac/report -H "$J" -d "$1"; }
# rpt <install digit> <id> <dop> [max] [kind] [problems]
rpt() { dac "{\"install\":\"000000000000000$1\",\"id\":\"$2\",\"name\":\"Test DAC $2\",\"maker\":\"Maker\",\"os\":\"mac\",\"core\":\"14.0-beta40\",\"kind\":\"${5:-check}\",\"rates\":[44100,96000,384000],\"bits\":{\"44100\":24},\"hires\":{\"top\":384000,\"ok\":true},\"dsd\":{\"dop\":\"$3\",\"max\":${4:-0}},\"problems\":[${6:-}],\"note\":\"n$1\"}"; }
dl() { curl -s $B/v1/dac/list; }
V='{"install":"00000000000000aa","id":"0644:806b","name":"x","os":"linux","core":"1","kind":"check","rates":[44100]'
check dac-valid "$(dac "$V}")" '"ok":true'
check dac-minimal-listed "$(dl)" '"0644:806b":{"status":"reported"'
check dac-bad-id "$(dac '{"install":"00000000000000aa","id":"0644:806B","name":"x","os":"linux","core":"1","kind":"check","rates":[]}')" 'bad id'
check dac-bad-install "$(dac '{"install":"00000000000000a","id":"0644:806b","name":"x","os":"linux","core":"1","kind":"check","rates":[]}')" 'bad install'
check dac-bad-os "$(dac "${V/linux/symbian}}")" 'bad os'
check dac-bad-kind "$(dac "${V/check/vote}}")" 'bad kind'
check dac-no-name "$(dac "${V/\"name\":\"x\",/}}")" 'bad name'
check dac-long-name "$(dac "${V/\"name\":\"x\"/\"name\":\"$(printf 'x%.0s' $(seq 1 121))\"}}")" 'bad name'
check dac-bad-rates "$(dac "${V/\[44100\]/[44100.5]}}")" 'bad rates'
check dac-many-rates "$(dac "${V/\[44100\]/[$(seq 44100 44120 | paste -sd, -)]}}")" 'bad rates'
check dac-bad-bits "$(dac "$V,\"bits\":{\"44100\":\"24\"}}")" 'bad bits'
check dac-bad-hires "$(dac "$V,\"hires\":{\"top\":384000}}")" 'bad hires'
D1=',"dsd":{"dop":"maybe","max":64}}'; D2=',"dsd":{"dop":"yes","max":100}}'  # single quotes: no brace expansion
check dac-bad-dop "$(dac "$V$D1")" 'bad dsd'
check dac-bad-dsdmax "$(dac "$V$D2")" 'bad dsd'
N1=',"dsd":{"dop":"yes","max":64,"native":100}}'; N2=',"dsd":{"dop":"yes","max":1024,"native":512}}'  # single quotes: no brace expansion
check dac-bad-native "$(dac "$V$N1")" 'bad dsd'
check dac-dsd1024-native "$(dac "$V$N2")" '"ok":true'
check dac-native-listed "$(dl)" '"name":"x","maker":"","native":512,"mwDsd":0,"linuxDsd":512,"linuxNative":true,"os":{"mac":0,"windows":0,"linux":1,"android":0,"ios":0},"pcm":0,"bits":0,"nativeStatus":"reported"}'
check dac-problems-on-check "$(dac "$V,\"problems\":[\"clicks\"]}")" 'problems only'
check dac-bad-problem "$(dac "${V/check/problem},\"problems\":[\"loud\"]}")" 'bad problems'
check dac-empty-problem "$(dac "${V/check/problem}}")" 'needs a problem'
check dac-long-note "$(dac "$V,\"note\":\"$(printf 'y%.0s' $(seq 1 501))\"}")" 'bad note'
check dac-bad-json "$(dac '[1]')" 'bad json'
rpt 1 152a:85dd yes 256 >/dev/null
check dac-one-yes-reported "$(dl)" '"152a:85dd":{"status":"reported","dop":"","dopMax":256,"reports":1'
rpt 2 152a:85dd yes 128 >/dev/null
check dac-two-yes-verified "$(dl)" '"152a:85dd":{"status":"verified","dop":"yes","dopMax":128,"reports":2'  # 2 agree = Verified; 1–1 tie: newest wins
rpt 3 152a:85dd yes 256 >/dev/null
check dac-three-yes-verified "$(dl)" '"152a:85dd":{"status":"verified","dop":"yes","dopMax":256,"reports":3,"problems":0,"name":"Test DAC 152a:85dd","maker":"Maker","native":0,"mwDsd":256,"linuxDsd":0,"linuxNative":false,"os":{"mac":3,"windows":0,"linux":0,"android":0,"ios":0},"pcm":384000,"bits":24,"nativeStatus":""}'
rpt 4 152a:85dd untested >/dev/null
check dac-untested-no-vote "$(dl)" '"152a:85dd":{"status":"verified","dop":"yes","dopMax":256,"reports":4'
rpt 5 152a:85dd no >/dev/null
check dac-one-no-of-four-verified "$(dl)" '"152a:85dd":{"status":"verified","dop":"yes"'  # 3 yes, 1 no: 2 of 3 holds
rpt 6 152a:85dd no >/dev/null
check dac-yes-and-no-conflict "$(dl)" '"152a:85dd":{"status":"conflict","dop":""'  # 3 yes, 2 no
rpt 5 152a:85dd yes 256 >/dev/null
check dac-vote-replaced "$(dl)" '"152a:85dd":{"status":"verified","dop":"yes","dopMax":256,"reports":6'  # 4 yes, 1 no
for i in 1 2 3; do rpt $i 26ce:0a08 yes 64 >/dev/null; done
check dac-verified-before-noise "$(dl)" '"26ce:0a08":{"status":"verified"'
rpt 1 26ce:0a08 yes 64 problem '"dsd_noise","dsd_noise"' >/dev/null
check dac-noise-is-a-no "$(dl)" '"26ce:0a08":{"status":"verified","dop":"yes","dopMax":64,"reports":4,"problems":1'  # 2 yes, 1 no
rpt 2 26ce:0a08 yes 64 problem '"dsd_noise"' >/dev/null
check dac-noise-nodop "$(dl)" '"26ce:0a08":{"status":"nodop","dop":"no","dopMax":64,"reports":5,"problems":2'  # 1 yes, 2 no
for i in 1 2; do rpt $i 20b1:3008 no >/dev/null; done
check dac-nodop "$(dl)" '"20b1:3008":{"status":"nodop","dop":"no","dopMax":0,"reports":2'
rpt 3 20b1:3008 no >/dev/null
check dac-nodop-pcm-on-mac "$(dl)" '"20b1:3008":{[^}]*"mwDsd":-1,"linuxDsd":0'
# native DSD (Linux) votes on its own (owner 2026-12-02): -1 = heard as noise; a Linux problem report = a native "no"
nrpt() { curl -s -X POST $B/v1/dac/report -H "$J" -H 'cf-connecting-ip: 10.9.9.9' -d "{\"install\":\"000000000000000$1\",\"id\":\"$2\",\"name\":\"N\",\"os\":\"linux\",\"core\":\"14.0-beta40\",\"kind\":\"${4:-check}\",\"rates\":[44100],\"dsd\":{\"dop\":\"untested\"${3:+,\"native\":$3}},\"problems\":[${5:-}]}"; }
one() { dl | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin)["dacs"][sys.argv[1]], separators=(",", ":")))' "$1"; }
check dac-bad-native-minus "$(nrpt 1 0ccd:00b1 -2)" 'bad dsd'
nrpt 1 0ccd:00b1 512 >/dev/null
check dac-native-one "$(one 0ccd:00b1)" '^{"status":"reported",.*"nativeStatus":"reported"}'
nrpt 2 0ccd:00b1 256 >/dev/null
check dac-native-two-verified "$(one 0ccd:00b1)" '^{"status":"reported",.*"nativeStatus":"verified"}'  # DoP untouched
nrpt 3 0ccd:00b1 -1 >/dev/null
check dac-native-one-no "$(one 0ccd:00b1)" '"linuxDsd":256,.*"nativeStatus":"verified"}'  # 2 yes 1 no
nrpt 4 0ccd:00b1 "" problem '"dsd_noise"' >/dev/null
check dac-native-linux-noise "$(one 0ccd:00b1)" '^{"status":"reported",.*"nativeStatus":"conflict"}'  # 2 yes 2 no, DoP vote untouched
for i in 1 2; do nrpt $i 0ccd:00b2 -1 >/dev/null; done
check dac-native-nodsd "$(one 0ccd:00b2)" '"linuxDsd":-1,.*"nativeStatus":"nodsd"}'
W='{"install":"00000000000000c1","id":"21b4:0083","maker":"","os":"windows","core":"1","kind":"check","rates":[44100]'
dac "$W,\"name\":\"Speakers (2- AudioQuest DragonFly Black v1.5)\"}" >/dev/null
check dac-windows-name "$(one 21b4:0083)" '"name":"AudioQuest DragonFly Black v1.5"'
check dac-mac-name-kept "$(one 0ccd:00b1)" '"name":"N"'
check dac-list-cache "$(curl -si $B/v1/dac/list | tr A-Z a-z)" 'cache-control: public, max-age=300'
check dac-list-cors "$(curl -si $B/v1/dac/list | tr A-Z a-z)" 'access-control-allow-origin: \*'
check dac-list-shape "$(dl)" '^{"v":1,"at":[0-9]*,"dacs":{'
check dac-admin-noauth "$(curl -s $B/v1/dac/admin)" 'admin only'
check dac-admin-review-key "$(curl -s $B/v1/dac/admin -H 'x-admin-key: testreview')" 'admin only'
check dac-override-noauth "$(curl -s -X POST $B/v1/dac/admin -H "$J" -d '{"id":"20b1:3008","status":"verified"}')" 'admin only'
check dac-override-bad "$(curl -s -X POST $B/v1/dac/admin -H 'x-admin-key: testadmin' -H "$J" -d '{"id":"20b1:3008","status":"great"}')" 'bad status'
check dac-override "$(curl -s -X POST $B/v1/dac/admin -H 'x-admin-key: testadmin' -H "$J" -d '{"id":"20b1:3008","status":"verified","dopMax":128,"name":"XMOS Ref"}')" '"ok":true'
check dac-override-wins "$(dl)" '"20b1:3008":{"status":"verified","dop":"yes","dopMax":128,"reports":3,"problems":0,"name":"XMOS Ref"'
check dac-override-new-id "$(curl -s -X POST $B/v1/dac/admin -H 'x-admin-key: testadmin' -H "$J" -d '{"id":"1234:abcd","status":"nodop","name":"Old DAC"}'; dl)" '"1234:abcd":{"status":"nodop","dop":"no","dopMax":0,"reports":0,"problems":0,"name":"Old DAC"'
A=$(curl -s $B/v1/dac/admin -H 'x-admin-key: testadmin')
check dac-admin "$A" '"20b1:3008":{"status":"verified".*"computed":"nodop".*"no":3'
check dac-admin-notes "$A" '"note":"n1"'
check dac-admin-problems "$A" '"problemCounts":{"dsd_noise":2,"no_sound_rates":0,"clicks":0}'
check dac-admin-no-hash "$(echo "$A" | grep -c -e install -e ip_hash -e 0000000000000001)" '^0$'
check dac-override-clear "$(curl -s -X POST $B/v1/dac/admin -H 'x-admin-key: testadmin' -H "$J" -d '{"id":"20b1:3008","status":null}'; dl)" '"20b1:3008":{"status":"nodop"'
# Network player list (owner 2026-12-02): one row per computer and model, each value votes 2 of 3
prp() { curl -s -X POST $B/v1/player/report -H "$J" -H 'cf-connecting-ip: 10.8.8.8' -d "$1"; }
pl() { curl -s $B/v1/player/list | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin)["players"].get(sys.argv[1]), separators=(",", ":")))' "$1"; }
P='"maker":"Sonos, Inc.","model":"Sonos Five","number":"S24","core":"14.0-beta40"'
check player-bad-install "$(prp "{\"install\":\"x\",$P,\"cap\":48000}")" 'bad install'
check player-no-model "$(prp '{"install":"00000000000000d1","maker":"Sonos","core":"1","cap":48000}')" 'bad name'
check player-bad-rate "$(prp "{\"install\":\"00000000000000d1\",$P,\"cap\":48}")" 'bad rate'
check player-bad-wav "$(prp "{\"install\":\"00000000000000d1\",$P,\"wav\":20}")" 'bad wav'
check player-bad-flac "$(prp "{\"install\":\"00000000000000d1\",$P,\"flac24\":\"maybe\"}")" 'bad flac24'
check player-empty "$(prp "{\"install\":\"00000000000000d1\",$P}")" 'nothing to report'
prp "{\"install\":\"00000000000000d1\",$P,\"cap\":48000,\"played\":48000,\"wav\":16,\"flac24\":\"yes\"}" >/dev/null
check player-one "$(pl 'sonos, inc.|sonos five|s24')" '^{"status":"reported","maker":"Sonos, Inc.","model":"Sonos Five","number":"S24","cap":48000,"played":48000,"wav":16,"flac24":"yes","reports":1,"ok":\[\]}'
prp "{\"install\":\"00000000000000d2\",$P,\"cap\":48000,\"played\":44100,\"wav\":16,\"flac24\":\"yes\"}" >/dev/null
check player-two-verified "$(pl 'sonos, inc.|sonos five|s24')" '"status":"verified".*"cap":48000,"played":48000,"wav":16,"flac24":"yes","reports":2,"ok":\["cap","wav","flac24"\]'
prp "{\"install\":\"00000000000000d1\",$P,\"cap\":48000,\"played\":48000,\"wav\":16,\"flac24\":\"yes\"}" >/dev/null
check player-vote-replaced "$(pl 'sonos, inc.|sonos five|s24')" '"reports":2'
prp "{\"install\":\"00000000000000d3\",$P,\"cap\":96000}" >/dev/null
check player-one-differs "$(pl 'sonos, inc.|sonos five|s24')" '"status":"verified".*"cap":48000'  # 2 of 3
prp "{\"install\":\"00000000000000d4\",$P,\"cap\":96000}" >/dev/null
check player-conflict "$(pl 'sonos, inc.|sonos five|s24')" '"status":"conflict"'  # 2 – 2
prp "{\"install\":\"00000000000000d1\",${P/S24/S1},\"cap\":48000,\"flac24\":\"no\"}" >/dev/null
check player-s1-apart "$(pl 'sonos, inc.|sonos five|s1')" '"status":"reported".*"flac24":"no"'
prp '{"install":"00000000000000d1","maker":"WiiM","model":"WiiM Pro Plus","core":"1","played":192000,"wav":24,"flac24":"yes"}' >/dev/null
prp '{"install":"00000000000000d2","maker":"WiiM","model":"WiiM Pro Plus","core":"1","played":96000,"flac24":"yes"}' >/dev/null
check player-plays-all-verified "$(pl 'wiim|wiim pro plus|')" '"status":"verified".*"cap":0,"played":192000,"wav":24,"flac24":"yes","reports":2,"ok":\["flac24"\]'
check player-dsd-rate-dropped "$(prp '{"install":"00000000000000db","maker":"WiiM","model":"WiiM Pro Plus","core":"1","played":2822400,"flac24":"yes"}'; pl 'wiim|wiim pro plus|')" '"played":192000,.*"reports":3'
# a software renderer (upmpdcli): taken, never listed (owner 2026-12-08)
check player-software-taken "$(prp '{"install":"00000000000000da","maker":"JF Light Industries","model":"UpMPD","number":"1.0","core":"1","cap":88200,"played":48000,"flac24":"yes"}')" '"ok":true'
check player-software-not-listed "$(pl 'jf light industries|upmpd|1.0')$(pl 'jf light industries|upmpd|')" '^nullnull$'
check player-hardware-number-kept "$(pl 'sonos, inc.|sonos five|s1')" '"number":"S1"'
check player-list-cache "$(curl -si $B/v1/player/list | tr A-Z a-z)" 'cache-control: public, max-age=300'
check player-admin-noauth "$(curl -s $B/v1/player/admin)" 'admin only'
PA=$(curl -s $B/v1/player/admin -H 'x-admin-key: testadmin')
check player-admin "$PA" '"recent":\[{"id":"'
check player-admin-no-hash "$(echo "$PA" | grep -c -e install -e ip_hash -e 00000000000000d)" '^0$'
# Android device list (owner 2026-12-02): one row per app install and model, every rate votes 2 of 3
arp() { curl -s -X POST $B/v1/android/report -H "$J" -H 'cf-connecting-ip: 10.7.7.7' -d "$1"; }
al() { curl -s $B/v1/android/list | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin)["devices"].get(sys.argv[1]), separators=(",", ":")))' "$1"; }
D='"maker":"FiiO","model":"M23","android":14,"app":"14.0-beta20","path":"bitperfect"'
check android-bad-install "$(arp "{\"install\":\"x\",$D,\"played\":96000}")" 'bad install'
check android-bad-path "$(arp '{"install":"00000000000000e1","maker":"FiiO","model":"M23","android":14,"app":"1","path":"magic","played":96000}')" 'bad path'
check android-bad-android "$(arp '{"install":"00000000000000e1","maker":"FiiO","model":"M23","android":"14","app":"1","path":"direct","played":96000}')" 'bad android'
check android-bad-dsd "$(arp "{\"install\":\"00000000000000e1\",$D,\"native\":{\"yes\":[44100]}}")" 'bad rates'
check android-yes-and-no "$(arp "{\"install\":\"00000000000000e1\",$D,\"pcm\":{\"yes\":[96000],\"no\":[96000]}}")" 'bad rates'
check android-empty "$(arp "{\"install\":\"00000000000000e1\",$D}")" 'nothing to report'
arp "{\"install\":\"00000000000000e1\",$D,\"played\":192000,\"bits\":24,\"pcm\":{\"yes\":[384000],\"no\":[768000]},\"native\":{\"yes\":[11289600]}}" >/dev/null
check android-one "$(al 'fiio|m23|14')" '^{"status":"reported","maker":"FiiO","model":"M23","android":14,"path":"bitperfect","pathState":"reported","bits":24,"reports":1,"mixer":0,"pcm":{"yes":\[\],"no":\[\],"conflict":\[\],"seen":\[192000,384000\],"heardNo":\[768000\],"top":384000,"verified":false}'
arp "{\"install\":\"00000000000000e2\",$D,\"played\":192000,\"bits\":24,\"native\":{\"yes\":[11289600]},\"dop\":{\"no\":[2822400]}}" >/dev/null
check android-two-verified "$(al 'fiio|m23|14')" '"status":"verified".*"pathState":"verified".*"pcm":{"yes":\[192000\],"no":\[\],"conflict":\[\],"seen":\[192000,384000\],"heardNo":\[768000\],"top":192000,"verified":true},"native":{"yes":\[11289600\]'
check android-one-no-undecided "$(al 'fiio|m23|14')" '"dop":{"yes":\[\],"no":\[\],"conflict":\[\],"seen":\[\],"heardNo":\[2822400\],"top":0'
arp "{\"install\":\"00000000000000e3\",$D,\"native\":{\"no\":[11289600]}}" >/dev/null
check android-native-2-of-3 "$(al 'fiio|m23|14')" '"native":{"yes":\[11289600\]'
arp "{\"install\":\"00000000000000e4\",$D,\"native\":{\"no\":[11289600]}}" >/dev/null
check android-native-conflict "$(al 'fiio|m23|14')" '^{"status":"conflict".*"native":{"yes":\[\],"no":\[\],"conflict":\[11289600\]'
arp '{"install":"00000000000000e1","maker":"FiiO","model":"M23","android":13,"app":"1","path":"direct","played":96000}' >/dev/null
arp '{"install":"00000000000000e5","maker":"samsung","model":"SM-S938B","android":17,"app":"1","path":"device","played":96000,"mixer":48000}' >/dev/null
check android-mixer "$(al 'samsung|sm-s938b|17')" '"mixer":48000'
check android-bad-mixer "$(arp '{"install":"00000000000000e5","maker":"s","model":"m","android":17,"app":"1","path":"device","played":96000,"mixer":5}')" 'bad mixer'
check android-version-apart "$(al 'fiio|m23|13')" '"android":13,"path":"direct"'
check android-list-cache "$(curl -si $B/v1/android/list | tr A-Z a-z)" 'cache-control: public, max-age=300'
check android-admin-noauth "$(curl -s $B/v1/android/admin)" 'admin only'
AA=$(curl -s $B/v1/android/admin -H 'x-admin-key: testadmin')
check android-admin "$AA" '"recent":\[{"id":"fiio|m23|1'
check android-admin-no-hash "$(echo "$AA" | grep -c -e install -e ip_hash -e 00000000000000e)" '^0$'
# a USB DAC on the phone app: DAC Check's list, os android / ios — DoP beside Mac / Windows, Android's USB driver's native DSD beside Linux
dacp() { curl -s -X POST $B/v1/dac/report -H "$J" -H 'cf-connecting-ip: 10.6.6.6' -d "$1"; }
AD='"id":"262a:9302","name":"D18","maker":"iBasso","core":"14.0-beta20","kind":"check","rates":[44100,96000]'
dacp "{\"install\":\"00000000000000f1\",$AD,\"os\":\"android\",\"dsd\":{\"dop\":\"yes\",\"max\":256,\"native\":512}}" >/dev/null
dacp "{\"install\":\"00000000000000f2\",$AD,\"os\":\"ios\",\"dsd\":{\"dop\":\"yes\",\"max\":256}}" >/dev/null
check dac-ios-matched "$(dacp '{"install":"00000000000000f4","name":"D18","maker":"iBasso","os":"ios","core":"1","kind":"check","rates":[],"dsd":{"dop":"yes","max":128}}')" '"ok":true}$'
check dac-ios-unknown "$(dacp '{"install":"00000000000000f4","name":"Nowhere DAC","maker":"X","os":"ios","core":"1","kind":"check","rates":[]}')" '"matched":false'
check dac-ios-id-needed-elsewhere "$(dacp '{"install":"00000000000000f4","name":"D18","os":"mac","core":"1","kind":"check","rates":[]}')" 'bad id'
check dac-phone "$(one 262a:9302)" '^{"status":"verified",.*"mwDsd":256,"linuxDsd":512,"linuxNative":true,"os":{"mac":0,"windows":0,"linux":0,"android":1,"ios":2}'
for i in $(seq 1 20); do DR=$(dac "{\"install\":\"00000000000001$(printf %02x $i)\",\"id\":\"aaaa:bbbb\",\"name\":\"r\",\"os\":\"windows\",\"core\":\"1\",\"kind\":\"check\",\"rates\":[]}"); done
check dac-rate-limit "$DR" 'too many'
# Share cards (owner 2026-12-04): multipart upload → R2 + D1, landing page with og:image, reports, owner / admin delete
png() { python3 -c 'import sys,zlib,struct
w,h=int(sys.argv[2]),int(sys.argv[3]); ch=lambda t,d: struct.pack(">I",len(d))+t+d+struct.pack(">I",zlib.crc32(t+d))
open(sys.argv[1],"wb").write(b"\x89PNG\r\n\x1a\n"+ch(b"IHDR",struct.pack(">IIBBBBB",w,h,8,2,0,0,0))+ch(b"IDAT",zlib.compress(b"".join(b"\x00"+b"\x80\x40\x20"*w for _ in range(h))))+ch(b"IEND",b""))' "$@"; }
png /tmp/share-card.png 108 192 && sips -s format jpeg /tmp/share-card.png --out /tmp/share-card.jpg >/dev/null
png /tmp/share-og.png 120 63 && sips -s format jpeg /tmp/share-og.png --out /tmp/share-og.jpg >/dev/null
# up <card file> <og file> [title] [lang] [ip]
up() { curl -s -X POST $B/v1/cards -H "cf-connecting-ip: ${5:-10.5.5.5}" -F "card=@$1;type=image/jpeg" -F "og=@$2;type=image/jpeg" \
  --form-string "title=${3-Quiet <b>Hours</b> · \"Lena\" & Arvo}" --form-string 'text=FLAC 24-bit / 96 kHz · Mac mini → RME ADI-2 DAC → HD 650' --form-string "lang=${4:-th}"; }
check card-preflight "$(curl -si -X OPTIONS $B/v1/cards/ABCDEFGH | tr A-Z a-z)" 'access-control-allow-methods: post, delete'
check card-preflight-headers "$(curl -si -X OPTIONS $B/v1/cards | tr A-Z a-z)" 'access-control-allow-headers: authorization, content-type'
check card-not-jpeg "$(up /tmp/share-card.png /tmp/share-og.jpg)" 'card must be a JPEG'
check card-og-not-jpeg "$(up /tmp/share-card.jpg /tmp/share-card.png)" 'og must be a JPEG'
check card-no-og "$(curl -s -X POST $B/v1/cards -F 'card=@/tmp/share-card.jpg' -F 'title=x')" 'og required'
check card-no-title "$(up /tmp/share-card.jpg /tmp/share-og.jpg '')" 'title required'
check card-bad-lang "$(up /tmp/share-card.jpg /tmp/share-og.jpg x klingon)" 'bad lang'
CR=$(up /tmp/share-card.jpg /tmp/share-og.jpg)
check card-upload "$CR" '"url":"https://share.anantarultimate.com/c/[A-Z2-9]\{8\}"'
CID=$(echo "$CR" | sed -E 's/.*"id":"([A-Z0-9]+)".*/\1/'); CTOK=$(echo "$CR" | sed -E 's/.*"token":"([a-f0-9]+)".*/\1/')
check card-token "$CTOK" '^[0-9a-f]\{32\}$'
check card-upload-cors "$(curl -si -X POST $B/v1/cards -F 'title=x' | tr A-Z a-z)" 'access-control-allow-origin: \*'
PG=$(curl -s $B/c/$CID)
check card-og-image "$PG" "<meta property=\"og:image\" content=\"https://share.anantarultimate.com/c/$CID/og.jpg\">"
check card-twitter "$PG" 'name="twitter:card" content="summary_large_image"'
check card-og-title "$PG" 'og:title" content="Quiet &#60;b&#62;Hours&#60;/b&#62; · &#34;Lena&#34; &#38; Arvo — แชร์จาก Infinity Core"'
check card-escaped "$(echo "$PG" | grep -c '<b>')" '^0$'
check card-lang "$PG" '<html lang="th">'
check card-height "$PG" 'width="1080" height="1920"'
check card-privacy-link "$PG" 'privacy.html?lang=th#cards'
check card-page-cache "$(curl -s -D - -o /dev/null $B/c/$CID | tr A-Z a-z)" 'cache-control: public, max-age=300'
check card-jpg-type "$(curl -s -D - -o /dev/null $B/c/$CID/card.jpg | tr A-Z a-z)" 'content-type: image/jpeg'
check card-jpg-same "$(curl -s $B/c/$CID/card.jpg | cmp - /tmp/share-card.jpg && echo same)" 'same'
check card-og-same "$(curl -s $B/c/$CID/og.jpg | cmp - /tmp/share-og.jpg && echo same)" 'same'
check card-missing-page "$(curl -si $B/c/ZZZZZZZZ)" 'HTTP/1.1 404'
check card-missing-words "$(curl -s $B/c/ZZZZZZZZ)" 'This card is no longer here'
check card-admin-noauth "$(curl -s $B/v1/cards/admin)" 'admin only'
rep() { curl -s -X POST $B/v1/cards/$CID/report -H "cf-connecting-ip: $1"; }
rep 10.4.4.1 >/dev/null
check card-report "$(rep 10.4.4.1)" '"ok":true'
check card-report-once-per-ip "$(curl -s $B/v1/cards/admin -H 'x-admin-key: testadmin')" "\"id\":\"$CID\",\"title\":\"Quiet <b>Hours</b> · \\\\\"Lena\\\\\" & Arvo\",\"reports\":1"
rep 10.4.4.2 >/dev/null
check card-two-reports-shown "$(curl -si $B/c/$CID)" 'HTTP/1.1 200'
rep 10.4.4.3 >/dev/null
check card-hidden "$(curl -si $B/c/$CID)" 'HTTP/1.1 404'
check card-hidden-jpg "$(curl -si $B/c/$CID/card.jpg)" 'HTTP/1.1 404'
check card-hidden-lang "$(curl -s $B/c/$CID)" 'การ์ดนี้ไม่อยู่แล้ว'
check card-report-hidden "$(rep 10.4.4.4)" 'not found'
check card-admin-list "$(curl -s $B/v1/cards/admin -H 'x-admin-key: testadmin')" '"reports":3'
check card-clear-noauth "$(curl -s -X POST $B/v1/cards/$CID/clear)" 'admin only'
check card-clear "$(curl -s -X POST $B/v1/cards/$CID/clear -H 'x-admin-key: testadmin'; curl -si $B/c/$CID/og.jpg)" 'HTTP/1.1 200'
r2size() { rm -f /tmp/share-r2.jpg; wrangler r2 object get infinity-share-cards/c/$1/$2.jpg --local --file /tmp/share-r2.jpg >/dev/null 2>&1; [ -f /tmp/share-r2.jpg ] && wc -c </tmp/share-r2.jpg | tr -d ' ' || echo 0; }
check card-r2-stored "$(r2size $CID card)" "^$(wc -c </tmp/share-card.jpg | tr -d ' ')$"
check card-not-owner "$(curl -s -X DELETE $B/v1/cards/$CID -H 'authorization: Bearer deadbeef')" 'not owner'
check card-no-token "$(curl -s -X DELETE $B/v1/cards/$CID)" 'missing token'
check card-owner-del "$(curl -s -X DELETE $B/v1/cards/$CID -H "authorization: Bearer $CTOK")" '"ok":true'
check card-gone "$(curl -si $B/c/$CID/card.jpg)" 'HTTP/1.1 404'
check card-r2-gone "$(r2size $CID card)" '^0$'
A2=$(up /tmp/share-card.jpg /tmp/share-og.jpg 'Admin test' en | sed -E 's/.*"id":"([A-Z0-9]+)".*/\1/')
check card-admin-del "$(curl -s -X DELETE $B/v1/cards/$A2 -H 'x-admin-key: testadmin'; curl -si $B/c/$A2)" 'HTTP/1.1 404'
# 120 days: the hourly cron deletes the row and both pictures
E2=$(up /tmp/share-card.jpg /tmp/share-og.jpg 'Old card' en | sed -E 's/.*"id":"([A-Z0-9]+)".*/\1/')
wrangler d1 execute infinity-share --local --command "UPDATE cards SET created = created - 121 * 86400000 WHERE id = '$E2'" >/dev/null
check card-expired-page "$(curl -si $B/c/$E2)" 'HTTP/1.1 404'
curl -s "$B/__scheduled?cron=0+*+*+*+*" >/dev/null
check card-expired-row "$(wrangler d1 execute infinity-share --local --json --command "SELECT COUNT(*) AS n FROM cards WHERE id = '$E2'" 2>/dev/null)" '"n": 0'
check card-expired-r2 "$(r2size $E2 og)" '^0$'
check card-ip-purged "$(wrangler d1 execute infinity-share --local --json --command "UPDATE cards SET created = created - 7200000; SELECT COUNT(*) AS n FROM cards WHERE ip_hash != ''" >/dev/null; curl -s "$B/__scheduled?cron=0+*+*+*+*" >/dev/null; wrangler d1 execute infinity-share --local --json --command "SELECT COUNT(*) AS n FROM cards WHERE ip_hash != ''" 2>/dev/null)" '"n": 0'
exit $fail
