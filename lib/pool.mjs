// 代理池核心：读 Clash(Verge) 的 listener users + 自定义代理，维护一个出口 IP 池。
//
// 出口来源：
//   1) Merge.yaml 里带 users 的 listener（如 zcode-node-auth @ 127.0.0.1:7892），
//      每个 username 绑一个节点；连 `http://<user>:<pass>@127.0.0.1:7892` 就是一个出口。
//   2) 用户手动添加的 http/https/socks5 代理。
//
// 产物：~/.config/magpie/proxy-pool.json（Yakit 系插件 / 模型插件读它）。
// 不跑 mihomo、不下载内核、无第三方依赖。

import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { discoverFromKaring } from "./karing.mjs"
import { startKaringGateways } from "./karing-gateway.mjs"

export const MERGE_CANDIDATES = [
  join(
    homedir(),
    "Library/Application Support/io.github.clash-verge-rev.clash-verge-rev/profiles/Merge.yaml",
  ),
  join(homedir(), ".config/clash-verge/profiles/Merge.yaml"),
]

function defaultPoolPath() {
  const xdg = process.env.XDG_CONFIG_HOME
  const base = xdg && xdg.startsWith("/") ? xdg : join(homedir(), ".config")
  return join(base, "magpie", "proxy-pool.json")
}

export const POOL_FILE = process.env.PROXY_POOL_FILE || defaultPoolPath()
const LEGACY_FILE = join(dirname(POOL_FILE), "yakit-pool.json")
export const DEFAULT_HOST = "127.0.0.1:7892"
export const DEFAULT_PASS = "set-your-secret"

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 1) + "\n", { mode: 0o600, flag: "wx" })
  try {
    renameSync(tmp, path)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw error
  }
  try {
    statSync(path)
  } catch {}
}

function normalize(node) {
  const source = node?.source === "karing" || node?.source === "custom" ? node.source : node?.custom ? "custom" : "clash"
  return {
    name: String(node?.name ?? "").trim(),
    proxy: String(node?.proxy ?? "").trim(),
    enabled: node?.enabled !== false,
    custom: source === "custom",
    source,
    type: typeof node?.type === "string" ? node.type : "",
    ip: typeof node?.ip === "string" ? node.ip : "",
    alive: node?.alive === true ? true : node?.alive === false ? false : null,
    latencyMs: Number.isFinite(Number(node?.latencyMs)) ? Number(node.latencyMs) : 0,
    checkedAt: typeof node?.checkedAt === "string" ? node.checkedAt : "",
    note: typeof node?.note === "string" ? node.note : "",
  }
}

export function loadPool() {
  if (!existsSync(POOL_FILE) && existsSync(LEGACY_FILE)) {
    // 从旧的 yakit-pool.json 迁移一次
    const old = readJson(LEGACY_FILE, null)
    if (old && Array.isArray(old.nodes)) {
      const pool = { updatedAt: "", listen: old.listen || DEFAULT_HOST, nodes: old.nodes.map(normalize) }
      savePool(pool)
      return pool
    }
  }
  const d = readJson(POOL_FILE, null)
  if (!d || !Array.isArray(d.nodes)) return { updatedAt: "", listen: DEFAULT_HOST, nodes: [] }
  return { updatedAt: d.updatedAt || "", listen: d.listen || DEFAULT_HOST, nodes: d.nodes.map(normalize) }
}

export function savePool(pool) {
  const out = {
    updatedAt: new Date().toISOString(),
    listen: pool.listen || DEFAULT_HOST,
    nodes: (pool.nodes || []).map(normalize),
  }
  writeJsonAtomic(POOL_FILE, out)
  return out
}

export function summary(pool = loadPool()) {
  const nodes = pool.nodes
  return {
    total: nodes.length,
    enabled: nodes.filter((n) => n.enabled).length,
    alive: nodes.filter((n) => n.enabled && n.alive === true).length,
    custom: nodes.filter((n) => n.custom).length,
    karing: nodes.filter((n) => n.source === "karing").length,
    clash: nodes.filter((n) => n.source === "clash").length,
    updatedAt: pool.updatedAt,
    file: POOL_FILE,
    listen: pool.listen,
  }
}

// ---------------------------------------------------------------------------
// 发现：解析 Merge.yaml 的 listeners[].users
// ---------------------------------------------------------------------------

const unquote = (s) => {
  const v = String(s ?? "").trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'")
  }
  return v.replace(/\s+#.*$/, "")
}

