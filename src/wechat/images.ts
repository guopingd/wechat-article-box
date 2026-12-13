/**
 * 微信图片下载
 * - mmbiz.qpic.cn 带 Referer 请求，规避防盗链
 * - 并发受控（默认 4），单图失败重试 2 次
 * - 扩展名判定：Content-Type → URL 的 wx_fmt 参数 → 文件魔数嗅探
 */
import type { ArticleImage } from './convert.js'

export interface DownloadedImage {
  image: ArticleImage
  buffer: Buffer
  mime: string
  ext: string
  /** 建议文件名（本地保存与上传 yokimind 共用） */
  fileName: string
}

export interface DownloadOutcome {
  ok: DownloadedImage[]
  failed: Array<{ url: string; error: string }>
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.wap.wbmp': 'wbmp',
}

/** 微信 URL 里 wx_fmt 参数 → 扩展名 */
const WX_FMT_EXT: Record<string, string> = {
  jpeg: 'jpg',
  jpg: 'jpg',
  png: 'png',
  gif: 'gif',
  webp: 'webp',
  bmp: 'bmp',
  svg: 'svg',
  ico: 'ico',
}

export async function downloadImages(
  images: ArticleImage[],
  opts: { concurrency?: number; retries?: number } = {}
): Promise<DownloadOutcome> {
  const concurrency = Math.max(1, opts.concurrency ?? 4)
  const retries = opts.retries ?? 2
  const ok: DownloadedImage[] = []
  const failed: DownloadOutcome['failed'] = []

  let cursor = 0
  const worker = async () => {
    while (cursor < images.length) {
      const image = images[cursor++]
      try {
        const downloaded = await downloadOne(image, retries)
        ok.push(downloaded)
      } catch (err) {
        failed.push({ url: image.url, error: err instanceof Error ? err.message : String(err) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, images.length) }, worker))

  // 按文档顺序排序，保证本地文件名与文意一致
  ok.sort((a, b) => a.image.order - b.image.order)
  return { ok, failed }
}

async function downloadOne(image: ArticleImage, retries: number): Promise<DownloadedImage> {
  let lastError = ''
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(image.url, {
        headers: {
          'User-Agent': UA,
          Referer: 'https://mp.weixin.qq.com/',
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buffer = Buffer.from(await res.arrayBuffer())
      if (buffer.length === 0) throw new Error('空响应')

      const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      const ext = resolveExt(buffer, contentType, image.url)
      const mime = MIME_EXT[contentType] ? contentType : `image/${ext === 'jpg' ? 'jpeg' : ext}`
      const fileName = `${String(image.order + 1).padStart(3, '0')}.${ext}`
      return { image, buffer, mime, ext, fileName }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      if (attempt < retries) await sleep(500 * (attempt + 1))
    }
  }
  throw new Error(lastError || '下载失败')
}

function resolveExt(buffer: Buffer, contentType: string, url: string): string {
  if (MIME_EXT[contentType]) return MIME_EXT[contentType]
  try {
    const fmt = new URL(url).searchParams.get('wx_fmt')?.toLowerCase()
    if (fmt && WX_FMT_EXT[fmt]) return WX_FMT_EXT[fmt]
  } catch {
    /* ignore */
  }
  return sniffExt(buffer) ?? 'jpg'
}

/** 文件魔数嗅探（应对 Content-Type 与实际不符的情况） */
function sniffExt(buf: Buffer): string | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpg'
  if (
    buf.length > 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'png'
  if (buf.length > 6 && buf.subarray(0, 6).toString('latin1').startsWith('GIF8')) return 'gif'
  if (
    buf.length > 12 &&
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'webp'
  const head = buf.subarray(0, 256).toString('utf-8').trimStart()
  if (head.startsWith('<?xml') || head.startsWith('<svg')) return 'svg'
  return null
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}