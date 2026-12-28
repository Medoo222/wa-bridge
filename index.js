import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import { createClient } from 'redis'
import {
  makeWASocket, useMultiFileAuthState, DisconnectReason,
  Browsers, fetchLatestBaileysVersion, jidNormalizedUser
} from 'baileys'

const PORT = Number(process.env.PORT || 3000)
const PHONE = (process.env.PHONE || '').replace(/\D/g, '')
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''
const REDIS_URL = process.env.REDIS_URL || ''
const AUTH_DIR = process.env.AUTH_DIR || '/tmp/wa-auth'
const AUTH_KEY = 'wa-bridge:auth'
const SELF_CHAT_REPLY = process.env.SELF_CHAT_REPLY !== 'false'
const REPLY_TEXT = process.env.REPLY_TEXT || 'المساعد متصل ✅ — وصلت رسالتك.'

const logger = pino({ level: 'silent' })
const sentIds = new Set()
const st = {
  connection: 'starting', qrSeen: false, registered: false, user: null,
  lastCode: null, codeAt: null, pairRequests: 0, lastError: null,
  startedAt: new Date().toISOString(), msgsSeen: 0, repliesSent: 0, storeReady: false
}

function log(...a) {
  console.log(new Date().toISOString(), ...a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))))
}

let redis = null
async function initStore() {
  if (!REDIS_URL) return
  try {
    redis = createClient({ url: REDIS_URL })
    redis.on('error', e => log('REDIS_ERROR', e.message))
    await redis.connect()
    st.storeReady = true
    log('REDIS_CONNECTED')
  } catch (e) { log('REDIS_CONNECT_FAILED', e.message); redis = null }
}

function listAuthFiles() {
  try { return fs.readdirSync(AUTH_DIR).filter(f => f.endsWith('.json')) } catch { return [] }
}

async function restoreAuth() {
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  if (!redis) return
  try {
    const all = await redis.hGetAll(AUTH_KEY)
    const names = Object.keys(all || {})
    for (const n of names) fs.writeFileSync(path.join(AUTH_DIR, n), all[n])
    log('AUTH_RESTORED', { files: names.length, hasCreds: names.includes('creds.json') })
  } catch (e) { log('AUTH_RESTORE_FAILED', e.message) }
}

let saveTimer = null
function scheduleAuthSave() {
  if (!redis || saveTimer) return
  saveTimer = setTimeout(async () => {
    saveTimer = null
    try {
      const files = listAuthFiles()
      if (!files.length) return
      const payload = {}
      for (const f of files) payload[f] = fs.readFileSync(path.join(AUTH_DIR, f), 'utf8')
      await redis.hSet(AUTH_KEY, payload)
      log('AUTH_SAVED', { files: files.length })
    } catch (e) { log('AUTH_SAVE_FAILED', e.message) }
  }, 1500)
}

let sock = null
let qrWaiters = []
function notifyQr() { const w = qrWaiters; qrWaiters = []; w.forEach(f => f()) }
function waitForQr(ms) {
  if (st.qrSeen) return Promise.resolve(true)
  return new Promise(res => {
    const t = setTimeout(() => res(false), ms)
    qrWaiters.push(() => { clearTimeout(t); res(true) })
  })
}

async function requestCode() {
  if (!sock) await startSocket()
  const ok = await waitForQr(45000)
  if (!ok) throw new Error('socket did not reach QR state in time')
  if (sock.authState.creds.registered) return { alreadyLinked: true, user: st.user }
  st.pairRequests++
  const code = await sock.requestPairingCode(PHONE)
  st.lastCode = code
  st.codeAt = new Date().toISOString()
  log('PAIRING_CODE_REQUESTED', { attempt: st.pairRequests })
  return { code, phone: PHONE, at: st.codeAt }
}

async function startSocket() {
  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  let version = [2, 3000, 0]
  try { version = (await fetchLatestBaileysVersion()).version } catch (e) { log('VERSION_FETCH_FAILED', e.message) }
  sock = makeWASocket({
    version, logger, auth: authState,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined
  })
  sock.ev.on('creds.update', () => { saveCreds(); scheduleAuthSave() })
  sock.ev.on('connection.update', (u) => {
    const { connection, lastDisconnect, qr } = u
    if (qr) { st.qrSeen = true; st.connection = 'awaiting_auth'; log('QR_AVAILABLE'); notifyQr() }
    if (connection === 'open') {
      st.connection = 'open'; st.registered = true; st.user = sock.user?.id || null
      log('CONNECTED', { user: st.user }); scheduleAuthSave()
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      st.connection = 'closed'; st.lastError = { code, msg: lastDisconnect?.error?.message || '' }
      log('CONNECTION_CLOSED', st.lastError)
      if (code === DisconnectReason.loggedOut) { log('LOGGED_OUT_STOP'); return }
      setTimeout(() => startSocket().catch(e => log('RESTART_FAILED', e.message)), 3000)
    }
  })
  sock.ev.on('messages.upsert', async (ev) => {
    for (const m of ev.messages || []) {
      try {
        st.msgsSeen++
        const jid = m.key?.remoteJid || ''
        const selfJid = jidNormalizedUser(sock.user?.id || '')
        const isSelfChat = !!selfJid && jidNormalizedUser(jid) === selfJid
        const msg = m.message || {}
        const text = msg.conversation || msg.extendedTextMessage?.text || ''
        log('MSG', { type: ev.type, fromMe: !!m.key?.fromMe, selfChat: isSelfChat, len: text.length })
        if (!SELF_CHAT_REPLY || !isSelfChat) continue
        if (sentIds.has(m.key?.id) || text === REPLY_TEXT || !text) continue
        const sent = await sock.sendMessage(jid, { text: REPLY_TEXT })
        if (sent?.key?.id) sentIds.add(sent.key.id)
        st.repliesSent++
        log('REPLY_SENT_SELF_CHAT')
      } catch (e) { log('MSG_HANDLER_ERROR', e.message) }
    }
  })
}

const server = http.createServer(async (req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)) }
  try {
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/health') return json(200, { ok: true, connection: st.connection, registered: st.registered, storeReady: st.storeReady })
    const auth = (req.headers['authorization'] || '').replace('Bearer ', '')
    if (!ADMIN_TOKEN || auth !== ADMIN_TOKEN) return json(401, { error: 'unauthorized' })
    if (url.pathname === '/status') return json(200, st)
    if (url.pathname === '/pair' && req.method === 'POST') return json(200, await requestCode())
    if (url.pathname === '/restart' && req.method === 'POST') {
      try { sock?.end?.(undefined) } catch {}
      sock = null; st.qrSeen = false
      await startSocket()
      return json(200, { restarted: true })
    }
    return json(404, { error: 'not found' })
  } catch (e) { log('HTTP_ERROR', e.message); return json(500, { error: e.message }) }
})

server.listen(PORT, '0.0.0.0', () => log('SERVER_LISTENING', { port: PORT, phone: PHONE ? 'set' : 'missing' }))

;(async () => {
  await initStore()
  await restoreAuth()
  await startSocket()
})().catch(e => log('START_FAILED', e.message))
