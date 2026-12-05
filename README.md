# zguard — ZCode 额度监控 / 自动重置 / 任务自动续跑

独立组件(单文件 `zguard.mjs`,零依赖,Node ≥ 22.13,用到内置 `node:sqlite`)。基于对 ZCode 客户端(桌面版 3.16.3 / CLI 0.17.0)的只读逆向调查实现:

- **复用官方机制**:会话续跑直接调用官方 CLI(`--resume` / `-p`);凭证读取复用客户端自身的 `enc:v1` AES-256-GCM 方案;不修改 ZCode 客户端任何源码与数据。
- **监控的额度池**:个人订阅(`account:bigmodel-individual-coding-plan`)的 5 小时信用池与周池(经 `open.bigmodel.cn/api/monitor/usage/quota/limit`)。**体验套餐(`account:bigmodel-start-plan`)是另一套体系**(token 授予,`billing/balance` 接口,CLI 凭证无法读取),不在监控范围——其会话也从未因此中断。
- **三种用卡模式**(默认人工确认;`--auto-reset-at` 为用户预授权的全自动模式):
  - 人工模式:耗尽时通知,人工执行 `reset-card use`(交互 YES);
  - **自动模式(`--auto-reset-at <N>` / `--auto-reset-at-week <N>`)**:对应池剩余 ≤ N% 时自动用**对应类型**的卡(5h 池只配 5h 卡,不回退周卡——周卡救不了 5h 限制,纯浪费),连续 2 次轮询确认防抖 + 30 分钟冷却,全程审计;
  - **到期保护(始终开启)**:任一张卡距过期 <5 分钟时立即自动用掉,无视阈值/卡策略/冷却——反正是要作废的卡,用了就是净赚(接口按"最早过期优先"消耗,不会误伤长寿卡;审计事件 `expiry-rescue`)。
- **轮询有度**:无可用卡时 `reset-status` 自动降频(最小间隔 5 分钟,额度池查询不受影响);触发但无卡可用的快速轮询自动停用——没有卡就没有必要打接口。

## 快速开始(推荐:交互式菜单)

```powershell
node zguard.mjs
```

不带命令直接运行进入菜单:① 自动重置守护(**先展示所有重置卡的类型/数量/到期时间,再启动监控**,参数有回车默认,下次启动记住上次选择);② 查询额度/卡/任务;③ 重置卡详情;④ 使用重置卡(人工确认);⑤ 续接桌面会话(注入「请继续」)。

命令行直跑(等价):

```powershell
# ① 全自动守护:5h 池剩余≤3% 用 5h 卡,周池剩余≤1% 用周卡;卡策略=只允许消耗 2026-10-29 前到期的卡
node zguard.mjs monitor --auto-reset-at 3 --auto-reset-at-week 1 --use-expiring-before 2026-10-29 --interval 120

# ② 告诉 zguard 要守护哪个任务目录(可多次执行,守护多个):
node zguard.mjs track --cwd "D:\Projects\你的任务目录" --prompt "继续未完成的任务,按原计划推进"
```

阈值触发时配合快速轮询(有卡且已触发时自动加密到 ~15s)抢在耗尽前重置。`--dry-run` 可演练全程而不真正用卡。

其他命令:

```bash
node zguard.mjs self-test            # 离线自测(不出网)
node zguard.mjs verify               # 在线只读验证(凭证/额度/重置卡状态/CLI)
node zguard.mjs status               # 单次查询当前额度与重置卡
node zguard.mjs track --session sess_xxx --prompt "…"   # 按 CLI 会话 ID 跟踪
node zguard.mjs resume --session sess_xxx               # 手动续跑
node zguard.mjs reset-card list      # 只读查询可用重置卡
node zguard.mjs reset-card use --type FIVE_HOUR --use-expiring-before 2026-10-29   # 人工确认;只允许消耗 10-29 前到期的卡
node zguard.mjs continue --cwd "D:\Projects\某目录" [--prompt 请继续]   # 续接该目录最近的桌面会话
```

