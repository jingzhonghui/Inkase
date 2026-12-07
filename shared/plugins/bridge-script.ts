/**
 * 插件 iframe 的桥脚本
 *
 * 由主进程在返回插件 `index.html` 时注入到 `</head>` 之前（见 `electron/plugins/protocol.ts`），
 * 因此它必须**自包含**：不依赖打包器、不 import 任何模块、不引用宿主全局。
 *
 * 职责只有一件事：把 `postMessage` 的帧收发包一层好用的 JS 接口。
 *
 * ```js
 * inkase.onActivate((params) => { ... })        // 宿主握手：iframe load 后必然收到一次
 * inkase.handle('document.something', fn)       // 处理宿主发来的请求
 * const doc = await inkase.request('document.read', { tabId })  // 向宿主请求（需能力，宿主校验）
 * inkase.on('theme.changed', (payload) => {})   // 订阅宿主事件
 * inkase.registerCallback(fn)                   // 把函数登记成 id，交给宿主在需要时回调
 * ```
 *
 * 安全相关的两条硬规则：
 * 1. **只认父窗口的消息**：`event.source !== window.parent` 一律丢弃，避免同页面里其他
 *    第三方 iframe 伪造帧。
 * 2. **不 eval、不动态执行插件传入的字符串**：只调用登记进来的函数引用。
 */
export const PLUGIN_BRIDGE_SCRIPT = `(function () {
  if (window.inkase) return;

  var pending = new Map();
  var handlers = new Map();
  var topics = new Map();
  var callbacks = new Map();
  var seq = 0;

  function post(frame) {
    window.parent.postMessage(frame, '*');
  }

  function respond(id, ok, payload) {
    post(
      ok
        ? { kind: 'response', id: id, ok: true, result: payload }
        : { kind: 'response', id: id, ok: false, error: payload }
    );
  }

  function call(method, params, timeoutMs) {
    var id = 'p' + ++seq + '-' + Math.random().toString(36).slice(2);
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        pending.delete(id);
        reject({ code: 'E_TIMEOUT', message: '请求超时：' + method });
      }, timeoutMs || 10000);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      post({ kind: 'request', id: id, method: method, params: params });
    });
  }

  function dispatchRequest(frame) {
    var handler = handlers.get(frame.method);
    if (!handler) {
      respond(frame.id, false, { code: 'E_NOT_IMPLEMENTED', message: '未实现：' + frame.method });
      return;
    }
    Promise.resolve()
      .then(function () {
        return handler(frame.params);
      })
      .then(
        function (result) {
          respond(frame.id, true, result);
        },
        function (err) {
          respond(frame.id, false, {
            code: (err && err.code) || 'E_SCRIPT',
            message: String((err && err.message) || err)
          });
        }
      );
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var frame = event.data;
    if (!frame || typeof frame !== 'object') return;

    if (frame.kind === 'response') {
      var entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.ok) entry.resolve(frame.result);
      else entry.reject(frame.error);
      return;
    }

    if (frame.kind === 'request') {
      dispatchRequest(frame);
      return;
    }

    if (frame.kind === 'event') {
      var set = topics.get(frame.topic);
      if (!set) return;
      set.forEach(function (fn) {
        try {
          fn(frame.payload);
        } catch (e) {
          /* 单个订阅者抛错不影响其他订阅者 */
        }
      });
      return;
    }

    if (frame.kind === 'callback') {
      var cb = callbacks.get(frame.handlerId);
      if (!cb) return;
      try {
        cb.apply(null, frame.args || []);
      } catch (e) {
        /* 回调异常不回传，避免把插件内部错误暴露成宿主崩溃 */
      }
    }
  });

  window.inkase = {
    request: function (method, params, timeoutMs) {
      return call(method, params, timeoutMs);
    },
    on: function (topic, fn) {
      if (!topics.has(topic)) topics.set(topic, new Set());
      topics.get(topic).add(fn);
      return function () {
        var set = topics.get(topic);
        if (set) set.delete(fn);
      };
    },
    onActivate: function (fn) {
      handlers.set('activate', fn);
    },
    handle: function (method, fn) {
      handlers.set(method, fn);
    },
    registerCallback: function (fn) {
      var id = 'cb' + ++seq;
      callbacks.set(id, fn);
      return id;
    }
  };

  // 通知宿主「脚本已就位」；真正的握手仍由宿主发 activate 触发
  post({ kind: 'event', topic: 'inkase.ready', payload: null });
})();`

/** 注入标记：重复经过这里时不叠加第二份 */
const BRIDGE_MARKER = 'data-inkase-bridge="1"'

/**
 * 桥脚本在插件 origin 上的保留路径。
 *
 * 宿主把脚本**作为同源资源**提供，而不是内联进 HTML：CSP 的 `script-src 'self'`
 * 已经覆盖同源脚本，内联则必须额外加 nonce 或 hash——那会让 `buildPluginCsp` 不再
 * 是「只需 policy 的纯函数」，也与设计文档 §8.3 的固定串不符。
 *
 * 该路径是保留的：插件自己目录下即使同名也会被宿主覆盖。
 */
export const PLUGIN_BRIDGE_PATH = '/__inkase-bridge__.js'

/**
 * 把桥脚本的 `<script src>` 插进 HTML 的 `</head>` 之前。
 *
 * 只对 `index.html` 注入（由协议层的 `injectBridge` 决定），插件内部的子页面
 * 拿不到 `window.inkase`——需要时自己引脚本，不额外开权限。
 */
export function injectPluginBridge(html: string): string {
  if (!html || html.includes(BRIDGE_MARKER)) return html
  const tag = `<script ${BRIDGE_MARKER} src="${PLUGIN_BRIDGE_PATH}"></script>`
  const headEnd = html.lastIndexOf('</head>')
  if (headEnd < 0) return `${tag}${html}`
  return `${html.slice(0, headEnd)}${tag}${html.slice(headEnd)}`
}

