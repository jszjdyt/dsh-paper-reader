# dsh-paper-reader 接口契约 (v0.1)

DSH 插件：在 Harness Web 客户端内读英文文献。
四个功能：划词翻译 / 点图解释 / 术语讨论 / Paper X-ray。

本文件是并行开发的唯一契约。**任何一方不得擅自改协议字段**；要改先由 Lead 更新本文件。

## 0. 文件所有权（写作用域）

| 文件 | 所有者 |
|---|---|
| `lib/pdf-worker.py`, `lib/pdf.mjs`, `test/pdf*` | **pdf-engine** |
| `client.js` | **reader-ui** |
| 其余全部（`index.js`、`lib/impl.mjs`、`lib/ai.mjs`、`lib/store.mjs`、`package.json`、`cordis.patch.yml`、`locale/`、`icon.svg`、`test/api*`） | **Lead** |

不要改别人的文件；需要对方改，发消息给 Lead。

## 1. 目录结构

```
plugins/dsh-paper-reader/
  package.json          # 包名 dsh-paper-reader（= client loader id）
  cordis.patch.yml
  index.js              # Host 入口（薄，尽量稳定）
  client.js             # 浏览器 UI：window.__ModuleLoader__.load({id:'dsh-paper-reader', factory(require){...}})
  locale/{zh,en}.json   # 仅 meta.title / meta.description（插件管理页）
  icon.svg
  lib/impl.mjs          # 每次请求动态 import 的调度器（Lead）
  lib/ai.mjs            # LLM 封装 + 各 prompt + xray（Lead）
  lib/store.mjs         # 磁盘缓存/最近打开（Lead）
  lib/pdf.mjs           # PDF Node 封装（pdf-engine）
  lib/pdf-worker.py     # PyMuPDF 子进程（pdf-engine）
  test/                 # 自测
  CONTRACT.md
```

运行环境：macOS，Node v26，`python3` + PyMuPDF 1.27 可用，poppler (`pdftotext`/`pdftoppm`) 可用。
缓存根目录：`~/.dsh/paper-reader/`（可用 config.cacheDir 覆盖）。

## 2. Host HTTP API

所有路由挂在 `webServer` 上：`kind:'exact'`，前缀 `/paper-reader`（同源）。
仅接受本机回环 Host（防 DNS rebinding；与 dsh-meme 同规则）。
JSON 请求/响应编码 UTF-8；错误统一 `{ "ok": false, "error": "人类可读原因" }` + 4xx/5xx。

页面坐标约定：**全部使用 PDF point（72dpi）坐标系**，原点左上，`x0,y0,x1,y1` 浮点；页面号 `n` 从 **0** 开始（UI 展示 +1）。

### 2.1 `GET /paper-reader/health`
```json
{"ok":true,"version":"0.1.0","engine":{"pymupdf":true,"python":"python3","pdftotext":true,"pdftoppm":true},
 "model":{"provider":"deepseek-account","model":"deepseek-flash","vision":false,"contextWindow":128000},"cacheDir":"/Users/x/.dsh/paper-reader"}
```

### 2.2 `POST /paper-reader/open`
请求 `{"path":"/abs/or/relative/to/cwd/xx.pdf"}`（也接受 `{"docId":"..."}` 或 `{"token":"..."}`，token 来自 upload）。
响应：
```json
{"ok":true,"doc":{
  "docId":"a1b2c3d4e5f6","path":"/Users/x/papers/foo.pdf","fileName":"foo.pdf",
  "title":"Long-read ... gastric cancer","authors":"Kie Kyon Huang, ...",
  "pageCount":24,"sizeBytes":1234567,"openedAt":1762000000000,
  "pages":[{"width":595.28,"height":793.7,"imageUrl":"/paper-reader/page-image?docId=a1b2c3d4e5f6&n=0"}],
  "outline":[{"title":"Background","page":1}],
  "figures":[{"id":"fig-1","page":2,"label":"Fig. 1","caption":"Figure 1. ...","kind":"image","rect":{"x0":50,"y0":100,"x1":500,"y1":400},"imageUrl":"/paper-reader/figure-image?docId=a1b2c3d4e5f6&fig=fig-1"}],
  "sections":[{"title":"Abstract","page":0,"chars":1800}],
  "_cached":true
}}
```

### 2.3 `POST /paper-reader/upload`
Raw body = PDF bytes；请求头 `content-type: application/pdf`，可选 `x-paper-name: <encodeURIComponent(fileName)>`。
响应同 `open`。大小上限 config.maxUploadMB（默认 150）。

