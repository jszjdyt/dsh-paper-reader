/**
 * dsh-paper-reader —— PDF 引擎的 Node 侧封装（契约第 3 节）。
 *
 * 只依赖 node: 内置模块；所有真正的 PDF 解析/渲染交给 lib/pdf-worker.py
 * （PyMuPDF）子进程：每次调用 spawn 一个新进程，stdin 传一个 JSON 命令，
 * stdout 读一个 JSON 结果。这样宿主进程里不会残留 Python 状态，也不会阻塞。
 *
 * 导出：
 *   detectEngine()                              → {pymupdf, python, pdftotext, pdftoppm, error?}
 *   parsePdf(pdfPath)                           → {meta, pageCount, pages, outline, sections, figures, fullText, fullTextByPage}
 *   renderPage(pdfPath, n, width)               → {png: Buffer, width, height}
 *   renderFigure(pdfPath, figure, width)        → {png: Buffer, width, height}   （按 figure.rect 四周留 6pt）
 *   renderRegion(pdfPath, page, rect, width)    → {png: Buffer, width, height}   （内部用，不留边）
 *   workerPath()                                → lib/pdf-worker.py 的绝对路径
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const WORKER_PATH = fileURLToPath(new URL('./pdf-worker.py', import.meta.url))

const PARSE_TIMEOUT_MS = 180_000
const RENDER_TIMEOUT_MS = 90_000
const PROBE_TIMEOUT_MS = 20_000
const MAX_WORKER_OUTPUT_BYTES = 256 * 1024 * 1024 // parse 大文档的 JSON 上限

const PAGE_WIDTH_DEFAULT = 1400
const FIGURE_WIDTH_DEFAULT = 1600
const FIGURE_PADDING_PT = 6 // 契约 2.6：图裁剪四周留 6pt
const MIN_WIDTH = 120
const MAX_WIDTH = 4000

// 探测 python：优先 python3，其次 python；以能 import fitz 为准。
const PYTHON_CANDIDATES = ['python3', 'python']
const PYTHON_PROBE_CODE =
  'import json,sys\n' +
  'import fitz\n' +
  'ver = getattr(fitz, "VersionBind", None) or getattr(fitz, "version", None) or "pymupdf"\n' +
  'sys.stdout.write(json.dumps({"ok": True, "version": str(ver)}))\n'

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

/** pdf-worker.py 的绝对路径。 */
export function workerPath() {
  return WORKER_PATH
}

function expandHome(input) {
  const value = String(input || '').trim()
  if (!value) return value
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

/** 相对路径按当前工作目录解析；返回绝对路径。 */
function resolvePdfPath(input) {
  const raw = expandHome(input)
  if (!raw) throw new Error('缺少 PDF 路径')
  return isAbsolute(raw) ? resolve(raw) : resolve(process.cwd(), raw)
}

async function ensurePdfFile(pdfPath) {
  let info
  try {
    info = await stat(pdfPath)
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error(`PDF 不存在：${pdfPath}`)
    throw new Error(`无法访问 PDF：${pdfPath}（${error && error.message ? error.message : error}）`)
  }
  if (!info.isFile()) throw new Error(`不是文件：${pdfPath}`)
  if (info.size <= 0) throw new Error(`PDF 是空文件：${pdfPath}`)
  return info
}

function clampWidth(value, fallback) {
  const number = Number(value)
  const width = Number.isFinite(number) && number > 0 ? number : fallback
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width)))
}

/**
 * 运行一个子进程，收集 stdout/stderr。超时或输出超限时 SIGKILL。
 * resolve 永远带 code（不因非零退出码 reject），由调用方解读。
 */
function runProcess(command, args, options = {}) {
  const { input = null, timeoutMs = 30_000, maxOutputBytes = MAX_WORKER_OUTPUT_BYTES } = options
  return new Promise((resolvePromise, rejectPromise) => {
    let child
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      rejectPromise(error)
      return
    }

    const stdoutChunks = []
    const stderrChunks = []
    let stdoutBytes = 0
    let settled = false
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {}
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    const settle = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > maxOutputBytes) {
        try {
          child.kill('SIGKILL')
        } catch {}
        settle(rejectPromise, new Error(`PDF worker 输出超过 ${Math.round(maxOutputBytes / 1048576)}MB 上限`))
        return
      }
      stdoutChunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk)
      if (stderrChunks.length > 400) stderrChunks.shift()
    })
    child.on('error', (error) => settle(rejectPromise, error))
    child.on('close', (code, signal) => {
      if (timedOut) {
        settle(rejectPromise, new Error(`PDF worker 执行超时（${timeoutMs}ms）：${command}`))
        return
      }
      settle(
        resolvePromise,
        {
          code,
          signal,
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        },
      )
    })

    if (child.stdin) {
      child.stdin.on('error', () => {}) // 子进程提前退出时 EPIPE 不炸
      child.stdin.end(input == null ? '' : String(input))
    }
  })
}

