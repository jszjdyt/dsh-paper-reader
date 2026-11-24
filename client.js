/**
 * dsh-paper-reader — 浏览器端 UI（Client 半边）
 *
 * 形态：window.__ModuleLoader__.load({ id:'dsh-paper-reader', factory(require){...} })，
 * 只 require('react')，不碰任何 @deepseek-ai Client 包（宿主版本一变就会炸）。
 *
 * 数据面：全部走同源相对路径 /paper-reader/*（见 CONTRACT.md 第 2 节）。
 * 流式：fetch + res.body.getReader() + TextDecoder，手写 SSE 分帧（不依赖 EventSource）。
 *
 * 文件分两层：
 *   1) 纯函数层（本段）：SSE 分帧 / markdown-lite / localStorage 读写 / 选区→行映射……
 *      node 环境（typeof window === 'undefined'）挂到 globalThis.__PR_TEST__，供
 *      test/client-logic.test.mjs 直接 import 测试；不碰 DOM 也不 require react。
 *   2) 浏览器层（factory 内）：React 组件 + 样式 + 槽注册。顶层的
 *      `if (typeof window === 'undefined')` 守卫保证 node 能安全 import 本文件。
 *
 * 约定：所有类名 pr- 前缀；颜色只用 --dsw-alias-* 主题变量（见 CSS 段）；
 * 论文/模型输出一律作为 React 文本节点渲染（绝不注入 HTML）。
 */
