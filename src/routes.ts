/**
 * HTTP API 路由
 *
 * /api/config              GET  读取配置（脱敏） / PUT 保存配置
 * /api/yokimind/test       POST 连通性测试（可带 baseUrl/pat 覆盖）
 * /api/yokimind/login      POST 邮箱密码登录 → 存 token（图片上传用）
 * /api/yokimind/wikis      GET  知识库列表（PAT）
 * /api/yokimind/tree       GET  文档树（PAT，?wikiId=）
 * /api/convert             POST 转换单篇 {url} → {id, meta, markdown, images, localPath}
 * /api/push                POST 推送到 yokimind {id?, url?, wikiId, parentId?}
 */
import { Hono } from 'hono'
import { loadConfig, saveConfig, publicConfig } from './config.js'
import { YokimindClient } from './yokimind/client.js'
import { prepareArticle, getEntry, pushArticle } from './push.js'

function clientFromConfig(): YokimindClient {
  const cfg = loadConfig()
  return new YokimindClient({
    baseUrl: cfg.yokimind.baseUrl,
    pat: cfg.yokimind.pat,
    token: cfg.yokimind.token,
  })
}

async function readJson<T>(c: { req: { json: () => Promise<T> } }): Promise<Partial<T>> {
  try {
    return await c.req.json()
  } catch {
    return {}
  }
}