function shorten(text, limit = 600) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

// ---------------------------------------------------------------------------
// Python / 依赖探测
// ---------------------------------------------------------------------------

let pythonPromise = null

/** 找到能 import fitz 的 Python 解释器（进程内缓存）。 */
async function resolvePython(force = false) {
  if (!force && pythonPromise) return pythonPromise
  pythonPromise = (async () => {
    const errors = []
    for (const bin of PYTHON_CANDIDATES) {
      try {
        const result = await runProcess(bin, ['-c', PYTHON_PROBE_CODE], { timeoutMs: PROBE_TIMEOUT_MS })
        const text = result.stdout.toString('utf8').trim()
        let payload = null
        try {
          payload = JSON.parse(text)
        } catch {}
        if (result.code === 0 && payload && payload.ok) {
          return { bin, version: String(payload.version || 'pymupdf') }
        }
        const detail = shorten(result.stderr || text || `退出码 ${result.code}`)
        errors.push(`${bin}: ${detail}`)
      } catch (error) {
        errors.push(`${bin}: ${error && error.code === 'ENOENT' ? '未找到可执行文件' : shorten(error && error.message)}`)
      }
    }
    const error = `python3 + PyMuPDF 不可用：${errors.join('；') || '未知原因'}`
    pythonPromise = null // 允许后续重试
    return { bin: null, version: '', error }
  })()
  return pythonPromise
}

async function commandExists(command) {
  try {
    await runProcess(command, ['-v'], { timeoutMs: 5000 })
    return true
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    return false
  }
}

/**
 * 探测 PDF 引擎能力（契约 2.1 / 第 3 节）。
 * @returns {Promise<{pymupdf: boolean, python: string|null, pdftotext: boolean, pdftoppm: boolean, error?: string}>}
 */
export async function detectEngine() {
  const [python, pdftotext, pdftoppm] = await Promise.all([
    resolvePython(),
    commandExists('pdftotext'),
    commandExists('pdftoppm'),
  ])
  const result = {
    pymupdf: Boolean(python.bin),
    python: python.bin || null,
    pdftotext,
    pdftoppm,
  }
  if (!python.bin) result.error = python.error || 'python3 + PyMuPDF 不可用'
  return result
}

// ---------------------------------------------------------------------------
// worker 调用
// ---------------------------------------------------------------------------

async function runWorker(command, timeoutMs) {
  const python = await resolvePython()
  if (!python.bin) throw new Error(python.error || 'python3 + PyMuPDF 不可用')
  if (!existsSync(WORKER_PATH)) throw new Error(`PDF worker 不存在：${WORKER_PATH}`)

  const result = await runProcess(python.bin, [WORKER_PATH], {
    input: JSON.stringify(command),
    timeoutMs,
  })
  const raw = result.stdout.toString('utf8').trim()

  let payload = null
  if (raw) {
    try {
      payload = JSON.parse(raw)
    } catch {
      payload = null
    }
  }
  if (!payload) {
    const detail = shorten(result.stderr || raw || `退出码 ${result.code}`, 800)
    throw new Error(`PDF worker 返回异常（${command.cmd}）：${detail || '无输出'}`)
  }
  if (result.code !== 0 || payload.ok === false) {
    const detail = payload.error || shorten(result.stderr, 800) || `退出码 ${result.code}`
    throw new Error(`PDF worker 失败（${command.cmd}）：${detail}`)
  }
  return payload
}

// ---------------------------------------------------------------------------
// parse
// ---------------------------------------------------------------------------

function normalizeMeta(meta) {
  const source = meta && typeof meta === 'object' ? meta : {}
  return {
    title: typeof source.title === 'string' ? source.title : '',
    authors: typeof source.authors === 'string' ? source.authors : '',
    subject: typeof source.subject === 'string' ? source.subject : '',
    pageCount: Number.isFinite(Number(source.pageCount)) ? Number(source.pageCount) : 0,
  }
}

