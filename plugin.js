// dsh-memobase-profile —— 把 DSH 会话接入 Memobase 用户画像（方案 B：外置 Memobase 后端）。
//
// 宿主基线：DSH 0.2.1-rc.2（自 0.1.5-rc.1 迁入）。
// 0.2.x 实测仍存在的 API：session/event、systemPrompt.section({name,order,text})、
//   tools.register({name,description,parameters,output{schema,render},execute})。
//   三处适配见下方 [0.2.x ADAPT]，其余逻辑保持 0.1.5 原样。
//
// 三个能力：
//   1) 捕获：session/event 里收 user/assistant 文本，turn/end 时 insert 到 Memobase（fire-and-forget，fail-open）
//   2) 注入：systemPrompt.section 把 Memobase context() 缓存追加进 system prompt（空串丢弃）
//   3) 工具：memobase_profile 按需取画像（json/text/context/refresh）
// 全程 fail-open：Memobase 不可用只记日志，绝不阻塞 DSH 回合。
//
// 依赖：Node 内置（fetch/crypto）+ Schemastery（config schema）。

import { createHash } from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'

export const name = 'memobase-profile'
export const inject = ['tools', 'systemPrompt']

export const Config = Schema.object({
  // 以下三项必填，默认为空：未填全时插件显式停用并提示，不会带着无效配置运行。
  // baseUrl 示例：http://127.0.0.1:8019 或 https://mem.example.com
  baseUrl: Schema.string().default(''),
  apiKey: Schema.string().default(''),
  // userId 是你在 Memobase 里的用户标识：自定义字符串（会被映射为稳定 UUID）或直接给 UUID。
  userId: Schema.string().default(''),
  injectToPrompt: Schema.boolean().default(true),
  capture: Schema.boolean().default(true),
  flushOnTurnEnd: Schema.boolean().default(true),
  timeoutMs: Schema.number().default(30000),
  // ---- 上下文取数过滤（对齐 GET /users/context 的 query 参数；空数组/0 = 走服务端默认）----
  onlyTopics: Schema.any().default([]),
  preferTopics: Schema.any().default([]),
  maxTokenSize: Schema.number().default(0),
  maxSubtopicSize: Schema.number().default(0),
  profileEventRatio: Schema.number().default(0),
  timeRangeInDays: Schema.number().default(0),
  topicLimits: Schema.any().default(null),
  customizeContextPrompt: Schema.string().default(''),
})