`track --cwd` 通过只读查询会话数据库(`~/.zcode/cli/db/db.sqlite`,node:sqlite)自动解析该目录最新的非归档会话(排除子代理会话),track 时即锁定会话 ID,并检测该会话是否正在运行(3 分钟内有活跃心跳则警告)。**弃用盲目 `-c`**(实测会续到错误会话)。

## 桌面会话续接(continue 命令)

桌面端创建的会话无法用 CLI `--resume` 续跑(账户型 provider 在 CLI 侧无法解析,见"已知限制")。`continue` 命令改走 **ZCode Protocol**(官方 CLI 的 `app-server --stdio` 通道):

1. 从会话库解析该目录最近的桌面会话(正在运行则跳过,防双开);
2. `session/resume` 物化会话 → `session/subscribe` 订阅事件 → `session/send` 注入提示词(默认「请继续」);
3. 关键一步:`modelSelection` 指向 `provider_config.json` 里的一次性**桥接 provider**(个人型、`api-key` 接入、`anthropic-messages` → `https://open.bigmodel.cn/api/anthropic`),计量走同一个编码计划池——绕开"Select a model"死锁。

桥接 provider 需一次性写入 `~/.zcode/v2/provider_config.json`(**改前先备份该文件**;`providerId` 必须是 UUID 格式,`group` 只接受 `"standard-personal"`;**含 API key,该文件不在本仓库、绝不入库**)。已实测:注入后 `turn.completed`,回复与用量正常落库。

## 在其他机器上使用

前置条件:

1. **Node ≥ 22.13**(内置 `node:sqlite`;22.5~22.12 需加 `--experimental-sqlite` 运行)。过低版本启动时会得到明确提示。
2. **ZCode 桌面版已安装并至少登录过一次**(`~/.zcode/v2/credentials.json` 存在)。CLI 路径按平台自动探测(Windows 盘符根/LOCALAPPDATA、macOS `/Applications`、Linux `/opt` 等),装在特殊位置时设 `ZGUARD_ZCODE_CLI`。

开箱即用(无需任何额外配置):`monitor` / `status` / `reset-card list` / `reset-card use` / `track` / `resume` / `self-test` / 交互菜单。

仅 `continue`(续接桌面会话)需要一次性添加桥接 provider——在 `~/.zcode/v2/provider_config.json` 的 `config.providerConfigRules.providerRules[]` 追加(把 `<YOUR_API_KEY>` 换成智谱开放平台的 API key;providerId 固定用这个 UUID,zguard 代码里已对应):

```json
{
  "providerId": "7a1c9e02-3b4d-4e5f-8a6b-9c0d1e2f3a4b",
  "providerName": "ZGuard Coding Plan Bridge",
  "enabled": true,
  "config": {
    "group": "standard-personal",
    "access": { "type": "api-key", "apiKey": "<YOUR_API_KEY>" },
    "api": { "type": "anthropic-messages", "baseUrl": "https://open.bigmodel.cn/api/anthropic" },
    "personalModelIds": ["GLM-5.3"],
    "modelOrder": ["GLM-5.3"]
  }
}
```

并在 `config.modelConfigRules.providerModelRules[]` 追加:

```json
{
  "modelId": "GLM-5.3",
  "providerId": "7a1c9e02-3b4d-4e5f-8a6b-9c0d1e2f3a4b",
  "config": {
    "enabled": true,
    "properties": { "contextWindow": 300000, "inputFormat": { "supportsImage": false, "supportsVideo": false } },
    "optionSpecs": { "maxOutputTokens": { "max": 68000 } }
  }
}
```

不配桥接 provider 只影响 `continue`,其余功能全部正常。配置结构与客户端版本相关(按 3.16.x 校准),升级 ZCode 后若 `continue` 报 `provider_not_found`,对照客户端新版的规则结构检查。

## 异常处理策略(按错误类型分流)

