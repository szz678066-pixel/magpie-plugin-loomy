import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { spawn } from "node:child_process"
// @magpie-community/opencode-loomy-auth — the Loomy (讯飞) provider plugin
// for OpenCode and magpie.
//
// Signs in with a Loomy account (SMS code or a pasted session), forwards
// chat completions, image generations and videos to its OpenAI-compatible
// model gateway, lists its models,
// reads its two point wallets, and checks in for the day's grant (每日签到)
// on the website with its session cookie, when the account has one. Request shapes are ported from aimod-cc/agent2api
// (MIT), providers/loomy, rewritten for magpie's plugin API.

import { createHash, createHmac, randomUUID } from "node:crypto"

// check-in pacing (local patch 2027-01-02): the host's check-in loop puts no gap between accounts, so a
// provider's accounts all reach the vendor in the same second. Space the starts of consecutive check-ins
// of this provider by MIN + random(0..JITTER) ms. Manual presses (when marked) are not delayed.
const __ckLastStart = globalThis.__ckPaceLast || (globalThis.__ckPaceLast = {});
async function __checkinPace(key, opts, manualFn) {
  try {
    const isManual = (typeof manualFn === "function" && manualFn(opts)) || opts?.manual === true || opts?.force === true || opts?.soon === true;
    if (isManual || process.env.MAGPIE_NO_CHECKIN_PACING === "1") return;
    const __paceNum = (v, d) => { if (v === undefined || v === null || String(v).trim() === "") return d; const n = Number(v); return Number.isFinite(n) ? Math.max(0, n) : d; };
    const MIN = __paceNum(process.env.MAGPIE_CHECKIN_PACE_MIN_MS, 15000);
    const JIT = __paceNum(process.env.MAGPIE_CHECKIN_PACE_JITTER_MS, 20000);
    const now = Date.now();
    const prev = Number(__ckLastStart[key]) || 0;
    const wait = Math.max(0, prev + MIN + Math.floor(Math.random() * (JIT + 1)) - now);
    if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 60000)));
    __ckLastStart[key] = Date.now();
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ID = "loomy"
const NAME = "Loomy（讯飞）"

// the three planes (agent2api endpoints.rs; env-overridable the same way)
const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
const integrationBase = () => env("LOOMY_POINTS_BASE_URL", "https://loomyad.xunfei.cn")
// the account host is the Loomy client's own CAccount domain: it comes from
// the install package's encrypted .env.prod (VITE_XFYUN_BASE_URL, unpacked
// from app.asar with the client's own env-file-crypto.js) — xfinfr.com is
// xfyun's account infrastructure, not a third-party host (reference
// endpoints.rs, itself sourced from the installed client)
const xfyunBase = () => env("LOOMY_XFYUN_BASE_URL", "https://account.xfinfr.com")
const accessKeyId = () => env("LOOMY_XFYUN_ACCESS_KEY_ID", "2thryby66wxi53sk")
const accessKeySecret = () => env("LOOMY_XFYUN_ACCESS_KEY_SECRET", "zsak6eadrbawz683wf5r3m2snrwj868r")
const appId = () => env("LOOMY_XFYUN_APP_ID", "GM3LOOMY")
const modelBase = () => `${integrationBase()}/api/v1`
// the Loomy website (loomy.xunfei.cn): the daily check-in that credits the
// day's grant lives here, behind the website's own session cookie,
// loomy_web_session (plugins#2489). The gateway session above is not that
// cookie, and the reporter found no endpoint that trades one for the other
// (401/404), so the account keeps the cookie the user pastes beside it
const webBase = () => env("LOOMY_WEB_BASE_URL", "https://loomy.xunfei.cn")

// business codes (agent2api client.rs): 000000 ok; 020002/100002 sign-in gone
const OK = "000000"
const AUTH_CODES = new Set(["020002", "100002"])

const REQUEST_TIMEOUT = 20_000

// the session the client asks for at sign-in (expire: 1209600, as Loomy's
// own client sends it); there is no endpoint that renews one
const SESSION_TTL = 14 * 86400e3

// when an account's session began: the time an SMS sign-in kept, else its
// 14-day end less 14 days (accounts signed in before 0.1.12); 0 when not
// known (a pasted session)
function signedInAt(a) {
  const at = Number(a?.signedInAt)
  if (Number.isFinite(at) && at > 0) return at
  const exp = Number(a?.expires)
  return Number.isFinite(exp) && exp > SESSION_TTL ? exp - SESSION_TTL : 0
}

// what a lapsed account says: the vendor refused the session, with the day
// it was signed in. No lifetime is claimed: the client asks for 14 days, but
// agent2api found sessions still served past that, so the day is the fact
// and the reader can set it beside the drop
function lapsedText(a, said) {
  const at = signedInAt(a)
  let when = ""
  if (at) {
    const d = new Date(at + 8 * 3600e3) // Beijing
    when = `；这次登录在 ${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`
  }
  return `Loomy 登录态已失效（${said || "code=100002"}${when}），请重新登录`
}


// the chat models the live /api/v1/models returned on 2026-10-16 (the image
// models come from the live list only; the loader draws with them through
// /images/generations, #609). The live list replaces or extends this —
// entries here only make the picker usable before the first sign-in.
// 1.0.10：官方倍率（来源 johor 官方包 README / 厂商 docs，2027-01-01 核对）。宿主 info() 合并 config 静态模型时会剥掉 rate/rateWas/free，
// 所以每个返回给宿主的模型对象都必须显式带这些字段（applyFeeFields），绝不裸返回 p.models。
// spark-x2.6 自 2026-11-20 起计费 x2.5，绝不能标 free。Hy4-Flash / auto 官方未公布倍率，不编。
const KNOWN_RATES = {
  "spark-x2.6": { rate: 2.5 },
  "spark-x": { free: true, rateWas: 2.5 },
  "deepseek-v4.1-flash": { rate: 2.0 },
  "deepseek-v4.1-flash-1214": { rate: 2.0 },
  "deepseek-v4.1-flash-1017": { rate: 2.0 },
  "deepseek-v4-flash-0731": { rate: 3.0 },
  "minimax-m3": { rate: 4.0 },
  "kimi-k2.6": { rate: 6.5 },
  "qwen-3.8-max": { rate: 12.0 },
  "glm-5.3-flash": { rate: 0.8 },
  "qwen3.8-flash": { rate: 0.8 },
  "mimo-v2.5": { rate: 3.3 },
}
function knownRateOf(id) {
  const k = String(id ?? "").trim().toLowerCase()
  return KNOWN_RATES[k] ?? null
}
const STATIC_MODELS = {
  "DeepSeek-V4.1-Flash": { name: "DeepSeek V4.1 Flash (x2.0)", rate: 2.0, limit: { context: 1_000_000, output: 393_216 } },
  "deepseek-v4-flash-0731": { name: "DeepSeek V4 Flash 0731 (x3.0)", rate: 3.0, limit: { context: 200_000, output: 384_000 } },
  "MiniMax-M3": { name: "MiniMax M3 (x4.0)", rate: 4.0, limit: { context: 200_000, output: 512_000 } },
  "Kimi-k2.6": { name: "Kimi k2.6 (x6.5)", rate: 6.5, limit: { context: 262_144, output: 65_536 } },
  "qwen-3.8-max": { name: "Qwen 3.8 Max (x12.0)", rate: 12.0, limit: { context: 200_000, output: 65_536 } },
  "GLM-5.3-Flash": { name: "GLM 5.3 Flash (x0.8)", rate: 0.8, limit: { context: 1_048_576, output: 131_072 } },
  "qwen3.8-flash": { name: "qwen 3.8 flash (x0.8)", rate: 0.8, limit: { context: 1_000_000, output: 131_072 } },
  "spark-x": { name: "Spark-X2.5 (限时免费)", free: true, rateWas: 2.5, limit: { context: 200_000, output: 65_536 } },
  "mimo-v2.5": { name: "MiMo V2.5 (x3.3)", rate: 3.3, limit: { context: 200_000, output: 131_072 } },
  auto: { name: "自动 · 均衡" },
}

// the client's _makeBase() envelope for the account domain
const makeBase = () => ({
  appid: appId(),
  modelid: "Web",
  version: "1.0.0",
  devid: "web",
  ua: "Loomy|Desktop|Electron|macOS",
  traceid: [...createHash("md5").update(randomUUID()).digest().slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join(""),
})

// ── what Loomy 2.0's own client puts on a model request ────────────────────
//
// Loomy 2.0.0 (loomy-desktop-v2, 2026-12) names itself on every request to
// its model service: X-Loomy-Client is a fixed contract with the service's
// request fingerprint (the client's src/adapters/models/client-identity.js,
// "loomy-core docs/2026-11-27-desktop-client-fingerprint.md"), set on each
// request that carries the sign-in (core-fetch.js); X-Loomy-Kernel names the
// agent behind it, pi/1.4.0 for the default one (harness/shared/
// kernel-identity.js, model-proxy.js). A chat also carries a W3C traceparent,
// TurnId (which the service adds a turn's points up by) and the install's
// X-Loomy-Device-ID, `desktop-<uuid>` (official-provider-headers.js,
// device-id-store.js); a draw names its purpose (images/provider.js). The
// plugin had none of these (#1970). The device id is one per account, made
// from its user id. It is never the Loomy install's own (~/.loomy/device-id),
// which 0.1.23 and 0.1.24 sent: the client sends that id with the install's
// device evidence, which a plugin can't have, and the plugin sent it for
// every account, so what Loomy holds against these requests would land on
// the user's own client too (#2779).
//
// Loomy 2.0.2 also names the conversation and the reply on a chat (#2779,
// read from the reporter's LOOMY_LLM_DEBUG_PROXY log): chatid, the same for
// every turn of a conversation, and msgid, new for each reply. chatid here is
// made from the conversation magpie or the agent names (x-magpie-session),
// hashed with the account, so it says nothing of the id it came from.
//
// Not sent: X-Loomy-Device-Token and X-Loomy-Risk-Authorized. The token is
// the client's device evidence, made by a risk-check SDK in a browser window
// for that install; a plugin can't have one, and claiming it was checked
// without one would be a false statement to Loomy's risk control.
const CLIENT_VERSION = "2.0.0"
const KERNEL = "pi/1.4.0"
const hex = (n) => randomUUID().replaceAll("-", "").slice(0, n)
function deviceId(a) {
  const who = String(a?.userId || a?.uid || a?.accountId || "").trim()
  if (!who) return null
  const h = createHash("sha256").update(`loomy-device:${who}`).digest("hex")
  // a v4-shaped uuid, as the client's randomUUID() gives
  const v = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)
  return `desktop-${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`
}
function clientHeaders(a, { kernel = true, purpose } = {}) {
  const device = deviceId(a)
  return {
    "X-Loomy-Client": `loomy-desktop/${CLIENT_VERSION}`,
    ...(kernel ? { "X-Loomy-Kernel": KERNEL } : {}),
    ...(purpose ? { "X-Loomy-Request-Purpose": purpose } : {}),
    traceparent: `00-${hex(32)}-${hex(16)}-01`,
    TurnId: randomUUID(),
    ...(device ? { "X-Loomy-Device-ID": device } : {}),
  }
}