;(function () {
  'use strict'

  var NS = 'dsh-paper-reader'
  var API = '/paper-reader'
  var CHAT_MAX_MESSAGES = 40
  /** 讨论历史 localStorage 键前缀：`dsh-paper-reader:chat:<docId>` */
  var CHAT_STORAGE_PREFIX = 'dsh-paper-reader:chat:'

  // ==========================================================================
  // 语言字典：中文为主，英文兜底。可见文案全部经 T()/tf() 取。
  // 占位符统一 `{v}`（由 tf() 替换；宿主 t() 的插值行为不可依赖）。
  // ==========================================================================
  var DICT_ZH = {
    nav: '文献阅读',
    appTitle: '文献阅读助手',
    appSubtitle: '划词翻译 · 点图解释 · 术语讨论 · Paper X-ray',
    openPdf: '打开 PDF',
    opening: '正在打开…',
    uploading: '正在上传…',
    emptyTitle: '打开一篇论文开始阅读',
    emptyHint: '把 PDF 拖到这里，或点击选择文件；也可以粘贴绝对路径。',
    dropHere: '松开即可打开 PDF',
    chooseFile: '选择 PDF 文件',
    pathTitle: '绝对路径',
    pathPlaceholder: '/Users/you/papers/paper.pdf',
    pathOpen: '打开路径',
    recentTitle: '最近打开',
    recentEmpty: '还没有最近打开记录',
    healthOk: '解析服务正常',
    healthBad: '解析服务未就绪',
    engineMissing: '没找到可用的 PDF 解析引擎（PyMuPDF / pdftotext）',
    loading: '加载中…',
    xray: 'X-ray 速览',
    xrayRun: '生成 X-ray',
    xrayRegenerate: '重新生成',
    xrayEmptyTitle: '还没有生成 X-ray',
    xrayEmptyHint: '点这里的按钮或顶部的「X-ray」，自动总结一句话、研究问题、方法、关键发现、术语表和阅读路径。',
    xrayLoading: '正在生成 X-ray…',
    xrayCached: '缓存结果',
    xrayFailed: 'X-ray 生成失败',
    xrayEmptyData: '模型没有返回可展示的字段，可以重新生成一次。',
    tabXray: '速览',
    tabTranslate: '翻译',
    tabExplain: '图解',
    tabChat: '讨论',
    panelHide: '收起右侧栏',
    panelShow: '展开右侧栏',
    prevPage: '上一页',
    nextPage: '下一页',
    pageUnit: '页',
    pageChip: '第 {v} 页',
    pageCountUnit: '{v} 页',
    thumbs: '页面缩略图',
    pageLoading: '正在加载页面…',
    pageFailed: '页面加载失败',
    pageNoText: '本页没有可选中文字（可能是扫描页）',
    imageFailed: '页面图片加载失败',
    retry: '重试',
    close: '关闭',
    copy: '复制',
    copied: '已复制',
    copyFailed: '复制失败（浏览器不允许写剪贴板）',
    errorTitle: '出错了',
    cancel: '取消',
    stop: '停止',
    translateTitle: '划词翻译',
    translateEmpty: '在正文中选中英文句子，再点「翻译」。',
    translateSource: '原文',
    translateResult: '译文',
    translateNotes: '术语',
    translateCopy: '复制译文',
    translateRetry: '重译',
    translateToChat: '加入讨论',
    translating: '正在翻译…',
    translateFailed: '翻译失败',
    translateNoResult: '译文为空，可以重试一次。',
    explainTitle: '图解',
    explainEmpty: '点正文里的虚线图框看图解，或选中一段话点「解释」。',
    explainFigure: '解释',
    explainPassage: '解释选中段落',
    explaining: '正在解释…',
    explainFailed: '解释失败',
    explainToChat: '继续讨论',
    explainRetry: '重新解释',
    figureLabel: '图 {v}',
    passageLabel: '选中段落',
    selTranslate: '翻译',
    selExplain: '解释',
    selDiscuss: '讨论',
    selCopy: '复制',
    chatTitle: '讨论',
    chatEmpty: '就这篇论文提问吧：方法是什么？结论的局限在哪？能复现吗？',
    chatPlaceholder: '输入问题，Enter 发送，Shift+Enter 换行',
    chatSend: '发送',
    chatStop: '停止',
    chatClear: '清空',
    chatContext: '上下文',
    ctxText: '选中',
    ctxTerm: '术语',
    ctxPage: '页码',
    ctxFigure: '图',
    ctxClear: '移除',
    ctxPageAdd: '加入当前页',
    chatThinking: '正在回答…',
    chatFailed: '回答失败',
    chatStopped: '已停止',
    chatRetry: '重试',
    you: '你',
    assistant: 'AI',
    xrayOneLiner: '一句话',
    xrayTldr: '速览',
    xrayQuestion: '研究问题',
    xrayWhy: '为什么重要',
    xrayApproach: '方法',
    xrayFindings: '关键发现',
    xrayFigures: '图注导航',
    xrayTerms: '术语',
    xrayLimitations: '局限',
    xrayOpenQuestions: '开放问题',
    xrayReadingPath: '阅读路径',
    xrayEvidence: '证据',
    jump: '跳转',
    termPrompt: '解释术语「{v}」',
    openFailed: '打开失败',
    uploadFailed: '上传失败',
    notPdf: '请选择 PDF 文件',
    emptyPath: '请先输入 PDF 的绝对路径',
    noTextSelected: '请先选中文字',
    crashTitle: '阅读器显示异常',
    crashHint: '界面渲染出错，点「重试」可以恢复；论文和对话记录不受影响。',
    healthRetry: '重试',
    streamLabel: '实时输出',
    emptyDocData: '返回的文档数据为空',
    missingDocId: '返回的文档缺少 docId',
    noPages: '这篇 PDF 没有可用页面',
    requestRejected: '请求被拒绝',
    noStream: '当前浏览器不支持流式响应',
  }

  var DICT_EN = {
    nav: 'Paper Reader',
    appTitle: 'Paper Reader',
    appSubtitle: 'Select to translate · click figures to explain · discuss terms · Paper X-ray',
    openPdf: 'Open PDF',
    opening: 'Opening…',
    uploading: 'Uploading…',
    emptyTitle: 'Open a paper to start reading',
    emptyHint: 'Drop a PDF here, click to choose a file, or paste an absolute path.',
    dropHere: 'Release to open the PDF',
    chooseFile: 'Choose PDF',
    pathTitle: 'Absolute path',
    pathPlaceholder: '/Users/you/papers/paper.pdf',
    pathOpen: 'Open path',
    recentTitle: 'Recently opened',
    recentEmpty: 'No recent papers yet',
    healthOk: 'Parsing service ready',
    healthBad: 'Parsing service not ready',
    engineMissing: 'No PDF parsing engine found (PyMuPDF / pdftotext)',
    loading: 'Loading…',
    xray: 'X-ray',
    xrayRun: 'Generate X-ray',
    xrayRegenerate: 'Regenerate',
    xrayEmptyTitle: 'No X-ray yet',
    xrayEmptyHint: 'Click here or the X-ray button in the top bar to summarize the paper: one-liner, research question, approach, key findings, terms, and a reading path.',
    xrayLoading: 'Generating X-ray…',
    xrayCached: 'cached',
    xrayFailed: 'X-ray failed',
    xrayEmptyData: 'The model returned nothing displayable. Try regenerating.',
    tabXray: 'Overview',
    tabTranslate: 'Translate',
    tabExplain: 'Explain',
    tabChat: 'Discuss',
    panelHide: 'Hide side panel',
    panelShow: 'Show side panel',
    prevPage: 'Previous page',
    nextPage: 'Next page',
    pageUnit: 'p.',
    pageChip: 'Page {v}',
    pageCountUnit: '{v} pages',
    thumbs: 'Page thumbnails',
    pageLoading: 'Loading page…',
    pageFailed: 'Failed to load page',
    pageNoText: 'No selectable text on this page (scanned page?)',
    imageFailed: 'Failed to load page image',
    retry: 'Retry',
    close: 'Close',
    copy: 'Copy',
    copied: 'Copied',
    copyFailed: 'Copy failed (clipboard unavailable)',
    errorTitle: 'Something went wrong',
    cancel: 'Cancel',
    stop: 'Stop',
    translateTitle: 'Translate selection',
    translateEmpty: 'Select an English sentence in the paper, then click Translate.',
    translateSource: 'Source',
    translateResult: 'Translation',
    translateNotes: 'Terms',
    translateCopy: 'Copy translation',
    translateRetry: 'Translate again',
    translateToChat: 'Discuss it',
    translating: 'Translating…',
    translateFailed: 'Translation failed',
    translateNoResult: 'Translation is empty — try again.',
    explainTitle: 'Explain',
    explainEmpty: 'Click a dashed figure box, or select a passage and click Explain.',
    explainFigure: 'Explain',
    explainPassage: 'Explain passage',
    explaining: 'Explaining…',
    explainFailed: 'Explanation failed',
    explainToChat: 'Continue in chat',
    explainRetry: 'Explain again',
    figureLabel: 'Fig. {v}',
    passageLabel: 'Selected passage',
    selTranslate: 'Translate',
    selExplain: 'Explain',
    selDiscuss: 'Discuss',
    selCopy: 'Copy',
    chatTitle: 'Discuss',
    chatEmpty: 'Ask about this paper: what is the method? What are the limitations? Is it reproducible?',
    chatPlaceholder: 'Type a question. Enter to send, Shift+Enter for a new line',
    chatSend: 'Send',
    chatStop: 'Stop',
    chatClear: 'Clear',
    chatContext: 'Context',
    ctxText: 'selection',
    ctxTerm: 'term',
    ctxPage: 'page',
    ctxFigure: 'figure',
    ctxClear: 'Remove',
    ctxPageAdd: 'Add current page',
    chatThinking: 'Thinking…',
    chatFailed: 'Reply failed',
    chatStopped: 'Stopped',
    chatRetry: 'Retry',
    you: 'You',
    assistant: 'AI',
    xrayOneLiner: 'One-liner',
    xrayTldr: 'TL;DR',
    xrayQuestion: 'Research question',
    xrayWhy: 'Why it matters',
    xrayApproach: 'Approach',
    xrayFindings: 'Key findings',
    xrayFigures: 'Figures',
    xrayTerms: 'Terms',
    xrayLimitations: 'Limitations',
    xrayOpenQuestions: 'Open questions',
    xrayReadingPath: 'Reading path',
    xrayEvidence: 'Evidence',
    jump: 'Jump',
    termPrompt: 'Explain the term "{v}"',
    openFailed: 'Failed to open',
    uploadFailed: 'Upload failed',
    notPdf: 'Please choose a PDF file',
    emptyPath: 'Enter the absolute path of a PDF first',
    noTextSelected: 'Select some text first',
    crashTitle: 'Paper Reader crashed',
    crashHint: 'A rendering error occurred. Retry restores the view; papers and chat history are unaffected.',
    healthRetry: 'Retry',
    streamLabel: 'streaming',
    emptyDocData: 'The document payload is empty',
    missingDocId: 'The document payload has no docId',
    noPages: 'This PDF has no usable pages',
    requestRejected: 'Request rejected',
    noStream: 'This browser does not support streaming responses',
  }

  // ==========================================================================
  // 纯函数层（node 可测）
  // ==========================================================================

  function clamp(value, min, max) {
    var number = Number(value)
    if (!Number.isFinite(number)) return min
    return Math.min(max, Math.max(min, number))
  }

  /**
   * HTML 转义。UI 渲染不用它（React 文本节点天然安全），保留给标题/属性等
   * 需要字符串拼装的边界场景，同时作为「不可信输入不会被当 HTML」的兜底工具。
   */
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  /** 归一化为可安全渲染的纯文本：统一换行、去掉控制字符、可选截断。 */
  function plainText(value, maxLen) {
    var raw = String(value == null ? '' : value).replace(/\r\n?/g, '\n')
    var out = ''
    for (var character of raw) {
      var code = character.codePointAt(0)
      if (code === 9 || code === 10 || (code >= 32 && code !== 127)) out += character
    }
    if (Number.isFinite(maxLen) && maxLen > 0 && out.length > maxLen) {
      out = out.slice(0, Math.floor(maxLen)) + '…'
    }
    return out
  }

  /**
   * 极简 markdown 行内解析：**粗**、*斜*、`code`、[文字](http(s)://…)。
   * 只产出 token 数组，由 React 生成元素；HTML 原样留在 text token 里，不会被解释。
   */
  function parseInlineMarkdown(text) {
    var source = String(text == null ? '' : text)
    var pattern = /(\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*|_([^_\n]+)_|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\))/g
    var tokens = []
    var last = 0
    var match
    while ((match = pattern.exec(source)) !== null) {
      if (match.index > last) tokens.push({ type: 'text', text: source.slice(last, match.index) })
      if (match[2] !== undefined) tokens.push({ type: 'strong', text: match[2] })
      else if (match[3] !== undefined) tokens.push({ type: 'strong', text: match[3] })
      else if (match[4] !== undefined) tokens.push({ type: 'em', text: match[4] })
      else if (match[5] !== undefined) tokens.push({ type: 'em', text: match[5] })
      else if (match[6] !== undefined) tokens.push({ type: 'code', text: match[6] })
      else if (match[7] !== undefined) {
        var href = String(match[8] || '')
        tokens.push({ type: 'link', text: match[7], href: /^https?:\/\//i.test(href) ? href : '' })
      }
      last = match.index + match[0].length
    }
    if (last < source.length) tokens.push({ type: 'text', text: source.slice(last) })
    return tokens
  }

  /**
   * markdown-lite 分块：标题 / 段落 / 无序列表 / 有序列表 / 引用 / 代码块 / 分割线。
   * 返回结构数组，UI 用 React 元素渲染（绝不拼 HTML 字符串）。
   */
  function parseMarkdownLite(text) {
    var source = String(text == null ? '' : text).replace(/\r\n?/g, '\n')
    var lines = source.split('\n')
    var blocks = []
    var paragraph = []
    var index = 0

    function flushParagraph() {
      if (!paragraph.length) return
      blocks.push({ type: 'p', text: paragraph.join(' ') })
      paragraph = []
    }

    while (index < lines.length) {
      var line = lines[index]
      var trimmed = line.trim()
      if (!trimmed) { flushParagraph(); index += 1; continue }

      var fence = /^```([\w+-]*)\s*$/.exec(trimmed)
      if (fence) {
        flushParagraph()
        var language = fence[1] || ''
        var codeLines = []
        index += 1
        while (index < lines.length && !/^```\s*$/.test(lines[index].trim())) {
          codeLines.push(lines[index])
          index += 1
        }
        if (index < lines.length) index += 1
        blocks.push({ type: 'code', lang: language, text: codeLines.join('\n') })
        continue
      }

      var heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
      if (heading) {
        flushParagraph()
        blocks.push({ type: 'h', level: heading[1].length, text: heading[2].trim() })
        index += 1
        continue
      }

      if (/^>\s?/.test(trimmed)) {
        flushParagraph()
        var quoteLines = []
        while (index < lines.length && /^>\s?/.test(lines[index].trim())) {
          quoteLines.push(lines[index].trim().replace(/^>\s?/, ''))
          index += 1
        }
        blocks.push({ type: 'quote', text: quoteLines.join(' ') })
        continue
      }

      var unordered = /^[-*+]\s+(.*)$/.exec(trimmed)
      var ordered = /^(\d+)[.)]\s+(.*)$/.exec(trimmed)
      if (unordered || ordered) {
        flushParagraph()
        var orderedList = !!ordered
        var items = []
        while (index < lines.length) {
          var itemText = lines[index].trim()
          var nextUnordered = /^[-*+]\s+(.*)$/.exec(itemText)
          var nextOrdered = /^(\d+)[.)]\s+(.*)$/.exec(itemText)
          if (nextOrdered) items.push(nextOrdered[2].trim())
          else if (nextUnordered) items.push(nextUnordered[1].trim())
          else break
          index += 1
        }
        blocks.push({ type: orderedList ? 'ol' : 'ul', items: items })
        continue
      }

      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        flushParagraph()
        blocks.push({ type: 'hr' })
        index += 1
        continue
      }

      paragraph.push(trimmed)
      index += 1
    }
    flushParagraph()
    return blocks
  }

  /** 单帧 SSE 解析：只认 data 行；多行 data 用 \n 连接；`: comment` 忽略。 */
  function parseSseFrame(frameText) {
    var text = String(frameText == null ? '' : frameText)
    if (!text) return null
    var lines = text.split(/\r\n|\r|\n/)
    var dataLines = []
    for (var lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      var line = lines[lineIndex]
      if (!line || line.charAt(0) === ':') continue
      var colon = line.indexOf(':')
      var field = colon < 0 ? line : line.slice(0, colon)
      if (field !== 'data') continue
      var value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.charAt(0) === ' ') value = value.slice(1)
      dataLines.push(value)
    }
    if (!dataLines.length) return null
    var payload = dataLines.join('\n')
    if (!payload.trim()) return null
    if (payload.trim() === '[DONE]') return { type: 'done' }
    var parsed
    try {
      parsed = JSON.parse(payload)
    } catch (error) {
      return { type: 'error', message: '无法解析流式数据帧', raw: plainText(payload, 200) }
    }
    if (!parsed || typeof parsed !== 'object') return { type: 'message', payload: parsed }
    if (typeof parsed.type === 'string' && parsed.type) return parsed
    return { type: 'message', payload: parsed }
  }

  /**
   * 增量 SSE 分帧器：push() 喂 chunk（可能把一帧劈成两半），返回本次凑齐的事件数组；
   * 流结束时再 flush() 一次，把没有空行结尾的残帧也解析掉。
   */
  function createSseParser() {
    var buffer = ''
    var boundaryPattern = /(?:\r\n|\r|\n){2}/

    function drain(flushTail) {
      var events = []
      for (;;) {
        var match = boundaryPattern.exec(buffer)
        if (!match) break
        var frameText = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        if (!frameText.trim()) continue
        var event = parseSseFrame(frameText)
        if (event) events.push(event)
      }
      if (flushTail && buffer.trim()) {
        var tailEvent = parseSseFrame(buffer)
        buffer = ''
        if (tailEvent) events.push(tailEvent)
      }
      return events
    }

    return {
      push: function (chunk) {
        buffer += String(chunk == null ? '' : chunk)
        return drain(false)
      },
      flush: function () {
        return drain(true)
      },
      get buffer() {
        return buffer
      },
    }
  }

  /** 用宿主 locale 服务造一个 t()：取不到时回落中文词典，保证不出现裸 key。 */
  function createTranslator(locale) {
    var bound = null
    try {
      if (locale && typeof locale.bind === 'function') bound = locale.bind(NS)
    } catch (error) {
      bound = null
    }
    return function translate(key) {
      if (typeof bound === 'function') {
        try {
          var value = bound(key)
          if (typeof value === 'string' && value && value !== key) return value
        } catch (error) {
          /* 宿主 locale 不可用时静默回落 */
        }
      }
      var fallback = DICT_ZH[key]
      return typeof fallback === 'string' ? fallback : String(key)
    }
  }

  /** 模板取词：字典里用 `{v}` 占位，避免依赖宿主 t() 的插值实现。 */
  function tf(translate, key, value) {
    var raw = typeof translate === 'function' ? translate(key) : ''
    var template = typeof raw === 'string' && raw && raw !== key ? raw : (DICT_ZH[key] || '')
    return String(template).replace(/\{v\}/g, value == null ? '' : String(value))
  }

  function chatStorageKey(docId) {
    return CHAT_STORAGE_PREFIX + String(docId == null ? '' : docId)
  }

  /** 历史消息归一化：只留 user/assistant 的非空纯文本，保留最后 max 条。 */
  function normalizeChatMessages(messages, max) {
    var limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : CHAT_MAX_MESSAGES
    if (!Array.isArray(messages)) return []
    var output = []
    for (var index = 0; index < messages.length; index++) {
      var message = messages[index]
      if (!message || typeof message !== 'object') continue
      var role = message.role === 'user' || message.role === 'assistant' ? message.role : ''
      if (!role) continue
      var content = typeof message.content === 'string' ? message.content : ''
      if (!content.trim()) continue
      output.push({ role: role, content: content })
    }
    return output.slice(-limit)
  }

  function trimChatHistory(messages, max) {
    return normalizeChatMessages(messages, max)
  }

  /** 读 localStorage 里的讨论历史。任何异常（坏 JSON / 隐私模式 / 配额）都返回 []。 */
  function readChatHistory(storage, docId) {
    if (!storage || typeof storage.getItem !== 'function' || !docId) return []
    try {
      var raw = storage.getItem(chatStorageKey(docId))
      if (!raw) return []
      var parsed = JSON.parse(raw)
      var list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.messages) ? parsed.messages : [])
      return normalizeChatMessages(list)
    } catch (error) {
      return []
    }
  }

  /** 写 localStorage 里的讨论历史（裁剪到 40 条）。失败返回 false，不抛出。 */
  function writeChatHistory(storage, docId, messages) {
    if (!storage || typeof storage.setItem !== 'function' || !docId) return false
    try {
      storage.setItem(chatStorageKey(docId), JSON.stringify(normalizeChatMessages(messages)))
      return true
    } catch (error) {
      return false
    }
  }

  /** 给图片 URL 追加/覆盖 `w` 参数（page-image / figure-image 都支持）。 */
  function withWidth(url, width) {
    var raw = String(url == null ? '' : url)
    if (!raw) return raw
    var size = Math.floor(Number(width) || 0)
    if (!(size > 0)) return raw
    if (/[?&]w=\d+/.test(raw)) return raw.replace(/([?&])w=\d+/, '$1w=' + size)
    return raw + (raw.indexOf('?') >= 0 ? '&' : '?') + 'w=' + size
  }

  /** PDF 坐标（point）→ 与 rect 相交的行下标数组（选区→行映射）。 */
  function linesIntersecting(lines, rect) {
    var output = []
    if (!Array.isArray(lines) || !rect) return output
    var left = Number(rect.x0)
    var top = Number(rect.y0)
    var right = Number(rect.x1)
    var bottom = Number(rect.y1)
    if (![left, top, right, bottom].every(Number.isFinite)) return output
    var minX = Math.min(left, right)
    var maxX = Math.max(left, right)
    var minY = Math.min(top, bottom)
    var maxY = Math.max(top, bottom)
    for (var index = 0; index < lines.length; index++) {
      var line = lines[index]
      if (!line) continue
      var x0 = Number(line.x0)
      var y0 = Number(line.y0)
      var x1 = Number(line.x1)
      var y1 = Number(line.y1)
      if (![x0, y0, x1, y1].every(Number.isFinite)) continue
      var overlapY = Math.min(maxY, y1) - Math.max(minY, y0)
      var overlapX = Math.min(maxX, x1) - Math.max(minX, x0)
      if (overlapY > 0 && overlapX > 0) output.push(index)
    }
    return output
  }

  /** 点命中哪一行（PDF 坐标）：命中返回下标，否则返回纵向最近的一行。 */
  function hitTestLine(lines, x, y) {
    if (!Array.isArray(lines)) return -1
    var pointX = Number(x)
    var pointY = Number(y)
    if (!Number.isFinite(pointX) || !Number.isFinite(pointY)) return -1
    var nearest = -1
    var nearestDistance = Infinity
    for (var index = 0; index < lines.length; index++) {
      var line = lines[index]
      if (!line) continue
      var x0 = Number(line.x0)
      var y0 = Number(line.y0)
      var x1 = Number(line.x1)
      var y1 = Number(line.y1)
      if (![x0, y0, x1, y1].every(Number.isFinite)) continue
      if (pointY >= y0 - 1 && pointY <= y1 + 1 && pointX >= x0 - 1 && pointX <= x1 + 1) return index
      var distance = Math.abs(pointY - (y0 + y1) / 2)
      if (distance < nearestDistance) {
        nearestDistance = distance
        nearest = index
      }
    }
    return nearest
  }

  /** 双击取词兜底：按横向比例找到 word（原生 selection 为空时用）。 */
  function wordAtRatio(text, ratio) {
    var source = String(text == null ? '' : text)
    if (!source || !Number.isFinite(ratio)) return ''
    var chars = Array.from(source)
    var index = Math.floor(clamp(ratio, 0, 0.9999) * chars.length)
    if (index >= chars.length) index = chars.length - 1
    function isWordChar(character) {
      return /[A-Za-z0-9_'’\-]/.test(character)
    }
    if (!isWordChar(chars[index])) {
      var right = index
      while (right < chars.length && !isWordChar(chars[right])) right += 1
      if (right >= chars.length) {
        var left = index
        while (left >= 0 && !isWordChar(chars[left])) left -= 1
        if (left < 0) return ''
        index = left
      } else {
        index = right
      }
    }
    var start = index
    while (start > 0 && isWordChar(chars[start - 1])) start -= 1
    var end = index + 1
    while (end < chars.length && isWordChar(chars[end])) end += 1
    return chars.slice(start, end).join('').replace(/^[-'’]+|[-'’]+$/g, '')
  }

  /** 浮动工具条定位：优先选区上方，放不下放下方，水平/垂直都夹在视口内。 */
  function chooseBarPosition(rect, viewport, bar) {
    var viewportWidth = viewport && Number.isFinite(viewport.width) ? viewport.width : 0
    var viewportHeight = viewport && Number.isFinite(viewport.height) ? viewport.height : 0
    var barWidth = bar && Number.isFinite(bar.width) ? bar.width : 220
    var barHeight = bar && Number.isFinite(bar.height) ? bar.height : 36
    var selectionRect = rect || {}
    var left = Number.isFinite(selectionRect.left) ? selectionRect.left : 0
    var top = Number.isFinite(selectionRect.top) ? selectionRect.top : 0
    var width = Number.isFinite(selectionRect.width) ? selectionRect.width : 0
    var height = Number.isFinite(selectionRect.height) ? selectionRect.height : 0
    var margin = 8
    var x = clamp(left + width / 2 - barWidth / 2, margin, Math.max(margin, viewportWidth - barWidth - margin))
    var placement = 'above'
    var y = top - barHeight - margin
    if (y < margin) {
      placement = 'below'
      y = top + height + margin
    }
    if (viewportHeight > 0) y = clamp(y, margin, Math.max(margin, viewportHeight - barHeight - margin))
    return { left: x, top: y, placement: placement }
  }

  /** 统一把 Error/fetch 异常变成面板里可读的一行文字。 */
  function formatError(error) {
    if (!error) return ''
    if (typeof error === 'string') return plainText(error, 600)
    var message = error.message ? String(error.message) : String(error)
    return plainText(message, 600)
  }

  function formatTime(value) {
    var timestamp = Number(value)
    if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
    var date = new Date(timestamp)
    if (Number.isNaN(date.getTime())) return ''
    function pad(number) {
      return number < 10 ? '0' + number : String(number)
    }
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
      ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
  }

  function isPdfFile(file) {
    if (!file) return false
    var name = typeof file.name === 'string' ? file.name : ''
    var type = typeof file.type === 'string' ? file.type : ''
    return /\.pdf$/i.test(name) || type === 'application/pdf'
  }

  /**
   * 纯函数测试出口。node 环境（typeof window === 'undefined'）挂到 globalThis.__PR_TEST__；
   * 浏览器里也会挂进 factory 返回的 __test__，便于宿主侧排查。
   */
  var PR_TEST = {
    NS: NS,
    API: API,
    CHAT_MAX_MESSAGES: CHAT_MAX_MESSAGES,
    DICT_ZH: DICT_ZH,
    clamp: clamp,
    escapeHtml: escapeHtml,
    plainText: plainText,
    parseInlineMarkdown: parseInlineMarkdown,
    parseMarkdownLite: parseMarkdownLite,
    parseSseFrame: parseSseFrame,
    createSseParser: createSseParser,
    createTranslator: createTranslator,
    tf: tf,
    chatStorageKey: chatStorageKey,
    normalizeChatMessages: normalizeChatMessages,
    trimChatHistory: trimChatHistory,
    readChatHistory: readChatHistory,
    writeChatHistory: writeChatHistory,
    withWidth: withWidth,
    linesIntersecting: linesIntersecting,
    hitTestLine: hitTestLine,
    wordAtRatio: wordAtRatio,
    chooseBarPosition: chooseBarPosition,
    formatError: formatError,
    formatTime: formatTime,
    isPdfFile: isPdfFile,
  }

  // ==========================================================================
  // 浏览器层：整个 factory 只在宿主物化模块时执行；node 下永远不会被调用。
  // ==========================================================================

  function factory(require) {
    var React = require('react')

    /** React.createElement 简写（不写 JSX，避免宿主构建链依赖）。 */
    function h(type, props) {
      var children = Array.prototype.slice.call(arguments, 2)
      return React.createElement.apply(React, [type, props].concat(children))
    }

    function Fragment(props) {
      return props.children
    }

    // t()：apply() 里用宿主 locale 服务重新绑定；默认回落中文词典。
    var T = function (key) {
      var fallback = DICT_ZH[key]
      return typeof fallback === 'string' ? fallback : String(key)
    }

    function warnPlugin(message, error) {
      try {
        console.warn('[dsh-paper-reader] ' + message, error || '')
      } catch (ignored) {
        /* console 不可用就算了 */
      }
    }

    // ==========================================================================
    // 样式：一个 CSS 字符串，由 <style> 渲染在组件内部（生命周期跟随组件）。
    // 颜色只用 --dsw-alias-* 主题变量，派生色统一走 color-mix，深/浅色自适应。
    // 所有类名 pr- 前缀，避免和宿主/其它插件撞车。
    // ==========================================================================
    var CSS = [
      '.pr-root{display:flex;flex-direction:column;height:100%;min-height:72vh;overflow:hidden;position:relative;isolation:isolate;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border-radius:12px;font-size:13px;line-height:1.55}',
      '.pr-root *,.pr-root *::before,.pr-root *::after{box-sizing:border-box}',

      // 顶栏
      '.pr-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap;flex:none;min-height:48px;padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}',
      '.pr-top-main{display:flex;align-items:center;gap:10px;min-width:0;flex:1 1 220px}',
      '.pr-doc-titles{display:flex;flex-direction:column;gap:1px;min-width:0}',
      '.pr-doc-title{font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:44vw}',
      '.pr-doc-meta{font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:52vw}',
      '.pr-top-actions{display:flex;align-items:center;gap:6px;flex:none;margin-left:auto}',
      '.pr-pager{display:flex;align-items:center;gap:4px;flex:none;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pr-page-input{width:50px;height:26px;text-align:center;font:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;outline:none}',
      '.pr-page-input:focus{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,var(--dsw-alias-border-l1))}',
      '.pr-page-total{min-width:26px;text-align:left}',

      // 按钮
      '.pr-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap;transition:border-color .12s ease,background .12s ease,opacity .12s ease}',
      '.pr-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-overlay)}',
      '.pr-btn:disabled{opacity:.45;cursor:default}',
      '.pr-btn.pr-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}',
      '.pr-btn.pr-primary:hover:not(:disabled){opacity:.88}',
      '.pr-btn.pr-sm{height:24px;padding:0 8px;font-size:11.5px;border-radius:6px}',
      '.pr-btn.pr-icon{width:28px;padding:0;font-size:14px}',
      '.pr-btn.pr-on{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-brand-primary)}',

      // 主体三栏
      '.pr-body{display:flex;flex:1 1 auto;min-height:0;overflow:hidden}',
      '.pr-rail{width:88px;flex:none;display:flex;flex-direction:column;gap:8px;padding:8px 6px;overflow-x:hidden;overflow-y:auto;border-right:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}',
      '.pr-thumb{position:relative;display:block;flex:none;width:100%;padding:0;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;overflow:hidden;background:var(--dsw-alias-bg-base);cursor:pointer;transition:border-color .12s ease,box-shadow .12s ease}',
      '.pr-thumb img{display:block;width:100%;height:auto;background:var(--dsw-alias-bg-layer-2)}',
      '.pr-thumb:hover{border-color:var(--dsw-alias-border-l2)}',
      '.pr-thumb.pr-on{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 30%,transparent)}',
      '.pr-thumb-num{position:absolute;right:0;bottom:0;padding:0 4px;border-radius:4px 0 0 0;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font-size:9px;line-height:14px}',

      // 阅读区
      '.pr-main{display:flex;flex:1 1 auto;justify-content:center;align-items:flex-start;min-width:0;min-height:0;overflow:auto;padding:16px;background:var(--dsw-alias-bg-base)}',
      '.pr-main-error{width:100%;max-width:520px;margin-top:24px}',
      '.pr-no-text{position:absolute;left:8px;bottom:8px;max-width:calc(100% - 16px);padding:4px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.pr-paper{position:relative;flex:none;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:4px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 2px 14px color-mix(in srgb,var(--dsw-alias-label-primary) 10%,transparent)}',
      '.pr-paper-img{display:block;width:100%;height:auto;user-select:none}',
      '.pr-paper-loading,.pr-paper-error{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:16px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 88%,transparent);color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.pr-lines{position:absolute;inset:0;overflow:hidden}',
      '.pr-line{position:absolute;color:transparent;user-select:text;white-space:pre;width:max-content;overflow:hidden;transform-origin:0 0;cursor:text;border-radius:2px}',
      '.pr-line:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 5%,transparent)}',
      '.pr-line.pr-line-on{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent)}',
      '.pr-line::selection{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 36%,transparent);color:transparent}',
      '.pr-figbox{position:absolute;border:1px dashed color-mix(in srgb,var(--dsw-alias-brand-primary) 55%,transparent);border-radius:3px;cursor:pointer;transition:background .12s ease}',
      '.pr-figbox:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,transparent)}',
      '.pr-figchip{position:absolute;left:2px;top:2px;max-width:calc(100% - 4px);height:20px;padding:0 7px;border-radius:5px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 35%,var(--dsw-alias-border-l1));background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font-size:10px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',

      // 浮动工具条
      '.pr-floatbar{position:fixed;z-index:1100;display:flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-overlay);box-shadow:0 8px 24px color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent)}',
      '.pr-linebar{position:absolute;z-index:6;display:flex;align-items:center;gap:2px;padding:2px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-overlay);box-shadow:0 4px 14px color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent)}',

      // 空态
      '.pr-empty{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;justify-content:center;padding:28px 20px 36px;background:var(--dsw-alias-bg-base)}',
      '.pr-empty-inner{width:100%;max-width:620px;display:flex;flex-direction:column;gap:14px}',
      '.pr-drop{display:flex;flex-direction:column;align-items:center;gap:8px;padding:28px 20px;border:1.5px dashed var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-1);text-align:center;cursor:pointer;transition:border-color .12s ease,background .12s ease}',
      '.pr-drop:hover,.pr-drop.pr-drop-on{border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,var(--dsw-alias-bg-layer-1))}',
      '.pr-drop-icon{color:var(--dsw-alias-label-secondary)}',
      '.pr-drop-title{font-size:15px;font-weight:600}',
      '.pr-drop-hint{font-size:12px;color:var(--dsw-alias-label-secondary);max-width:400px}',
      '.pr-path-form{display:flex;gap:8px}',
      '.pr-input{flex:1 1 auto;min-width:0;height:30px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;outline:none}',
      '.pr-input:focus{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,var(--dsw-alias-border-l1))}',
      '.pr-section{display:flex;flex-direction:column;gap:6px}',
      '.pr-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.pr-recent{display:flex;flex-direction:column;gap:4px}',
      '.pr-recent-item{display:flex;flex-direction:column;gap:2px;width:100%;padding:7px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer}',
      '.pr-recent-item:hover{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}',
      '.pr-recent-title{font-size:12.5px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.pr-recent-meta{font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.pr-recent-empty{font-size:12px;color:var(--dsw-alias-label-secondary);padding:6px 2px}',
      '.pr-health{display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.pr-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary)}',
      '.pr-dot.pr-dot-ok{background:var(--dsw-alias-state-success-primary)}',
      '.pr-dot.pr-dot-bad{background:var(--dsw-alias-state-error-primary)}',

      // 右侧检查器
      '.pr-inspector{display:flex;flex-direction:column;flex:0 0 400px;width:400px;min-width:300px;min-height:0;border-left:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}',
      '.pr-tabs{display:flex;gap:2px;flex:none;padding:6px 8px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.pr-tab{display:flex;align-items:center;justify-content:center;gap:5px;flex:1 1 0;min-width:0;height:30px;padding:0 4px;border:none;border-bottom:2px solid transparent;border-radius:6px 6px 0 0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;transition:color .12s ease,background .12s ease}',
      '.pr-tab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}',
      '.pr-tab.pr-tab-on{color:var(--dsw-alias-brand-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}',
      '.pr-pane{display:flex;flex:1 1 auto;flex-direction:column;gap:10px;min-height:0;padding:10px 12px 16px;overflow-y:auto}',
      '.pr-pane-inner{display:flex;flex-direction:column;gap:10px;min-height:0}',
      '.pr-stack{display:flex;flex-direction:column;gap:8px}',
      '.pr-block{display:flex;flex-direction:column;gap:3px}',
      '.pr-card{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base)}',
      '.pr-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.pr-card-h{font-size:11px;font-weight:600;letter-spacing:.03em;color:var(--dsw-alias-label-secondary)}',
      '.pr-h1{font-size:15px;font-weight:600;line-height:1.4}',
      '.pr-h2{font-size:13px;font-weight:600}',
      '.pr-muted{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pr-p{font-size:12.5px;white-space:pre-wrap;word-break:break-word}',
      '.pr-quote-text{font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary);border-left:2px solid var(--dsw-alias-border-l2);padding-left:8px;max-height:220px;overflow:auto}',
      '.pr-translation{font-size:13px;line-height:1.7;white-space:pre-wrap;word-break:break-word}',
      '.pr-ul{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px}',
      '.pr-ul li{font-size:12.5px}',
      '.pr-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.pr-chip-row{display:flex;flex-wrap:wrap;gap:6px}',
      '.pr-chip{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;line-height:1.6;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.pr-chip:hover{border-color:var(--dsw-alias-border-l2)}',
      '.pr-chip.pr-chip-term{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 30%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-brand-primary) 8%,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-brand-primary)}',
      '.pr-chip.pr-chip-x{cursor:default}',
      '.pr-badge{display:inline-flex;align-items:center;height:19px;padding:0 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:10.5px;line-height:1;cursor:pointer;white-space:nowrap}',
      '.pr-badge:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}',
      '.pr-note{display:flex;flex-direction:column;gap:2px;padding:7px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2)}',
      '.pr-note-head{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap}',
      '.pr-note-term{font-weight:600;font-size:12.5px}',
      '.pr-note-zh{font-size:12px;color:var(--dsw-alias-brand-primary)}',
      '.pr-note-body{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word}',
      '.pr-fig-wrap{display:flex;flex-direction:column;gap:5px;padding:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base)}',
      '.pr-fig-img{display:block;width:100%;height:auto;border-radius:5px;background:var(--dsw-alias-bg-layer-2)}',
      '.pr-fig-cap{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.5;word-break:break-word}',

      // 状态 / 错误 / 加载
      '.pr-status{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pr-status-text{min-width:0;word-break:break-word}',
      '.pr-spinner{display:inline-block;width:12px;height:12px;flex:none;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);border-radius:50%;animation:pr-spin .8s linear infinite}',
      '@keyframes pr-spin{to{transform:rotate(360deg)}}',
      '.pr-skeleton{display:flex;flex-direction:column;gap:8px}',
      '.pr-skeleton-line{height:10px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);animation:pr-pulse 1.2s ease-in-out infinite}',
      '@keyframes pr-pulse{0%,100%{opacity:1}50%{opacity:.45}}',
      '.pr-err{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary)}',
      '.pr-err-title{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--dsw-alias-state-error-primary)}',
      '.pr-err-msg{font-size:12px;white-space:pre-wrap;word-break:break-word}',

      // 讨论
      '.pr-chat{display:flex;flex:1 1 auto;flex-direction:column;min-height:0;gap:8px}',
      '.pr-chat-list{display:flex;flex:1 1 auto;flex-direction:column;gap:8px;min-height:0;overflow-y:auto;padding-right:2px}',
      '.pr-chat-empty{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);padding:10px;border:1px dashed var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base)}',
      '.pr-msg{display:flex;flex-direction:column;gap:2px;max-width:100%}',
      '.pr-msg.pr-msg-user{align-items:flex-end}',
      '.pr-msg-role{font-size:10px;color:var(--dsw-alias-label-secondary)}',
      '.pr-msg-bubble{max-width:100%;padding:6px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;font-size:12.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word;background:var(--dsw-alias-bg-layer-2)}',
      '.pr-msg.pr-msg-user .pr-msg-bubble{max-width:92%;border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 25%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,var(--dsw-alias-bg-layer-1));border-radius:10px 10px 2px 10px}',
      '.pr-msg.pr-msg-ai .pr-msg-bubble{border-radius:10px 10px 10px 2px}',
      '.pr-composer{display:flex;flex:none;flex-direction:column;gap:6px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.pr-textarea{width:100%;min-height:62px;max-height:180px;padding:7px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;line-height:1.5;resize:vertical;outline:none}',
      '.pr-textarea:focus{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,var(--dsw-alias-border-l1))}',
      '.pr-focus-row{display:flex;align-items:center;flex-wrap:wrap;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary);min-height:20px}',
      '.pr-focus-label{flex:none}',
      '.pr-composer-actions{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.pr-hint{font-size:11px;color:var(--dsw-alias-label-secondary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',

      // markdown-lite
      '.pr-md{display:flex;flex-direction:column;gap:6px;font-size:12.5px;line-height:1.65}',
      '.pr-md-h{font-size:13px;font-weight:600}',
      '.pr-md-p{white-space:pre-wrap;word-break:break-word}',
      '.pr-md-ul,.pr-md-ol{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:3px}',
      '.pr-md-code{margin:0;padding:7px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;overflow-x:auto;white-space:pre}',
      '.pr-md-inline{padding:0 4px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}',
      '.pr-md-quote{padding-left:8px;border-left:2px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
      '.pr-md-hr{height:1px;background:var(--dsw-alias-border-l1)}',
      '.pr-md-a{color:var(--dsw-alias-brand-primary);text-decoration:underline;text-underline-offset:2px;word-break:break-all}',

      // toast / 崩溃兜底
      '.pr-toast{position:fixed;left:50%;bottom:24px;z-index:1200;transform:translateX(-50%);max-width:80vw;padding:6px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font-size:12px;box-shadow:0 8px 24px color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.pr-crash{display:flex;flex-direction:column;align-items:flex-start;gap:8px;margin:16px;padding:20px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      '.pr-crash-title{font-size:14px;font-weight:600;color:var(--dsw-alias-state-error-primary)}',
      '.pr-crash-hint{font-size:12px;color:var(--dsw-alias-label-secondary);max-width:520px}',
      '.pr-crash-detail{font-size:11.5px;color:var(--dsw-alias-label-secondary);word-break:break-word;max-height:120px;overflow:auto}',
      '.pr-crash-mini{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);font-size:11px;font-weight:700}',

      '@media (max-width:1100px){.pr-inspector{flex-basis:340px;width:340px}}',
      '@media (prefers-reduced-motion:reduce){.pr-spinner,.pr-skeleton-line{animation:none}}',
    ].join('')

    // ==========================================================================
    // 数据层：同源 fetch + SSE
    // ==========================================================================

    function getBrowserStorage() {
      try {
        if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
      } catch (error) {
        /* 隐私模式 / 存储被禁用 */
      }
      return null
    }

    function isAbortError(error) {
      if (!error) return false
      if (error.name === 'AbortError') return true
      if (error.code === 20) return true
      return /aborted/i.test(String(error.message || ''))
    }

    /** 同源 JSON 请求：HTTP 错误和 {ok:false,error} 都变成可读 Error。 */
    async function requestJson(path, options) {
      var settings = options || {}
      var response = await fetch(path, settings)
      var text = ''
      try {
        text = await response.text()
      } catch (error) {
        text = ''
      }
      var data = null
      if (text) {
        try {
          data = JSON.parse(text)
        } catch (error) {
          data = null
        }
      }
      if (!response.ok) {
        var detail = data && typeof data.error === 'string' && data.error ? data.error : ('HTTP ' + response.status)
        throw new Error(detail)
      }
      if (data && data.ok === false) throw new Error(typeof data.error === 'string' && data.error ? data.error : T('requestRejected'))
      return data || {}
    }

    /**
     * 打开一条 SSE 流。
     * 返回 { controller, done }：controller 用来「停止 / 切文档」中断；
     * done 在流结束（或中断）后 resolve，HTTP/网络错误时 reject。
     * onEvent 返回 'stop' 时主动停止读取。
     */
    function openStream(path, body, onEvent) {
      var controller = new AbortController()
      var done = (async function () {
        var response
        try {
          response = await fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body || {}),
            signal: controller.signal,
          })
        } catch (error) {
          if (isAbortError(error)) return
          throw error
        }
        if (!response.ok) {
          var detail = ''
          try {
            var raw = await response.text()
            try {
              var parsed = JSON.parse(raw)
              detail = parsed && typeof parsed.error === 'string' ? parsed.error : ''
            } catch (error) {
              detail = ''
            }
            if (!detail) detail = plainText(raw, 300)
          } catch (error) {
            detail = ''
          }
          throw new Error(detail || ('HTTP ' + response.status))
        }
        if (!response.body || typeof response.body.getReader !== 'function') throw new Error(T('noStream'))
        var reader = response.body.getReader()
        var decoder = new TextDecoder('utf-8')
        var parser = createSseParser()
        var stopped = false

        function emit(events) {
          for (var index = 0; index < events.length; index++) {
            if (onEvent(events[index]) === 'stop') {
              stopped = true
              return
            }
          }
        }

        try {
          for (;;) {
            var step = await reader.read()
            if (step.done) break
            emit(parser.push(decoder.decode(step.value, { stream: true })))
            if (stopped) break
          }
          if (!stopped) {
            emit(parser.push(decoder.decode()))
            emit(parser.flush())
          }
        } finally {
          try {
            reader.releaseLock()
          } catch (error) {
            /* ignore */
          }
        }
      })()
      return { controller: controller, done: done }
    }

    /**
     * token 攒批：流式 delta 先攒 45ms 再 setState，避免长回答把渲染打满。
     * flush() 收尾时把剩余 token 交出去；cancel() 丢弃未落地的 token。
     */
    function createDeltaSink(onFlush) {
      var buffer = ''
      var timer = 0
      function flushNow() {
        if (timer) {
          clearTimeout(timer)
          timer = 0
        }
        if (!buffer) return
        var chunk = buffer
        buffer = ''
        try {
          onFlush(chunk)
        } catch (error) {
          warnPlugin('delta sink flush failed', error)
        }
      }
      return {
        push: function (text) {
          if (typeof text !== 'string' || !text) return
          buffer += text
          if (!timer) timer = setTimeout(flushNow, 45)
        },
        flush: flushNow,
        cancel: function () {
          if (timer) {
            clearTimeout(timer)
            timer = 0
          }
          buffer = ''
        },
      }
    }

    async function copyTextToClipboard(text) {
      var value = plainText(text)
      if (!value) return false
      try {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return false
        await navigator.clipboard.writeText(value)
        return true
      } catch (error) {
        return false
      }
    }

    var messageSequence = 0
    function nextMessageId() {
      messageSequence += 1
      return 'm' + Date.now().toString(36) + '-' + messageSequence
    }

    function pageImageUrl(docId, index, width) {
      var url = API + '/page-image?docId=' + encodeURIComponent(String(docId == null ? '' : docId)) + '&n=' + encodeURIComponent(String(index))
      return withWidth(url, width || 1400)
    }

    function figureImageUrl(doc, figure, width) {
      if (!doc || !figure || !figure.id) return ''
      var url = API + '/figure-image?docId=' + encodeURIComponent(String(doc.docId || '')) + '&fig=' + encodeURIComponent(String(figure.id))
      return withWidth(url, width || 1200)
    }

    function toFiniteNumber(value) {
      var number = Number(value)
      return Number.isFinite(number) ? number : NaN
    }

    function normalizeFigure(raw, fallbackIndex) {
      if (!raw || typeof raw !== 'object') return null
      var rectRaw = raw.rect && typeof raw.rect === 'object' ? raw.rect : null
      if (!rectRaw) return null
      var x0 = toFiniteNumber(rectRaw.x0)
      var y0 = toFiniteNumber(rectRaw.y0)
      var x1 = toFiniteNumber(rectRaw.x1)
      var y1 = toFiniteNumber(rectRaw.y1)
      if (![x0, y0, x1, y1].every(Number.isFinite)) return null
      if (x1 <= x0 || y1 <= y0) return null
      var page = toFiniteNumber(raw.page)
      return {
        id: typeof raw.id === 'string' && raw.id ? raw.id : 'fig-' + (fallbackIndex + 1),
        page: Number.isFinite(page) ? Math.max(0, Math.floor(page)) : 0,
        label: typeof raw.label === 'string' ? raw.label : '',
        caption: typeof raw.caption === 'string' ? raw.caption : '',
        kind: typeof raw.kind === 'string' ? raw.kind : 'image',
        rect: { x0: x0, y0: y0, x1: x1, y1: y1 },
        imageUrl: typeof raw.imageUrl === 'string' ? raw.imageUrl : '',
      }
    }

    function normalizeFigureList(rawList) {
      var figures = []
      if (!Array.isArray(rawList)) return figures
      for (var index = 0; index < rawList.length; index++) {
        var normalized = normalizeFigure(rawList[index], index)
        if (normalized) figures.push(normalized)
      }
      return figures
    }

    function normalizeDoc(raw) {
      if (!raw || typeof raw !== 'object') throw new Error(T('emptyDocData'))
      var docId = typeof raw.docId === 'string' ? raw.docId : ''
      if (!docId) throw new Error(T('missingDocId'))
      var rawPath = typeof raw.path === 'string' ? raw.path : ''
      var fileName = typeof raw.fileName === 'string' && raw.fileName ? raw.fileName : (rawPath ? rawPath.split('/').pop() : '')
      var pages = []
      if (Array.isArray(raw.pages)) {
        for (var pageIndex = 0; pageIndex < raw.pages.length; pageIndex++) {
          var rawPage = raw.pages[pageIndex]
          if (!rawPage || typeof rawPage !== 'object') {
            pages.push(null)
            continue
          }
          var width = toFiniteNumber(rawPage.width)
          var height = toFiniteNumber(rawPage.height)
          var n = toFiniteNumber(rawPage.n)
          pages.push({
            n: Number.isFinite(n) ? Math.max(0, Math.floor(n)) : pageIndex,
            width: width > 0 ? width : 0,
            height: height > 0 ? height : 0,
            imageUrl: typeof rawPage.imageUrl === 'string' ? rawPage.imageUrl : '',
          })
        }
      }
      var pageCountValue = toFiniteNumber(raw.pageCount)
      var pageCount = Number.isFinite(pageCountValue) && pageCountValue > 0 ? Math.floor(pageCountValue) : pages.length
      if (!(pageCount > 0)) throw new Error(T('noPages'))
      var outline = []
      if (Array.isArray(raw.outline)) {
        for (var outlineIndex = 0; outlineIndex < raw.outline.length; outlineIndex++) {
          var entry = raw.outline[outlineIndex]
          if (!entry || typeof entry.title !== 'string' || !entry.title) continue
          var pageValue = toFiniteNumber(entry.page)
          outline.push({ title: entry.title, page: Number.isFinite(pageValue) ? Math.max(0, Math.floor(pageValue)) : 0 })
        }
      }
      var sections = []
      if (Array.isArray(raw.sections)) {
        for (var sectionIndex = 0; sectionIndex < raw.sections.length; sectionIndex++) {
          var section = raw.sections[sectionIndex]
          if (!section || typeof section.title !== 'string' || !section.title) continue
          var sectionPage = toFiniteNumber(section.page)
          sections.push({
            title: section.title,
            page: Number.isFinite(sectionPage) ? Math.max(0, Math.floor(sectionPage)) : 0,
            chars: Number.isFinite(toFiniteNumber(section.chars)) ? Math.floor(toFiniteNumber(section.chars)) : 0,
          })
        }
      }
      var sizeBytes = toFiniteNumber(raw.sizeBytes)
      var openedAt = toFiniteNumber(raw.openedAt)
      return {
        docId: docId,
        path: rawPath,
        fileName: fileName || docId,
        title: typeof raw.title === 'string' && raw.title ? raw.title : (fileName || docId),
        authors: typeof raw.authors === 'string' ? raw.authors : '',
        pageCount: pageCount,
        sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
        openedAt: Number.isFinite(openedAt) ? openedAt : 0,
        pages: pages,
        figures: normalizeFigureList(raw.figures),
        outline: outline,
        sections: sections,
        cached: raw._cached === true,
      }
    }

    function normalizePage(raw) {
      if (!raw || typeof raw !== 'object') return null
      var width = toFiniteNumber(raw.width)
      var height = toFiniteNumber(raw.height)
      if (!(width > 0) || !(height > 0)) return null
      var lines = []
      if (Array.isArray(raw.lines)) {
        for (var index = 0; index < raw.lines.length; index++) {
          var line = raw.lines[index]
          if (!line || typeof line.text !== 'string') continue
          var x0 = toFiniteNumber(line.x0)
          var y0 = toFiniteNumber(line.y0)
          var x1 = toFiniteNumber(line.x1)
          var y1 = toFiniteNumber(line.y1)
          if (![x0, y0, x1, y1].every(Number.isFinite)) continue
          if (x1 <= x0 || y1 <= y0) continue
          lines.push({ text: line.text, x0: x0, y0: y0, x1: x1, y1: y1 })
        }
      }
      var n = toFiniteNumber(raw.n)
      return {
        n: Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0,
        width: width,
        height: height,
        imageUrl: typeof raw.imageUrl === 'string' ? raw.imageUrl : '',
        lines: lines,
        figures: normalizeFigureList(raw.figures),
      }
    }

    /** 在 doc.figures 里按 label / page 找对应 figure（X-ray 图注导航用）。 */
    function findDocFigure(doc, label, page) {
      var figures = doc && Array.isArray(doc.figures) ? doc.figures : []
      if (!figures.length) return null
      var wanted = String(label || '').trim().toLowerCase()
      if (wanted) {
        for (var index = 0; index < figures.length; index++) {
          if (String(figures[index].label || '').trim().toLowerCase() === wanted) return figures[index]
        }
        var wantedNumber = /(\d+)/.exec(wanted)
        if (wantedNumber) {
          for (var numberIndex = 0; numberIndex < figures.length; numberIndex++) {
            var figureNumber = /(\d+)/.exec(String(figures[numberIndex].label || ''))
            if (figureNumber && figureNumber[1] === wantedNumber[1]) return figures[numberIndex]
          }
        }
      }
      if (Number.isFinite(page)) {
        for (var pageIndex = 0; pageIndex < figures.length; pageIndex++) {
          if (figures[pageIndex].page === page) return figures[pageIndex]
        }
      }
      return null
    }

    // ==========================================================================
    // UI 原子组件
    // ==========================================================================

    function Spinner() {
      return h('span', { className: 'pr-spinner', 'aria-hidden': 'true' })
    }

    function StatusLine(props) {
      return h('div', { className: 'pr-status', role: 'status' },
        h(Spinner, null),
        h('span', { className: 'pr-status-text' }, props.text || T('loading')))
    }

    function ErrorBanner(props) {
      if (!props.message) return null
      return h('div', { className: 'pr-err', role: 'alert' },
        h('div', { className: 'pr-err-title' }, h('span', { 'aria-hidden': 'true' }, '!'), h('span', null, T('errorTitle'))),
        h('div', { className: 'pr-err-msg' }, String(props.message)),
        typeof props.onRetry === 'function'
          ? h('div', { className: 'pr-row' },
              h('button', { type: 'button', className: 'pr-btn pr-sm', onClick: props.onRetry }, props.retryLabel || T('retry')))
          : null)
    }

    function Chip(props) {
      return h('button', {
        type: 'button',
        className: 'pr-chip' + (props.tone ? ' pr-chip-' + props.tone : ''),
        onClick: props.onClick,
        title: props.title || '',
      }, props.children)
    }

    /** markdown 行内 token → React 元素（HTML 永远保持文本，不会变成标签）。 */
    function buildInlineNodes(text) {
      return parseInlineMarkdown(text).map(function (token, index) {
        var key = 'inline-' + index
        if (!token || typeof token !== 'object') return null
        if (token.type === 'strong') return h('strong', { key: key }, token.text)
        if (token.type === 'em') return h('em', { key: key }, token.text)
        if (token.type === 'code') return h('code', { key: key, className: 'pr-md-inline' }, token.text)
        if (token.type === 'link') {
          if (!token.href) return token.text
          return h('a', { key: key, className: 'pr-md-a', href: token.href, target: '_blank', rel: 'noreferrer noopener' }, token.text)
        }
        return token.text || ''
      })
    }

    function MarkdownView(props) {
      var blocks = React.useMemo(function () {
        return parseMarkdownLite(props.text || '')
      }, [props.text])
      if (!blocks.length) return props.placeholder ? h('div', { className: 'pr-muted' }, props.placeholder) : null
      return h('div', { className: 'pr-md' }, blocks.map(function (block, index) {
        var key = 'block-' + index
        if (block.type === 'h') return h('div', { key: key, className: 'pr-md-h' }, buildInlineNodes(block.text))
        if (block.type === 'code') return h('pre', { key: key, className: 'pr-md-code' }, block.text)
        if (block.type === 'quote') return h('div', { key: key, className: 'pr-md-quote' }, buildInlineNodes(block.text))
        if (block.type === 'ul' || block.type === 'ol') {
          var items = block.items.map(function (item, itemIndex) {
            return h('li', { key: 'item-' + itemIndex }, buildInlineNodes(item))
          })
          return block.type === 'ul'
            ? h('ul', { key: key, className: 'pr-md-ul' }, items)
            : h('ol', { key: key, className: 'pr-md-ol' }, items)
        }
        if (block.type === 'hr') return h('div', { key: key, className: 'pr-md-hr' })
        return h('div', { key: key, className: 'pr-md-p' }, buildInlineNodes(block.text))
      }))
    }

    function FigureImage(props) {
      var failedState = React.useState(false)
      var failed = failedState[0]
      var setFailed = failedState[1]
      var width = props.width || 1200
      var url = props.figure && props.figure.imageUrl
        ? withWidth(props.figure.imageUrl, width)
        : figureImageUrl(props.doc, props.figure, width)
      if (!url || failed) return null
      return h('img', {
        className: 'pr-fig-img' + (props.className ? ' ' + props.className : ''),
        src: url,
        alt: props.alt || '',
        loading: 'lazy',
        decoding: 'async',
        draggable: false,
        onError: function () {
          setFailed(true)
        },
      })
    }

    function SidebarGlyph(props) {
      var size = Number.isFinite(props.size) && props.size > 0 ? Math.round(props.size) : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block' },
      },
        h('path', { d: 'M6.6 3.2h7.2l3.8 3.8v13.2a1.4 1.4 0 0 1-1.4 1.4H6.6a1.4 1.4 0 0 1-1.4-1.4V4.6a1.4 1.4 0 0 1 1.4-1.4Z' }),
        h('path', { d: 'M13.6 3.3v3.9h3.9' }),
        h('path', { d: 'M8.4 11.4h4.6M8.4 14.4h7.2M8.4 17.4h3.4' }),
        h('circle', { cx: 17.6, cy: 17.2, r: 2.3 }),
        h('path', { d: 'M19.3 18.9l2 2' }))
    }

    /** 渲染崩溃兜底：每个 slot 组件都包一层，避免整个页面白屏。 */
    class PluginErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
        this.handleReset = this.handleReset.bind(this)
      }

      static getDerivedStateFromError(error) {
        return { error: error || new Error('unknown render error') }
      }

      componentDidCatch(error, info) {
        warnPlugin('UI crashed: ' + formatError(error), info)
      }

      handleReset() {
        this.setState({ error: null })
      }

      render() {
        if (this.state.error) {
          if (this.props.mini) {
            return h('span', { className: 'pr-crash-mini', title: T('crashTitle') }, '!')
          }
          return h('div', { className: 'pr-crash', role: 'alert' },
            h('div', { className: 'pr-crash-title' }, T('crashTitle')),
            h('div', { className: 'pr-crash-hint' }, T('crashHint')),
            h('div', { className: 'pr-crash-detail' }, formatError(this.state.error)),
            h('button', { type: 'button', className: 'pr-btn pr-primary', onClick: this.handleReset }, T('retry')))
        }
        return this.props.children
      }
    }

    // ==========================================================================
    // 组件：空态 / 顶栏 / 缩略图条 / 阅读页
    // ==========================================================================

    var EMPTY_LIST = []

    function EmptyState(props) {
      var pathState = React.useState('')
      var path = pathState[0]
      var setPath = pathState[1]
      var dragState = React.useState(false)
      var dragActive = dragState[0]
      var setDragActive = dragState[1]

      function submitPath(event) {
        event.preventDefault()
        props.onOpenPath(path)
      }

      function handleDragOver(event) {
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        if (!dragActive) setDragActive(true)
      }

      function handleDragLeave(event) {
        if (event.currentTarget && event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return
        setDragActive(false)
      }

      function handleDrop(event) {
        event.preventDefault()
        setDragActive(false)
        var files = event.dataTransfer && event.dataTransfer.files
        if (files && files.length) props.onUploadFile(files[0])
      }

      function openPicker(event) {
        if (event) event.stopPropagation()
        props.onPickFile()
      }

      var health = props.health || { state: 'loading' }
      var healthNode = null
      if (health.state === 'loading') {
        healthNode = h(StatusLine, { text: T('loading') })
      } else if (health.state === 'ok') {
        healthNode = h('div', { className: 'pr-health' },
          h('span', { className: 'pr-dot pr-dot-ok' }),
          T('healthOk') + (health.detail ? ' · ' + health.detail : ''))
      } else {
        healthNode = h(ErrorBanner, {
          message: T('healthBad') + (health.detail ? ' · ' + health.detail : ''),
          onRetry: props.onRetryHealth,
          retryLabel: T('healthRetry'),
        })
      }

      var recentItems = Array.isArray(props.recent) ? props.recent : []
      var recentNode = recentItems.length
        ? h('div', { className: 'pr-recent' }, recentItems.map(function (item, index) {
            if (!item || typeof item !== 'object') return null
            var title = item.title || item.fileName || item.path || item.docId || ''
            var metaParts = []
            if (item.fileName && item.fileName !== title) metaParts.push(item.fileName)
            var pageCountValue = Number(item.pageCount)
            if (Number.isFinite(pageCountValue) && pageCountValue > 0) metaParts.push(tf(T, 'pageCountUnit', Math.floor(pageCountValue)))
            var openedLabel = formatTime(item.openedAt)
            if (openedLabel) metaParts.push(openedLabel)
            return h('button', {
              key: 'recent-' + (item.docId || index),
              type: 'button',
              className: 'pr-recent-item',
              onClick: function () { props.onOpenDocId(item.docId) },
              title: title,
            },
              h('span', { className: 'pr-recent-title' }, String(title)),
              metaParts.length ? h('span', { className: 'pr-recent-meta' }, metaParts.join(' · ')) : null)
          }))
        : h('div', { className: 'pr-recent-empty' }, T('recentEmpty'))

      return h('div', { className: 'pr-empty' },
        h('div', { className: 'pr-empty-inner' },
          h('div', {
            className: 'pr-drop' + (dragActive ? ' pr-drop-on' : ''),
            role: 'button',
            tabIndex: 0,
            'aria-label': T('chooseFile'),
            onClick: openPicker,
            onKeyDown: function (event) {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                props.onPickFile()
              }
            },
            onDragOver: handleDragOver,
            onDragEnter: handleDragOver,
            onDragLeave: handleDragLeave,
            onDrop: handleDrop,
          },
            h('span', { className: 'pr-drop-icon' }, h(SidebarGlyph, { size: 30 })),
            h('div', { className: 'pr-drop-title' }, dragActive ? T('dropHere') : T('emptyTitle')),
            h('div', { className: 'pr-drop-hint' }, T('emptyHint')),
            h('button', { type: 'button', className: 'pr-btn pr-primary', onClick: openPicker }, T('chooseFile'))),

          props.openBusy ? h(StatusLine, { text: props.openNote || T('opening') }) : null,
          props.openError
            ? h(ErrorBanner, { message: props.openError, onRetry: props.onRetryOpen })
            : null,

          h('form', { className: 'pr-path-form', onSubmit: submitPath },
            h('input', {
              className: 'pr-input',
              type: 'text',
              value: path,
              spellCheck: false,
              placeholder: T('pathPlaceholder'),
              'aria-label': T('pathTitle'),
              onChange: function (event) { setPath(event.target.value) },
            }),
            h('button', {
              type: 'submit',
              className: 'pr-btn',
              disabled: props.openBusy || !String(path || '').trim(),
            }, T('pathOpen'))),

          h('div', { className: 'pr-section' },
            h('div', { className: 'pr-section-head' }, h('span', { className: 'pr-card-h' }, T('recentTitle'))),
            recentNode),

          healthNode))
    }

    function TopBar(props) {
      var doc = props.doc
      var pageCount = doc ? Math.max(1, doc.pageCount || 1) : 1
      var inputState = React.useState('1')
      var pageInput = inputState[0]
      var setPageInput = inputState[1]

      React.useEffect(function () {
        setPageInput(String((props.pageIndex || 0) + 1))
      }, [props.pageIndex])

      function commitPageInput() {
        var parsed = parseInt(pageInput, 10)
        if (!Number.isFinite(parsed)) {
          setPageInput(String((props.pageIndex || 0) + 1))
          return
        }
        props.onGoPage(parsed - 1)
      }

      var metaParts = []
      if (doc) {
        if (doc.fileName) metaParts.push(doc.fileName)
        metaParts.push(tf(T, 'pageCountUnit', pageCount))
        var openedLabel = formatTime(doc.openedAt)
        if (openedLabel) metaParts.push(openedLabel)
      }

      var pager = doc
        ? h('div', { className: 'pr-pager' },
            h('button', {
              type: 'button',
              className: 'pr-btn pr-sm pr-icon',
              disabled: props.pageIndex <= 0,
              title: T('prevPage'),
              'aria-label': T('prevPage'),
              onClick: function () { props.onGoPage(props.pageIndex - 1) },
            }, '‹'),
            h('input', {
              className: 'pr-page-input',
              type: 'number',
              min: 1,
              max: pageCount,
              value: pageInput,
              'aria-label': T('pageUnit'),
              onChange: function (event) { setPageInput(event.target.value) },
              onBlur: commitPageInput,
              onKeyDown: function (event) {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitPageInput()
                }
              },
            }),
            h('span', { className: 'pr-page-total' }, '/ ' + pageCount),
            h('button', {
              type: 'button',
              className: 'pr-btn pr-sm pr-icon',
              disabled: props.pageIndex >= pageCount - 1,
              title: T('nextPage'),
              'aria-label': T('nextPage'),
              onClick: function () { props.onGoPage(props.pageIndex + 1) },
            }, '›'))
        : null

      return h('header', { className: 'pr-top' },
        h('div', { className: 'pr-top-main' },
          h('div', { className: 'pr-doc-titles' },
            h('div', { className: 'pr-doc-title', title: doc ? (doc.title || doc.fileName) : T('appTitle') },
              doc ? (doc.title || doc.fileName) : T('appTitle')),
            h('div', { className: 'pr-doc-meta' },
              doc ? metaParts.join(' · ') : T('appSubtitle')))),
        pager,
        h('div', { className: 'pr-top-actions' },
          h('button', {
            type: 'button',
            className: 'pr-btn pr-sm',
            title: T('openPdf'),
            disabled: props.openBusy,
            onClick: props.onPickFile,
          }, T('openPdf')),
          doc
            ? h('button', {
                type: 'button',
                className: 'pr-btn pr-sm' + (props.xrayBusy ? ' pr-on' : ''),
                disabled: props.xrayBusy,
                title: T('xray'),
                onClick: props.onRunXray,
              }, props.xrayBusy ? h(Spinner, null) : null, props.xrayBusy ? '…' : 'X-ray')
            : null,
          doc
            ? h('button', {
                type: 'button',
                className: 'pr-btn pr-sm pr-icon',
                title: props.panelOpen ? T('panelHide') : T('panelShow'),
                'aria-label': props.panelOpen ? T('panelHide') : T('panelShow'),
                'aria-pressed': props.panelOpen ? 'true' : 'false',
                onClick: props.onTogglePanel,
              }, props.panelOpen ? '⟩' : '⟨')
            : null))
    }

    function ThumbRail(props) {
      var doc = props.doc
      var activeRef = React.useRef(null)
      var pages = doc && Array.isArray(doc.pages) ? doc.pages : EMPTY_LIST
      var count = Math.max(1, doc ? (doc.pageCount || pages.length || 1) : 1)

      React.useEffect(function () {
        var element = activeRef.current
        if (!element || typeof element.scrollIntoView !== 'function') return
        try {
          element.scrollIntoView({ block: 'nearest' })
        } catch (error) {
          /* 老浏览器不支持参数对象时忽略 */
        }
      }, [props.pageIndex])

      var items = []
      for (var index = 0; index < count; index++) {
        var info = pages[index]
        var imageUrl = info && typeof info.imageUrl === 'string' && info.imageUrl
          ? info.imageUrl
          : pageImageUrl(doc.docId, index, 180)
        items.push(h('button', {
          key: 'thumb-' + index,
          type: 'button',
          ref: index === props.pageIndex ? activeRef : undefined,
          className: 'pr-thumb' + (index === props.pageIndex ? ' pr-on' : ''),
          title: tf(T, 'pageChip', index + 1),
          'aria-label': tf(T, 'pageChip', index + 1),
          'aria-current': index === props.pageIndex ? 'page' : undefined,
          onClick: function () { props.onSelect(index) },
        },
          h('img', {
            src: withWidth(imageUrl, 180),
            alt: '',
            loading: 'lazy',
            decoding: 'async',
            draggable: false,
          }),
          h('span', { className: 'pr-thumb-num' }, String(index + 1))))
      }

      return h('nav', { className: 'pr-rail', 'aria-label': T('thumbs') }, items)
    }

    /**
     * 阅读页：PNG 页面 + 行级透明文字层 + figure 虚线覆盖层。
     *
     * 文字层贴合：每行 span 交给浏览器按字体自然排版（absolute + white-space:pre 即 max-content），
     * useLayoutEffect 里一次性量出自然宽度，再写 transform:scaleX(目标宽/实测宽)；
     * 只直接改 DOM 样式、不 setState，所以不会触发无限 re-render。
     */
    function PageView(props) {
      var doc = props.doc
      var page = props.page
      var scrollRef = React.useRef(null)
      var paperRef = React.useRef(null)
      var lineRefs = React.useRef([])
      var widthState = React.useState(0)
      var displayWidth = widthState[0]
      var setDisplayWidth = widthState[1]
      var imageStateValue = React.useState('loading')
      var imageState = imageStateValue[0]
      var setImageState = imageStateValue[1]
      var imageNonceValue = React.useState(0)
      var imageNonce = imageNonceValue[0]
      var setImageNonce = imageNonceValue[1]
      var selectionCallbackRef = React.useRef(props.onSelectionChange)
      selectionCallbackRef.current = props.onSelectionChange

      var lines = page && Array.isArray(page.lines) ? page.lines : EMPTY_LIST
      var figures = page && Array.isArray(page.figures) ? page.figures : EMPTY_LIST

      // 1) 量阅读区可用宽度（ResizeObserver 跟随右侧栏折叠/resize）
      React.useLayoutEffect(function () {
        var element = scrollRef.current
        if (!element) return undefined
        function measure() {
          var available = Math.floor(element.clientWidth - 32)
          if (!(available > 0)) return
          var next = Math.max(240, Math.min(980, available))
          setDisplayWidth(function (previous) { return previous === next ? previous : next })
        }
        measure()
        if (typeof ResizeObserver !== 'undefined') {
          var observer = new ResizeObserver(measure)
          observer.observe(element)
          return function () { observer.disconnect() }
        }
        if (typeof window !== 'undefined') {
          window.addEventListener('resize', measure)
          return function () { window.removeEventListener('resize', measure) }
        }
        return undefined
      }, [])

      // 2) 换页：回到顶部、重置图片加载状态
      React.useEffect(function () {
        setImageState('loading')
        setImageNonce(0)
        var element = scrollRef.current
        if (element) element.scrollTop = 0
      }, [props.pageIndex, page && page.imageUrl])

      // 3) 行宽校正：先全部置 none，再统一量、统一写，避免 layout thrash / 状态抖动
      React.useLayoutEffect(function () {
        var elements = lineRefs.current.slice(0, lines.length).filter(Boolean)
        if (!elements.length) return
        for (var resetIndex = 0; resetIndex < elements.length; resetIndex++) {
          elements[resetIndex].style.transform = 'none'
        }
        var widths = elements.map(function (element) { return element.getBoundingClientRect().width })
        for (var index = 0; index < elements.length; index++) {
          var element = elements[index]
          var target = Number(element.getAttribute('data-pr-width'))
          var measured = widths[index]
          if (!(target > 0) || !(measured > 0.5)) continue
          var ratio = target / measured
          if (Number.isFinite(ratio) && ratio > 0 && Math.abs(ratio - 1) > 0.0005) {
            element.style.transform = 'scaleX(' + ratio.toFixed(4) + ')'
          }
        }
      }, [page, displayWidth, lines.length, imageState])

      // 4) 选区 → 浮动工具条（RAF 合流，避免 selectionchange 高频 setState）
      React.useEffect(function () {
        if (!page) return undefined
        var frame = 0

        function readSelection() {
          frame = 0
          var container = paperRef.current
          if (!container || typeof window === 'undefined') return
          var hostSelection = typeof window.getSelection === 'function' ? window.getSelection() : null
          function send(value) {
            if (selectionCallbackRef.current) selectionCallbackRef.current(value)
          }
          if (!hostSelection || hostSelection.rangeCount === 0 || hostSelection.isCollapsed) {
            send(null)
            return
          }
          var range = hostSelection.getRangeAt(0)
          var ancestor = range.commonAncestorContainer
          if (!ancestor || !container.contains(ancestor)) {
            send(null)
            return
          }
          var text = plainText(hostSelection.toString(), 8000).trim()
          if (!text) {
            send(null)
            return
          }
          var paperRect = container.getBoundingClientRect()
          var clientRect = range.getBoundingClientRect()
          var rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null
          if (rects && rects.length) clientRect = rects[rects.length - 1]
          if (!clientRect || (!clientRect.width && !clientRect.height)) {
            send(null)
            return
          }
          var pageWidth = page.width > 0 ? page.width : 1
          var currentScale = paperRect.width > 0 ? paperRect.width / pageWidth : 1
          var pdfRect = {
            x0: (clientRect.left - paperRect.left) / currentScale,
            y0: (clientRect.top - paperRect.top) / currentScale,
            x1: (clientRect.right - paperRect.left) / currentScale,
            y1: (clientRect.bottom - paperRect.top) / currentScale,
          }
          send({
            text: text,
            rect: { left: clientRect.left, top: clientRect.top, width: clientRect.width, height: clientRect.height },
            lines: linesIntersecting(lines, pdfRect),
            page: props.pageIndex,
          })
        }

        function schedule() {
          if (frame) return
          frame = requestAnimationFrame(readSelection)
        }

        document.addEventListener('selectionchange', schedule)
        return function () {
          document.removeEventListener('selectionchange', schedule)
          if (frame) cancelAnimationFrame(frame)
        }
      }, [page, props.pageIndex, lines])

      var pageWidthPdf = page && Number.isFinite(page.width) && page.width > 0 ? page.width : 0
      var pageHeightPdf = page && Number.isFinite(page.height) && page.height > 0 ? page.height : 0
      var scale = pageWidthPdf > 0 && displayWidth > 0 ? displayWidth / pageWidthPdf : 0
      var paperWidth = pageWidthPdf > 0 && scale > 0 ? Math.round(pageWidthPdf * scale) : (displayWidth || 640)
      // 图片加载前先按 PDF 纵横比占位，否则 loading 覆盖层高度为 0、文字层不可见
      var paperMinHeight = pageWidthPdf > 0 && pageHeightPdf > 0 && paperWidth > 0
        ? Math.round(paperWidth * pageHeightPdf / pageWidthPdf)
        : 0
      var imageUrl = page
        ? withWidth(page.imageUrl || pageImageUrl(doc.docId, props.pageIndex, 1400), 1400)
        : ''
      if (imageNonce) imageUrl = imageUrl + (imageUrl.indexOf('?') >= 0 ? '&' : '?') + 'r=' + imageNonce

      function handlePaperClick(event) {
        if (event.target === paperRef.current) props.onActiveLine(-1)
      }

      function handleLineDoubleClick(event, line, index) {
        event.stopPropagation()
        var word = ''
        try {
          var hostSelection = window.getSelection()
          word = hostSelection ? hostSelection.toString() : ''
        } catch (error) {
          word = ''
        }
        word = plainText(word, 120).trim()
        if (!word) {
          var box = event.currentTarget && event.currentTarget.getBoundingClientRect
            ? event.currentTarget.getBoundingClientRect()
            : null
          if (box && box.width > 0) word = wordAtRatio(line.text, (event.clientX - box.left) / box.width)
        }
        word = word.replace(/^[^A-Za-z0-9\u00c0-\u024f]+/, '').replace(/[^A-Za-z0-9\u00c0-\u024f]+$/, '')
        if (!word) word = plainText(line.text, 120).trim()
        if (!word) return
        props.onActiveLine(index)
        props.onDiscuss(word)
      }

      function renderLine(line, index) {
        if (!line) return null
        var height = Math.max(1, (line.y1 - line.y0) * scale)
        var width = Math.max(1, (line.x1 - line.x0) * scale)
        return h('span', {
          key: 'line-' + index,
          ref: function (element) { lineRefs.current[index] = element },
          className: 'pr-line' + (index === props.activeLine ? ' pr-line-on' : ''),
          'data-pr-width': String(width),
          style: {
            left: (line.x0 * scale) + 'px',
            top: (line.y0 * scale) + 'px',
            height: height + 'px',
            fontSize: Math.max(2, height * 0.88) + 'px',
            lineHeight: height + 'px',
          },
          onClick: function (event) {
            event.stopPropagation()
            props.onActiveLine(index)
          },
          onDoubleClick: function (event) { handleLineDoubleClick(event, line, index) },
        }, line.text)
      }

      function renderFigureBox(figure, index) {
        if (!figure || !figure.rect) return null
        var left = figure.rect.x0 * scale
        var top = figure.rect.y0 * scale
        var width = Math.max(8, (figure.rect.x1 - figure.rect.x0) * scale)
        var height = Math.max(8, (figure.rect.y1 - figure.rect.y0) * scale)
        return h('div', {
          key: 'figure-' + (figure.id || index),
          className: 'pr-figbox',
          style: { left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px' },
          title: figure.caption || figure.label || '',
          onClick: function (event) {
            event.stopPropagation()
            props.onExplainFigure(figure)
          },
          onDoubleClick: function (event) { event.stopPropagation() },
        }, h('span', { className: 'pr-figchip' },
          (figure.label || tf(T, 'figureLabel', index + 1)) + ' · ' + T('explainFigure')))
      }

      function renderLineBar() {
        var index = props.activeLine
        if (!(index >= 0) || !lines[index]) return null
        var line = lines[index]
        var top = Math.max(0, line.y0 * scale - 30)
        var left = clamp(line.x0 * scale, 0, Math.max(0, paperWidth - 210))
        return h('div', {
          className: 'pr-linebar',
          style: { top: top + 'px', left: left + 'px' },
          onMouseDown: function (event) { event.preventDefault() },
        },
          h('button', { type: 'button', className: 'pr-btn pr-sm', onClick: function () { props.onTranslate(line.text) } }, T('selTranslate')),
          h('button', { type: 'button', className: 'pr-btn pr-sm', onClick: function () { props.onDiscuss(line.text) } }, T('selDiscuss')),
          h('button', { type: 'button', className: 'pr-btn pr-sm', onClick: function () { props.onCopy(line.text) } }, T('copy')),
          h('button', {
            type: 'button',
            className: 'pr-btn pr-sm pr-icon',
            title: T('close'),
            onClick: function () { props.onActiveLine(-1) },
          }, '×'))
      }

      var skeleton = h('div', { className: 'pr-skeleton', style: { width: 'min(70%, 680px)', paddingTop: '24px' } },
        h('div', { className: 'pr-skeleton-line', style: { width: '58%' } }),
        h('div', { className: 'pr-skeleton-line', style: { width: '94%', height: '380px' } }),
        h('div', { className: 'pr-skeleton-line', style: { width: '78%' } }))

      return h('div', { className: 'pr-main', ref: scrollRef },
        props.pageBusy && !page ? skeleton : null,
        props.pageError
          ? h('div', { className: 'pr-main-error' },
              h(ErrorBanner, { message: props.pageError, onRetry: props.onRetryPage, retryLabel: T('retry') }))
          : null,
        page
          ? h('div', {
              className: 'pr-paper',
              ref: paperRef,
              style: {
                width: paperWidth + 'px',
                minHeight: paperMinHeight > 0 ? paperMinHeight + 'px' : undefined,
              },
              onClick: handlePaperClick,
            },
              h('img', {
                key: 'paper-image-' + imageNonce,
                className: 'pr-paper-img',
                src: imageUrl,
                alt: '',
                draggable: false,
                onLoad: function () { setImageState('ok') },
                onError: function () { setImageState('error') },
              }),
              imageState === 'loading'
                ? h('div', { className: 'pr-paper-loading' }, h(Spinner, null), h('span', null, T('pageLoading')))
                : null,
              imageState === 'error'
                ? h('div', { className: 'pr-paper-error' },
                    h(ErrorBanner, {
                      message: T('imageFailed'),
                      onRetry: function () {
                        setImageState('loading')
                        setImageNonce(function (previous) { return previous + 1 })
                      },
                    }))
                : null,
              // 图片加载中也可以选中文字（透明层先就位）；只有加载失败才不挂文字层
              imageState !== 'error'
                ? h('div', { className: 'pr-lines' },
                    lines.map(renderLine),
                    figures.map(renderFigureBox),
                    renderLineBar(),
                    lines.length ? null : h('div', { className: 'pr-no-text' }, T('pageNoText')))
                : null)
          : null)
    }

    /** 选中文字后的浮动工具条（fixed 定位，夹在视口内；mousedown 不抢选区）。 */
    function FloatingBar(props) {
      var viewport = typeof window !== 'undefined'
        ? { width: window.innerWidth || 0, height: window.innerHeight || 0 }
        : { width: 0, height: 0 }
      var position = chooseBarPosition(props.selection && props.selection.rect, viewport, { width: 232, height: 34 })
      var text = props.selection ? props.selection.text : ''
      function keepSelection(event) {
        event.preventDefault()
        event.stopPropagation()
      }
      return h('div', {
        className: 'pr-floatbar',
        style: { left: position.left + 'px', top: position.top + 'px' },
        role: 'toolbar',
        'aria-label': T('translateTitle'),
        onMouseDown: keepSelection,
      },
        h('button', { type: 'button', className: 'pr-btn pr-sm', onClick: function () { props.onTranslate(text) } }, T('selTranslate')),
        h('button', { type: 'button', className: 'pr-btn pr-sm', onClick: function () { props.onExplain(text) } }, T('selExplain')),
        h('button', { type: 'button', className: 'pr-btn pr-sm', onClick: function () { props.onDiscuss(text) } }, T('selDiscuss')),
        h('button', { type: 'button', className: 'pr-btn pr-sm', onClick: function () { props.onCopy(text) } }, T('selCopy')))
    }

    // ==========================================================================
    // 右侧检查器：速览 / 翻译 / 图解 / 讨论
    // ==========================================================================

    /** 取非空字符串（X-ray 各字段容错用）。 */
    function textOf(value) {
      if (typeof value !== 'string') return ''
      var trimmed = value.trim()
      return trimmed
    }

    function listOf(value) {
      if (Array.isArray(value)) return value.filter(function (item) { return item != null })
      if (typeof value === 'string' && value.trim()) return [value.trim()]
      return EMPTY_LIST
    }

    function stringifyItem(item) {
      if (typeof item === 'string') return item.trim()
      if (item && typeof item === 'object') {
        var keys = ['text', 'claim', 'detail', 'step', 'finding', 'message', 'label', 'title']
        for (var index = 0; index < keys.length; index++) {
          var value = item[keys[index]]
          if (typeof value === 'string' && value.trim()) return value.trim()
        }
        return ''
      }
      return item == null ? '' : String(item)
    }

    function shorten(value, max) {
      var text = plainText(value)
      if (text.length <= max) return text
      return text.slice(0, Math.max(0, max - 1)) + '…'
    }

    function createDefaultFocus() {
      return { text: '', term: '', figureId: '', pageOn: true }
    }

    function Inspector(props) {
      var tabDefinitions = [
        { id: 'xray', label: T('tabXray') },
        { id: 'translate', label: T('tabTranslate') },
        { id: 'explain', label: T('tabExplain') },
        { id: 'chat', label: T('tabChat') },
      ]
      var panels = { xray: XrayTab, translate: TranslateTab, explain: ExplainTab, chat: ChatTab }
      var ActivePanel = panels[props.tab] || XrayTab
      return h('aside', { className: 'pr-inspector', 'aria-label': T('appTitle') },
        h('div', { className: 'pr-tabs', role: 'tablist' },
          tabDefinitions.map(function (definition) {
            var active = props.tab === definition.id
            return h('button', {
              key: definition.id,
              type: 'button',
              role: 'tab',
              'aria-selected': active ? 'true' : 'false',
              className: 'pr-tab' + (active ? ' pr-tab-on' : ''),
              onClick: function () { props.onTab(definition.id) },
            },
              definition.label,
              definition.id === 'chat' && props.chat && props.chat.busy ? h(Spinner, null) : null)
          })),
        h('div', { className: 'pr-pane' }, h(ActivePanel, props)))
    }

    function XrayTab(props) {
      var doc = props.doc
      var xrayState = props.xray || {}
      var data = xrayState.data || null
      var busy = !!xrayState.busy
      var error = xrayState.error || ''
      var statuses = Array.isArray(xrayState.statuses) ? xrayState.statuses : EMPTY_LIST

      function runXray(force) {
        props.onRunXray(force)
      }

      function pageBadge(page) {
        var number = Number(page)
        if (!Number.isFinite(number) || number < 0) return null
        return h('button', {
          type: 'button',
          className: 'pr-badge',
          title: T('jump'),
          onClick: function () { props.onJumpPage(Math.floor(number)) },
        }, tf(T, 'pageChip', Math.floor(number) + 1))
      }

      if (!data && busy) {
        return h('div', { className: 'pr-pane-inner' },
          h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('xray')),
            h(StatusLine, { text: statuses.length ? statuses[statuses.length - 1] : T('xrayLoading') }),
            statuses.length > 1 ? h('div', { className: 'pr-muted' }, statuses.slice(0, -1).join(' · ')) : null),
          h('div', { className: 'pr-card' },
            h('div', { className: 'pr-skeleton' },
              h('div', { className: 'pr-skeleton-line', style: { width: '64%' } }),
              h('div', { className: 'pr-skeleton-line', style: { width: '92%' } }),
              h('div', { className: 'pr-skeleton-line', style: { width: '84%' } }))))
      }

      if (!data) {
        return h('div', { className: 'pr-pane-inner' },
          h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('xray')),
            h('div', { className: 'pr-h2' }, T('xrayEmptyTitle')),
            h('div', { className: 'pr-muted' }, T('xrayEmptyHint')),
            error ? h(ErrorBanner, { message: error, onRetry: function () { runXray(true) } }) : null,
            h('div', { className: 'pr-row' },
              h('button', {
                type: 'button',
                className: 'pr-btn pr-primary',
                onClick: function () { runXray(false) },
              }, T('xrayRun')))))
      }

      var titleZh = textOf(data.title_zh)
      var oneLiner = textOf(data.one_liner)
      var hero = (titleZh || oneLiner)
        ? h('div', { className: 'pr-card' },
            titleZh ? h('div', { className: 'pr-h1' }, titleZh) : null,
            oneLiner ? h('div', { className: 'pr-p' }, oneLiner) : null,
            data._cached ? h('div', { className: 'pr-muted' }, T('xrayCached')) : null)
        : null

      var tldr = listOf(data.tldr)
      var tldrNode = tldr.length
        ? h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('xrayTldr')),
            h('ul', { className: 'pr-ul' }, tldr.map(function (item, index) {
              var text = stringifyItem(item)
              if (!text) return null
              return h('li', { key: 'tldr-' + index }, text)
            })))
        : null

      var question = textOf(data.research_question)
      var why = textOf(data.why_matters)
      var qaNode = (question || why)
        ? h('div', { className: 'pr-card' },
            question ? h('div', { className: 'pr-block' },
              h('div', { className: 'pr-card-h' }, T('xrayQuestion')),
              h('div', { className: 'pr-p' }, question)) : null,
            why ? h('div', { className: 'pr-block' },
              h('div', { className: 'pr-card-h' }, T('xrayWhy')),
              h('div', { className: 'pr-p' }, why)) : null)
        : null

      var approach = listOf(data.approach)
      var approachNode = approach.length
        ? h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('xrayApproach')),
            h('div', { className: 'pr-stack' }, approach.map(function (item, index) {
              var step = ''
              var detail = ''
              if (typeof item === 'string') {
                step = item.trim()
              } else if (item && typeof item === 'object') {
                step = textOf(item.step) || textOf(item.title)
                detail = textOf(item.detail) || textOf(item.text)
              }
              if (!step && !detail) return null
              return h('div', { key: 'approach-' + index, className: 'pr-block' },
                step ? h('div', { className: 'pr-h2' }, step) : null,
                detail ? h('div', { className: 'pr-muted' }, detail) : null)
            })))
        : null

      var findings = listOf(data.key_findings)
      var findingsNode = findings.length
        ? h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('xrayFindings')),
            h('div', { className: 'pr-stack' }, findings.map(function (item, index) {
              if (typeof item === 'string') {
                return h('div', { key: 'finding-' + index, className: 'pr-p' }, item.trim())
              }
              if (!item || typeof item !== 'object') return null
              var claim = textOf(item.claim) || textOf(item.finding) || textOf(item.text)
              var evidence = textOf(item.evidence) || textOf(item.detail)
              var page = Number(item.page)
              if (!claim && !evidence) return null
              return h('div', { key: 'finding-' + index, className: 'pr-block' },
                h('div', { className: 'pr-row' },
                  claim ? h('span', { className: 'pr-p' }, claim) : null,
                  Number.isFinite(page) ? pageBadge(page) : null),
                evidence ? h('div', { className: 'pr-muted' }, evidence) : null)
            })))
        : null

      var xrayFigures = listOf(data.figures)
      var xrayFiguresNode = xrayFigures.length
        ? h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('xrayFigures')),
            h('div', { className: 'pr-stack' }, xrayFigures.map(function (item, index) {
              if (!item || typeof item !== 'object') return null
              var label = textOf(item.label)
              var page = Number(item.page)
              var matched = findDocFigure(doc, label, Number.isFinite(page) ? page : undefined)
              var what = textOf(item.what) || textOf(item.caption)
              var itemWhy = textOf(item.why)
              if (!label && !what && !itemWhy && !matched) return null
              return h('div', { key: 'xfig-' + index, className: 'pr-block' },
                h('div', { className: 'pr-row' },
                  label ? h('span', { className: 'pr-h2' }, label) : null,
                  Number.isFinite(page) ? pageBadge(page) : null,
                  matched ? h('button', {
                    type: 'button',
                    className: 'pr-btn pr-sm',
                    onClick: function () { props.onExplainFigure(matched) },
                  }, T('explainFigure')) : null),
                matched ? h(FigureImage, { doc: doc, figure: matched, width: 640 }) : null,
                what ? h('div', { className: 'pr-p' }, what) : null,
                itemWhy ? h('div', { className: 'pr-muted' }, itemWhy) : null)
            })))
        : null

      var terms = listOf(data.terms)
      var termsNode = terms.length
        ? h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('xrayTerms')),
            h('div', { className: 'pr-chip-row' }, terms.map(function (item, index) {
              var term = typeof item === 'string' ? item.trim() : (item && typeof item === 'object' ? textOf(item.term) : '')
              if (!term) return null
              var zh = item && typeof item === 'object' ? textOf(item.zh) : ''
              var explain = item && typeof item === 'object' ? (textOf(item.explain) || textOf(item.note)) : ''
              return h('button', {
                key: 'term-' + index,
                type: 'button',
                className: 'pr-chip pr-chip-term',
                title: [zh, explain].filter(Boolean).join(' · ') || term,
                onClick: function () { props.onTerm(term) },
              }, term + (zh ? ' · ' + zh : ''))
            })))
        : null

      var limitations = listOf(data.limitations)
      var openQuestions = listOf(data.open_questions)
      var limitsNode = (limitations.length || openQuestions.length)
        ? h('div', { className: 'pr-card' },
            limitations.length
              ? h('div', { className: 'pr-block' },
                  h('div', { className: 'pr-card-h' }, T('xrayLimitations')),
                  h('ul', { className: 'pr-ul' }, limitations.map(function (item, index) {
                    var text = stringifyItem(item)
                    if (!text) return null
                    return h('li', { key: 'limit-' + index }, text)
                  })))
              : null,
            openQuestions.length
              ? h('div', { className: 'pr-block' },
                  h('div', { className: 'pr-card-h' }, T('xrayOpenQuestions')),
                  h('ul', { className: 'pr-ul' }, openQuestions.map(function (item, index) {
                    var text = stringifyItem(item)
                    if (!text) return null
                    return h('li', { key: 'open-' + index }, text)
                  })))
              : null)
        : null

      var readingPath = listOf(data.reading_path)
      var readingPathNode = readingPath.length
        ? h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('xrayReadingPath')),
            h('div', { className: 'pr-stack' }, readingPath.map(function (item, index) {
              if (typeof item === 'string') {
                return h('div', { key: 'path-' + index, className: 'pr-p' }, item.trim())
              }
              if (!item || typeof item !== 'object') return null
              var step = textOf(item.step) || textOf(item.text)
              var itemWhy = textOf(item.why)
              var page = Number(item.page)
              if (!step && !itemWhy) return null
              return h('div', { key: 'path-' + index, className: 'pr-block' },
                h('div', { className: 'pr-row' },
                  step ? h('span', { className: 'pr-p' }, step) : null,
                  Number.isFinite(page) ? pageBadge(page) : null),
                itemWhy ? h('div', { className: 'pr-muted' }, itemWhy) : null)
            })))
        : null

      var sections = [hero, tldrNode, qaNode, approachNode, findingsNode, xrayFiguresNode, termsNode, limitsNode, readingPathNode].filter(Boolean)
      var content = sections.length
        ? sections
        : h('div', { className: 'pr-card' }, h('div', { className: 'pr-muted' }, T('xrayEmptyData')))

      return h('div', { className: 'pr-pane-inner' },
        busy ? h(StatusLine, { text: statuses.length ? statuses[statuses.length - 1] : T('xrayLoading') }) : null,
        error ? h(ErrorBanner, { message: error, onRetry: function () { runXray(true) } }) : null,
        content,
        h('div', { className: 'pr-row' },
          h('button', {
            type: 'button',
            className: 'pr-btn pr-sm',
            disabled: busy,
            onClick: function () { runXray(true) },
          }, T('xrayRegenerate')),
          data._cached ? h('span', { className: 'pr-muted' }, T('xrayCached')) : null))
    }

    function TranslateTab(props) {
      var trans = props.trans || {}
      var notes = Array.isArray(trans.notes) ? trans.notes : EMPTY_LIST
      var hasContent = !!(trans.source || trans.text || trans.busy)

      if (!hasContent) {
        return h('div', { className: 'pr-pane-inner' },
          h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('translateTitle')),
            h('div', { className: 'pr-muted' }, T('translateEmpty'))))
      }

      return h('div', { className: 'pr-pane-inner' },
        trans.busy ? h(StatusLine, { text: trans.status || T('translating') }) : null,
        trans.error
          ? h(ErrorBanner, {
              message: trans.error,
              onRetry: function () { props.onTranslate(trans.source) },
              retryLabel: T('translateRetry'),
            })
          : null,
        h('div', { className: 'pr-card' },
          h('div', { className: 'pr-card-h' }, T('translateSource')),
          h('div', { className: 'pr-quote-text' }, trans.source || '')),
        h('div', { className: 'pr-card' },
          h('div', { className: 'pr-card-head' },
            h('span', { className: 'pr-card-h' }, T('translateResult')),
            h('div', { className: 'pr-row' },
              h('button', {
                type: 'button',
                className: 'pr-btn pr-sm',
                disabled: trans.busy || !trans.text,
                onClick: function () { props.onCopy(trans.text) },
              }, T('translateCopy')),
              h('button', {
                type: 'button',
                className: 'pr-btn pr-sm',
                disabled: trans.busy || !trans.source,
                onClick: function () { props.onTranslate(trans.source) },
              }, T('translateRetry')),
              h('button', {
                type: 'button',
                className: 'pr-btn pr-sm',
                disabled: !trans.source,
                onClick: function () { props.onDiscuss(trans.source) },
              }, T('translateToChat')))),
          trans.text
            ? h('div', { className: 'pr-translation' }, trans.text)
            : h('div', { className: 'pr-muted' }, trans.busy ? T('translating') : T('translateNoResult'))),
        notes.length
          ? h('div', { className: 'pr-card' },
              h('div', { className: 'pr-card-h' }, T('translateNotes')),
              h('div', { className: 'pr-stack' }, notes.map(function (note, index) {
                if (!note || typeof note !== 'object') return null
                var term = textOf(note.term)
                var zh = textOf(note.zh)
                var body = textOf(note.note) || textOf(note.explain)
                if (!term && !zh && !body) return null
                return h('div', { key: 'note-' + index, className: 'pr-note' },
                  h('div', { className: 'pr-note-head' },
                    term ? h('span', { className: 'pr-note-term' }, term) : null,
                    zh ? h('span', { className: 'pr-note-zh' }, zh) : null),
                  body ? h('div', { className: 'pr-note-body' }, body) : null)
              })))
          : null)
    }

    function ExplainTab(props) {
      var explain = props.explain || {}
      var target = explain.target || null
      var doc = props.doc
      var figure = null

      if (target) {
        if (target.kind === 'figure') {
          figure = findDocFigure(doc, target.label, Number.isFinite(Number(target.page)) ? Number(target.page) : undefined)
          if (!figure && target.figureId && doc && Array.isArray(doc.figures)) {
            for (var index = 0; index < doc.figures.length; index++) {
              if (doc.figures[index].id === target.figureId) {
                figure = doc.figures[index]
                break
              }
            }
          }
          // page.figures 识别到、但 /open 的 doc.figures 里没有的图：用点击时带上的快照兜底
          if (!figure && target.imageUrl) {
            figure = {
              id: target.figureId || '',
              page: Number(target.page) || 0,
              label: target.label || '',
              caption: target.caption || '',
              kind: 'image',
              rect: { x0: 0, y0: 0, x1: 1, y1: 1 },
              imageUrl: target.imageUrl,
            }
          }
        }
      }

      if (!target) {
        return h('div', { className: 'pr-pane-inner' },
          h('div', { className: 'pr-card' },
            h('div', { className: 'pr-card-h' }, T('explainTitle')),
            h('div', { className: 'pr-muted' }, T('explainEmpty'))))
      }

      var discussText = target.kind === 'figure'
        ? (figure ? (figure.caption || figure.label || '') : (target.caption || target.label || ''))
        : (target.text || '')

      return h('div', { className: 'pr-pane-inner' },
        explain.busy ? h(StatusLine, { text: explain.status || T('explaining') }) : null,
        explain.error
          ? h(ErrorBanner, {
              message: explain.error,
              onRetry: function () { props.onRetryExplain() },
              retryLabel: T('explainRetry'),
            })
          : null,
        target.kind === 'figure'
          ? h('div', { className: 'pr-card' },
              h('div', { className: 'pr-card-head' },
                h('span', { className: 'pr-card-h' }, target.label || tf(T, 'figureLabel', 1)),
                h('span', { className: 'pr-muted' }, tf(T, 'pageChip', (Number(target.page) || 0) + 1))),
              figure ? h(FigureImage, { doc: doc, figure: figure, width: 1200 }) : null,
              figure && figure.caption ? h('div', { className: 'pr-fig-cap' }, figure.caption) : null)
          : h('div', { className: 'pr-card' },
              h('div', { className: 'pr-card-head' },
                h('span', { className: 'pr-card-h' }, T('passageLabel')),
                h('span', { className: 'pr-muted' }, tf(T, 'pageChip', (Number(target.page) || 0) + 1))),
              h('div', { className: 'pr-quote-text' }, target.text || '')),
        h('div', { className: 'pr-card' },
          h('div', { className: 'pr-card-head' },
            h('span', { className: 'pr-card-h' }, T('explainTitle')),
            h('div', { className: 'pr-row' },
              h('button', {
                type: 'button',
                className: 'pr-btn pr-sm',
                disabled: !explain.text,
                onClick: function () { props.onCopy(explain.text) },
              }, T('copy')),
              h('button', {
                type: 'button',
                className: 'pr-btn pr-sm',
                disabled: explain.busy,
                onClick: function () { props.onRetryExplain() },
              }, T('explainRetry')),
              h('button', {
                type: 'button',
                className: 'pr-btn pr-sm',
                disabled: !discussText,
                onClick: function () { props.onDiscuss(discussText) },
              }, T('explainToChat')))),
          explain.text
            ? h(MarkdownView, { text: explain.text })
            : h('div', { className: 'pr-muted' }, explain.busy ? T('explaining') : T('explainEmpty'))))
    }

    function ChatMessageRow(props) {
      var message = props.message || {}
      var isUser = message.role === 'user'
      return h('div', { className: 'pr-msg ' + (isUser ? 'pr-msg-user' : 'pr-msg-ai') },
        h('div', { className: 'pr-msg-role' }, isUser ? T('you') : T('assistant')),
        // 纯文本渲染：论文/模型输出一律作为文本节点，绝不拼 HTML
        h('div', { className: 'pr-msg-bubble' }, message.content || (message.streaming ? '…' : '')))
    }

    function ChatFocusRow(props) {
      var chat = props.chat || {}
      var focus = chat.focus || createDefaultFocus()
      var chips = []
      if (focus.text) {
        chips.push(h('button', {
          key: 'focus-text',
          type: 'button',
          className: 'pr-chip',
          title: focus.text,
          onClick: function () { props.onClearFocus('text') },
        }, T('ctxText') + '：' + shorten(focus.text, 26)))
      }
      if (focus.term) {
        chips.push(h('button', {
          key: 'focus-term',
          type: 'button',
          className: 'pr-chip pr-chip-term',
          title: focus.term,
          onClick: function () { props.onClearFocus('term') },
        }, T('ctxTerm') + '：' + shorten(focus.term, 26)))
      }
      if (focus.figureId) {
        chips.push(h('button', {
          key: 'focus-figure',
          type: 'button',
          className: 'pr-chip',
          onClick: function () { props.onClearFocus('figureId') },
        }, T('ctxFigure') + '：' + focus.figureId))
      }
      if (focus.pageOn !== false) {
        chips.push(h('button', {
          key: 'focus-page',
          type: 'button',
          className: 'pr-chip',
          title: T('ctxClear'),
          onClick: function () { props.onClearFocus('page') },
        }, T('ctxPage') + '：' + (props.pageIndex + 1)))
      } else {
        chips.push(h('button', {
          key: 'focus-page-add',
          type: 'button',
          className: 'pr-chip',
          title: T('ctxPageAdd'),
          onClick: props.onRestorePage,
        }, '+ ' + T('ctxPage')))
      }
      return h('div', { className: 'pr-focus-row' },
        h('span', { className: 'pr-focus-label' }, T('chatContext') + '：'),
        chips)
    }

    function ChatTab(props) {
      var chat = props.chat || {}
      var messages = Array.isArray(chat.messages) ? chat.messages : EMPTY_LIST
      var listRef = React.useRef(null)

      React.useEffect(function () {
        var element = listRef.current
        if (element) element.scrollTop = element.scrollHeight
      }, [chat.messages, chat.busy])

      return h('div', { className: 'pr-chat' },
        h('div', { className: 'pr-chat-list', ref: listRef },
          messages.length
            ? messages.map(function (message, index) {
                return h(ChatMessageRow, { key: message.id || ('message-' + index), message: message })
              })
            : h('div', { className: 'pr-chat-empty' }, T('chatEmpty'))),
        chat.error
          ? h(ErrorBanner, { message: chat.error, onRetry: props.onRetryChat, retryLabel: T('chatRetry') })
          : null,
        h('div', { className: 'pr-composer' },
          h(ChatFocusRow, {
            chat: chat,
            pageIndex: props.pageIndex,
            onClearFocus: props.onClearFocus,
            onRestorePage: props.onRestorePage,
          }),
          h('textarea', {
            className: 'pr-textarea',
            rows: 3,
            value: chat.input || '',
            placeholder: T('chatPlaceholder'),
            'aria-label': T('chatPlaceholder'),
            onChange: function (event) { props.onInput(event.target.value) },
            onKeyDown: function (event) {
              if (event.key !== 'Enter' || event.shiftKey) return
              if (event.nativeEvent && event.nativeEvent.isComposing) return
              event.preventDefault()
              props.onSend()
            },
          }),
          h('div', { className: 'pr-composer-actions' },
            h('button', {
              type: 'button',
              className: 'pr-btn pr-sm',
              disabled: chat.busy || !messages.length,
              onClick: props.onClear,
            }, T('chatClear')),
            h('span', { className: 'pr-hint' }, chat.busy ? T('chatThinking') : (chat.stopped ? T('chatStopped') : '')),
            chat.busy
              ? h('button', { type: 'button', className: 'pr-btn pr-sm', onClick: props.onStop }, T('chatStop'))
              : h('button', {
                  type: 'button',
                  className: 'pr-btn pr-primary pr-sm',
                  disabled: !String(chat.input || '').trim(),
                  onClick: props.onSend,
                }, T('chatSend')))))
    }

    // ==========================================================================
    // 根组件：状态中枢（文档 / 页面 / 四个 tab / 流式请求 / 键盘）
    // ==========================================================================

    function ReaderBody() {
      var docState = React.useState(null)
      var doc = docState[0]
      var setDoc = docState[1]
      var recentState = React.useState(EMPTY_LIST)
      var recent = recentState[0]
      var setRecent = recentState[1]
      var healthState = React.useState({ state: 'loading', detail: '' })
      var health = healthState[0]
      var setHealth = healthState[1]
      var recentTickState = React.useState(0)
      var recentTick = recentTickState[0]
      var setRecentTick = recentTickState[1]
      var openBusyState = React.useState(false)
      var openBusy = openBusyState[0]
      var setOpenBusy = openBusyState[1]
      var openErrorState = React.useState('')
      var openError = openErrorState[0]
      var setOpenError = openErrorState[1]
      var openNoteState = React.useState('')
      var openNote = openNoteState[0]
      var setOpenNote = openNoteState[1]
      var pageIndexState = React.useState(0)
      var pageIndex = pageIndexState[0]
      var setPageIndex = pageIndexState[1]
      var pageState = React.useState(null)
      var page = pageState[0]
      var setPage = pageState[1]
      var pageBusyState = React.useState(false)
      var pageBusy = pageBusyState[0]
      var setPageBusy = pageBusyState[1]
      var pageErrorState = React.useState('')
      var pageError = pageErrorState[0]
      var setPageError = pageErrorState[1]
      var pageNonceState = React.useState(0)
      var pageNonce = pageNonceState[0]
      var setPageNonce = pageNonceState[1]
      var panelOpenState = React.useState(true)
      var panelOpen = panelOpenState[0]
      var setPanelOpen = panelOpenState[1]
      var tabState = React.useState('xray')
      var tab = tabState[0]
      var setTab = tabState[1]
      var selectionState = React.useState(null)
      var selection = selectionState[0]
      var setSelection = selectionState[1]
      var activeLineState = React.useState(-1)
      var activeLine = activeLineState[0]
      var setActiveLine = activeLineState[1]
      var toastState = React.useState('')
      var toast = toastState[0]
      var setToast = toastState[1]
      var xrayState = React.useState({ busy: false, error: '', data: null, statuses: EMPTY_LIST })
      var xray = xrayState[0]
      var setXray = xrayState[1]
      var transState = React.useState({ busy: false, error: '', source: '', text: '', notes: EMPTY_LIST, status: '', done: false })
      var trans = transState[0]
      var setTrans = transState[1]
      var explainState = React.useState({ busy: false, error: '', target: null, text: '', status: '', done: false })
      var explain = explainState[0]
      var setExplain = explainState[1]
      var chatState = React.useState({ messages: EMPTY_LIST, input: '', busy: false, stopped: false, error: '', focus: createDefaultFocus() })
      var chat = chatState[0]
      var setChat = chatState[1]

      var storage = React.useMemo(function () { return getBrowserStorage() }, [])
      var pageCache = React.useRef(null)
      if (pageCache.current === null) pageCache.current = new Map()
      var fileInputRef = React.useRef(null)
      var retryOpenRef = React.useRef(null)
      var aborts = React.useRef({ xray: null, translate: null, explain: null, chat: null })
      var toastTimer = React.useRef(0)
      var docId = doc ? doc.docId : null

      var pageCount = doc ? Math.max(1, doc.pageCount || 1) : 1

      function abortStream(kind) {
        var controller = aborts.current[kind]
        if (controller && typeof controller.abort === 'function') {
          try { controller.abort() } catch (error) { /* ignore */ }
        }
        aborts.current[kind] = null
      }

      function abortStreams() {
        abortStream('xray')
        abortStream('translate')
        abortStream('explain')
        abortStream('chat')
      }

      function showToast(message) {
        var text = plainText(message, 240)
        if (!text) return
        setToast(text)
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(function () {
          toastTimer.current = 0
          setToast('')
        }, 1900)
      }

      function clearNativeSelection() {
        try {
          if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return
          var hostSelection = window.getSelection()
          if (hostSelection && typeof hostSelection.removeAllRanges === 'function') hostSelection.removeAllRanges()
        } catch (error) { /* ignore */ }
      }

      function clearSelectionState() {
        setSelection(null)
        clearNativeSelection()
      }

      function goPage(nextIndex) {
        if (!doc) return
        var target = Math.max(0, Math.min(pageCount - 1, Math.floor(Number(nextIndex) || 0)))
        if (target === pageIndex) return
        setActiveLine(-1)
        clearSelectionState()
        setPageIndex(target)
      }

      function acceptDoc(raw) {
        var normalized
        try {
          normalized = normalizeDoc(raw)
        } catch (error) {
          setOpenBusy(false)
          setOpenNote('')
          setOpenError(formatError(error) || T('openFailed'))
          return
        }
        abortStreams()
        pageCache.current = new Map()
        setDoc(normalized)
        setPageIndex(0)
        setPage(null)
        setPageBusy(true)
        setPageError('')
        setPageNonce(0)
        setOpenBusy(false)
        setOpenNote('')
        setOpenError('')
        setTab('xray')
        setPanelOpen(true)
        setActiveLine(-1)
        setXray({ busy: false, error: '', data: null, statuses: EMPTY_LIST })
        setTrans({ busy: false, error: '', source: '', text: '', notes: EMPTY_LIST, status: '', done: false })
        setExplain({ busy: false, error: '', target: null, text: '', status: '', done: false })
        setChat({
          messages: readChatHistory(storage, normalized.docId).map(function (message) {
            return { id: nextMessageId(), role: message.role, content: message.content }
          }),
          input: '',
          busy: false,
          stopped: false,
          error: '',
          focus: createDefaultFocus(),
        })
        clearSelectionState()
        requestJson(API + '/recent')
          .then(function (data) {
            setRecent(data && Array.isArray(data.items) ? data.items : EMPTY_LIST)
          })
          .catch(function () { /* 最近列表是锦上添花，失败不影响阅读 */ })
      }

      async function openPath(rawPath) {
        if (openBusy) return
        var path = plainText(rawPath, 4000).trim()
        if (!path) {
          setOpenError(T('emptyPath'))
          return
        }
        retryOpenRef.current = function () { openPath(path) }
        setOpenBusy(true)
        setOpenError('')
        setOpenNote(T('opening'))
        try {
          var data = await requestJson(API + '/open', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: path }),
          })
          acceptDoc(data && data.doc)
        } catch (error) {
          setOpenBusy(false)
          setOpenNote('')
          setOpenError(formatError(error) || T('openFailed'))
        }
      }

      async function openDocId(docIdValue) {
        if (openBusy) return
        var id = plainText(docIdValue, 200).trim()
        if (!id) return
        retryOpenRef.current = function () { openDocId(id) }
        setOpenBusy(true)
        setOpenError('')
        setOpenNote(T('opening'))
        try {
          var data = await requestJson(API + '/open', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ docId: id }),
          })
          acceptDoc(data && data.doc)
        } catch (error) {
          setOpenBusy(false)
          setOpenNote('')
          setOpenError(formatError(error) || T('openFailed'))
        }
      }

      async function uploadFile(file) {
        if (!file || openBusy) return
        if (!isPdfFile(file)) {
          setOpenError(T('notPdf'))
          return
        }
        retryOpenRef.current = function () { uploadFile(file) }
        setOpenBusy(true)
        setOpenError('')
        setOpenNote(T('uploading'))
        try {
          var data = await requestJson(API + '/upload', {
            method: 'POST',
            headers: {
              // CONTRACT 2.3：raw body = PDF 字节；文件名放在 x-paper-name（URI 编码）
              'content-type': 'application/pdf',
              'x-paper-name': encodeURIComponent(file.name || 'paper.pdf'),
            },
            body: file,
          })
          acceptDoc(data && data.doc)
        } catch (error) {
          setOpenBusy(false)
          setOpenNote('')
          setOpenError(formatError(error) || T('uploadFailed'))
        }
      }

      function handleFileChange(event) {
        var input = event.target
        var file = input && input.files && input.files[0] ? input.files[0] : null
        if (input) input.value = ''
        if (file) uploadFile(file)
      }

      function pickFile() {
        var input = fileInputRef.current
        if (input && typeof input.click === 'function') input.click()
      }

      async function handleCopy(text) {
        var ok = await copyTextToClipboard(text)
        showToast(ok ? T('copied') : T('copyFailed'))
      }

      function runXray(force) {
        if (!doc) return
        abortStream('xray')
        setTab('xray')
        setPanelOpen(true)
        setXray(function (previous) {
          return {
            busy: true,
            error: '',
            data: force ? null : previous.data,
            statuses: EMPTY_LIST,
          }
        })
        var stream = openStream(API + '/xray', { docId: doc.docId, force: !!force }, function (event) {
          if (!event || typeof event !== 'object') return
          if (event.type === 'status') {
            var message = plainText(event.message, 240)
            if (message) {
              setXray(function (previous) {
                return { ...previous, statuses: previous.statuses.concat([message]).slice(-5) }
              })
            }
            return
          }
          if (event.type === 'result') {
            var nextData = event.xray && typeof event.xray === 'object' ? event.xray : null
            setXray(function (previous) {
              return { busy: false, error: '', data: nextData || previous.data, statuses: previous.statuses }
            })
            return
          }
          if (event.type === 'error') {
            setXray(function (previous) {
              return { ...previous, busy: false, error: plainText(event.message, 400) || T('xrayFailed') }
            })
            return
          }
          if (event.type === 'done') {
            setXray(function (previous) { return { ...previous, busy: false } })
            return 'stop'
          }
        })
        aborts.current.xray = stream.controller
        stream.done
          .catch(function (error) {
            // 停止/切文档/被新请求顶掉导致的中断是正常操作，不显示错误条
            if (isAbortError(error)) return
            // 过期流的迟到错误不能写脏当前请求的状态
            if (aborts.current.xray !== stream.controller) return
            setXray(function (previous) { return { ...previous, busy: false, error: formatError(error) || T('xrayFailed') } })
          })
          .finally(function () {
            if (aborts.current.xray === stream.controller) aborts.current.xray = null
          })
      }

      function translateText(rawText, context) {
        if (!doc) return
        var source = plainText(rawText, 12000).trim()
        if (!source) {
          showToast(T('noTextSelected'))
          return
        }
        abortStream('translate')
        setTab('translate')
        setPanelOpen(true)
        setTrans({ busy: true, error: '', source: source, text: '', notes: EMPTY_LIST, status: '', done: false })
        var sink = createDeltaSink(function (chunk) {
          setTrans(function (previous) { return { ...previous, text: previous.text + chunk } })
        })
        var body = { text: source, targetLang: 'zh-CN' }
        if (context) body.context = plainText(context, 4000)
        var stream = openStream(API + '/translate', body, function (event) {
          if (!event || typeof event !== 'object') return
          if (event.type === 'delta') {
            var delta = typeof event.text === 'string' ? event.text : (typeof event.delta === 'string' ? event.delta : '')
            sink.push(delta)
            setTrans(function (previous) { return previous.status ? { ...previous, status: '' } : previous })
            return
          }
          if (event.type === 'status') {
            var message = plainText(event.message, 240)
            if (message) setTrans(function (previous) { return { ...previous, status: message } })
            return
          }
          if (event.type === 'result') {
            sink.cancel()
            var translation = typeof event.translation === 'string' ? event.translation : ''
            var notes = Array.isArray(event.notes) ? event.notes.filter(Boolean).slice(0, 80) : EMPTY_LIST
            setTrans(function (previous) {
              return { ...previous, text: translation || previous.text, notes: notes, busy: false, done: true, status: '' }
            })
            return
          }
          if (event.type === 'error') {
            sink.cancel()
            setTrans(function (previous) {
              return { ...previous, busy: false, status: '', error: plainText(event.message, 400) || T('translateFailed') }
            })
            return
          }
          if (event.type === 'done') {
            sink.flush()
            setTrans(function (previous) { return { ...previous, busy: false, done: true } })
            return 'stop'
          }
        })
        aborts.current.translate = stream.controller
        stream.done
          .catch(function (error) {
            sink.cancel() // 先丢掉旧 token，避免中断后追加进新译文
            if (isAbortError(error)) return
            if (aborts.current.translate !== stream.controller) return
            setTrans(function (previous) {
              return { ...previous, busy: false, error: formatError(error) || T('translateFailed') }
            })
          })
          .finally(function () {
            if (aborts.current.translate === stream.controller) aborts.current.translate = null
          })
      }

      function requestExplain(target) {
        if (!doc || !target) return
        abortStream('explain')
        setTab('explain')
        setPanelOpen(true)
        setExplain({ busy: true, error: '', target: target, text: '', status: '', done: false })
        var sink = createDeltaSink(function (chunk) {
          setExplain(function (previous) { return { ...previous, text: previous.text + chunk } })
        })
        var body
        if (target.kind === 'figure') {
          body = { docId: doc.docId, kind: 'figure', figureId: target.figureId }
        } else {
          body = Object.assign({
            docId: doc.docId,
            kind: 'passage',
            page: Number.isFinite(Number(target.page)) ? Math.max(0, Math.floor(Number(target.page))) : pageIndex,
            text: plainText(target.text, 12000),
          }, target.question ? { question: plainText(target.question, 2000) } : null)
        }
        var stream = openStream(API + '/explain', body, function (event) {
          if (!event || typeof event !== 'object') return
          if (event.type === 'delta') {
            var delta = typeof event.text === 'string' ? event.text : (typeof event.delta === 'string' ? event.delta : '')
            sink.push(delta)
            setExplain(function (previous) { return previous.status ? { ...previous, status: '' } : previous })
            return
          }
          if (event.type === 'status') {
            var message = plainText(event.message, 240)
            if (message) setExplain(function (previous) { return { ...previous, status: message } })
            return
          }
          if (event.type === 'result') {
            sink.cancel()
            var explanation = typeof event.explanation === 'string' ? event.explanation : ''
            setExplain(function (previous) {
              return { ...previous, text: explanation || previous.text, busy: false, done: true, status: '' }
            })
            return
          }
          if (event.type === 'error') {
            sink.cancel()
            setExplain(function (previous) {
              return { ...previous, busy: false, status: '', error: plainText(event.message, 400) || T('explainFailed') }
            })
            return
          }
          if (event.type === 'done') {
            sink.flush()
            setExplain(function (previous) { return { ...previous, busy: false, done: true } })
            return 'stop'
          }
        })
        aborts.current.explain = stream.controller
        stream.done
          .catch(function (error) {
            sink.cancel() // 先丢掉旧 token，避免中断后追加进新解释
            if (isAbortError(error)) return
            if (aborts.current.explain !== stream.controller) return
            setExplain(function (previous) {
              return { ...previous, busy: false, error: formatError(error) || T('explainFailed') }
            })
          })
          .finally(function () {
            if (aborts.current.explain === stream.controller) aborts.current.explain = null
          })
      }

      function explainFigure(figure) {
        if (!figure) return
        updateFocus({ figureId: figure.id })
        requestExplain({
          kind: 'figure',
          figureId: figure.id,
          label: figure.label || '',
          page: Number.isFinite(Number(figure.page)) ? Number(figure.page) : pageIndex,
          caption: figure.caption || '',
          imageUrl: figure.imageUrl || '',
        })
      }

      function explainSelection() {
        if (!selection) {
          showToast(T('noTextSelected'))
          return
        }
        var text = selection.text
        clearSelectionState()
        requestExplain({ kind: 'passage', page: pageIndex, text: text })
      }

      function updateFocus(patch) {
        setChat(function (previous) {
          return { ...previous, focus: { ...createDefaultFocus(), ...previous.focus, ...patch } }
        })
      }

      function discussText(rawText) {
        var text = plainText(rawText, 4000).trim()
        if (!text) {
          showToast(T('noTextSelected'))
          return
        }
        updateFocus({ text: text })
        setTab('chat')
        setPanelOpen(true)
      }

      function discussSelection() {
        if (!selection) {
          showToast(T('noTextSelected'))
          return
        }
        var text = selection.text
        clearSelectionState()
        discussText(text)
      }

      function discussTerm(term) {
        var value = plainText(term, 200).trim()
        if (!value) return
        updateFocus({ term: value })
        setTab('chat')
        setPanelOpen(true)
        setChat(function (previous) {
          return { ...previous, input: previous.input ? previous.input : tf(T, 'termPrompt', value) }
        })
      }

      function clearFocusField(field) {
        if (field === 'page') {
          setChat(function (previous) { return { ...previous, focus: { ...previous.focus, pageOn: false } } })
          return
        }
        setChat(function (previous) { return { ...previous, focus: { ...previous.focus, [field]: '' } } })
      }

      function restorePageFocus() {
        setChat(function (previous) { return { ...previous, focus: { ...previous.focus, pageOn: true } } })
      }

      function setChatInput(value) {
        setChat(function (previous) { return { ...previous, input: String(value == null ? '' : value), stopped: false } })
      }

      function patchMessage(state, id, patch) {
        return {
          ...state,
          messages: state.messages.map(function (message) {
            return message.id === id ? patch(message) : message
          }),
        }
      }

      function buildFocus() {
        var focus = chat.focus || createDefaultFocus()
        var output = {}
        if (focus.text) output.text = focus.text
        if (focus.term) output.term = focus.term
        if (focus.figureId) output.figureId = focus.figureId
        if (focus.pageOn !== false) output.page = pageIndex
        return output
      }

      function sendChat(textOverride, baseMessages) {
        if (!doc || chat.busy) return
        var text = plainText(textOverride != null ? textOverride : chat.input, 20000).trim()
        if (!text) return
        var base = Array.isArray(baseMessages) ? baseMessages : chat.messages
        var userMessage = { id: nextMessageId(), role: 'user', content: text }
        var replyId = nextMessageId()
        var replyMessage = { id: replyId, role: 'assistant', content: '', streaming: true }
        var history = base.concat([userMessage])
        setChat(function (previous) {
          return { ...previous, input: '', busy: true, stopped: false, error: '', messages: base.concat([userMessage, replyMessage]) }
        })
        var sink = createDeltaSink(function (chunk) {
          setChat(function (previous) {
            return patchMessage(previous, replyId, function (message) {
              return { ...message, content: message.content + chunk }
            })
          })
        })
        abortStream('chat')
        var stream = openStream(API + '/chat', {
          docId: doc.docId,
          messages: history.map(function (message) { return { role: message.role, content: message.content } }),
          focus: buildFocus(),
        }, function (event) {
          if (!event || typeof event !== 'object') return
          if (event.type === 'delta') {
            var delta = typeof event.text === 'string' ? event.text : (typeof event.delta === 'string' ? event.delta : '')
            sink.push(delta)
            return
          }
          if (event.type === 'status') return
          if (event.type === 'result') {
            sink.cancel()
            var reply = typeof event.reply === 'string' ? event.reply : ''
            setChat(function (previous) {
              var nextState = patchMessage(previous, replyId, function (message) {
                return { ...message, content: reply || message.content, streaming: false }
              })
              return { ...nextState, busy: false }
            })
            return
          }
          if (event.type === 'error') {
            sink.cancel()
            setChat(function (previous) {
              var nextState = patchMessage(previous, replyId, function (message) {
                return { ...message, streaming: false }
              })
              return { ...nextState, busy: false, error: plainText(event.message, 400) || T('chatFailed') }
            })
            return
          }
          if (event.type === 'done') {
            sink.flush()
            setChat(function (previous) {
              var nextState = patchMessage(previous, replyId, function (message) {
                return { ...message, streaming: false }
              })
              return { ...nextState, busy: false }
            })
            return 'stop'
          }
        })
        aborts.current.chat = stream.controller
        stream.done
          .catch(function (error) {
            sink.cancel() // 先丢掉旧 token，避免中断后追加进新回复
            if (isAbortError(error)) return
            if (aborts.current.chat !== stream.controller) return
            setChat(function (previous) {
              var nextState = patchMessage(previous, replyId, function (message) {
                return { ...message, streaming: false }
              })
              return { ...nextState, busy: false, error: formatError(error) || T('chatFailed') }
            })
          })
          .finally(function () {
            if (aborts.current.chat === stream.controller) aborts.current.chat = null
          })
      }

      function stopChat() {
        abortStream('chat')
        setChat(function (previous) {
          return {
            ...previous,
            busy: false,
            stopped: true,
            messages: previous.messages.map(function (message) {
              return message.streaming ? { ...message, streaming: false } : message
            }),
          }
        })
      }

      function clearChat() {
        stopChat()
        if (docId && storage) writeChatHistory(storage, docId, [])
        setChat(function (previous) {
          return { ...previous, messages: EMPTY_LIST, input: '', error: '', busy: false, stopped: false }
        })
      }

      function retryChat() {
        if (chat.busy) return
        var messages = chat.messages
        var lastUserIndex = -1
        for (var index = messages.length - 1; index >= 0; index--) {
          if (messages[index].role === 'user') {
            lastUserIndex = index
            break
          }
        }
        if (lastUserIndex < 0) {
          clearChat()
          return
        }
        var text = messages[lastUserIndex].content
        var base = messages.slice(0, lastUserIndex)
        setChat(function (previous) { return { ...previous, error: '' } })
        sendChat(text, base)
      }

      // ---- effects ----

      // 换页拉 /page（带 AbortController；切页/重试时取消上一发）
      React.useEffect(function () {
        if (!docId) return undefined
        var cached = pageCache.current.get(pageIndex)
        if (cached) {
          setPage(cached)
          setPageBusy(false)
          setPageError('')
          return undefined
        }
        var cancelled = false
        var controller = new AbortController()
        setPageBusy(true)
        setPageError('')
        setPage(null)
        requestJson(API + '/page?docId=' + encodeURIComponent(docId) + '&n=' + pageIndex, { signal: controller.signal })
          .then(function (data) {
            if (cancelled) return
            var normalized = normalizePage(data && data.page)
            if (!normalized) throw new Error(T('pageFailed'))
            pageCache.current.set(pageIndex, normalized)
            setPage(normalized)
            setPageBusy(false)
          })
          .catch(function (error) {
            if (cancelled || isAbortError(error)) return
            setPageError(formatError(error) || T('pageFailed'))
            setPageBusy(false)
          })
        return function () {
          cancelled = true
          controller.abort()
        }
      }, [docId, pageIndex, pageNonce])

      // 空态：健康检查 + 最近打开列表
      React.useEffect(function () {
        if (docId) return undefined
        var cancelled = false
        setHealth(function (previous) { return { state: 'loading', detail: previous.detail || '' } })
        requestJson(API + '/health')
          .then(function (data) {
            if (cancelled) return
            var engine = data && data.engine && typeof data.engine === 'object' ? data.engine : {}
            var engineLabel = engine.pymupdf ? 'PyMuPDF' : (engine.pdftotext ? 'pdftotext' : '')
            if (engineLabel) setHealth({ state: 'ok', detail: engineLabel })
            else setHealth({ state: 'warn', detail: T('engineMissing') })
          })
          .catch(function (error) {
            if (!cancelled) setHealth({ state: 'error', detail: formatError(error) })
          })
        requestJson(API + '/recent')
          .then(function (data) {
            if (!cancelled) setRecent(data && Array.isArray(data.items) ? data.items : EMPTY_LIST)
          })
          .catch(function () {
            if (!cancelled) setRecent(EMPTY_LIST)
          })
        return function () { cancelled = true }
      }, [docId, recentTick])

      // 讨论历史：只在非流式状态落盘（键 dsh-paper-reader:chat:<docId>，最多 40 条）
      React.useEffect(function () {
        if (!docId || !storage || chat.busy) return
        writeChatHistory(storage, docId, chat.messages)
      }, [docId, storage, chat.messages, chat.busy])

      // 卸载：中断所有流 + 清 toast timer
      React.useEffect(function () {
        return function () {
          abortStreams()
          if (toastTimer.current) clearTimeout(toastTimer.current)
        }
      }, [])

      // 键盘：←/→ 翻页（输入框内不抢），Esc 清选中/浮动条
      React.useEffect(function () {
        function handleKeyDown(event) {
          if (event.key === 'Escape') {
            clearSelectionState()
            setActiveLine(-1)
            return
          }
          var target = event.target
          var tagName = target && target.tagName ? target.tagName : ''
          var typing = tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT' || (target && target.isContentEditable)
          if (typing || event.metaKey || event.ctrlKey || event.altKey) return
          if (!doc) return
          if (event.key === 'ArrowLeft') {
            event.preventDefault()
            goPage(pageIndex - 1)
          } else if (event.key === 'ArrowRight') {
            event.preventDefault()
            goPage(pageIndex + 1)
          }
        }
        window.addEventListener('keydown', handleKeyDown)
        return function () { window.removeEventListener('keydown', handleKeyDown) }
      }, [doc, pageIndex, pageCount])

      var inspectorProps = {
        doc: doc,
        tab: tab,
        onTab: setTab,
        pageIndex: pageIndex,
        xray: xray,
        trans: trans,
        explain: explain,
        chat: chat,
        onRunXray: runXray,
        onJumpPage: goPage,
        onTerm: discussTerm,
        onTranslate: translateText,
        onRetryExplain: function () { if (explain.target) requestExplain(explain.target) },
        onCopy: handleCopy,
        onDiscuss: discussText,
        onExplainFigure: explainFigure,
        onRetryChat: retryChat,
        onInput: setChatInput,
        onSend: function () { sendChat() },
        onStop: stopChat,
        onClear: clearChat,
        onClearFocus: clearFocusField,
        onRestorePage: restorePageFocus,
      }

      return h('div', { className: 'pr-root' },
        h('style', { 'data-plugin': 'dsh-paper-reader' }, CSS),
        h(TopBar, {
          doc: doc,
          pageIndex: pageIndex,
          pageCount: pageCount,
          panelOpen: panelOpen,
          openBusy: openBusy,
          xrayBusy: !!xray.busy,
          onPickFile: pickFile,
          onRunXray: function () { runXray(false) },
          onTogglePanel: function () { setPanelOpen(function (previous) { return !previous }) },
          onGoPage: goPage,
        }),
        h('input', {
          ref: fileInputRef,
          type: 'file',
          accept: 'application/pdf,.pdf',
          style: { display: 'none' },
          tabIndex: -1,
          'aria-hidden': 'true',
          onChange: handleFileChange,
        }),
        doc
          ? h('div', { className: 'pr-body' },
              h(ThumbRail, { doc: doc, pageIndex: pageIndex, onSelect: goPage }),
              h(PageView, {
                doc: doc,
                page: page,
                pageIndex: pageIndex,
                pageBusy: pageBusy,
                pageError: pageError,
                activeLine: activeLine,
                onActiveLine: setActiveLine,
                onRetryPage: function () { setPageNonce(function (previous) { return previous + 1 }) },
                onSelectionChange: setSelection,
                onTranslate: function (text) { clearSelectionState(); translateText(text) },
                onDiscuss: function (text) { clearSelectionState(); discussText(text) },
                onExplainFigure: explainFigure,
                onCopy: handleCopy,
              }),
              panelOpen ? h(Inspector, inspectorProps) : null)
          : h(EmptyState, {
              recent: recent,
              health: health,
              openBusy: openBusy,
              openNote: openNote,
              openError: openError,
              onPickFile: pickFile,
              onOpenPath: openPath,
              onOpenDocId: openDocId,
              onUploadFile: uploadFile,
              onRetryOpen: function () {
                var retry = retryOpenRef.current
                if (typeof retry === 'function') retry()
              },
              onRetryHealth: function () { setRecentTick(function (previous) { return previous + 1 }) },
            }),
        selection
          ? h(FloatingBar, {
              selection: selection,
              onTranslate: function (text) { clearSelectionState(); translateText(text) },
              onExplain: function (text) { clearSelectionState(); requestExplain({ kind: 'passage', page: pageIndex, text: text }) },
              onDiscuss: function (text) { clearSelectionState(); discussText(text) },
              onCopy: function (text) { handleCopy(text) },
            })
          : null,
        toast ? h('div', { className: 'pr-toast', role: 'status' }, toast) : null)
    }

    function ReaderPage() {
      return h(PluginErrorBoundary, null, h(ReaderBody))
    }

    function SidebarIcon(props) {
      return h(PluginErrorBoundary, { mini: true }, h(SidebarGlyph, { size: props && props.size }))
    }

    // ==========================================================================
    // 插件入口：locale 字典 + 两个槽
    // ==========================================================================

    function apply(ctx) {
      var locale = ctx.locale
      if (locale && typeof locale.register === 'function') {
        var registerDictionaries = function () {
          try {
            return locale.register(NS, { zh: DICT_ZH, en: DICT_EN })
          } catch (error) {
            warnPlugin('failed to register locale dictionaries', error)
            return undefined
          }
        }
        try {
          if (typeof ctx.effect === 'function') ctx.effect(registerDictionaries, 'dsh-paper-reader: locale')
          else registerDictionaries()
        } catch (error) {
          warnPlugin('failed to install locale effect', error)
        }
        T = createTranslator(locale)
      }

      var slots = ctx.slots
      if (!slots && typeof ctx.get === 'function') {
        try {
          slots = ctx.get('slots')
        } catch (error) {
          slots = null
        }
      }
      if (!slots || typeof slots.register !== 'function' || typeof slots.inject !== 'function') {
        warnPlugin('slots service unavailable; UI not registered')
        return
      }

      // inject/register 的返回值可能是函数，也可能是 undefined：统一收拢，卸载时逐个清掉。
      var disposers = []
      function keep(handle) {
        if (typeof handle === 'function') disposers.push(handle)
        return handle
      }

      try {
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              while (disposers.length) {
                var dispose = disposers.pop()
                try {
                  dispose()
                } catch (error) {
                  /* 单个 disposer 失败不影响其它 */
                }
              }
            }
          }, 'dsh-paper-reader: slot disposers')
        }
      } catch (error) {
        warnPlugin('failed to install slot cleanup', error)
      }

      try {
        keep(slots.inject('main', function () {
          return keep(slots.register({ name: 'main', key: 'paper-reader', locale: NS }, ReaderPage))
        }))
      } catch (error) {
        warnPlugin('failed to register main slot', error)
      }

      try {
        keep(slots.inject('sidebar.panellist', function () {
          return keep(slots.register({
            name: 'sidebar.panellist',
            id: 'paper-reader',
            order: 2,
            label: function () { return T('nav') },
            locale: NS,
          }, SidebarIcon))
        }))
      } catch (error) {
        warnPlugin('failed to register sidebar.panellist slot', error)
      }
    }

    // __test__ 只是自测/联调口（宿主不消费）：纯函数 + 组件引用。
    // 可以用假 React/假 ctx 在 node 里把每个界面状态渲染一遍，抓渲染期引用错误。
    return {
      name: NS,
      inject: ['slots', 'locale'],
      apply: apply,
      __test__: Object.assign({}, PR_TEST, {
        components: {
          ReaderPage: ReaderPage,
          ReaderBody: ReaderBody,
          TopBar: TopBar,
          EmptyState: EmptyState,
          ThumbRail: ThumbRail,
          PageView: PageView,
          FloatingBar: FloatingBar,
          Inspector: Inspector,
          XrayTab: XrayTab,
          TranslateTab: TranslateTab,
          ExplainTab: ExplainTab,
          ChatTab: ChatTab,
          ChatFocusRow: ChatFocusRow,
          SidebarIcon: SidebarIcon,
          PluginErrorBoundary: PluginErrorBoundary,
        },
        data: {
          requestJson: requestJson,
          openStream: openStream,
          createDeltaSink: createDeltaSink,
          normalizeDoc: normalizeDoc,
          normalizePage: normalizePage,
          normalizeFigure: normalizeFigure,
          findDocFigure: findDocFigure,
          pageImageUrl: pageImageUrl,
          figureImageUrl: figureImageUrl,
        },
      }),
    }
  }

  // ==========================================================================
  // 顶层守卫：node 里只暴露纯函数给单测；浏览器里注册 Client 模块。
  // ==========================================================================

  if (typeof window === 'undefined') {
    globalThis.__PR_TEST__ = PR_TEST
  } else if (window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({ id: NS, factory: factory })
  }
})()
