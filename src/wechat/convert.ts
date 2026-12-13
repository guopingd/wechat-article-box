/**
 * 微信文章 HTML → Markdown
 *
 * 管线：JSDOM 解析 → 提取元信息 → 清洗 #js_content → turndown(+gfm) 转 MD → 后处理
 *
 * 微信特化处理：
 * - 图片懒加载：真实地址在 img[data-src]，转换前回填到 src
 * - 视频号/小程序 iframe、音频组件：无法转 MD，替换为占位引用块
 * - 文末二维码/关注按钮/广告等噪声节点：按选择器移除
 * - 只含 <br> 的空段落、空 section/span：多轮清除，避免产出大量空行
 */
import { JSDOM } from 'jsdom'
import TurndownService from 'turndown'
import { gfm } from 'turndown-plugin-gfm'
import { WeChatError } from './fetch.js'

export interface ArticleMeta {
  title: string
  /** 公众号名称 */
  account: string
  /** 文章作者（可能为空） */
  author: string
  /** 发布时间，ISO 字符串；解析不出为 null */
  publishTime: string | null
  sourceUrl: string
}

export interface ArticleImage {
  /** 原始外链（mmbiz.qpic.cn 等） */
  url: string
  alt: string
  /** 文档内顺序（从 0 起） */
  order: number
}

export interface ConvertResult {
  meta: ArticleMeta
  /** 完整 Markdown（含元信息头，图片为微信外链） */
  markdown: string
  /** 文档内的图片清单（去重后按出现顺序） */
  images: ArticleImage[]
}

/** 转换时 turndown 依赖 DOM 全局对象，每次转换前指向当前 JSDOM 窗口 */
function bindDomGlobals(win: JSDOM['window']): void {
  const g = globalThis as Record<string, unknown>
  g.window = win
  g.document = win.document
  g.Node = win.Node
  g.HTMLElement = win.HTMLElement
  g.HTMLAnchorElement = win.HTMLAnchorElement
}

export function convertArticle(html: string, sourceUrl: string): ConvertResult {
  const dom = new JSDOM(html)
  const doc = dom.window.document
  bindDomGlobals(dom.window)

  const meta = extractMeta(doc, html, sourceUrl)

  const content = doc.querySelector('#js_content')
  if (!content) {
    throw new WeChatError('解析失败：页面中没有 #js_content 正文节点')
  }

  cleanContent(doc, content)
  const images = collectImages(content)

  const turndown = createTurndown()
  let md = turndown.turndown(content as never)

  md = postProcess(md)

  const markdown = buildDocument(meta, md, sourceUrl)
  return { meta, markdown, images }
}

// ==================== 元信息 ====================

function extractMeta(doc: Document, html: string, sourceUrl: string): ArticleMeta {
  const text = (sel: string) =>
    (doc.querySelector(sel)?.textContent ?? '').replace(/\s+/g, ' ').trim()
  const metaContent = (sel: string) => doc.querySelector(sel)?.getAttribute('content')?.trim() ?? ''

  // 标题：#activity-name → og:title → var msg_title → 兜底
  let title = text('#activity-name')
  if (!title) title = metaContent('meta[property="og:title"]')
  if (!title) {
    const m = html.match(/var\s+msg_title\s*=\s*'([^']*)'/)
    if (m) title = unescapeHtml(m[1])
  }
  if (!title) title = metaContent('meta[name="twitter:title"]')
  title = title.replace(/\s+/g, ' ').trim() || '未命名文章'

  // 公众号名称：#js_name → var nickname → og:site_name
  let account = text('#js_name')
  if (!account) {
    const m = html.match(/var\s+nickname\s*=\s*htmlDecode\("([^"]*)"\)/)
    if (m) account = unescapeHtml(m[1])
  }
  if (!account) account = metaContent('meta[property="og:site_name"]')

  // 作者：meta[name=author] → var author → 空
  let author = metaContent('meta[name="author"]')
  if (!author) {
    const m = html.match(/var\s+author\s*=\s*'([^']*)'/)
    if (m) author = unescapeHtml(m[1])
  }

  // 发布时间：var ct（unix 秒）→ var createTime → #publish_time 文本
  let publishTime: string | null = null
  const ct = html.match(/var\s+ct\s*=\s*"?(\d{9,13})"?/)
  if (ct) {
    const ts = ct[1].length > 10 ? Number(ct[1]) : Number(ct[1]) * 1000
    publishTime = new Date(ts).toISOString()
  } else {
    const m = html.match(/var\s+createTime\s*=\s*'([^']+)'/)
    if (m) {
      const d = new Date(m[1].replace(' ', 'T'))
      if (!Number.isNaN(d.getTime())) publishTime = d.toISOString()
    }
    if (!publishTime) {
      const pt = text('#publish_time')
      if (pt) {
        const d = new Date(pt.replace(' ', 'T'))
        if (!Number.isNaN(d.getTime())) publishTime = d.toISOString()
      }
    }
  }

  return { title, account, author, publishTime, sourceUrl }
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