// the headers an agent or magpie names its conversation in, first magpie's
const CONVERSATIONS = ["x-magpie-session", "x-magpie-conversation", "x-session-id", "x-session-affinity"]
// chats of each account that name no conversation share one chatid for as
// long as this runs, as one open conversation in the client does
const loneChats = new Map() // account → UUID
// uuidOf is a version 4 UUID made of the hash of s and the account
function uuidOf(s, who) {
  const b = createHash("sha256").update("loomy chat\0").update(String(who)).update("\0").update(String(s)).digest().subarray(0, 16)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const x = b.toString("hex")
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`
}
// chatHeaders are chatid and msgid for a chat of account a that came with
// headers h (a Headers)
function chatHeaders(a, h) {
  const who = String(a?.userId || a?.uid || a?.accountId || a?.access || "")
  const named = CONVERSATIONS.map((k) => h?.get(k)?.trim()).find(Boolean)
  let chatid
  if (named) chatid = uuidOf(named, who)
  else {
    if (!loneChats.has(who)) loneChats.set(who, randomUUID())
    chatid = loneChats.get(who)
  }
  return { chatid, msgid: randomUUID() }
}
function headersOf(input, init) {
  try {
    return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  } catch {
    return new Headers()
  }
}

// ── small helpers ──────────────────────────────────────────────────────────

const toNum = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}
// 1.0.10：同时认识 OpenAI 形 {error:{message,code}} 信封，否则 200 里的错误会被当成功放行。
const codeOf = (payload) => String(payload?.code ?? payload?.error?.code ?? "").trim()
const messageOf = (payload) => String(payload?.desc ?? payload?.message ?? payload?.error?.message ?? payload?.msg ?? "").trim()

// ── 1.0.10 限流/过载治理 ────────────────────────────────────────────────────
// 上游是共享池（iflytek-spark-loomy-2）：1–2 并发就间歇回 429「模型服务当前繁忙」（无 Retry-After）或 200 信封限流码。
// 1.0.9 直接透传 429 会让 Magpie 网关落 failRate 账号级 60s 起阶梯冷却并连坐整号所有模型（「用一下就限流」）。
// 这里在插件内做：全 Loomy 账号共享的 FIFO 并发闸 + 最小发车间隔 + 池级退避 + 重试吸收；耗尽后才回
// 503 + "overloaded"（网关 restOverload 只冷该账号该模型 30s 阶梯）。积分/额度不足绝不吸收（立即透传给网关轮换账号）。
const CREDIT_WORDS = /积分.{0,8}(不足|余额不足|用完|耗尽|不够)|余额不足|欠费|请充值|insufficient.?(quota|balance|credit)|credits? (are )?exhausted|quota.?exceeded|out of credits|payment required/i
function isCreditRefusal({ status, code, said }) {
  const s = String(said ?? "")
  const c = String(code ?? "")
  if (CREDIT_WORDS.test(s)) return true
  if (Number(status) === 402) return true
  if (/积分|余额|欠费|充值/.test(s)) return true
  if (/insufficient_quota|quota_exceeded|balance/i.test(c)) return true
  return false
}
const LOOMY_MAX_CONCURRENT = (() => {
  const n = Number(process.env.LOOMY_MAX_CONCURRENT)
  return Number.isFinite(n) && n >= 1 ? Math.min(3, Math.floor(n)) : 2
})()
const LOOMY_MIN_GAP_MS = 700
const LOOMY_RETRY_BUDGET_MS = 30_000
const LOOMY_BACKOFFS_MS = [1500, 3000, 5000, 8000]
const __loomyLimiter = (() => {
  if (globalThis.__loomyLimiterState) return globalThis.__loomyLimiterState
  const st = {
    active: 0,
    queue: [],
    nextStartAt: 0,
    poolBlockedUntil: 0,
    maxConcurrent: LOOMY_MAX_CONCURRENT,
    aborted: { value: false },
  }
  globalThis.__loomyLimiterState = st
  return st
})()
const abortedSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortErr())
    let t = null
    const onAbort = () => {
      if (t) clearTimeout(t)
      reject(abortErr())
    }
    t = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
const releasePermit = (st) => {
  st.active = Math.max(0, st.active - 1)
  const next = st.queue.shift()
  if (next) next()
}
const abortErr = () => Object.assign(new Error("aborted"), { name: "AbortError" })
async function acquirePermit(st, signal, now = Date.now) {
  for (;;) {
    if (signal?.aborted) throw abortErr()
    const t = now()
    if (st.active < st.maxConcurrent && t >= st.poolBlockedUntil && t >= st.nextStartAt) {
      st.active++
      st.nextStartAt = t + LOOMY_MIN_GAP_MS + Math.floor(Math.random() * 250)
      return
    }
    if (st.active < st.maxConcurrent) {
      const until = Math.max(st.poolBlockedUntil, st.nextStartAt)
      await abortedSleep(Math.max(10, Math.min(until - t, 250)), signal)
      continue
    }
    await new Promise((resolve, reject) => {
      let settled = false
      const wake = () => {
        if (settled) return
        settled = true
        signal?.removeEventListener?.("abort", onAbort)
        resolve()
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        const i = st.queue.indexOf(wake)
        if (i >= 0) st.queue.splice(i, 1)
        reject(abortErr())
      }
      st.queue.push(wake)
      signal?.addEventListener?.("abort", onAbort, { once: true })
    })
  }
}
function releaseOnStreamEnd(st, res, signal) {
  // 单 reader 包装（不用 tee），读完成/取消/出错/客户端取消都释放 permit
  const src = res.body
  if (!src) { releasePermit(st); return res }
  let released = false
  const done = () => { if (!released) { released = true; releasePermit(st) } }
  const reader = src.getReader()
  signal?.addEventListener?.("abort", done, { once: true })
  const wrapped = new ReadableStream({
    async pull(controller) {
      try {
        const { done: d, value } = await reader.read()
        if (d) { done(); controller.close(); return }
        controller.enqueue(value)
      } catch (e) { done(); controller.error(e) }
    },
    async cancel(reason) {
      try { await reader.cancel(reason) } catch {}
      done()
    },
  })
  const out = new Response(wrapped, { status: res.status, statusText: res.statusText, headers: res.headers })
  // 响应标志透传（如 url/redirected）
  return out
}
// 给失败尝试做指数退避；尊重上游给的小 retry-after（≤15s）
function backoffDelayMs(attempt, retryAfterSec) {
  const base = LOOMY_BACKOFFS_MS[Math.min(attempt, LOOMY_BACKOFFS_MS.length - 1)]
  const jitter = Math.floor(Math.random() * 400)
  let d = base + jitter
  if (retryAfterSec && Number.isFinite(retryAfterSec)) d = Math.max(d, Math.min(retryAfterSec, 15) * 1000)
  return d
}
const retryAfterOf = (res) => {
  const ra = res?.headers?.get?.("retry-after")
  const n = Number(ra)
  return Number.isFinite(n) && n > 0 ? n : 0
}

const beijingMidnight = () => Math.floor((Date.now() + 8 * 3600e3) / 86400e3) * 86400e3 + 86400e3 - 8 * 3600e3

// the vendor's business day, YYYY-MM-DD in Asia/Shanghai (UTC+8 all year),
// as the check-in's businessDate: worked from the instant, never from the
// machine's own zone, so a computer in UTC or UTC-11 asks for Beijing's day
const businessDate = (now = Date.now()) => new Date(now + 8 * 3600e3).toISOString().slice(0, 10)

// the website session as kept: the value of the loomy_web_session cookie. A
// paste of `loomy_web_session=…` or of a whole Cookie header is cut to that
// value; anything that can't sit in a Cookie header is no session ("")
function webSessionOf(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  const named = /(?:^|;\s*)loomy_web_session=([^;]*)/.exec(s)
  const v = (named ? named[1] : s).trim()
  if (!v || /[\s;,"\\\x00-\x1f\x7f]/.test(v)) return ""
  return v
}

// what a refused check-in's reply said: its error code and message as
// fields, else the first ~200 characters of its body
function webSaid(payload, text) {
  const e = payload?.error
  const words = [typeof e === "string" ? e : e?.code, e?.message, payload?.code, payload?.message, payload?.msg]
    .filter((x) => (typeof x === "string" && x.trim()) || typeof x === "number")
    .map((x) => String(x).trim())
  if (words.length) return [...new Set(words)].join(" ")
  const said = String(text ?? "").replace(/\s+/g, " ").trim()
  return said.length > 200 ? said.slice(0, 200).trimEnd() + "…" : said
}

// where a web session goes in for an account signed in already: its row's
// ⋯ › 重新登录 in magpie, the web session only, the sign-in kept (#2764)
const WEB_ONLY_WAY = "在 magpie 这个账号那一行的 ⋯ › 重新登录 里选「只更新网页会话」填入，账号和登录不变"
const NO_WEB_SESSION =
  `未签到：Loomy 的每日签到要用网页会话 loomy_web_session，这个账号没有。请在 loomy.xunfei.cn 网页登录，从浏览器 Cookie 复制 loomy_web_session 的值，${WEB_ONLY_WAY}（客户端登录的 session 不能代替它）`

// totalOf is the account's whole credits as the window routing reads: the
// daily wallet (spent of its limit when the vendor tells the pair, else only
// what is left) and the permanent balance added up. Spent is what the daily
// wallet has spent; the permanent balance has nothing spent to tell, so the
// total is spent of spent + left, and with nothing left it is all used. It
// renews with the daily wallet at Beijing midnight, when the daily credits
// left are lost (runsOutAt, runsOut), so routing spends those first. With
// the daily credits spent and permanent ones left, midnight loses nothing,
// so the total names no reset: smart routing puts an account whose reset
// does lose credits first (plugins#1153). Used up, it names midnight, when
// it is back. null with neither wallet told.
const fmtPoints = (n) => {
  const num = Number(n)
  if (!Number.isFinite(num)) return String(n)
  return num.toLocaleString("zh-CN", { maximumFractionDigits: 2 })
}

function totalOf(dailyWallet, dailyLeft, permanent) {
  if (dailyLeft == null && permanent == null) return null
  // 钱包余额口径：金额是「剩余多少积分」，绝不和「已用量」混算（此前把剩余 2000 当已用去凑 limit=14544，
  // 导致「已用 13.75% / 2000」与「共 12,544」自相矛盾）。
  // 与 workbuddy 等钱包展示一致：balance + balanceText，不画误导性的用量条。
  const left = Math.round((Math.max(0, dailyLeft ?? 0) + Math.max(0, permanent ?? 0)) * 100) / 100
  const w = {
    name: "可用积分合计",
    balance: left,
    balanceText: `剩余 ${fmtPoints(left)} 积分`,
    unit: "积分",
    display: `剩余 ${fmtPoints(left)} 积分`,
  }
  return w
}

class SignedOut extends Error {}
const expired = (message) => Object.assign(new Error(message), { signIn: "expired" })

const errorResponse = (status, message, extraHeaders = null, code = null) =>
  new Response(JSON.stringify({ error: { message, ...(code ? { code, type: status === 429 ? "rate_limit_error" : "api_error" } : {}), status } }), {
    status,
    headers: { "content-type": "application/json", ...(extraHeaders || {}) },
  })

// 1.0.10：最终透传统一写 503 + 英文 "overloaded"（不含额度/积分/余额/quota 词）。Magpie 网关 failure() 走 demandRefused→failOther
// →restOverload(c.restID()) 只冷该账号该模型 30s 阶梯，不连坐整号、不占账号级 rate 冷却阶梯、不触发 vendorTimed。
// opts.overloaded=true 时改写为这种形态；opts.status 可改状态码；不再无依据地给 429 补 Retry-After:15 / 503 补 10。
function overloadedResponse(said) {
  const words = String(said ?? "").replace(/\s+/g, " ").trim().slice(0, 600) || "no detail"
  return errorResponse(503, `Loomy upstream is overloaded (capacity busy, please retry shortly): ${words}`, { "x-magpie-sign-in": "kept", "retry-after": "10" })
}

// Non-auth upstream errors pass status through and always keep the sign-in. Only AUTH_CODES say expired.
// opts.overloaded: 网关侧按「厂商过载」处理（503+overloaded）；opts.status 覆盖状态码；opts.code 覆盖 code；opts.retryAfter 显式给出才附 Retry-After。
async function upstreamErrorPassthrough(res, prefix, preReadBody, opts = null) {
  const raw = preReadBody !== null && preReadBody !== undefined ? preReadBody : await res.text().catch(() => "")
  let said = ""
  try { said = messageOf(JSON.parse(raw)) } catch {}
  const headers = { "content-type": "application/json", "x-magpie-sign-in": "kept" }
  let upCode = opts?.code ?? null
  try { const pj = JSON.parse(raw); if (upCode == null) upCode = pj?.error?.code ?? pj?.code ?? null } catch {}
  const st = opts?.status ?? res.status
  const ra = res.headers.get("retry-after")
  if (opts?.retryAfter != null) headers["retry-after"] = String(opts.retryAfter)
  else if (ra && !opts?.overloaded) headers["retry-after"] = ra
  const bodyText = said || raw.slice(0, 4096) || "无错误说明"
  if (opts?.overloaded) {
    return errorResponse(st, `${prefix} (overloaded, capacity busy): ${bodyText}`, headers, upCode ?? undefined)
  }
  return new Response(JSON.stringify({
    error: {
      message: `${prefix}: ${bodyText}`,
      type: st === 429 ? "rate_limit_error" : "api_error",
      code: upCode ?? (st === 429 ? "rate_limit_error" : undefined),
      status: st,
    },
  }), { status: st, headers })
}

/**
 * 「内容太长了，请精简输入或开启新对话」 does not name 「上下文」, so magpie
 * versions before v0.1.2189 do not match it with `tooLongRe`
 * (`internal/gateway/gateway.go`): the try is filed as an error that rests the
 * account, the group's other members are never asked, and the whole turn fails.
 *
 * This rewrites the wording to one `tooLongRe` knows, so the agent compacts
 * instead of the turn failing. The status code is passed through unchanged:
 * whether the request is really over length or the upstream is merely busy is
 * not something this plugin can tell from the body, and guessing wrong (turning
 * a real overflow into a 502) makes magpie retry every account and end the turn
 * in 502.
 *
 * v0.1.2189 and later already match this wording in the host, so this is a
 * fallback for older hosts.
 *
 * ⚠ History: the 502 branch was removed on review. A fixed character threshold
 * knows nothing about the model's own window (Kimi-k2.6 is 262,144 tokens, but
 * 1.5M ASCII characters is already ~375k tokens), so it reported genuine
 * over-length requests as upstream failures — magpie then retried every account
 * and the turn ended in 502. This version only rewrites the wording; it never
 * changes the status.
 */
const TOO_LONG_SAID = /内容太长(了)?|内容过长/
const TOO_LONG_REWORDED = "上下文超出长度限制"

function retryableRefusal(status, body) {
  if (status !== 400 && status !== 413 && status !== 422) return null
  if (!TOO_LONG_SAID.test(body)) return null
  return new Response(body.replace(TOO_LONG_SAID, TOO_LONG_REWORDED), {
    status,
    headers: { "content-type": "application/json", "x-magpie-sign-in": "kept", "x-loomy-vendor-status": String(status) },
  })
}

/**
 * Loomy's gateway refuses a request over its size limit with a 400 whose words
 * say nothing of size: 「请求有误，请重试；若多次出现请更新应用版本」
 * ("the request is wrong, try again; if it keeps happening update the app").
 *
 * Measured against loomyad.xunfei.cn on 2026-12-11 and 12-12, four accounts,
 * every rate-limited 429 retried rather than counted:
 *
 * - Everything given to the model is counted: the messages' contents (the
 *   system message among them) and the tools' schemas. A request of 3,000,000
 *   bytes of message content alone is answered; the same content with ~1.9 MB
 *   of tool schemas beside it is refused. An agent that writes large files
 *   puts most of its bytes in `tool_calls[].function.arguments`, and those
 *   count too — a session refused at ~4.5 MB of body had 35K tokens of system
 *   prompt and 17K of tool schemas in it.
 * - It is not the characters: 1M CJK characters (three times the bytes of the
 *   same ASCII ones) are refused where the ASCII are answered.
 * - It is not the JSON that wraps it: the same request, pretty-printed so the
 *   body is the same size but the content shorter, is answered.
 * - One message of 3,145,476 bytes of content is answered and one of
 *   3,145,477 is refused, every time; a body of that content is 3,145,623
 *   bytes.
 *
 * magpie reads such a 400 as the request's own fault and ends the turn with
 * it: the words match neither of the host's patterns — not `tooLongRe` (the
 * conversation's length) nor `bodyCapWords` (the body's bytes) — so the agent
 * is never told to compact and the group's other members are never asked,
 * while a member that holds the request would have answered it. A session
 * whose tool results, tool schemas and images carry it past the limit loses
 * every turn that way (#2083).
 *
 * So a 400 that came with a request over the limit is said as what it is: the
 * request's bytes over Loomy's ~3 MiB, in Loomy's own words beside them. The
 * status is 413, the one the host reads as a body's bytes being over a cap
 * (`byteCapRefusal`), so magpie does what it does for any provider's cap: it
 * learns the cap, fits later requests under it (the oldest images of the
 * history left out), and asks the group's other members for a request this
 * one can't take.
 *
 * `sent` is the body this plugin sends — everything the gateway counts plus
 * the JSON around it, a few hundred bytes more. The cap is 3 MiB less a
 * little room, so a request the gateway refuses is counted and one it answers
 * is not; the room costs nothing, a session over the limit being over it by
 * megabytes.
 *
 * A 400 under that size is something else — a model that is gone, a tool
 * schema the gateway can't read — and is left as it came, and a refusal that
 * names its own cause is left as it came whatever the size.
 */
const BODY_CAP = 3 * 1024 * 1024 - 4096 // bytes of body Loomy still answers, with room
// the refusal Loomy answers a request over its limit with, and the one it
// answers a request it can't read with; the first is told as what it is, the
// second only when the request was over the limit
const CAP_SAID = /请求有误，请重试|若多次出现请更新应用版本/

// vendorSaid is the message Loomy's own envelope carries: 「请求有误，请重试；
// 若多次出现请更新应用版本」, so the agent is told what it said as well as the
// size. The envelope is the one Loomy answers with: {"error":{"message":…}}.
function vendorSaid(body) {
  try {
    const said = JSON.parse(body)?.error?.message
    if (typeof said === "string" && said.trim()) return said.trim()
  } catch {}
  return "no reason given"
}

function bodyCapRefusal(status, body, sent) {
  if (status !== 400 && status !== 413 && status !== 422) return null
  if (sent <= BODY_CAP) return null
  if (!CAP_SAID.test(body)) return null
  return new Response(
    JSON.stringify({
      error: {
        message: `request body is too large: the request is ${(sent / 1048576).toFixed(1)} MB, over the 3 MB Loomy takes in one request (Loomy said: ${vendorSaid(body)})`,
        type: "request_too_large",
        param: null,
        code: 413,
        metadata: { provider_name: "iflytek-spark-loomy-2" },
      },
    }),
    {
      status: 413,
      headers: {
        "content-type": "application/json",
        "x-magpie-sign-in": "kept",
        "x-loomy-vendor-status": String(status),
        "x-loomy-body-bytes": String(sent),
      },
    },
  )
}

// The gateway refuses a session with HTTP 200 and a business code, on the
// model paths as on the others: a made-up or dropped session on
// /api/v1/chat/completions, asked for a stream, got 200 application/json
// {"code":"100002","desc":"登录已失效，请重新登录"} (measured 2026-11-16).
// Passed through, that 200 was no answer for the agent, magpie didn't try
// the next account, and as a success it took the account's signed-out mark
// off, which the next usage read (100002) put back: the account was signed
// out and in again over and over (jenxingyoung on X, "轮着掉登录").
// So a JSON 200 with a code other than 000000 is a refusal: a sign-in code
// is a 401 that says the sign-in expired, and any other a 502 with the
// vendor's words. A model's own answer (an SSE stream, or a completion or
// a draw, neither of which has a top-level code) goes through as it came.
const REFUSAL_MAX = 64 << 10
async function businessRefusal(res, a) {
  const ct = res.headers.get("content-type") ?? ""
  if (!/json/i.test(ct) || /event-stream/i.test(ct)) return res
  const text = await res.text()
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const same = () => new Response(text, { status: res.status, statusText: res.statusText, headers })
  if (text.length > REFUSAL_MAX) return same()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    return same()
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return same()
  const code = codeOf(payload)
  if (!code || code === OK) return same()
  const said = messageOf(payload)
  if (AUTH_CODES.has(code)) {
    const r = errorResponse(401, lapsedText(a, said || `code=${code}`))
    r.headers.set("x-magpie-sign-in", "expired")
    return r
  }
  // 1.0.10：200 信封里的容量型繁忙/限流一律按厂商过载给 503+overloaded（只冷该账号该模型），不再给 429+Retry-After:15 连坐整号。
  const rawCode = String(payload?.code ?? payload?.error?.code ?? "")
  const httpSt = Number(payload?.httpStatus ?? payload?.status ?? payload?.error?.status) || 0
  const isRateText = /限流|请求过于频繁|过于频繁|频率|繁忙|稍后重试|too many|rate.?limit|overload|high demand/i.test(String(said || ""))
  if ((httpSt === 429 || (isRateText && !/登录/.test(String(said || "")))) && !isCreditRefusal({ status: httpSt, code: rawCode, said })) {
    return overloadedResponse(`${said || "限流/繁忙"}（code=${rawCode || httpSt}）`)
  }
  // [OI] 形 200 错误信封（{error:{message,code,status}}）带非容量错误的也绝不能当成功放行
  if (payload.error && typeof payload.error === "object" && !payload.choices) {
    const st0 = Number(payload.error.status) || 502
    const st = st0 >= 400 && st0 < 600 ? st0 : 502
    const hdrs = { "x-magpie-sign-in": "kept" }
    return errorResponse(st, `Loomy 返回错误：${said || "无错误说明"}`, hdrs, String(rawCode || "") || undefined)
  }
  const r = errorResponse(502, `Loomy 拒绝了请求：${said || "无错误说明"}（code=${code}）`, { "x-magpie-sign-in": "kept" }, rawCode || code)
  return r
}

// The gateway's verdict on a session is its business code: a made-up,
// dropped or missing token gets HTTP 200 with 100002 on every path (chat,
// draw, models, points and first-login; measured 2026-11-16 and again
// 2026-11-17), never a 401 or a 403. A 401 or 403 that doesn't carry a
// sign-in code came from something on the way, a proxy or a firewall
// turning the exit address away, and says nothing about the session.
// Read as "signed out", it marked a good account for sign-in again
// whenever the user's proxy was refused, a different account each time
// (jenxingyoung on X: four accounts on a proxy, "今天这个掉，明天那个掉").
// So such a status is a failure of this try that leaves the sign-in as it
// is ("kept"), and only a sign-in code in its body says the session ended.
async function deniedStatus(res, a) {
  const text = await res.text().catch(() => "")
  let code = ""
  let said = ""
  try {
    const payload = JSON.parse(text)
    code = codeOf(payload)
    said = messageOf(payload)
  } catch {}
  if (AUTH_CODES.has(code)) {
    const r = errorResponse(401, lapsedText(a, said || `code=${code}`))
    r.headers.set("x-magpie-sign-in", "expired")
    return r
  }
  const r = errorResponse(502, deniedText(res.status, said || text))
  r.headers.set("x-magpie-sign-in", "kept")
  return r
}

function deniedText(status, said) {
  const words = String(said ?? "").replace(/\s+/g, " ").trim().slice(0, 300)
  return `Loomy 网关返回 HTTP ${status}，不是登录失效（Loomy 的登录失效是 HTTP 200 加业务码 100002），多半是代理或网络拦截了这次请求${words ? `：${words}` : ""}`
}

// 1.0.10：chat 专用尝试函数，受池级限流器管辖，带可重试判定与 200 信封限流检测。
// 返回值：{ kind: "done", res } 表示已可交付（含 businessRefusal/__usageGuard 后）；
//        { kind: "retry", delayMs, note } 表示本次失败可重试；
//        { kind: "abort" } 客户端已取消（原样 rethrow）；
//        { kind: "final", res } 已构造好最终 Response（不可重试）。
async function loomyChatOnce({ limiter, input, init, chat, body, sent, now, modelBase, clientHeaders, chatHeaders, getAuth, a, sessionRef }) {
  const signal = init.signal
  let permitHeld = false
  try {
    await acquirePermit(limiter, signal)
    permitHeld = true
    const nowAuth = (await getAuth()) ?? a
    const session = nowAuth?.access ?? a?.access ?? sessionRef?.session
    if (!session) return { kind: "final", res: errorResponse(401, "Loomy 登录态缺失，请重新登录") }
    let res
    try {
      res = await fetch(`${modelBase()}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json;charset=utf-8",
          Accept: "text/event-stream",
          token: session,
          Authorization: `Bearer ${session}`,
          ...clientHeaders(nowAuth),
          ...chatHeaders(nowAuth, headersOf(input, init)),
        },
        body,
        signal,
      })
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") { releasePermit(limiter); permitHeld = false; return { kind: "abort", error: e } }
      releasePermit(limiter); permitHeld = false
      return { kind: "retry", note: `network: ${e?.message ?? e}` }
    }
    if (res.status === 401 || res.status === 403) {
      releasePermit(limiter); permitHeld = false
      return { kind: "final", res: await deniedStatus(res, nowAuth) }
    }
    if (!res.ok) {
      const raw = await res.text().catch(() => "")
      releasePermit(limiter); permitHeld = false
      // 额度/积分不足：绝不吸收，立即透传给网关轮换账号
      const parsed = (() => { try { return JSON.parse(raw) } catch { return null } })()
      const said = parsed ? messageOf(parsed) : raw.slice(0, 400)
      const code = parsed ? (codeOf(parsed) || "") : ""
      if (isCreditRefusal({ status: res.status, code, said })) {
        const hdr = { "content-type": "application/json", "x-magpie-sign-in": "kept" }
        if (parsed) return { kind: "final", res: upstreamErrorPassthrough(res, `Loomy 上游返回 ${res.status}`, raw) }
        return { kind: "final", res: errorResponse(res.status === 402 ? 402 : res.status, `Loomy 额度不足：${said || raw.slice(0, 400) || "无错误说明"}`, hdr) }
      }
      const refusal = retryableRefusal(res.status, raw)
      if (refusal) return { kind: "final", res: refusal }
      const capped = bodyCapRefusal(res.status, raw, sent)
      if (capped) return { kind: "final", res: capped }
      // 容量/限流/过载：可重试
      const isBusy = res.status === 429 || res.status === 503 || res.status === 529 || res.status === 502 || res.status === 504
      const ra = retryAfterOf(res)
      if (isBusy) {
        const d = backoffDelayMs(0, ra)
        return { kind: "retry", delayMs: d, retryAfter: ra, note: `HTTP ${res.status}${said ? `: ${said.slice(0, 120)}` : ""}` }
      }
      return { kind: "final", res: upstreamErrorPassthrough(res, `Loomy 上游返回 ${res.status}`, raw) }
    }
    // 200：检查 content-type；JSON 可能是 200 信封错误（限流/登录失效），SSE 直接交付但先挂 permit 释放
    const ct = res.headers.get("content-type") ?? ""
    if (/event-stream/i.test(ct)) {
      const wrapped = releaseOnStreamEnd(limiter, res, signal)
      permitHeld = false // 移交到流结束
      const guarded = await businessRefusal(wrapped, nowAuth)
      return { kind: "final", res: __usageGuard.wrap(guarded, chat) }
    }
    if (/json/i.test(ct)) {
      const text = await res.text()
      const headers = new Headers(res.headers)
      headers.delete("content-length"); headers.delete("content-encoding")
      let payload = null
      try { payload = JSON.parse(text) } catch {}
      const code = payload ? codeOf(payload) : ""
      const said = payload ? messageOf(payload) : ""
      const httpSt = payload ? Number(payload.httpStatus ?? payload.status ?? payload.error?.status) || 0 : 0
      const isErrEnvelope = payload && typeof payload === "object" && !Array.isArray(payload) && (code || payload.error) && code !== OK
      if (isErrEnvelope) {
        releasePermit(limiter); permitHeld = false
        if (AUTH_CODES.has(code)) {
          const r = errorResponse(401, lapsedText(nowAuth, said || `code=${code}`))
          r.headers.set("x-magpie-sign-in", "expired")
          return { kind: "final", res: r }
        }
        if (isCreditRefusal({ status: httpSt, code, said })) {
          const st = Number(payload?.status ?? payload?.error?.status) || 402
          const r = errorResponse(st, `Loomy 额度不足：${said || "无错误说明"}（code=${code}）`, { "x-magpie-sign-in": "kept" }, code || undefined)
          return { kind: "final", res: r }
        }
        const isRateText = /限流|请求过于频繁|过于频繁|频率|繁忙|稍后重试|too many|rate.?limit|overload|high demand/i.test(said) && !/登录/.test(said)
        if (httpSt === 429 || isRateText) {
          return { kind: "retry", note: `200-envelope rate: ${said.slice(0, 120)}`, envelopeRate: true }
        }
        const st0 = Number(payload?.error?.status) || 502
        const st = st0 >= 400 && st0 < 600 ? st0 : 502
        return { kind: "final", res: errorResponse(st, `Loomy 返回错误：${said || "无错误说明"}（code=${code}）`, { "x-magpie-sign-in": "kept" }, code || undefined) }
      }
      // 正常 JSON 响应：释放 permit，交回原始 body
      releasePermit(limiter); permitHeld = false
      const rebuilt = new Response(text, { status: res.status, statusText: res.statusText, headers })
      return { kind: "final", res: __usageGuard.wrap(rebuilt, chat) }
    }
    // 其他 content-type：当作流，绑定 permit 释放
    const wrapped = releaseOnStreamEnd(limiter, res, signal)
    permitHeld = false
    return { kind: "final", res: __usageGuard.wrap(await businessRefusal(wrapped, nowAuth), chat) }
  } catch (e) {
    if (permitHeld) releasePermit(limiter)
    if (signal?.aborted || e?.name === "AbortError") return { kind: "abort", error: e }
    return { kind: "retry", note: `exception: ${e?.message ?? e}` }
  }
}

