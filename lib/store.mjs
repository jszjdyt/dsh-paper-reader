/**
 * dsh-paper-reader — 磁盘缓存 / 最近打开 / 全文检索。
 *
 * 约束：只用 node: 内置模块；不静态 import 本插件其它模块（Host 侧用带 rev 的动态
 * import 绕开 ESM 缓存，静态 import 会让改动不生效）。PDF 渲染引擎以参数注入。
 *
 * 缓存布局（config.cacheDir 或 ~/.dsh/paper-reader）：
 *   recent.json
 *   docs/<docId>/meta.json          # 解析结果（含行框、全文、图清单）
 *   docs/<docId>/source.pdf         # 上传的 PDF 副本
 *   docs/<docId>/page-<n>-<w>.png   # 页图缓存
 *   docs/<docId>/fig-<id>-<w>.png   # 图裁剪缓存
 *   docs/<docId>/xray-<model>.json  # X-ray 缓存
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile, stat, readdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const ENGINE_TAG = 'pymupdf-v1'
const MAX_MEMORY_DOCS = 6

/** 解析结果的内存缓存（进程内、按 docId）。 */
const entryCache = new Map()
const inflight = new Map()

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function cacheRoot(runtime) {
  const configured = runtime && runtime.config && runtime.config.cacheDir
  return configured ? resolve(expandHome(String(configured))) : join(dshHome(), 'paper-reader')
}

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

export function sha1(input) {
  return createHash('sha1').update(input).digest('hex')
}

async function ensureDir(path) {
  await mkdir(path, { recursive: true })
}

async function readJson(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return fallback
  }
}

async function writeJson(path, value) {
  await ensureDir(dirname(path))
  await writeFile(path, JSON.stringify(value), 'utf8')
}

function docDir(runtime, docId) {
  return join(cacheRoot(runtime), 'docs', docId)
}

/** 解析用户给的路径：绝对路径直接用；相对路径先按宿主工作目录，再按 DSH 默认工作目录。 */
export async function resolvePdfPath(runtime, input) {
  const raw = String(input || '').trim()
  if (!raw) throw new Error('缺少 PDF 路径')
  const candidates = []
  const expanded = expandHome(raw)
  if (isAbsolute(expanded)) candidates.push(expanded)
  else {
    candidates.push(resolve(expanded))
    const ctx = runtime && runtime.ctx
    const defaultDir = ctx && typeof ctx.get === 'function' ? ctx.get('workingDirectory')?.defaultDirectory : undefined
    if (defaultDir) candidates.push(resolve(defaultDir, expanded))
  }
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate)
      if (info.isFile()) return candidate
    } catch {}
  }
  throw new Error(`找不到 PDF 文件：${raw}`)
}

function buildFullTextByPage(pages) {
  return pages.map((page) => ({
    page: page.n,
    text: (page.lines || []).map((line) => line.text).join('\n'),
  }))
}

function buildFullText(pages) {
  return pages.map((page) => `===== page ${page.n + 1} =====\n` + (page.lines || []).map((l) => l.text).join('\n')).join('\n\n')
}

function normalizeParsed(parsed) {
  const pages = (parsed.pages || []).map((page, index) => ({
    n: typeof page.n === 'number' ? page.n : index,
    width: Number(page.width) || 595,
    height: Number(page.height) || 842,
    lines: Array.isArray(page.lines)
      ? page.lines
          .filter((line) => line && typeof line.text === 'string' && line.text.trim() && line.x1 > line.x0 && line.y1 >= line.y0)
          .map((line) => ({
            text: line.text.replace(/\s+/g, ' ').trim(),
            x0: round(line.x0),
            y0: round(line.y0),
            x1: round(line.x1),
            y1: round(line.y1),
          }))
      : [],
  }))
  const figures = (Array.isArray(parsed.figures) ? parsed.figures : [])
    .filter((f) => f && f.rect && f.rect.x1 > f.rect.x0 && f.rect.y1 > f.rect.y0)
    .map((f, index) => ({
      id: String(f.id || `fig-${index + 1}`),
      page: Number(f.page) || 0,
      label: String(f.label || `Figure ${index + 1}`),
      caption: String(f.caption || ''),
      kind: ['image', 'chart', 'table'].includes(f.kind) ? f.kind : 'image',
      rect: { x0: round(f.rect.x0), y0: round(f.rect.y0), x1: round(f.rect.x1), y1: round(f.rect.y1) },
    }))
  const fullTextByPage = buildFullTextByPage(pages)
  const sections = (Array.isArray(parsed.sections) ? parsed.sections : [])
    .filter((s) => s && typeof s.text === 'string' && s.text.trim())
    .map((s) => ({
      title: String(s.title || 'Untitled'),
      page: Number(s.page) || 0,
      text: String(s.text).slice(0, 20000),
    }))
  return {
    engineTag: ENGINE_TAG,
    title: String((parsed.meta && parsed.meta.title) || '').trim(),
    authors: String((parsed.meta && parsed.meta.authors) || '').trim(),
    subject: String((parsed.meta && parsed.meta.subject) || '').trim(),
    pageCount: Number(parsed.pageCount) || pages.length,
    pages,
    outline: Array.isArray(parsed.outline) ? parsed.outline.filter((o) => o && typeof o.title === 'string').map((o) => ({ title: o.title, page: Number(o.page) || 0 })) : [],
    sections: sections.length ? sections : deriveSections(pages),
    figures,
    fullText: typeof parsed.fullText === 'string' && parsed.fullText.trim() ? parsed.fullText : buildFullText(pages),
    fullTextByPage,
  }
}

