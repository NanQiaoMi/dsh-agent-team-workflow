# 46 · P6 实测收尾、结构余量与旧 PR 清理计划

状态：**已确认**（2026-12-05）。本文只定方向、范围和顺序，不含实现。
基线：`main` `000355f`（docs/45 的 H、P6-a、P-b、B4、W5 全部合入，#67–#73）。

---

## 0. 现状结论

### 0.1 功能面：docs/45 开发项全部完成，只剩实测

docs/45 §5 中所有开发阶段均已合并。唯一未完成的是 **P6-b / P6-c**：
`docs/evidence/live-p6/` 仍只有三组 overlay 和 `task.txt`，**没有任何真实运行样本**。

因此以下问题仍无法回答（ADR-008：汇总表生成前不得引用任何"省了多少"）：

- P2–P5（`leadQuiescence`、`reviewReuseHostVerify`、`leadDowngradeAfterPlan` 等）的实际收益；
- C 组三个默认关闭的开关（`earlyDownstreamStart`、`autoApproveLowRisk`、`reviewerFanout: 2`）是否该默认打开。

继续叠加效率功能，等于在没有数据的情况下猜测。本计划把 P6 放在第一位。

### 0.2 插件自身性能：不是瓶颈

`000355f` 上 `measure-runtime.mjs --check` 全绿（结构性证据，非真实模型运行数据）：
一轮调度（8 条目）约 3.5 ms，50 条目看板快照约 2.2 ms，渲染函数约 2 ms；
而一次真实运行墙钟为 130–265 秒（v2.6 实测），几乎全部花在模型上。插件侧再做毫秒级优化不进入本计划。

> 备注：本次复核中 `state.mutate-ms.20-items` 曾出现一次 82 ms，两次重测为 7–9 ms（基线 5.3 ms），
> 判定为并发负载噪声，不是回归。该指标是 `info`，不设关卡。

### 0.3 结构余量：有一处下一次改动就会撞线

| 关卡 | 当前 | 上限 | 余量 | 处理 |
|---|---|---|---|---|
| `lib/tools/execution-and-review.js` 行数 | 743 | 750 | 7 行 | **S1 预防性拆分** |
| `lib/devkit.js` 行数 | 686 | 750 | 64 行 | 观察，不动 |
| `tools.lead` payload | 11,661 B | 11,800 B | 139 B | 沿用 ADR-038 棘轮规则 |
| `client.render.elements.50-items-timeline` | 2,052 | 2,300 | 约 11% | 沿用棘轮规则（见 S2） |
| `client.render.elements.history-200-runs-grouped` | 2,352 | 2,950 | 约 20% | 同上 |
| `client.js`（info） | 7,690 行 / 392 KB | — | — | 不拆（见 §3） |

`execution-and-review.js` 承载审查流程的三个工具，任何对报告或审查流程的修改（包括 P6 结论引出的开关调整）
都会让架构检查失败。拆分要先于这类改动。

### 0.4 旧 PR 积压

| PR | 分支 | 内容 | 状态 |
|---|---|---|---|
| #18 | `docs/update-readme-media` | README 看板截图与生命周期图 | 2026-11-27 起未动 |
| #22 | `docs/add-docs-index` | `docs/README.md` 索引 | 2026-11-29 起未动；当时文档约 20 篇，现在 45 篇 |
| #50 | `perf/dual-system-team-efficiency` | `maxReviewDepth` 等两个开关 + agy 协作配置模板 | **与 main 冲突**；改动的 `lib/config.js`、`lib/protocol.js` 已在 #67 拆成 barrel；自称 ADR-025，编号已被占用 |
| #51 | `docs/add-git-graph-media` | git-graph 截图 | 2026-12-01 起未动 |

积压的 PR 容易被误合，且 #50 的效率主张没有 P6 数据支撑。

### 0.5 文档漂移

docs/45 §5 中 W5 仍写"PR-2 进行中"，实际 #73 已合并；docs/45 状态行仍为"已确认"。本计划 PR 一并修正。

---

## 1. 目标