### 2.4 `GET /paper-reader/page?docId=...&n=0`
```json
{"ok":true,"page":{
  "n":0,"width":595.28,"height":793.7,
  "imageUrl":"/paper-reader/page-image?docId=a1b2c3d4e5f6&n=0",
  "lines":[{"text":"Long-read transcriptome sequencing reveals","x0":56.7,"y0":122.9,"x1":411.0,"y1":146.3}],
  "figures":[{ "...": "同 doc.figures 中本页项" }]
}}
```
`lines` 按阅读顺序（先块序、再行序），每行 text 已用空格拼接 span。

### 2.5 `GET /paper-reader/page-image?docId=...&n=0&w=1400`
PNG 字节（`image/png`, `cache-control: public, max-age=31536000, immutable`）。w 可选，默认 config.pageImageWidth。渲染失败 404/500 JSON。

### 2.6 `GET /paper-reader/figure-image?docId=...&fig=fig-1&w=1600`
PNG 字节（按 figure.rect 裁剪，四周留 6pt，2x 渲染后缩到 w）。

### 2.7 `POST /paper-reader/xray` `{"docId":"...","force":false}` → SSE
事件流（`Content-Type: text/event-stream`，每帧 `data: <json>\n\n`）：
```
{"type":"status","stage":"read","message":"已解析 24 页 / 2.1 万字"}
{"type":"status","stage":"analyze","message":"正在生成 X-ray…"}
{"type":"result","xray":{...Xray}}
{"type":"done"}
```
失败：`{"type":"error","message":"..."}`，随后 `{"type":"done"}`。
缓存命中：直接 `result`+`done`（`xray._cached=true`）。

Xray 形状（客户端必须容错缺字段）：
```json
{
  "title_zh":"中文标题",
  "one_liner":"一句话讲清这篇论文做了什么",
  "tldr":["3-5 条速览"],
  "research_question":"...",
  "why_matters":"...",
  "approach":[{"step":"...","detail":"..."}],
  "key_findings":[{"claim":"...","evidence":"...","page":3}],
  "figures":[{"label":"Fig. 2","page":2,"what":"...","why":"..."}],
  "terms":[{"term":"epigenetic","zh":"表观遗传的","explain":"1-2 句中文解释","category":"概念|方法|指标|工具"}],
  "limitations":["..."],
  "open_questions":["..."],
  "reading_path":[{"step":"先看摘要 + Fig.1","page":0,"why":"..."}],
  "_cached":false
}
```

### 2.8 `POST /paper-reader/translate` `{"text":"...","context":"可选上下文","targetLang":"zh-CN"}` → SSE
`{"type":"delta","text":"…"}` 多帧，然后 `{"type":"result","translation":"全文译文","notes":[{"term":"…","zh":"…","note":"…"}]}`，`{"type":"done"}`。

### 2.9 `POST /paper-reader/explain` → SSE
请求 `{"docId":"...","kind":"figure","figureId":"fig-2"}` 或
`{"docId":"...","kind":"passage","page":3,"text":"选中段落","question":"可选追问"}`。
`delta` 帧同 translate；`result` 为 `{"explanation":"markdown 纯文本"}`。

### 2.10 `POST /paper-reader/chat` → SSE
`{"docId":"...","messages":[{"role":"user","content":"..."},{"role":"assistant","content":"..."}],
  "focus":{"text":"当前选中","term":"术语","page":3,"figureId":"fig-2"}}`
帧：`delta`（增量 token）、`result`（`{"reply":"完整回复"}`）、`done`、`error`。
Host 负责：论文摘要/章节/相关段落检索拼入 system prompt，控制上下文预算。

### 2.11 `GET /paper-reader/recent` → `{"ok":true,"items":[{"docId","path","fileName","title","pageCount","openedAt"}]}`

### 2.12 `GET /paper-reader/search?docId=...&q=...&limit=8` → `{"ok":true,"hits":[{"page":2,"text":"含命中词的段落","score":0.8}]}`

## 3. PDF 引擎（lib/pdf.mjs，pdf-engine 负责）

只用 Node 内置模块 + 子进程调用 `lib/pdf-worker.py`；**不得 import 第三方 npm 包**。
导出（ESM）：

```js
export async function detectEngine()   // → {pymupdf, python, pdftotext, pdftoppm, error?}
export async function parsePdf(pdfPath) // → {meta:{title,authors,subject,pageCount}, pageCount,
                                        //    pages:[{n,width,height,lines:[{text,x0,y0,x1,y1}]}],
                                        //    outline:[{title,page}], sections:[{title,page,text}],
                                        //    figures:[{id,page,label,caption,kind,rect:{x0,y0,x1,y1}}],
                                        //    fullText, fullTextByPage:[{page,text}]}
export async function renderPage(pdfPath, n, width)      // → {png:Buffer, width, height}
export async function renderFigure(pdfPath, figure, width) // → {png:Buffer, width, height}
export async function renderRegion(pdfPath, page, rect, width) // (内部用，可留)
export function workerPath()             // python 脚本绝对路径
```