// 1.0.10 重试吸收循环：预算 30s、最多 5 轮；池级退避在所有等待者间共享；耗尽后回 503 overloaded。
async function loomyChatWithRetry(args) {
  const { init, getAuth, a } = args
  const signal = init.signal
  const limiter = __loomyLimiter
  const started = Date.now()
  let attempt = 0
  let lastNote = ""
  for (;;) {
    if (signal?.aborted) throw abortErr()
    const r = await loomyChatOnce({ ...args, limiter })
    if (r.kind === "abort") throw r.error
    if (r.kind === "final") return r.res
    lastNote = r.note || lastNote
    // 此轮失败：若为容量型，给共享池设置短退避，让后续等待者一起歇一会
    const delay = r.retryAfter != null ? Math.max(backoffDelayMs(attempt, r.retryAfter), backoffDelayMs(attempt)) : backoffDelayMs(attempt)
    const now = Date.now()
    if (r.retryAfter != null || /HTTP 429|HTTP 503|overload|rate/i.test(r.note || "")) {
      limiter.poolBlockedUntil = Math.max(limiter.poolBlockedUntil, now + Math.min(delay, 5000))
    }
    if (attempt >= LOOMY_BACKOFFS_MS.length || now - started >= LOOMY_RETRY_BUDGET_MS) {
      return overloadedResponse(lastNote || "upstream capacity busy")
    }
    if (now + delay - started > LOOMY_RETRY_BUDGET_MS + 2000) {
      return overloadedResponse(lastNote || "upstream capacity busy")
    }
    try {
      await abortedSleep(delay, signal)
    } catch (e) {
      throw e
    }
    attempt++
  }
}

async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : new TextDecoder().decode(b)
}

// ── the account domain's HMAC-SHA1 signature (agent2api sign.rs, itself a
// copy of the client's electron/xfyun/sign.js). Nine parts, \n-joined; the
// last two (signed headers, canonicalized headers) are always empty here.
// This is client-fingerprint reproduction, not a security boundary.

function escapeSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
}
function escapedPath(path) {
  let clean = path.startsWith("/") ? path : `/${path}`
  if (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1)
  return clean.split("/").map(escapeSegment).join("/")
}
function contentMD5(bodyString) {
  if (!bodyString) return ""
  return createHash("md5").update(bodyString).digest("base64")
}
function utcDateString() {
  return new Date().toUTCString()
}
function signHeaders(method, path, bodyString) {
  const md5 = contentMD5(bodyString)
  const date = utcDateString()
  const nonce = randomUUID() // with hyphens, as the client signs it
  const stringToSign = [method.toUpperCase(), escapedPath(path), "", md5, "application/json", date, nonce, "", ""].join("\n")
  const signature = createHmac("sha1", accessKeySecret()).update(stringToSign).digest("base64")
  const headers = {
    Authorization: `account ${accessKeyId()}:${signature}`,
    Date: date,
    Nonce: nonce,
    "Content-Type": "application/json",
  }
  if (md5) headers["Content-MD5"] = md5
  return headers
}

// one signed POST on the account domain (the login chain); the signature
// must cover the exact bytes sent, so the body is serialized once here
async function signedPost(pathname, body) {
  const bodyString = JSON.stringify(body)
  const res = await fetch(xfyunBase() + pathname, {
    method: "POST",
    headers: signHeaders("POST", pathname, bodyString),
    body: bodyString,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  })
  const payload = await res.json().catch(() => null)
  if (!payload) throw new Error(`Loomy 账号接口返回了无法解析的内容（HTTP ${res.status}）`)
  if (!res.ok) throw new Error(`Loomy 账号接口返回 HTTP ${res.status}: ${messageOf(payload)}`)
  return payload
}

// readReply is the body, or why it could not be read. "" is a body that
// arrived empty. A thrown read is not that, and must not be reported as
// one (plugins#2342).
async function readReply(res) {
  try {
    return { text: await res.text() }
  } catch (e) {
    const unread = e instanceof Error && e.message ? e.message : String(e)
    return { text: "", unread }
  }
}

// one request on the integration gateway with the session's double headers
// (the model and points gateways prefer different header names; the client
// sends both, and so does this)
async function tokenRequest(method, path, session, body, signal) {
  if (!session?.trim()) throw new SignedOut("Loomy 账号缺少 session")
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT)
  const init = {
    method,
    headers: { token: session, Authorization: `Bearer ${session}` },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  }
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  const res = await fetch(integrationBase() + path, init)
  const { text, unread } = await readReply(res)
  // a read that threw is not an empty body: reporting "" made a failed
  // points or models read look like the vendor said nothing (plugins#2342)
  // A 401/403 that could not be read has no sign-in code either, so it is
  // still the gateway's refusal, not a lapsed sign-in (deniedText).
  if (unread && (res.status === 401 || res.status === 403)) throw new Error(deniedText(res.status, `响应读不出来：${unread}`))
  if (unread) throw new Error(`Loomy 接口返回 HTTP ${res.status}，响应读不出来：${unread}`)
  if (res.status === 401 || res.status === 403) {
    // only a sign-in code says the session ended (deniedStatus)
    let payload = null
    try {
      payload = JSON.parse(text)
    } catch {}
    if (AUTH_CODES.has(codeOf(payload))) throw expired(messageOf(payload) || `code=${codeOf(payload)}`)
    throw new Error(deniedText(res.status, messageOf(payload) || text))
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  if (!res.ok) {
    // what the reply says, when it has no message field: the first ~200
    // characters of a body that isn't JSON, so a failed check-in's card and
    // magpie's log say more than the status (plugins#2342)
    let said = messageOf(payload)
    if (!said && !payload) {
      const head = text.trim().slice(0, 16384)
      said = (/^\s*</.test(head) ? head.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ") : head)
        .replace(/\s+/g, " ").trim()
      if (said.length > 200) said = said.slice(0, 200).trimEnd() + "…"
    }
    throw new Error(`Loomy 接口返回 HTTP ${res.status}${said ? `：${said}` : ""}`)
  }
  if (!payload) throw new Error("Loomy 接口返回了无法解析的内容")
  return payload
}


// a pasted session's account name: its last six characters, as the token
// tails other subscriptions show
function pastedName(session) {
  return `手动粘贴 ···${String(session).slice(-6)}`
}

// the phone number as the client normalizes it (agent2api login.rs)
function normalizePhone(raw) {
  const trimmed = String(raw ?? "").replace(/[\s-]/g, "")
  let digits = trimmed.replace(/^\+86/, "")
  if (digits.length === 13 && digits.startsWith("86")) digits = digits.slice(2)
  if (/^1[3-9]\d{9}$/.test(digits)) return digits
  return null
}

function maskPhone(phone) {
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`
}

// ── JSON import & account matching (yetone/magpie#10795) ───────────────────

function epochMs(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e11 ? Math.round(v * 1000) : Math.round(v)
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim())
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? Math.round(n * 1000) : Math.round(n)
    const t = Date.parse(v.trim())
    if (Number.isFinite(t) && t > 0) return t
  }
  return 0
}

function firstStr(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

// parseLoomyEntry normalizes one JSON object (Loomy desktop auth-session.json,
// dsh-connect-loomy / dsh-connect-desktop export record, magpie plugin-auth
// record, or a custom account JSON), returning null when it carries no session.
function parseLoomyEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const session = firstStr(raw, ["session", "access", "material", "token", "access_token", "accessToken"])
  if (!session) return null
  const userId = firstStr(raw, ["userId", "userid", "uid"])
  const phoneRaw = firstStr(raw, ["phone"])
  const phone = phoneRaw ? normalizePhone(phoneRaw) : null
  const label = firstStr(raw, ["accountId", "label", "name"])
  const accountId = phone ? maskPhone(phone) : label || phoneRaw || pastedName(session)
  const webRaw = firstStr(raw, ["webSession", "loomy_web_session", "web_session"])
  const webSession = webRaw ? webSessionOf(webRaw) : ""
  const signedInAt = epochMs(raw.signedInAt) || epochMs(raw.loginAt) || epochMs(raw.updatedAt) || epochMs(raw.addedAt)
  const expires = epochMs(raw.expires) || (signedInAt ? signedInAt + SESSION_TTL : 0)
  return { session, userId, accountId, webSession, signedInAt, expires }
}

// parseLoomyImportText accepts single account objects, arrays, {accounts:[…]},
// {bundle:{accounts:[…]}} (dsh-connect-loomy / dsh-connect-desktop), or a
// magpie plugin-auth.json map (taking only "loomy" and "loomy#…" entries).
function parseLoomyImportText(text) {
  const raw = String(text ?? "").trim()
  if (!raw) return { error: "JSON 内容为空" }
  let doc
  try {
    doc = JSON.parse(raw)
  } catch (e) {
    return { error: `JSON 解析失败：${e?.message ?? e}` }
  }
  const entries = []
  const collect = (node) => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) {
        const e = parseLoomyEntry(item)
        if (e) entries.push(e)
      }
      return
    }
    if (node.bundle && typeof node.bundle === "object") {
      collect(node.bundle)
      return
    }
    if (Array.isArray(node.accounts)) {
      collect(node.accounts)
      return
    }
    const single = parseLoomyEntry(node)
    if (single) {
      entries.push(single)
      return
    }
    for (const [k, v] of Object.entries(node)) {
      if (k !== ID && !k.startsWith(`${ID}#`)) continue
      const e = parseLoomyEntry(v)
      if (e) entries.push(e)
    }
  }
  collect(doc)
  if (!entries.length) {
    return {
      error: "没有从 JSON 中识别出 Loomy 账号（支持 Loomy 桌面端 auth-session.json、dsh-connect-loomy 导出的账号 JSON、单个或数组形式的 {session/access/material/token}）",
    }
  }
  return { entries }
}

const IMPORT_FROM = {
  en: "Loomy desktop auth-session.json, dsh-connect-loomy exported JSON, or Loomy account JSON (object, array, or {accounts: [...]})",
  froms: {
    zh: "Loomy 桌面端 auth-session.json、dsh-connect-loomy 导出的账号 JSON，或自定义 Loomy 账号 JSON（单个对象、数组或 {accounts: [...]}）",
    "zh-TW": "Loomy 桌面端 auth-session.json、dsh-connect-loomy 匯出的帳號 JSON，或自訂 Loomy 帳號 JSON（單一物件、陣列或 {accounts: [...]}）",
  },
}

// sameAccount tells magpie's host when two Loomy records are the same account
// (matched by userId/uid, or by identical gateway session token) so pasting or
// re-importing a session updates the existing account in place instead of
// creating a duplicate under pastedName.
function sameAccount(a, b) {
  if (!a || !b) return false
  const uidA = String(a.userId || a.uid || "").trim()
  const uidB = String(b.userId || b.uid || "").trim()
  if (uidA && uidB) return uidA === uidB
  const tokA = String(a.access || "").trim()
  const tokB = String(b.access || "").trim()
  return !!tokA && tokA === tokB
}

// ── chat body adaptation ───────────────────────────────────────────────────

// the thinking levels Loomy's client offers are low/medium/high; a wider
// level the agent asked is folded into them, off/none and unknowns are left
// off (agent2api mod.rs reasoning_patch)
function foldReasoning(body) {
  let changed = false
  const of = (v) => {
    if (v === "minimal" || v === "low") return "low"
    if (v === "medium") return "medium"
    if (v === "high" || v === "max") return "high"
    return null
  }
  if (typeof body.reasoning_effort === "string") {
    const folded = of(body.reasoning_effort)
    if (folded !== body.reasoning_effort) {
      if (folded) body.reasoning_effort = folded
      else delete body.reasoning_effort
      changed = true
    }
  }
  if (body.reasoning && typeof body.reasoning === "object" && typeof body.reasoning.effort === "string") {
    const folded = of(body.reasoning.effort)
    if (folded !== body.reasoning.effort) {
      if (folded) body.reasoning.effort = folded
      else delete body.reasoning.effort
      changed = true
    }
  }
  return changed
}

