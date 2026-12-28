// 纯算法自动领取小浣熊每日积分：Node + jsdom 跑阿里云验证码 SDK（不启动 Chrome）。
//
// fork 新增（2026-12-28）：思路移植自本地 cmcc_slider_reverse 项目的 jsdom 补环境解法。
// 小浣熊签到用的是阿里云验证码 2.0 的「无痕验证」（SceneId 1pkmy0x3 / prefix hk1r5l）：
//   Log1 → FeiLin 设备指纹 → InitCaptchaV3(TRACELESS) → dynamicJS → 点击触发无痕验证
//   → captchaVerifyCallback(CaptchaVerifyParam) → POST /api/web/points/v2/daily-claim
// 低风险时不需要真的拖滑块（滑块只是无痕失败后的二次挑战）；遇到滑块/验证码被拒等
// 情况这个脚本给出 outcome:"fallback"，由 claim-worker 交回原来的 Playwright 流程。
//
// 用法: node claim-solver.mjs
//   环境变量: RACCOON_ACCESS_TOKEN（必填，小浣熊 access token）
//             RACCOON_CLAIM_ORIGIN（默认 https://xiaohuanxiong.com）
//             RACCOON_SOLVER_DEBUG=1 时把过程日志打到 stderr
// 输出: stdout 最后一行 JSON：
//   {"ok":true,"outcome":"claimed",...} | {"ok":true,"outcome":"done"} | {"ok":true,"outcome":"inactive"}
//   {"ok":false,"outcome":"fallback","reason":"...","code":...,"status":...}
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"
import https from "node:https"
import { fetchWithHostFailover } from "./host-failover.mjs"
import { resultFromClaim } from "./claim-worker.mjs"

const SETTING_PATH = "/api/web/office/v3/setting_info"
const PREPARE_PATH = "/api/web/points/v2/daily-claim/prepare"
const CLAIM_PATH = "/api/web/points/v2/daily-claim"

// 小浣熊官网「领取积分」的阿里云验证码场景（页面 JS 里写死的常量）
const SCENE_ID = "1pkmy0x3"
const PREFIX = "hk1r5l"
const REGION = "cn"
const PAGE_ORIGIN = "https://www.xiaohuanxiong.com"
const SDK_URL = "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js"
const SDK_CACHE = join(tmpdir(), "raccoon-aliyun-captcha-sdk.js")
const SDK_CACHE_MAX_AGE_MS = 24 * 60 * 60_000

// iPad WebView 环境（与 cmcc_slider_reverse 实测通过 T001 的环境一致）。
// 阿里云风控会核对 UA 与 touch 能力；用桌面 UA 配 jsdom 的触摸能力容易被判 F001。
const UA = "Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) MCloudApp/13.0.0 iPad AppLanguage/zh-CN"

const DEBUG = process.env.RACCOON_SOLVER_DEBUG === "1"
function debug(...args) {
  if (DEBUG) console.error("[claim-solver]", ...args)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ── 小浣熊接口 ────────────────────────────────────────────────────────────────

async function apiJson(site, path, { token, method = "POST", body, timeoutMs = 20_000 } = {}) {
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
    "X-Raccoon-Language": "zh",
  }
  const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json"
    init.body = typeof body === "string" ? body : JSON.stringify(body)
  }
  const response = await fetchWithHostFailover(`${site}${path}`, init)
  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    payload = { message: text.slice(0, 300) }
  }
  return { status: response.status, payload }
}

// ── 阿里云 SDK 源码：联网取最新，失败用本地缓存 ────────────────────────────────

function httpGetBuffer(url, headers = {}, timeoutMs = 20_000, redirects = 3) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "User-Agent": UA, ...headers }, timeout: timeoutMs }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume()
        const next = new URL(res.headers.location, url).href
        resolve(httpGetBuffer(next, headers, timeoutMs, redirects - 1))
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error(`HTTP ${res.statusCode} ${url}`))
        return
      }
      const chunks = []
      res.on("data", (chunk) => chunks.push(chunk))
      res.on("end", () => resolve(Buffer.concat(chunks)))
    })
    request.on("timeout", () => request.destroy(new Error(`timeout ${url}`)))
    request.on("error", reject)
  })
}

