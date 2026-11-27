# dsh-memobase-profile

把每个 DSH 会话接到**你自己的** [Memobase](https://github.com/memodb-io/memobase) 后端：自动捕获对话、把长期用户画像注入 system prompt，并提供一个 `memobase_profile` 工具按需读取画像。

自带后端，自带凭据——插件本身不含任何人的服务器地址或令牌，装完要你填三项才能启用。

- **捕获**：每个会话的 user/assistant 消息在 `turn/end` 时写入 Memobase，并触发一次 LLM 画像抽取（fire-and-forget，失败只记日志）。
- **注入**：把 Memobase 的 `context()`（长期画像记忆）作为一个 system prompt 段追加进去。
- **工具**：`memobase_profile`，支持 `ping` / `context` / `json` / `text` / `refresh`。

全程 fail-open：Memobase 不可用时只记日志，绝不阻塞 DSH 回合。

## 安装

```bash
dsh plugin --profile web add dsh-memobase-profile
```

## 配置

在你的 profile 覆盖层（`$DSH_HOME/profiles/<name>/cordis.patch.yml`）里填三项：

| 字段 | 必填 | 说明 |
|---|---|---|
| `baseUrl` | ✅ | 你的 Memobase 地址，**含协议与端口，不带 `/api/v1`**。例：`http://127.0.0.1:8019`、`https://mem.example.com` |
| `apiKey` | ✅ | Memobase 的 Bearer 令牌 |
| `userId` | ✅ | 你在 Memobase 里的用户标识。给任意字符串（插件按 `uuid5("memobase://" + userId)` 映射成稳定 UUID），或直接给 UUID |

三项**默认都是空**：只要缺一个，插件就显式停用并在日志里列出缺哪项——不会带着空地址反复请求。

```yaml
- id: memobase-profile
  config:
    baseUrl: "http://127.0.0.1:8019"
    apiKey: "<your-api-token>"
    userId: "your-name"
    # 以下可选，保持默认即可
    injectToPrompt: true      # 是否注入 system prompt
    capture: true             # 是否捕获对话
    flushOnTurnEnd: true      # turn 结束时是否触发 LLM 抽取
    timeoutMs: 30000          # HTTP 超时（毫秒）
```

### 高级取数参数（可选）

对齐 Memobase `GET /api/v1/users/context` 的查询参数，留空/0 表示走服务端默认：

| 字段 | 说明 |
|---|---|
| `onlyTopics` | 主题白名单，如 `["context","preference"]`，把注入内容钉死在固定主题上 |
| `preferTopics` | 优先主题 |
| `maxTokenSize` | 注入预算（token） |
| `maxSubtopicSize` | 单个子主题上限 |
| `profileEventRatio` | 画像与事件的内容配比 |
| `timeRangeInDays` | 事件回看天数 |
| `topicLimits` | 每主题条数限制（JSON） |
| `customizeContextPrompt` | 自定义注入模板；文本里用 `{profile_section}` 占位 |

## 验证配置

配好后让 agent 调一次工具，`mode=ping`：

```
memobase_profile(mode="ping")
```

成功返回：

```
✅ 连接正常
- baseUrl: http://127.0.0.1:8019
- apiKey: abcd…（共 40 位）
- userId:  your-name
- uid:     5f2c…-…（映射后的 UUID）
```

令牌只显示前 4 位，截图分享不会泄密。

## 故障排查

| 现象 | 处理 |
|---|---|
| 日志出现「未启用：缺少 baseUrl, apiKey, userId」 | 三个必填项没填全，检查 profile 覆盖层 |
| `ping` 报 `401` / `Unauthorized` | 令牌不对。注意别把地址或密码当成 apiKey |
| `ping` 报超时 / `fetch failed` | `baseUrl` 不通。确认端口开放、协议正确（http/https）、有没有写在反代后面 |
| `ping` 报 404 | `baseUrl` 里多写了 `/api/v1`（插件会自己拼） |
| 注入没生效 | 新会话才生效；`injectToPrompt` 是否为 true；画像是否为空（`mode=context` 看） |
| 画像一直是旧的 | `flushOnTurnEnd` 触发的是后台抽取，需要几十秒；可 `mode=refresh` 手动刷 |

## 数据流向与隐私

- 会话文本会发送到**你配置的 `baseUrl`**，插件不发往任何其他地方。
- `apiKey` 以明文存在你的 profile 配置里（DSH 的既有约定）；建议用只读/最小权限的 Memobase 令牌，并确保该文件权限收紧。
- 画像抽取由你的 Memobase 后端调用你自己的 LLM，不经过本插件。

## 兼容性

- DSH `>=0.2.1-rc.1 <0.3.0`
- Memobase `>=0.0.42`（使用 `/api/v1/users/*`、`/api/v1/blobs/insert/*`、`/api/v1/healthcheck`）
- Node `>=20.11`（依赖内置 `fetch` 与 `node:crypto`）

## License

MIT