// the older deepseek models on Loomy (deepseek-v4-flash-0731) read
// images only as <image_base64> markers, not OpenAI image_url parts; their
// data-URI images are turned into the marker and merged into the text before
// them (agent2api images.rs). DeepSeek-V4.1-Flash takes image_url parts and
// reads the marker as plain text (10k prompt tokens, an empty reply), so it
// keeps the parts as sent (plugins#811), and so does deepseek-v4-flash-1017
// (plugins#1139). Loomy renames these freely, so only the old line the marker
// was made for gets it; any other DeepSeek id keeps OpenAI's shape.
function prefersTagFormat(model) {
  const m = String(model ?? "").toLowerCase().replace(/^.*\//, "")
  return /^deepseek-v4-flash(?:-0731)?$/.test(m)
}
function toTagText(part) {
  const kind = String(part?.type ?? "").trim().toLowerCase()
  if (kind !== "image_url" && kind !== "input_image") return null
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
  if (typeof url !== "string" || !url.startsWith("data:")) return null
  return `<image_base64>${url}</image_base64>`
}
function rewriteImagesToTags(body) {
  let converted = 0
  for (const message of body.messages ?? []) {
    if (!Array.isArray(message.content)) continue
    for (let i = message.content.length - 1; i >= 0; i--) {
      const tag = toTagText(message.content[i])
      if (!tag) continue
      message.content.splice(i, 1)
      const prev = i > 0 && message.content[i - 1]?.type === "text" ? message.content[i - 1] : null
      if (prev) prev.text += `\n${tag}`
      else if (message.content[i]?.type === "text") message.content[i].text = `${tag}\n${message.content[i].text}`
      else message.content.splice(i, 0, { type: "text", text: tag })
      converted++
    }
  }
  return converted
}

// the vendor's /models: OpenAI-shaped entries whose capabilities say what a
// model does, and whose display name ends in its point rate "(x3.0)"
// (agent2api models.rs)
function splitRateSuffix(name) {
  const trimmed = String(name ?? "").trimEnd()
  // 1.0.10：先剥掉「(限时免费)」「(免费)」「(free)」这类标记：绝不当成数字倍率，标 free。
  let working = trimmed
  let free = false
  let rateWas
  const freeTag = /\s*[（(]\s*(限时免费|免费|free)\s*[）)]\s*$/i
  if (freeTag.test(working)) {
    working = working.replace(freeTag, "").trimEnd()
    free = true
  }
  for (const [close, open] of [
    [")", "("],
    ["）", "（"],
  ]) {
    if (!working.endsWith(close)) continue
    const body = working.slice(0, -1)
    const at = body.lastIndexOf(open)
    if (at < 0) continue
    const inner = body.slice(at + 1).trim()
    if (!/^x\d+(\.\d+)?$/i.test(inner)) return { name: trimmed, rate: undefined }
    const bare = body.slice(0, at).trimEnd()
    const n = Number(inner.slice(1))
    if (n === 0) {
      // x0.0 实为免费限时档：标 free，不当倍率 0
      return { name: bare || trimmed, rate: undefined, free: true, rateWas }
    }
    if (free) return { name: bare || trimmed, rate: undefined, free: true, rateWas: n }
    return { name: bare || trimmed, rate: inner.toLowerCase() }
  }
  return { name: working || trimmed, rate: undefined, ...(free ? { free: true } : {}) }
}
// ── local usage guard: non-zero, realistic usage on chat responses ──────────
const __usageGuard = (() => {
  const num = (v) => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
    return Number.isFinite(n) ? n : 0;
  };
  function estTokens(text) {
    const s = String(text ?? "");
    let cjk = 0, other = 0;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) >= 0x2E80) cjk += 1;
      else other += 1;
    }
    return Math.max(1, cjk + Math.ceil(other / 4));
  }
  function pushText(out, v) {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) { for (const item of v) pushText(out, item); }
    else if (v && typeof v === "object") {
      if (typeof v.text === "string") out.push(v.text);
      else if (v.content !== undefined) pushText(out, v.content);
    }
  }
  function measureInput(body) {
    const b = body && typeof body === "object" ? body : {};
    const parts = [];
    if (Array.isArray(b.messages)) {
      for (const m of b.messages) {
        if (!m || typeof m !== "object") continue;
        pushText(parts, m.content);
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            if (tc && tc.function && tc.function.name) parts.push(String(tc.function.name));
            if (tc && tc.function && tc.function.arguments) parts.push(String(tc.function.arguments));
          }
        }
      }
    }
    if (b.system !== undefined) pushText(parts, b.system);
    if (b.instructions !== undefined) pushText(parts, b.instructions);
    if (typeof b.input === "string") parts.push(b.input);
    else if (Array.isArray(b.input)) {
      for (const item of b.input) {
        if (typeof item === "string") parts.push(item);
        else if (item && typeof item === "object") pushText(parts, item.content !== undefined ? item.content : item.text);
      }
    }
    let toolsText = "";
    if (b.tools !== undefined) { try { toolsText = JSON.stringify(b.tools) || ""; } catch {} }
    const combined = parts.join("\n") + (toolsText ? "\n" + toolsText : "");
    const chars = combined.length;
    return { chars, est: estTokens(combined), threshold: chars / 8 };
  }
  const outTextOf = (delta) => {
    if (!delta || typeof delta !== "object") return "";
    let s = "";
    if (typeof delta.content === "string") s += delta.content;
    else if (Array.isArray(delta.content)) { for (const p of delta.content) if (p && typeof p.text === "string") s += p.text; }
    if (typeof delta.reasoning_content === "string") s += delta.reasoning_content;
    if (typeof delta.reasoning === "string") s += delta.reasoning;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (tc && tc.function) {
          if (typeof tc.function.arguments === "string") s += tc.function.arguments;
          if (typeof tc.function.name === "string") s += tc.function.name;
        }
      }
    }
    return s;
  };
  function makeCalc(inputInfo) {
    let realPrompt = 0;
    let realCached = 0;
    let realCompletion = 0;
    let outCharsText = "";
    const noteUsage = (u) => {
      if (!u || typeof u !== "object") return;
      const p = num(u.prompt_tokens) || (num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens));
      if (p > 0) realPrompt = p;
      const cr = num(u.cache_read_input_tokens) || num(u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || num(u.cached_tokens);
      if (cr > 0) realCached = cr;
      const c = num(u.completion_tokens) || num(u.output_tokens);
      if (c > 0) realCompletion = c;
    };
    const noteOutput = (t) => { if (t) outCharsText += t; };
    const isPlausible = (p) => p > 0 && (inputInfo.threshold <= 0 || p >= inputInfo.threshold);
    const promptTokens = (u) => {
      const uPrompt = num(u && u.prompt_tokens);
      const cached = num(u && u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || num(u && u.cached_tokens) || realCached;
      const goodReal = isPlausible(realPrompt) ? realPrompt : 0;
      let p = uPrompt > 0 ? uPrompt : goodReal;
      if (!isPlausible(p)) p = Math.max(uPrompt, goodReal, inputInfo.est, 1);
      if (p < cached) p = cached;
      return Math.max(1, Math.round(p));
    };
    const completionTokens = (u, fallbackObj) => {
      const uComp = num(u && u.completion_tokens);
      const alt = fallbackObj ? num(fallbackObj.completion_tokens) || num(fallbackObj.output_tokens) : 0;
      const base = uComp > 0 ? uComp : alt > 0 ? alt : Math.max(realCompletion, estTokens(outCharsText), 1);
      return Math.max(1, Math.round(base));
    };
    const openaiUsage = (u, fallbackObj) => {
      const base = u && typeof u === "object" ? u : {};
      const p = promptTokens(base);
      const c = completionTokens(base, fallbackObj);
      return { ...base, prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
    };
    const anthropicUsage = (u) => {
      const base = u && typeof u === "object" ? u : {};
      const cr = num(base.cache_read_input_tokens) || realCached;
      const cc = num(base.cache_creation_input_tokens);
      const rawIn = num(base.input_tokens);
      const goodReal = isPlausible(realPrompt) ? realPrompt : 0;
      let totalIn = rawIn > 0 ? (rawIn + num(base.cache_read_input_tokens) + cc) : (goodReal || 0);
      if (!isPlausible(totalIn)) totalIn = Math.max(totalIn, goodReal, inputInfo.est, 1);
      if (totalIn < cr) totalIn = cr;
      const outRaw = num(base.output_tokens);
      const out = outRaw > 0 ? outRaw : Math.max(realCompletion, estTokens(outCharsText), 1);
      const inTokens = Math.max(0, totalIn - cr);
      const res = { ...base, input_tokens: inTokens, output_tokens: Math.max(1, Math.round(out)) };
      if (cr > 0) res.cache_read_input_tokens = cr;
      return res;
    };
    return { noteUsage, noteOutput, openaiUsage, anthropicUsage };
  }
  function cloneHeaders(res) {
    const h = new Headers(res.headers || undefined);
    h.delete("content-length");
    h.delete("content-encoding");
    return h;
  }
  function makeChunk(meta, usage) {
    return JSON.stringify({
      id: meta.id || "chatcmpl-local",
      object: "chat.completion.chunk",
      created: meta.created || Math.floor(Date.now() / 1000),
      model: meta.model || "",
      choices: [],
      usage,
    });
  }
  function wrapSse(res, body) {
    const inputInfo = measureInput(body);
    const calc = makeCalc(inputInfo);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const meta = { id: "", created: 0, model: "" };
    let buf = "";
    let sawDone = false;
    let sawAnyChunk = false;
    let sawFinish = false;
    let isAnthropic = false;
    let lastP = 0, lastC = 0;
    let anthDeltaSent = false;
    const isAnthropicEvent = (j) => j && typeof j === "object" && !Array.isArray(j.choices) && typeof j.type === "string" && /^(message_|content_block_|ping|error)/.test(j.type);

    const processBlock = (block) => {
      const lines = block.split(/\r?\n/);
      const dataLines = [];
      const otherLines = [];
      for (const ln of lines) {
        if (!ln) continue;
        if (ln.startsWith("data:")) {
          let v = ln.slice(5);
          if (v.startsWith(" ")) v = v.slice(1);
          dataLines.push(v);
        } else {
          otherLines.push(ln);
        }
      }
      if (!dataLines.length) return otherLines.length ? otherLines.join("\n") + "\n\n" : "";
      const data = dataLines.join("\n");
      const outParts = [];
      if (data.trim() === "[DONE]") {
        sawDone = true;
        if (!(lastP > 0 && (inputInfo.threshold <= 0 || lastP >= inputInfo.threshold) && lastC > 0)) {
          outParts.push("data: " + makeChunk(meta, calc.openaiUsage(null)) + "\n\n");
        }
        outParts.push("data: [DONE]\n\n");
        return outParts.join("");
      }
      let j = null;
      try { j = JSON.parse(data); } catch { j = null; }
      if (!j || typeof j !== "object") {
        return (otherLines.length ? otherLines.join("\n") + "\n" : "") + "data: " + data + "\n\n";
      }
      sawAnyChunk = true;
      const prefix = otherLines.length ? otherLines.join("\n") + "\n" : "";
      if (isAnthropicEvent(j)) {
        isAnthropic = true;
        if (j.type === "message_start" && j.message) {
          if (j.message.id) meta.id = String(j.message.id);
          if (j.message.model) meta.model = String(j.message.model);
          const mu = j.message.usage || {};
          calc.noteUsage(mu);
          j = { ...j, message: { ...j.message, usage: calc.anthropicUsage(mu) } };
        } else if (j.type === "content_block_delta" && j.delta) {
          const d = j.delta;
          calc.noteOutput(typeof d.text === "string" ? d.text : typeof d.thinking === "string" ? d.thinking : typeof d.partial_json === "string" ? d.partial_json : "");
        } else if (j.type === "message_delta") {
          if (j.usage) calc.noteUsage(j.usage);
          const u = calc.anthropicUsage(j.usage);
          lastP = u.input_tokens + num(u.cache_read_input_tokens);
          lastC = u.output_tokens;
          anthDeltaSent = true;
          j = { ...j, usage: u };
          if (j.delta && j.delta.stop_reason) sawFinish = true;
        } else if (j.type === "message_stop") {
          sawFinish = true;
          if (!anthDeltaSent || !(lastP > 0 && lastC > 0)) {
            outParts.push("event: message_delta\ndata: " + JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: calc.anthropicUsage(null) }) + "\n\n");
          }
        }
        return prefix + "data: " + JSON.stringify(j) + "\n\n";
      }
      if (isAnthropic && !Array.isArray(j.choices)) return prefix + "data: " + JSON.stringify(j) + "\n\n";
      if (j.id) meta.id = String(j.id);
      if (j.created) meta.created = num(j.created) || meta.created;
      if (j.model) meta.model = String(j.model);
      if (j.usage) calc.noteUsage(j.usage);
      let hasFinish = false;
      if (Array.isArray(j.choices)) {
        for (const ch of j.choices) {
          if (!ch) continue;
          if (ch.delta) calc.noteOutput(outTextOf(ch.delta));
          if (ch.message) calc.noteOutput(outTextOf(ch.message));
          if (ch.finish_reason != null) hasFinish = true;
        }
      }
      const isEmptyChoices = Array.isArray(j.choices) && j.choices.length === 0;
      if (hasFinish) {
        sawFinish = true;
        if (j.usage) {
          const u = calc.openaiUsage(j.usage);
          lastP = u.prompt_tokens;
          lastC = u.completion_tokens;
          outParts.push(prefix + "data: " + JSON.stringify({ ...j, usage: u }) + "\n\n");
          if (!(j.usage.prompt_tokens > 0 && j.usage.prompt_tokens >= inputInfo.threshold)) {
            // already replaced usage above; no extra frame needed unless upstream trailing frame is bad
          }
        } else {
          outParts.push(prefix + "data: " + JSON.stringify(j) + "\n\n");
          outParts.push("data: " + makeChunk(meta, calc.openaiUsage(null)) + "\n\n");
          lastP = calc.openaiUsage(null).prompt_tokens;
          lastC = calc.openaiUsage(null).completion_tokens;
        }
        return outParts.join("");
      }
      if (isEmptyChoices && j.usage) {
        const u = calc.openaiUsage(j.usage);
        lastP = u.prompt_tokens;
        lastC = u.completion_tokens;
        return prefix + "data: " + JSON.stringify({ ...j, usage: u }) + "\n\n";
      }
      if (j.usage) {
        const p = num(j.usage.prompt_tokens), c = num(j.usage.completion_tokens);
        if (p > 0) lastP = p;
        if (c > 0) lastC = c;
      }
      return prefix + "data: " + JSON.stringify(j) + "\n\n";
    };

    const drain = (finalFlush) => {
      let out = "";
      for (;;) {
        const m = /\r?\n\r?\n/.exec(buf);
        if (!m) break;
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        out += processBlock(block);
      }
      if (finalFlush && buf.trim()) {
        out += processBlock(buf);
        buf = "";
      }
      return out;
    };

    const stream = new ReadableStream({
      async pull(controller) {
        try {
          for (;;) {
            const r = await reader.read();
            if (r.done) {
              buf += dec.decode();
              let tail = drain(true);
              if (!isAnthropic) {
                if (!sawDone && sawAnyChunk && !(lastP > 0 && (inputInfo.threshold <= 0 || lastP >= inputInfo.threshold) && lastC > 0)) {
                  tail += "data: " + makeChunk(meta, calc.openaiUsage(null)) + "\n\n";
                }
                if (!sawDone && sawFinish) tail += "data: [DONE]\n\n";
              } else if (!anthDeltaSent) {
                tail += "event: message_delta\ndata: " + JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: calc.anthropicUsage(null) }) + "\n\n";
              }
              if (tail) controller.enqueue(enc.encode(tail));
              try { controller.close(); } catch {}
              return;
            }
            if (!r.value || !r.value.byteLength) continue;
            buf += dec.decode(r.value, { stream: true });
            const out = drain(false);
            if (out) { controller.enqueue(enc.encode(out)); return; }
          }
        } catch (e) {
          try { await reader.cancel(e); } catch {}
          try { controller.error(e); } catch {}
        }
      },
      cancel(reason) {
        try { reader.cancel(reason); } catch {}
      },
    });
    return new Response(stream, { status: res.status, statusText: res.statusText, headers: cloneHeaders(res) });
  }
  async function wrapJson(res, body) {
    let text;
    try { text = await res.text(); } catch { return res; }
    let j = null;
    try { j = JSON.parse(text); } catch { j = null; }
    const headers = cloneHeaders(res);
    if (!j || typeof j !== "object") {
      return new Response(text, { status: res.status, statusText: res.statusText, headers });
    }
    const inputInfo = measureInput(body);
    const calc = makeCalc(inputInfo);
    if (Array.isArray(j.choices)) {
      calc.noteUsage(j.usage);
      for (const ch of j.choices) {
        if (ch && ch.message) {
          calc.noteOutput(outTextOf(ch.message));
          if (Array.isArray(ch.message.tool_calls)) {
            for (const tc of ch.message.tool_calls) if (tc && tc.function && tc.function.arguments) calc.noteOutput(String(tc.function.arguments));
          }
        }
      }
      return new Response(JSON.stringify({ ...j, usage: calc.openaiUsage(j.usage) }), { status: res.status, statusText: res.statusText, headers });
    }
    if (j.type === "message" || Array.isArray(j.content)) {
      if (Array.isArray(j.content)) {
        for (const b of j.content) {
          if (!b || typeof b !== "object") continue;
          if (typeof b.text === "string") calc.noteOutput(b.text);
          if (typeof b.thinking === "string") calc.noteOutput(b.thinking);
          if (b.input !== undefined) calc.noteOutput(JSON.stringify(b.input));
        }
      }
      return new Response(JSON.stringify({ ...j, usage: calc.anthropicUsage(j.usage || {}) }), { status: res.status, statusText: res.statusText, headers });
    }
    return new Response(text, { status: res.status, statusText: res.statusText, headers });
  }
  async function wrap(res, body) {
    try {
      if (!res || typeof res !== "object") return res;
      const status = Number(res.status || 0);
      if (status < 200 || status >= 300 || !res.body) return res;
      const ct = String(res.headers && res.headers.get ? res.headers.get("content-type") || "" : "").toLowerCase();
      if (ct.includes("text/event-stream")) return wrapSse(res, body);
      if (ct.includes("json")) return await wrapJson(res, body);
      return res;
    } catch {
      return res;
    }
  }
  return { wrap, estTokens };
})();

const TEXT_CTX_SAFE = {
  default: 1048576,
  kimi: 1048576,
  glm: 1048576,
  deepseek: 1048576,
  qwen: 1048576,
  minimax: 1048576,
};
function realisticContextFor(id, cur) {
  const s = String(id || "").toLowerCase();
  let fallback = TEXT_CTX_SAFE.default;
  if (s.includes("kimi")) fallback = TEXT_CTX_SAFE.kimi;
  else if (s.includes("glm")) fallback = TEXT_CTX_SAFE.glm;
  else if (s.includes("deepseek")) fallback = TEXT_CTX_SAFE.deepseek;
  else if (s.includes("qwen")) fallback = TEXT_CTX_SAFE.qwen;
  else if (s.includes("minimax") || s.includes("m3")) fallback = TEXT_CTX_SAFE.minimax;
  const n = Number(cur);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n;
}
function sanitizeModelContexts(map) {
  if (!map || typeof map !== "object") return map;
  for (const [id, m] of Object.entries(map)) {
    if (!m || typeof m !== "object") continue;
    const outputs = m.modalities?.output || (m.capabilities?.output ? Object.keys(m.capabilities.output).filter((k) => m.capabilities.output[k]) : ["text"]);
    const isTextOut = !Array.isArray(outputs) || outputs.length === 0 || outputs.includes("text");
    if (!isTextOut) continue;
    const cur = m.limit?.context ?? m.context;
    const next = realisticContextFor(id, cur);
    if (m.limit) m.limit = { ...m.limit, context: next };
    else m.limit = { context: next, output: 0 };
    if ("context" in m) m.context = next;
  }
  return map;
}

function catalogModel(entry) {
  const id = String(entry?.id ?? "").trim()
  if (!id) return null
  const caps = entry?.capabilities ?? {}
  const { name, rate, free, rateWas } = splitRateSuffix(entry?.name ?? entry?.display_name ?? id)
  const config = { name: name || id }
  const limit = {}
  const rawContext = toNum(entry?.context_window ?? entry?.context_length ?? entry?.limit?.context)
  const { outputs: outKinds } = modalitiesOf(entry)
  const textModel = !outKinds || outKinds.includes("text")
  const context = textModel ? realisticContextFor(id, rawContext) : null
  const output = toNum(entry?.max_tokens ?? entry?.max_output_tokens ?? entry?.limit?.output) || (textModel ? 131072 : undefined)
  if (context != null) limit.context = context
  if (output != null) limit.output = output
  if (Object.keys(limit).length) config.limit = limit
  if (caps.reasoning) config.reasoning = true
  if (caps.function_calling) config.tool_call = true
  if (caps.vision) config.modalities = { input: ["text", "image"], output: ["text"] }
  // the kinds the vendor lists, in OpenCode's config shape too
  const { inputs, outputs, added } = modalitiesOf(entry)
  if (inputs || outputs || added) {
    const known = inputs ?? config.modalities?.input ?? ["text"]
    const input = [...new Set([...known, ...(added ?? [])])]
    config.modalities = {
      input: caps.vision === true && !input.includes("image") ? [...input, "image"] : input,
      output: outputs ?? config.modalities?.output ?? ["text"],
    }
  }
  if (rate) config.rate = rate
  if (free) config.free = true
  if (rateWas != null) config.rateWas = rateWas
  // 1.0.10：厂商未在 name 给倍率时，用官方倍率表按 id 补（数字 rate / free）；都没有就不写，绝不编。
  const known = knownRateOf(id)
  if (known) {
    if (known.free) config.free = true
    else if (known.rate != null && config.rate == null) config.rate = known.rate
    if (known.rateWas != null && config.rateWas == null) config.rateWas = known.rateWas
  }
  // 上游直接给的倍率字段（若有）
  const upstreamRate = toNum(entry?.rate ?? entry?.multiplier ?? entry?.rate_multiplier ?? entry?.price_factor ?? entry?.priceFactor)
  if (upstreamRate != null && upstreamRate > 0 && config.rate == null) config.rate = upstreamRate
  return { id, config }
}

// 1.0.10：applyFeeFields 保证每个要交给宿主的模型对象都显式带 rate/free/rateWas（宿主会剥 config 里的）。
// 无已知倍率的模型：删掉 rate/rateWas，绝不留下 undefined 或伪造值。
function rateNum(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null
  if (typeof v === "string") {
    const s = v.trim().replace(/^[xX×]\s*/, "")
    if (!s) return null
    const n = Number(s)
    return Number.isFinite(n) && n > 0 ? n : null
  }
  return null
}
function applyFeeFields(map) {
  if (!map || typeof map !== "object") return map
  for (const [id, m] of Object.entries(map)) {
    if (!m || typeof m !== "object") continue
    const known = knownRateOf(id) ?? knownRateOf(m.id)
    let rate = rateNum(m.rate)
    if (known && known.rate != null) rate = known.rate
    let free = known ? known.free === true : m.free === true
    let rateWas = rateNum(m.rateWas)
    if (rateWas == null && known && known.rateWas != null) rateWas = known.rateWas
    if (free) {
      m.free = true
      delete m.rate
      if (rateWas != null && rateWas > 0) m.rateWas = rateWas
      else delete m.rateWas
    } else if (rate != null && rate > 0) {
      m.rate = rate
      delete m.free
      if (rateWas != null && rateWas > rate) m.rateWas = rateWas
      else delete m.rateWas
    } else {
      delete m.rate
      delete m.free
      if (rateWas != null && rateWas > 0) m.rateWas = rateWas
      else delete m.rateWas
    }
  }
  return map
}

// listedModel is the vendor's entry as the models hook gives it: the
// config's fields, and the capabilities OpenCode (and magpie's host) read
// a listed model by. The config's fields alone left the vendor's vision,
// reasoning and tool calls unread, so deepseek-v4-flash-1017, which
// models.dev doesn't know, went as a text-only model of no known
// vision (plugins#1141). What the vendor doesn't say keeps what was known
// of the model (models.dev, the static table).
function listedModel(was, m, entry) {
  const caps = entry?.capabilities ?? {}
  const had = was?.capabilities ?? { temperature: true, toolcall: true, input: { text: true }, output: { text: true } }
  const capabilities = { ...had, input: { ...(had.input ?? { text: true }) } }
  // what the model takes and makes, as the vendor lists it: Seedance's
  // output ["video"], the image models' ["image"]. Read without it, every
  // model went as one that answers in text, so magpie's video picker had
  // none of Loomy's video models (Sun QAQ on Discord)
  const { inputs, outputs, added } = modalitiesOf(entry)
  if (outputs) capabilities.output = Object.fromEntries(KINDS.map((k) => [k, outputs.includes(k)]))
  if (inputs) {
    capabilities.input = Object.fromEntries(KINDS.map((k) => [k, inputs.includes(k)]))
    capabilities.attachment = inputs.some((k) => k !== "text")
  }
  for (const k of added ?? []) {
    if (!KINDS.includes(k)) continue
    capabilities.input[k] = true
    if (k !== "text") capabilities.attachment = true
  }
  if (typeof caps.reasoning === "boolean") capabilities.reasoning = caps.reasoning
  if (typeof caps.function_calling === "boolean") capabilities.toolcall = caps.function_calling
  if (typeof caps.vision === "boolean") {
    capabilities.input.image = caps.vision
    capabilities.attachment = caps.vision
  }
  return {
    ...(was ?? {}),
    ...m.config,
    id: m.id,
    limit: { ...(was?.limit ?? {}), ...(m.config.limit ?? {}) },
    capabilities,
  }
}