async function loadSdkSource() {
  let cachedFresh = false
  let cached = null
  try {
    if (existsSync(SDK_CACHE)) {
      cached = readFileSync(SDK_CACHE, "utf8")
      cachedFresh = Date.now() - statSync(SDK_CACHE).mtimeMs < SDK_CACHE_MAX_AGE_MS
    }
  } catch {}
  if (cachedFresh && cached) {
    debug("sdk cache hit", cached.length)
    return cached
  }
  try {
    const buffer = await httpGetBuffer(SDK_URL)
    const text = buffer.toString("utf8")
    if (!text || text.length < 20_000) throw new Error("AliyunCaptcha.js 响应内容异常")
    try { writeFileSync(SDK_CACHE, text) } catch {}
    debug("sdk fetched", text.length)
    return text
  } catch (error) {
    if (cached) {
      debug("sdk fetch failed, using stale cache:", error.message)
      return cached
    }
    throw error
  }
}

// ── jsdom 补环境（移植自 cmcc_slider_reverse/tools/solve_captcha.js） ───────────

function patchEnvironment(w) {
  const define = (target, key, value) => {
    try { Object.defineProperty(target, key, { get: () => value, configurable: true }) } catch {}
  }
  define(w.navigator, "userAgent", UA)
  define(w.navigator, "appVersion", UA.replace("Mozilla/", ""))
  define(w.navigator, "platform", "iPad")
  define(w.navigator, "language", "zh-CN")
  define(w.navigator, "languages", ["zh-CN", "zh-Hans", "en"])
  define(w.navigator, "hardwareConcurrency", 4)
  define(w.navigator, "maxTouchPoints", 5)
  define(w.navigator, "cookieEnabled", true)
  define(w.navigator, "onLine", true)
  define(w.navigator, "vendor", "Apple Computer, Inc.")
  define(w.navigator, "appName", "Netscape")
  define(w.navigator, "appCodeName", "Mozilla")
  define(w.navigator, "product", "Gecko")
  define(w.navigator, "webdriver", false)
  define(w.navigator, "connection", { effectiveType: "4g", rtt: 50, downlink: 10, saveData: false })
  define(w.navigator, "userAgentData", undefined)
  define(w.screen, "width", 768)
  define(w.screen, "height", 1024)
  define(w.screen, "availWidth", 768)
  define(w.screen, "availHeight", 1004)
  define(w.screen, "colorDepth", 24)
  define(w.screen, "pixelDepth", 24)
  define(w.screen, "orientation", { angle: 0, type: "portrait-primary" })
  define(w, "innerWidth", 375)
  define(w, "innerHeight", 667)
  define(w, "outerWidth", 375)
  define(w, "outerHeight", 667)
  define(w, "devicePixelRatio", 2)
  define(w, "orientation", 0)
  w.matchMedia = w.matchMedia || ((query) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false } }))
  if (!w.ResizeObserver) w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  if (!w.Worker) w.Worker = class { constructor() { this.onmessage = null } postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  if (w.URL) {
    w.URL.createObjectURL = w.URL.createObjectURL || (() => "blob:fake")
    w.URL.revokeObjectURL = w.URL.revokeObjectURL || (() => {})
  }
  try { w.performance.memory = { jsHeapSizeLimit: 2172649472, totalJSHeapSize: 10000000, usedJSHeapSize: 8000000 } } catch {}
  try { w.performance.getEntriesByType = () => []; w.performance.getEntries = () => [] } catch {}
  try { w.chrome = { runtime: {}, loadTimes: () => ({}), csi: () => ({}) } } catch {}
  if (!w.IntersectionObserver) w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
}