function safeCodePoint(n: number): string {
  try {
    return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''
  } catch {
    return ''
  }
}

// ==================== 正文清洗 ====================

/** 噪声选择器：二维码、关注引导、广告、文末推荐等 */
const NOISE_SELECTORS = [
  '#js_tags',
  '.qr_code_pc',
  '.qr_code_tips',
  '#reward_area',
  '.reward_area',
  '.rich_media_tool',
  '.follow_nugget',
  '.rich_media_meta__list',
  '.mp-original-alt__button',
  '.mp_original_alt__button',
  '.discuss_tab',
  '.rich_media_content_img_arrow',
  '.link_description',
  '.pay_ear',
  '.read_action',
]

function cleanContent(doc: Document, content: Element): void {
  content.querySelectorAll('script, style, link, meta, noscript').forEach((n) => n.remove())

  for (const sel of NOISE_SELECTORS) {
    try {
      content.querySelectorAll(sel).forEach((n) => n.remove())
    } catch {
      /* 选择器非法时跳过 */
    }
  }

  // iframe（视频号/小程序/外部卡片）：替换为占位引用块
  content.querySelectorAll('iframe').forEach((f) => {
    const src = f.getAttribute('src') ?? ''
    const note = doc.createElement('blockquote')
    note.textContent = `📺 内嵌内容（视频/小程序卡片）无法转换为 Markdown${src ? `：${src}` : ''}`
    f.replaceWith(note)
  })

  // 音频组件（公众号语音消息）
  content.querySelectorAll('mp-common-mpaudioff, mpvoice, [data-role="mpaudio"]').forEach((el) => {
    const title = el.getAttribute('data-title') ?? ''
    const note = doc.createElement('blockquote')
    note.textContent = `🎧 音频内容无法转换${title ? `：${title}` : ''}`
    el.replaceWith(note)
  })

  // 图片：懒加载 data-src 回填 src；无真实地址的占位图直接移除
  content.querySelectorAll('img').forEach((img) => {
    const raw = img.getAttribute('data-src') || img.getAttribute('src') || ''
    if (!raw || raw.startsWith('data:')) {
      img.remove()
      return
    }
    const normalized = raw.startsWith('//') ? `https:${raw}` : raw
    img.setAttribute('src', normalized)
    // 清掉懒加载相关属性，避免干扰
    for (const attr of [
      'data-src',
      'data-ratio',
      'data-w',
      'data-type',
      'data-id',
      'data-card',
      'data-pos',
      'data-head',
      'data-s',
      'data-miniprogram',
      'data-x',
      'data-y',
      'data-svg',
      'opacity',
      'webp',
      'data-imageid',
    ]) {
      img.removeAttribute(attr)
    }
    img.removeAttribute('style')
  })

  // 多轮清除「无内容」容器：空 section/p/span/div（只含 br 或纯空白的）
  for (let round = 0; round < 3; round++) {
    content.querySelectorAll('section, p, span, div').forEach((el) => {
      if (el.closest('table, li, blockquote')) return
      const hasMedia = el.querySelector(
        'img, iframe, table, video, audio, hr, pre, blockquote, ul, ol'
      )
      if (!hasMedia && !(el.textContent ?? '').trim()) {
        el.remove()
      }
    })
  }
}

/** 收集正文图片（去重，按出现顺序） */
function collectImages(content: Element): ArticleImage[] {
  const seen = new Set<string>()
  const images: ArticleImage[] = []
  content.querySelectorAll('img').forEach((img) => {
    const url = img.getAttribute('src')
    if (!url || seen.has(url)) return
    seen.add(url)
    images.push({ url, alt: img.getAttribute('alt') ?? '', order: images.length })
  })
  return images
}

// ==================== turndown ====================

function createTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
    linkStyle: 'inlined',
    hr: '---',
  })
  td.use(gfm) // 表格、删除线、任务列表

  // 图片保留 alt；空链接（href 为空）退化为纯文本
  td.addRule('dropEmptyLink', {
    filter: (node) =>
      node.nodeName === 'A' &&
      !(node as HTMLAnchorElement).getAttribute('href')?.trim(),
    replacement: (content) => content,
  })

  return td
}

function postProcess(md: string): string {
  return md
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ==================== 文档组装 ====================

function buildDocument(meta: ArticleMeta, body: string, sourceUrl: string): string {
  const lines: string[] = [`# ${meta.title}`, '']
  const quote: string[] = []
  if (meta.account) quote.push(`> **公众号**：${meta.account}`)
  if (meta.author) quote.push(`> **作者**：${meta.author}`)
  if (meta.publishTime) quote.push(`> **发布时间**：${formatShanghai(meta.publishTime)}`)
  quote.push(`> **原文**：${sourceUrl || meta.sourceUrl}`)
  quote.push(
    `> 由 wechat-article-box 转换于 ${formatShanghai(new Date().toISOString())}`
  )
  lines.push(quote.join('\n'), '', body, '')
  return lines.join('\n')
}

/** 统一格式化为东八区 YYYY-MM-DD HH:mm */
export function formatShanghai(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  return fmt.format(d)
}