export function parseListeners(text) {
  const lines = String(text ?? "").split(/\r?\n/)
  const out = []
  let inListeners = false
  let inUsers = false
  let cur = null
  const flush = () => {
    if (cur && cur.port && cur.users.length) out.push(cur)
    cur = null
    inUsers = false
  }
  for (const raw of lines) {
    const line = raw.replace(/\t/g, "  ")
    const t = line.trim()
    if (/^listeners:\s*$/.test(t)) {
      inListeners = true
      continue
    }
    if (!inListeners) continue
    // 顶层键（不缩进且不是 - 开头）结束 listeners 块
    if (/^[^\s-][^:]*:/.test(line)) {
      flush()
      inListeners = false
      continue
    }
    if (/^-\s+name:\s*/.test(t)) {
      flush()
      cur = { port: 0, listen: "127.0.0.1", users: [] }
      continue
    }
    if (!cur) continue
    let m
    if ((m = t.match(/^port:\s*(\d+)/))) cur.port = Number(m[1])
    else if ((m = t.match(/^listen:\s*(.+)$/))) cur.listen = unquote(m[1])
    else if (/^users:\s*$/.test(t)) inUsers = true
    else if (inUsers) {
      if ((m = t.match(/^-\s+username:\s*(.+)$/))) {
        cur.users.push({ username: unquote(m[1]), password: "" })
      } else if ((m = t.match(/^password:\s*(.+)$/))) {
        if (cur.users.length) cur.users[cur.users.length - 1].password = unquote(m[1])
      } else if (/^[A-Za-z_-]+:/.test(t)) {
        inUsers = false
      }
    }
  }
  flush()
  return out
}

export function discoverFromMerge() {
  for (const path of MERGE_CANDIDATES) {
    if (!existsSync(path)) continue
    const text = readFileSync(path, "utf8")
    const listeners = parseListeners(text)
    const found = []
    for (const l of listeners) {
      const hostport = `${l.listen || "127.0.0.1"}:${l.port}`
      for (const u of l.users) {
        if (!u.username) continue
        found.push({
          name: u.username,
          proxy: `http://${encodeURIComponent(u.username)}:${encodeURIComponent(u.password || DEFAULT_PASS)}@${hostport}`,
          hostport,
        })
      }
    }
    if (found.length) return { path, found }
  }
  return { path: "", found: [] }
}

// encodeURIComponent 会把中文用户名转成 %XX；Clash 的 users 是 UTF-8 用户名。
// curl / Bun fetch 会按 UTF-8 percent-decode，实测与原始中文等价。
function entriesFrom(found, source, byName, usedNames) {
  const nodes = []
  for (const f of found) {
    const base = String(f.name ?? "").trim()
    if (!base) continue
    let name = base
    if (usedNames.has(name)) {
      const suffix = source === "karing" ? " (Karing)" : " (Clash)"
      name = `${base}${suffix}`
      let i = 2
      while (usedNames.has(name)) name = `${base}${suffix} ${i++}`
    }
    usedNames.add(name)
    const old = byName.get(base) || byName.get(name)
    nodes.push(
      normalize({
        name,
        proxy: f.proxy,
        source,
        type: f.type || "",
        enabled: old?.enabled !== false,
        ip: old?.ip ?? "",
        alive: old?.alive ?? null,
        latencyMs: old?.latencyMs ?? 0,
        checkedAt: old?.checkedAt ?? "",
        note: old?.note ?? "",
      }),
    )
  }
  return nodes
}

