/* wechat-article-box 前端逻辑（原生 JS，无构建依赖） */
'use strict'

const $ = (sel) => document.querySelector(sel)

const state = {
  config: null,
  wikis: [],
  cards: [], // { id, url, entryId, markdown, meta, pushed, el }
  markedReady: false,
}

// ==================== 工具 ====================

function toast(msg, isError = false) {
  const el = $('#toast')
  el.textContent = msg
  el.className = 'toast' + (isError ? ' error' : '')
  clearTimeout(toast._t)
  toast._t = setTimeout(() => el.classList.add('hidden'), 3500)
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function fmtTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n) => String(n).padStart(2, '0')
  // 东八区
  const s = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d)
  return s
}

/** 简单消毒：去掉脚本/iframe/事件属性（内容来自抓取的文章，谨慎起见） */
function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  doc.querySelectorAll('script, iframe, object, embed, link, meta').forEach((n) => n.remove())
  doc.querySelectorAll('*').forEach((el) => {
    for (const attr of [...el.attributes]) {
      if (attr.name.startsWith('on') || (attr.name === 'href' && /^javascript:/i.test(attr.value))) {
        el.removeAttribute(attr.name)
      }
    }
  })
  return doc.body.innerHTML
}

function renderMarkdown(md) {
  if (!state.markedReady || !window.marked) {
    return '<p style="color:var(--text-faint)">（预览组件未加载，请查看源码）</p>'
  }
  const raw = window.marked.parse(md, { gfm: true, breaks: false })
  return sanitizeHtml(raw)
}

// ==================== 设置 ====================

async function loadConfig() {
  state.config = await api('/api/config')
  const y = state.config.yokimind
  $('#cfg-baseurl').value = y.baseUrl || ''
  $('#cfg-email').value = y.email || ''
  $('#cfg-savelocal').checked = state.config.defaults.saveLocal !== false
  $('#login-status').textContent = y.tokenSet
    ? `已登录${y.email ? `（${y.email}）` : ''}，图片将上传到 yokimind`
    : '未登录：图片将保留微信外链'
  $('#cfg-pat').placeholder = y.patSet ? '已配置（留空则不修改）' : 'yki_…'
  if (state.config.defaults.wikiId) $('#cfg-wiki').value = state.config.defaults.wikiId
}

async function saveSettings(silent = false) {
  const patch = {
    yokimind: {
      baseUrl: $('#cfg-baseurl').value.trim(),
    },
    defaults: {
      saveLocal: $('#cfg-savelocal').checked,
      wikiId: $('#cfg-wiki').value,
      parentId: $('#cfg-parent').value,
    },
  }
  const pat = $('#cfg-pat').value.trim()
  if (pat) patch.yokimind.pat = pat
  try {
    state.config = await api('/api/config', { method: 'PUT', body: JSON.stringify(patch) })
    $('#cfg-pat').value = ''
    if (silent) {
      $('#settings-msg').textContent = '✓ 连接成功，配置已自动保存'
    } else {
      $('#settings-msg').textContent = '✓ 已保存'
      toast('设置已保存')
    }
    await refreshWikis()
    checkConnection()
  } catch (err) {
    $('#settings-msg').textContent = `保存失败：${err.message}`
    if (!silent) toast(`保存失败：${err.message}`, true)
  }
}

async function testConnection() {
  const btn = $('#btn-test')
  btn.disabled = true
  btn.textContent = '测试中…'
  try {
    const body = { baseUrl: $('#cfg-baseurl').value.trim() }
    const pat = $('#cfg-pat').value.trim()
    if (pat) body.pat = pat
    const r = await api('/api/yokimind/test', { method: 'POST', body: JSON.stringify(body) })
    if (!r.healthy) {
      $('#settings-msg').textContent = `✗ 无法连接 ${r.baseUrl}`
      updateConn('bad', '⬤ 连接失败')
    } else if (r.wikiCount !== null) {
      // 测试通过即自动落盘，避免「测试成功但没保存」的坑
      await saveSettings(true)
      $('#settings-msg').textContent = `✓ 连接成功（${r.wikiCount} 个知识库），配置已自动保存`
      updateConn('ok', `⬤ 已连接（${r.wikiCount} 库）`)
    } else {
      $('#settings-msg').textContent = `△ 服务可达${r.error ? `：${r.error}` : ''}`
      updateConn('bad', '⬤ 凭证未就绪')
    }
  } catch (err) {
    $('#settings-msg').textContent = `✗ ${err.message}`
  } finally {
    btn.disabled = false
    btn.textContent = '测试连接'
  }
}

