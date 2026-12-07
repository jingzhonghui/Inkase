/**
 * 主窗口导航守卫的纯逻辑。
 *
 * 渲染层已经会拦截链接点击，但主进程仍需要兜底：任何没有被渲染层拦下的
 * 同窗口导航都不能把整个应用窗口带到外站（外站加载后没有返回入口）。
 */
export type NavigationAction = 'allow' | 'external' | 'block'

/**
 * 决定一次 `will-navigate` / 新窗口请求怎么处理。
 *
 * - 应用自身地址（开发服务器同源、生产入口同一路径）→ allow
 * - 外部 http/https → external（交给系统浏览器）
 * - javascript:/data:/其它本地文件 → block
 */
export function decideNavigation(targetUrl: string, appUrl: string): NavigationAction {
  let target: URL
  try {
    target = new URL(targetUrl)
  } catch {
    return 'block'
  }

  let app: URL | null = null
  if (appUrl) {
    try {
      app = new URL(appUrl)
    } catch {
      app = null
    }
  }

  if (app) {
    if (target.protocol === 'http:' || target.protocol === 'https:') {
      if (target.origin === app.origin) return 'allow'
    } else if (target.protocol === 'file:' && app.protocol === 'file:') {
      // 生产环境只放行应用入口自身的刷新；跳到别的本地文件一律阻止。
      if (target.pathname === app.pathname) return 'allow'
    }
  }

  if (target.protocol === 'http:' || target.protocol === 'https:') return 'external'
  return 'block'
}
