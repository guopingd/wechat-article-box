import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const PROJECT_ROOT = ROOT
export const CONFIG_PATH = process.env.CONFIG_PATH
  ? resolve(process.env.CONFIG_PATH)
  : resolve(ROOT, 'config.json')
export const DATA_DIR = resolve(ROOT, 'data')
export const PUBLIC_DIR = resolve(ROOT, 'public')

export interface AppConfig {
  yokimind: {
    /** yokimind 服务地址，如 http://localhost:60000 */
    baseUrl: string
    /** 个人访问令牌（yki_ 前缀），用于 Agent API：建文档/更新文档 */
    pat: string
    /** 登录会话 token，用于 /media/upload 上传图片（通过邮箱密码登录获取） */
    token: string
    /** 登录邮箱（仅展示用） */
    email: string
  }
  defaults: {
    /** 默认推送到的知识库 ID */
    wikiId: string
    /** 默认父目录节点 ID（空 = 知识库根目录） */
    parentId: string
    /** 转换时是否保存图片到本地 data/articles/ */
    saveLocal: boolean
  }
}

const DEFAULT_CONFIG: AppConfig = {
  yokimind: { baseUrl: 'http://localhost:60000', pat: '', token: '', email: '' },
  defaults: { wikiId: '', parentId: '', saveLocal: true },
}

let cache: AppConfig | null = null

export function loadConfig(): AppConfig {
  if (cache) return cache
  if (existsSync(CONFIG_PATH)) {
    try {
      const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'))
      cache = {
        yokimind: { ...DEFAULT_CONFIG.yokimind, ...(raw.yokimind ?? {}) },
        defaults: { ...DEFAULT_CONFIG.defaults, ...(raw.defaults ?? {}) },
      }
      return cache
    } catch (err) {
      console.error('[config] 读取 config.json 失败，使用默认配置:', err)
    }
  }
  cache = structuredClone(DEFAULT_CONFIG)
  return cache
}

export function saveConfig(patch: DeepPartial<AppConfig>): AppConfig {
  const cfg = loadConfig()
  if (patch.yokimind) Object.assign(cfg.yokimind, patch.yokimind)
  if (patch.defaults) Object.assign(cfg.defaults, patch.defaults)
  mkdirSync(dirname(CONFIG_PATH), { recursive: true })
  const tmp = CONFIG_PATH + '.tmp'
  writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf-8')
  renameSync(tmp, CONFIG_PATH)
  return cfg
}

/** 返回给前端的脱敏视图 */
export function publicConfig(cfg: AppConfig) {
  return {
    yokimind: {
      baseUrl: cfg.yokimind.baseUrl,
      patSet: Boolean(cfg.yokimind.pat),
      tokenSet: Boolean(cfg.yokimind.token),
      email: cfg.yokimind.email,
    },
    defaults: cfg.defaults,
  }
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] }