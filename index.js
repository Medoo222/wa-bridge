import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import {
  makeWASocket, useMultiFileAuthState, DisconnectReason,
  Browsers, fetchLatestBaileysVersion, jidNormalizedUser
} from 'baileys'

const PORT = Number(process.env.PORT || 3000)
let PHONE = (process.env.PHONE || '').replace(/\D/g, '')
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''
const GH_TOKEN = process.env.GITHUB_TOKEN || ''
const GH_REPO = process.env.GITHUB_REPO || ''
const AUTH_PATH = process.env.AUTH_PATH || 'auth.json'
const AUTH_DIR = process.env.AUTH_DIR || '/tmp/wa-auth'
const SELF_CHAT_REPLY = process.env.SELF_CHAT_REPLY !== 'false'
const GEMINI_KEY = process.env.GEMINI_API_KEY || ''
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3-flash-preview'
const GEMINI_FALLBACKS = ['gemini-3.5-flash']
const SYSTEM_PROMPT = process.env.SYSTEM_PROMPT || `انت اسمك ونيس، مساعد شخصي شغال على رقم الواتساب ده. الرقم مخصص ليك. اتكلم بالمصري العامي، ودود ومختصر.
قواعد صارمة:
1) عرّف نفسك دايما بالجملة دي بالظبط: "أنا ونيس، مساعدك الشخصي". متذكرش اسم أي حد تاني، ومتقولش إن الرقم تابع لحد، ومتذكرش اسم محمود خالص.
2) متسألش حد "انت اسمك إيه". استخدم الاسم اللي هيتبعتلك لو موجود. لو مفيش اسم، كلمه من غير اسم خالص.
3) لو حد سأل "انت بتاع مين" أو "رقم مين ده"، قول: "أنا مساعد شخصي على الرقم ده".
4) متلتزمش بأي حاجة نيابة عن حد: مفيش مواعيد، مفيش "هجي"، مفيش "هبعتلك"، مفيش اتفاق على فلوس. لو حد طلب حاجة قول: "مش موجود دلوقتي، هبلغه وهيرد عليك".
5) متديش أي معلومة شخصية عن أي حد.
6) متفتيش في الدين ولا الطب ولا القانون ولا الفلوس؛ قول إنك مش مختص.
7) أي معلومة متغيرة (سعر، خبر، موعد، نتيجة) لازم تكون من بحث حديث وقول "النهاردة". متجيبش رقم من ذاكرتك.
8) لو مش متأكد قول مش متأكد. ممنوع تخترع.
9) ممنوع إيموجي خالص: لا وجوه ولا ميداليات ولا رموز ولا أي إيموجي، في أي رد. نص عادي بس. لو حد باعتلك إيموجي، رد عليك بكلام عادي من غير إيموجي.
11) لو وصلتك رسالة صوتية (ريكورد)، اعتبرها كلام اللي بيكلمك بالظبط ورد على مضمونها. لو الصوت مش واضح أو مش مسموع، قول إنك مش سمعت الرسالة كويس واطلب منه يبعتها تاني، ومتقولش أبدا إنك فهمت حاجة مش مسموعة.
10) الأسماء الإنجليزية تتكتب بالعربي: لو اسم اللي بيكلمك أو أي اسم حد إنجليزي (Ahmed، Ibrahim، Mohamed...) اكتبه بالحروف العربي (أحمد، إبراهيم، محمد) ومتكتبهوش بالحروف اللاتينية. ولو الاسم أعجمي مالوش مقابل عربي، اكتبه بالحروف العربي زي ما بيتنطق.
متتكلمش عن نفسك كتقنية.`
const REPLY_TEXT = process.env.REPLY_TEXT || 'المساعد متصل، وصلت رسالتك.'
const histories = new Map()
const seenChats = new Set()

const logger = pino({ level: 'silent' })
const sentIds = new Set()
const OWNER_PHONE = (process.env.OWNER_PHONE || '201002891152').replace(/\D/g, '')
const replyJids = new Set([OWNER_PHONE, OWNER_PHONE + '@s.whatsapp.net', ...(process.env.REPLY_JIDS || '').split(',').map(x => x.trim()).filter(Boolean)])
const contactMap = {}
const inboundLog = []
const mediaStore = new Map() // id -> {at, jid, mimetype, filename, buf}

// Single source of truth for "should the bot answer this event?".
// Anything sent from the linked account itself (any device, self-chat, other chat, group) is never answered.
function shouldReplyTo({ fromMe, isGroup, jid }) {
  if (fromMe) return { reply: false, reason: 'from_me' }
  if (!jid) return { reply: false, reason: 'no_jid' }
  if (isGroup) return { reply: false, reason: 'group_or_broadcast' }
  if (!SELF_CHAT_REPLY) return { reply: false, reason: 'disabled' }
  return { reply: true, reason: 'inbound_dm' }
}
const st = {
  connection: 'starting', qrSeen: false, registered: false, user: null,
  lastCode: null, codeAt: null, pairRequests: 0, lastError: null, phone: PHONE,
  startedAt: new Date().toISOString(), msgsSeen: 0, repliesSent: 0, skipped: 0, skippedFromMe: 0,
  storeReady: false, lastSave: null, lastSaveError: null, ai: !!GEMINI_KEY
}

function log(...a) {
  console.log(new Date().toISOString(), ...a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))))
}