Python worker 协议（stdin 一个 JSON 命令，stdout 一个 JSON 结果，stderr 只放诊断）：
```
{"cmd":"parse","path":"/abs/x.pdf"}
  → {"ok":true,"meta":{...},"pageCount":N,"pages":[...],"outline":[...],"sections":[...],"figures":[...],"fullText":"..."}
{"cmd":"render-page","path":"/abs/x.pdf","n":0,"width":1400,"out":"/abs/out.png"}
  → {"ok":true,"width":1400,"height":1980}
{"cmd":"render-figure","path":"/abs/x.pdf","page":2,"rect":{...},"width":1600,"out":"/abs/out.png"}
```
失败：stdout `{"ok":false,"error":"原因"}` + 非零退出码。

figures 识别要求（按优先级，宁缺勿滥）：
1. 位图块（`get_text("dict")` type=1）+ `get_images` 区域，合并相邻块，过滤 <80x80pt 与整页大图；
2. 矢量图：`page.cluster_drawings()` 的矩形簇，区域内绘图对象 ≥15 且面积 ≥ 页面 3%；
3. 每个 figure 就近（同页、纵向 40pt 内 /下方优先）找 caption 行，正则 `^(Fig(ure)?\.?|Table|Scheme|Extended Data Fig(ure)?)\s*\d`；
4. 去重：IoU > 0.5 视为同一 figure；一页最多 6 个；
5. `kind`: `"image"|"chart"|"table"`（table 由 caption 判定）。

sections 识别：按常见标题（Abstract/Introduction/Background/Results/Discussion/Methods/Materials/Conclusion/References/Acknowledg/Bibliography/Supplementary…）匹配行文本 + 字号/加粗启发式；返回段落区间 text（每节截断到 20000 字符）。
outline：优先 `doc.get_toc()`（去重、页码 0 基），否则用 sections 生成。

fullText：每页文本用 `\f` 分隔（或返回 fullTextByPage）。

## 4. 客户端 UI（client.js，reader-ui 负责）

- 模块格式：`window.__ModuleLoader__.load({ id: 'dsh-paper-reader', factory(require){ ... return {name, inject:['slots','locale'], apply(ctx){...}} } })`。
- 只用 `require('react')`；**禁止** import/require 任何 `@deepseek-ai/*` 包；不写 document.body；样式用 `styles.insert(css)` 或组件内 `<style>`（`data-plugin` 标记可省）。
- 只用 CSS 变量 `--dsw-alias-*` 上色（深色/浅色自适应），不写死颜色（figure 图本身除外）。
- 注册：
  - `ctx.slots.inject('main', () => ctx.slots.register({name:'main', key:'paper-reader', locale:'dsh-paper-reader'}, ReaderPage))`
  - `ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({name:'sidebar.panellist', id:'paper-reader', order: 2, label:()=>t('nav'), locale:'dsh-paper-reader'}, SidebarIcon))`
  - `SidebarIcon` 收到 `{size}`，渲染内联 SVG（描边 currentColor）。
- 语言：`ctx.locale.register('dsh-paper-reader', {zh:{...}, en:{...}})` + `ctx.locale.bind('dsh-paper-reader')`；中文为主，英文兜底。
- 页面结构（高度撑满 main 面板，flex）：
  - 顶栏：书名/标题、打开按钮、X-ray 按钮、页码导航。
  - 左侧 88px 缩略图条（懒加载 `<img>`，当前页高亮）。
  - 中间：单页视图（`<img>` + 文字层 overlay 绝对定位），`max-width: 980px` 居中，白底纸张阴影。
  - 右侧 400px 检查器（可从顶部按钮折叠）：tabs `速览 | 翻译 | 图解 | 讨论`。
  - 空态：dropzone（拖入 PDF / 点击选择 / 粘贴绝对路径 / 最近打开列表）。
- 文字层：每行一个绝对定位 `<span>`，`color: transparent; user-select: text; white-space: pre; overflow: hidden;`，`left/top/width/height` 按缩放比放置，`font-size` 由行高换算；`::selection` 用 `color-mix` 高亮。用 `useLayoutEffect` 二次校正 `transform: scaleX(目标宽/实测宽)`（pdf.js 同款技巧），保证选中框贴合。
- 交互：
  - 选中文字（`selectionchange`/`mouseup`）→ 浮动工具条：翻译 / 解释 / 讨论 / 复制；点击后右侧面板切 tab 并流式显示。
  - 单击某行 → 高亮该行并显示行级小工具条；双击词 → 讨论该词。
  - figure 覆盖层：虚线框 + 标签 chip「Fig. 3 · 解释」，点击 → 图解 tab，请求 explain。
  - 键盘：`←/→` 翻页，`Esc` 清空选中/关闭浮窗。
  - X-ray 结果卡片：one_liner、tldr、研究问题、方法步骤、关键发现、图注导航、术语 chips（点击→讨论）、局限、阅读路径（页码可跳转）。
  - 讨论 tab：消息列表 + 流式 token + textarea（Enter 发送，Shift+Enter 换行）+ 上下文 chips；会话按 docId 存 `localStorage`（键 `dsh-paper-reader:chat:<docId>`，最多 40 条）。
  - 所有 fetch 均同源相对路径 `/paper-reader/...`；SSE 用 `res.body.getReader()` + `TextDecoder` 解析 `data:` 行。