async function loginYokimind() {
  const email = $('#cfg-email').value.trim()
  const password = $('#cfg-password').value
  if (!email || !password) return toast('请输入邮箱和密码', true)
  try {
    const r = await api('/api/yokimind/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, baseUrl: $('#cfg-baseurl').value.trim() }),
    })
    $('#cfg-password').value = ''
    $('#login-status').textContent = `已登录（${r.user?.nickname || email}），图片将上传到 yokimind`
    toast('登录成功')
    // 登录态可兜底拉知识库列表，立即刷新
    await refreshWikis()
    checkConnection()
  } catch (err) {
    toast(`登录失败：${err.message}`, true)
  }
}

async function generatePat() {
  try {
    const r = await api('/api/yokimind/pat/generate', { method: 'POST', body: '{}' })
    $('#cfg-pat').value = r.token
    await saveSettings(true)
    $('#settings-msg').textContent = `✓ PAT 已生成并保存（${r.token.slice(0, 12)}…，也可从此处复制用于 MCP/CLI）`
    toast('PAT 已生成并保存')
  } catch (err) {
    toast(err.message, true)
  }
}

async function createWiki() {
  const name = $('#cfg-newwiki').value.trim()
  if (!name) return toast('请输入知识库名称', true)
  try {
    await api('/api/yokimind/wikis', { method: 'POST', body: JSON.stringify({ name }) })
    $('#cfg-newwiki').value = ''
    toast(`知识库「${name}」已创建`)
    await refreshWikis()
  } catch (err) {
    toast(err.message, true)
  }
}

async function checkConnection() {
  updateConn('unknown', '⬤ 检测中…')
  try {
    const r = await api('/api/yokimind/test', { method: 'POST', body: '{}' })
    if (!r.healthy) return updateConn('bad', '⬤ 连接失败')
    if (r.wikiCount !== null) updateConn('ok', `⬤ 已连接（${r.wikiCount} 库）`)
    else {
      updateConn('bad', '⬤ 凭证未就绪')
      if (r.error) markLoginExpiredIfAny(r.error)
    }
  } catch (err) {
    updateConn('bad', '⬤ 连接失败')
    markLoginExpiredIfAny(err.message)
  }
}

function updateConn(cls, text) {
  const el = $('#conn-status')
  el.className = `conn ${cls}`
  el.textContent = text
}

// ==================== 知识库 / 目录 ====================

/** 登录态失效（yokimind 侧登出/改密会清掉全部 token）时更新 UI 提示 */
function markLoginExpiredIfAny(message) {
  if (/认证失败|重新登录|登录已失效|Token not found/i.test(message)) {
    $('#login-status').textContent = '⚠ 登录已失效，请在上方重新输入邮箱密码登录'
    updateConn('bad', '⬤ 登录失效')
    return true
  }
  return false
}

async function refreshWikis() {
  try {
    const r = await api('/api/yokimind/wikis')
    state.wikis = r.wikis || []
  } catch (err) {
    state.wikis = []
    markLoginExpiredIfAny(err.message)
  }
  fillWikiSelect($('#cfg-wiki'), '选择知识库…')
  fillWikiSelect($('#push-wiki'), '知识库…')
  // 恢复默认选中
  const defWiki = state.config?.defaults?.wikiId
  if (defWiki) {
    $('#cfg-wiki').value = defWiki
    if (!$('#push-wiki').value) $('#push-wiki').value = defWiki
  }
  await Promise.all([
    loadTreeInto($('#cfg-wiki'), $('#cfg-parent')),
    loadTreeInto($('#push-wiki'), $('#push-parent')),
  ])
}

function fillWikiSelect(sel, placeholder) {
  const current = sel.value
  sel.innerHTML = ''
  const opt = document.createElement('option')
  opt.value = ''
  opt.textContent = placeholder
  sel.appendChild(opt)
  for (const w of state.wikis) {
    const o = document.createElement('option')
    o.value = w.id
    o.textContent = w.name || w.id
    sel.appendChild(o)
  }
  if (current) sel.value = current
}

async function loadTreeInto(wikiSel, parentSel) {
  parentSel.innerHTML = '<option value="">根目录</option>'
  const wikiId = wikiSel.value
  if (!wikiId) return
  try {
    const tree = await api(`/api/yokimind/tree?wikiId=${encodeURIComponent(wikiId)}`)
    const addNodes = (nodes, depth) => {
      for (const n of nodes || []) {
        const o = document.createElement('option')
        o.value = n.id
        o.textContent = '　'.repeat(depth) + (depth ? '└ ' : '') + (n.title || n.id)
        parentSel.appendChild(o)
        addNodes(n.children, depth + 1)
      }
    }
    addNodes(tree.nodes, 0)
  } catch {
    /* 目录加载失败不阻断 */
  }
}

// ==================== 转换 ====================

function parseUrls() {
  return $('#urls')
    .value.split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'))
}