// 用 Node https 顶掉 jsdom 的 XHR（jsdom 自身的 XHR 会因 CORS/证书差异失败）
function makeNodeXHR(w) {
  return class NodeXHR {
    constructor() {
      this.readyState = 0
      this._headers = {}
      this._respHeaders = {}
      this.responseType = ""
      this.withCredentials = false
      this.timeout = 0
      this.status = 0
      this.response = null
      this.responseText = ""
    }
    open(method, url) { this.method = method; this.url = url; this.readyState = 1 }
    setRequestHeader(key, value) { this._headers[key] = value }
    getResponseHeader(name) {
      const key = Object.keys(this._respHeaders).find((item) => item.toLowerCase() === name.toLowerCase())
      return key ? this._respHeaders[key] : null
    }
    getAllResponseHeaders() {
      return Object.entries(this._respHeaders).map(([key, value]) => `${key}: ${value}`).join("\r\n")
    }
    abort() { try { this._request?.destroy() } catch {} }
    send(body) {
      const lib = this.url.startsWith("https") ? https : http
      const target = new URL(this.url)
      const headers = { ...this._headers }
      if (body != null && !Object.keys(headers).some((key) => key.toLowerCase() === "content-length")) {
        headers["Content-Length"] = Buffer.byteLength(body)
      }
      const request = lib.request({
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: this.method,
        headers,
        timeout: this.timeout || 15_000,
      }, (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () => {
          const raw = Buffer.concat(chunks)
          const data = raw.toString("binary")
          this.status = res.statusCode
          this._respHeaders = res.headers
          this.responseText = data
          if (this.responseType === "arraybuffer") {
            this.response = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)
          } else if (this.responseType === "blob") {
            this.response = new w.Blob([raw], { type: res.headers["content-type"] || "application/octet-stream" })
          } else {
            this.response = data
          }
          this.readyState = 4
          if (this.onload) this.onload()
          if (this.onreadystatechange) this.onreadystatechange()
        })
      })
      this._request = request
      request.on("error", (error) => { if (this.onerror) this.onerror(error) })
      request.on("timeout", () => { request.destroy(); if (this.ontimeout) this.ontimeout() })
      if (body != null) request.write(body)
      request.end()
    }
  }
}

function safeEval(w, code) {
  try { return w.eval(code) } catch (error) { debug("eval failed", error.message); return undefined }
}