function normalizePages(pages) {
  if (!Array.isArray(pages)) return []
  return pages
    .filter((page) => page && typeof page === 'object')
    .map((page, index) => ({
      n: Number.isFinite(Number(page.n)) ? Number(page.n) : index,
      width: Number(page.width) || 0,
      height: Number(page.height) || 0,
      lines: Array.isArray(page.lines)
        ? page.lines
            .filter((line) => line && typeof line.text === 'string' && line.text.trim())
            .map((line) => ({
              text: String(line.text),
              x0: Number(line.x0) || 0,
              y0: Number(line.y0) || 0,
              x1: Number(line.x1) || 0,
              y1: Number(line.y1) || 0,
            }))
        : [],
    }))
}

function normalizeOutline(outline) {
  if (!Array.isArray(outline)) return []
  return outline
    .filter((item) => item && typeof item.title === 'string' && item.title.trim())
    .map((item) => ({ title: item.title, page: Number.isFinite(Number(item.page)) ? Number(item.page) : 0 }))
}

function normalizeSections(sections) {
  if (!Array.isArray(sections)) return []
  return sections
    .filter((item) => item && typeof item.title === 'string' && typeof item.text === 'string')
    .map((item) => ({
      title: item.title,
      page: Number.isFinite(Number(item.page)) ? Number(item.page) : 0,
      text: item.text,
    }))
}

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null
  const x0 = Number(rect.x0)
  const y0 = Number(rect.y0)
  const x1 = Number(rect.x1)
  const y1 = Number(rect.y1)
  if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) return null
  return { x0, y0, x1, y1 }
}

function normalizeFigures(figures) {
  if (!Array.isArray(figures)) return []
  const result = []
  for (const figure of figures) {
    if (!figure || typeof figure !== 'object') continue
    const rect = normalizeRect(figure.rect)
    if (!rect) continue
    result.push({
      id: typeof figure.id === 'string' && figure.id ? figure.id : `fig-${result.length + 1}`,
      page: Number.isFinite(Number(figure.page)) ? Number(figure.page) : 0,
      label: typeof figure.label === 'string' ? figure.label : '',
      caption: typeof figure.caption === 'string' ? figure.caption : '',
      kind: ['image', 'chart', 'table'].includes(figure.kind) ? figure.kind : 'image',
      rect,
    })
  }
  return result
}

/**
 * 解析整份 PDF。
 * @param {string} pdfPath 绝对路径或相对当前工作目录的路径
 * @returns {Promise<{meta: object, pageCount: number, pages: Array, outline: Array, sections: Array, figures: Array, fullText: string, fullTextByPage: Array}>}
 */
export async function parsePdf(pdfPath) {
  const absolute = resolvePdfPath(pdfPath)
  await ensurePdfFile(absolute)
  const payload = await runWorker({ cmd: 'parse', path: absolute }, PARSE_TIMEOUT_MS)
  const pages = normalizePages(payload.pages)
  const pageCount = Number.isFinite(Number(payload.pageCount)) && Number(payload.pageCount) > 0
    ? Number(payload.pageCount)
    : pages.length
  return {
    meta: normalizeMeta(payload.meta),
    pageCount,
    pages,
    outline: normalizeOutline(payload.outline),
    sections: normalizeSections(payload.sections),
    figures: normalizeFigures(payload.figures),
    fullText: typeof payload.fullText === 'string' ? payload.fullText : '',
    fullTextByPage: Array.isArray(payload.fullTextByPage)
      ? payload.fullTextByPage
          .filter((item) => item && Number.isFinite(Number(item.page)) && typeof item.text === 'string')
          .map((item) => ({ page: Number(item.page), text: item.text }))
      : [],
  }
}

// ---------------------------------------------------------------------------
// render
// ---------------------------------------------------------------------------

/** 创建临时目录（优先系统临时目录；都失败时退到插件自己的 .tmp/）。 */
async function createTempDir() {
  const bases = []
  if (process.env.DSH_PAPER_READER_TMP) bases.push(expandHome(process.env.DSH_PAPER_READER_TMP))
  bases.push(tmpdir())
  bases.push(join(dirname(WORKER_PATH), '..', '.tmp'))
  let lastError = null
  for (const base of bases) {
    try {
      await mkdir(base, { recursive: true })
      return await mkdtemp(join(base, 'dsh-paper-reader-'))
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`无法创建临时目录：${lastError && lastError.message ? lastError.message : lastError}`)
}

function isPng(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length > 8 &&
    buffer[0] === 0x89 &&
    buffer.toString('latin1', 1, 4) === 'PNG'
  )
}

