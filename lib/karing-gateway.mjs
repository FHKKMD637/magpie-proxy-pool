// Karing 集群网关：把模型插件的 HTTP(S) 代理请求转成“IP 目标”再送进 Karing 的集群端口。
//
// 为什么需要它：Karing 的集群 inbound 规则排在自定义分流规则之后，域名请求（如 api.openai.com）
// 会先被 geosite 规则截走，全部落到当前选中节点。把 CONNECT 的目标先解析成 IP 再交给集群端口，
// 前置域名规则就不会命中，集群 inbound 规则能把连接分到对应节点；TLS SNI 仍然由客户端原样发送。

import { spawn } from "node:child_process"
import dns from "node:dns/promises"
import http from "node:http"
import net from "node:net"
import { fileURLToPath } from "node:url"

export const BASE_PORT = Number(process.env.KARING_GATEWAY_PORT || 35100)
export const MAX_PORT_TRIES = 400
export const KARING_DAEMON_VERSION = 1
const DAEMON_PORT = Number(process.env.KARING_DAEMON_PORT || 3493)
const DAEMON_URL = `http://127.0.0.1:${DAEMON_PORT}`
const gateways = new Map() // name -> { server, port, upstreamPort }（仅进程内回退用）
const debug = (...args) => {
  if (process.env.KARING_GATEWAY_DEBUG) console.error("[karing-gateway]", ...args)
}

function splitHostPort(target) {
  const s = String(target || "").trim()
  if (s.startsWith("[")) {
    const end = s.indexOf("]")
    const host = s.slice(1, end)
    const port = Number(s.slice(end + 2)) || 443
    return { host, port }
  }
  const i = s.lastIndexOf(":")
  if (i < 0) return { host: s, port: 443 }
  return { host: s.slice(0, i), port: Number(s.slice(i + 1)) || 443 }
}

function isFakeIp(ip) {
  const p = String(ip).split(".").map(Number)
  return p.length === 4 && p[0] === 198 && p[1] >= 20 && p[1] <= 21
}

const dnsCache = new Map()
const DNS_TTL_MS = 5 * 60 * 1000

function cacheGet(host) {
  const hit = dnsCache.get(host)
  if (!hit) return ""
  if (hit.expires <= Date.now()) {
    dnsCache.delete(host)
    return ""
  }
  return hit.ip
}

function cacheSet(host, ip) {
  if (dnsCache.size > 1000) dnsCache.clear()
  dnsCache.set(host, { ip, expires: Date.now() + DNS_TTL_MS })
}

async function resolveHost(host) {
  if (net.isIP(host)) return host
  const cached = cacheGet(host)
  if (cached) return cached
  // Karing 的 TUN/fakeip 会让系统 DNS 把外部域名解析到 198.20.0.0/15，
  // 这里用 DoH 拿真实 A 记录；拿不到再退回系统解析，但拒绝 fakeip。
  const urls = [
    `https://1.1.1.1/dns-query?name=${encodeURIComponent(host)}&type=A`,
    `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`,
  ]
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(3000),
      })
      if (!res.ok) continue
      const json = await res.json()
      const answer = (json.Answer || []).find((x) => x.type === 1 && /^\d{1,3}(\.\d{1,3}){3}$/.test(x.data))
      if (answer) {
        cacheSet(host, answer.data)
        return answer.data
      }
    } catch {}
  }
  const r = await dns.lookup(host, { family: 4 })
  if (isFakeIp(r.address)) throw new Error(`DNS 返回 Karing fakeip: ${r.address}`)
  cacheSet(host, r.address)
  return r.address
}

function fail(clientSocket) {
  try { clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n") } catch {}
}

function handleConnect(req, clientSocket, head, upstreamPort) {
  const { host, port } = splitHostPort(req.url)
  debug("CONNECT", req.url, "upstream", upstreamPort)
  clientSocket.on("error", () => {})
  resolveHost(host)
    .then((ip) => {
      debug("resolved", host, ip)
      const up = net.connect({ host: "127.0.0.1", port: upstreamPort })
      const timer = setTimeout(() => { up.destroy(); fail(clientSocket) }, 15000)
      up.once("connect", () => {
        debug("upstream connected, sending CONNECT", ip, port)
        up.write(`CONNECT ${ip}:${port} HTTP/1.1\r\nHost: ${ip}:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`)
      })
      let resp = ""
      const onData = (chunk) => {
        resp += chunk.toString("latin1")
        debug("upstream data", JSON.stringify(resp.slice(0, 120)))
        const h = resp.indexOf("\r\n\r\n")
        if (h < 0) return
        up.removeListener("data", onData)
        const status = resp.slice(0, resp.indexOf("\r\n"))
        if (!/^HTTP\/1\.[01] 200/.test(status)) {
          clearTimeout(timer)
          up.destroy()
          fail(clientSocket)
          return
        }
        clearTimeout(timer)
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        const rest = resp.slice(h + 4)
        if (rest) clientSocket.write(Buffer.from(rest, "latin1"))
        if (head?.length) up.write(head)
        up.pipe(clientSocket)
        clientSocket.pipe(up)
      }
      up.on("data", onData)
      up.once("error", () => { clearTimeout(timer); fail(clientSocket) })
      up.once("close", () => { try { clientSocket.end() } catch {} })
    })
    .catch(() => fail(clientSocket))
}

function handleRequest(req, res, upstreamPort) {
  let url
  try { url = new URL(req.url) } catch { res.writeHead(400); res.end(); return }
  if (!/^https?:$/.test(url.protocol)) { res.writeHead(400); res.end(); return }
  resolveHost(url.hostname)
    .then((ip) => {
      const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80)
      const up = http.request(
        {
          host: "127.0.0.1",
          port: upstreamPort,
          method: req.method,
          path: url.pathname + url.search,
          headers: { ...req.headers, host: url.host },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers)
          upRes.pipe(res)
        },
      )
      up.on("error", () => { try { res.writeHead(502); res.end() } catch {} })
      req.pipe(up)
    })
    .catch(() => { try { res.writeHead(502); res.end() } catch {} })
}