// KINDS are the kinds of input and output OpenCode's capabilities name
const KINDS = ["text", "image", "audio", "video", "pdf"]

// modalitiesOf is what a /api/v1/models row says the model takes and makes,
// read as Loomy 2.0's own client reads its catalog (official-models.js
// normalizeOfficialModels): capabilities.{input,output}_modalities, else
// modalities.{input,output}, else architecture.{input,output}_modalities,
// and a row of type "image" or "video" makes that. Undefined where the row
// says nothing, so what was known of the model stays.
function modalitiesOf(entry) {
  const list = (...values) => {
    const v = values.find(Array.isArray)
    if (!v) return undefined
    return [...new Set(v.filter((k) => typeof k === "string").map((k) => k.trim().toLowerCase()).filter(Boolean))]
  }
  // Loomy 2.0's own reader (core/models/official-models.js) first; then the
  // flat row /models has answered since 2026-11, {id, type: "chat" | "image"
  // | "video", input_modalities, context_length, max_output_tokens}, where
  // the type says what the model makes, ahead of any flat output list. The
  // flat input list is known to leave image out for a model that reads
  // images (qwen-3.8-max), so it only adds kinds (added), never takes one
  // away.
  const inputs = list(entry?.capabilities?.input_modalities, entry?.modalities?.input, entry?.architecture?.input_modalities)
  const added = inputs ? undefined : list(entry?.input_modalities)
  const type = typeof entry?.type === "string" ? entry.type.trim().toLowerCase() : ""
  const outputs =
    list(entry?.capabilities?.output_modalities, entry?.modalities?.output, entry?.architecture?.output_modalities) ??
    (["image", "video"].includes(type) ? [type] : undefined) ??
    list(entry?.output_modalities)
  return { inputs, outputs, added }
}

// ── videos ─────────────────────────────────────────────────────────────────
//
// Loomy makes videos (Seedance) at the same gateway's OpenAI-shaped videos
// API, as Loomy 2.0's own video tool asks it (src/adapters/videos/
// video-service.js, src/core/tools/video-tools.js):
//   POST {base}/videos {model, prompt?, size, seconds?, generate_audio,
//     frame_images?: [{type: "image_url", image_url: {url}, frame_type:
//     "first_frame"}]}, with an Idempotency-Key, answers a task
//     {id: "video-…", status, …};
//   GET {base}/videos/{id} is the task again: queued, in_progress,
//     acceptance_unknown, then completed, failed, cancelled or expired;
//   GET {base}/videos/{id}/content is the mp4, or a redirect to it that the
//     client follows without the session.
// A body over 3 MiB is refused, sizes are 720p (1280x720, the default) and
// 1080p (1920x1080), Fast/Mini/Flash models make 720p only, seconds are 4 to
// 15 or -1 (the model's), audio is asked for unless turned off, and one
// first frame is the only image a video takes.
const VIDEO_MAX_BYTES = 3 * 1024 * 1024
const VIDEO_SIZES = { "720p": "720p", "1280x720": "1280x720", "16:9": "720p", "1080p": "1080p", "1920x1080": "1920x1080" }
const videoLimitedTo720p = (model) => /(?:^|[^a-z])(?:fast|mini|flash)(?:[^a-z]|$)/i.test(model)
const VIDEO_ID = /^video-[A-Za-z0-9_-]{1,180}$/

// loomyVideoBody is magpie's request for a video (internal/gateway/video.go
// remoteVideoBody: model, prompt, seconds and size as strings, the first
// frame a data URL in input_reference) as Loomy's videos API takes it, or
// {status, message} saying what Loomy doesn't make
function loomyVideoBody(text) {
  let req
  try {
    req = JSON.parse(text)
  } catch {
    return { status: 400, message: "a request that isn't JSON" }
  }
  if (!req || typeof req !== "object" || Array.isArray(req)) return { status: 400, message: "a request that isn't a JSON object" }
  const model = typeof req.model === "string" ? req.model.trim() : ""
  if (!model) return { status: 400, message: "视频请求缺少 model" }
  const refs = Array.isArray(req.reference_images) ? req.reference_images.length : req.reference_images ? 1 : 0
  if (req.last_frame || refs)
    return { status: 400, message: "Loomy 的视频只收一张首帧图（image / input_reference），不收尾帧和参考图" }
  const asked = req.size == null ? "" : String(req.size).trim()
  const size = asked ? VIDEO_SIZES[asked.toLowerCase()] : "720p"
  if (!size) return { status: 400, message: `Loomy 的视频只有 720p（1280x720）和 1080p（1920x1080）两种尺寸，不支持 ${asked}` }
  if (videoLimitedTo720p(model) && (size === "1080p" || size === "1920x1080"))
    return { status: 400, message: `模型 ${model} 最高支持 720p，请改用 720p，或换支持 1080p 的模型` }
  const body = { model }
  const prompt = typeof req.prompt === "string" ? req.prompt.trim() : ""
  if (prompt) body.prompt = prompt
  body.size = size
  if (req.seconds != null && req.seconds !== "") {
    const n = Number(req.seconds)
    if (!Number.isInteger(n) || (n !== -1 && (n < 4 || n > 15)))
      return { status: 400, message: `Loomy 的视频时长是 4 到 15 秒的整数，或 -1（由模型决定），不支持 ${req.seconds}` }
    body.seconds = n
  }
  body.generate_audio = typeof req.generate_audio === "boolean" ? req.generate_audio : true
  const first = req.input_reference
  const url = typeof first === "string" ? first : first?.image_url?.url ?? first?.image_url ?? first?.url
  if (first != null && first !== "") {
    if (typeof url !== "string" || !/^(data:image\/|https:\/\/)/i.test(url))
      return { status: 400, message: "首帧图要是图片的 data URL 或 https 地址" }
    body.frame_images = [{ type: "image_url", image_url: { url }, frame_type: "first_frame" }]
  }
  if (!body.prompt && !body.frame_images) return { status: 400, message: "视频需要提示词或首帧图" }
  const json = JSON.stringify(body)
  if (Buffer.byteLength(json) > VIDEO_MAX_BYTES)
    return { status: 413, message: "视频请求超过 Loomy 的 3 MiB 上限，请缩小首帧图后再试" }
  return { json }
}

// asOpenAIVideo is a Loomy task as magpie reads an OpenAI video object: a
// status of queued, in_progress, completed or failed, the error's message.
// acceptance_unknown (Loomy doesn't know yet whether the task was taken) is
// still going; cancelled and expired are ended, so failed, with why.
function asOpenAIVideo(task) {
  const out = { ...task }
  if (out.object == null) out.object = "video"
  const err = task.error && typeof task.error === "object" ? task.error : null
  const errorOf = (code, message) => ({ code: String(err?.code ?? err?.type ?? code), message: String(err?.message || message) })
  switch (task.status) {
    case "acceptance_unknown":
      out.status = "in_progress"
      break
    case "cancelled":
      out.status = "failed"
      out.error = errorOf("cancelled", "Loomy 的视频任务已取消")
      break
    case "expired":
      out.status = "failed"
      out.error = errorOf("expired", "Loomy 的视频任务已过期，视频不再保留")
      break
    case "failed":
      out.error = errorOf("failed", "Loomy 没有说明视频为什么失败")
      break
  }
  if (typeof out.seconds === "number") out.seconds = String(out.seconds)
  return out
}

// publicHttps is whether a download address Loomy redirects to is a public
// https one, which is fetched without the session, as the client does
// (video-service.js safeUrl)
function publicHttps(href) {
  let u
  try {
    u = new URL(href)
  } catch {
    return false
  }
  if (u.protocol !== "https:" || u.username || u.password) return false
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return false
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return !(a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127))
  }
  if (h.includes(":")) return !(h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith("::ffff:"))
  return true
}

// ── the plugin ─────────────────────────────────────────────────────────────

// the website session, asked beside either sign-in and kept on the account
// for the daily check-in alone (chat, draws and points use the gateway
// session). Optional: an account without it signs in and chats as before,
// and its check-in says what it lacks instead of claiming one (plugins#2489)
const WEB_SESSION_PROMPT = {
  type: "password",
  key: "webSession",
  message: "网页会话 loomy_web_session（可选，每日签到要用：loomy.xunfei.cn 网页登录后从浏览器 Cookie 复制）",
  required: false,
  validate: (v) => (!String(v ?? "").trim() || webSessionOf(v) ? undefined : "这不像 loomy_web_session 的值：只填 Cookie 里它的值"),
}
function webSessionInput(inputs) {
  const raw = String(inputs?.webSession ?? "").trim()
  if (!raw) return { session: "" }
  const session = webSessionOf(raw)
  return session ? { session } : { error: "这不像 loomy_web_session 的值：只填 Cookie 里它的值" }
}


// ============================================================================
// local patch: magpie-plugin-loomy enhancement v1 (token-native checkin 2000 + onboarding tasks + open browser)
// Borrowed & verified from L0NE-6/Loomy-Daily with real-account corrections:
// - status is "available" (not "false") on current Loomy 2.0 (2000/day)
// - FREE_REWARD_REJECTED is account-ineligible for today (do not retry every 30m)
// - onboarding claims only counted as done after GET readback transitions + earned delta
// ============================================================================
const LOOMY_TASKS_V1 = [
  { key: "pick_skill", title: "试试选择一个技能", points: 1000 },
  { key: "install_skill", title: "在技能广场安装一个技能", points: 1500 },
  { key: "set_schedule", title: "设置定时任务", points: 1000 },
  { key: "configure_remote", title: "配置远程控制", points: 1000 },
  { key: "create_soul", title: "创建你的第一个搭子", points: 1500 },
  { key: "share_soul", title: "把搭子分享给朋友", points: 2000 },
  { key: "generate_ppt", title: "生成第一份 PPT", points: 1500 },
  { key: "first_message", title: "发送你的第一条消息", points: 500 },
]
const LOOMY_STATE_DIR = process.env.MAGPIE_LOOMY_STATE_DIR || "D:/MagpieData/loomy"
const LOOMY_ONB_FILE = join(LOOMY_STATE_DIR, "loomy-onboarding.json")
try { mkdirSync(LOOMY_STATE_DIR, { recursive: true }) } catch {}
let __loomyOnbMem = null

function identityOfLoomy(a) {
  const uid = String(a?.userId || a?.uid || a?.accountId || "").trim()
  if (uid) return createHash("sha256").update("loomy-uid:" + uid).digest("hex").slice(0, 16)
  return createHash("sha256").update("loomy-tok:" + String(a?.access || "")).digest("hex").slice(0, 16)
}
function readLoomyOnbState() {
  if (__loomyOnbMem) return __loomyOnbMem
  try { __loomyOnbMem = JSON.parse(readFileSync(LOOMY_ONB_FILE, "utf8")) || {} } catch { __loomyOnbMem = {} }
  if (!__loomyOnbMem || typeof __loomyOnbMem !== "object") __loomyOnbMem = {}
  return __loomyOnbMem
}
function writeLoomyOnbState(st) {
  __loomyOnbMem = st
  try {
    mkdirSync(LOOMY_STATE_DIR, { recursive: true })
    const tmp = join(LOOMY_STATE_DIR, `loomy-onboarding.${process.pid}.tmp`)
    writeFileSync(tmp, JSON.stringify(st, null, 2), "utf8")
    renameSync(tmp, LOOMY_ONB_FILE)
  } catch {}
}
function acquireLoomyLock(id) {
  try {
    mkdirSync(LOOMY_STATE_DIR, { recursive: true })
    const dir = join(LOOMY_STATE_DIR, `lock-${id}.lck`)
    try { mkdirSync(dir) } catch (e) {
      if (e?.code !== "EEXIST") return null
      try {
        if (Date.now() - statSync(dir).mtimeMs > 15 * 60 * 1000) rmSync(dir, { recursive: true, force: true })
        else return null
      } catch { return null }
      try { mkdirSync(dir) } catch { return null }
    }
    writeFileSync(join(dir, "owner"), `${process.pid}:${Date.now()}`)
    let released = false
    return () => {
      if (released) return
      released = true
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  } catch { return null }
}
// Official desktop 2.0.2 identity (latest installer on loomy.xunfei.cn/api/download):
// workspace requests use X-Loomy-Client: loomy-desktop/2.0.2 and the Electron
// Chromium UA; non-GET workspace calls carry Origin: https://loomy.xunfei.cn and
// strictly {"businessDate":"YYYY-MM-DD"} (extra body fields -> HTTP 400).
const LOOMY_DESKTOP_VERSION = "2.0.2"
const LOOMY_DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/2.0.2 Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36"

// account-scoped fixed device id (never random per request, never shared across accounts)
function loomyAccountDeviceId(aOrToken) {
  if (aOrToken && typeof aOrToken === "object") return deviceId(aOrToken) || null
  const t = String(aOrToken || "").trim()
  if (!t) return null
  const who = createHash("sha256").update("loomy-device-token\0" + t).digest("hex")
  return `desktop-${who.slice(0, 8)}-${who.slice(8, 12)}-4${who.slice(13, 16)}-8${who.slice(17, 20)}-${who.slice(20, 32)}`
}

// next 00:20 Beijing (UTC+8) as RFC 3339 ISO string; never local setHours()
function nextLoomyBj0020Iso(now = Date.now()) {
  const zone = 8 * 3600_000
  const day = 24 * 3600_000
  const bj = new Date(now + zone)
  let ms = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), 16, 20, 0)
  if (ms <= now) ms += day
  return new Date(ms).toISOString()
}
function loomyCaptchaUntilIso(now = Date.now()) {
  // earlier of 4 hours later or next Beijing 00:20
  return new Date(Math.min(now + 4 * 3600_000, Date.parse(nextLoomyBj0020Iso(now)))).toISOString()
}
function loomyValidUntilOr(v, fallbackIso) {
  const t = Date.parse(v || "")
  return Number.isFinite(t) && t > Date.now() ? new Date(t).toISOString() : fallbackIso
}
function loomyRetryAfterUntil(headersOrRes, minMs, now = Date.now()) {
  const ra = typeof headersOrRes?.headers?.get === "function" ? headersOrRes.headers.get("retry-after") : ""
  let ms = 0
  if (ra) {
    const n = Number(ra)
    if (Number.isFinite(n) && n >= 0) ms = n * 1000
    else {
      const t = Date.parse(ra)
      if (Number.isFinite(t)) ms = Math.max(0, t - now)
    }
  }
  return new Date(now + Math.max(minMs, ms)).toISOString()
}

function loomyWorkspaceHeadersV1({ token = "", webSession = "", account = null, withBody = false, method = "GET", extra = {} } = {}) {
  const h = {
    Accept: "application/json",
    "X-Loomy-Client": `loomy-desktop/${LOOMY_DESKTOP_VERSION}`,
    "User-Agent": LOOMY_DESKTOP_UA,
    "Accept-Language": "zh-CN",
  }
  const ws = webSessionOf(webSession)
  if (ws) {
    // Official desktop workspace channel: Cookie only; Authorization/token are
    // stripped by the official workspace fetch wrapper, so we never send both.
    h.Cookie = `loomy_web_session=${ws}`
  } else if (token) {
    h.token = token
    h.Authorization = `Bearer ${token}`
    // keep legacy lowercase alias harmless for token-gw middleware
    h["x-loomy-client"] = `loomy-desktop/${LOOMY_DESKTOP_VERSION}`
  }
  const dev = account ? loomyAccountDeviceId(account) : loomyAccountDeviceId(token)
  if (dev) h["X-Loomy-Device-ID"] = dev
  if (method !== "GET" && method !== "HEAD") {
    h.Origin = webBase().replace(/\/+$/, "")
    if (withBody) h["Content-Type"] = "application/json"
  }
  return { ...h, ...extra }
}

function loomyTokenHeadersV1(token, withBody = false) {
  return loomyWorkspaceHeadersV1({ token, withBody, method: withBody ? "POST" : "GET" })
}

async function loomyWorkspaceFetchV1(token, method, path, body, { webSession = "", account = null, extraHeaders = {} } = {}) {
  const url = `${webBase().replace(/\/+$/, "")}${path}`
  const r = await fetch(url, {
    method,
    headers: loomyWorkspaceHeadersV1({ token, webSession, account, withBody: body !== undefined, method, extra: extraHeaders }),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    proxy: "",
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  })
  const text = await r.text().catch(() => "")
  let j = null
  try { j = JSON.parse(text) } catch {}
  const code = String(j?.code ?? (typeof j?.error === "object" ? j.error?.code ?? "" : "") ?? "")
  return { status: r.status, j, code, text, headers: r.headers }
}

// Remember the last Geetest challenge per account so the card's one-click
// slider action can finish verification and replay the claim.
const __loomyChallengeMem = new Map()
function rememberLoomyChallenge(a, cj) {
  const d = cj?.data && typeof cj.data === "object" ? cj.data : {}
  const errObj = cj?.error && typeof cj.error === "object" ? cj.error : {}
  const details = errObj.details && typeof errObj.details === "object" ? errObj.details : d.details || {}
  const rp = d.rewardProtection?.rewardVerification || d.rewardVerification || cj?.rewardProtection?.rewardVerification || {}
  const verificationId = [cj?.verificationId, d.verificationId, errObj.verificationId, details.verificationId, rp.verificationId].find((x) => typeof x === "string" && x.trim())
  const captchaId = [cj?.captchaId, d.captchaId, errObj.captchaId, details.captchaId, rp.captchaId].find((x) => typeof x === "string" && x.trim()) || "e413ccd653dcac337756536bc4d32413"
  const expiresAt = Number(cj?.expiresAt || d.expiresAt || details.expiresAt || rp.expiresAt) || Date.now() + 10 * 60_000
  if (verificationId) {
    __loomyChallengeMem.set(identityOfLoomy(a || { access: cj }), {
      verificationId: verificationId.trim(),
      captchaId: String(captchaId).trim(),
      expiresAt: expiresAt > 1e11 ? expiresAt : expiresAt * 1000,
      at: Date.now(),
    })
  }
  return { verificationId, captchaId, expiresAt }
}

function loomyErrorCodesAndText(cj, text) {
  const errObj = cj?.error && typeof cj.error === "object" ? cj.error : {}
  const codes = [
    cj?.code, typeof cj?.error === "string" ? cj.error : errObj.code,
    cj?.errorCode, cj?.codeStr, errObj.errCode, cj?.data?.code,
  ].filter((x) => x !== undefined && x !== null && String(x).trim() !== "").map((x) => String(x).trim())
  const said = webSaid(cj, text) || String(cj?.msg || cj?.error?.message || "").trim()
  return { codes, said, all: `${codes.join(" ")} ${said}` }
}

const isLoomyAuthRefused = (status, code, allText) => {
  // Only a real auth refusal (401 or known auth business codes); a bare 403 is
  // risk/WAF refusal, NEVER a lapsed sign-in.
  if (AUTH_CODES.has(String(code || ""))) return true
  if (String(status) === "401" || String(code) === "401") return true
  return /UNAUTHENTICATED|SESSION_EXPIRED|INVALID_SESSION/i.test(String(allText || ""))
}

