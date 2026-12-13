/**
 * yokimind mock 服务器（仅用于本地验证推送管线，不触碰真实数据）
 * 模拟：health / login / agent wikis+tree+document create|update / media upload
 * 收到的关键状态写入 /tmp/wab-mock-state.json 供断言
 */
import { createServer } from 'node:http'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'

const PORT = 5399
const STATE_FILE = new URL('../.mock-state.json', import.meta.url).pathname
const state = { documents: {}, uploads: [], log: [] }

function saveState() {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
}

function json(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(obj))
}

function ok(data) {
  return { status: 1, data }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** 极简 multipart 解析：只要 file 字段 + documentId/wikiId 文本字段 */
function parseMultipart(buf, contentType) {
  const m = /boundary=(.+)$/.exec(contentType)
  if (!m) return { file: null, fields: {} }
  const boundary = Buffer.from('--' + m[1])
  const parts = []
  let start = buf.indexOf(boundary)
  while (start !== -1) {
    const next = buf.indexOf(boundary, start + boundary.length)
    if (next === -1) break
    parts.push(buf.subarray(start + boundary.length, next))
    start = next
  }
  const file = { filename: '', contentType: '', size: 0, data: Buffer.alloc(0) }
  const fields = {}
  for (const part of parts) {
    const headerEnd = part.indexOf('\r\n\r\n')
    if (headerEnd === -1) continue
    const headers = part.subarray(0, headerEnd).toString()
    let body = part.subarray(headerEnd + 4)
    if (body.subarray(-2).equals(Buffer.from('\r\n'))) body = body.subarray(0, -2)
    const nameMatch = /name="([^"]+)"/.exec(headers)
    if (!nameMatch) continue
    const name = nameMatch[1]
    if (/filename="([^"]*)"/.test(headers)) {
      file.filename = /filename="([^"]*)"/.exec(headers)[1]
      file.contentType = /Content-Type: (.+)/.exec(headers)?.[1]?.trim() ?? ''
      file.size = body.length
      file.data = body
    } else {
      fields[name] = body.toString()
    }
  }
  return { file, fields }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  const auth = req.headers.authorization || ''
  state.log.push(`${req.method} ${path} auth=${auth.slice(0, 16)}`)

  // health（非信封）
  if (path === '/api/v1/health') return json(res, { status: 'ok' })

  // login
  if (path === '/api/v1/user/login' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString())
    if (body.email !== 'test@example.com' || body.password !== 'pass123') {
      return json(res, { status: 21401, info: '邮箱或密码错误' }, 400)
    }
    return json(res, ok({ user: { id: 'u1', nickname: '测试用户' }, token: 'mock-token-abc' }))
  }

  // 其余接口要求 Bearer
  if (!auth.startsWith('Bearer ')) {
    return json(res, { status: 20001, info: '请先登录' }, 401)
  }
  const token = auth.slice(7)

  if (path === '/api/v1/agent/wikis') {
    if (token !== 'yki_test_pat') return json(res, { status: 21001, info: 'PAT 无效' }, 401)
    return json(res, ok([
      { id: 'wiki-1', name: '测试知识库', description: null },
      { id: 'wiki-2', name: '另一个库', description: null },
    ]))
  }

  if (path === '/api/v1/agent/wiki/tree') {
    const body = JSON.parse((await readBody(req)).toString())
    return json(res, ok({
      wikiId: body.wikiId,
      nodes: [
        { id: 'folder-1', title: '微信文章', parentId: null, documentId: null, children: [
          { id: 'folder-2', title: '子目录', parentId: 'folder-1', documentId: null, children: [] },
        ] },
      ],
    }))
  }

  if (path === '/api/v1/agent/document/create') {
    const body = JSON.parse((await readBody(req)).toString())
    const docId = `doc-${Object.keys(state.documents).length + 1}`
    state.documents[docId] = { title: body.title, markdown: body.markdown, parentId: body.parentId ?? null, wikiId: body.wikiId }
    saveState()
    return json(res, ok({ wikiId: body.wikiId, nodeId: `node-${docId}`, documentId: docId, title: body.title, wordCount: body.markdown.length }))
  }

  if (path === '/api/v1/agent/document/update') {
    const body = JSON.parse((await readBody(req)).toString())
    if (!state.documents[body.documentId]) {
      return json(res, { status: 20404, info: '文档不存在' }, 404)
    }
    state.documents[body.documentId].markdown = body.markdown
    state.documents[body.documentId].updated = true
    saveState()
    return json(res, ok({}))
  }

  if (path === '/api/v1/media/upload') {
    if (token !== 'mock-token-abc') return json(res, { status: 20001, info: '登录已失效' }, 401)
    const { file, fields } = parseMultipart(await readBody(req), req.headers['content-type'] || '')
    if (!file.filename) return json(res, { status: 20002, info: '缺少文件' }, 400)
    const uploadId = `media-${state.uploads.length + 1}`
    state.uploads.push({
      id: uploadId,
      filename: file.filename,
      contentType: file.contentType,
      size: file.size,
      magic: file.data.subarray(0, 4).toString('hex'),
      documentId: fields.documentId ?? null,
      wikiId: fields.wikiId ?? null,
      url: `/media/test-bucket/${uploadId}-${file.filename}`,
    })
    saveState()
    return json(res, ok({
      id: uploadId,
      url: `/media/test-bucket/${uploadId}-${file.filename}`,
      fileName: file.filename,
      originalName: file.filename,
      mimeType: file.contentType,
      size: file.size,
      width: null,
      height: null,
    }))
  }

  return json(res, { status: 20404, info: 'not found' }, 404)
})

writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
server.listen(PORT, () => console.log(`mock yokimind → http://localhost:${PORT}`))