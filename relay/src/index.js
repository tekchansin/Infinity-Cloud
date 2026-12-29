// Remote access (owner 2026-11-07, MusicApp/docs/WEB_REMOTE_PLAN.md): player.anantarultimate.com — an iPad or a phone opens
// it and controls Infinity on a computer, at home or away. Two parts:
//   - the web app: InfinityDesktop's UI as static assets (deploy.sh copies ui/dist)
//   - a room per computer (Durable Object Room): the computer's Infinity Core keeps a WebSocket open to it (outbound: no
//     port forwarding, no certificate on the computer), each paired device's page opens its own, and the room passes
//     messages between them. What passes is sealed end to end between the device and the computer
//     (InfinityDesktop ui/shared/remote-crypto.ts): the room routes it and cannot read it.
// The room keeps: the SHA-256 of the computer's key, and the SHA-256s of the paired devices' tokens (the computer sends the
// list; a page whose token leaves it is closed at once). Nothing of the library or the music.
// Protocol (InfinityDesktop core/remote.cpp ⇄ ui/shared/remote.svelte.ts):
//   page → computer   text {t:'hi', dev, kid, nb} · {t:'x', c}   the room adds s (which page) and passes it on
//   computer → page   text {t:'hi'|'no', s, …} · binary [u32 n][JSON {s}][sealed]
//   computer → room   text {t:'allow', h: [token SHA-256 hex]}
//   room → page       text {t:'core', on}           room → computer  text {t:'peers', n} · {t:'gone', s}
// AI assistants (owner 2026-12-29, MusicApp/docs/MCP.md): an AI app's connector posts MCP messages to
// https://mcp.anantarultimate.com/<id> — id = base64url of the room (16 bytes) + that assistant's secret (16 bytes), made
// by the computer. Such an app's cloud speaks plain https, so unlike a page's traffic these messages are NOT sealed: the
// room passes each one to the computer and its answer back, reads only the JSON-RPC id (to answer "not online" in the
// app's own words), keeps nothing and logs nothing. It keeps the SHA-256s of the secrets the computer allows.
//   computer → room   text {t:'mcp', h: [secret SHA-256 hex]} · {t:'m', i, st, b}   (the answer to request i)
//   room → computer   text {t:'m', i, k: the secret's SHA-256, b: the posted body}
import { DurableObject } from 'cloudflare:workers'

const ROOM = /^[0-9a-f]{32}$/   // 128-bit, made by the computer
const KEY = /^[0-9a-f]{64}$/    // the computer's 256-bit key · a device's token
const MAX_PAGES = 8
const MCP_ID = /^[A-Za-z0-9_-]{43}$/
const MCP_MAX = 256 << 10  // one MCP message from an AI app
const MCP_WAIT = 45000     // the computer answers within this, or the app is told it did not

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    // an AI app: mcp.<domain>/<id>, or /mcp/<id> on any host (`wrangler dev` has one host)
    const mcp = url.hostname.startsWith('mcp.') ? url.pathname.slice(1) : url.pathname.startsWith('/mcp/') ? url.pathname.slice(5) : null
    if (mcp !== null) return mcpRequest(req, env, mcp)
    if (url.pathname.endsWith('/')) return env.ASSETS.fetch(new Request(new URL(url.pathname + 'index.html', url), req))  // / and /m/
    // SOURCE_SHA256 = shasum -a 256 src/index.js at deploy (deploy.sh): the published copy hashes the same
    if (url.pathname === '/v1/health') return Response.json({ ok: true, source: env.SOURCE_SHA256 ?? null })
    if (url.pathname !== '/v1/core' && url.pathname !== '/v1/client') return new Response('Not found', { status: 404 })
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('WebSocket only', { status: 426 })
    const room = url.searchParams.get('room') ?? ''
    if (!ROOM.test(room)) return new Response('Bad room', { status: 400 })
    return env.ROOM.get(env.ROOM.idFromName(room)).fetch(req)
  },
}