function round(value) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : 0
}

/** 引擎没给 sections 时，按 "Abstract/Introduction/..." 行做兜底切分。 */
function deriveSections(pages) {
  const common = /^(abstract|introduction|background|results?|discussion|conclusions?|methods?|materials and methods|references|acknowledge?ments?|supplementary)\b/i
  const sections = []
  let current = null
  for (const page of pages) {
    for (const line of page.lines) {
      const text = line.text.trim()
      if (text.length < 40 && common.test(text)) {
        if (current) sections.push(current)
        current = { title: text, page: page.n, text: '' }
      } else if (current) {
        current.text += (current.text ? '\n' : '') + text
      }
    }
  }
  if (current) sections.push(current)
  return sections.map((s) => ({ ...s, text: s.text.slice(0, 20000) }))
}

function toDocManifest(entry, docId) {
  const base = `/paper-reader`
  return {
    docId,
    path: entry.sourcePath,
    fileName: entry.fileName,
    title: entry.title,
    authors: entry.authors,
    pageCount: entry.pageCount,
    sizeBytes: entry.sizeBytes,
    openedAt: entry.openedAt || Date.now(),
    pages: entry.pages.map((page) => ({
      width: page.width,
      height: page.height,
      imageUrl: `${base}/page-image?docId=${docId}&n=${page.n}`,
    })),
    outline: entry.outline,
    figures: entry.figures.map((figure) => ({
      ...figure,
      imageUrl: `${base}/figure-image?docId=${docId}&fig=${encodeURIComponent(figure.id)}`,
    })),
    sections: entry.sections.map((section) => ({ title: section.title, page: section.page, chars: section.text.length })),
  }
}

async function loadEntry(runtime, docId) {
  if (entryCache.has(docId)) {
    const cached = entryCache.get(docId)
    entryCache.delete(docId)
    entryCache.set(docId, cached)
    return cached
  }
  const file = join(docDir(runtime, docId), 'meta.json')
  const meta = await readJson(file, null)
  if (!meta || !meta.pages) throw new Error('文档缓存不存在或已损坏，请重新打开 PDF')
  entryCache.set(docId, meta)
  while (entryCache.size > MAX_MEMORY_DOCS) entryCache.delete(entryCache.keys().next().value)
  return meta
}

async function saveEntry(runtime, docId, entry) {
  await writeJson(join(docDir(runtime, docId), 'meta.json'), entry)
  entryCache.set(docId, entry)
  return entry
}

// ---------------------------------------------------------------------------
// 打开文档
// ---------------------------------------------------------------------------

export async function openPath(runtime, engine, inputPath) {
  const resolved = await resolvePdfPath(runtime, inputPath)
  const info = await stat(resolved)
  const sig = `${resolved}:${info.size}:${Math.round(info.mtimeMs)}`
  const docId = sha1(sig).slice(0, 16)
  const dir = docDir(runtime, docId)
  const existing = await readJson(join(dir, 'meta.json'), null)
  if (existing && existing.sig === sig && existing.engineTag === ENGINE_TAG) {
    const entry = await loadEntry(runtime, docId)
    await recordRecent(runtime, docId, entry)
    return { docId, doc: toDocManifest(entry, docId), cached: true }
  }
  const parsed = await parseOnce(runtime, engine, docId, resolved, { sig, fileName: resolved.split('/').pop() || 'paper.pdf', sizeBytes: info.size })
  await recordRecent(runtime, docId, parsed)
  return { docId, doc: toDocManifest(parsed, docId), cached: false }
}

