# P6 live run A/B：P2–P5 优化实测协议

本目录用于采集 P2–P5（ADR-028～031）在真实 DSH 运行中的效果。
这里只放**真实运行**产生的数据；结构性 bench 数字是另一类证据，不能混用（ADR-008）。
在三组数据采齐、汇总表由脚本生成之前，不得引用任何"省了多少"的结论。

## 1. 三组对照

三组使用**同一份插件代码**（`main` `27d3cd8` 或更新），只通过配置开关区分。
所以 P0 的成员 token 账本（ADR-026）和 P1 的角色修复（ADR-027）在三组里都生效：
前者是采集的前提，后者是 bug 修复，没有开关。

| 组 | 配置文件 | 开关差异 | 回答的问题 |
|---|---|---|---|
| A 基线 | [`overlays/arm-a-baseline.yml`](overlays/arm-a-baseline.yml) | P2–P5 全关 | 不开优化时的成本 |
| B 默认 | [`overlays/arm-b-default.yml`](overlays/arm-b-default.yml) | 与当前 `cordis.patch.yml` 默认值一致 | 默认升级的收益 |
| C 激进 | [`overlays/arm-c-aggressive.yml`](overlays/arm-c-aggressive.yml) | B + 三个默认关闭的开关 | 这三个开关值不值得默认打开 |

> **2026-12-05 起（ADR-048）**：C 组的三个开关已改为默认开启，当前 `cordis.patch.yml` 默认值与 C 组一致，不再与 B 组一致。
> 三份 overlay 都显式写出全部开关，所以按本协议复跑仍得到原来的 A/B/C；B 组含义固定为「P6 之前的默认值」。

开关取值（三份文件里只有这几行不同，位于末尾 `arm switches` 段）：

| 开关 | 来自 | A | B | C |
|---|---|---|---|---|
| `leadQuiescence` | P2 | false | true | true |
| `reviewReuseHostVerify` | P3 | false | true | true |
| `leadDowngradeAfterPlan` | P4 | false | true | true |
| `earlyDownstreamStart` | P3 | false | false | true |
| `autoApproveLowRisk` | P3 | false | false | true |
| `reviewerFanout` | P3 | 1 | 1 | 2 |
| `fastPath` | P5 | false | false | false |

在这个固定任务里，C 组的三个开关预期会这样生效（可以用来核对开关是否真的起作用）：

- `reviewerFanout: 2`：第一波的 `fix-normalize` 与 `add-summarize` 原本都由 `reviewer` 审，
  按当前分配规则，`fix-normalize` 会改派给新增的 `reviewer-2`，`add-summarize` 仍由 `reviewer` 审，两份审查并行。
  `docs-api` 在第二波，仍由 `reviewer` 负责（若它被低风险自动通过，就不需要审查）。
- `earlyDownstreamStart`：`docs-api` 依赖前两项，它们一进入审查且主机验证通过，`docs-api` 就可以开工，
  不必等审查通过。核对方法：`docs-api` 的开工时间是否早于两个上游条目被批准的时间。
- `autoApproveLowRisk`：`docs-api` 是 `trivial`、只改 `README.md`，主机验证通过后应被
  `host:low-risk` 直接批准（`item/auto-approved` 事件）；另外两项改了 `src/`，仍走人工审查。

P5 快速路径会改变任务拆分（所有条目交给一个 worker、不安排审查），和这个三人固定任务不可比，
所以不放进本轮对照。需要时，用单独的小任务另开一组。

## 2. 固定条件（三组完全相同）

- 同一台机器、同一 DSH 版本、同一 provider / 模型、同一 thinking 配置。
  沿用 v2.6 采集的值：magpie `mistral/deepseek-v4-1-flash-1017`，thinking `auto` / bias `low`。
- 同一 fixture：v2.6 用的 Node ESM 小项目，起点 commit `17ee30a`。
  > **2026-12-05 更正**：`17ee30a` 所在的临时仓库（`/private/tmp/ab-runs/`）已被系统清理，无法复原。
  > P6 改用按同一任务重建、并归档在本仓库的 fixture：[`fixture/files/`](fixture/files/)，
  > 由 [`fixture/init.sh`](fixture/init.sh) 以固定作者与时间创建，起点 commit 恒为 `b78b866`（`b78b866767b8045c10eeb4e31e3f5b4c5cc5d0c7`）。
  > 三组都用它，组间对比不受影响；但不得与 v2.6 的数字直接比较。`p6-capture` 仍按 `17ee30a` 核对，
  > 因此 `meta.fixtureHead` 为 `null` 并给出警告，每次归档在 `notes` 中写明重建 fixture 与起点 `b78b866`。
