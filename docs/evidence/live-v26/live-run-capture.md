# v2.6 live run A/B 采集协议

本文件定义 v2.6（PR-0 ～ PR-9B）真实 DSH Live Run 的采集与归档方式。
未按本协议采集并归档的数字，不得写入任何结论表，也不得与结构性 bench 数字混用（ADR-008）。

## 1. 前置条件

- 具备 DSH Host 与 Agent Teams 运行环境，可发起真实模型调用。
- 同一台机器、同一 provider、同一模型、同一 `thinking` 配置、同一 DSH 版本。
- 同一 fixture、同一 objective、同一 item 拆分、同一 owner/reviewer、同一验证命令、
  同一审阅深度与 worktree 模式。
- before / after 各至少 **3 次**完整 run（`team_flow_plan` → 最终 `finalized`）。

## 2. 对照版本

| 组 | 代码版本 | 说明 |
|---|---|---|
| before | `6d6364f`（v2.5 完成时的 `main`） | 无 v2.6 的缓存/并发/提示/编排优化 |
| after | `7e0f491`（PR-9B 合并后的 `main`） | v2.6 PR-0 ～ PR-9B 全量 |

每次 run 记录实际 `git rev-parse HEAD`；若使用其他版本，必须在 `meta.json` 中写明原因。

> **2026-12-01 实际采集的移植版基线**：安装的 DSH（`2.0.24-next` / `dsh 0.2.2-rc.5`）已移除
> `ctx.agentTeams` 花名册 API，`6d6364f` 无法直接加载。before 实际为 `6d6364f` **仅叠加**
> PR #47 的 subagent-Team-API 迁移（`bench/v25-api-port`，`f8c9911`），另含一处迁移修复：
> 在 `agent/status` 变化时重试成员工具安装（新运行时会在 activation 驻留前宣告 Agent）；
> 不含任何 v2.6 优化。after 为 `origin/main` `2abbe68`（v2.6 全量 + 同一迁移）。
> 原因与逐项数据见 [`README.md`](README.md) 与 [`ab-summary.md`](ab-summary.md)。

## 3. 固定任务 fixture

六次 run 必须使用同一任务。建议使用仓库内的一个独立小仓库或临时工作区（不要直接用本仓库），
让 Lead 执行以下 objective：