| 维度 | 目标 | 怎么算达成 |
|---|---|---|
| 效率 | 用真实数据决定 C 组开关默认值 | A/B/C 各 ≥5 次有效样本归档；三份 `ab-summary-*.md` 由脚本生成；按 `live-p6/README.md` §6 写 ADR（结论可以是"样本不够"） |
| 余量 | 审查流程模块恢复可持续余量 | `execution-and-review.js` 拆分后各文件 ≤ 450 行；对外导出零变化；现有测试不改即过 |
| 仓库卫生 | 没有无主的开放 PR | 4 个旧 PR 每个都有明确去向（更新后合并 / 关闭） |

---

## 2. 分阶段计划

除 D 外，每个阶段一个独立分支和 PR，按全局规则 B 类处理（本地六项关卡全绿 → PR → CI 全绿 → 用户确认合并）。

### D · 文档收尾（随本计划 PR）

- docs/45：状态改为"已完成"，§5 W5 行改为 PR-2 已合并（#73）。
- 新增本文。

### P6 · 实测采集与结论（沿用 docs/45 P6-b / P6-c）

| 子项 | 执行者 | 内容 |
|---|---|---|
| P6-b | 用户 | 在 DSH Desktop 按 `live-p6/README.md` §3 跑 15 次；**轮流**按 a-1, b-1, c-1, a-2, b-2, c-2 … 的顺序，避免同组集中在同一时段（模型服务负载随时段波动）。每次跑完立即执行 `bin/p6-capture.mjs`（先 `--dry-run`），确认归档成功再开始下一次 |
| P6-b' | Claude | 每批样本提交时核对：`usage.coverage.complete`、`meta.checks` 中开关信号（如 C 组 `docs-api` 是否被 `host:low-risk` 自动批准）；失败样本保留 `FAILED.md` 并补跑新编号 |
| P6-c | Claude | `summarize-ab-runs.mjs` 生成 `ab-summary-{a-vs-b,a-vs-c,b-vs-c}.md`；按 §6 判定规则写 ADR（同时报告中位数与 min–max，并人工核对集成验证失败、gate override、自动批准条目的验收情况）；用 `import-history.mjs` 导入看板历史 |
| P6-d | Claude | 仅当 P6-c 结论为"改为默认开启"时：修改 `lib/config/defaults.js` 与 `cordis.patch.yml` 中对应开关默认值，旧值保留为可关回的开关。依赖 S1 |

样本归档本身是证据提交，不改业务代码；可以按批（例如每完成一轮 a/b/c）开一个 `docs/evidence-p6-*` PR，也可以 15 次跑完一起提交，由用户选择。

### S · 结构余量

| 子项 | 内容 |
|---|---|
| S1 | `lib/tools/execution-and-review.js` 按工具拆分：`team_flow_report`（约 305 行）→ `lib/tools/report-tool.js`；`team_flow_review_submit` 与 `team_flow_review_respond`（约 400 行）→ `lib/tools/review-tools.js`。原文件保留为聚合层，继续导出 `buildDomainTools` 与 `runHostVerifyIfEnabled`（`test/verify-cache.test.mjs` 直接导入它），`lib/tools.js` 不改。零行为变化；工具顺序与 schema 字节不变（payload 关卡验证） |
| S2 | 在 ADR-040 下补一条棘轮规则：新增看板面板或视图的 PR，若使渲染元素数超出关卡，在同一 PR 内抬高预算并写明理由与新元素数；不允许无理由放宽 |

S1 验收：架构检查无环、新文件 ≤ 450 行；全部现有测试原样通过；`measure-payloads` 输出与拆分前逐字节相同；`AGENTS.md` 模块图与 ADR 同步。

### R · 旧 PR 清理

每个 PR 的去向由用户逐个决定；以下是建议：

| PR | 建议 | 理由 |
|---|---|---|
| #18 | 基于最新 main 更新截图后合并，或关闭 | 看板在 B2/B4/W3/W5 后外观变化很大，旧截图已失真 |
| #22 | 关闭；如需要索引，另开 PR 按当前 45 篇重新生成 | 原索引覆盖不到一半的文档 |
| #50 | 关闭；如仍需要，等 P6 结论出来后按新的模块结构重新提出 | 冲突面大、ADR 编号冲突，效率主张缺少真实运行证据（ADR-008） |
| #51 | 检查截图是否仍与 git-graph 现状一致，一致则 rebase 合并 | 改动小（+9 行），风险低 |