// 跑一轮 jsdom 验证码 + 提交 daily-claim。返回 {kind:"claimed"|"done"|"expired"|"fallback", ...}
async function runJsdomCaptcha({ sdkCode, token, site, claimToken, timeoutMs = 45_000 }) {
  const { JSDOM, VirtualConsole } = await import("jsdom")
  const virtualConsole = new VirtualConsole()
  if (DEBUG) {
    virtualConsole.on("jsdomError", (error) => debug("jsdomError", error.message))
    virtualConsole.on("error", (...args) => debug("page.error", ...args.map(String)))
  }
  const html = '<!doctype html><html><head></head><body><div id="raccoon-protocol-captcha"><button id="raccoon-protocol-captcha-button" type="button">安全验证</button></div></body></html>'
  const dom = new JSDOM(html, {
    url: `${PAGE_ORIGIN}/work/home`,
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
    virtualConsole,
  })
  const w = dom.window
  const state = { response: null, error: null, verifyCalls: 0 }
  let notify = null
  const settled = new Promise((resolve) => { notify = resolve })
  const finish = () => { try { notify() } catch {} }

  try {
    patchEnvironment(w)
    w.XMLHttpRequest = makeNodeXHR(w)

    // 验证码通过后 SDK 调这里：把 CaptchaVerifyParam 交给 daily-claim 领取
    w.__raccoonSubmit = async function (param) {
      state.verifyCalls += 1
      debug("captchaVerifyCallback param len", String(param).length)
      try {
        const { status, payload } = await apiJson(site, CLAIM_PATH, {
          token,
          method: "POST",
          body: { claim_token: claimToken, captcha_param: String(param) },
          timeoutMs: 25_000,
        })
        state.response = { status, payload }
        const code = Number(payload?.code)
        debug("daily-claim", status, "code", code)
        finish()
        // 与页面 SDK 的契约一致：captchaResult=验证是否通过, bizResult=业务是否成功
        return { captchaResult: code === 0 || code === 1000206, bizResult: code === 0 }
      } catch (error) {
        state.error = error
        debug("daily-claim request failed", error?.message || error)
        finish()
        return { captchaResult: false, bizResult: false }
      }
    }

    w.eval(`window.AliyunCaptchaConfig = { region: "${REGION}", prefix: "${PREFIX}" };`)
    w.eval(sdkCode)
    debug("sdk evaluated")

    // 等 FeiLin 指纹（um.getToken）就绪
    const umDeadline = Date.now() + 15_000
    while (Date.now() < umDeadline) {
      if (safeEval(w, "!!(window.um && window.um.getToken && window.um.getToken())")) break
      await sleep(50)
    }
    debug("um ready", safeEval(w, "!!(window.um && window.um.getToken && window.um.getToken())"))

    w.__raccoonEvents = []
    safeEval(w, `(function () {
      try {
        var pending = initAliyunCaptcha({
          SceneId: "${SCENE_ID}",
          mode: "popup",
          element: "#raccoon-protocol-captcha",
          button: "#raccoon-protocol-captcha-button",
          language: "cn",
          slideStyle: { width: 320, height: 40 },
          rem: 1,
          showErrorTip: false,
          getInstance: function (instance) { window.__raccoonInst = instance; },
          captchaVerifyCallback: function (param) {
            window.__raccoonEvents.push(["verify", String(param).length]);
            return window.__raccoonSubmit(String(param));
          },
          onBizResultCallback: function (value) { window.__raccoonEvents.push(["biz", value]); },
          onError: function (error) { window.__raccoonEvents.push(["error", String(error && error.message || error)]); },
          onClose: function (reason) { window.__raccoonEvents.push(["close", String(reason)]); }
        });
        if (pending && typeof pending.catch === "function") {
          pending.catch(function (error) { window.__raccoonEvents.push(["reject", String(error && error.message || error)]); });
        }
      } catch (error) {
        window.__raccoonEvents.push(["throw", String(error && error.message || error)]);
      }
    })()`)

    // 等实例就绪（dynamicJS 加载完 + InitCaptchaV3 返回 CertifyId）
    const readyDeadline = Date.now() + 20_000
    let config = null
    while (Date.now() < readyDeadline) {
      const raw = safeEval(w, `(function () {
        var inst = window.__raccoonInst;
        var cfg = (inst && inst.config) || {};
        var events = window.__raccoonEvents || [];
        return JSON.stringify({ cert: cfg.CertifyId || "", type: cfg.CaptchaType || "", verifyType: cfg.verifyType || "", events: events });
      })()`)
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          const failed = parsed.events.find((item) => item[0] === "error" || item[0] === "reject" || item[0] === "throw")
          if (failed) return { kind: "fallback", reason: "captcha-sdk-error", message: String(failed[1]).slice(0, 200) }
          if (parsed.cert) { config = parsed; break }
        } catch {}
      }
      await sleep(200)
    }
    if (!config) return { kind: "fallback", reason: "captcha-sdk-timeout" }
    debug("captcha config", JSON.stringify(config).slice(0, 300))

    // 只有无痕验证（TRACELESS）能在 jsdom 里纯算法完成；滑块/拼图等挑战交给 Playwright
    if (config.type && config.type !== "TRACELESS") {
      return { kind: "fallback", reason: `captcha-type-${String(config.type).toLowerCase()}` }
    }

    // 点一下触发无痕验证（官方页面里就是点「领取积分」后 SDK 自动做的事）
    safeEval(w, `document.getElementById("raccoon-protocol-captcha-button").click()`)

    const deadline = Date.now() + timeoutMs
    let sawSlider = false
    let sdkError = null
    while (Date.now() < deadline) {
      await sleep(200)
      if (state.response || state.error) break
      const eventsRaw = safeEval(w, "JSON.stringify(window.__raccoonEvents || [])")
      if (eventsRaw) {
        try {
          const events = JSON.parse(eventsRaw)
          const failed = events.find((item) => item[0] === "error" || item[0] === "reject" || item[0] === "throw")
          if (failed) { sdkError = String(failed[1]).slice(0, 200); break }
        } catch {}
      }
      if (!sawSlider && safeEval(w, '!!document.getElementById("aliyunCaptcha-sliding-slider")')) {
        sawSlider = true
        debug("slider challenge appeared")
        break
      }
    }
    await Promise.race([settled, sleep(500)])

    if (state.response) {
      const { status, payload } = state.response
      const code = Number(payload?.code)
      if (status === 200 && code === 0 && payload?.data?.status === "claimed") {
        return { kind: "claimed", result: resultFromClaim(payload, status) }
      }
      if (code === 1000204) return { kind: "done" }
      if (code === 1000203 || code === 1000207) return { kind: "expired" }
      if (code === 1000201) return { kind: "fallback", reason: "captcha-rejected", code, status }
      if (code === 1000206) return { kind: "fallback", reason: "claim-rejected", code, status }
      return { kind: "fallback", reason: "claim-failed", code, status, message: String(payload?.message || payload?.details || "").slice(0, 200) }
    }
    if (state.error) return { kind: "fallback", reason: "claim-request-error", message: String(state.error?.message || state.error).slice(0, 200) }
    if (sawSlider) return { kind: "fallback", reason: "slider-challenge" }
    if (sdkError) return { kind: "fallback", reason: "captcha-sdk-error", message: sdkError }
    return { kind: "fallback", reason: "captcha-timeout" }
  } finally {
    try { w.close() } catch {}
  }
}

// ── 主流程 ────────────────────────────────────────────────────────────────────

