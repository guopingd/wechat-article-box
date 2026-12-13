/**
 * 转换与推送编排
 *
 * convert 阶段：抓取 → 转 MD → 下载图片 → （可选）存本地 data/articles/<slug>/
 * push 阶段（与 yokimind 源码约束对齐的三步）：
 *   1. Agent API 建档（PAT）→ 拿 documentId
 *   2. 逐张上传图片（登录 token，绑定 documentId，避免进 orphan 清理队列）
 *   3. 站内 URL 改写 markdown → Agent API 回写文档
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './config.js'
import { fetchArticleHtml } from './wechat/fetch.js'
import { convertArticle, type ConvertResult } from './wechat/convert.js'
import { downloadImages, type DownloadedImage } from './wechat/images.js'
import { YokimindClient } from './yokimind/client.js'

export interface ConvertEntry {
  id: string
  url: string
  converted: ConvertResult
  downloads: DownloadedImage[]
  downloadFailed: Array<{ url: string; error: string }>
  localPath: string | null
  createdAt: number
}

export interface PushResult {
  wikiId: string
  nodeId: string
  documentId: string
  title: string
  /** yokimind 站内文档链接 */
  docUrl: string
  images: { total: number; uploaded: number; failed: number }
  warnings: string[]
}

// ==================== 转换缓存（push 时复用，避免二次抓取） ====================

const cache = new Map<string, ConvertEntry>()
const CACHE_TTL_MS = 30 * 60 * 1000
const CACHE_MAX = 100

function makeId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

function evictCache(): void {
  const now = Date.now()
  for (const [id, entry] of cache) {
    if (now - entry.createdAt > CACHE_TTL_MS) cache.delete(id)
  }
  if (cache.size > CACHE_MAX) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0][0]
    cache.delete(oldest)
  }
}

export function getEntry(id: string): ConvertEntry | undefined {
  const entry = cache.get(id)
  if (!entry) return undefined
  if (Date.now() - entry.createdAt > CACHE_TTL_MS) {
    cache.delete(id)
    return undefined
  }
  return entry
}

/** 抓取 → 转 MD → 下图 → （可选）存本地；结果入缓存 */
export async function prepareArticle(url: string, saveLocal: boolean): Promise<ConvertEntry> {
  const html = await fetchArticleHtml(url)
  const converted = convertArticle(html, url)
  const { ok, failed } = await downloadImages(converted.images)
  const entry: ConvertEntry = {
    id: makeId(),
    url,
    converted,
    downloads: ok,
    downloadFailed: failed,
    localPath: null,
    createdAt: Date.now(),
  }
  if (saveLocal) {
    entry.localPath = await saveLocalArticle(entry)
  }
  cache.set(entry.id, entry)
  evictCache()
  return entry
}

// ==================== 本地保存 ====================

function slugify(title: string): string {
  const s = title
    .replace(/[\\/:*?"<>|#]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
  return s || 'article'
}

function uniqueDir(base: string): string {
  if (!existsSync(base)) return base
  for (let i = 2; i < 100; i++) {
    const candidate = `${base}-${i}`
    if (!existsSync(candidate)) return candidate
  }
  return `${base}-${Date.now()}`
}

async function saveLocalArticle(entry: ConvertEntry): Promise<string> {
  const dir = uniqueDir(join(DATA_DIR, 'articles', slugify(entry.converted.meta.title)))
  const assetsDir = join(dir, 'assets')
  await mkdir(assetsDir, { recursive: true })

  let md = entry.converted.markdown
  for (const d of entry.downloads) {
    await writeFile(join(assetsDir, d.fileName), d.buffer)
    md = md.split(d.image.url).join(`assets/${d.fileName}`)
  }
  // 下载失败的图保留外链原样

  await writeFile(join(dir, 'index.md'), md, 'utf-8')
  return dir
}

// ==================== 推送到 yokimind ====================

export async function pushArticle(
  entry: ConvertEntry,
  client: YokimindClient,
  opts: { wikiId: string; parentId?: string }
): Promise<PushResult> {
  const { converted } = entry
  const warnings: string[] = []

  // 1. 建档（图片暂为微信外链）
  const created = await client.createDocument({
    wikiId: opts.wikiId,
    parentId: opts.parentId || undefined,
    title: converted.meta.title,
    markdown: converted.markdown,
  })

  // 2. 上传图片（绑定 documentId）
  let uploaded = 0
  const uploadFailed: string[] = []
  const urlMap = new Map<string, string>()

  if (entry.downloads.length > 0) {
    if (!client.hasToken()) {
      warnings.push(
        '未登录 yokimind，图片未上传，文档中保留微信外链（个别图片可能防盗链或失效）。可在设置中用邮箱密码登录后重新推送'
      )
    } else {
      for (const d of entry.downloads) {
        try {
          const r = await client.uploadImage(d.buffer, d.fileName, d.mime, {
            wikiId: opts.wikiId,
            documentId: created.documentId,
          })
          if (r.url) urlMap.set(d.image.url, r.url)
          uploaded++
        } catch (err) {
          uploadFailed.push(`${d.fileName}：${err instanceof Error ? err.message : String(err)}`)
        }
      }

      // 3. 站内 URL 改写 + 回写文档
      if (urlMap.size > 0) {
        let md = converted.markdown
        for (const [from, to] of urlMap) {
          md = md.split(from).join(to)
        }
        try {
          await client.updateDocument({ documentId: created.documentId, markdown: md })
        } catch (err) {
          warnings.push(`文档已创建，但图片链接回写失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (uploadFailed.length > 0) {
        warnings.push(`${uploadFailed.length} 张图片上传失败：${uploadFailed.slice(0, 3).join('；')}${uploadFailed.length > 3 ? ' 等' : ''}`)
      }
    }
  }

  const downloadFailedCount = entry.downloadFailed.length
  return {
    wikiId: created.wikiId,
    nodeId: created.nodeId,
    documentId: created.documentId,
    title: created.title,
    docUrl: `${client.origin()}/wiki/${created.wikiId}/${created.nodeId}`,
    images: {
      total: converted.images.length,
      uploaded,
      failed: downloadFailedCount + uploadFailed.length,
    },
    warnings,
  }
}