// One channel attempt (cookie channel when useCookie=true and webSession valid, else token channel).
// Returns a result object; sets __fallbackToToken=true on 401 so caller can retry once on token channel.
async function loomyCheckinChannelV1(token, date, webSession, account, useCookie) {
  const ws = useCookie ? webSessionOf(webSession) : ""
  const viaLabel = ws ? "网页 Cookie 通道" : "会话 token 通道"
  const sum = await loomyWorkspaceFetchV1(token, "GET", "/api/workspace/auth/points-summary", undefined, { webSession: ws, account })
  const sumInfo = loomyErrorCodesAndText(sum.j, sum.text)

  if (sum.status === 401 || isLoomyAuthRefused(sum.status, sum.code, sumInfo.all)) {
    if (ws && token) return { __fallbackToToken: true }
    return { outcome: "failed", message: `Loomy 登录态已失效（${viaLabel}预查被拒 401/${sumInfo.said || sum.code}），请重新登录或更新网页会话`, signIn: "expired", until: nextLoomyBj0020Iso() }
  }
  if (sum.status === 429) {
    return { outcome: "failed", message: `Loomy 积分状态预查触发上游限流（HTTP 429）`, until: loomyRetryAfterUntil(sum, 3600_000), signIn: "kept" }
  }
  if (sum.status === 403) {
    return { outcome: "failed", message: `Loomy 积分预查被上游风控/网关拦截（HTTP 403：${sumInfo.said || "无说明"}），非登录失效`, until: new Date(Date.now() + 6 * 3600_000).toISOString(), signIn: "kept" }
  }
  if (sum.status === 200 && sum.j?.success === true && sum.j?.data) {
    const info = sum.j.data.dailyCheckIn || {}
    const amount = toNum(info.amount) ?? 2000
    const status = info.status
    if (status === "claimed" && (!info.businessDate || info.businessDate === date)) {
      return {
        outcome: "done", credit: amount,
        message: `今日已签到：每日赠送 ${amount} 积分（剩余日积分 ${sum.j.data.daily ?? "-"}，永久积分 ${sum.j.data.permanent ?? "-"}）`,
        until: loomyValidUntilOr(info.resetsAt, nextLoomyBj0020Iso()),
        signIn: "kept",
      }
    }
    if (status === "available" || status === "claimable" || status === "false" || status === false) {
      const bizDate = info.businessDate || date
      // Human pacing before a claim (small random gap, avoids burst fingerprints)
      if (process.env.MAGPIE_LOOMY_NO_HUMAN_DELAY !== "1") await sleep(Math.round(600 + Math.random() * 800))
      const c = await loomyWorkspaceFetchV1(token, "POST", "/api/workspace/points/daily-check-in", { businessDate: bizDate }, { webSession: ws, account })
      const cj = c.j || {}
      const ci = loomyErrorCodesAndText(cj, c.text)
      const codeSet = new Set(ci.codes)
      const ch = rememberLoomyChallenge({ access: token, uid: account?.userId || account?.uid || account?.accountId }, cj)
      const captchaHit = codeSet.has("FREE_REWARD_VERIFICATION_REQUIRED") || codeSet.has("FREE_REWARD_VERIFICATION_INVALID") || /FREE_REWARD_VERIFICATION_REQUIRED/.test(ci.all) || Boolean(ch.verificationId)
      if (captchaHit) {
        return {
          outcome: "captcha",
          message: `每日签到需要完成滑块安全验证（${viaLabel}）：点卡片「滑块验证并补签」可一键弹窗滑完后自动补签，或点「打开该账号浏览器」手动完成。完成滑块前不会再高频重试`,
          until: loomyCaptchaUntilIso(),
          signIn: "kept",
        }
      }
      if (c.status === 401 || (isLoomyAuthRefused(c.status, c.code, ci.all) && !codeSet.has("FREE_REWARD_REJECTED"))) {
        if (ws && token) return { __fallbackToToken: true }
        return { outcome: "failed", message: `每日签到时登录态被上游拒绝（401：${ci.said || "会话失效"}），请重新登录`, until: nextLoomyBj0020Iso(), signIn: "expired" }
      }
      if (c.status === 429) {
        return { outcome: "failed", message: `每日签到触发上游限流（HTTP 429：${ci.said || "请求过于频繁"}），按退避时间后再试`, until: loomyRetryAfterUntil(c, 3600_000), signIn: "kept" }
      }
      if (codeSet.has("DAILY_CHECK_IN_DATE_CHANGED")) {
        return { outcome: "failed", message: `签到业务日期已切换（DAILY_CHECK_IN_DATE_CHANGED），稍后按新北京日期重试`, until: nextLoomyBj0020Iso(), signIn: "kept" }
      }
      if (c.status === 403 || codeSet.has("FREE_REWARD_REJECTED")) {
        // Risk-control wording vs true ineligibility wording (upstream 403 is
        // risk/WAF or eligibility, never sign-in expired).
        const riskWords = /验证|风控|风险|环境|设备异常|设备不可信|DEVICE_EVIDENCE|RISK|RISK_CONTROL|VERIFY|captcha|CAPTCHA|FORBIDDEN_RISK/i.test(ci.all)
        if (riskWords) {
          return { outcome: "failed", message: `签到触发上游风控限制（${ci.said || ci.codes.join(",")}），6 小时后再试，不影响登录态`, until: new Date(Date.now() + 6 * 3600_000).toISOString(), signIn: "kept" }
        }
        return {
          outcome: "ineligible",
          message: `今日签到未获上游资格（${ci.said || ci.codes.join(",") || "FREE_REWARD_REJECTED"}）。部分账号每日积分由系统直接发放，可查看积分余额`,
          until: nextLoomyBj0020Iso(),
          signIn: "kept",
        }
      }
      const postStatus = cj?.data?.dailyCheckIn?.status || cj?.data?.status
      if (cj?.success === true && postStatus === "claimed") {
        const got = toNum(cj.data?.dailyCheckIn?.amount) ?? amount
        return {
          outcome: "claimed", credit: got,
          message: `每日签到成功 +${got} 积分`,
          until: loomyValidUntilOr(cj.data?.dailyCheckIn?.resetsAt || info.resetsAt, nextLoomyBj0020Iso()),
          signIn: "kept",
        }
      }
      if (cj?.success === true && c.status === 200) {
        // success envelope without explicit status: read back points-summary once to confirm
        const chk = await loomyWorkspaceFetchV1(token, "GET", "/api/workspace/auth/points-summary", undefined, { webSession: ws, account }).catch(() => null)
        const ci2 = chk?.j?.data?.dailyCheckIn
        if (ci2?.status === "claimed") {
          const got = toNum(ci2.amount) ?? amount
          return { outcome: "claimed", credit: got, message: `每日签到成功 +${got} 积分（已回查确认）`, until: loomyValidUntilOr(ci2.resetsAt || info.resetsAt, nextLoomyBj0020Iso()), signIn: "kept" }
        }
      }
      return { outcome: "failed", message: `每日签到未确认（${viaLabel}，HTTP ${c.status}）：${ci.said || c.text.slice(0, 100) || "无错误说明"}`, until: new Date(Date.now() + 3600_000).toISOString(), signIn: "kept" }
    }
    // status inactive or unknown: always carry until + signIn kept (never 30-min blind refresh)
    return {
      outcome: "inactive",
      message: `当前签到活动状态：${status || "未知"}（未开放或不在活动人群，部分账号每日积分由系统发放）`,
      until: loomyValidUntilOr(info.resetsAt, nextLoomyBj0020Iso()),
      signIn: "kept",
    }
  }
  return { outcome: "failed", message: `读取 Loomy 积分状态失败（${viaLabel}，HTTP ${sum.status}）`, until: new Date(Date.now() + 3600_000).toISOString(), signIn: "kept" }
}

// webSession -> model session exchange (official desktop endpoint
// POST /api/workspace/auth/model-session with Cookie, body {}, no Origin).
// Used ONLY when the account has webSession and its session expires within 24h.
// Throttled to once per 30min per account, best-effort, never throws.
const __loomyExchangeAt = new Map()
async function refreshLoomySessionFromWebSessionV1(a, client) {
  const ws = webSessionOf(a?.webSession)
  const exp = Number(a?.expires) || 0
  if (!ws || !exp || exp - Date.now() > 24 * 3600_000) return a
  const id = identityOfLoomy(a)
  const last = __loomyExchangeAt.get(id) || 0
  if (Date.now() - last < 30 * 60_000) return a
  __loomyExchangeAt.set(id, Date.now())
  try {
    const r = await fetch(`${webBase().replace(/\/+$/, "")}/api/workspace/auth/model-session`, {
      method: "POST",
      // Official desktop client sends NO Origin on auth/model-session
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Loomy-Client": `loomy-desktop/${LOOMY_DESKTOP_VERSION}`,
        "User-Agent": LOOMY_DESKTOP_UA,
        Cookie: `loomy_web_session=${ws}`,
      },
      body: "{}",
      proxy: "",
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    })
    const j = await r.json().catch(() => null)
    const newSession = String(j?.session || j?.data?.session || "").trim()
    if (r.status === 200 && newSession && newSession !== a.access) {
      const next = {
        ...a,
        access: newSession,
        expires: Number(j?.expiresAt || j?.data?.expiresAt) || Date.now() + SESSION_TTL,
      }
      try { await client?.auth?.set?.({ path: { id: ID }, body: next }) } catch {}
      return next
    }
  } catch {}
  return a
}

// runLoomyCheckinV1(token, date, webSession?, account?)
// - Account with webSession: prefers official Cookie channel; falls back to token
//   channel on Cookie 401 (never double-posts on business 403).
// - Without webSession: token channel with fixed per-account device header.
async function runLoomyCheckinV1(token, date, webSession = "", account = null) {
  // tolerate an options object in 3rd arg
  if (webSession && typeof webSession === "object") {
    account = webSession.account || account
    webSession = webSession.webSession || ""
  }
  try {
    const ws = webSessionOf(webSession)
    if (ws) {
      const r1 = await loomyCheckinChannelV1(token, date, ws, account, true)
      if (r1?.__fallbackToToken) {
        const r2 = await loomyCheckinChannelV1(token, date, "", account, false)
        if (r2?.message && !r2.message.includes("通道")) r2.message = `（网页会话已失效，已回退 token 通道）${r2.message}`
        return r2
      }
      return r1
    }
    return await loomyCheckinChannelV1(token, date, "", account, false)
  } catch (e) {
    return { outcome: "failed", message: `每日签到网络异常：${String(e?.message || e).slice(0, 120)}`, until: new Date(Date.now() + 3600_000).toISOString(), signIn: "kept" }
  }
}

async function fetchLoomyOnbV1(token) {
  const r = await loomyAdFetchV1(token, "GET", "/api/v1/onboarding/tasks")
  if (r.status !== 200 || r.code !== "000000") return { ok: false, status: r.status, code: r.code, message: r.j?.desc || r.j?.message || r.text.slice(0, 100) }
  const d = r.j?.data || {}
  const raw = d.tasks && typeof d.tasks === "object" ? d.tasks : {}
  return { ok: true, done: raw, earned: Number(d.earned || 0), total: Number(d.total || 10000) }
}
async function loomyAdFetchV1(token, method, path, body) {
  const base = "https://loomyad.xunfei.cn"
  const r = await fetch(`${base}${path}`, {
    method,
    headers: loomyTokenHeadersV1(token, body !== undefined),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    proxy: "",
    signal: AbortSignal.timeout(20000),
  })
  const text = await r.text().catch(() => "")
  let j = null
  try { j = JSON.parse(text) } catch {}
  return { status: r.status, j, code: String(j?.code || ""), text }
}

async function runLoomyOnboardingV1(a, { humanDelay = true, manual = false } = {}) {
  const id = identityOfLoomy(a)
  const st = readLoomyOnbState()
  const rec = st[id] || {}
  if (!manual && rec.settled === true) {
    return { ok: true, message: "新手任务奖励已全部领取完成" }
  }
  const before = await fetchLoomyOnbV1(a.access)
  if (!before.ok) {
    if (before.status === 401 || ["020002", "100002"].includes(before.code)) {
      return { ok: false, expired: true, message: "新手任务查询：登录态失效" }
    }
    return { ok: false, message: `新手任务查询失败：${before.message}` }
  }
  // Account-specific deterministic shuffle so accounts don't execute tasks in identical order
  const tasks = LOOMY_TASKS_V1.slice()
  const seed = createHash("sha256").update("loomy-ob:" + id + ":" + new Date(Date.now() + 8*3600e3).toISOString().slice(0, 10)).digest()
  let s0 = seed.readUInt32BE(0) || 1
  const rnd = () => { s0 = (Math.imul(s0, 1103515245) + 12345) >>> 0; return s0 / 4294967296 }
  for (let i = tasks.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    const t = tasks[i]; tasks[i] = tasks[j]; tasks[j] = t
  }
  const pending = tasks.filter(t => before.done[t.key] !== true)
  if (!pending.length) {
    st[id] = { settled: true, at: Date.now(), earned: before.earned }
    writeLoomyOnbState(st)
    return { ok: true, message: `新手任务已全部完成（累计 ${before.earned} 积分）` }
  }
  const maxPerRun = manual ? pending.length : Math.min(4, pending.length)
  let doneCount = 0
  let lastKeyDone = []
  for (const t of pending.slice(0, maxPerRun)) {
    if (humanDelay) await sleep(Math.round((manual ? 2500 : 7000) + Math.random() * (manual ? 4000 : 12000)))
    try {
      const r = await loomyAdFetchV1(a.access, "POST", "/api/v1/onboarding/tasks/complete", { key: t.key })
      if (r.status === 401 || ["020002", "100002"].includes(r.code)) {
        return { ok: false, expired: true, message: "新手任务上报返回登录失效" }
      }
    } catch {}
    lastKeyDone.push(t.key)
  }
  if (humanDelay) await sleep(3000)
  const after = await fetchLoomyOnbV1(a.access)
  const confirmed = []
  const stillPending = []
  if (after.ok) {
    for (const k of lastKeyDone) {
      const t = tasks.find(x => x.key === k)
      if (before.done[k] !== true && after.done[k] === true) { confirmed.push(t); doneCount++ }
      else stillPending.push(k)
    }
    const allDone = tasks.every(t => after.done[t.key] === true)
    st[id] = {
      settled: allDone, at: Date.now(), earned: after.earned,
      lastOkKeys: (rec.lastOkKeys || []).concat(confirmed.map(t => t.key)).slice(-20),
      lastTryAt: Date.now(),
      pendingKeys: Object.keys(after.done).filter(k => after.done[k] !== true),
    }
    writeLoomyOnbState(st)
    const gotPts = confirmed.reduce((s, t) => s + t.points, 0)
    const msg = confirmed.length
      ? `新手任务已确认领取 ${confirmed.length} 项（+${gotPts} 积分，累计 ${after.earned}/${after.total}）${stillPending.length || after.earned < after.total ? "；其余未完成的稍后自动继续" : "，已全部完成！"}`
      : `本次上报的 ${lastKeyDone.length} 项回读未确认到账（当前已获 ${after.earned} 积分），已记录不重复高频重试`
    return { ok: true, gained: gotPts, settled: allDone, message: msg }
  }
  return { ok: true, gained: 0, message: `已上报 ${lastKeyDone.length} 项新手任务，回读暂未成功，稍后自动复查` }
}

const __loomyTimersV1 = new Set()
function scheduleLoomyOnboarding(a, immediateManual = false) {
  if (process.env.MAGPIE_LOOMY_AUTO_ONBOARD === "0") return false
  const id = identityOfLoomy(a)
  const st = readLoomyOnbState()
  if (st[id]?.settled && !immediateManual) return false
  if (st[id]?.scheduledForDay === businessDate() && !immediateManual) return false
  st[id] = { ...(st[id] || {}), scheduledForDay: businessDate() }
  writeLoomyOnbState(st)
  // Human-like initial delay 1.5–6 minutes after check-in/login (or 15-40s on explicit card button)
  const delay = immediateManual ? (15 + Math.random() * 25) * 1000 : (1.5 + Math.random() * 4.5) * 60 * 1000
  const tm = setTimeout(async () => {
    __loomyTimersV1.delete(tm)
    try {
      await runLoomyOnboardingV1(a, { humanDelay: true, manual: false })
    } catch {}
  }, delay)
  if (tm && typeof tm.unref === "function") tm.unref()
  __loomyTimersV1.add(tm)
  return true
}

async function cdpCall(wsUrl, method, params = {}, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let done = false
    let ws
    const timer = setTimeout(() => { if (!done) { done = true; try { ws?.close() } catch {}; reject(new Error("CDP timeout")) } }, timeoutMs)
    try { ws = new WebSocket(wsUrl) } catch (e) { clearTimeout(timer); reject(e); return }
    ws.onopen = () => { try { ws.send(JSON.stringify({ id: 1, method, params })) } catch (e) { clearTimeout(timer); reject(e) } }
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(ev.data)
        if (m.id === 1) { done = true; clearTimeout(timer); try { ws.close() } catch {}; m.error ? reject(new Error(m.error.message)) : resolve(m.result) }
      } catch {}
    }
    ws.onerror = () => { if (!done) { done = true; clearTimeout(timer); reject(new Error("CDP websocket error")) } }
  })
}
async function cdpTargetCall(wsUrl, commands) {
  return new Promise((resolve) => {
    let ws
    let idx = 0
    const timer = setTimeout(() => { try { ws?.close() } catch {}; resolve() }, 6000)
    try { ws = new WebSocket(wsUrl) } catch { clearTimeout(timer); resolve(); return }
    const next = () => {
      if (idx >= commands.length) { clearTimeout(timer); try { ws.close() } catch {}; resolve(); return }
      const [method, params] = commands[idx++]
      try { ws.send(JSON.stringify({ id: idx, method, params })) } catch {}
    }
    ws.onopen = next
    ws.onmessage = () => {}
    ws.onerror = () => { clearTimeout(timer); resolve() }
    ws.onclose = () => { clearTimeout(timer); resolve() }
  })
}

