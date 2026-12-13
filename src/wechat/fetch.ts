/**
 * 微信公众号文章抓取
 * - 校验 URL 必须是 mp.weixin.qq.com 域
 * - 浏览器 UA + 超时
 * - 识别常见的「被微信拦截 / 文章已删除」页面并给出友好错误
 */

export class WeChatError extends Error {}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export function isWechatUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname
    return host === 'mp.weixin.qq.com' || host.endsWith('.weixin.qq.com')
  } catch {
    return false
  }
}

export async function fetchArticleHtml(url: string): Promise<string> {
  if (!isWechatUrl(url)) {
    throw new WeChatError('这不是微信公众号文章链接（应为 mp.weixin.qq.com/s/...）')
  }

  let res: Response
  try {
    res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new WeChatError(`请求微信服务器失败：${msg}`)
  }

  if (!res.ok) {
    throw new WeChatError(`微信服务器返回 HTTP ${res.status}，链接可能已失效`)
  }

  const html = await res.text()
  detectBlocked(html)
  return html
}

/** 识别微信的反爬验证页 / 文章失效页 */
function detectBlocked(html: string): void {
  if (/环境异常|完成验证后即可继续访问|js_verify/.test(html)) {
    throw new WeChatError('微信要求人工验证（环境异常）。请在浏览器打开该文章完成验证后稍后重试')
  }
  if (/该内容已被发布者删除/.test(html)) {
    throw new WeChatError('该文章已被发布者删除')
  }
  if (/此内容因违规无法查看/.test(html)) {
    throw new WeChatError('该文章因违规无法查看')
  }
  if (!html.includes('js_content')) {
    throw new WeChatError('未找到文章正文（js_content），链接可能无效、需要登录或付费阅读')
  }
}