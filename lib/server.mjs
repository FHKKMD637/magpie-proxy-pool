// 代理池插件的本地服务：页面 + API。没有内核、没有外部进程（测速用系统 curl）。
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  loadPool,
  savePool,
  summary,
  syncPool,
  addNode,
  removeNode,
  toggleNode,
  testNodes,
  POOL_FILE,
} from "./pool.mjs"

const APP = "magpie-proxy-pool"
const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI = path.join(HERE, "..", "ui", "index.html")

const TOKEN = crypto.randomBytes(16).toString("hex")
const TOKEN_HEADER = "x-proxy-pool-token"
const TOKEN_MARK = "__POOL_TOKEN__"

const mask = (proxy) => String(proxy ?? "").replace(/:\/\/([^:@/]+):([^@/]+)@/, "://$1:***@")

function corsOf(req) {
  const origin = req.headers?.origin
  const allow =
    origin === "null" ? "null" : origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ? origin : ""
  return allow
    ? {
        "access-control-allow-origin": allow,
        vary: "Origin",
        "access-control-allow-headers": "content-type, " + TOKEN_HEADER,
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-private-network": "true",
      }
    : {}
}

function json(req, res, value, code = 200) {
  const body = JSON.stringify(value)
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    ...corsOf(req),
  })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) || {}
  } catch {
    return {}
  }
}

export async function startServer(wantPort, { unref = false, canonical = true } = {}) {
  const port = Number.isFinite(Number(wantPort)) && Number(wantPort) > 0 ? Number(wantPort) : 3492
  const state = { testing: false, progress: { done: 0, total: 0 }, lastTest: null, busyMessage: "" }

  const snapshot = () => {
    const pool = loadPool()
    return {
      ok: true,
      app: APP,
      pid: process.pid,
      summary: summary(pool),
      testing: state.testing,
      progress: state.progress,
      lastTest: state.lastTest,
      nodes: pool.nodes.map((n) => ({
        name: n.name,
        proxy: mask(n.proxy),
        enabled: n.enabled,
        custom: n.custom,
        ip: n.ip,
        alive: n.alive,
        latencyMs: n.latencyMs,
        checkedAt: n.checkedAt,
        note: n.note,
      })),
    }
  }

  const runTest = (all) => {
    if (state.testing) return { started: false, why: "already testing" }
    state.testing = true
    state.progress = { done: 0, total: 0 }
    state.busyMessage = "testing"
    void testNodes({
      all,
      onProgress: (done, total) => {
        state.progress = { done, total }
      },
    })
      .then((r) => {
        state.lastTest = { at: new Date().toISOString(), ...r, results: undefined }
      })
      .catch((e) => {
        state.lastTest = { at: new Date().toISOString(), ok: false, message: String(e?.message ?? e) }
      })
      .finally(() => {
        state.testing = false
        state.busyMessage = ""
      })
    return { started: true }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1")
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsOf(req))
        res.end()
        return
      }
      const remote = req.socket?.remoteAddress || ""
      if (remote && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) {
        return json(req, res, { ok: false, error: "仅限本机访问" }, 403)
      }
      const wantsApi = url.pathname.startsWith("/api/")
      if (wantsApi && req.headers?.origin === "null" && req.headers?.[TOKEN_HEADER] !== TOKEN) {
        return json(req, res, { ok: false, error: "页面 token 不正确" }, 403)
      }

      if (url.pathname === "/" || url.pathname === "/index.html") {
        const html = fs.readFileSync(UI, "utf8").replaceAll(TOKEN_MARK, TOKEN).replaceAll("__POOL_PORT__", String(port))
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        res.end(html)
        return
      }
      if (url.pathname === "/health") return json(req, res, { ok: true, app: APP, pid: process.pid })
      if (url.pathname === "/api/state") return json(req, res, snapshot())

      if (url.pathname === "/api/sync" && req.method === "POST") {
        if (!canonical) return json(req, res, { ok: false, error: "请在代理池固定端口 3492 上操作" }, 409)
        const r = syncPool()
        return json(req, res, { ...r, ...(r.ok ? { summary: summary() } : {}) }, r.ok ? 200 : 400)
      }
      if (url.pathname === "/api/test" && req.method === "POST") {
        const input = await readBody(req)
        const r = runTest(input.all !== false)
        return json(req, res, { ...r, ...(r.started ? {} : { message: "正在测速中" }), summary: summary() }, r.started ? 202 : 409)
      }
      if (url.pathname === "/api/add" && req.method === "POST") {
        const input = await readBody(req)
        const r = addNode(input.name, input.proxy, input.note)
        return json(req, res, { ...r, ...(r.ok ? { summary: summary() } : {}) }, r.ok ? 200 : 400)
      }
      if (url.pathname === "/api/rm" && req.method === "POST") {
        const input = await readBody(req)
        const r = removeNode(input.name)
        return json(req, res, { ...r, ...(r.ok ? { summary: summary() } : {}) }, r.ok ? 200 : 400)
      }
      if (url.pathname === "/api/toggle" && req.method === "POST") {
        const input = await readBody(req)
        const r = toggleNode(input.name, input.enabled !== false)
        return json(req, res, { ...r, ...(r.ok ? { summary: summary() } : {}) }, r.ok ? 200 : 400)
      }
      return json(req, res, { ok: false, error: "not found" }, 404)
    } catch (error) {
      return json(req, res, { ok: false, error: String(error?.message ?? error) }, 500)
    }
  })

  const bootstrap = () => {
    // 只有固定端口 3492 的实例负责同步，避免 magpie 为插件分配的随机端口实例重复写池。
    if (!canonical) return
    // 默认即用：池子空就从 Clash 发现；有没测过的节点就在后台测一轮。
    void (async () => {
      try {
        if (!loadPool().nodes.length) {
          const r = syncPool()
          console.log(`[proxy-pool] 首次发现 ${r.synced ?? 0} 个出口`)
        }
        const stale = loadPool().nodes.filter((n) => n.enabled && (!n.checkedAt || n.alive === null))
        if (stale.length) {
          console.log(`[proxy-pool] 后台测速 ${stale.length} 个未测节点…`)
          runTest(false)
        }
      } catch (error) {
        console.log(`[proxy-pool] 初始化：${error?.message || error}`)
      }
    })()
  }

  const listen = () =>
    new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener("listening", onListening)
        if (error?.code === "EADDRINUSE") resolve(false)
        else reject(error)
      }
      const onListening = () => {
        server.removeListener("error", onError)
        resolve(true)
      }
      server.once("error", onError)
      server.once("listening", onListening)
      server.listen(port, "127.0.0.1")
    })

  const bound = await listen()
  if (!bound) {
    // 端口被占：可能是另一个活着的宿主（复用），也可能是一个正在退出的旧宿主。
    // 旧宿主一退出，后台重试就接管；活着的就让它继续服务。
    let alive = false
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1200) })
      const j = await r.json()
      alive = j?.app === APP
    } catch {}
    console.log(`[proxy-pool] ${port} 被占用${alive ? "（已有实例，复用）" : "（旧实例退出后接管）"}`)
    const deadline = Date.now() + 120_000
    void (async () => {
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, alive ? 1500 : 300))
        try {
          if (await listen()) {
            if (unref) server.unref?.()
            console.log(`[proxy-pool] 已接管 ${port}`)
            bootstrap()
            return
          }
        } catch {}
      }
    })()
    return { port, server, reused: true }
  }

  if (unref) server.unref?.()
  console.log(`[proxy-pool] http://127.0.0.1:${port}  pool=${POOL_FILE}`)
  bootstrap()
  return { port, server }
}