export async function syncPool() {
  const pool = loadPool()
  const byName = new Map(pool.nodes.map((n) => [n.name, n]))
  const custom = pool.nodes.filter((n) => n.source === "custom")
  const used = new Set(custom.map((n) => n.name))

  const clash = discoverFromMerge()
  const karing = await discoverFromKaring()

  const nodes = []
  if (clash.found.length) nodes.push(...entriesFrom(clash.found, "clash", byName, used))
  else nodes.push(...pool.nodes.filter((n) => n.source === "clash"))

  if (karing.found.length) {
    const gateways = await startKaringGateways(
      karing.found.map((f) => ({ name: f.name, upstreamPort: f.upstreamPort })),
    )
    const byGateway = new Map(gateways.map((g) => [g.name, g]))
    const mapped = karing.found
      .map((f) => {
        const g = byGateway.get(f.name)
        if (!g) return null
        return {
          ...f,
          proxy: `http://127.0.0.1:${g.port}`,
          hostport: `127.0.0.1:${g.port}`,
          note: `karing-upstream=127.0.0.1:${f.upstreamPort}`,
        }
      })
      .filter(Boolean)
    nodes.push(...entriesFrom(mapped, "karing", byName, used))
  } else {
    const oldKaring = pool.nodes.filter((n) => n.source === "karing")
    const items = oldKaring
      .map((n) => {
        const m = String(n.note || "").match(/karing-upstream=([^:]+):(\d+)/)
        return { name: n.name, upstreamPort: m ? Number(m[2]) : 0 }
      })
      .filter((x) => x.upstreamPort)
    if (items.length) await startKaringGateways(items)
    nodes.push(...oldKaring)
  }

  pool.nodes = nodes.concat(custom)
  const first =
    clash.found[0]?.hostport ||
    (nodes.find((n) => n.source === "karing")?.proxy || "").replace(/^http:\/\//, "")
  if (first) pool.listen = first
  savePool(pool)

  const ok = pool.nodes.length > 0
  const message = ok
    ? ""
    : [clash.found.length ? "" : "Merge.yaml 里没有找到带 users 的 listener", karing.message].filter(Boolean).join("；")
  return {
    ok,
    synced: nodes.length,
    clash: nodes.filter((n) => n.source === "clash").length,
    karing: nodes.filter((n) => n.source === "karing").length,
    custom: custom.length,
    path: clash.path,
    karingPath: karing.path,
    karingMessage: karing.message,
    message,
  }
}

// ---------------------------------------------------------------------------
// 增删改
// ---------------------------------------------------------------------------

const PROXY_RE = /^(https?|socks5h?|socks4a?):\/\//i

export function addNode(name, proxy, note = "") {
  const n = String(name ?? "").trim()
  const p = String(proxy ?? "").trim()
  if (!n) return { ok: false, message: "名称不能为空" }
  if (!PROXY_RE.test(p)) return { ok: false, message: "代理需为 http:// / https:// / socks5:// 形式" }
  const pool = loadPool()
  if (pool.nodes.some((x) => x.name === n)) return { ok: false, message: `已存在同名节点：${n}` }
  pool.nodes.push(normalize({ name: n, proxy: p, custom: true, source: "custom", enabled: true, note }))
  savePool(pool)
  return { ok: true }
}

export function removeNode(name) {
  const pool = loadPool()
  const before = pool.nodes.length
  pool.nodes = pool.nodes.filter((n) => n.name !== name)
  if (pool.nodes.length === before) return { ok: false, message: "没有这个节点" }
  savePool(pool)
  return { ok: true }
}

export function toggleNode(name, enabled) {
  const pool = loadPool()
  const node = pool.nodes.find((n) => n.name === name)
  if (!node) return { ok: false, message: "没有这个节点" }
  node.enabled = enabled !== false
  savePool(pool)
  return { ok: true, enabled: node.enabled }
}

// ---------------------------------------------------------------------------
// 测速（curl 走该代理访问 api.ipify.org，拿真实出口 IP）
// ---------------------------------------------------------------------------

function curlExitIp(proxy, timeoutSec = 15) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const args = ["-s", "--max-time", String(timeoutSec), "-x", proxy, "-w", "\n%{http_code}", "https://api.ipify.org"]
    execFile("curl", args, { timeout: (timeoutSec + 5) * 1000, maxBuffer: 1 << 20 }, (err, stdout) => {
      const text = String(stdout ?? "").trim()
      const lines = text.split("\n")
      const code = lines[lines.length - 1] || ""
      const ip = lines.length > 1 ? lines[0].trim() : ""
      const ok = code === "200" && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)
      resolve({ ip: ok ? ip : "", ms: Date.now() - t0 })
    })
  })
}

export async function testNodes({ all = false, concurrency = 12, onProgress } = {}) {
  const pool = loadPool()
  const nodes = pool.nodes.filter((n) => (all ? true : n.enabled))
  let done = 0
  const results = []
  const queue = nodes.slice()
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length || 1)) }, async () => {
    while (queue.length) {
      const node = queue.shift()
      const r = await curlExitIp(node.proxy)
      node.ip = r.ip
      node.latencyMs = r.ms
      node.alive = Boolean(r.ip)
      node.checkedAt = new Date().toISOString()
      results.push({ name: node.name, ip: node.ip, alive: node.alive, latencyMs: node.latencyMs })
      done += 1
      if (typeof onProgress === "function") onProgress(done, nodes.length)
    }
  })
  await Promise.all(workers)
  savePool(pool)
  const alive = nodes.filter((n) => n.alive).length
  const dup = {}
  for (const n of nodes) if (n.ip) (dup[n.ip] = dup[n.ip] || []).push(n.name)
  const duplicates = Object.fromEntries(Object.entries(dup).filter(([, v]) => v.length > 1))
  return { tested: nodes.length, alive, duplicates, results }
}

// 给插件用的轮换选择（server 的 /api/next 也用）
export function pickNext(pool, rr) {
  const usable = pool.nodes.filter((n) => n.enabled && n.alive !== false)
  const list = usable.length ? usable : pool.nodes.filter((n) => n.enabled)
  if (!list.length) return null
  return list[rr % list.length]
}