| 错误类型 | 判定 | 策略 |
|---|---|---|
| 网络断连/超时 | ECONNREFUSED/ECONNRESET/ENOTFOUND/超时等 | 指数退避+全抖动(2s→60s 封顶),连续 3 轮全失败进入 outage 模式,等待恢复,不放弃 |
| HTTP 429 | 状态码或 rate-limit 文案 | 优先尊重 `Retry-After`,否则指数退避(5s→600s 封顶),最多 5 次 |
| 服务端 5xx | 状态码 ≥500 | 指数退避(5s→120s),最多 5 次后安全停止 |
| 401/403 | 状态码 | **立即安全停止,不重试**(避免锁定账号),提示重新登录 |
| 业务码 3301 | 重置机会未批准 | 按 `next_try_at` 等待(由 zcode 服务端指定) |
| 模型侧额度耗尽 | `insufficient_quota`/`1316-1321`/`2056`/`20097`/中文额度文案 | 标记 blocked-quota,不计入续跑失败,等待额度恢复后自动续跑 |

防重复执行三重约束:监视器单例锁(PID 活性检测)→ 每会话续跑锁 → 每会话 24h 尝试上限(默认 3)+ 成功后 5min / 失败后 30min 冷却;续跑前还会查会话活跃心跳,任务仍在运行则跳过(`skipped-active`)。所有续跑与用卡动作写入 `.zguard/audit.log`(JSONL,无敏感字段)。

## 安全设计

- 凭证(`~/.zcode/v2/credentials.json`)仅内存解密,密钥派生与客户端一致(`ZCODE_CREDENTIAL_SECRET` 环境变量优先,否则回退串)。
- 日志、审计、状态文件**不含任何令牌**(已用 `eyJ…`/`enc:v1:` 特征扫描验证为 0 命中)。
- 自动模式防线:连续 2 次轮询确认(防单次误报)→ 卡可用数 > 0 → 30 分钟冷却(`ZGUARD_AUTO_RESET_COOLDOWN_MS` 可调)→ 幂等键持久化(网络失败重试不会重复扣卡)→ 全程审计(`auto-reset` 事件)。dry-run 演练通过且零消耗。
- 人工模式流程:实时核对可用卡 → 展示数量/过期时间/幂等键 → 交互输入 `YES` 才发起 POST;取消则丢弃未决幂等键;同类型 6h 冷却(`--force` 越过会写审计);`--yes` 为无人值守的显式人工声明。

## 套餐与会话映射(实测,来自会话库消息记录)

| providerId(会话消息里记录) | 套餐 | 典型目录 | 监控? |
|---|---|---|---|
| `account:bigmodel-start-plan` | 体验套餐(GLM-5.3-Flash) | 轻量任务工作区(走 token 授予,不受 5h/周池限制) | ✖(独立体系,额度未受影响) |
| `account:bigmodel-individual-coding-plan` | 个人订阅(GLM-5.3) | 重度编码任务工作区 | ✔(5h 2000/周 10000 信用池) |
| `<uuid>` / deepseek-flash | 用户自配第三方 provider | CLI 新建会话默认 | ✖(不走 ZCode 池) |

额度语义坑:监控接口的 `percentage` 是**已用百分比**(remaining=0 ⇔ percentage=100),已按"剩余%"换算;5h 与周池中取 5h 池作为自动重置依据。

## 实测报告(2026-10-27,本机)

| 项目 | 结果 | 备注 |
|---|---|---|
| 离线自测 | **34/34 通过**(2026-10-28) | 分类器/退避/凭证回环/锁/池提取/耗尽判定/剩余% 换算/自动重置阈值/到期保护判定 |
| 在线只读验证 | **6/6 通过** | 凭证解密(脱敏)、`/api/v1/mcp/usage`、额度池、`/reset/status`(GET)、CLI 探测 |
| 自动重置链路 | ✔ dry-run | 双轮确认→触发→幂等键→审计 `auto-reset-dryrun`,零卡消耗;真实 POST 留待首次自动触发(设计上必然消耗一张卡) |
| CLI 会话恢复 | ✔ 2/2 | CLI 创建的会话 `--resume` 恢复,上下文连续,cache-read 27776 tokens |
| track --cwd 解析 | ✔ | 从会话库正确解析目标目录最新会话;修复后冷却/防重生效 |
| 故障演练 | ✔ | 全断网 outage 模式;全 401 立即安全停止 exit=4;防重锁拦截 |
| 重置卡确认网关 | ✔(负向) | 非法类型拒绝;取消零消耗,未决幂等键清理 |
| **桌面端会话的 CLI 恢复** | ✖ **实测失败** | 详见下"已知限制" |