- 同一任务：[`task.txt`](task.txt)（与 v2.6 完全相同，3 个 item、2 个 worker、1 个 reviewer）。
- 每份配置里除 `arm switches` 段以外的内容，与 v2.6 采集用的 overlay 逐行一致：
  `gitEnabled: true`、`worktreeIsolation: parallel`、`defaultReviewDepth: standard`、
  `maxReviewRounds: 2`、主机验证与集成验证都是 `node --test test/*.test.mjs`。
- 每组至少 **5 次**完整运行（`team_flow_plan` → `finalized`）。
- 三组**交替**跑（A1、B1、C1、A2、B2、C2……），不要一组跑完再跑下一组，
  以免模型服务在不同时段的快慢差异被算成组间差异。

## 3. 每次运行的步骤

1. 重置 fixture：
   ```bash
   git -C <fixture> reset --hard 17ee30a && git -C <fixture> clean -fdx && git -C <fixture> worktree prune
   ```
   重建后的 fixture 改为每次用全新目录：`docs/evidence/live-p6/fixture/init.sh <新目录>`（无需 reset）。
   （这里的 `reset --hard` 只作用于临时 fixture 仓库，不是本仓库。）
2. 把对应组的 overlay 应用到 DSH 配置，重启 DSH 或在插件管理里刷新一次。
3. 用 `task.txt` 的全文作为 Lead 的指令发起运行。
4. 等运行进入 `finalized`。
5. 归档（目录结构见第 4 节）。推荐用脚本自动归档并核对开关信号：
   ```bash
   cd packages/agent-team-workflow
   node bin/p6-capture.mjs --arm b --label b-1 --fixture <fixture> \
     --dsh-version <DSH 版本> --model mistral/deepseek-v4-1-flash-1017 --thinking "auto (bias low)"
   ```
   脚本会选中 fixture 下最新的 `state.json`、拒绝覆盖已有编号，复制到汇总输入目录和 `runs/`，
   并从事件日志推导 `meta.checks`（检查失败只告警，不阻止归档）。先加 `--dry-run` 可以看到将写入的内容；
   失败或未 finalized 的运行用 `--failed "<原因>"` 归档，脚本会写 `FAILED.md`。
   手动归档仍可作为兜底，**确认归档成功后**再进入下一次运行。
6. 检查 `state.json` 里的 `usage.coverage.complete`：
   - 必须为 `true`，否则这次运行的 token 数据不完整，汇总脚本会自动排除它的 token 行；
   - 这种运行仍要保留归档，并在 `meta.json` 的 `notes` 里说明。

失败或异常的运行同样保留，在该目录下写 `FAILED.md` 说明原因。再补跑一次，用新编号（例如 `b-3b`），
不要覆盖或删除失败样本。

## 4. 目录与元数据

```text
docs/evidence/live-p6/
├── overlays/arm-{a-baseline,b-default,c-aggressive}.yml
├── task.txt
├── a/<序号>/.agentteam/teams/<teamId>/state.json   # 汇总脚本输入
├── b/<序号>/.agentteam/teams/<teamId>/state.json
├── c/<序号>/.agentteam/teams/<teamId>/state.json
├── runs/<a|b|c>-<序号>/{state.json,report.md,meta.json,overlay.yml,task.txt}
└── ab-summary-{a-vs-b,a-vs-c,b-vs-c}.md             # 由脚本生成，不手写
```

推荐用 `bin/p6-capture.mjs` 生成上述结构：它按下面的模板写出 `meta.json`（未知字段为 `null`），
并额外写入 `checks` 数组，记录 A/B/C 开关是否按预期生效。下面的模板和手动步骤保留为兜底。

`meta.json` 模板：

```json
{
  "label": "b-1",
  "arm": "b",
  "overlay": "overlays/arm-b-default.yml",
  "commit": "<插件代码的 git rev-parse HEAD>",
  "date": "<ISO-8601>",
  "startedAt": "<ISO-8601>",
  "endedAt": "<ISO-8601>",
  "phase": "finalized",
  "runId": "<state.json 里的 runId>",
  "dshVersion": "<DSH Desktop 版本 (dsh 版本)>",
  "node": "<内置 Node 版本>",
  "os": "darwin",
  "provider": "magpie",
  "model": "mistral/deepseek-v4-1-flash-1017",
  "thinking": "auto (bias low)",
  "fixtureHead": "17ee30aadfae202c4509c03dffff789edee39b58",
  "itemCount": 3,
  "reviewDepth": "standard",
  "worktreeMode": "parallel",
  "verifyCommands": ["node --test test/*.test.mjs"],
  "usageCoverageComplete": true,
  "notes": "<冷启动 / 重试 / 异常>"
}
```

