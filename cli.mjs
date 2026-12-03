#!/usr/bin/env node
// 代理池命令行（和插件页面同一套逻辑）。可用 bun 或 node 22 跑。
//
//   node cli.mjs sync
//   node cli.mjs list
//   node cli.mjs test
//   node cli.mjs add <name> <proxy-url>
//   node cli.mjs rm <name>
//   node cli.mjs on|off <name>
//   node cli.mjs serve [--port 3492]   # 不起页面，只起 API
import { startServer } from "./lib/server.mjs"
import {
  loadPool,
  summary,
  syncPool,
  addNode,
  removeNode,
  toggleNode,
  testNodes,
  POOL_FILE,
} from "./lib/pool.mjs"

const cmd = process.argv[2] || "list"
const arg = (i) => process.argv[i]

async function main() {
  if (cmd === "sync") {
    const r = await syncPool()
    console.log(
      r.ok
        ? `发现 ${r.synced} 个出口（Clash ${r.clash} / Karing ${r.karing} / 自定义 ${r.custom}）← ${r.path || r.karingPath}`
        : "失败：" + r.message,
    )
    process.exit(r.ok ? 0 : 1)
  }
  if (cmd === "list") {
    const sm = summary()
    console.log(`${sm.total} 个出口，${sm.alive} 可用，${sm.custom} 自定义  (${sm.file})`)
    for (const n of loadPool().nodes) {
      const on = n.enabled ? "✓" : "·"
      const alive = n.alive === true ? "✓" : n.alive === false ? "✗" : "?"
      const proxy = n.proxy.replace(/:\/\/([^:@/]+):([^@/]+)@/, "://$1:***@")
      const tag = n.source === "karing" ? "[Karing] " : n.custom ? "[自定义] " : "[Clash] "
      console.log(`${on} ${alive} ${tag}${n.name.padEnd(14)} ${(n.ip || "-").padEnd(16)} ${String(n.latencyMs || 0).padStart(5)}ms  ${proxy}`)
    }
    return
  }
  if (cmd === "test") {
    const r = await testNodes({
      all: true,
      onProgress: (d, t) => process.stdout.write(`\r测速 ${d}/${t}   `),
    })
    process.stdout.write("\n")
    console.log(`可用 ${r.alive}/${r.tested}`)
    if (Object.keys(r.duplicates).length) console.log("重复出口 IP:", r.duplicates)
    return
  }
  if (cmd === "add") {
    const r = addNode(arg(3), arg(4))
    console.log(r.ok ? "已添加" : "失败：" + r.message)
    process.exit(r.ok ? 0 : 1)
  }
  if (cmd === "rm") {
    const r = removeNode(arg(3))
    console.log(r.ok ? "已删除" : "失败：" + r.message)
    process.exit(r.ok ? 0 : 1)
  }
  if (cmd === "on" || cmd === "off") {
    const r = toggleNode(arg(3), cmd === "on")
    console.log(r.ok ? `${arg(3)} ${cmd}` : "失败：" + r.message)
    process.exit(r.ok ? 0 : 1)
  }
  if (cmd === "serve") {
    const i = process.argv.indexOf("--port")
    const port = i > 0 ? Number(process.argv[i + 1]) : 3492
    await startServer(port, { unref: false })
    console.log(`代理池 API 已启动: http://127.0.0.1:${port}  (${POOL_FILE})`)
    return
  }
  console.log("用法: cli.mjs sync|list|test|add|rm|on|off|serve [--port N]")
  process.exit(2)
}

main().catch((e) => {
  console.error(String(e?.message ?? e))
  process.exit(1)
})