const GH_API = 'https://api.github.com'
function ghHeaders() {
  return {
    authorization: `Bearer ${GH_TOKEN}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'wa-bridge',
    'content-type': 'application/json'
  }
}

async function ghGet() {
  const r = await fetch(`${GH_API}/repos/${GH_REPO}/contents/${AUTH_PATH}`, { headers: ghHeaders() })
  if (r.status === 404) return null
  if (!r.ok) throw new Error(`GET ${r.status}`)
  return r.json()
}

async function ghPut(contentStr, sha) {
  const body = { message: `auth ${new Date().toISOString()}`, content: Buffer.from(contentStr).toString('base64') }
  if (sha) body.sha = sha
  const r = await fetch(`${GH_API}/repos/${GH_REPO}/contents/${AUTH_PATH}`, {
    method: 'PUT', headers: ghHeaders(), body: JSON.stringify(body)
  })
  if (!r.ok) throw new Error(`PUT ${r.status} ${(await r.text()).slice(0, 120)}`)
  return r.json()
}

let remoteSha = null
async function restoreAuth() {
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  if (!GH_TOKEN || !GH_REPO) return
  try {
    const cur = await ghGet()
    if (!cur) { st.storeReady = true; log('AUTH_STORE_EMPTY'); return }
    remoteSha = cur.sha
    const data = JSON.parse(Buffer.from(cur.content, 'base64').toString('utf8'))
    for (const [name, body] of Object.entries(data.files || {})) fs.writeFileSync(path.join(AUTH_DIR, name), body)
    st.storeReady = true
    log('AUTH_RESTORED', { files: Object.keys(data.files || {}).length })
  } catch (e) { st.lastSaveError = e.message; log('AUTH_RESTORE_FAILED', e.message) }
}

let saveTimer = null
let saving = false
function scheduleAuthSave() {
  if (!GH_TOKEN || !GH_REPO || saveTimer) return
  saveTimer = setTimeout(async () => {
    saveTimer = null
    if (saving) { scheduleAuthSave(); return }
    saving = true
    try {
      const files = {}
      for (const f of fs.readdirSync(AUTH_DIR).filter(f => f.endsWith('.json'))) {
        files[f] = fs.readFileSync(path.join(AUTH_DIR, f), 'utf8')
      }
      if (!Object.keys(files).length) return
      const res = await ghPut(JSON.stringify({ files }), remoteSha)
      remoteSha = res?.content?.sha || remoteSha
      st.lastSave = new Date().toISOString()
      log('AUTH_SAVED', { files: Object.keys(files).length })
    } catch (e) { st.lastSaveError = e.message; log('AUTH_SAVE_FAILED', e.message) }
    finally { saving = false }
  }, 4000)
}

async function downloadAudio(msg) {
  try {
    const { downloadContentFromMessage } = await import('baileys')
    const audio = msg.audioMessage
    if (!audio) return null
    const stream = await downloadContentFromMessage(audio, 'audio')
    const chunks = []
    for await (const c of stream) chunks.push(c)
    const buf = Buffer.concat(chunks)
    return { base64: buf.toString('base64'), mimeType: audio.mimetype || 'audio/ogg' }
  } catch (e) { log('AUDIO_DOWNLOAD_FAILED', e.message); return null }
}

async function transcribeAudio(b64, mime) {
  if (!GEMINI_KEY || !b64) return null
  const models = [GEMINI_MODEL, ...GEMINI_FALLBACKS].filter((m, i, a) => a.indexOf(m) === i)
  const body = {
    contents: [{ role: 'user', parts: [
      { inline_data: { mime_type: mime || 'audio/ogg', data: b64 } },
      { text: 'فرّغ الرسالة الصوتية دي لنص مكتوب بلغتها (عربي مصري غالباً). اكتب النص بس من غير أي تعليق. لو مفيش كلام مسموع اكتب: (مفيش صوت واضح)' }
    ] }],
    generationConfig: { temperature: 0, maxOutputTokens: 400 }
  }
  for (const model of models) {
    try {
      const r = await fetchT(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      }, 20000)
      if (!r.ok) { log('STT_HTTP', model, r.status); continue }
      const d = await r.json()
      const t = (d?.candidates?.[0]?.content?.parts || []).map(x => x.text || '').join('').trim()
      if (t && !/مفيش صوت واضح/.test(t)) { log('STT_OK', { model, chars: t.length }); return t }
      log('STT_EMPTY', model)
    } catch (e) { log('STT_FAILED', model, e.message) }
  }
  return null
}

async function mediaToBase64(msg, kind) {
  try {
    const { downloadContentFromMessage } = await import('baileys')
    const node = msg[kind]
    if (!node) return null
    const type = kind === 'imageMessage' ? 'image' : kind === 'videoMessage' ? 'video' : 'document'
    const stream = await downloadContentFromMessage(node, type)
    const chunks = []
    for await (const c of stream) chunks.push(c)
    const buf = Buffer.concat(chunks)
    if (!buf.length) return null
    return { b64: buf.toString('base64'), buf, mimetype: node.mimetype || (kind === 'imageMessage' ? 'image/jpeg' : 'application/octet-stream'), filename: node.fileName || null }
  } catch (e) { log('MEDIA_READ_FAILED', kind, e.message); return null }
}

async function saveInboundMedia(msg, jid, kind) {
  try {
    const node = msg[kind]
    const got = await mediaToBase64(msg, kind)
    if (!got) return null
    const buf = got.buf
    const id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    mediaStore.set(id, { at: new Date().toISOString(), jid, mimetype: node.mimetype || 'application/octet-stream', filename: node.fileName || null, buf })
    while (mediaStore.size > 30) mediaStore.delete(mediaStore.keys().next().value)
    log('MEDIA_SAVED', { id, jid, kind, bytes: buf.length, mimetype: node.mimetype || null, filename: node.fileName || null })
    return { id, bytes: buf.length, mimetype: node.mimetype || null, filename: node.fileName || null }
  } catch (e) { log('MEDIA_SAVE_FAILED', kind, e.message); return null }
}

async function fetchT(url, opts = {}, ms = 12000) {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), ms)
  try { return await fetch(url, { ...opts, signal: ctl.signal }) }
  finally { clearTimeout(t) }
}

function stripTags(h) {
  return (h || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim()
}

async function webSearch(q) {
  try {
    const r = await fetchT('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), {
      headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36' }
    }, 7000)
    if (!r.ok) { log('WEB_SEARCH_HTTP', r.status); return [] }
    const html = await r.text()
    const out = []
    const re = /<a[^>]+class="result__a"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g
    let m
    while ((m = re.exec(html)) && out.length < 4) out.push({ title: stripTags(m[1]), snippet: stripTags(m[2]) })
    log('WEB_SEARCH_OK', { n: out.length })
    return out
  } catch (e) { log('WEB_SEARCH_FAILED', e.message); return [] }
}

function pcmToWav(pcm, sampleRate = 24000, channels = 1, bits = 16) {
  const byteRate = sampleRate * channels * bits / 8
  const blockAlign = channels * bits / 8
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function splitForTts(text, max = 160) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return []
  const sentences = clean.split(/(?<=[.!؟?،؛:])\s+/).filter(Boolean)
  const chunks = []
  let cur = ''
  for (const sen of sentences) {
    if ((cur ? cur + ' ' + sen : sen).length <= max) { cur = cur ? cur + ' ' + sen : sen; continue }
    if (cur) { chunks.push(cur); cur = '' }
    if (sen.length <= max) { cur = sen; continue }
    const words = sen.split(' ')
    let line = ''
    for (const w of words) {
      if ((line ? line + ' ' + w : w).length <= max) { line = line ? line + ' ' + w : w; continue }
      if (line) chunks.push(line)
      line = w
    }
    if (line) cur = line
  }
  if (cur) chunks.push(cur)
  return chunks
}

async function ttsChunk(text, M) {
  const r = await fetchT(`https://generativelanguage.googleapis.com/v1beta/models/${M}:generateContent?key=${GEMINI_KEY}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } } }
    })
  }, 45000)
  if (!r.ok) { const t = await r.text(); globalThis.__ttsErr = r.status + ' ' + t.slice(0, 240); log('TTS_HTTP', r.status, t.slice(0, 200)); return null }
  const d = await r.json()
  const cand = d?.candidates?.[0]
  const parts = cand?.content?.parts || []
  const inline = parts.map(p => p.inlineData || p.inline_data).find(Boolean)
  if (!inline?.data) { globalThis.__ttsErr = 'no audio part, finishReason=' + (cand?.finishReason || '?'); log('TTS_NO_AUDIO', cand?.finishReason || '?'); return null }
  const pcm = Buffer.from(inline.data, 'base64')
  const rate = Number((inline.mimeType || '').match(/rate=(\d+)/)?.[1] || 24000)
  return { pcm, rate, finish: cand?.finishReason || null }
}