关闭 PR 属于对外动作，执行前逐个征得用户确认。

---

## 3. 不做

| 事项 | 理由 | 重新考虑的触发条件 |
|---|---|---|
| 拆分 `client.js` | webview 要求单文件、零 `require`；拆成多文件需要引入打包步骤，违反"零构建步骤"不变量（AGENTS.md §2.1），须用户明确批准 | 下一次大的看板改动预计让 `client.js` 超过约 9,000 行，或多个 PR 频繁在该文件上冲突 |
| 插件侧毫秒级性能优化 | 见 §0.2，相对模型耗时可以忽略 | 某项 `info` 计时稳定出现数量级变化 |
| 新的看板视图 / 效率功能 | 在 P6 数据出来之前无法判断方向 | P6-c 完成 |
| 条件分支流程 | 维持 docs/44 §6 决定 | — |

---

## 4. 顺序与并行

| 顺序 | 阶段 | 理由 |
|---|---|---|
| 1 | **D**（本 PR） | 只改文档 |
| 2 | **P6-b** ∥ **S1** ∥ **R** | P6-b 由用户在 DSH Desktop 执行，耗时最长，尽早开始；S1 与 R 不依赖数据，在等待期间完成，互不碰同一批文件 |
| 3 | **P6-c** | 样本齐了就出结论 |
| 4 | **P6-d** | 依赖 P6-c 结论与 S1 腾出的余量 |
| 随时 | **S2** | 可随 S1 同一 PR 写入 ADR |

注意：S1 合入后插件代码 commit 会变化。P6 三组必须使用同一份插件代码（README §1），
所以 **P6-b 开跑前先固定插件 commit**：要么在 S1 合入前开跑、全程用 `000355f`，要么等 S1 合入后再开跑。
S1 零行为变化，两种都可接受，但 15 次样本内不能混用。

---

## 5. 风险

| 风险 | 应对 |
|---|---|
| 样本中途换了插件 commit | 见 §4 注意；`meta.json` 记录 `commit`，P6-c 汇总前核对 15 次是否一致，不一致的样本单列不计 |
| 样本量小、波动大 | 报告中位数 + min–max；区间重叠写"样本不够"，可追加样本，不硬下结论 |
| token 覆盖不完整 | 汇总脚本自动排除不完整记录的 token 行（ADR-026）；在结论中列出被排除的样本 |
| S1 拆分改变工具顺序或 schema | payload 输出逐字节比对；工具注册顺序保持不变 |
| 误关仍有价值的 PR | 关闭前逐个确认；关闭时在评论中写明理由与重新提出的条件 |

---

## 6. 进度

| 阶段 | 状态 | 说明 |
|---|---|---|
| D | 已合并 #74 | 本文 + docs/45 状态修正 |
| P6-b | 已完成 | A/B/C 各 5 次有效样本（插件树与 `53738fb` 一致，重建 fixture `b78b866`）；a-1 中断，留 `FAILED.md`，由 a-1b 补跑 |
| P6-c | 已完成（ADR-046） | B 对 A：样本不够；C 对 B：token −32%、耗时 −35%，质量持平，结论为有条件改为默认开启 |
| P6-d | 已完成（ADR-048） | 前置提示已由 ADR-047 补上；`earlyDownstreamStart`、`autoApproveLowRisk` 默认 `true`，`reviewerFanout` 默认 `2`，旧值仍可配回 |
| S1 | 已合并 #75（ADR-045） | `execution-and-review.js` 743 → 16 行聚合层；`report-tool.js` 336 行、`review-tools.js` 432 行；`measure-payloads` 输出逐字节不变，593 个测试原样通过 |
| S2 | 已完成（随 `chore/docs-batch-2026-12`） | ADR-040 增补棘轮规则：新增面板使渲染元素超出关卡时，同一 PR 内按新实测值 +25% 抬预算并写明来源；不允许为掩盖回归而放宽 |
| R | 已完成 | #22、#50、#18 已关闭（2026-12-05，评论写明理由与重新提出条件，分支保留；#18 待从真实 DSH 运行重截关键视图后另开 PR）；#51 图说改为"示意图（模拟数据）"后合并（`6b52bcf`） |
