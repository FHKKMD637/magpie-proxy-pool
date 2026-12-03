// 常驻 Karing 网关 daemon：magpie 插件宿主会频繁重启，网关不能跟着重启。
// 插件通过 127.0.0.1:3493 的 /reload 把节点→上游端口映射交给本进程，
// 本进程在 35100 起为每个节点监听一个本地 HTTP 代理端口。

import { appendFileSync } from "node:fs"
import http from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import { BASE_PORT, KARING_DAEMON_VERSION, MAX_PORT_TRIES, createGateway } from "./karing-gateway.mjs"

const PORT = Number(process.env.KARING_DAEMON_PORT || 3493)
const LOG_FILE = process.env.KARING_DAEMON_LOG || join(homedir(), ".config/magpie/karing-gateway.log")

function log(...args) {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${args.join(" ")}\n`)
  } catch {}
}

const gateways = new Map() // name -> { server, port, upstreamPort }

function usedPorts() {
  return new Set([...gateways.values()].map((g) => g.port))
}

async function reload(items = []) {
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
  log(`reload ${out.length}/${wanted.size} gateways`)
  return out
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")) } catch { resolve({}) }
    })
  })
}

function json(res, value, code = 200) {
  const body = JSON.stringify(value)
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) })
  res.end(body)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1")
  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, { ok: true, app: "magpie-karing-gateway", version: KARING_DAEMON_VERSION, pid: process.pid, gateways: gateways.size })
  }
  if (req.method === "GET" && url.pathname === "/list") {
    return json(res, { ok: true, gateways: [...gateways.entries()].map(([name, g]) => ({ name, port: g.port, upstreamPort: g.upstreamPort })) })
  }
  if (req.method === "POST" && url.pathname === "/reload") {
    const body = await readBody(req)
    const result = await reload(Array.isArray(body.items) ? body.items : [])
    return json(res, { ok: true, gateways: result })
  }
  if (req.method === "POST" && url.pathname === "/shutdown") {
    json(res, { ok: true })
    setTimeout(() => {
      for (const g of gateways.values()) {
        try { g.server.close() } catch {}
      }
      server.close(() => process.exit(0))
    }, 50)
    return
  }
  return json(res, { ok: false, error: "not found" }, 404)
})

server.listen(PORT, "127.0.0.1", () => {
  log(`daemon listening ${PORT}`)
})