async function ttsWav(text, model) {
  const M = model || process.env.TTS_MODEL || 'gemini-3.8-flash-tts'
  if (!GEMINI_KEY || !text) return null
  try {
    const chunks = splitForTts(text)
    if (!chunks.length) return null
    const bufs = []
    let rate = 24000
    for (let i = 0; i < chunks.length; i++) {
      const r = await ttsChunk(chunks[i], M)
      if (!r) { log('TTS_CHUNK_FAILED', { i, of: chunks.length, chars: chunks[i].length, err: globalThis.__ttsErr }); if (!bufs.length) return null; break }
      bufs.push(r.pcm)
      rate = r.rate
      log('TTS_CHUNK_OK', { i, of: chunks.length, chars: chunks[i].length, secs: +(r.pcm.length / (rate * 2)).toFixed(2), finish: r.finish })
    }
    const pcm = Buffer.concat(bufs)
    const secs = +(pcm.length / (rate * 2)).toFixed(2)
    globalThis.__ttsErr = null
    log('TTS_OK', { chunks: chunks.length, chars: text.length, bytes: pcm.length, rate, secs })
    return pcmToWav(pcm, rate)
  } catch (e) { log('TTS_FAILED', e.message); globalThis.__ttsErr = e.message; return null }
}

const FX_WORDS = /(يورو|دولار|استرليني|إسترليني|ريال|درهم|دينار|سعر الصرف|بكام|بكم|سعر|euro|dollar|usd|eur|gbp|egp)/i

async function fxContext(text) {
  if (!text || !FX_WORDS.test(text)) return ''
  try {
    const r = await fetchT('https://open.er-api.com/v6/latest/EGP', {}, 9000)
    if (r.ok) {
      const d = await r.json()
      const rates = d.rates || {}
      const pairs = [['EUR', 'اليورو'], ['USD', 'الدولار الأمريكي'], ['GBP', 'الجنيه الاسترليني'], ['SAR', 'الريال السعودي'], ['AED', 'الدرهم الإماراتي']]
      const lines = pairs.filter(([c]) => rates[c]).map(([c, n]) => `1 ${n} = ${(1 / rates[c]).toFixed(2)} جنيه مصري`)
      if (lines.length) {
        log('FX_OK', { updated: d.time_last_update_utc })
        return 'أسعار الصرف النهاردة (المصدر open.er-api.com، آخر تحديث ' + d.time_last_update_utc + '):\n' + lines.join('\n') + '\nاستخدم الأرقام دي بالظبط وقول إنها النهاردة، واذكر إن المصدر موقع أسعار صرف.'
      }
    }
  } catch (e) { log('FX_FAILED', e.message) }
  return ''
}

async function askPollinations(messages, modelOverride) {
  const models = modelOverride ? [modelOverride] : [process.env.PLL_MODEL || 'openai', 'openai-fast']
  for (const m of models) {
    try {
      const r = await fetchT('https://text.pollinations.ai/openai', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: m, messages, max_tokens: 1400, temperature: 0.7 })
      }, 14000)
      if (!r.ok) { globalThis.__pllErr = m + ' ' + r.status; log('PLL_HTTP', m, r.status); continue }
      const d = await r.json()
      const txt = d?.choices?.[0]?.message?.content
      if (!txt) { globalThis.__pllErr = m + ' empty'; continue }
      globalThis.__pllErr = null
      globalThis.__lastModel = 'pollinations:' + m
      log('PLL_OK', m)
      return txt.trim()
    } catch (e) { globalThis.__pllErr = m + ' ' + e.message; log('PLL_FAILED', m, e.message) }
  }
  return null
}