```text
在一个 Node.js ESM 小项目中完成三个工作项：
1) 修复 `src/normalize.js` 中空数组输入导致除零的 bug，并补一个失败优先的测试；
2) 新增 `src/summarize.js` 的 `summarizeCounts(items)`（按 key 计数），附带单元测试；
3) 更新 README 的 API 小节，说明两个函数的行为。
所有改动必须通过 `node --test test/*.test.mjs`。
```

建议的 item 拆分（Lead 的 `team_flow_plan` 保持与每次 run 一致）：

| item | owner | reviewers | write_scopes | 依赖 |
|---|---|---|---|---|
| `fix-normalize` | worker-a | reviewer | `src/normalize.js`, `test/normalize.test.mjs` | — |
| `add-summarize` | worker-b | reviewer | `src/summarize.js`, `test/summarize.test.mjs` | — |
| `docs-api` | worker-a | reviewer | `README.md` | `fix-normalize`, `add-summarize` |

固定配置：`worktreeIsolation: parallel`、`reviewDepth: standard`、`maxReviewRounds: 2`、
`gitVerifyCommands: ["node --test test/*.test.mjs"]`、`integrationVerifyCommands` 同上。
启用 `gitEnabled: true`；其余保持 `cordis.patch.yml` 推荐值。

## 4. 每次 run 的步骤

1. 在目标 fixture 中清空 `.agentteam/`（保留 git 初始状态），确保无残留 worktree：
   `git worktree prune && rm -rf .agentteam`
2. 将对应版本的插件安装/链接到 DSH，重启或用插件管理刷新一次。
3. 让 Lead 使用上面的 objective 调用 `team_flow_plan`，按第 3 节拆分 item。
4. 等待 run 进入 `finalized`（自动收尾）或由 Lead 调用 `team_flow_gate {finalize:true}`。
5. 归档 `state.json` 与 `report.md` 到 `runs/<before|after>-<序号>/`，并写 `meta.json`。
6. 清理 `.agentteam` 前先确认归档成功。

## 5. 目录与元数据

```text
docs/evidence/live-v26/
├── before/<序号>/.agentteam/teams/<teamId>/state.json
├── after/<序号>/.agentteam/teams/<teamId>/state.json
├── runs/<before|after>-<序号>/{state.json,report.md,meta.json}
├── ab-summary.md          # 由脚本生成
├── bench-payloads.txt     # 结构性证据，真实命令输出
├── bench-runtime.txt      # 结构性证据，真实命令输出
└── gates.txt              # 结构性证据，真实命令输出
```

`meta.json` 模板：

```json
{
  "label": "before-1",
  "commit": "<git rev-parse HEAD>",
  "date": "<ISO-8601>",
  "dshVersion": "<host version>",
  "node": "v22.14.0",
  "os": "darwin",
  "provider": "<provider name>",
  "model": "<model id>",
  "thinking": "<tier>",
  "objective": "<same text for every run>",
  "itemCount": 3,
  "reviewDepth": "standard",
  "worktreeMode": "parallel",
  "verifyCommands": ["node --test test/*.test.mjs"],
  "notes": "<cold start / retry / anomaly>"
}
```

## 6. 汇总

```bash
cd packages/agent-team-workflow
node bench/summarize-ab-runs.mjs \
  --before ../../docs/evidence/live-v26/before \
  --after ../../docs/evidence/live-v26/after \
  --before-label "v2.5 (6d6364f)" --after-label "v2.6 (7e0f491)" \
  --out ../../docs/evidence/live-v26/ab-summary.md
```

脚本对每侧输出中位数与 min–max：总 Token、KV-Cache 命中率、墙钟耗时、首轮通过率、
卡死轻推、返修轮次、验证缓存命中率；未记录的指标显示 `n/a`，不会补零。

## 7. 判定与写入

- `state.usage` 为 `null`（未在 gate/finalize 采样）时，该次 run 的 token 指标不可用，
  必须在 `meta.json` 注明，不能按 0 计入。
- 任一侧出现失败 run，要保留失败样本并说明原因，不得只保留成功样本。
- 只有 3v3 采集完成且 `ab-summary.md` 生成后，才能把真实 live run 标记为 ✅，
  并在 README / 交付报告中引用；结构性 bench 数字不能替代该结论。
- token 绝对值依赖模型与任务，跨仓库不可直接比较；本目录只对同一 fixture 的 before/after 负责。

## 8. P0 测量修正后的补充要求（2026-12-02，ADR-026）

2026-12-02 复核发现：v2.6 采集的 6 次 run **没有一次**采齐全部成员的 token。
`state.usage` 只在 gate/finalize 时读取"仍在线"的成员，提前结束的 worker/reviewer 被静默跳过
（before 组均缺 `worker-b`；after-1、after-3 只剩 `lead`）。因此原 `ab-summary.md` 的
"总 Token −33%" 不成立。复核表见 [`ab-summary-p0-recheck.md`](ab-summary-p0-recheck.md)。

此后每次采集必须满足：

- 插件版本包含 ADR-026 的成员 token 账本；`state.usage.coverage.complete` 必须为 `true`。
  不为 `true` 的 run，汇总脚本会把它的 Token / Cache 行排除（显示 `n/a`）并在 stderr 警告；
  该 run 保留归档，但不计入 token 结论。
- 每组至少 **5 次**完整 run（原为 3 次），汇报中位数与 min–max。
- 增加第三组对照 **solo**：同一 fixture、同一模型，不启用 Team 模式和本插件，由单个 agent 完成。
  solo 没有 `state.json`，它的墙钟与 token 从 DSH 会话用量手工记入 `meta.json`（注明来源），
  与 Team 组分开列表，不能混进 `summarize-ab-runs.mjs` 的输出。
- 新增的拆解指标（Σ 实现耗时、Σ 审阅耗时、Lead / 全部模型调用次数、finalize 之后 Lead 的动作数）
  从事件日志与 `usage.routing` 还原，用于定位关键路径，不作为单独的收益结论。
