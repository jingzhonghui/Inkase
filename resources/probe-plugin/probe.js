/**
 * 沙箱探针（运行在插件的独立 origin 里）
 *
 * 只回答两个问题：
 * 1. 插件能不能碰到宿主的 DOM —— 跨域则抛 SecurityError
 * 2. 插件能不能 require('fs') —— 沙箱里不该有 Node 能力
 *
 * 结论经 postMessage 交给宿主页，由 `scripts/smoke-plugin.mjs` 解析。
 */
var isolated = false
try {
  void parent.document.body
  isolated = false
} catch (error) {
  isolated = true
}

var canRequire = false
try {
  void require('fs')
  canRequire = true
} catch (error) {
  canRequire = false
}

parent.postMessage({ kind: 'PROBE_RESULT', isolated: isolated, canRequire: canRequire }, '*')