export function createApiRoutes(): Hono {
  const app = new Hono()

  // ============ 配置 ============

  app.get('/api/config', (c) => {
    return c.json(publicConfig(loadConfig()))
  })

  app.put('/api/config', async (c) => {
    const body = await readJson<{
      yokimind?: { baseUrl?: string; pat?: string }
      defaults?: { wikiId?: string; parentId?: string; saveLocal?: boolean }
    }>(c)
    const patch: Parameters<typeof saveConfig>[0] = {}
    if (body.yokimind) {
      patch.yokimind = {}
      if (typeof body.yokimind.baseUrl === 'string') {
        patch.yokimind.baseUrl = body.yokimind.baseUrl.trim().replace(/\/+$/, '')
      }
      if (typeof body.yokimind.pat === 'string') {
        patch.yokimind.pat = body.yokimind.pat.trim()
      }
    }
    if (body.defaults) {
      patch.defaults = {}
      if (typeof body.defaults.wikiId === 'string') patch.defaults.wikiId = body.defaults.wikiId
      if (typeof body.defaults.parentId === 'string') patch.defaults.parentId = body.defaults.parentId
      if (typeof body.defaults.saveLocal === 'boolean') patch.defaults.saveLocal = body.defaults.saveLocal
    }
    saveConfig(patch)
    return c.json(publicConfig(loadConfig()))
  })

  // ============ yokimind 接入 ============

  app.post('/api/yokimind/test', async (c) => {
    const body = await readJson<{ baseUrl?: string; pat?: string }>(c)
    const cfg = loadConfig()
    const baseUrl = (body.baseUrl || cfg.yokimind.baseUrl).trim().replace(/\/+$/, '')
    const pat = body.pat !== undefined ? body.pat.trim() : cfg.yokimind.pat
    const client = new YokimindClient({ baseUrl, pat, token: cfg.yokimind.token })

    const healthy = await client.health()
    let wikiCount: number | null = null
    let error: string | null = null
    if (healthy) {
      try {
        // PAT 走 Agent API；无 PAT 但有登录态时走会话接口兜底
        if (pat) {
          wikiCount = (await client.listWikis()).length
        } else if (cfg.yokimind.token) {
          wikiCount = (await client.listWikisSession()).length
        } else {
          error = '服务可达，但未配置 PAT 也未登录'
        }
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
    }
    return c.json({ healthy, baseUrl, patSet: Boolean(pat), wikiCount, error })
  })

  app.post('/api/yokimind/login', async (c) => {
    const body = await readJson<{ email?: string; password?: string; baseUrl?: string }>(c)
    if (!body.email || !body.password) {
      return c.json({ error: '请输入邮箱和密码' }, 400)
    }
    const cfg = loadConfig()
    const baseUrl = (body.baseUrl || cfg.yokimind.baseUrl).trim().replace(/\/+$/, '')
    const client = new YokimindClient({ baseUrl, pat: cfg.yokimind.pat })
    try {
      const result = await client.login(body.email, body.password)
      saveConfig({ yokimind: { token: result.token, email: body.email } })
      return c.json({ user: result.user })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.get('/api/yokimind/wikis', async (c) => {
    try {
      const client = clientFromConfig()
      if (!client.hasPat() && !client.hasToken()) {
        return c.json({ error: '未配置 PAT 令牌，也未登录 yokimind' }, 400)
      }
      // PAT 优先；未配置 PAT 时用登录态兜底
      const wikis = client.hasPat() ? await client.listWikis() : await client.listWikisSession()
      return c.json({ wikis })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  /** 一键生成 PAT 并保存（登录态；免手动去 yokimind 复制） */
  app.post('/api/yokimind/pat/generate', async (c) => {
    const client = clientFromConfig()
    if (!client.hasToken()) {
      return c.json({ error: '请先在设置中登录 yokimind（生成 PAT 需要登录态）' }, 400)
    }
    try {
      const result = await client.createPat('wechat-article-box')
      saveConfig({ yokimind: { pat: result.token } })
      return c.json({ token: result.token })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  /** 新建知识库（登录态；PAT 不能建库） */
  app.post('/api/yokimind/wikis', async (c) => {
    const body = await readJson<{ name?: string; description?: string }>(c)
    const name = (body.name ?? '').trim()
    if (name.length < 2 || name.length > 50) {
      return c.json({ error: '知识库名称需为 2-50 字符' }, 400)
    }
    const client = clientFromConfig()
    if (!client.hasToken()) {
      return c.json({ error: '请先在设置中登录 yokimind（创建知识库需要登录态）' }, 400)
    }
    try {
      const result = await client.createWiki(name, body.description?.trim() || undefined)
      return c.json(result)
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.get('/api/yokimind/tree', async (c) => {
    const wikiId = c.req.query('wikiId')
    if (!wikiId) return c.json({ error: '缺少 wikiId' }, 400)
    try {
      const client = clientFromConfig()
      if (!client.hasPat() && !client.hasToken()) {
        return c.json({ error: '未配置 PAT 令牌，也未登录 yokimind' }, 400)
      }
      const tree = client.hasPat()
        ? await client.getTree(wikiId)
        : { wikiId, nodes: await client.listNodesSession(wikiId) }
      return c.json(tree)
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  // ============ 转换与推送 ============

  app.post('/api/convert', async (c) => {
    const body = await readJson<{ url?: string }>(c)
    const url = (body.url ?? '').trim()
    if (!url) return c.json({ error: '请提供文章链接' }, 400)
    const cfg = loadConfig()
    try {
      const entry = await prepareArticle(url, cfg.defaults.saveLocal)
      return c.json({
        id: entry.id,
        url: entry.url,
        meta: entry.converted.meta,
        markdown: entry.converted.markdown,
        localPath: entry.localPath,
        images: {
          total: entry.converted.images.length,
          ok: entry.downloads.length,
          failed: entry.downloadFailed,
        },
      })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/api/push', async (c) => {
    const body = await readJson<{ id?: string; url?: string; wikiId?: string; parentId?: string }>(c)
    const cfg = loadConfig()
    const wikiId = (body.wikiId || cfg.defaults.wikiId || '').trim()
    if (!wikiId) return c.json({ error: '请选择要推送到的知识库' }, 400)

    let entry = body.id ? getEntry(body.id) : undefined
    if (!entry && body.url) {
      try {
        entry = await prepareArticle(body.url.trim(), cfg.defaults.saveLocal)
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
      }
    }
    if (!entry) return c.json({ error: '转换结果已过期，请重新转换' }, 400)

    const client = clientFromConfig()
    if (!client.hasPat()) return c.json({ error: '未配置 PAT 令牌，无法推送' }, 400)
    try {
      const result = await pushArticle(entry, client, {
        wikiId,
        parentId: (body.parentId || '').trim() || undefined,
      })
      return c.json(result)
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  // 兜底：未匹配的 /api/* 返回 404 JSON
  app.all('/api/*', (c) => c.json({ error: '接口不存在' }, 404))

  return app
}