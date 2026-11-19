// 带路页：插件页面跑在 sandbox="allow-scripts"（无网络）的框架里，
// 唯一能做的联网动作就是把自己导航到插件自己的本地服务。
//
// 端口固定用 3492（插件会在 3492 和 magpie 分配的随机端口上同时监听），
// 这样不依赖 window.magpie.service 的时序。
const PORT = 3492

;(async () => {
  let theme = ""
  try {
    const t = await window.magpie?.ready
    if (t && typeof t.dark === "boolean") theme = t.dark ? "dark" : "light"
  } catch {}

  const url = new URL(`http://127.0.0.1:${PORT}/`)
  if (theme) url.searchParams.set("theme", theme)

  const said = document.getElementById("said")
  let tries = 0
  const go = () => {
    tries += 1
    if (said) said.textContent = `正在打开 ${url.host}…${tries > 1 ? `（第 ${tries} 次）` : ""}`
    try { location.replace(url.toString()) } catch {}
    if (tries < 30) setTimeout(go, 800)
  }
  setTimeout(go, 50)
})()