async function renderToPng(command, width, timeoutMs) {
  const dir = await createTempDir()
  const out = join(dir, 'out.png')
  try {
    const payload = await runWorker({ ...command, width, out }, timeoutMs)
    const png = await readFile(out).catch(() => null)
    if (!png || !png.length) throw new Error('PDF worker 报告渲染成功，但输出文件为空')
    if (!isPng(png)) throw new Error('渲染结果不是合法 PNG')
    const resultWidth = Number(payload.width)
    const resultHeight = Number(payload.height)
    return {
      png,
      width: Number.isFinite(resultWidth) && resultWidth > 0 ? resultWidth : 0,
      height: Number.isFinite(resultHeight) && resultHeight > 0 ? resultHeight : 0,
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 渲染某一页为 PNG。
 * @param {string} pdfPath
 * @param {number} n 0 基页码
 * @param {number} [width=1400] 目标像素宽
 * @returns {Promise<{png: Buffer, width: number, height: number}>}
 */
export async function renderPage(pdfPath, n, width = PAGE_WIDTH_DEFAULT) {
  const absolute = resolvePdfPath(pdfPath)
  await ensurePdfFile(absolute)
  const pageNumber = Number(n)
  if (!Number.isInteger(pageNumber) || pageNumber < 0) {
    throw new Error(`非法页码：${n}（页码从 0 开始）`)
  }
  return renderToPng(
    { cmd: 'render-page', path: absolute, n: pageNumber },
    clampWidth(width, PAGE_WIDTH_DEFAULT),
    RENDER_TIMEOUT_MS,
  )
}

/**
 * 裁剪渲染一个 figure 区域（四周留 6pt，同契约 2.6）。
 * @param {string} pdfPath
 * @param {{page:number, rect:{x0:number,y0:number,x1:number,y1:number}}} figure
 * @param {number} [width=1600]
 * @returns {Promise<{png: Buffer, width: number, height: number}>}
 */
export async function renderFigure(pdfPath, figure, width = FIGURE_WIDTH_DEFAULT) {
  const absolute = resolvePdfPath(pdfPath)
  await ensurePdfFile(absolute)
  if (!figure || typeof figure !== 'object') throw new Error('renderFigure 需要 figure 对象')
  const pageNumber = Number(figure.page)
  if (!Number.isInteger(pageNumber) || pageNumber < 0) {
    throw new Error(`非法 figure.page：${figure.page}（页码从 0 开始）`)
  }
  const rect = normalizeRect(figure.rect)
  if (!rect) throw new Error('Figure 缺少合法的 rect')
  const padded = {
    x0: rect.x0 - FIGURE_PADDING_PT,
    y0: rect.y0 - FIGURE_PADDING_PT,
    x1: rect.x1 + FIGURE_PADDING_PT,
    y1: rect.y1 + FIGURE_PADDING_PT,
  }
  return renderToPng(
    { cmd: 'render-figure', path: absolute, page: pageNumber, rect: padded },
    clampWidth(width, FIGURE_WIDTH_DEFAULT),
    RENDER_TIMEOUT_MS,
  )
}

/**
 * 渲染任意页面区域（内部用；不留边）。
 * @param {string} pdfPath
 * @param {number} page 0 基页码
 * @param {{x0:number,y0:number,x1:number,y1:number}} rect
 * @param {number} [width=1600]
 */
export async function renderRegion(pdfPath, page, rect, width = FIGURE_WIDTH_DEFAULT) {
  const absolute = resolvePdfPath(pdfPath)
  await ensurePdfFile(absolute)
  const pageNumber = Number(page)
  if (!Number.isInteger(pageNumber) || pageNumber < 0) {
    throw new Error(`非法页码：${page}（页码从 0 开始）`)
  }
  const normalized = normalizeRect(rect)
  if (!normalized) throw new Error('缺少合法的 rect')
  return renderToPng(
    { cmd: 'render-figure', path: absolute, page: pageNumber, rect: normalized },
    clampWidth(width, FIGURE_WIDTH_DEFAULT),
    RENDER_TIMEOUT_MS,
  )
}