// One MCP message (Streamable HTTP: POST → one JSON answer). No stream to open (GET → 405), nothing for a web page
// (an Origin header → 403, no CORS). The id says which room and carries the secret; the room checks it.
async function mcpRequest(req, env, id) {
  if (!MCP_ID.test(id)) return new Response('Not found', { status: 404 })
  if (req.method !== 'POST') return new Response('POST only', { status: 405, headers: { Allow: 'POST' } })
  if (req.headers.get('Origin')) return new Response('Not from a web page', { status: 403 })
  if (Number(req.headers.get('Content-Length') ?? 0) > MCP_MAX) return new Response('Too large', { status: 413 })
  let raw
  try { raw = Uint8Array.from(atob(id.replace(/-/g, '+').replace(/_/g, '/') + '='), (c) => c.charCodeAt(0)) } catch { raw = [] }
  if (raw.length !== 32) return new Response('Not found', { status: 404 })
  // the body is passed on unread: the room reads it only once the secret is one it knows, and never past MCP_MAX
  return env.ROOM.get(env.ROOM.idFromName(hex(raw.slice(0, 16)))).fetch(new Request('https://room/v1/mcp', { method: 'POST', headers: { 'X-Mcp-Secret': hex(raw.slice(16)) }, body: req.body }))
}
// a request's text, read piece by piece: null once it is past max (a length the sender did not say cannot be trusted)
async function readCapped(req, max) {
  if (!req.body) return ''
  const reader = req.body.getReader(), parts = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.byteLength
    if (n > max) { try { await reader.cancel() } catch {} return null }
    parts.push(value)
  }
  const all = new Uint8Array(n)
  let at = 0
  for (const p of parts) { all.set(p, at); at += p.byteLength }
  return new TextDecoder().decode(all)
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
function same(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b)
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y)
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    // keep-alives ("ping" every 30 s from both ends) are answered without waking the room: an idle room costs nothing
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
    this.waits = new Map()  // MCP requests the computer is answering: i → resolve (in memory: an open request keeps the room awake)
  }

  pages(except) { return this.ctx.getWebSockets('c').filter((w) => w !== except) }
  cores(except) { return this.ctx.getWebSockets('core').filter((w) => w !== except) }
  toPages(m, except) { for (const w of this.pages(except)) try { w.send(JSON.stringify(m)) } catch {} }
  toCore(m) { for (const w of this.cores()) try { w.send(JSON.stringify(m)) } catch {} }

  // an AI app's message: its secret must be one the computer allows; then to the computer and its answer back
  async mcp(req) {
    const k = await sha256(req.headers.get('X-Mcp-Secret') ?? '')
    if (!((await this.ctx.storage.get('mcp')) ?? []).some((h) => same(h, k))) return new Response('Not found', { status: 404 })
    const body = await readCapped(req, MCP_MAX)
    if (body === null) return new Response('Too large', { status: 413 })
    let id
    try { const j = JSON.parse(body); if (j && !Array.isArray(j)) id = j.id } catch {}
    // said as a JSON-RPC error when the message was a request, so the AI app can tell its person in words
    const off = (message) => id === undefined || id === null ? new Response(message, { status: 503 }) : Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message } })
    if (!this.cores().length) return off('Infinity Core is not online. The computer it runs on may be off or asleep.')
    const i = crypto.randomUUID()
    let timer
    const answer = new Promise((resolve) => {
      this.waits.set(i, resolve)
      timer = setTimeout(() => { if (this.waits.delete(i)) resolve(null) }, MCP_WAIT)
    })
    this.toCore({ t: 'm', i, k, b: body })
    const a = await answer
    clearTimeout(timer)  // answered: nothing keeps the room awake for the rest of the wait
    if (!a) return off('Infinity Core did not answer in time.')
    const st = Number.isInteger(a.st) && a.st >= 200 && a.st <= 599 ? a.st : 502
    return typeof a.b === 'string' && a.b ? new Response(a.b, { status: st, headers: { 'Content-Type': 'application/json' } }) : new Response(null, { status: st === 200 ? 202 : st })
  }

  async fetch(req) {
    if (new URL(req.url).pathname === '/v1/mcp') return this.mcp(req)
    const core = new URL(req.url).pathname === '/v1/core'
    if (core) {
      const key = req.headers.get('X-Room-Key') ?? ''
      if (!KEY.test(key)) return new Response('No key', { status: 401 })
      const hash = await sha256(key)
      const known = await this.ctx.storage.get('keyHash')
      if (!known) await this.ctx.storage.put('keyHash', hash)  // the computer that made the room
      else if (!same(known, hash)) return new Response('Wrong key', { status: 403 })
      const [client, server] = Object.values(new WebSocketPair())
      for (const w of this.cores()) try { w.close(4000, 'replaced') } catch {}  // the newest connection of the computer wins
      this.ctx.acceptWebSocket(server, ['core'])
      server.send(JSON.stringify({ t: 'peers', n: this.pages().length }))
      this.toPages({ t: 'core', on: true })
      return new Response(null, { status: 101, webSocket: client })
    }
    // a page: its device's token, offered as a subprotocol (a browser cannot set headers on a WebSocket)
    const offered = (req.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map((s) => s.trim())
    const token = (offered.find((p) => p.startsWith('k.')) ?? '').slice(2)
    if (!KEY.test(token)) return new Response('No token', { status: 401 })
    const th = await sha256(token)
    const allow = (await this.ctx.storage.get('allow')) ?? []
    if (!allow.some((h) => same(h, th))) {  // opened and closed with a reason: a refused upgrade tells a page nothing
      const [client, server] = Object.values(new WebSocketPair())
      server.accept()
      server.close(4003, 'not paired')
      return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'infinity.v1' } })
    }
    if (this.pages().length >= MAX_PAGES) return new Response('Too many open', { status: 429 })
    const [client, server] = Object.values(new WebSocketPair())
    const s = crypto.randomUUID().slice(0, 8)
    this.ctx.acceptWebSocket(server, ['c', 'c:' + s])
    server.serializeAttachment({ s, th })
    server.send(JSON.stringify({ t: 'core', on: this.cores().length > 0 }))
    this.toCore({ t: 'peers', n: this.pages().length })
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'infinity.v1' } })
  }

  async webSocketMessage(ws, msg) {
    if (this.ctx.getTags(ws).includes('core')) {
      let s
      try {
        if (typeof msg === 'string') {
          const m = JSON.parse(msg)
          if (m.t === 'allow' && Array.isArray(m.h)) {  // the paired devices now: the others' pages close
            const h = m.h.filter((x) => typeof x === 'string' && KEY.test(x)).slice(0, 1000)
            await this.ctx.storage.put('allow', h)
            for (const w of this.pages()) if (!h.includes(w.deserializeAttachment().th)) try { w.close(4003, 'not paired') } catch {}
            return
          }
          if (m.t === 'mcp' && Array.isArray(m.h)) {  // the AI assistants' secrets the computer allows now (their SHA-256)
            await this.ctx.storage.put('mcp', m.h.filter((x) => typeof x === 'string' && KEY.test(x)).slice(0, 64))
            return
          }
          if (m.t === 'm') {  // its answer to an AI app's message
            const done = this.waits.get(m.i)
            if (done) { this.waits.delete(m.i); done(m) }
            return
          }
          s = m.s
        } else {
          const n = new DataView(msg).getUint32(0)
          s = JSON.parse(new TextDecoder().decode(new Uint8Array(msg, 4, n))).s
        }
      } catch { return }
      if (typeof s === 'string') for (const w of this.ctx.getWebSockets('c:' + s)) try { w.send(msg) } catch {}
      return
    }
    if (typeof msg !== 'string' || msg.length > 1 << 20) return
    let m
    try { m = JSON.parse(msg) } catch { return }
    if (m.t !== 'hi' && m.t !== 'x') return
    m.s = ws.deserializeAttachment().s
    if (!this.cores().length) { ws.send(JSON.stringify({ t: 'core', on: false })); return }
    this.toCore(m)
  }

  webSocketClose(ws, code) {
    const core = this.ctx.getTags(ws).includes('core')
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code) } catch {}
    if (core) this.toPages({ t: 'core', on: this.cores(ws).length > 0 }, ws)
    else {
      this.toCore({ t: 'gone', s: ws.deserializeAttachment().s })
      this.toCore({ t: 'peers', n: this.pages(ws).length })
    }
  }

  webSocketError(ws) { this.webSocketClose(ws, 1011) }
}