## 5. 汇总

汇总脚本每次比较两组，所以要跑三次（在 `packages/agent-team-workflow` 下执行）。
注意：脚本会统计输入目录下**所有** `state.json`，不区分是否 finalized。某组有 `FAILED.md` 样本时，
先把该组的有效序号复制到临时目录，再把临时目录作为输入（2026-12-05 的汇总即排除了 `a/1`，见 ADR-046）：

```bash
node bench/summarize-ab-runs.mjs --before ../../docs/evidence/live-p6/a --after ../../docs/evidence/live-p6/b --before-label "A 基线" --after-label "B 默认" --out ../../docs/evidence/live-p6/ab-summary-a-vs-b.md
```

```bash
node bench/summarize-ab-runs.mjs --before ../../docs/evidence/live-p6/a --after ../../docs/evidence/live-p6/c --before-label "A 基线" --after-label "C 激进" --out ../../docs/evidence/live-p6/ab-summary-a-vs-c.md
```

```bash
node bench/summarize-ab-runs.mjs --before ../../docs/evidence/live-p6/b --after ../../docs/evidence/live-p6/c --before-label "B 默认" --after-label "C 激进" --out ../../docs/evidence/live-p6/ab-summary-b-vs-c.md
```

## 6. 判定规则

成本和质量必须一起看。只省 token、但返工变多，不算改进。

| 维度 | 指标（汇总表里的行） |
|---|---|
| 成本 | 总 Token、KV-Cache 命中率、墙钟耗时 |
| 质量 | 首轮通过率、返修轮次、卡死轻推 |

额外需要从事件日志人工核对的质量信号（写进结论，不写进汇总表）：

- 集成验证（`integration gate`）是否失败；
- Lead 的 gate override 次数；
- C 组被 `host:low-risk` 自动批准的条目，最终合入的内容是否仍满足验收标准。

对 C 组三个开关的结论：

- **改为默认开启**：成本中位数下降，且质量指标不比 B 组差。
- **保持关闭**：质量变差，或成本没有下降。
- **样本不够**：结果在两者之间，或 min–max 区间大幅重叠。此时说明情况，不下结论。

每组 5 次仍然是小样本，汇报时同时给出中位数和 min–max，不要只给中位数。

## 7. P7：补样本与拆开关贡献（ADR-049）

P6-d（ADR-048）之后的第二轮，回答两个问题：

1. **B 对 A 是否真有收益**：ADR-046 中两组各 5 次，区间大幅重叠，结论为样本不够。本轮 A、B 各补 5 次（`a-6`～`a-10`、`b-6`～`b-10`）。
2. **三个开关各自贡献多少**：用「去掉一个」的做法，以 C 组为基准，每组只关一个开关：

| 组 | 配置文件 | 与 C 的差别 |
|---|---|---|
| C 基准（新代码） | [`overlays/arm-c-aggressive.yml`](overlays/arm-c-aggressive.yml) | 无；`c-6`～`c-10` |
| D | [`overlays/arm-d-no-early.yml`](overlays/arm-d-no-early.yml) | `earlyDownstreamStart: false` |
| E | [`overlays/arm-e-no-autoapprove.yml`](overlays/arm-e-no-autoapprove.yml) | `autoApproveLowRisk: false` |
| F | [`overlays/arm-f-no-fanout.yml`](overlays/arm-f-no-fanout.yml) | `reviewerFanout: 1` |

某组相对 C 回升的成本，就是被关掉那个开关的贡献（在其余两个都开着的前提下）。

**代码版本**：本轮插件代码为 `main` `2b4797b`（含 ADR-047 的懒创建评审员提示），P6 的 15 次为 `53738fb`。

- C 必须在新代码上重跑：ADR-047 修的正是 `c-1` 的问题，旧 C 组不能当 D/E/F 的基准。
- A、B 的旧样本里没有出现评审重置（`repair` 事件为 0），ADR-047 对它们基本不起作用。因此 B 对 A 的结论按「旧 5 + 新 5」合并统计，同时单独列出新 5 次的结果，并注明代码版本不同。

其余固定条件、步骤与判定规则同第 2～6 节。六组交替跑（a、b、c、d、e、f 各一次为一轮，共 5 轮）。
`bin/p6-capture.mjs` 已支持 `--arm d|e|f`，并按上表核对每组的开关信号。

## 8. P8：单 agent 与快速通道对照组 + 隐藏验收（ADR-051）

P6/P7 只在团队配置之间比较，回答不了「团队比一个 agent 直接做好在哪」。本节补两组对照，并给所有组加一套**事后统一判分**。

