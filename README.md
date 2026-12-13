# wechat-article-box · 微信文章盒子

把微信公众号文章转换成干净的 Markdown，一键推送到 [yokimind](https://gitee.com/geesmart/yokimind) 知识库。

```
粘贴公众号文章链接 → 抓取 HTML → 提取标题/作者/发布时间
  → 正文转 Markdown（表格/代码块/引用/图片）
  → 图片下载 → 上传 yokimind 对象存储 → 站内链接改写 → 建档入库
```

## 功能

- **元信息提取**：标题、公众号名称、作者、发布时间（`var ct` / `#publish_time` 多路兜底）
- **高质量正文转换**：turndown + GFM，处理微信懒加载图片（`data-src` 回填）、表格、代码块、引用；视频/小程序卡片/音频转为占位说明；二维码、关注按钮等噪声节点清除
- **图片处理**：带 Referer 下载 mmbiz 图片（防盗链），Content-Type → `wx_fmt` → 魔数嗅探三级扩展名判定，失败自动重试
- **yokimind 推送**：
  - 走官方智能体接入层（PAT 认证，`/api/v1/agent/document/create|update`）
  - 图片经 `/api/v1/media/upload` **绑定 documentId** 上传，避免被 yokimind 的 orphan 清理队列回收
  - 上传后自动把外链改写为站内 `/media/...` 链接并回写文档
- **本地留档**：每篇转换结果存 `data/articles/<标题>/index.md + assets/`，本地 md 使用相对路径图片，离线可看
- **批量转换**：一次粘贴多行链接，逐篇转换、逐篇或一键全部推送

## 快速开始

要求 Node.js ≥ 20。

```bash
npm install
npm start          # 或 npm run dev（热重载）
```

打开 <http://localhost:5310>（端口可用环境变量 `PORT` 修改）。

### 配置 yokimind 连接（页面右上角「设置」）

| 配置项 | 说明 | 用在哪 |
| --- | --- | --- |
| 服务地址 | 如 `http://localhost:60000` | 全部请求 |
| PAT 令牌 | `yki_` 开头。在 yokimind 网页 → 设置 → **智能体接入**（`/settings/agents`）→「创建令牌」 | 建文档 / 更新文档（Agent API） |
| 邮箱 + 密码 | yokimind 注册账号 | 登录换取会话 token，用于**图片上传**（`/media/upload` 走登录态，PAT 不行） |

> 不登录也可以推送：文档正常创建，只是图片保留微信外链（个别图可能防盗链或失效）。

配置保存在项目根目录 `config.json`（已 gitignore）。

## 使用

1. 粘贴一篇或多篇公众号文章链接（`https://mp.weixin.qq.com/s/...`），每行一个
2. 选择要推送的知识库与目录（不选则用设置里的默认位置）
3. 点「转换」→ 每篇生成一张卡片：元信息、图片统计、渲染预览 / MD 源码、复制、下载 `.md`
4. 点「推送到 yokimind」或「全部推送」→ 卡片显示入库结果与文档链接

## 目录结构

```
src/
  server.ts           # HTTP 服务入口（静态页 + /vendor/marked + API）
  routes.ts           # /api/* 路由
  push.ts             # 转换缓存、本地保存、推送编排（建档→传图→改写→回写）
  config.ts           # config.json 读写
  wechat/
    fetch.ts          # 抓取 + 拦截页识别（环境异常/已删除/违规）
    convert.ts        # JSDOM 清洗 + turndown 转换 + 元信息提取
    images.ts         # 图片并发下载 + 扩展名判定
  yokimind/
    client.ts         # yokimind API 客户端（PAT / 登录 token 双体系）
public/               # 前端单页（原生 JS，无构建）
tests/
  mock-yokimind.mjs   # yokimind mock 服务器（本地验证推送管线用）
data/articles/        # 转换留档（gitignore）
```

## 本地验证推送管线（不动真实数据）

```bash
node tests/mock-yokimind.mjs   # mock 起在 :5399
# 设置里把服务地址改为 http://localhost:5399，PAT 填 yki_test_pat，
# 用 test@example.com / pass123 登录，即可完整走通 转换→推送→图片改写 流程
# mock 收到的状态写入 .mock-state.json
```

## 已知限制 / FAQ

- **环境异常验证**：微信对服务器 IP 偶尔弹人工验证，报「环境异常」时在浏览器打开文章完成验证后稍后重试
- **付费/原创声明限制文章**：无法抓取，会报「未找到文章正文」
- **markdown 上限**：yokimind 单文档 50 万字符，超长文章会被拒绝
- **重复推送**：同一篇文章推送两次会生成两个文档（暂无去重，后续可按标题比对文档树）
- **视频号/小程序卡片**：无法转成 Markdown，正文中以引用块占位说明