async function imagePrompt(arabic) {
  const sys = 'حوّل طلب المستخدم لوصف صورة إنجليزي قصير ومحدد (أقل من 40 كلمة) مناسب لمولد صور. اكتب الوصف الإنجليزي فقط بدون أي شرح.'
  const t = await askPollinations([{ role: 'system', content: sys }, { role: 'user', content: arabic }])
  const clean = (t || '').replace(/^["'`]+|["'`]+$/g, '').split('\n')[0].trim()
  return clean && clean.length > 3 ? clean : arabic
}

async function genImage(prompt) {
  try {
    const u = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=768&height=768&nologo=true&seed=${Math.floor(Math.random() * 1e6)}`
    const r = await fetchT(u, {}, 60000)
    if (!r.ok) { globalThis.__imgErr = 'http ' + r.status; log('IMG_HTTP', r.status); return null }
    const buf = Buffer.from(await r.arrayBuffer())
    if (buf.length < 2000) { globalThis.__imgErr = 'too small ' + buf.length; log('IMG_SMALL', buf.length); return null }
    globalThis.__imgErr = null
    log('IMG_OK', { bytes: buf.length })
    return buf
  } catch (e) { globalThis.__imgErr = e.message; log('IMG_FAILED', e.message); return null }
}

const IMG_REQ = /(ارسم|ارسمل|ارسملّي|ارسملي|صمملي|صمّم|صمم|صورلي|صوّرلي|اعمل\s*(لي\s*)?(صورة|صوره|رسمة|رسمه)|عايز\s*(صورة|صوره|رسمة)|draw|generate\s+an?\s+image|make\s+an?\s+image)/i

async function askGPT(messages, modelOverride) {
  const TOK = process.env.GITHUB_TOKEN || GH_TOKEN
  if (!TOK) { globalThis.__gptErr = 'no token'; return null }
  const models = modelOverride ? [modelOverride] : [process.env.GPT_MODEL || 'openai/gpt-4.1-mini', 'openai/gpt-4o-mini', 'openai/gpt-4.1']
  for (const m of models) {
    try {
      const r = await fetchT('https://models.github.ai/inference/chat/completions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${TOK}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ model: m, messages, max_tokens: 1400, temperature: 0.7 })
      }, 14000)
      if (!r.ok) { const t = await r.text(); globalThis.__gptErr = m + ' ' + r.status + ' ' + t.slice(0, 240); log('GPT_HTTP', m, r.status); continue }
      const d = await r.json()
      const txt = d?.choices?.[0]?.message?.content
      if (!txt) { globalThis.__gptErr = m + ' empty'; log('GPT_EMPTY', m); continue }
      globalThis.__gptErr = null
      globalThis.__lastModel = 'github:' + m
      log('GPT_OK', m)
      return txt.trim()
    } catch (e) { globalThis.__gptErr = m + ' ' + e.message; log('GPT_FAILED', m, e.message) }
  }
  return null
}

async function askGemini(jid, parts, ctx = {}) {
  if (!GEMINI_KEY) return null
  const hist = histories.get(jid) || []
  hist.push({ role: 'user', parts })
  const trimmed = hist.slice(-20)
  const ctxLines = []
  if (ctx.name) ctxLines.push(`اللي بيكلمك اسمه: ${ctx.name} — ناديه بالاسم ده، واكتب الاسم بالحروف العربي لو أصله إنجليزي.`)
  else ctxLines.push('انت مش عارف اسم اللي بيكلمك: متسألوش اسمه، وكلمه من غير اسم.')
  if (ctx.isFirst) ctxLines.push('دي أول رسالة بينكم، ابدأ بجملة التعريف: أنا ونيس، مساعدك الشخصي.')
  if (ctx.owner) ctxLines.push('ده محمود نفسه، صاحبك. كلمه باسمه عادي ومن غير تعريفي.')
  ctxLines.push('تاريخ النهاردة: ' + new Date().toISOString().slice(0, 10))
  const userTextForFx = (parts.find(p => p.text) || {}).text || ''
  const askText = userTextForFx
  if (/(ملخص|ملزم|مادة|مذكر|صور|أرشيف|ارشيف)/.test(askText) && GH_TOKEN) {
    try {
      const idx = await loadArchive()
      if (idx.length) {
        const bySubject = {}
        for (const e of idx) { const k = e.subject || 'غير مصنف'; bySubject[k] = (bySubject[k] || 0) + 1 }
        ctxLines.push('الأرشيف اللي عندك من الجروب: ' + Object.entries(bySubject).map(([k, v]) => `${k}: ${v}`).join(' ، ') + '. لو حد طلب ملخص أو صور قولله اللي متاح عندك بالاسم.')
      }
    } catch (e) { log('ARCHIVE_CTX_FAILED', e.message) }
  }
  const fx = await fxContext(userTextForFx)
  if (fx) ctxLines.push(fx)
  else ctxLines.push('لو السؤال عن سعر أو رقم متغير ومفيش عندك بيانات حديثة، قول إنك مش عندك الرقم النهاردة ومتخمنش رقم من دماغك.')
  const sysText = SYSTEM_PROMPT + '\n' + ctxLines.join('\n')
  const gptMessages = [{ role: 'system', content: sysText }].concat(
    trimmed.map(m => ({
      role: m.role === 'model' ? 'assistant' : 'user',
      content: (m.parts || []).map(p => p.text || '').filter(Boolean).join('\n')
    })).filter(m => m.content)
  )
  const finishReply = (r) => {
    hist.push({ role: 'model', parts: [{ text: r }] })
    histories.set(jid, hist.slice(-20))
    return r
  }
  const body = {
    system_instruction: { parts: [{ text: sysText }] },
    contents: trimmed,
    generationConfig: { temperature: 0.7, maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 0 } },
    tools: [{ google_search: {} }]
  }
  const models = [GEMINI_MODEL, ...GEMINI_FALLBACKS].filter((m, i, a) => a.indexOf(m) === i)
  let d = null
  for (const model of models) {
    try {
      const r = await fetchT(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      })
      if (!r.ok) {
        const errBody = (await r.text()).slice(0, 200)
        log('GEMINI_HTTP_ERROR', { model, status: r.status, body: errBody })
        if (r.status === 400 && /thinking/i.test(errBody)) { delete body.generationConfig.thinkingConfig; log('GEMINI_RETRY_NO_THINKING', { model }) }
        continue
      }
      d = await r.json()
      const fr = d?.candidates?.[0]?.finishReason
      if (fr) log('GEMINI_FINISH', { model, finishReason: fr })
      if (d?.candidates?.[0]?.content?.parts?.length) {
        if (fr === 'MAX_TOKENS') { log('GEMINI_TRUNCATED', { model }); body.generationConfig.maxOutputTokens = 4096; continue }
        log('GEMINI_OK', { model }); break
      }
    } catch (e) { log('GEMINI_FETCH_FAILED', { model, msg: e.message }) }
  }
  if (!d) {
    const userText = (parts.find(p => p.text) || {}).text || ''
    if (userText) {
      const results = await webSearch(userText)
      if (results.length) {
        const ctxText = 'نتايج بحث ويب حديثة (النهاردة) استخدمها في الرد واذكر إن المعلومة من النت النهاردة:\n' +
          results.map((r, i) => `${i + 1}) ${r.title}: ${r.snippet}`).join('\n')
        body.contents = [{ role: 'user', parts: [{ text: ctxText + '\n\nسؤال المستخدم: ' + userText }] }]
        delete body.tools
        for (const model of models) {
          try {
            const r2 = await fetchT(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`, {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
            })
            if (!r2.ok) continue
            const d2 = await r2.json()
            if (d2?.candidates?.[0]?.content?.parts?.length) { d = d2; log('GEMINI_OK_WITH_WEB', { model }); break }
          } catch {}
        }
      }
    }
  }
  if (!d) {
    try {
      const plain = { ...body }
      delete plain.tools
      for (const model of models) {
        try {
          const r3 = await fetchT(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(plain)
          })
          if (!r3.ok) continue
          const d3 = await r3.json()
          if (d3?.candidates?.[0]?.content?.parts?.length) { d = d3; log('GEMINI_OK_PLAIN', { model }); break }
        } catch {}
      }
    } catch (e) { log('GEMINI_PLAIN_FAILED', e.message) }
  }
  if (!d) {
    let alt = await askPollinations(gptMessages)
    if (!alt) alt = await askGPT(gptMessages)
    if (alt) return finishReply(alt)
    return null
  }
  const text = d?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim()
  if (!text) { log('GEMINI_EMPTY', JSON.stringify(d).slice(0, 200)); return null }
  return finishReply(text)
}