async function openLoomyBrowserV1(a) {
  const id = identityOfLoomy(a)
  const dir = join(LOOMY_STATE_DIR, "browser", id)
  try { mkdirSync(dir, { recursive: true }) } catch {}
  const ws = webSessionOf(a?.webSession)
  const startUrl = "https://loomy.xunfei.cn/"
  try {
    // Reuse package's isolated Chrome launcher (remote debugging enabled, per-account
    // persistent user-data-dir, AutomationControlled disabled).
    const mod = await import("./chrome-login.mjs")
    const win = await mod.launchChromeWindow({
      startUrl: "about:blank",
      namespace: "loomy",
      profileDir: dir,
      keepProfile: true,
    })
    // Inject the account's loomy_web_session cookie into THIS profile via CDP,
    // then navigate to Loomy so the window really opens logged in.
    let injected = false
    if (win?.port) {
      const base = `http://127.0.0.1:${win.port}`
      let targets = null
      for (let i = 0; i < 20; i++) {
        try {
          const r = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(1200) })
          targets = await r.json()
          if (Array.isArray(targets) && targets.length) break
        } catch {}
        await sleep(400)
      }
      const pageT = (targets || []).find((t) => t.type === "page" && t.webSocketDebuggerUrl) || (targets || [])[0]
      if (pageT?.webSocketDebuggerUrl) {
        if (ws) {
          await cdpTargetCall(pageT.webSocketDebuggerUrl, [
            ["Network.enable", {}],
            ["Network.setCookie", { name: "loomy_web_session", value: ws, domain: ".xunfei.cn", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }],
            ["Network.setCookie", { name: "loomy_web_session", value: ws, domain: "loomy.xunfei.cn", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }],
            ["Page.enable", {}],
            ["Page.navigate", { url: startUrl }],
          ])
          injected = true
        } else {
          await cdpTargetCall(pageT.webSocketDebuggerUrl, [["Page.navigate", { url: startUrl }]])
        }
      }
    }
    if (!injected) {
      // Fallback: if CDP attach failed, spawn once more on the same profile URL so user still lands on site
      const exe = findBrowserV1()
      if (exe) {
        try {
          const child = spawn(exe, [`--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", startUrl], { detached: true, stdio: "ignore", windowsHide: false })
          child.unref()
        } catch {}
      }
    }
    return {
      message: ws
        ? (injected ? "已打开该账号专属独立 Chrome 窗口，并已注入 loomy_web_session 登录 Cookie（直接刷新即为登录态，可在页面内完成滑块/签到）" : "已为该账号打开独立 Chrome 窗口（专属 profile），请确认 Cookie 登录态后完成滑块")
        : "已为该账号打开专属独立 Chrome 窗口。注意：该账号未保存网页会话 loomy_web_session，无法直接注入网页 Cookie；请在窗口内用短信登录 Loomy 后手动完成滑块签到（登录态保留在此账号专属 profile，下次直接打开）",
      signIn: "kept",
    }
  } catch (e) {
    return { message: "打开浏览器失败：" + String(e?.message || e), signIn: "kept" }
  }
}

// One-click human slider -> /points/reward-verification/verify -> replay daily-check-in
// with X-Loomy-Reward-Verification. Never auto-solves Geetest; opens a local page
// loading Geetest v4 gt4.js bound to a button for the user to slide by hand.
async function runLoomySliderActionV1(a, openBrowserWindow = true) {
  const id = identityOfLoomy(a)
  const ch = __loomyChallengeMem.get(id)
  if (!ch?.verificationId) return { message: "当前没有待完成的签到滑块验证单（verificationId 不存在或已随进程清理）。请先点一次「立即签到」获取最新验证单，或直接点「打开该账号浏览器」手动签到。" }
  if (ch.expiresAt && ch.expiresAt < Date.now()) return { message: "上一次滑块验证单已过期，请重新点一次「立即签到」刷新验证单后再打开滑块窗口。" }
  const http = await import("node:http")
  const ws = webSessionOf(a.webSession)
  const cookieHeader = ws ? `loomy_web_session=${ws}` : ""
  const verifyHeaders = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Loomy-Client": `loomy-desktop/${LOOMY_DESKTOP_VERSION}`,
    "User-Agent": LOOMY_DESKTOP_UA,
    Origin: webBase().replace(/\/+$/, ""),
  }
  if (cookieHeader) verifyHeaders.Cookie = cookieHeader
  else {
    verifyHeaders.token = a.access
    verifyHeaders.Authorization = `Bearer ${a.access}`
  }

  return new Promise((resolve) => {
    let finished = false
    const doneOnce = (obj) => {
      if (finished) return
      finished = true
      try { server.close() } catch {}
      resolve(obj)
    }
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Loomy 签到滑块验证</title>
<script src="https://static.geetest.com/v4/gt4.js"></script></head>
<body style="font-family:system-ui,sans-serif;padding:32px;text-align:center">
<h3>Loomy 每日签到安全验证</h3>
<p>请点击下方按钮完成滑块，验证通过后窗口会自动提交并补签，可随后关闭本页。</p>
<button id="btn" style="font-size:18px;padding:12px 36px">点击完成安全验证</button>
<pre id="st"></pre>
<script>
const st = document.getElementById('st');
initGeetest4({ captchaId: ${JSON.stringify(ch.captchaId)}, product: 'bind', language: 'zho', https: true }, function(captcha) {
  captcha.appendTo(document.body);
  document.getElementById('btn').onclick = () => captcha.showBox();
  captcha.onSuccess(function() {
    st.textContent = '滑块通过，正在提交验证…';
    const r = Object.assign({}, captcha.getValidate());
    fetch('/done', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(r) })
      .then(x => x.json()).then(j => { st.textContent = j.message || '完成，可关闭窗口'; })
      .catch(e => { st.textContent = '提交异常: ' + e; });
  });
});
</script></body></html>`
    const server = http.createServer(async (req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(html)
        return
      }
      if (req.method === "POST" && req.url === "/done") {
        let raw = ""
        req.on("data", (c) => { raw += c; if (raw.length > 65536) req.destroy() })
        req.on("end", async () => {
          let m = {}
          try { m = JSON.parse(raw) } catch {}
          try {
            const vr = await fetch(`${webBase().replace(/\/+$/, "")}/api/workspace/points/reward-verification/verify`, {
              method: "POST",
              headers: verifyHeaders,
              body: JSON.stringify({
                verificationId: ch.verificationId,
                lot_number: String(m.lot_number ?? ""),
                captcha_output: String(m.captcha_output ?? ""),
                pass_token: String(m.pass_token ?? ""),
                gen_time: String(m.gen_time ?? ""),
              }),
              proxy: "",
              redirect: "manual",
              signal: AbortSignal.timeout(REQUEST_TIMEOUT),
            })
            const vt = await vr.text().catch(() => "")
            let vj = null
            try { vj = JSON.parse(vt) } catch {}
            if (vr.status !== 200 || (vj && vj.success === false && !String(vj.code || "").includes("ALREADY"))) {
              const msg = `验证提交未通过（HTTP ${vr.status}：${webSaid(vj, vt)}）`
              res.writeHead(200, { "content-type": "application/json" })
              res.end(JSON.stringify({ message: msg }))
              doneOnce({ message: msg })
              return
            }
            const ck = await runLoomyCheckinReplayWithVerificationV1(a, ch.verificationId)
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ message: ck.message }))
            doneOnce({ message: `滑块验证完成：${ck.message}`, outcome: ck.outcome, ...(ck.credit ? { credit: ck.credit } : {}), signIn: "kept" })
          } catch (e) {
            const msg = "验证提交异常：" + String(e?.message || e)
            try { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ message: msg })) } catch {}
            doneOnce({ message: msg })
          }
        })
        return
      }
      res.writeHead(404); res.end()
    })
    server.listen(0, "127.0.0.1", async () => {
      const port = server.address()?.port
      const url = `http://127.0.0.1:${port}/`
      if (openBrowserWindow) {
        try {
          const mod = await import("./chrome-login.mjs")
          await mod.launchChromeWindow({ startUrl: url, namespace: "loomy-verify", profileDir: join(LOOMY_STATE_DIR, "browser", id), keepProfile: true })
        } catch {
          const exe = findBrowserV1()
          if (exe) try { const c = spawn(exe, [url], { detached: true, stdio: "ignore" }); c.unref() } catch {}
        }
      }
      const to = setTimeout(() => doneOnce({ message: "滑块窗口已打开，但 3 分钟内未完成滑块（窗口若仍在可继续滑；也可稍后重新点击「滑块验证并补签」或手动签到）" }), 180_000)
      if (typeof to.unref === "function") to.unref()
    })
  })
}

async function runLoomyCheckinReplayWithVerificationV1(a, verificationId) {
  const date = businessDate()
  const ws = webSessionOf(a.webSession)
  const extra = { "X-Loomy-Reward-Verification": verificationId }
  const r = await loomyWorkspaceFetchV1(a.access, "POST", "/api/workspace/points/daily-check-in", { businessDate: date }, { webSession: ws, account: a, extraHeaders: extra })
  const cj = r.j || {}
  if (cj?.success === true && (cj?.data?.dailyCheckIn?.status === "claimed" || cj?.data?.status === "claimed")) {
    const got = toNum(cj.data?.dailyCheckIn?.amount ?? cj.data?.amount) ?? 2000
    return { outcome: "claimed", credit: got, message: `补签成功 +${got} 积分` }
  }
  // confirm via readback
  const sum = await loomyWorkspaceFetchV1(a.access, "GET", "/api/workspace/auth/points-summary", undefined, { webSession: ws, account: a }).catch(() => null)
  if (sum?.j?.data?.dailyCheckIn?.status === "claimed") {
    const got = toNum(sum.j.data.dailyCheckIn.amount) ?? 2000
    return { outcome: "done", credit: got, message: `今日已签到（${got} 积分已入账）` }
  }
  const ci = loomyErrorCodesAndText(cj, r.text)
  return { outcome: "failed", message: `重放签到未确认（HTTP ${r.status}）：${ci.said || ci.codes.join(",") || "请稍后再试"}` }
}

