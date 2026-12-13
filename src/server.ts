/**
 * wechat-article-box 服务入口
 * - /api/*  → JSON API（见 routes.ts）
 * - /vendor/marked.min.js → 从 node_modules 取 marked（前端预览用）
 * - 其余    → public/ 静态文件
 */
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createApiRoutes } from './routes.js'
import { PUBLIC_DIR, PROJECT_ROOT } from './config.js'

const app = new Hono()

app.route('/', createApiRoutes())

// ============ marked（前端 MD 预览） ============

const MARKED_CANDIDATES = [
  join('marked', 'min', 'marked.min.js'),
  join('marked', 'lib', 'marked.umd.js'),
  join('marked', 'marked.min.js'),
]

let markedSrc: string | null = null
let markedChecked = false

function getMarkedSrc(): string | null {
  if (markedChecked) return markedSrc
  markedChecked = true
  for (const rel of MARKED_CANDIDATES) {
    const p = join(PROJECT_ROOT, 'node_modules', rel)
    if (existsSync(p)) {
      markedSrc = readFileSync(p, 'utf-8')
      break
    }
  }
  if (!markedSrc) {
    console.warn('[vendor] 未找到 marked 浏览器包，前端预览将不可用')
  }
  return markedSrc
}

app.get('/vendor/marked.min.js', (c) => {
  const src = getMarkedSrc()
  if (!src) return c.text('marked not found', 404)
  c.header('Content-Type', 'application/javascript; charset=utf-8')
  c.header('Cache-Control', 'no-cache')
  return c.body(src)
})

// ============ 静态文件（放最后，/api 已优先匹配） ============

app.use('*', serveStatic({ root: PUBLIC_DIR }))

// ============ 启动 ============

const port = Number(process.env.PORT ?? 5310)
const hostname = process.env.HOST ?? '127.0.0.1'

serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`📦 wechat-article-box 已启动 → http://localhost:${info.port}`)
  console.log(`   配置文件：config.json（首次保存设置后生成）`)
})