async function convertAll() {
  const urls = parseUrls()
  if (!urls.length) return toast('请先粘贴文章链接', true)

  const btn = $('#btn-convert')
  btn.disabled = true
  const progress = $('#progress')
  progress.classList.remove('hidden')

  for (let i = 0; i < urls.length; i++) {
    progress.textContent = `正在转换 ${i + 1}/${urls.length} …`
    await convertOne(urls[i])
  }

  progress.textContent = `转换完成，共 ${urls.length} 篇`
  btn.disabled = false
  updatePushAllButton()
}

async function convertOne(url) {
  const card = createCard({ url, status: 'working', statusText: '转换中…' })
  try {
    const r = await api('/api/convert', { method: 'POST', body: JSON.stringify({ url }) })
    const entry = { url, entryId: r.id, markdown: r.markdown, meta: r.meta, pushed: false }
    state.cards.push(entry)
    renderCardOk(card, entry, r)
  } catch (err) {
    card.dataset.entryUrl = url
    setCardStatus(card, 'error', '失败')
    const msg = document.createElement('div')
    msg.className = 'error-msg'
    msg.textContent = err.message
    card.querySelector('.card-body').appendChild(msg)
  }
}

function createCard({ url, status, statusText }) {
  const el = document.createElement('div')
  el.className = 'card'
  el.dataset.entryUrl = url
  el.innerHTML = `
    <div class="card-head">
      <div class="card-body">
        <h3></h3>
        <div class="meta"></div>
      </div>
      <span class="status-badge"></span>
    </div>
    <div class="card-extra"></div>
    <div class="actions"></div>
  `
  el.querySelector('h3').textContent = url
  setCardStatus(el, status === 'working' ? 'working' : 'pending', statusText)
  $('#results').prepend(el)
  return el
}

function setCardStatus(el, cls, text) {
  const badge = el.querySelector('.status-badge')
  badge.className = `status-badge badge-${cls}`
  badge.textContent = text
}