| 组 | 配置文件 | 任务 | 说明 |
|---|---|---|---|
| S 单 agent | [`overlays/arm-s-solo.yml`](overlays/arm-s-solo.yml) | [`task-solo.txt`](task-solo.txt) | 关闭团队运行时与本插件；同一模型，DSH 默认推理强度 |
| P 快速通道 | [`overlays/arm-p-fastpath.yml`](overlays/arm-p-fastpath.yml) | [`task.txt`](task.txt) | C 组 + `fastPath: true`：全部 item 交给一个 owner，主机验证通过即批准，无同伴评审 |
| C 默认团队 | [`overlays/arm-c-aggressive.yml`](overlays/arm-c-aggressive.yml) | [`task.txt`](task.txt) | 与 P7 共用 `c-*` 样本 |

`task-solo.txt` 与 `task.txt` 的目标、验收标准、约束逐条一致，只去掉团队用语（计划、item、owner、reviewer），并改为列出允许修改的文件、要求 agent 自己跑测试。

### 8.1 隐藏验收（所有组）

[`judge/acceptance.test.mjs`](judge/acceptance.test.mjs) 是 8 个不给 agent 看的用例（`average([])`、`normalizeCounts`、`summarizeCounts`、README API 小节、测试是否覆盖空数组等）。
[`bin/p6-judge.mjs`](../../../packages/agent-team-workflow/bin/p6-judge.mjs) 在**临时副本**上判分，不碰 fixture：

- 团队组：用 `git archive` 取出 `state.git.branch`（不存在时退回 `integrationGate.runSha`）；
- S 组：复制 fixture 工作区（跳过 `.git`、`node_modules`、`.agentteam`）。

依次跑项目自己的 `test/*.test.mjs`、隐藏用例，并与 [`fixture/files/`](fixture/files/) 对比列出改动文件；改了允许范围外的文件记为越界。三者都通过才算 `passed`。结果写成 `judge.json`。

`p6-capture` 归档时自动判分：S、P 组缺少隐藏用例会拒绝归档；A–F 组只告警。判分失败、或运行分支已不存在，都只告警，照常归档但不写 `judge.json`。也可以单独运行：

```bash
cd packages/agent-team-workflow
node bin/p6-judge.mjs --fixture <fixture> --working-tree        # 或 --ref <分支>
```

### 8.2 采集

S 组每次都用全新 fixture 目录（`fixture/init.sh <新目录>`），在该目录下开**一个**新会话，以 `task-solo.txt` 全文作为指令，agent 结束后归档：

```bash
cd packages/agent-team-workflow
node bin/p6-capture.mjs --arm s --label s-1 --fixture <fixture> \
  --dsh-version <DSH 版本> --model mistral/deepseek-v4-1-flash-1017 --thinking "DSH default"
```

S 组没有 `state.json`。token 与时间取自 DSH 会话投影缓存（`~/.dsh/storages/session_projcache/sessions/*.json`，`--dsh-home` 可改），工作目录等于 fixture 的会话都算这次运行（顶层会话及其子代理）。实际使用的推理强度记在 `meta.reasoningEffort`。归档写 `s/<编号>/{solo.json, judge.json}` 与 `runs/<标签>/`。

P 组的步骤与第 3 节相同，`--arm p`；脚本额外核对单 owner、无同伴评审、`host:fast-path` 批准。

### 8.3 轮换与汇总

P7 剩余轮次与 S、P 交替：每轮按 a、b、c、d、e、f、s、p 各一次。S、P 各至少 5 次。

```bash
cd packages/agent-team-workflow
node bench/summarize-ab-runs.mjs --before ../../docs/evidence/live-p6/s --after ../../docs/evidence/live-p6/c
node bench/summarize-ab-runs.mjs --before ../../docs/evidence/live-p6/p --after ../../docs/evidence/live-p6/c
```

汇总脚本同时读取 `solo.json` 与旁边的 `judge.json`，新增「Hidden acceptance cases passed」一行，并在每组标题后写「hidden judge passed x/y」。

### 8.4 限制（下结论时必须写明）

- **只是小任务**：3 个 item、5 个文件。单 agent 在这种规模上本来就占优；结论不能外推到大任务。
- **墙钟口径不同**：团队组从看板创建（`state.createdAt`）到 `finalized`，不含 Lead 出计划前的时间；S 组从第一个会话创建到最后一次缓存写入。两者不等价，墙钟对比只作参考。
- S 组只有 token、缓存命中率、墙钟三项；其余团队指标显示 `n/a`，不是 0。
- 推理强度：S 组用 DSH 默认值，团队组由 thinking 路由决定；两者都如实记在 `meta.reasoningEffort`，不强行对齐。
