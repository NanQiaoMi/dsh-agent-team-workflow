# v2.5 live run A/B 采集协议

本文件定义如何采集 PR-7 仍缺口的「真实 run token / 墙钟」证据。未按本协议采集并归档的
数字，不得写入 `README.md` 的结论表。

## 1. 前置条件

- 具备 DSH Host 与 Agent Teams 运行环境，可发起真实模型调用。
- 同一台机器、同一 provider、同一模型、同一 `thinking` 配置。
- 同一仓库 fixture、同一任务描述、同一 item 拆分、同一 owner/reviewer 分配、
  同一验证命令、同一审阅深度与 worktree 模式。
- before / after 各至少 **3 次**完整 run（`team_flow_plan` → `finalized`）。

## 2. 对照版本

| 组 | 代码版本 | 说明 |
|---|---|---|
| before | `d237030`（v2.5 堆叠之前的 `main`） | 无 bench、无 verify cache、无状态读缓存、无工具阶段化 |
| after | v2.5 全部堆叠 PR 合并后的 commit | 本目录所在分支合并后填写 |

两组必须使用相同的 `.agentteam` 初始状态（建议每次 run 前清空该目录），并记录
Node 版本、OS、provider、模型名与测试命令。

## 3. 每次 run 需要归档的文件

在 `docs/evidence/live-v25/runs/<before|after>-<序号>/` 下保存：

- `state.json`：`.agentteam/teams/<teamId>/state.json`
- `report.md`：`.agentteam/teams/<teamId>/report.md`
- `meta.json`：环境与配置（见下）

`meta.json` 模板：

```json
{
  "label": "before-1",
  "commit": "<git rev-parse HEAD>",
  "date": "<ISO-8601>",
  "node": "v22.14.0",
  "os": "darwin",
  "provider": "<provider name>",
  "model": "<model id>",
  "objective": "<same text for every run>",
  "itemCount": 3,
  "reviewDepth": "standard",
  "worktreeMode": "parallel",
  "verifyCommands": ["node --test test/*.test.mjs"],
  "notes": "<cold start? retries? anomalies?>"
}
```

## 4. 从 `state.json` 提取一行指标

```bash
node --input-type=module - "$PWD/state.json" <<'EOF'
import { readFile } from 'node:fs/promises'
const file = process.argv[2]
const s = JSON.parse(await readFile(file, 'utf8'))
const items = Array.isArray(s.items) ? s.items : []
const reviews = items.flatMap((item) => (Array.isArray(item.reviews) ? item.reviews : []))
const submitted = reviews.filter((review) => review.status === 'submitted')
const approving = new Set(['approve', 'approve_with_nits'])
const firstPassApproved = items.filter((item) => {
  const first = item.reviews
    ?.filter((review) => review.status === 'submitted')
    .sort((a, b) => (a.round ?? 0) - (b.round ?? 0))[0]
  return item.status === 'approved' && first !== undefined && approving.has(first.verdict)
}).length
const totals = s.usage?.totals ?? {}
const num = (key) => (Number.isFinite(totals[key]) ? totals[key] : 0)
const events = Array.isArray(s.events) ? s.events : []
const count = (type) => events.filter((event) => event.type === type).length
console.log(JSON.stringify({
  runId: s.runId,
  phase: s.phase,
  items: items.length,
  approved: items.filter((item) => item.status === 'approved').length,
  firstPassApproved,
  firstPassApproveRate: items.length > 0 ? firstPassApproved / items.length : null,
  reworkRounds: submitted.filter((review) => !approving.has(review.verdict)).length,
  createdAt: s.createdAt ?? null,
  finalizedAt: s.finalizedAt ?? null,
  wallClockMs: s.createdAt && s.finalizedAt
    ? Date.parse(s.finalizedAt) - Date.parse(s.createdAt)
    : null,
  uncachedInputTokens: num('uncachedInputTokens'),
  outputTokens: num('outputTokens'),
  cacheReadTokens: num('cacheReadTokens'),
  cacheWriteTokens: num('cacheWriteTokens'),
  totalTokens: num('uncachedInputTokens') + num('outputTokens') + num('cacheReadTokens') + num('cacheWriteTokens'),
  memberTotals: s.usage?.members ?? null,
  verifyCacheHits: count('verify/cache-hit'),
  hostVerified: count('git/host-verified'),
  stallNudges: count('member/stall-nudge'),
  stallEscalations: count('member/stall-escalated'),
  autoCommits: count('git/auto-commit'),
  dispatchSuppressed: s.orchestratorMetrics?.dispatchSuppressed ?? null,
  reconcilePasses: s.orchestratorMetrics?.reconcilePasses ?? null,
}))
EOF
```

如果 `state.usage` 为 `null`（未在 gate/finalize 采样），该次 run 的 token 指标不可用，
必须在 `meta.json` 中注明，不能按 0 计入。

## 5. 汇总表模板

每次 run 一行；报告**中位数**与 **min–max**，不要只报最好的一次。

| label | commit | items | wallClockMs | totalTokens | uncachedInput | output | cacheRead | firstPassApproveRate | reworkRounds | verifyCacheHits | stallNudges | dispatchSuppressed |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| before-1 | | | | | | | | | | | | |
| before-2 | | | | | | | | | | | | |
| before-3 | | | | | | | | | | | | |
| after-1 | | | | | | | | | | | | |
| after-2 | | | | | | | | | | | | |
| after-3 | | | | | | | | | | | | |

结论格式：

```text
wall-clock: before median X ms (min Y, max Z) → after median A ms (min B, max C), -N%
tokens:     before median X → after median Y, -N%
样本：      before N=3, after N=3；模型 <id>，provider <name>，fixture <repo@commit>
异常：      <cold start / retry / 失败 run 的说明>
```

## 6. 判定与写入

- 只有完成上述采集后，才能把「真实 live run 对比」标记为 ✅，并在
  `README.md` 与 `docs/42` §10 中填入结论。
- 若 before / after 任一侧出现失败 run，需保留失败样本并说明失败原因；
  不得只保留成功样本。
- token 的绝对值依赖模型与任务，跨仓库不可直接比较；本目录只对同一 fixture 的
  before/after 负责。