export async function openBuffer(runtime, engine, buffer, fileName) {
  if (!buffer || !buffer.length) throw new Error('上传内容为空')
  const docId = sha1(buffer).slice(0, 16)
  const dir = docDir(runtime, docId)
  const pdfPath = join(dir, 'source.pdf')
  const metaPath = join(dir, 'meta.json')
  const existing = await readJson(metaPath, null)
  if (existing && existing.engineTag === ENGINE_TAG && existsSync(pdfPath)) {
    const entry = await loadEntry(runtime, docId)
    await recordRecent(runtime, docId, entry)
    return { docId, doc: toDocManifest(entry, docId), cached: true }
  }
  await ensureDir(dir)
  await writeFile(pdfPath, buffer)
  const parsed = await parseOnce(runtime, engine, docId, pdfPath, {
    sig: `upload:${docId}`,
    fileName: String(fileName || 'uploaded.pdf').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 160) || 'uploaded.pdf',
    sizeBytes: buffer.length,
  })
  await recordRecent(runtime, docId, parsed)
  return { docId, doc: toDocManifest(parsed, docId), cached: false }
}

async function parseOnce(runtime, engine, docId, pdfPath, extra) {
  if (inflight.has(docId)) return inflight.get(docId)
  const task = (async () => {
    const parsed = normalizeParsed(await engine.parsePdf(pdfPath))
    const entry = {
      ...parsed,
      sourcePath: pdfPath,
      fileName: extra.fileName,
      sizeBytes: extra.sizeBytes,
      sig: extra.sig,
      openedAt: Date.now(),
    }
    await saveEntry(runtime, docId, entry)
    return entry
  })()
  inflight.set(docId, task)
  try {
    return await task
  } finally {
    inflight.delete(docId)
  }
}

export async function getEntry(runtime, docId) {
  const id = String(docId || '').trim()
  if (!/^[0-9a-f]{8,64}$/i.test(id)) throw new Error('无效的 docId')
  return loadEntry(runtime, id)
}

export async function getDoc(runtime, docId) {
  const entry = await getEntry(runtime, docId)
  return { docId: String(docId), doc: toDocManifest(entry, String(docId)), cached: true }
}

// ---------------------------------------------------------------------------
// 页图 / 图裁剪（带磁盘缓存）
// ---------------------------------------------------------------------------

const WIDTH_MIN = 480
const WIDTH_MAX = 2400

export function normalizeWidth(value, fallback) {
  const width = Number(value) || fallback || 1400
  return Math.max(WIDTH_MIN, Math.min(WIDTH_MAX, Math.round(width)))
}

export async function pageImage(runtime, engine, docId, pageNumber, width) {
  const entry = await getEntry(runtime, docId)
  const n = Number(pageNumber)
  if (!Number.isInteger(n) || n < 0 || n >= entry.pageCount) throw new Error(`页码越界：${pageNumber}`)
  const w = normalizeWidth(width, runtime.config && runtime.config.pageImageWidth)
  const dir = docDir(runtime, docId)
  const cachePath = join(dir, `page-${n}-${w}.png`)
  try {
    return { png: await readFile(cachePath), width: w }
  } catch {}
  const rendered = await engine.renderPage(entry.sourcePath, n, w)
  await ensureDir(dir)
  await writeFile(cachePath, rendered.png).catch(() => {})
  return rendered
}

export async function figureImage(runtime, engine, docId, figureId, width) {
  const entry = await getEntry(runtime, docId)
  const figure = entry.figures.find((f) => f.id === figureId)
  if (!figure) throw new Error(`找不到图：${figureId}`)
  const w = normalizeWidth(width, runtime.config && runtime.config.figureImageWidth)
  const dir = docDir(runtime, docId)
  const safeId = figure.id.replace(/[^a-zA-Z0-9_-]+/g, '_')
  const cachePath = join(dir, `fig-${safeId}-${w}.png`)
  try {
    return { png: await readFile(cachePath), width: w }
  } catch {}
  const rendered = await engine.renderFigure(entry.sourcePath, figure, w)
  await ensureDir(dir)
  await writeFile(cachePath, rendered.png).catch(() => {})
  return rendered
}

// ---------------------------------------------------------------------------
// 最近打开
// ---------------------------------------------------------------------------

function recentPath(runtime) {
  return join(cacheRoot(runtime), 'recent.json')
}

export async function listRecent(runtime) {
  const data = await readJson(recentPath(runtime), { items: [] })
  const items = Array.isArray(data.items) ? data.items : []
  return items
    .filter((item) => item && item.docId && existsSync(join(docDir(runtime, item.docId), 'meta.json')))
    .sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0))
}

export async function recordRecent(runtime, docId, entry) {
  try {
    const file = recentPath(runtime)
    const data = await readJson(file, { items: [] })
    const items = (Array.isArray(data.items) ? data.items : []).filter((item) => item && item.docId !== docId)
    items.unshift({
      docId,
      path: entry.sourcePath,
      fileName: entry.fileName,
      title: entry.title,
      pageCount: entry.pageCount,
      openedAt: Date.now(),
    })
    const max = Number((runtime.config && runtime.config.maxRecent) || 30)
    await writeJson(file, { items: items.slice(0, max) })
  } catch {
    // 最近打开只是便利功能，失败不影响阅读
  }
}