export function createGateway(upstreamPort, port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => handleRequest(req, res, upstreamPort))
    debug("create gateway", port, "upstream", upstreamPort)
    server.on("connection", (socket) => {
      socket.once("data", (buf) => debug("raw first bytes", JSON.stringify(buf.toString("latin1").slice(0, 80))))
    })
    server.on("connect", (req, socket, head) => {
      debug("CONNECT event", req.url)
      handleConnect(req, socket, head, upstreamPort)
    })
    debug("connect listeners", server.listenerCount("connect"))
    const onError = (error) => { server.removeListener("listening", onListening); reject(error) }
    const onListening = () => { server.removeListener("error", onError); resolve(server) }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, "127.0.0.1")
  })
}

function usedPorts() {
  return new Set([...gateways.values()].map((g) => g.port))
}

async function startInProcess(items = []) {
  const wanted = new Map()
  for (const item of items) {
    const name = String(item?.name ?? "").trim()
    const upstreamPort = Number(item?.upstreamPort)
    if (!name || !Number.isInteger(upstreamPort) || upstreamPort <= 0 || upstreamPort > 65535) continue
    wanted.set(name, upstreamPort)
  }

  for (const [name, g] of [...gateways.entries()]) {
    if (!wanted.has(name)) {
      try { g.server.close() } catch {}
      gateways.delete(name)
    }
  }

  const out = []
  for (const [name, upstreamPort] of wanted.entries()) {
    const existing = gateways.get(name)
    if (existing && existing.upstreamPort === upstreamPort) {
      out.push({ name, port: existing.port, upstreamPort })
      continue
    }
    if (existing) {
      try { existing.server.close() } catch {}
      gateways.delete(name)
    }
    let started = null
    const used = usedPorts()
    for (let i = 0; i < MAX_PORT_TRIES; i++) {
      const port = BASE_PORT + i
      if (used.has(port)) continue
      try {
        const server = await createGateway(upstreamPort, port)
        started = { server, port, upstreamPort }
        break
      } catch {}
    }
    if (!started) continue
    gateways.set(name, started)
    out.push({ name, port: started.port, upstreamPort })
  }
  return out
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function daemonHealth() {
  try {
    const res = await fetch(`${DAEMON_URL}/health`, { signal: AbortSignal.timeout(800) })
    if (!res.ok) return null
    const json = await res.json()
    return json?.app === "magpie-karing-gateway" ? json : null
  } catch {
    return null
  }
}

async function shutdownDaemon() {
  try {
    await fetch(`${DAEMON_URL}/shutdown`, { method: "POST", signal: AbortSignal.timeout(1000) })
  } catch {}
}

async function ensureDaemon() {
  const health = await daemonHealth()
  if (health && health.version === KARING_DAEMON_VERSION) return true
  if (health) {
    await shutdownDaemon()
    await sleep(300)
  }
  const daemonPath = fileURLToPath(new URL("./karing-daemon.mjs", import.meta.url))
  try {
    const child = spawn(process.execPath, [daemonPath], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, KARING_DAEMON_PORT: String(DAEMON_PORT) },
    })
    child.unref()
  } catch {
    return false
  }
  for (let i = 0; i < 30; i++) {
    await sleep(100)
    const h = await daemonHealth()
    if (h && h.version === KARING_DAEMON_VERSION) return true
  }
  return false
}

// 优先把网关放进常驻 daemon：magpie 会在模型请求之间重启插件宿主，进程内网关会跟着抖。
// daemon 起不来时才退回进程内监听。
export async function startKaringGateways(items = []) {
  if (await ensureDaemon()) {
    try {
      const res = await fetch(`${DAEMON_URL}/reload`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ items }),
        signal: AbortSignal.timeout(8000),
      })
      if (res.ok) {
        const json = await res.json()
        if (Array.isArray(json.gateways)) return json.gateways
      }
    } catch {}
  }
  return startInProcess(items)
}

export function stopKaringGateways() {
  for (const g of gateways.values()) {
    try { g.server.close() } catch {}
  }
  gateways.clear()
}

export function listKaringGateways() {
  return [...gateways.entries()].map(([name, g]) => ({ name, port: g.port, upstreamPort: g.upstreamPort }))
}