// ---- 确定性 uuid5(NAMESPACE_URL, name)（RFC 4122 §4.3）----
const NAMESPACE_URL = '6ba7b8119dad11d180b400c04fd430c8'
function uuid5(name) {
  const bytes = createHash('sha1').update(Buffer.concat([Buffer.from(NAMESPACE_URL, 'hex'), Buffer.from(name, 'utf8')])).digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x50 // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // variant 10xx
  const h = bytes.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

function resolveUid(cfg) {
  // 用户可显式给一个 UUID 作 memobaseUid（高级用法）；否则由 userId 确定性映射。
  const raw = String(cfg.userId || '').trim()
  if (!raw) return null
  const uuidRe = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
  if (uuidRe.test(raw)) return raw.toLowerCase()
  return uuid5(`memobase://${raw}`)
}

// cordis Config 字段可能是裸值，也可能是 { value } 描述符；统一解包。
function cfgVal(v, d) {
  if (v !== null && typeof v === 'object' && 'value' in v) return v.value
  return v === undefined || v === null ? d : v
}

export function apply(ctx, config) {
  const baseUrl = String(cfgVal(config.baseUrl, ''))
  const apiKey = String(cfgVal(config.apiKey, ''))
  const userId = String(cfgVal(config.userId, ''))
  const injectToPrompt = cfgVal(config.injectToPrompt, true)
  const capture = cfgVal(config.capture, true)
  const flushOnTurnEnd = cfgVal(config.flushOnTurnEnd, true)
  const timeoutMs = Number(cfgVal(config.timeoutMs, 30000))

  // ---- 上下文取数参数：控制「用户当前状态」里出现哪些主题、留多少 token ----
  // 服务端默认 max_token_size=1000 / profile_event_ratio=0.6，profile 部分是
  // 按 updated_at 竞争同一份预算，所以主题会随更新漂移。用 only_topics 白名单 +
  // 放大预算即可把它钉死。
  const asList = (v) => {
    const raw = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(',') : [])
    return raw.map((s) => String(s).trim()).filter(Boolean)
  }
  const onlyTopics = asList(cfgVal(config.onlyTopics, []))
  const preferTopics = asList(cfgVal(config.preferTopics, []))
  const maxTokenSize = Number(cfgVal(config.maxTokenSize, 0)) || 0
  const maxSubtopicSize = Number(cfgVal(config.maxSubtopicSize, 0)) || 0
  const profileEventRatio = Number(cfgVal(config.profileEventRatio, 0)) || 0
  const timeRangeInDays = Number(cfgVal(config.timeRangeInDays, 0)) || 0
  const customizeContextPrompt = String(cfgVal(config.customizeContextPrompt, '') || '')
  const topicLimitsVal = cfgVal(config.topicLimits, null)
  const topicLimits = typeof topicLimitsVal === 'string'
    ? topicLimitsVal.trim()
    : (topicLimitsVal && typeof topicLimitsVal === 'object' ? JSON.stringify(topicLimitsVal) : '')

  const contextQuery = (() => {
    const qs = new URLSearchParams()
    for (const t of onlyTopics) qs.append('only_topics', t)
    for (const t of preferTopics) qs.append('prefer_topics', t)
    if (maxTokenSize > 0) qs.set('max_token_size', String(maxTokenSize))
    if (maxSubtopicSize > 0) qs.set('max_subtopic_size', String(maxSubtopicSize))
    if (profileEventRatio > 0) qs.set('profile_event_ratio', String(profileEventRatio))
    if (timeRangeInDays > 0) qs.set('time_range_in_days', String(timeRangeInDays))
    if (topicLimits) qs.set('topic_limits_json', topicLimits)
    if (customizeContextPrompt) qs.set('customize_context_prompt', customizeContextPrompt)
    const s = qs.toString()
    return s ? `?${s}` : ''
  })()

  const log = ctx.logger('memobase-profile')

  // 配置校验：baseUrl / apiKey / userId 三项必填。未填全就显式停用，
  // 避免带着空地址打请求、把失败刷进日志（也让用户一眼知道该填什么）。
  const missing = [
    ['baseUrl', baseUrl],
    ['apiKey', apiKey],
    ['userId', userId],
  ]
    .filter(([, v]) => !String(v).trim())
    .map(([k]) => k)
  if (missing.length) {
    log.warn?.(
      `memobase-profile 未启用：缺少 ${missing.join(', ')}。` +
        `请在 profile 的 cordis.patch.yml 里为 memobase-profile 补全 config 的这三项（说明见 README）。`
    )
    return
  }

  const uid = resolveUid({ userId })
  const base = baseUrl.replace(/\/$/, '') + '/api/v1'
  const headers = () => ({
    'Content-Type': 'application/json',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  })
  const doFetch = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: headers(),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { json = null }
    if (!res.ok) {
      const msg = json?.errmsg || json?.detail || `HTTP ${res.status}`
      throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg))
    }
    return json?.data ?? null
  }

  const api = {
    create: () => doFetch('POST', '/users', { id: uid, data: { name: userId } }),
    insert: (messages) => doFetch('POST', `/blobs/insert/${uid}`, {
      blob_type: 'chat',
      blob_data: { messages },
    }),
    flush: () => doFetch('POST', `/users/buffer/${uid}/chat?wait_process=true`),
    context: () => doFetch('GET', `/users/context/${uid}${contextQuery}`),
    profile: () => doFetch('GET', `/users/profile/${uid}`),
    // 连通性自检：GET /api/v1/healthcheck（Memobase 0.0.4x 起恒返回 errno=0）
    healthcheck: () => doFetch('GET', '/healthcheck'),
  }

  if (!uid) {
    log.warn?.('memobase-profile: userId 无法解析为 uid，插件停用（捕获/注入/工具均不生效）')
    return
  }

  // ---- 每会话捕获状态（WeakMap 随 session 释放）----
  const turns = new WeakMap() // session -> { user: [], assistant: [], dirty: bool }
  const turnState = (session) => {
    let s = turns.get(session)
    if (!s) { s = { user: [], assistant: [], dirty: false }; turns.set(session, s) }
    return s
  }
  const textOf = (content) =>
    (Array.isArray(content) ? content : [])
      .filter((b) => b && b.type === 'text')
      .map((b) => b.text ?? '')
      .join('')

  // 注入缓存与预热标志（[0.2.x ADAPT-2] 提前声明，避免 effect 闭包读 TDZ）
  const cache = { text: '' }
  let warmDone = false

  const refreshCache = async () => {
    try {
      const c = await api.context()
      if (typeof c?.context === 'string' && c.context.trim()) cache.text = c.context.trim()
    } catch (e) {
      log.warn?.(`context 刷新失败（忽略）: ${e.message}`)
    }
  }

  // 启动时预热一次缓存（不阻塞 apply）
  ctx.effect(() => {
    let stopped = false
    ;(async () => {
      try {
        await api.create().catch(() => {}) // 幂等：已存在报 duplicate，忽略
        await refreshCache()
      } catch (e) { log.warn?.(`启动预热失败（忽略）: ${e.message}`) }
      if (!stopped) warmDone = true
    })()
    return () => { stopped = true }
  })

  if (injectToPrompt) {
    ctx.systemPrompt.section({
      name: 'memobase:context',
      order: 900,
      // [0.2.x ADAPT-1] 0.2.x 的 PromptSection 新增 interpolate（默认 true），
      // 会把 {{name}} 当 prompt 变量插值。画像文本是任意自然语言，必须原样保留。
      interpolate: false,
      text: () => {
        if (!warmDone) return ''
        return cache.text
      },
    })
  }

  // ---- 捕获：session/event ----
  if (capture) {
    ctx.on('session/event', (session, event) => {
      const st = turnState(session)
      if (event.type === 'user/message') {
        const t = textOf(event.data?.content)
        if (t) st.user.push(t)
      } else if (event.type === 'assistant/message') {
        const t = textOf(event.data?.message?.content)
        if (t) st.assistant.push(t)
      } else if (event.type === 'turn/end') {
        const msgs = [
          ...st.user.map((content) => ({ role: 'user', content })),
          ...st.assistant.map((content) => ({ role: 'assistant', content })),
        ]
        st.user = []; st.assistant = []
        if (msgs.length) {
          // fire-and-forget，fail-open
          ;(async () => {
            try { await api.insert(msgs) } catch (e) { log.warn?.(`insert 失败（忽略）: ${e.message}`) }
            if (flushOnTurnEnd) {
              try { await api.flush() } catch (e) { log.warn?.(`flush 失败（忽略）: ${e.message}`) }
            }
            await refreshCache()
          })()
        }
      }
    })
  }

  // ---- 工具：memobase_profile ----
  // [0.2.x ADAPT-3] 0.2.x 的 ToolDefinition 结构未变（parameters + output{schema,render} + execute）；
  // 只有 execute 多了第二参 exec(signal)，此处不声明 timeoutMs，故无需转发。
  ctx.tools.register({
    name: 'memobase_profile',
    description:
      '读取当前用户在 Memobase 中的长期画像（公司/技术栈/偏好/当前项目等），或触发一次 LLM 画像刷新。' +
      'mode: ping=测试连接并回显脱敏配置（排查用），json=结构化画像字段，text=画像键值，context=注入用的记忆文本，refresh=先 flush 缓冲再返回 context。',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['ping', 'json', 'text', 'context', 'refresh'],
          description: '读取模式。默认 context（注入用的记忆文本）。ping=测试连接并回显脱敏配置。json=结构化画像字段，text=画像键值，refresh=先 flush 缓冲再返回 context。',
        },
      },
      required: [],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const mode = args?.mode || 'context'
      const maskedKey = apiKey.length > 4 ? `${apiKey.slice(0, 4)}…（共 ${apiKey.length} 位）` : '(未设置)'
      try {
        if (mode === 'ping') {
          try {
            await api.healthcheck()
            return [
              '✅ 连接正常',
              `- baseUrl: ${baseUrl}`,
              `- apiKey:  ${maskedKey}`,
              `- userId:  ${userId}`,
              `- uid:     ${uid}`,
            ].join('\n')
          } catch (e) {
            return [
              `❌ 连接失败：${e.message}`,
              `- baseUrl: ${baseUrl}`,
              `- apiKey:  ${maskedKey}`,
              '排查顺序：地址能否访问（含 /api/v1）→ 令牌是否正确 → 端口/防火墙是否放行。',
            ].join('\n')
          }
        }
        if (mode === 'refresh') {
          await api.flush()
          await refreshCache()
          return cache.text || '（无画像数据）'
        }
        if (mode === 'context') {
          const c = await api.context()
          return typeof c?.context === 'string' ? c.context : '（无画像数据）'
        }
        const p = await api.profile()
        const profiles = p?.profiles || []
        if (!profiles.length) return '（无画像数据）'
        if (mode === 'json') return JSON.stringify(profiles, null, 2)
        // text：键值形式
        return profiles
          .map((x) => {
            const a = x.attributes || {}
            const k = a.sub_topic ? `${a.topic}::${a.sub_topic}` : (a.topic || '?')
            return `- ${k}: ${x.content}`
          })
          .join('\n')
      } catch (e) {
        return `Memobase 不可用：${e.message}`
      }
    },
  })

  log.info?.(`memobase-profile 已启用 uid=${uid} baseUrl=${base} inject=${injectToPrompt} capture=${capture} query=${contextQuery || '(默认)'}`)
}