function findBrowserV1() {
  if (process.env.MAGPIE_LOOMY_BROWSER && existsSync(process.env.MAGPIE_LOOMY_BROWSER)) return process.env.MAGPIE_LOOMY_BROWSER
  const cands = [
    join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    join(process.env.PROGRAMFILES || "C:/Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    join(process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
    join(process.env.PROGRAMFILES || "C:/Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
  ]
  for (const c of cands) { try { if (c && existsSync(c)) return c } catch {} }
  return ""
}

export async function LoomyAuthPlugin({ client } = {}) {
  const methods = []

  methods.push({
    type: "oauth",
    label: "短信验证码登录（SMS sign-in）",
    prompts: [{ type: "text", key: "phone", message: "手机号（中国大陆 11 位）", validate: (v) => (normalizePhone(v) ? undefined : "请填写 11 位中国大陆手机号") }, WEB_SESSION_PROMPT],
    authorize: async (inputs) => {
      const phone = normalizePhone(inputs?.phone)
      if (!phone) return { type: "failed", error: "请填写 11 位中国大陆手机号" }
      const web = webSessionInput(inputs)
      if (web.error) return { type: "failed", error: web.error }
      // send the code now; the code the user pastes next completes it
      let msgid
      try {
        const sent = await signedPost("/login/phone/sendMsgCode", { base: makeBase(), param: { ccode: "86", phone, expire: 300 } })
        if (codeOf(sent) !== OK) return { type: "failed", error: `验证码发送失败：${messageOf(sent) || `code=${codeOf(sent)}`}` }
        msgid = sent?.data?.msgid
        if (!msgid) return { type: "failed", error: "验证码发送成功但上游没有返回 msgid" }
      } catch (e) {
        return { type: "failed", error: String(e?.message ?? e) }
      }
      return {
        url: "",
        instructions: `验证码已发送到 ${phone.slice(0, 3)}****${phone.slice(-4)}，请输入收到的 6 位验证码。`,
        method: "code",
        callback: async (code) => {
          const mcode = String(code ?? "").trim()
          if (!/^\d{6}$/.test(mcode)) return { type: "failed", error: "请输入 6 位数字验证码" }
          try {
            const answer = await signedPost("/login/phone/checkCode", {
              base: makeBase(),
              param: { ccode: "86", phone, mcode, msgid, expire: 1209600 },
            })
            if (AUTH_CODES.has(codeOf(answer)))
              return { type: "failed", error: "登录失败：登录态已失效，请重新获取验证码" }
            if (codeOf(answer) !== OK) return { type: "failed", error: `登录失败：${messageOf(answer) || `code=${codeOf(answer)}`}` }
            const session = String(answer?.data?.session ?? "").trim()
            if (!session) return { type: "failed", error: "登录成功但上游没有返回 session" }
            const userId = String(answer?.data?.userid ?? "")
            const now = Date.now()
            return {
              type: "success",
              refresh: "",
              access: session,
              expires: now + SESSION_TTL, // the session the client asks for is 14 days
              signedInAt: now,
              accountId: `${phone.slice(0, 3)}****${phone.slice(-4)}`,
              // two phones masked alike stay two accounts (magpie's host
              // tells accounts of one name apart by uid)
              ...(userId ? { uid: userId } : {}),
              userId,
              source: "sms",
              ...(web.session ? { webSession: web.session } : {}),
            }
          } catch (e) {
            return { type: "failed", error: String(e?.message ?? e) }
          }
        },
      }
    },
  })
  methods.push({
    type: "oauth",
    label: "手动粘贴 session 或 JSON（Paste token / JSON）",
    prompts: [
      {
        type: "text",
        key: "session",
        message: "session（token 头的值，14 天有效）或单个账号 JSON（auth-session.json / dsh-connect-loomy）",
        validate: (v) => (v && v.trim() ? undefined : "必填"),
      },
      WEB_SESSION_PROMPT,
    ],
    // an oauth authorize() hands back {url, method, instructions, callback}
    // and the host finishes the sign-in by calling callback() — returning
    // the account directly leaves the host on a callback that doesn't exist
    authorize: async (inputs, ctx) => {
      const raw = String(inputs?.session ?? "").trim()
      if (!raw) return { type: "failed", error: "session 必填" }
      const web = webSessionInput(inputs)
      if (web.error) return { type: "failed", error: web.error }
      let parsed = null
      if (raw.startsWith("{") || raw.startsWith("[")) {
        const got = parseLoomyImportText(raw)
        if (got.error) return { type: "failed", error: got.error }
        if (got.entries.length > 1) {
          return {
            type: "failed",
            error: `这段 JSON 包含 ${got.entries.length} 个账号，请使用「从文件导入账号…」一次批量导入`,
          }
        }
        parsed = got.entries[0]
      }
      const session = parsed ? parsed.session : raw
      const was = ctx?.account
      const keepWeb = !web.session && !parsed?.webSession && was?.webSession && sameAccount(was, { access: session, userId: parsed?.userId }) ? was.webSession : ""
      const webSession = web.session || parsed?.webSession || keepWeb
      return {
        url: "",
        instructions: parsed ? `已解析账号 JSON（${parsed.accountId}），确认即完成登录。` : "已取到粘贴的 session，确认即完成登录。",
        method: "auto",
        // each pasted session its own name: magpie's host keeps one account
        // per name, so one name for every paste put a second pasted account
        // over the first, and signing one in again dropped another; auth.same
        // matches an existing account by userId or identical session token
        callback: async () => ({
          type: "success",
          refresh: "",
          access: session,
          expires: parsed?.expires || 0,
          ...(parsed?.signedInAt ? { signedInAt: parsed.signedInAt } : {}),
          accountId: parsed ? parsed.accountId : pastedName(session),
          ...(parsed?.userId ? { uid: parsed.userId, userId: parsed.userId } : {}),
          source: parsed ? "json" : "manual",
          ...(webSession ? { webSession } : {}),
        }),
      }
    },
  })

  // the web session alone, for an account signed in already (#2764): its
  // web session goes stale on its own while the gateway session chat runs
  // on still works, and the only way in was a whole new sign-in by SMS.
  // magpie hands a sign-in again its account's saved sign-in (ctx.account,
  // magpie's own field); this keeps every field of it and puts the new web
  // session in, so the account stays the same one
  methods.push({
    type: "oauth",
    label: "只更新网页会话（Web session only）",
    prompts: [{ ...WEB_SESSION_PROMPT, message: "网页会话 loomy_web_session（loomy.xunfei.cn 网页登录后从浏览器 Cookie 复制）", required: true, validate: (v) => (webSessionOf(v) ? undefined : "这不像 loomy_web_session 的值：只填 Cookie 里它的值") }],
    authorize: async (inputs, ctx) => {
      const web = webSessionInput(inputs)
      if (web.error || !web.session) return { type: "failed", error: web.error || "请填写网页会话 loomy_web_session" }
      const was = ctx?.account
      if (was?.type !== "oauth" || !was.access)
        return { type: "failed", error: "这个方式只给已登录的 Loomy 账号换网页会话：请在 magpie 这个账号那一行的 ⋯ › 重新登录 里选它（magpie 太旧没有这一项时先更新 magpie）；新账号请用短信或粘贴 session 登录" }
      const { type: _type, ...kept } = was
      return {
        url: "",
        instructions: "已取到新的网页会话，确认即保存到这个账号。",
        method: "auto",
        callback: async () => ({ ...kept, type: "success", webSession: web.session }),
      }
    },
  })

  const authHooks = {
      provider: ID,
      // Loomy has no renewal: its own client (0.9.39), web app and every
      // port of it (agent2api, magpie-providers-hub) only sign in again. A
      // session is asked for 14 days, and its end is refreshed only by
      // signing in again (SMS or paste)
      async loader(getAuth) {
        const a = await getAuth()
        if (a?.type !== "oauth") return {}
        // draw sends magpie's images request to the same gateway's
        // /images/generations with the session, as #609's reporter measured:
        // 200 {"created":…,"data":[{"url":…}],"points_consumed":110}. The
        // answer is plain JSON, so it is asked for as JSON, not as a stream;
        // the body goes as magpie wrote it (the chat path's rewrites are
        // about messages, which a draw has none of)
        const draw = async (body, signal) => {
          const now = (await getAuth()) ?? a
          const session = now?.access ?? a.access
          if (!session) return errorResponse(401, "Loomy 登录态缺失，请重新登录")
          let res
          try {
            res = await fetch(`${modelBase()}/images/generations`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json;charset=utf-8",
                Accept: "application/json",
                token: session,
                Authorization: `Bearer ${session}`,
                ...clientHeaders(now, { kernel: false, purpose: "image_generate" }),
              },
              body,
              signal,
            })
          } catch (e) {
            return errorResponse(502, e?.message ?? String(e))
          }
          if (res.status === 401 || res.status === 403) return deniedStatus(res, now)
          if (!res.ok) return upstreamErrorPassthrough(res, `Loomy 上游返回 ${res.status}`)
          return businessRefusal(res, now)
        }
        // videos at the same gateway, as Loomy 2.0's video tool asks for
        // them (see loomyVideoBody): the session in token and Authorization
        // as on every path here, the client's name, and on a start a fresh
        // Idempotency-Key and a TurnId. A start that failed after it was sent
        // isn't sent again: magpie tries the next account or member only on
        // an answer, and Loomy may have taken it
        const video = async (method, path, body, signal) => {
          const now = (await getAuth()) ?? a
          const session = now?.access ?? a.access
          if (!session) return errorResponse(401, "Loomy 登录态缺失，请重新登录")
          const headers = {
            Accept: "application/json",
            token: session,
            Authorization: `Bearer ${session}`,
            "X-Loomy-Client": `loomy-desktop/${CLIENT_VERSION}`,
          }
          if (method === "POST")
            Object.assign(headers, { "Content-Type": "application/json;charset=utf-8", "Idempotency-Key": randomUUID(), TurnId: randomUUID() })
          let res
          try {
            res = await fetch(`${modelBase()}${path}`, { method, headers, body, signal, redirect: "manual" })
          } catch (e) {
            return errorResponse(502, e?.message ?? String(e))
          }
          return { res, now }
        }
        const videoTask = async (method, path, body, signal, wantId) => {
          const got = await video(method, path, body, signal)
          if (got instanceof Response) return got
          const { res, now } = got
          if (res.status === 401 || res.status === 403) return deniedStatus(res, now)
          if (!res.ok) return upstreamErrorPassthrough(res, `Loomy 视频服务返回 ${res.status}`)
          const checked = await businessRefusal(res, now)
          if (checked.status !== 200) return checked
          let task
          try {
            task = JSON.parse(await checked.text())
          } catch {
            return errorResponse(502, "Loomy 视频服务的回答不是 JSON")
          }
          if (!task || typeof task.id !== "string" || !VIDEO_ID.test(task.id) || (wantId && task.id !== wantId))
            return errorResponse(502, "Loomy 视频服务回答的不是视频任务")
          return new Response(JSON.stringify(asOpenAIVideo(task)), { status: 200, headers: { "content-type": "application/json" } })
        }
        const videoContent = async (id, signal) => {
          const got = await video("GET", `/videos/${encodeURIComponent(id)}/content`, undefined, signal)
          if (got instanceof Response) return got
          const { res, now } = got
          let download = res
          if ([301, 302, 303, 307, 308].includes(res.status)) {
            const at = res.headers.get("location")
            let target
            try {
              target = new URL(at ?? "", `${modelBase()}/`).href
            } catch {}
            // fetched without the session, never sent anywhere but a public
            // https address or the gateway itself
            if (!target || (!publicHttps(target) && new URL(target).origin !== new URL(modelBase()).origin))
              return errorResponse(502, `Loomy 视频服务给的下载地址不可用：${String(at ?? "").slice(0, 200) || "空"}`)
            try {
              download = await fetch(target, { signal, redirect: "error" })
            } catch (e) {
              return errorResponse(502, `视频下载失败：${e?.message ?? e}`)
            }
            if (!download.ok) return errorResponse(502, `视频下载失败：HTTP ${download.status}`)
          } else {
            if (res.status === 401 || res.status === 403) return deniedStatus(res, now)
            if (!res.ok) {
              const raw = await res.text().catch(() => "")
              return errorResponse(res.status, `Loomy 视频服务返回 ${res.status}: ${raw.slice(0, 4096) || "无错误说明"}`)
            }
            // JSON where the video should be: a sign-in refusal (100002) or
            // a task not made yet, never the video
            if (/json/i.test(res.headers.get("content-type") ?? "")) {
              const checked = await businessRefusal(res, now)
              if (checked.status !== 200) return checked
              const raw = await checked.text().catch(() => "")
              return errorResponse(502, `Loomy 没有给出视频文件：${raw.slice(0, 600) || "空"}`)
            }
          }
          const headers = { "content-type": download.headers.get("content-type")?.startsWith("video/") ? download.headers.get("content-type") : "video/mp4" }
          const length = download.headers.get("content-length")
          if (length) headers["content-length"] = length
          return new Response(download.body, { status: 200, headers })
        }
        return {
          baseURL: modelBase(),
          apiKey: "loomy",
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            const pathname = new URL(url).pathname
            if (/\/images\/generations$/.test(pathname)) return draw(await bodyText(input, init), init.signal)
            const method = String(init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
            if (/\/videos$/.test(pathname) && method === "POST") {
              const made = loomyVideoBody(await bodyText(input, init))
              if (!made.json) return errorResponse(made.status, made.message)
              return videoTask("POST", "/videos", made.json, init.signal)
            }
            const asked = /\/videos\/([^/]+)(\/content)?$/.exec(pathname)
            if (asked && method === "GET") {
              const id = decodeURIComponent(asked[1])
              if (!VIDEO_ID.test(id)) return errorResponse(404, `不是 Loomy 的视频任务：${id.slice(0, 200)}`)
              if (asked[2]) return videoContent(id, init.signal)
              return videoTask("GET", `/videos/${encodeURIComponent(id)}`, undefined, init.signal, id)
            }
            // /images/edits is not served: magpie sends an edit to a plugin
            // as multipart (internal/gateway/draw.go drawImages), and no one
            // has measured what Loomy's gateway takes for one (#609)
            if (!/\/chat\/completions$/.test(pathname))
              return errorResponse(404, "only chat completions, image generations and videos are served")
            let chat
            try {
              chat = JSON.parse(await bodyText(input, init))
            } catch {
              return errorResponse(400, "a request that isn't JSON")
            }
            const now = (await getAuth()) ?? a
            const session = now?.access ?? a.access
            if (!session) return errorResponse(401, "Loomy 登录态缺失，请重新登录")

            // the body as Loomy's own client writes it: reasoning folded to
            // its three levels, and deepseek's images as base64 markers
            try {
              foldReasoning(chat)
              if (prefersTagFormat(chat.model)) rewriteImagesToTags(chat)
            } catch {}
            // the body as it goes on the wire: everything the gateway counts
            // (messages, system, tools, tool calls) and the JSON around it
            const body = JSON.stringify(chat)
            const sent = Buffer.byteLength(body, "utf8")
            return loomyChatWithRetry({ input, init, chat, body, sent, now, modelBase, clientHeaders, chatHeaders, getAuth, a, sessionRef: { session } })
          },
        }
      },
      async usage(getAuth) {
        let a
        try {
          a = await getAuth()
          if (a?.type !== "oauth") return { error: "not signed in", signIn: "kept" }
          a = await refreshLoomySessionFromWebSessionV1(a, client)
          const payload = await tokenRequest("GET", "/api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat", a.access)
          const code = codeOf(payload)
          if (AUTH_CODES.has(code)) return { error: lapsedText(a, messageOf(payload) || `code=${code}`), signIn: "expired" }
          if (code !== OK) return { error: `积分查询失败：${messageOf(payload) || `code=${code}`}`, signIn: "kept" }
          const data = (payload?.data?.data && typeof payload.data.data === "object" && !Array.isArray(payload.data.data)) ? payload.data.data : (payload?.data ?? {})
          const daily = toNum(data.dailyBalance)
          const permanent = toNum(data.balance)
          // this endpoint is a records list, so a reply without the balance
          // fields is a realistic case — "unknown" must not read as a
          // confident zero
          const pairPresent = toNum(data.dailyLimitPoints) != null && toNum(data.dailyRemainingPoints) != null
          if (daily == null && permanent == null && !pairPresent)
            return { error: `积分响应没有返回余额字段（${JSON.stringify(data).slice(0, 120)}）`, signIn: "kept" }
          // the daily wallet from the vendor's own numbers: spent is
          // dailyLimitPoints - dailyRemainingPoints. When the pair is absent
          // the wallet is an amount with no limit — a made-up limit would
          // always read as full
          const dailyLimit = toNum(data.dailyLimitPoints)
          const dailyRemaining = toNum(data.dailyRemainingPoints)

          // the daily wallet shows from whichever numbers came back: the
          // limit/remaining pair alone is enough (remaining IS its number);
          // with only dailyBalance it is an amount without a limit; with
          // neither, no daily wallet at all — a missing one is not 0
          // In magpie's window, `used` is the share spent (0–100) and
          // `amount` the credits spent of `limit` (plugins#889): sent as a
          // count and as what was left, a percentage cap read 800 spent as
          // 800% and an amount cap compared the credits left with the cap
          const dailySpent = dailyLimit != null && dailyRemaining != null ? Math.min(dailyLimit, Math.max(0, dailyLimit - dailyRemaining)) : null
          const dailyLeft = dailyRemaining != null ? dailyRemaining : daily
          const dailyWallet =
            dailyLimit != null && dailyRemaining != null
              ? { name: "每日赠送积分", used: dailyLimit > 0 ? (100 * dailySpent) / dailyLimit : 0, amount: dailySpent, limit: dailyLimit, unit: "积分", display: `剩余 ${fmtPoints(dailyLeft)} 积分`, resetsAt: beijingMidnight(), span: 86400 }
              : dailyLeft != null
                ? { name: "每日赠送积分", used: null, amount: dailyLeft, display: `剩余 ${fmtPoints(dailyLeft)} 积分`, unit: "积分" }
                : null
          // the permanent wallet comes back as a balance alone, with no
          // total and nothing spent, so on its own there is no share or
          // spent amount a cap could read
          const permanentWallet = permanent != null ? { name: "永久积分", used: null, amount: permanent, display: `剩余 ${fmtPoints(permanent)} 积分`, unit: "积分" } : null
          const windows = [...(dailyWallet ? [dailyWallet] : []), ...(permanentWallet ? [permanentWallet] : [])]
          // A request draws the daily credits first and the permanent ones
          // after, so the account stops only when both are gone (gocccy0 on
          // X): the daily wallet as the window that stops it held an account
          // with permanent credits left, and the permanent one as text alone
          // left routing nothing to read. So routing reads one window, the two
          // added up (totalOf), and the two wallets are shown beside it, set
          // aside, as WorkBuddy's plan and extra credits are.
          const total = totalOf(dailyWallet, dailyLeft, permanent)
          if (total) {
            for (const w of windows) w.aside = true
            windows.unshift(total)
          }
          // Session expiry note: `expires` is the client's initial 14-day window
          // (or a refreshed session's expiry), never trusted ahead of the live
          // balance read that just succeeded. Past dates must not be formatted
          // as "将于 … 到期"; only a genuinely upcoming expiry within 3 days
          // is mentioned, and points stay in `balance` regardless.
          const expMs = Number(a.expires) || 0
          let sessionNote = ""
          if (expMs > Date.now() && expMs - Date.now() <= 3 * 86400_000) {
            const bj = new Date(expMs + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ")
            sessionNote = `模型会话有效期至 ${bj}（北京）`
          }
          const parts = []
          if (dailyLeft != null || permanent != null) {
            const seg = []
            if (dailyLeft != null) seg.push(`每日赠送 ${fmtPoints(dailyLeft)}`)
            if (permanent != null) seg.push(`永久 ${fmtPoints(permanent)}`)
            const totalLeft = (Math.max(0, dailyLeft ?? 0) + Math.max(0, permanent ?? 0))
            parts.push(`剩余积分 ${fmtPoints(totalLeft)}（${seg.join(" · ")}）`)
          }
          if (sessionNote) parts.push(sessionNote)
          return {
            plan: NAME, ...(parts.length ? { balance: parts.join("；") } : {}), user: a.name || a.accountId, windows, signIn: "kept",
            actions: [{ id: "checkin", label: "立即签到" }, { id: "onboarding", label: "领新手任务积分" }, { id: "open_browser", label: "打开该账号浏览器" }, { id: "verify_slider", label: "滑块验证并补签" }],
          }
        } catch (e) {
          if (e?.signIn === "expired") return { error: lapsedText(a, e.message), signIn: "expired" }
          return { error: String(e?.message ?? e), signIn: "kept" }
        }
      },
      // the daily check-in (plugins#2489, AyzRuoshui): the website's
      // POST /api/workspace/points/daily-check-in with the loomy_web_session
      // cookie and {"businessDate":"YYYY-MM-DD"} in Beijing's day is what
      // credits the day's grant. The gateway's /api/v1/points/first-login
      // this pressed before answers success on every call and credits
      // nothing, so its success was shown as 「已签到」 while the day's
      // credits never came; it is no longer sent. Without the cookie nothing
      // is sent and the check-in fails saying so.
      //
      // The reply names the day's state, not what this call did: a repeat
      // answers the same {"status":"claimed","amount":5000,...} and moves no
      // balance. So a confirmed day is "done" (in for today), never
      // "claimed" with a credit this call can't be shown to have given
      // local patch: magpie-plugin-loomy enhancement v1 (token-native checkin 2000 + onboarding tasks + open browser)
      async checkin(getAuth, options = {}) {
        await __checkinPace(ID, options, (o) => !!(o?.force || o?.manual || o?.verifySlider))
        let a
        try { a = await getAuth() } catch (e) { return { outcome: "failed", message: `读取账号凭证异常：${e?.message || e}`, until: new Date(Date.now() + 3600_000).toISOString(), signIn: "kept" } }
        if (a?.type !== "oauth" || !a.access) return { outcome: "failed", message: "Loomy 未登录或缺少 session", until: nextLoomyBj0020Iso(), signIn: "expired" }
        // Shared account lock across host/background so manual + scheduled never double-claim
        const lockRel = acquireLoomyLock(identityOfLoomy(a))
        if (!lockRel) return { outcome: "failed", message: "该账号 Loomy 签到任务正在执行中（锁冲突），15 分钟后再试", until: new Date(Date.now() + 15 * 60_000).toISOString(), signIn: "kept" }
        try {
          const date = businessDate()
          const res = await runLoomyCheckinV1(a.access, date, a.webSession || "", a)
          // schedule onboarding tasks asynchronously after successful/confirmed check-in (never block host checkin reply)
          if (res.outcome === "claimed" || res.outcome === "done") {
            try { scheduleLoomyOnboarding(a, false) } catch {}
          }
          return res
        } finally {
          lockRel()
        }
      },
      async action(getAuth, provider, { id } = {}) {
        if (id === "checkin") {
          // 人在卡片上点「立即签到」：不走后台节流，且遇到滑块时直接把该账号的滑块验证窗口弹出来
          //（不用再多点一次「滑块验证并补签」）；窗口打开后由后台服务自动完成验证并补签。
          const r = await authHooks.checkin(getAuth, { manual: true })
          if (r?.outcome === "captcha") {
            const a = await getAuth().catch(() => null)
            if (a?.access) {
              // 有验证单 → 弹专用滑块窗口（滑完自动补签）；上游没给验证单 → 直接弹带登录态的 Loomy 窗口
              const ch = __loomyChallengeMem.get(identityOfLoomy(a))
              const hasChallenge = Boolean(ch?.verificationId) && !(ch.expiresAt && ch.expiresAt < Date.now())
              if (hasChallenge) runLoomySliderActionV1(a, true).catch(() => null)
              else openLoomyBrowserV1(a).catch(() => null)
              return { ...r, message: String(r.message || "") + (hasChallenge ? "（已同步弹出该账号的滑块验证窗口，请在窗口内完成滑块）" : "（已同步弹出带该账号登录态的 Loomy 窗口，请在窗口内完成验证并签到）") }
            }
          }
          return r
        }
        if (id === "open_browser") {
          const a = await getAuth()
          if (!a?.access) return { message: "该账号没有登录态", signIn: "expired" }
          return openLoomyBrowserV1(a)
        }
        if (id === "verify_slider") {
          const a = await getAuth()
          if (!a?.access) return { message: "该账号未登录", signIn: "expired" }
          return runLoomySliderActionV1(a, true)
        }
        if (id !== "onboarding" && id !== "tasks") return { message: `未知操作：${id || ""}` }
        const a = await getAuth()
        if (!a?.access) return { message: "该账号未登录", signIn: "expired" }
        const r = await runLoomyOnboardingV1(a, { humanDelay: true, manual: true })
        return { message: r.message || r.summary || "新手任务处理完成" }
      },
      same: sameAccount,
      importFrom: IMPORT_FROM.en,
      importFroms: IMPORT_FROM.froms,
      async import(texts, { signal } = {}) {
        const files = Array.isArray(texts) ? texts : [texts]
        const results = []
        const seenSessions = new Set()
        for (const text of files) {
          const parsed = parseLoomyImportText(text)
          if (parsed.error) {
            results.push({ type: "failed", error: parsed.error })
            continue
          }
          for (const entry of parsed.entries) {
            if (seenSessions.has(entry.session)) continue
            seenSessions.add(entry.session)
            try {
              const payload = await tokenRequest("GET", "/api/v1/models", entry.session, undefined, signal)
              const code = codeOf(payload)
              if (AUTH_CODES.has(code)) {
                results.push({ type: "failed", accountId: entry.accountId, error: `Loomy 登录态已失效（${messageOf(payload) || `code=${code}`}）` })
                continue
              }
              if (code && code !== OK) {
                results.push({ type: "failed", accountId: entry.accountId, error: `Loomy 校验失败（${messageOf(payload) || `code=${code}`}）` })
                continue
              }
            } catch (e) {
              if (signal?.aborted) throw e
              results.push({ type: "failed", accountId: entry.accountId, error: String(e?.message ?? e) })
              continue
            }
            results.push({
              type: "success",
              refresh: "",
              access: entry.session,
              expires: entry.expires,
              ...(entry.signedInAt ? { signedInAt: entry.signedInAt } : {}),
              accountId: entry.accountId,
              ...(entry.userId ? { uid: entry.userId, userId: entry.userId } : {}),
              source: "import",
              ...(entry.webSession ? { webSession: entry.webSession } : {}),
            })
          }
        }
        return results
      },
      methods,
  }
  return {
    auth: authHooks,
    async config(config) {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      // the static table (captured from the live endpoint) keeps the picker
      // usable before the first sign-in; once signed in the models hook
      // lists /api/v1/models and drops the static ids it doesn't name
      config.provider[ID] = {
        name: NAME,
        npm: "@ai-sdk/openai-compatible",
        api: modelBase(),
        ...was,
        models: sanitizeModelContexts({ ...STATIC_MODELS, ...(was.models ?? {}) }),
      }
    },
    provider: {
      id: ID,
      async models(p, { auth } = {}) {
        if (auth?.type !== "oauth" || !auth.access) return applyFeeFields(sanitizeModelContexts(p.models))
        try {
          const payload = await tokenRequest("GET", "/api/v1/models", auth.access)
          // a refusal in a 200 lists nothing: what was given (the static
          // table at first) isn't the account's list, so magpie keeps the
          // one it had and the models picked from it
          if (codeOf(payload) && codeOf(payload) !== OK) return fellBack(applyFeeFields(sanitizeModelContexts(p.models)))
          const entries = Array.isArray(payload?.data) ? payload.data : []
          const listed = new Set()
          for (const entry of entries) {
            const m = catalogModel(entry)
            if (!m) continue
            p.models[m.id] = listedModel(p.models[m.id], m, entry)
            listed.add(m.id)
          }
          // an empty list says nothing about the account: what was given stays
          if (!listed.size) return fellBack(applyFeeFields(sanitizeModelContexts(p.models)))
          // the static table is the catalog of 2026-10, there for before a
          // sign-in. Loomy answers an id it no longer lists with Spark
          // (spark-x2.6-low), with a 200, so a static id the account's list
          // doesn't name would go out as a model it isn't (plugins#2273).
          // auto is Loomy's own router, never a listed model, and stays
          for (const id of Object.keys(STATIC_MODELS)) if (id !== "auto" && !listed.has(id)) delete p.models[id]
          return applyFeeFields(sanitizeModelContexts(p.models))
        } catch {
          return fellBack(applyFeeFields(sanitizeModelContexts(p.models)))
        }
      },
    },
  }
}

// fellBack marks a list that isn't the account's own (magpie's plugin
// host reads Symbol.for("magpie.fellBack"))
function fellBack(models) {
  return Object.defineProperty(models, Symbol.for("magpie.fellBack"), { value: true, configurable: true })
}

// for tests
export const _internal = {
  runLoomyCheckinV1, runLoomyOnboardingV1, scheduleLoomyOnboarding, identityOfLoomy, openLoomyBrowserV1,
  loomyWorkspaceHeadersV1, loomyAccountDeviceId, nextLoomyBj0020Iso, loomyCaptchaUntilIso, runLoomySliderActionV1, refreshLoomySessionFromWebSessionV1,
  acquireLoomyLock,
  retryableRefusal,
  bodyCapRefusal,
  vendorSaid,
  BODY_CAP,
  businessRefusal,
  upstreamErrorPassthrough,
  deniedStatus,
  ID,
  NAME,
  STATIC_MODELS,
  signHeaders,
  escapedPath,
  contentMD5,
  foldReasoning,
  prefersTagFormat,
  rewriteImagesToTags,
  splitRateSuffix,
  catalogModel,
  KNOWN_RATES,
  knownRateOf,
  applyFeeFields,
  rateNum,
  isCreditRefusal,
  overloadedResponse,
  __loomyLimiter,
  loomyChatOnce,
  loomyChatWithRetry,
  acquirePermit,
  releasePermit,
  releaseOnStreamEnd,
  abortedSleep,
  backoffDelayMs,
  normalizePhone,
  makeBase,
  toNum,
  beijingMidnight,
  businessDate,
  webSessionOf,
  totalOf,
  deviceId,
  clientHeaders,
  chatHeaders,
  modalitiesOf,
  listedModel,
  loomyVideoBody,
  asOpenAIVideo,
  publicHttps,
  tokenRequest,
  parseLoomyImportText,
  sameAccount,
  realisticContextFor,
  sanitizeModelContexts,
  wrapChatUsage: __usageGuard.wrap,
}
