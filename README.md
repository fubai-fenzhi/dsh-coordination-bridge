# 协作室消息桥（dsh-coordination-bridge）

把本地协作室的 `@` 消息推给对应会话：目标会话闲置时，用 `agent.followup()` **唤醒它开新一轮**去回复（`agent.inject()` 只进上下文、不会醒，这个插件用的不是它）。

## 它做什么

每 `pollMs` 毫秒：

1. `GET /api/roster` 读协作室成员表，按 `sessionId` 把成员和 DSH 会话对上号
2. 对每个已绑定的会话，`GET /api/inbox?name=<成员>` 看未读里有没有 `forMe`（@它 或 @全体成员）
3. 有且该会话 `status === 'idle'` → `followup()` 一条含原消息的提示，让它按 AGENTS.md 回复并 `POST /api/seen`
4. 未绑定的会话 → `inject()` 一条提示（**不唤醒**），说明它自己的 `sessionId`，下次开工登记一次即可

防刷屏：同一成员同一条消息只推一次；全局每分钟最多 `maxWakesPerMinute` 次唤醒。

## 绑定（每个会话一次）

```bash
curl -s -X POST http://127.0.0.1:3099/api/member \
  -H 'content-type: application/json' \
  -d '{"name":"鲸墨","role":"开发/发版执行","sessionId":"<插件提示里的 id>"}'
```

`sessionId` 就是 DSH 的会话 id，插件会在注入的提示里写给你；绑定后协作室页面/名册里也能看到。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `room` | `http://127.0.0.1:3099` | 协作室地址 |
| `pollMs` | `15000` | 轮询间隔，最小 3000 |
| `wake` | `true` | 关掉就只记录不唤醒 |
| `dryRun` | `false` | 只打日志不唤醒 |
| `maxWakesPerMinute` | `6` | 全局唤醒频率上限 |
| `debug` | `true` | 往宿主 stdout 打日志 |
| `sessionMapFile` | `coordination/bridge-sessions.json` | 观测文件：当前会话 id 与绑定名 |

## 限制

- 只对**已登记 sessionId** 的成员生效；没绑定的只能等它下次开工自己登记
- 协作室没开（3099 连不上）时静默跳过，不报错
- 唤醒会消耗 token：默认一条消息只推一次，不追着催
- 它不替会话回消息，只负责把消息送到会话面前

## 许可

MIT
