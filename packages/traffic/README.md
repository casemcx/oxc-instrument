# oxc-instrument-traffic

[`oxc-instrument`](../instrument) / [`oxc-instrument-plugin`](../plugin) 插桩产物的运行时，没有外部依赖，只输出 ESM。它负责：

- 按流量颜色分桶计数：同一份代码，不同染色流量的覆盖率分开统计；
- 判定每次计数属于哪个颜色：内置 Header / Query / Cookie / Path 等匹配器，也支持声明式规则；
- 透传上下文：Node 端用 `AsyncLocalStorage`，浏览器端按页面会话判定；
- 提供运行期回调（`onHit` / `onRegister`），导出标准 Istanbul 覆盖率。

| 入口                             | 环境            | 上下文来源                               |
| -------------------------------- | --------------- | ---------------------------------------- |
| `oxc-instrument-traffic`         | Node.js `>= 16` | `runWithContext()` / `AsyncLocalStorage` |
| `oxc-instrument-traffic/browser` | 浏览器          | URL 参数 → Cookie → localStorage         |

## 安装

```bash
pnpm add oxc-instrument-traffic   # 运行期依赖，放在 dependencies
```

## Node 端

先用 `oxc-instrument` 以 `runtime: 'oxc-instrument-traffic'` 插桩构建，再在服务入口配置染色条件并绑定请求上下文：

```ts
import http from 'node:http'
import {
  getCoverage,
  matchHeader,
  runWithContext,
  setConditions,
  setUnmatchedPolicy,
} from 'oxc-instrument-traffic'

// 只统计命中染色条件的请求，未染色流量直接丢弃计数
setUnmatchedPolicy('ignore')
setConditions([
  matchHeader('x-dye-color'), // Header 值即颜色
  matchHeader('x-env', { canary: 'canary', gray: 'gray' }), // 值映射为颜色
])

http
  .createServer((req, res) => {
    if (req.url?.startsWith('/__coverage__')) {
      const color = new URL(req.url, 'http://localhost').searchParams.get('color') ?? 'canary'
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(getCoverage(color)))
      return
    }
    // 在请求边界写入上下文，后续 async/await 调用链自动透传
    runWithContext({ headers: req.headers }, () => handleRequest(req, res))
  })
  .listen(3000)
```

Koa / Express 中间件里同样只需在入口调用 `runWithContext()`（或 `enterContext()`）。

## 浏览器端

[`oxc-instrument-plugin`](../plugin) 默认就让插桩代码 `import { register } from 'oxc-instrument-traffic/browser'`，无需额外接入。默认规则依次读取 URL 参数、Cookie、localStorage 中的 `x-dye-color` 作为颜色。Cookie 会随请求带到服务端，所以前后端可以共用同一个颜色。

```ts
import {
  configure,
  matchCookie,
  refreshContext,
  setColor,
  setConditions,
} from 'oxc-instrument-traffic/browser'

setConditions([matchCookie('x-env', { canary: 'canary', gray: 'gray' })])
configure({ rules: [{ cookie: 'x-dye-color' }], unmatched: 'ignore' })

document.cookie = 'x-dye-color=red; path=/'
refreshContext() // 页面上下文默认缓存 1s，写入 cookie 后可立即刷新
setColor('red') // 强制指定颜色（优先级最高），传 undefined 恢复按规则判定
```

覆盖率实时挂在 `window.__traffic_coverage__[color]` 上，也可以调用 `getCoverage(color)` 读取。

## 颜色判定顺序

1. `setColorResolver()` 设置的自定义解析函数；
2. 染色条件，按 `priority` 从高到低匹配，同优先级按添加顺序；
3. 上下文里的显式颜色（如 `runWithColor('red', fn)`、浏览器端的 `setColor()`）；
4. 以上都没命中时，由 `unmatchedPolicy` 决定：`'default'` 归入 `defaultColor`，`'ignore'` 丢弃这次计数。

染色条件或回调抛出的异常会被捕获隔离，不会影响业务代码执行。

## 常用 API

| API                                                        | 说明                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------ |
| `register(meta)`                                           | 插桩产物调用，登记文件并返回计数器                     |
| `setConditions` / `addCondition` / `clearConditions`       | 管理染色条件                                           |
| `configure(config)`                                        | 一次性应用声明式配置（全局变量名、规则、未命中策略等） |
| `onHit` / `onRegister`                                     | 订阅计数命中与文件注册事件，返回取消订阅函数           |
| `getCoverage(color)` / `getAllCoverage()`                  | 导出 Istanbul `CoverageMapData`                        |
| `getColors()` / `getRegisteredFiles()`                     | 查询已产生计数的颜色与已注册文件                       |
| `resetCoverage(color?)`                                    | 清空某个颜色或全部颜色的计数                           |
| `createTrafficRuntime()` / `createBrowserTrafficRuntime()` | 创建相互隔离的运行时实例                               |

同一个源文件被打包工具拆成多个模块时（例如 webpack vue-loader 的 script 和 template 子模块），各模块的 `FileMeta` 带有不同的 `part`。运行时按 `path` 把它们合并成一份覆盖率；某个分片热更新时只重置这个分片的计数。

## 默认配置

默认运行时在构建期读取 `src/traffic.config.ts`（Node 端）和 `src/traffic.browser.config.ts`（浏览器端）。二次开发时改这两个文件后重新构建即可。

完整的匹配器列表与示例见仓库根目录的 [README](../../README.md) 和 [ARCHITECTURE.md](./ARCHITECTURE.md)。