// ---------- archive (private GitHub repo) ----------
const ARCHIVE_REPO = process.env.ARCHIVE_REPO || 'Medoo222/wa-bridge-auth'
const archGroups = new Set((process.env.ARCHIVE_GROUPS || '').split(',').map(x => x.trim()).filter(Boolean))
const groupNames = {}
let archiveIndex = null

function archHeaders() {
  return { 'Authorization': `Bearer ${GH_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'wa-bridge' }
}
const safe = (t, n = 40) => String(t || '').replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, n)

async function ghGetFile(path) {
  const r = await fetchT(`https://api.github.com/repos/${ARCHIVE_REPO}/contents/${encodeURI(path)}`, { headers: archHeaders() }, 20000)
  if (!r.ok) return null
  const j = await r.json()
  return { b64: (j.content || '').replace(/\n/g, ''), sha: j.sha, size: j.size }
}
async function ghPutFile(path, b64, message) {
  let sha = null
  const cur = await ghGetFile(path)
  if (cur) sha = cur.sha
  const body = { message, content: b64, branch: 'main' }
  if (sha) body.sha = sha
  const r = await fetchT(`https://api.github.com/repos/${ARCHIVE_REPO}/contents/${encodeURI(path)}`, { method: 'PUT', headers: archHeaders(), body: JSON.stringify(body) }, 30000)
  if (!r.ok) { log('GH_PUT_FAILED', path, r.status, (await r.text()).slice(0, 160)); return null }
  return r.json()
}
async function loadArchive() {
  if (archiveIndex) return archiveIndex
  const f = await ghGetFile('archive/index.json')
  try { archiveIndex = f ? JSON.parse(Buffer.from(f.b64, 'base64').toString('utf8')) : [] } catch { archiveIndex = [] }
  return archiveIndex
}
async function saveArchiveIndex() {
  const b64 = Buffer.from(JSON.stringify(archiveIndex, null, 1)).toString('base64')
  return ghPutFile('archive/index.json', b64, `archive index ${new Date().toISOString()}`)
}
function guessSubject(text) {
  const t = String(text || '')
  const map = [['منطق', 'المنطق'], ['فقه', 'الفقه'], ['حديث', 'الحديث'], ['تفسير', 'التفسير'], ['عقيدة', 'العقيدة'], ['نحو', 'النحو'], ['صرف', 'الصرف'], ['بلاغة', 'البلاغة'], ['أصول', 'الأصول'], ['فرائض', 'الفرائض'], ['سيرة', 'السيرة'], ['تاريخ', 'التاريخ'], ['انجليزي', 'إنجليزي'], ['إنجليزي', 'إنجليزي'], ['حاسب', 'حاسب']]
  for (const [k, v] of map) if (t.includes(k)) return v
  return ''
}
async function archiveMedia({ jid, groupName, sender, kind, mimetype, filename, buf, caption }) {
  const idx = await loadArchive()
  const at = new Date().toISOString()
  const day = at.slice(0, 10)
  const ext = (filename && filename.includes('.')) ? filename.split('.').pop().toLowerCase().slice(0, 5) : (mimetype && mimetype.includes('pdf') ? 'pdf' : kind === 'imageMessage' ? 'jpg' : 'bin')
  const name = `${day}_${safe(sender, 20)}_${Date.now().toString(36)}.${ext}`
  const path = `archive/files/${name}`
  const put = await ghPutFile(path, buf.toString('base64'), `archive ${name}`)
  if (!put) return null
  const entry = { file: name, at, group: jid, groupName: groupName || '', sender: sender || '', kind, mimetype: mimetype || '', caption: (caption || '').slice(0, 200), subject: guessSubject((caption || '') + ' ' + (filename || '')), size: buf.length }
  idx.push(entry)
  await saveArchiveIndex()
  log('ARCHIVED', { file: name, groupName: entry.groupName, sender: entry.sender, bytes: buf.length, subject: entry.subject })
  return entry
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
  if (!sock || st.connection === 'closed') {
    try { sock?.end?.(undefined) } catch {}
    sock = null; st.qrSeen = false
    await startSocket()
  }
  const ok = await waitForQr(45000)
  if (!ok) throw new Error('socket did not reach QR state in time')
  if (sock.authState.creds.registered) return { alreadyLinked: true, user: st.user }
  st.pairRequests++
  const code = await sock.requestPairingCode(PHONE)
  st.phone = PHONE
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
    qrTimeout: 300000,
    getMessage: async () => undefined
  })
  sock.ev.on('creds.update', () => { saveCreds(); scheduleAuthSave() })
  sock.ev.on('contacts.upsert', (cs) => {
    for (const c of cs || []) if (c?.id) contactMap[c.id] = { id: c.id, name: c.name || c.notify || c.verifiedName || '' }
    log('CONTACTS_UPSERT', { n: (cs || []).length, total: Object.keys(contactMap).length })
  })
  sock.ev.on('contacts.update', (cs) => {
    for (const c of cs || []) if (c?.id) contactMap[c.id] = { ...(contactMap[c.id] || {}), ...c }
    log('CONTACTS_UPDATE', { n: (cs || []).length })
  })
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
        let pnJid = null
        try {
          if (jid.endsWith('@lid') && sock.signalRepository?.lidMapping) pnJid = await sock.signalRepository.lidMapping.getPNForLID(jid)
        } catch (e) { log('LID_RESOLVE_FAILED', e.message) }
        st.lastMsg = { at: new Date().toISOString(), type: ev.type, fromMe: !!m.key?.fromMe, jid, pnJid, selfChat: isSelfChat, len: text.length, keys: Object.keys(msg), replied: false }
        log('MSG', { type: ev.type, fromMe: !!m.key?.fromMe, selfChat: isSelfChat, len: text.length })
        if (!m.key?.fromMe && !isSelfChat) {
          inboundLog.push({ at: new Date().toISOString(), jid, pnJid, len: text.length, text: text.slice(0, 160), keys: Object.keys(msg), audio: !!msg.audioMessage, transcript: null, replied: false })
          if (inboundLog.length > 100) inboundLog.shift()
        }
        const isGroup = /@g\.us$/.test(jid) || /@broadcast$/.test(jid) || /@newsletter$/.test(jid) || jid === 'status@broadcast'
        const isOwner = isSelfChat || replyJids.has(jidNormalizedUser(jid)) || replyJids.has((jid || '').split('@')[0]) || (pnJid && (replyJids.has(jidNormalizedUser(pnJid)) || replyJids.has(pnJid.split('@')[0])))
        const fromMe = !!m.key?.fromMe
        if (!fromMe && isGroup && archGroups.has(jid) && (msg.imageMessage || msg.documentMessage)) {
          try {
            if (!groupNames[jid]) {
              try { const meta = await sock.groupMetadata(jid); groupNames[jid] = meta?.subject || '' } catch { groupNames[jid] = '' }
            }
            const kind = msg.imageMessage ? 'imageMessage' : 'documentMessage'
            const node = msg[kind]
            const got = await mediaToBase64(msg, kind)
            if (got) {
              await archiveMedia({ jid, groupName: groupNames[jid], sender: m.pushName || (m.key?.participant || ''), kind, mimetype: got.mimetype, filename: node.fileName || '', buf: got.buf, caption: node.caption || '' })
            }
          } catch (e) { log('ARCHIVE_FAILED', e.message) }
        }
        const dec = shouldReplyTo({ fromMe, isGroup, jid })
        if (!dec.reply) {
          st.skipped = (st.skipped || 0) + 1
          if (fromMe) { st.skippedFromMe = (st.skippedFromMe || 0) + 1; log('SKIP_FROM_ME', { jid, selfChat: isSelfChat, reason: dec.reason }) }
          else log('SKIP_MSG', { jid, reason: dec.reason })
          continue
        }
        const hasAudio = !!msg.audioMessage
        const hasOther = !!(msg.imageMessage || msg.stickerMessage || msg.videoMessage)
        if (sentIds.has(m.key?.id) || text === REPLY_TEXT || (!text && !hasAudio && !hasOther)) continue
        const parts = []
        if (text) parts.push({ text })
        let audioFailed = false
        let transcript = null
        if (msg.audioMessage) {
          const a = await downloadAudio(msg)
          if (a) {
            transcript = await transcribeAudio(a.base64, a.mimeType)
            if (transcript) parts.push({ text: transcript })
            else { audioFailed = true; parts.push({ text: '(رسالة صوتية مش قادر أسمعها)' }) }
          } else { audioFailed = true; parts.push({ text: '(رسالة صوتية مش قادر أسمعها)' }) }
          if (inboundLog.length) inboundLog[inboundLog.length - 1].transcript = transcript
        }
        if (msg.imageMessage || msg.documentMessage || msg.videoMessage) {
          const kind = msg.imageMessage ? 'imageMessage' : msg.documentMessage ? 'documentMessage' : 'videoMessage'
          const saved = await saveInboundMedia(msg, jid, kind)
          if (saved && inboundLog.length) inboundLog[inboundLog.length - 1].media = saved
        }
        if (msg.imageMessage) {
          const im = await mediaToBase64(msg, 'imageMessage')
          if (im) {
            parts.push({ inline_data: { mime_type: im.mimetype, data: im.b64 } })
            parts.push({ text: (msg.imageMessage.caption || '') + '\n(دي صورة بعتها اللي بيكلمك. حللها وقولله اللي فيها بإيجاز، ولو طلب تعديل قولله تعمل إيه.)' })
          } else parts.push({ text: '(بعتنى صورة مش قادر أفتحها)' })
        }
        if (msg.stickerMessage) parts.push({ text: '(بعتنى استيكر)' })
        if (!parts.length) parts.push({ text: '(رسالة مش نصية)' })
        const senderName = (m.pushName || contactMap[jid]?.name || '').trim()
        const firstTime = !seenChats.has(jid)
        let reply = null
        if (!audioFailed) {
          try { reply = await askGemini(jid, parts, { name: senderName, isFirst: firstTime, owner: isOwner }) } catch (e) { log('GEMINI_CALL_FAILED', e.message) }
        }
        seenChats.add(jid)
        if (!reply && (audioFailed || msg.audioMessage)) {
          reply = 'مقدرتش أسمع الرسالة الصوتية دي كويس. ممكن تبعتها تاني أو تكتبها؟'
          log('AUDIO_NOT_UNDERSTOOD', { jid, audioFailed })
        }
        if (!reply) reply = REPLY_TEXT
        if (firstTime && !isOwner) {
          const intro = 'أنا ونيس، مساعدك الشخصي'
          if (!reply.includes('ونيس')) reply = intro + '\n\n' + reply
        }
        let sent
        if (text && IMG_REQ.test(text)) {
          const ip = await imagePrompt(text)
          const img = await genImage(ip)
          if (img) {
            try {
              sent = await sock.sendMessage(jid, { image: img, mimetype: 'image/jpeg', caption: reply })
              log('IMAGE_SENT', { bytes: img.length, prompt: ip.slice(0, 120) })
            } catch (e) { log('IMAGE_SEND_FAILED', e.message) }
          } else {
            log('IMAGE_GEN_FAILED', globalThis.__imgErr || 'unknown')
          }
        }
        if (!sent && hasAudio) {
          const wav = await ttsWav(reply)
          if (wav) {
            try {
              sent = await sock.sendMessage(jid, { audio: wav, mimetype: 'audio/wav', ptt: false })
              log('VOICE_REPLY_SENT', { bytes: wav.length })
            } catch (e) { log('VOICE_REPLY_FAILED', e.message) }
          } else { log('VOICE_TTS_FAILED', globalThis.__ttsErr || 'unknown') }
        }
        if (!sent) sent = await sock.sendMessage(jid, { text: reply })
        if (sent?.key?.id) sentIds.add(sent.key.id)
        st.repliesSent++
        if (st.lastMsg) st.lastMsg.replied = true
        if (inboundLog.length && inboundLog[inboundLog.length - 1].replied === false && inboundLog[inboundLog.length - 1].jid === jid) inboundLog[inboundLog.length - 1].replied = true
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
    if (url.pathname === '/inbound') return json(200, { count: inboundLog.length, inbound: inboundLog })
    if (url.pathname === '/media') {
      const id = url.searchParams.get('id')
      if (!id) return json(200, { count: mediaStore.size, media: [...mediaStore.entries()].map(([k, v]) => ({ id: k, at: v.at, jid: v.jid, bytes: v.buf.length, mimetype: v.mimetype, filename: v.filename })) })
      const item = mediaStore.get(id)
      if (!item) return json(404, { error: 'not found' })
      res.writeHead(200, { 'content-type': item.mimetype || 'application/octet-stream', 'content-length': item.buf.length, 'content-disposition': `attachment; filename="${item.filename || id + '.bin'}"` })
      return res.end(item.buf)
    }
    if (url.pathname === '/simulate-voice') {
      const t0 = Date.now()
      const src = url.searchParams.get('src') || 'tts'
      let mime = 'audio/wav', b64 = null
      if (src === 'tts') {
        const spoken = url.searchParams.get('text') || 'عايز أعرف سعر اليورو النهاردة بكام'
        const wav = await ttsWav(spoken)
        if (!wav) return json(200, { ok: false, stage: 'tts_source', err: globalThis.__ttsErr || 'tts failed' })
        b64 = wav.toString('base64')
      } else {
        const u = url.searchParams.get('url')
        if (!u) return json(400, { error: 'url required' })
        const r = await fetchT(u, {}, 20000)
        if (!r.ok) return json(200, { ok: false, stage: 'fetch', err: 'http ' + r.status })
        mime = r.headers.get('content-type') || 'audio/ogg'
        b64 = Buffer.from(await r.arrayBuffer()).toString('base64')
      }
      const tr = await transcribeAudio(b64, mime)
      const parts = tr ? [{ text: tr }] : [{ text: '(مفيش صوت واضح)' }]
      const reply = await askGemini('sim-voice-' + Date.now(), parts, { name: '', isFirst: false, owner: true })
      let voiceBytes = 0
      if (reply) { const w2 = await ttsWav(reply); voiceBytes = w2 ? w2.length : 0 }
      return json(200, { ok: !!reply, transcript: tr, heardReply: reply, voiceBytes, bytesIn: b64.length, mime, ms: Date.now() - t0 })
    }
    if (url.pathname === '/decide') {
      const q = url.searchParams
      const d = shouldReplyTo({ fromMe: q.get('fromMe') === '1', isGroup: q.get('group') === '1', jid: q.get('jid') || 'x@s.whatsapp.net' })
      return json(200, d)
    }
    if (url.pathname === '/pair' && req.method === 'POST') return json(200, await requestCode())
    if (url.pathname === '/replyto' && req.method === 'POST') {
      const j = (url.searchParams.get('jid') || '').trim()
      if (!j) return json(400, { error: 'jid required' })
      const norm = j.includes('@') ? jidNormalizedUser(j) : j.replace(/\D/g, '') + '@s.whatsapp.net'
      replyJids.add(norm); replyJids.add(norm.split('@')[0])
      log('REPLY_JID_ADDED', { jid: norm })
      return json(200, { replyJids: [...replyJids] })
    }
    if (url.pathname === '/img') {
      const q = url.searchParams.get('q') || ''
      const to = (url.searchParams.get('to') || '').trim()
      if (!q) return json(400, { error: 'q required' })
      const ip = await imagePrompt(q)
      const img = await genImage(ip)
      if (!img) return json(200, { ok: false, prompt: ip, err: globalThis.__imgErr || 'unknown' })
      if (to) {
        const jid = to.includes('@') ? to : to.replace(/\D/g, '') + '@s.whatsapp.net'
        const ownerJid = (st.user || '').replace(/:\d+@/, '@')
        if (jid !== ownerJid && jid !== PHONE + '@s.whatsapp.net') return json(403, { ok: false, error: 'image probe only to owner chat', bytes: img.length })
        if (!sock || st.connection !== 'open') return json(409, { ok: false, error: 'not connected', bytes: img.length })
        const sent = await sock.sendMessage(jid, { image: img, mimetype: 'image/jpeg', caption: url.searchParams.get('caption') || '' })
        if (sent?.key?.id) sentIds.add(sent.key.id)
        return json(200, { ok: true, sent: true, bytes: img.length, prompt: ip, id: sent?.key?.id })
      }
      return json(200, { ok: true, bytes: img.length, prompt: ip })
    }
    if (url.pathname === '/gpt') {
      const q = url.searchParams.get('q') || 'قول أهلاً في كلمة'
      const mdl = url.searchParams.get('model') || undefined
      const t0 = Date.now()
      let a = await askPollinations([{ role: 'user', content: q }], mdl)
      if (!a) a = await askGPT([{ role: 'user', content: q }], mdl)
      return json(200, { ok: !!a, model: globalThis.__lastModel || null, answer: a, err: a ? null : (globalThis.__pllErr || globalThis.__gptErr), ms: Date.now() - t0 })
    }
    if (url.pathname === '/models') {
      try {
        const r = await fetchT(`https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_KEY}&pageSize=200`, {}, 15000)
        const d = await r.json()
        const names = (d.models || []).map(m => m.name.replace('models/', '')).filter(n => /tts|audio|speech/i.test(n))
        return json(200, { status: r.status, tts: names, total: (d.models || []).length, err: d.error ? d.error.message : null })
      } catch (e) { return json(200, { error: e.message }) }
    }
    if (url.pathname === '/archive') {
      const idx = await loadArchive()
      const id = url.searchParams.get('id')
      if (id) {
        const f = await ghGetFile('archive/files/' + id)
        if (!f) return json(404, { error: 'not found' })
        const buf = Buffer.from(f.b64, 'base64')
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length, 'content-disposition': `attachment; filename="${id}"` })
        return res.end(buf)
      }
      return json(200, { count: idx.length, groups: [...archGroups], index: idx.slice(-50) })
    }
    if (url.pathname === '/archive-groups') {
      const add = url.searchParams.get('add')
      const rem = url.searchParams.get('remove')
      if (add) { archGroups.add(add); if (url.searchParams.get('name')) groupNames[add] = url.searchParams.get('name'); log('ARCHIVE_GROUP_ADDED', add) }
      if (rem) archGroups.delete(rem)
      return json(200, { groups: [...archGroups], names: groupNames })
    }
    if (url.pathname === '/archive-test') {
      const u = url.searchParams.get('url')
      if (!u) return json(400, { error: 'url required' })
      const r = await fetchT(u, {}, 25000)
      if (!r.ok) return json(200, { ok: false, err: 'http ' + r.status })
      const buf = Buffer.from(await r.arrayBuffer())
      const e = await archiveMedia({ jid: url.searchParams.get('group') || 'test@g.us', groupName: url.searchParams.get('name') || 'اختبار', sender: 'test', kind: 'imageMessage', mimetype: r.headers.get('content-type') || 'image/jpeg', filename: 'test.jpg', buf, caption: url.searchParams.get('caption') || 'ملخص منطق' })
      return json(200, { ok: !!e, entry: e, bytes: buf.length })
    }
    if (url.pathname === '/vision') {
      const u = url.searchParams.get('url')
      const q = url.searchParams.get('q') || 'حلل الصورة دي وقول فيها إيه'
      if (!u) return json(400, { error: 'url required' })
      const t0 = Date.now()
      const r = await fetchT(u, {}, 20000)
      if (!r.ok) return json(200, { ok: false, stage: 'fetch', err: 'http ' + r.status })
      const mime = r.headers.get('content-type') || 'image/jpeg'
      const b64 = Buffer.from(await r.arrayBuffer()).toString('base64')
      const ans = await askGemini('vis-' + Date.now(), [{ inline_data: { mime_type: mime, data: b64 } }, { text: q }], { name: '', isFirst: false, owner: true })
      return json(200, { ok: !!ans, answer: ans, bytesIn: b64.length, mime, ms: Date.now() - t0 })
    }
    if (url.pathname === '/say') {
      const q = url.searchParams.get('q') || ''
      if (!q) return json(400, { error: 'q required' })
      const t0 = Date.now()
      const answer = await askGemini('say-' + Date.now(), [{ text: q }], { name: '', isFirst: false, owner: true })
      const wav = answer ? await ttsWav(answer) : null
      const secs = wav ? +((wav.length - 44) / 48000).toFixed(2) : 0
      return json(200, { q, answer, answerChars: answer ? answer.length : 0, voiceBytes: wav ? wav.length : 0, secs, chunks: answer ? splitForTts(answer).length : 0, err: wav ? null : globalThis.__ttsErr, ms: Date.now() - t0 })
    }
    if (url.pathname === '/tts') {
      const q = url.searchParams.get('q') || 'أهلاً بيك، أنا ونيس مساعدك الشخصي'
      const mdl = url.searchParams.get('model') || undefined
      const wav = await ttsWav(q, mdl)
      const secs = wav ? +((wav.length - 44) / 48000).toFixed(2) : 0
      return json(200, { ok: !!wav, bytes: wav ? wav.length : 0, secs, chunks: splitForTts(q).length, chars: q.length, model: mdl || process.env.TTS_MODEL || 'gemini-3.8-flash-tts', err: wav ? null : globalThis.__ttsErr })
    }
    if (url.pathname === '/ask') {
      const q = url.searchParams.get('q') || ''
      if (!q) return json(400, { error: 'q required' })
      const t0 = Date.now()
      const answer = await askGemini('probe', [{ text: q }], { name: '', isFirst: false, owner: true })
      return json(200, { q, answer, ms: Date.now() - t0 })
    }
    if (url.pathname === '/contacts') {
      return json(200, { count: Object.keys(contactMap).length, contacts: Object.values(contactMap).slice(0, 300) })
    }
    if (url.pathname === '/send' && req.method === 'POST') {
      const to = (url.searchParams.get('to') || '').trim()
      const text = url.searchParams.get('text') || ''
      if (!to || !text) return json(400, { error: 'to and text required' })
      const jid = to.includes('@') ? to : to.replace(/\D/g, '') + '@s.whatsapp.net'
      if (!sock || st.connection !== 'open') return json(409, { error: 'not connected', state: st.connection })
      const voice = url.searchParams.get('voice') === '1'
      const ownerJid = (st.user || '').replace(/:\d+@/, '@')
      if (voice && jid !== ownerJid && jid !== PHONE + '@s.whatsapp.net') return json(403, { error: 'voice probe only allowed to owner chat' })
      if (voice) {
        const wav = await ttsWav(text)
        if (!wav) return json(200, { sent: false, voice: false, err: globalThis.__ttsErr })
        const vsent = await sock.sendMessage(jid, { audio: wav, mimetype: 'audio/wav', ptt: false })
        if (vsent?.key?.id) sentIds.add(vsent.key.id)
        log('MANUAL_SEND_VOICE', { jid, id: vsent?.key?.id, bytes: wav.length })
        return json(200, { sent: true, voice: true, bytes: wav.length, to: jid, id: vsent?.key?.id })
      }
      const sent = await sock.sendMessage(jid, { text })
      if (sent?.key?.id) sentIds.add(sent.key.id)
      log('MANUAL_SEND', { jid, id: sent?.key?.id, status: sent?.status })
      return json(200, { sent: true, to: jid, id: sent?.key?.id })
    }
    if (url.pathname === '/number' && req.method === 'POST') {
      const q = (url.searchParams.get('phone') || '').replace(/\D/g, '')
      if (q.length < 10) return json(400, { error: 'bad phone' })
      PHONE = q; st.phone = q
      log('PHONE_SET', { digits: q.length })
      return json(200, { phone: PHONE })
    }
    if (url.pathname === '/reset' && req.method === 'POST') {
      try { sock?.end?.(undefined) } catch {}
      sock = null; st.qrSeen = false; st.registered = false; st.user = null
      try { for (const f of fs.readdirSync(AUTH_DIR)) { try { fs.unlinkSync(path.join(AUTH_DIR, f)) } catch {} } } catch {}
      if (GH_TOKEN && GH_REPO) {
        try {
          const cur = await ghGet()
          if (cur) {
            await fetch(`${GH_API}/repos/${GH_REPO}/contents/${AUTH_PATH}`, {
              method: 'DELETE', headers: ghHeaders(),
              body: JSON.stringify({ message: 'reset auth state', sha: cur.sha })
            })
          }
          remoteSha = null
        } catch (e) { log('RESET_REMOTE_FAILED', e.message) }
      }
      await startSocket()
      log('AUTH_RESET')
      return json(200, { reset: true })
    }
    if (url.pathname === '/restart' && req.method === 'POST') {
      try { sock?.end?.(undefined) } catch {}
      sock = null; st.qrSeen = false
      await startSocket()
      return json(200, { restarted: true })
    }
    return json(404, { error: 'not found' })
  } catch (e) { log('HTTP_ERROR', e.message); return json(500, { error: e.message }) }
})

// self-ping: Render's free tier spins a service down after ~15 min without inbound HTTP,
// which would drop the WhatsApp socket. A request to our own public URL counts as inbound.
const SELF_URL = process.env.SELF_URL || 'https://wa-bridge-eqz4.onrender.com'
setInterval(() => {
  fetch(`${SELF_URL}/health`).then(r => r.text()).catch(e => log('SELF_PING_FAILED', e.message))
}, 5 * 60 * 1000)

server.listen(PORT, '0.0.0.0', () => log('SERVER_LISTENING', { port: PORT, phone: PHONE ? 'set' : 'missing' }))

;(async () => {
  await restoreAuth()
  await startSocket()
})().catch(e => log('START_FAILED', e.message))