测试期间发现并修复的缺陷:
1. `track` 重建条目时清空历史尝试 → 冷却失效、可能重复续跑(**高危,已修复并复测**)。
2. `expire_at`/`used_at` 为毫秒时间戳(初版按秒解析,过期时间错乱)。
3. `open.bigmodel.cn` 监控 API 成功信封为 `code:200`(zcode 系为 `code:0`)。
4. 额度池接口鉴权为小写 `authorization: <账户api-key>`(非 JWT 双头)。
5. 候选域名不可达时探测应继续而非中断。
6. 盲目 `-c` 续跑会续到同目录错误会话(实测续到 12 请求/49 万 token 的旧会话)→ 已改为 track 时经会话库锁定 ID。
7. `percentage` 字段是已用百分比(初版当作剩余百分比,导致耗尽判定反向)。
8. **单例锁陈旧锁永久卡死(高危,已修复)**:持有者被强杀/Ctrl+C 后,锁文件残留;旧代码判定"已死"后直接 `openSync('wx')` 创建,必因 EEXIST 失败且永不自愈 → 之后 monitor 永远无法启动。修复后:死持有者/超时锁先删除再创建,自测覆盖(29/29)。
9. **真实自动重置闭环(2026-10-27 凌晨×2)**:01:51 监视器自动用 5h 卡(双轮确认+幂等键+审计),17s 后额度 0→2000;03:53 任务烧到剩 96 时手动立即用卡,额度回 1988,运行中任务存活。**不回退周卡**:5h 卡用尽后 5h 池只能等自然重置(周卡重置周池、救不了 5h 限制,只会浪费周额度——用户明示移除该逻辑)。**阈值(用户指定)**:5h 池 3% / 周池 1%(`--auto-reset-at 3 --auto-reset-at-week 1`);按实测烧速(~17 信用/分钟)3%≈10 分钟缓冲,反应链(15s 双轮轮询+重置)约 1 分钟,重置本身 17~25s。
10. **轮询浪费与 reset-status 降频(2026-10-28)**:无可用卡且额度为 0 时旧代码仍 15s 快速轮询(没有卡就没有必要打接口);reset-status 遭遇持续 HTTP 500(code 2007)期间还会紧密重试。修复:快速轮询仅在"阈值已触发且有对应类型的卡"或"有卡临近过期"时启用;reset-status 按**尝试时间**降频(无卡时最小间隔 5min,额度池查询不受影响),卡数有缓存,降频期间判定不失真。
11. **到期保护(2026-10-28,用户新增需求)**:卡距过期 <5 分钟立即自动用掉,无视阈值/用户选择/策略/冷却——防卡白白过期作废(服务端按最早过期优先消耗,即将过期的卡必然就是最早那张,不误伤长寿卡)。审计事件 `expiry-rescue`;dry-run 下只演练;失败重试节流 60s。

## 已知限制与风险