function renderCardOk(card, entry, r) {
  const meta = r.meta
  card.querySelector('h3').textContent = meta.title || entry.url
  const metaEl = card.querySelector('.meta')
  const parts = []
  if (meta.account) parts.push(`公众号：${meta.account}`)
  if (meta.author) parts.push(`作者：${meta.author}`)
  if (meta.publishTime) parts.push(`发布：${fmtTime(meta.publishTime)}`)
  parts.push('原文 ↗')
  metaEl.innerHTML = ''
  for (const p of parts) {
    const span = document.createElement('span')
    if (p === '原文 ↗') {
      const a = document.createElement('a')
      a.href = entry.url
      a.target = '_blank'
      a.rel = 'noopener'
      a.textContent = '原文 ↗'
      a.style.color = 'var(--accent)'
      span.appendChild(a)
    } else {
      span.textContent = p
    }
    metaEl.appendChild(span)
  }
  setCardStatus(card, 'ok', '已转换')

  const extra = card.querySelector('.card-extra')
  // 图片统计
  const imgStats = document.createElement('div')
  imgStats.className = 'img-stats'
  const failCount = r.images.failed.length
  imgStats.innerHTML = `图片 ${r.images.total} 张：成功 ${r.images.ok} 张` +
    (failCount ? `，<span class="fail">失败 ${failCount} 张</span>` : '')
  extra.appendChild(imgStats)
  if (r.localPath) {
    const lp = document.createElement('div')
    lp.className = 'local-path'
    lp.textContent = `本地：${r.localPath}`
    extra.appendChild(lp)
  }

  // 操作按钮
  const actions = card.querySelector('.actions')
  const btnPreview = document.createElement('button')
  btnPreview.className = 'btn small'
  btnPreview.textContent = '预览'
  btnPreview.onclick = () => togglePreview(card, entry)
  actions.appendChild(btnPreview)

  const btnCopy = document.createElement('button')
  btnCopy.className = 'btn small'
  btnCopy.textContent = '复制 MD'
  btnCopy.onclick = async () => {
    await navigator.clipboard.writeText(entry.markdown)
    toast('Markdown 已复制')
  }
  actions.appendChild(btnCopy)

  const btnDownload = document.createElement('button')
  btnDownload.className = 'btn small'
  btnDownload.textContent = '下载 .md'
  btnDownload.onclick = () => {
    const blob = new Blob([entry.markdown], { type: 'text/markdown;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${(meta.title || 'article').replace(/[\\/:*?"<>|]/g, '_')}.md`
    a.click()
    URL.revokeObjectURL(a.href)
  }
  actions.appendChild(btnDownload)

  const btnPush = document.createElement('button')
  btnPush.className = 'btn small primary'
  btnPush.textContent = '推送到 yokimind'
  btnPush.onclick = () => pushOne(entry, card)
  actions.appendChild(btnPush)

  entry.cardEl = card
}

function togglePreview(card, entry) {
  let wrap = card.querySelector('.preview-wrap')
  if (wrap) {
    wrap.remove()
    return
  }
  wrap = document.createElement('div')
  wrap.className = 'preview-wrap'
  const toggle = document.createElement('div')
  toggle.className = 'preview-toggle'
  const btnSrc = document.createElement('button')
  btnSrc.className = 'btn small'
  btnSrc.textContent = '查看源码'
  const renderBox = document.createElement('div')
  renderBox.className = 'md-rendered'
  renderBox.innerHTML = renderMarkdown(entry.markdown)
  const sourceBox = document.createElement('pre')
  sourceBox.className = 'md-source hidden'
  sourceBox.textContent = entry.markdown
  btnSrc.onclick = () => {
    const showingSource = !sourceBox.classList.contains('hidden')
    sourceBox.classList.toggle('hidden')
    renderBox.classList.toggle('hidden')
    btnSrc.textContent = showingSource ? '查看源码' : '查看渲染'
  }
  toggle.appendChild(btnSrc)
  wrap.appendChild(toggle)
  wrap.appendChild(renderBox)
  wrap.appendChild(sourceBox)
  card.appendChild(wrap)
}

// ==================== 推送 ====================

function currentPushTarget() {
  return {
    wikiId: $('#push-wiki').value || state.config?.defaults?.wikiId || '',
    parentId: $('#push-wiki').value === ($('#cfg-wiki').value) ? $('#cfg-parent').value : $('#push-parent').value,
  }
}

async function pushOne(entry, card) {
  const { wikiId, parentId } = currentPushTarget()
  if (!wikiId) return toast('请先选择知识库', true)
  setCardStatus(card, 'working', '推送中…')
  try {
    const r = await api('/api/push', {
      method: 'POST',
      body: JSON.stringify({ id: entry.entryId, wikiId, parentId }),
    })
    entry.pushed = true
    setCardStatus(card, 'pushed', '已入库')
    const extra = card.querySelector('.card-extra')
    extra.querySelectorAll('.pushed-link, .warnings').forEach((n) => n.remove())
    const link = document.createElement('div')
    link.className = 'pushed-link'
    const a = document.createElement('a')
    a.href = r.docUrl
    a.target = '_blank'
    a.rel = 'noopener'
    a.textContent = `✓ 已推送到 yokimind（图片 ${r.images.uploaded}/${r.images.total}）→ 打开文档`
    link.appendChild(a)
    extra.appendChild(link)
    if (r.warnings.length) {
      const w = document.createElement('div')
      w.className = 'warnings'
      w.textContent = '⚠ ' + r.warnings.join('；')
      extra.appendChild(w)
    }
    updatePushAllButton()
    toast(`「${r.title}」已推送`)
  } catch (err) {
    setCardStatus(card, 'error', '推送失败')
    const extra = card.querySelector('.card-extra')
    const msg = document.createElement('div')
    msg.className = 'error-msg'
    msg.textContent = err.message
    extra.appendChild(msg)
    toast(`推送失败：${err.message}`, true)
  }
}

async function pushAll() {
  const pending = state.cards.filter((c) => !c.pushed && c.entryId)
  if (!pending.length) return toast('没有待推送的文章', true)
  const { wikiId, parentId } = currentPushTarget()
  if (!wikiId) return toast('请先选择知识库', true)
  const btn = $('#btn-push-all')
  btn.disabled = true
  for (let i = 0; i < pending.length; i++) {
    btn.textContent = `推送中 ${i + 1}/${pending.length}…`
    await pushOne(pending[i], pending[i].cardEl)
  }
  btn.textContent = '全部推送'
  updatePushAllButton()
}

function updatePushAllButton() {
  const hasPending = state.cards.some((c) => !c.pushed && c.entryId)
  $('#btn-push-all').disabled = !hasPending
}

// ==================== 事件绑定 ====================

$('#btn-settings').onclick = () => $('#settings-panel').classList.toggle('hidden')
$('#btn-save-settings').onclick = () => saveSettings(false)
$('#btn-test').onclick = testConnection
$('#btn-login').onclick = loginYokimind
$('#btn-gen-pat').onclick = generatePat
$('#btn-create-wiki').onclick = createWiki
$('#btn-convert').onclick = convertAll
$('#btn-push-all').onclick = pushAll

$('#cfg-wiki').onchange = () => loadTreeInto($('#cfg-wiki'), $('#cfg-parent'))
$('#push-wiki').onchange = () => loadTreeInto($('#push-wiki'), $('#push-parent'))

// ==================== 初始化 ====================

async function init() {
  // marked 是否加载成功
  state.markedReady = Boolean(window.marked)
  try {
    await loadConfig()
  } catch (err) {
    toast(`读取配置失败：${err.message}`, true)
  }
  await refreshWikis()
  checkConnection()
}

init()