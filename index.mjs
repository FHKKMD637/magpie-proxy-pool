// magpie 插件入口：加载时起本地服务，提供「代理池」页面和管理 API。
// 不跑内核、不下载任何二进制。
//
// magpie 给插件页分配的端口是随机的（options.port），而页面在拿不到
// window.magpie.service 时会退回到 package.json 里声明的 3492。
// 所以两个端口都监听，哪种方式都能打开。
import { startServer } from "./lib/server.mjs"

let started = null
const DECLARED_PORT = 3492

export default {
  id: "magpie-proxy-pool",
  server: async (input, options) => {
    if (!started) {
      const wanted = Number(options?.port)
      const ports = [...new Set([Number.isFinite(wanted) && wanted > 0 ? wanted : DECLARED_PORT, DECLARED_PORT])]
      started = Promise.all(
        ports.map((port) =>
          startServer(port, { canonical: port === DECLARED_PORT }).catch((error) => {
            console.error(`[proxy-pool] ${port} 启动失败:`, error?.message || error)
            return null
          }),
        ),
      )
    }
    await started
    return {}
  },
}