export async function forgetDoc(runtime, docId) {
  const file = recentPath(runtime)
  const data = await readJson(file, { items: [] })
  const items = (Array.isArray(data.items) ? data.items : []).filter((item) => item && item.docId !== docId)
  await writeJson(file, { items })
  entryCache.delete(docId)
  await rm(docDir(runtime, docId), { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// X-ray 缓存
// ---------------------------------------------------------------------------

export async function readXray(runtime, docId, modelKey) {
  const file = join(docDir(runtime, docId), `xray-${shortHash(modelKey || 'default')}.json`)
  const data = await readJson(file, null)
  if (!data || !data.xray) return null
  return data.xray
}

export async function writeXray(runtime, docId, modelKey, xray) {
  const file = join(docDir(runtime, docId), `xray-${shortHash(modelKey || 'default')}.json`)
  await writeJson(file, { savedAt: Date.now(), xray })
}

function shortHash(value) {
  return sha1(String(value)).slice(0, 10)
}

// ---------------------------------------------------------------------------
// 全文检索（供讨论时找相关段落 / UI 搜索）
// ---------------------------------------------------------------------------

export async function searchText(runtime, docId, query, limit = 8) {
  const entry = await getEntry(runtime, docId)
  const terms = tokenize(query)
  if (!terms.length) return []
  const hits = []
  for (const page of entry.fullTextByPage) {
    const paragraphs = String(page.text || '').split(/\n{2,}|\f/).filter((p) => p.trim().length > 30)
    for (const paragraph of paragraphs) {
      const lower = paragraph.toLowerCase()
      let score = 0
      for (const term of terms) {
        const count = lower.split(term).length - 1
        if (count > 0) score += 1 + Math.log2(1 + count) * 0.6
      }
      if (score <= 0) continue
      if (/^(references|bibliography)\b/i.test(paragraph.slice(0, 40))) continue
      hits.push({ page: page.page, text: paragraph.replace(/\s+/g, ' ').trim(), score: Math.round(score * 100) / 100 })
    }
  }
  hits.sort((a, b) => b.score - a.score || a.page - b.page)
  // 同一页只留最高分两条，避免检索结果全挤在一页
  const perPage = new Map()
  const picked = []
  for (const hit of hits) {
    const count = perPage.get(hit.page) || 0
    if (count >= 2) continue
    perPage.set(hit.page, count + 1)
    picked.push(hit)
    if (picked.length >= Math.max(1, Math.min(20, Number(limit) || 8))) break
  }
  return picked
}

export function tokenize(query) {
  return String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter((term) => term.length >= 2 && !STOPWORDS.has(term))
    .slice(0, 12)
}

const STOPWORDS = new Set(['the', 'and', 'for', 'are', 'was', 'were', 'with', 'that', 'this', 'from', 'have', 'has', 'been', 'not', '但是', '什么', '怎么', '这个', '那个', '论文', '文章', '作者', '解释', '一下', '请问'])

/** 供讨论用的上下文：摘要/引言 + 标题 + 术语表。 */
export function buildDiscussionContext(entry, xray, limitChars = 24000) {
  const chunks = []
  const push = (label, text) => {
    if (!text) return
    const trimmed = String(text).trim()
    if (!trimmed) return
    const room = limitChars - chunks.join('\n\n').length
    if (room <= 200) return
    chunks.push(`${label}：\n${trimmed.slice(0, room)}`)
  }
  push('标题', entry.title)
  if (xray) {
    push('X-ray 一句话', xray.one_liner)
    push('研究问题', xray.research_question)
    if (Array.isArray(xray.terms) && xray.terms.length) {
      push('论文术语表', xray.terms.map((t) => `${t.term}${t.zh ? `（${t.zh}）` : ''}：${t.explain || ''}`).join('\n'))
    }
  }
  const abstract = entry.sections.find((s) => /abstract|summary/i.test(s.title))
  push('摘要', abstract && abstract.text)
  const intro = entry.sections.find((s) => /introduction|background/i.test(s.title))
  push('引言', intro && intro.text)
  const conclusion = entry.sections.find((s) => /conclusion|discussion/i.test(s.title))
  push('结论/讨论', conclusion && conclusion.text)
  if (chunks.length < 2) push('正文节选', entry.fullText.slice(0, 12000))
  return chunks.join('\n\n')
}

export function docModelKey(runtime, model) {
  return `${model ? `${model.provider}/${model.model}` : 'default'}`
}