async function solve({ token, site }) {
  // 1) 看今天的领取资格
  let setting
  try {
    setting = await apiJson(site, SETTING_PATH, { token, method: "GET" })
  } catch (error) {
    return { ok: false, outcome: "fallback", reason: "setting-request-error", message: String(error?.message || error).slice(0, 200) }
  }
  if (setting.status !== 200 || Number(setting.payload?.code) !== 0) {
    return {
      ok: false,
      outcome: "fallback",
      reason: "setting-failed",
      status: setting.status,
      code: Number(setting.payload?.code) || undefined,
      message: String(setting.payload?.message || setting.payload?.details || "").slice(0, 200),
    }
  }
  const settingData = setting.payload?.data || {}
  const qualification = settingData.daily_point_claim
  if (qualification?.enabled === true && qualification?.status === "claimed") {
    return { ok: true, outcome: "done", message: "alreadyClaimed", availablePoints: settingData.available_points }
  }
  if (qualification?.enabled !== true || qualification?.status !== "claimable") {
    return { ok: true, outcome: "inactive", availablePoints: settingData.available_points }
  }

  let sdkCode
  try {
    sdkCode = await loadSdkSource()
  } catch (error) {
    return { ok: false, outcome: "fallback", reason: "sdk-unavailable", message: String(error?.message || error).slice(0, 200) }
  }

  // 2) prepare 拿 claim_token → 解验证码并提交；claim_token 过期（1000203/1000207）再 prepare 一次
  for (let attempt = 0; attempt < 2; attempt++) {
    let prepared
    try {
      prepared = await apiJson(site, PREPARE_PATH, { token, method: "POST", body: "{}" })
    } catch (error) {
      return { ok: false, outcome: "fallback", reason: "prepare-request-error", message: String(error?.message || error).slice(0, 200) }
    }
    const payload = prepared.payload
    const code = Number(payload?.code)
    if (code === 1000204) return { ok: true, outcome: "done", message: "alreadyClaimed" }
    if (prepared.status !== 200 || code !== 0 || !payload?.data?.claim_token) {
      return { ok: false, outcome: "fallback", reason: "prepare-failed", status: prepared.status, code, message: String(payload?.message || payload?.details || "").slice(0, 200) }
    }
    const claimToken = payload.data.claim_token

    let outcome
    try {
      outcome = await runJsdomCaptcha({ sdkCode, token, site, claimToken })
    } catch (error) {
      return { ok: false, outcome: "fallback", reason: "captcha-error", message: String(error?.message || error).slice(0, 300) }
    }
    debug("outcome", JSON.stringify({ kind: outcome.kind, reason: outcome.reason, code: outcome.code }))
    if (outcome.kind === "claimed") return { ok: true, ...outcome.result }
    if (outcome.kind === "done") return { ok: true, outcome: "done", message: "alreadyClaimed" }
    if (outcome.kind === "expired") continue
    return {
      ok: false,
      outcome: "fallback",
      reason: outcome.reason || "captcha-fallback",
      ...(outcome.code !== undefined ? { code: outcome.code } : {}),
      ...(outcome.status !== undefined ? { status: outcome.status } : {}),
      ...(outcome.message ? { message: outcome.message } : {}),
    }
  }
  return { ok: false, outcome: "fallback", reason: "claim-token-expired" }
}

function printResult(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

async function main() {
  const token = String(process.env.RACCOON_ACCESS_TOKEN || "").trim().replace(/^Bearer\s+/i, "")
  const site = String(process.env.RACCOON_CLAIM_ORIGIN || "https://xiaohuanxiong.com").replace(/\/+$/, "")
  if (!token) {
    printResult({ ok: false, outcome: "fallback", reason: "no-token" })
    return
  }
  const overallMs = Math.max(10_000, Number(process.env.RACCOON_SOLVER_TIMEOUT_MS) || 75_000)
  let done = false
  const guard = setTimeout(() => {
    if (done) return
    done = true
    printResult({ ok: false, outcome: "fallback", reason: "solver-timeout" })
    process.exit(0)
  }, overallMs)
  guard.unref?.()
  process.on("unhandledRejection", (reason) => { debug("unhandledRejection", String(reason?.stack || reason).slice(0, 400)) })
  let result
  try {
    result = await solve({ token, site })
  } catch (error) {
    result = { ok: false, outcome: "fallback", reason: "solver-error", message: String(error?.stack || error).slice(0, 300) }
  }
  if (done) return
  done = true
  clearTimeout(guard)
  printResult(result)
  process.exit(0)
}

main()
