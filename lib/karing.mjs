// Karing 代理集群发现：读取 Karing 设置，调用 /get_proxies 拿到每个节点的本地 mixed 端口。
//
// Karing 是 sing-box 内核的客户端。PC 端在「设置 → 网络共享」开启「Socks/Http 代理集群」后，
// 它会为每个 outbound 节点生成一个独立的 mixed inbound，并在集群端口返回：
//   [{ name, type, latency, port }]
// 本模块把每个节点映射成 http://<host>:<port> 的普通 HTTP 代理，代理池即可按节点轮换。

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const KARING_SETTING_CANDIDATES = [
  join(homedir(), ".config/magpie/karing.json"),
  join(homedir(), "Library/Group Containers/group.com.nebula.karing/karing_setting.json"),
  join(homedir(), ".config/karing/karing_setting.json"),
]

function normalizeHost(host) {
  const h = String(host || "").trim()
  if (!h || h === "0.0.0.0" || h === "::" || h === "[::]") return "127.0.0.1"
  return h
}

export function karingSettingPath() {
  const env = process.env.KARING_SETTING_FILE
  if (env && existsSync(env)) return env
  for (const p of KARING_SETTING_CANDIDATES) if (existsSync(p)) return p
  return ""
}

export function readKaringSettings() {
  const path = karingSettingPath()
  if (!path) return null
  try {
    const json = JSON.parse(readFileSync(path, "utf8"))
    const proxy = json?.proxy || json || {}
    const enabled = proxy.enable_cluster
    return {
      path,
      enableCluster: enabled === undefined ? true : enabled === true,
      host: normalizeHost(proxy.cluster_host || proxy.host || "127.0.0.1"),
      port: Number(proxy.cluster_port || proxy.port) || 3050,
      secret:
        typeof (proxy.cluster_secret ?? proxy.secret) === "string" ? (proxy.cluster_secret ?? proxy.secret) : "",
    }
  } catch {
    return null
  }
}

// 插件宿主可能因为 macOS 沙箱读不到 Karing 的 group container；此时退回默认集群地址。
const DEFAULT_KARING_SETTINGS = {
  path: "",
  enableCluster: true,
  host: "127.0.0.1",
  port: 3050,
  secret: "",
}

export async function discoverFromKaring({ timeoutMs = 2500 } = {}) {
  const settings = readKaringSettings() || DEFAULT_KARING_SETTINGS
  if (!settings.enableCluster) {
    return { ok: false, path: settings.path, found: [], message: "Karing 未开启「Socks/Http 代理集群」" }
  }
  const hostport = `${settings.host}:${settings.port}`
  const url = new URL(`http://${hostport}/get_proxies`)
  if (settings.secret) url.searchParams.set("secret", settings.secret)
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) {
      return { ok: false, path: settings.path, found: [], hostport, message: `Karing 集群接口 HTTP ${res.status}` }
    }
    const list = await res.json()
    if (!Array.isArray(list)) {
      return { ok: false, path: settings.path, found: [], hostport, message: "Karing 集群接口返回格式异常" }
    }
    const found = []
    const seen = new Set()
    for (const item of list) {
      const name = String(item?.name ?? "").trim()
      const port = Number(item?.port)
      if (!name || !Number.isInteger(port) || port <= 0 || port > 65535) continue
      if (seen.has(name)) continue
      seen.add(name)
      found.push({
        name,
        proxy: `http://${settings.host}:${port}`,
        hostport: `${settings.host}:${port}`,
        upstreamPort: port,
        type: String(item?.type ?? ""),
        latency: String(item?.latency ?? ""),
        source: "karing",
      })
    }
    return {
      ok: found.length > 0,
      path: settings.path,
      found,
      hostport,
      message: found.length ? "" : "Karing 集群里没有节点",
    }
  } catch (error) {
    return {
      ok: false,
      path: settings.path,
      found: [],
      hostport,
      message: `连不上 Karing 集群接口 ${hostport}：${error?.message || error}`
    }
  }
}
