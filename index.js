/**
 * dsh-paper-reader — Host 半边入口。
 *
 * 这个文件刻意保持"薄且稳定"：只做两件事
 *   1. 把 `/paper-reader/*` 的 exact 路由挂到 webServer 上，全部转给 impl.mjs；
 *   2. 注册一个 agent 工具（paper_reader），让主对话里也能直接读论文。
 *
 * 所有业务逻辑放在 lib/*.mjs 里，并且按请求带版本号动态 import：
 * 宿主的 ESM 缓存不会因为文件改动而失效，而 DSH 的插件热重载不一定可用；
 * 这样改完 lib 里的代码只要刷新/下一次请求就生效，不用重启宿主进程。
 * ⚠️ 不要在 lib 模块之间写静态相对 import（会命中 ESM 缓存），
 *    需要互相调用时用 `await load('./x.mjs', rev)`（见 lib/impl.mjs 的 load()）。
 */

const PREFIX = '/paper-reader'
const VERSION = '0.1.0'

// 只接受本机回环地址来的请求（Host 头由浏览器按实际连接目标写入，DNS rebinding 时它会变成攻击者域名）。
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function hostIsLoopback(req) {
  const raw = String((req && req.headers && req.headers.host) || '')
  if (!raw) return true // HTTP/1.0 / 本机 socket 直连不会带 Host，不构成浏览器 rebinding
  const name = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0]
  return LOOPBACK_HOSTS.has(name.toLowerCase())
}

function denyNonLoopback(req, res) {
  if (hostIsLoopback(req)) return false
  const body = JSON.stringify({ ok: false, error: '拒绝：只接受本机（回环地址）请求' })
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
  return true
}

export const name = 'dsh-paper-reader'

/** 每次调用都拿一份新的 impl（带 rev 查询参数绕开 ESM 缓存）。 */
async function loadImpl() {
  const url = new URL(`./lib/impl.mjs?rev=${Date.now()}-${Math.random().toString(36).slice(2)}`, import.meta.url)
  return import(url.href)
}

export function apply(ctx, config) {
  const runtime = {
    version: VERSION,
    config: config && typeof config === 'object' ? config : {},
    ctx,
    invocation: 'apply',
  }

  // ---- HTTP 路由：宿主 Web 页面通过同源 fetch 调这里 ----
  ctx.inject(['webServer'], (scoped) => {
    const webServer = scoped.webServer
    const routes = [
      ['/health', 'GET'],
      ['/open', 'POST'],
      ['/upload', 'POST'],
      ['/page', 'GET'],
      ['/page-image', 'GET'],
      ['/figure-image', 'GET'],
      ['/xray', 'POST'],
      ['/translate', 'POST'],
      ['/explain', 'POST'],
      ['/chat', 'POST'],
      ['/recent', 'GET'],
      ['/search', 'GET'],
    ]
    const disposers = routes.map(([suffix]) =>
      webServer.register({
        kind: 'exact',
        path: PREFIX + suffix,
        handler: (req, res) => {
          if (denyNonLoopback(req, res)) return
          dispatch(req, res)
        },
      }),
    )
    scoped.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose() } catch {}
      }
    }, 'dsh-paper-reader: routes')
  })

  const dispatch = async (req, res) => {
    try {
      const impl = await loadImpl()
      await impl.handle(runtime, req, res)
    } catch (error) {
      const message = error && error.stack ? String(error.stack) : String(error)
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: false, error: message }))
        } else {
          res.end()
        }
      } catch {}
      console.error('[dsh-paper-reader] dispatch failed:', error)
    }
  }

  // ---- agent 工具：主对话里直接调用（和 UI 同一套实现） ----
  // 注意：不能 import '@deepseek-ai/dsh-tools'（linked 安装的 workspace 路径不在宿主的 bare-specifier
  // 解析白名单内，会 ERR_MODULE_NOT_FOUND）。ctx.tools.register 接受普通定义对象，
  // 只要带 output { schema, render } 即可，这里直接手写。
  // 注册逻辑也放在 lib/impl.mjs 的 ensureToolRegistered 里自愈一遍（首次请求时机），
  // 这样即使这里因宿主服务时序没跑成，工具也会在第一次 HTTP 请求后可用。
  ctx.inject(['tools'], (scoped) => {
    loadImpl()
      .then((impl) => {
        if (typeof impl.ensureToolRegistered === 'function') impl.ensureToolRegistered(runtime)
      })
      .catch((error) => {
        console.warn('[dsh-paper-reader] agent tool unavailable:', error && error.message ? error.message : error)
      })
  })

}
