# 代理池（magpie 插件）

把 Clash / Karing 的节点变成一个可轮换的**出口 IP 池**，给 magpie 的模型插件用。
**无内核、无下载、无第三方依赖**——只借用你现有的 Clash Verge listener，或 Karing 自带的「Socks/Http 代理集群」。

## 装好即用，不需要命令行

```bash
magpie plugin add github:FHKKMD637/magpie-proxy-pool
```

- magpie 加载插件时会**自动启动**本地服务（127.0.0.1:3492），不需要你手动 `serve`。
- 入口：导航栏 **插件 → 代理池**（看不到就刷新一下 magpie 窗口）。
- 首次启动会自动从 Clash 发现出口；有没测过的节点会自动后台测一轮。
- 所有操作都在页面里：**重新发现 / 全部测速 / 添加 / 启停 / 删除**。

## 页面

| 操作 | 作用 |
|---|---|
| 重新发现 | 从 `Merge.yaml` 读 `listener.users`，并读取 Karing 代理集群的节点端口（任一改完节点后点） |
| 全部测速 | 每个出口访问 `api.ipify.org`，记录真实出口 IP / 延迟 / 可用 |
| 添加 | 加一个自定义 `http(s)://` / `socks5://` 代理 |
| 每行 | 勾选启停、删除 |

ss/vmess 等节点不支持直接添加：Clash 用户改 `Merge.yaml` listener users 后 Reload；Karing 用户开启下面的代理集群即可自动发现。

## 它复用的是什么

你 Clash Verge 的 `Merge.yaml` 里带 `users` 的 listener，例如：

```yaml
listeners:
  - name: zcode-node-auth
    type: mixed
    port: 7892
    listen: 127.0.0.1
    users:
      - username: "香港13家宽"
        password: "set-your-secret"
```

mihomo 的 `IN-USER` 规则把每个 username 绑到一个节点，于是：

```
http://香港13家宽:set-your-secret@127.0.0.1:7892   →  一个独立出口 IP
```

「代理池」把这些汇总、测速、增删启停，产出 `~/.config/magpie/proxy-pool.json` 给模型插件按请求轮换。

## 兼容 Karing（代理集群）

Karing 基于 sing-box，PC 端自带一个「Socks/Http 代理集群」功能：开启后它会为**每个节点**生成一个独立的本地 mixed 端口，并把清单挂在集群服务上。代理池直接读这份清单，因此不需要 Clash Verge，也不需要额外内核。

在 Karing 里：

1. **设置 → 网络共享 → 开启「Socks/Http 代理集群」**（默认集群端口 3050，只监听 127.0.0.1）。
2. 返回首页，让 Karing 重载配置（切换节点或重连后它也会自动刷新集群端口）。
3. 在 magpie 的「插件 → 代理池」点「重新发现」。

代理池会读取 `karing_setting.json` 里的 `proxy.cluster_host / cluster_port / cluster_secret`，请求：

```
http://127.0.0.1:3050/get_proxies
→ [{ "name": "美国-HY2-29", "type": "hysteria2", "latency": "184", "port": 53873 }, ...]
```

每个节点在池里对应一个本地网关端口 `http://127.0.0.1:351xx`，和手动添加的 http/socks 代理完全一样参与测速和轮换。网关会先把域名用 DoH 解析成真实 IP，再送进 Karing 的集群端口：Karing 的集群规则排在自定义分流规则之后，如果直接送域名，会被前置 geosite 规则统一导向当前选中节点；换成 IP 目标后，集群规则才能把连接分到对应节点，TLS SNI 仍由客户端原样透传。注意：

- Karing 必须在运行且已连接；关闭 Karing 或关闭代理集群后，这些出口会测速失败。
- 集群端口每次 Karing 重载后可能变化，**节点有增减或重启过 Karing 后，点一次「重新发现」**。
- 网关以常驻 daemon 运行，控制端口 3493、出口端口从 35100 起，插件宿主重启不会中断；可用 `KARING_DAEMON_PORT` / `KARING_GATEWAY_PORT` 改端口，日志在 `~/.config/magpie/karing-gateway.log`。DoH 默认走 `1.1.1.1`，失败会试 `dns.google`。
- 集群是 Karing 自己把节点暴露到本机回环地址，不会把节点密码写进 `proxy-pool.json`（只有本地网关端口和上游端口备注）。
- 如果 Karing 设置了「代理集群认证 Secret」，而插件宿主读不到 Karing 的配置目录，可写 `~/.config/magpie/karing.json` 覆盖：

  ```json
  { "cluster_host": "127.0.0.1", "cluster_port": 3050, "cluster_secret": "你的-secret" }
  ```

## 数据

`~/.config/magpie/proxy-pool.json`（权限 0600，含代理密码）：

```json
{
  "listen": "127.0.0.1:7892",
  "nodes": [
    { "name": "香港13家宽", "proxy": "http://香港13家宽:set-your-secret@127.0.0.1:7892",
      "enabled": true, "alive": true, "ip": "141.11.146.69", "latencyMs": 465 }
  ]
}
```

## 模型插件怎么用

`magpie-yakit-free`（或任何模型插件）读这个文件，每个请求轮换一个 `proxy`，遇到 429/403 自动换下一个。
它不关心出口是 Clash username 还是自定义代理。

## 调试（可选，不是使用前提）

```bash
cd ~/.config/magpie/plugins/node_modules/magpie-proxy-pool
bun cli.mjs list     # 看池子
bun cli.mjs test     # 测速
```

## 边界

- 只做「出口池 + 轮换」，不改 magpie 的 `accountProxies`、不碰账号/密钥。
- 池子是共享免费额度的放大器，服务端仍有全局 RPM/TPM、单 IP 风控，别把并发拉太猛。