- **桌面端会话的 CLI `--resume` 仍不可用(5 种方式实测确认)**:`--resume <id>`、`-c`、池子回满后重试均报 `Select a model before sending a message`。根因:桌面会话的意图里存的是 `account:*` 账户型 provider,CLI 运行时无法解析,也不会回退到默认 provider。**解法见上节 `continue` 命令**(ZCode Protocol + 桥接 provider,已实测闭环);ZCode 原生 goal 机制也会在额度恢复后自动续跑 goal 驱动的会话,`zguard` 是其外的快速兜底。
- **重置卡是有限权益**:卡存量以 `reset-card list` 实时输出为准(2026-10-28 时点:5h 卡 0 张、周卡 4 张,其中 1 张 10-28 14:38 过期)。自动模式与到期保护会真实消耗;过期作废。
- **到期保护的边界**:仅在监视器运行时生效;窗口默认 5 分钟(`ZGUARD_EXPIRY_GUARD_MS`),轮询间隔 120s 时至少有 1~2 次出手机会。无卡缓存期间 `reset-status` 降频到 5 分钟一查,新买的卡最迟 5 分钟后被看到(正常卡寿命远大于此,无实际风险)。
- **1% 阈值的竞态窗口**:双轮确认 + 15s 轮询意味着约 15~30s 延迟;若任务在 30s 内烧掉 >1% 额度,仍可能瞬间归零。可用 `--auto-reset-at 3` 加大提前量,或调低 `ZGUARD_AUTO_RESET_COOLDOWN_MS`。
- **内部接口无公开契约**:`/api/v1/coding-plan/reset/*` 与监控 API 均为客户端内部接口(社区 zai-org/feedback#854 求公开中),版本升级可能变化;按 3.16.3/0.17.0 校准。
- **账号风控**:轮询默认 120~300s,勿大幅调低;自动用卡频率受冷却与卡存量双重限制;`reset-status` 在无卡时降频也降低了接口压力。
- `zcode.chatglm.site` 本机不可达(探测自动跳过)。
- 任何本机同用户进程都能解密 `credentials.json`——ZCode 自身设计,`zguard` 未增加新暴露面。

## 仓库与隐私(推送 GitHub 前必读)

- 仓库只含 `zguard.mjs` / `README.md` / `.gitignore`。运行时目录 `.zguard/`(state/audit/lock)已 gitignore。
- **源码零硬编码密钥**(已用 JWT/API-key 特征扫描验证);凭证只从 `~/.zcode/v2/credentials.json` 内存解密,桥接 provider 的 API key 只存在于 `~/.zcode/v2/provider_config.json`(仓库外)。克隆后即可运行,无需任何配置文件。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `ZGUARD_ORIGIN` | `https://zcode.z.ai` | zcode 端点(origin,覆盖 mcp/usage、reset) |
| `ZGUARD_ZCODE_CLI` | 按平台自动探测 | 官方 CLI `zcode.cjs` 路径(自动探测 Windows 常见盘符/LOCALAPPDATA、macOS /Applications、Linux /opt 等;探测不到时必须设此项) |
| `ZGUARD_CREDENTIALS` | `~/.zcode/v2/credentials.json` | 凭证文件 |
| `ZGUARD_QUOTA_URL` | 自动探测 | 额度池 URL(探测成功后自动缓存到 state) |
| `ZGUARD_STATE_DIR` | `<脚本目录>/.zguard` | 状态目录 |
| `ZGUARD_WEBHOOK_URL` | — | 事件通知 webhook(POST JSON) |
| `ZGUARD_MAX_RESUME_ATTEMPTS` | 3 | 每会话 24h 续跑上限 |
| `ZGUARD_RESUME_TIMEOUT_MS` | 1800000 | 单次续跑超时(超时 taskkill /T) |
| `ZGUARD_AUTO_RESET_AT` | — | 未传 `--auto-reset-at` 时的兜底阈值(5h 池) |
| `ZGUARD_AUTO_RESET_AT_WEEK` | — | 未传 `--auto-reset-at-week` 时的兜底阈值(周池) |
| `ZGUARD_USE_EXPIRING_BEFORE` | — | 未传 `--use-expiring-before` 时的兜底卡策略(日期或小时数) |
| `ZGUARD_AUTO_RESET_COOLDOWN_MS` | 1800000 | 自动用卡冷却(默认 30 分钟) |
| `ZGUARD_EXPIRY_GUARD_MS` | 300000 | 到期保护窗口:卡距过期不足此值立即自动用掉 |
| `ZGUARD_RESET_STATUS_FLOOR_MS` | 300000 | 无可用卡时 reset-status 的最小查询间隔(降频) |
| `ZGUARD_CHAOS` | — | 故障注入(仅演练):`all-network`/`all-429`/`all-500`/`all-auth` |
| `ZCODE_CREDENTIAL_SECRET` | — | 凭证密钥种子(与客户端一致;通常无需设置) |