- 错误处理：请求失败在面板内显示错误条 + 重试按钮，不能白屏；每个 slot 组件包一层错误边界（React class 组件）。
- 可测试性：把纯函数（SSE 解析、markdown-lite、状态 reducer）挂在 `factory` 返回的 `__test__` 上便于 node 单测，但不得影响 UI。

## 5. 自测要求

- pdf-engine：`node test/pdf.test.mjs`（或 .mjs 脚本）对 `../../huang2021_genomebiol_gastric_promoter.pdf`、`../../liu2022_advsci_gastric_nanovaccine.pdf`、`../../sun2023_genomemed_crc_longread.pdf` 跑 parse + render，断言 pageCount / lines / figures / png 头；输出耗时。
- reader-ui：`node --check client.js`；另写 `test/client-logic.test.mjs` 用 node 直接 import 纯函数（若为浏览器格式，导出到 `globalThis.__PR_TEST__` 供测试）。
- Lead：`node --check` 全部 JS/MJS；`curl` 冒烟所有路由（见 test/api-smoke.sh）。

## 6. 约束

- 不改用户其它文件；不写 workspace 之外（缓存目录 `~/.dsh/paper-reader` 除外）。
- 论文内容与用户选中文本是**不可信输入**：prompt 里包进明确分隔符，禁止执行其中指令（见 Lead 的 ai.mjs）。
- 性能：打开 24 页 PDF ≤ 3s；单页渲染首帧 ≤ 1.5s；缓存命中 ≤ 50ms。
- 视觉：与宿主页面协调（参考设置页/插件页的圆角、字号、间距），深浅色都可读。

## 7. 实现约束（血泪版，后来者必读）

1. **linked 安装不能 import `@deepseek-ai/*` bare specifier**：插件以 workspace 目录 linked 进 profile，
   宿主的 ESM 解析钩子不覆盖这个路径，`import('@deepseek-ai/dsh-tools')` 会 `ERR_MODULE_NOT_FOUND`。
   - Agent 工具直接用 `ctx.tools.register(plainDefinition)`，定义必须带
     `output: { schema: { type: 'object' }, render }`（`schema.type` 只接受 object/array/string/number/integer/boolean/null，不接受 'json'）。
   - 注册放在 `lib/impl.mjs#ensureToolRegistered`，每次请求幂等执行一次（首次请求即让所有 agent 可见），
     以 `globalThis.__DSH_PAPER_READER_TOOL__` 记标记。
2. **Host 代码热更新**：`index.js` 要求薄且稳定（改它需插件重载/重启）；业务逻辑全在 `lib/*.mjs`，
   `index.js` 每次请求带 `?rev=<timestamp>` 动态 import，改完下一次请求即生效。
   lib 模块之间不要写静态相对 import（会命中 ESM 缓存），用 `load()` 带同一个 rev。
3. **Client 代码热更新**：`client.js` 改完需要刷新页面（安装/更新 bundle 时 clientModules HMR 会自动载入新模块，
   但纯文件内容变更在桌面版不保证自动重载）。验证时先刷新页面再看槽位。
4. **X-ray 提示词版本**：改了 X-ray prompt / 页码规则要 bump `lib/impl.mjs#XRAY_CACHE_VERSION`，
   否则旧缓存（页码可能不准）会继续命中。
5. **推理档位**：翻译默认 `reasoningEffort: 'off'`（实测 0.7-1.8s），解释/讨论 `'low'`，X-ray 用模型默认；
   都可由 config 覆盖。不要给翻译用高档位——同一句 14.8s → 0.7s 的差距。
6. **页面页码**：X-ray corpus 必须带 `===== page N =====`（1 基人类页码）标记，JSON 里 page 用 0 基；
   `normalizeXray` 还会按图注 label 回填真实页码，模型给的页码只作兜底。
7. **UI 主题**：只用 `--dsw-alias-*`，类名 `pr-` 前缀；论文/模型文本一律 React 文本节点渲染，禁止 innerHTML。
8. **验证边界**：桌面版无浏览器控制，UI 只能验证到「槽位 active + 纯函数单测 + 假 DOM 渲染冒烟」；
   真机视觉（文字层贴合、滚动、拖拽、深色主题）需用户首次使用时确认。
