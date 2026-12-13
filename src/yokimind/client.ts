/**
 * yokimind 服务端 API 客户端
 *
 * 认证双体系（与 yokimind 源码对齐）：
 * - PAT（yki_ 前缀）→ Agent API：/agent/wikis、/agent/wiki/tree、/agent/document/create|update
 * - 登录 token（邮箱密码换取）→ /media/upload 上传图片
 *
 * 响应信封：成功 { status: 1, data }，失败 { status: <错误码>, info }
 */

export class YokimindError extends Error {
  constructor(
    message: string,
    public readonly httpStatus?: number
  ) {
    super(message)
  }
}

export interface YokimindOptions {
  baseUrl: string
  pat?: string
  token?: string
}

export interface WikiItem {
  id: string
  name: string
  description?: string | null
  [key: string]: unknown
}

export interface AgentTreeNode {
  id: string
  title: string
  parentId: string | null
  documentId: string | null
  docFormat?: string
  icon?: string | null
  sortOrder?: number
  children: AgentTreeNode[]
}

export interface CreateDocumentParams {
  wikiId: string
  title?: string
  parentId?: string
  markdown: string
}

export interface UpdateDocumentParams {
  documentId: string
  title?: string
  markdown: string
}

export interface UploadImageResult {
  id: string
  /** 站内访问 URL（相对路径 /media/...） */
  url: string
  fileName: string
  mimeType: string
  size: number
}

/** 扁平节点 → 父子树（与 yokimind agent.service 的 buildTree 同口径） */
function buildTree(flat: Array<Omit<AgentTreeNode, 'children'>>): AgentTreeNode[] {
  const map = new Map<string, AgentTreeNode>()
  for (const node of flat) {
    map.set(node.id, { ...node, children: [] })
  }
  const roots: AgentTreeNode[] = []
  for (const node of map.values()) {
    const parent = node.parentId ? map.get(node.parentId) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  return roots
}

export class YokimindClient {
  constructor(private opts: YokimindOptions) {}

  private get base(): string {
    return this.opts.baseUrl.replace(/\/+$/, '')
  }

  /** 服务 origin（用于拼接站内链接） */
  origin(): string {
    return this.base
  }

  /** 是否已配置 PAT（Agent API 凭证） */
  hasPat(): boolean {
    return Boolean(this.opts.pat)
  }

  /** 是否已配置登录 token（图片上传凭证） */
  hasToken(): boolean {
    return Boolean(this.opts.token)
  }

  private async call<T>(
    path: string,
    init: {
      method?: 'GET' | 'POST'
      body?: unknown
      auth?: 'pat' | 'token'
      formData?: FormData
    } = {}
  ): Promise<T> {
    const headers: Record<string, string> = {}
    if (init.formData) {
      // multipart 由 undici 自动设置 content-type + boundary
    } else if (init.body !== undefined) {
      headers['content-type'] = 'application/json'
    }
    if (init.auth) {
      const token = init.auth === 'pat' ? this.opts.pat : this.opts.token
      if (!token) {
        throw new YokimindError(
          init.auth === 'pat' ? '缺少 yokimind PAT 令牌' : '缺少 yokimind 登录凭证（请先用邮箱密码登录）'
        )
      }
      headers.authorization = `Bearer ${token}`
    }

    const method = init.method ?? (init.body !== undefined || init.formData ? 'POST' : 'GET')
    let res: Response
    try {
      res = await fetch(this.base + '/api/v1' + path, {
        method,
        headers,
        body: init.formData ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
        signal: AbortSignal.timeout(120_000),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new YokimindError(`无法连接 yokimind（${this.base}）：${msg}`)
    }

    const text = await res.text()
    let json: { status?: number; data?: T; info?: string }
    try {
      json = JSON.parse(text)
    } catch {
      throw new YokimindError(`yokimind 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`, res.status)
    }
    if (!res.ok || json.status !== 1) {
      throw new YokimindError(json.info || `yokimind 请求失败（HTTP ${res.status}）`, res.status)
    }
    return json.data as T
  }

  /** 健康检查（非信封格式，单独处理） */
  async health(): Promise<boolean> {
    try {
      const res = await fetch(this.base + '/api/v1/health', { signal: AbortSignal.timeout(8_000) })
      return res.ok
    } catch {
      return false
    }
  }

  /** 邮箱密码登录，换取会话 token（用于图片上传） */
  async login(email: string, password: string): Promise<{ user: { id: string; nickname: string }; token: string }> {
    return this.call('/user/login', { body: { email, password } })
  }

  /** 我的知识库列表（PAT） */
  async listWikis(): Promise<WikiItem[]> {
    return this.call<WikiItem[]>('/agent/wikis', { body: {}, auth: 'pat' })
  }

  /** 知识库文档树（PAT） */
  async getTree(wikiId: string): Promise<{ wikiId: string; nodes: AgentTreeNode[] }> {
    return this.call('/agent/wiki/tree', { body: { wikiId }, auth: 'pat' })
  }

  /** 知识库列表（登录态，GET /wiki）——PAT 未配置时的兜底 */
  async listWikisSession(): Promise<WikiItem[]> {
    return this.call<WikiItem[]>('/wiki', { auth: 'token' })
  }

  /** 知识库扁平节点（登录态，GET /wiki/:id/nodes），服务端组树后返回 */
  async listNodesSession(wikiId: string): Promise<AgentTreeNode[]> {
    const flat = await this.call<Array<Omit<AgentTreeNode, 'children'>>>('/wiki/' + wikiId + '/nodes', {
      auth: 'token',
    })
    return buildTree(flat)
  }

  /** 创建知识库（登录态，POST /wiki，name 2-50 字符） */
  async createWiki(name: string, description?: string): Promise<{ id: string; name: string }> {
    return this.call('/wiki', { body: { name, description }, auth: 'token' })
  }

  /** 生成 PAT（登录态，POST /token/create；明文 token 仅创建时返回一次） */
  async createPat(name: string): Promise<{ token: string }> {
    return this.call('/token/create', { body: { name }, auth: 'token' })
  }

  /** 创建文档（PAT，markdown 正文） */
  async createDocument(params: CreateDocumentParams): Promise<{ wikiId: string; nodeId: string; documentId: string; title: string; wordCount: number }> {
    return this.call('/agent/document/create', { body: params, auth: 'pat' })
  }

  /** 更新文档（PAT，后写覆盖） */
  async updateDocument(params: UpdateDocumentParams): Promise<unknown> {
    return this.call('/agent/document/update', { body: params, auth: 'pat' })
  }

  /**
   * 上传图片（登录 token，multipart）
   * 传 documentId 时图片落 attached 状态；不传会进 orphan 清理队列（48h 超时清理）
   */
  async uploadImage(
    buffer: Buffer,
    fileName: string,
    mimeType: string,
    bind?: { wikiId?: string; documentId?: string }
  ): Promise<UploadImageResult> {
    const fd = new FormData()
    fd.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), fileName)
    if (bind?.documentId) fd.append('documentId', bind.documentId)
    if (bind?.wikiId) fd.append('wikiId', bind.wikiId)
    return this.call<UploadImageResult>('/media/upload', { formData: fd, auth: 'token' })
  }
}