# 43 · Agent 执行效率与性能优化计划（v2.5 路线图）

> 版本：草案 v1（2026-11-29）
> 状态：待评审，尚未开始编码
> 基线：`main`（`d237030`，PR #21 之后）
> 范围：`@local/dsh-agent-team-workflow`（编排器、Worktree 引擎、工具层、协议层、Bench 与 Telemetry）
> 定位：v2.1–v2.4 已解决「丢代码、基线漂移、沉默卡死、假成功、payload 膨胀、巨石模块」六类问题。本计划继续压缩**重复验证、关键路径阻塞、编排器 I/O、卡死检测时延、工具 Schema 与并发失控**六类剩余损耗，并用可回归的运行时门禁锁住收益。

---

## 0. 结论摘要

1. **当前最大的墙钟成本不是模型思考，而是同一份代码被反复验证**：只要配置了 `gitVerifyCommands`，每个 `team_flow_report` 都会同步跑一遍全部命令；Reviewer 又被要求自行复跑（仅 `light` 免跑），最终集成门禁再跑一遍。一条 5-item、2 次返工的 run，同一套测试可能被执行 8–12 次。
2. **批准一步的关键路径上塞入了与审批无关的重活**：`team_flow_review_submit` 在返回前串行执行 presync merge、squash merge，并为所有新解锁项同步 `git worktree add`（完整检出）。大仓库下一次批准可能阻塞模型轮次 10–30 秒，而这些工作编排器本来就会做。
3. 其余可量化损耗集中在：编排器每轮对完整 `state.json` 的重复读写（O(n²)）、看门狗最长 180s 退避拖慢卡死自愈、Lead 每轮 14.1KB 工具 Schema、以及没有运行时性能门禁导致优化无法度量。

**执行顺序建议**：先建度量（PR-1）→ 验证经济性（PR-2）→ 关键路径与状态 I/O（PR-3）→ 卡死调度（PR-4）→ 工具表面（PR-5）→ 状态体积与并发治理（PR-6）。每步独立可回滚，互不阻塞。

---

## 1. 实测基线与体检（2026-11-29）

### 1.1 静态 Payload（`node bench/measure-payloads.mjs`）

| 指标 | 实测值 | 现有预算 | 备注 |
|---|---:|---:|---|
| `status.full` / `status.detail` | 7,995 / 9,428 B | 40,000 | 按需调用，非每轮 |
| `status.brief.first` / `status.brief.repeat` | 2,273 / 2,060 B | 7,500 / 6,000 | 健康 |
| `brief.worker` / `brief.reviewer` | 2,486 / 2,088 B | 4,600 / 3,700 | 健康 |
| `policy.worker` / `policy.reviewer` / `policy.lead` | 1,644 / 1,208 / 1,875 B | 2,200 / 1,800 / 3,200 | 健康 |
| `tools.lead` | **14,153 B** | 19,000 | **最大单项；约 3.5k tokens/轮** |
| `tools.worker` | 8,511 B | 11,000 | |
| `tools.worker.feature` / `fast-fix` | 5,014 / 4,631 B | 8,500 / 7,500 | |
| `tools.reviewer` / `pr-review` / `fast-fix` | 5,120 / 3,243 / 3,243 B | 7,500 / 5,500 / 5,000 | |
| `tools.verifier` | 2,634 B | 4,200 | |

单工具 Schema 体积（Top 5，压缩 JSON 字节）：`team_flow_plan` 2,177、`team_flow_item` 1,300、`team_flow_report` 1,132、`team_flow_review_submit` 991、`team_flow_decide` 933。

### 1.2 测试与仓库状态

- `packages/agent-team-workflow`：`origin/main` 实测 **332/332 通过，27.1s**；PR-1 新增 4 条运行时计数器测试后 **336/336**；PR-2 新增 11 条验证经济性测试后 **347/347 通过，34.1s**；PR-3 新增 5 条关键路径/状态 I/O 测试后 **352/352 通过，35.4s**；PR-4 新增 3 条看门狗调度测试后 **355/355 通过，28.2s**（2026-11-29）；PR-5 新增 6 条工具表面测试后 **361/361 通过，36.1s**（2026-11-30）。早期在主工作区测到的 336 条包含了当时未提交的 sandbox 测试，不计入本基线。
- 工作区当前存在未提交的 sandbox 修复分支改动（`fix/sandbox-workflow-prefix-and-worktree-scope-guard`）；本计划落地时应先让该修复合并，再从最新 `main` 切分支。
- `bench/measure-payloads.mjs` 只测静态字节，**没有墙钟、subprocess 次数、重复执行次数等运行时门禁**。

### 1.3 结构性瓶颈清单

| 编号 | 瓶颈 | 代码位置与根因 | 影响 |
|---|---|---|---|
| **B1** | 验证命令被重复执行 | `lib/tools/execution-and-review.js:39` `runHostVerifyIfEnabled` 在每次 `team_flow_report` 同步执行全部 `gitVerifyCommands`；`lib/git.js:543` `gitVerify` 逐条串行且无缓存；`lib/worktree-manager.js:584` `runIntegrationVerify` 在 finalize 前再跑一遍；协议还要求 Reviewer 自行复跑 | 同一份代码执行 2–4 次；大仓库单次测试 3–10 分钟时，一条 run 白耗数十分钟 |
| **B2** | 批准路径阻塞模型轮次 | `lib/tools/execution-and-review.js:76` `mergeAndProvisionAfterApproval` 在 `team_flow_review_submit` 返回前（`:561`）串行做 presync、squash merge、并对所有新解锁项 `git worktree add`（`:130` `autoProvisionWorktrees`）；而编排器派发时本来就会 `ensureItemWorktree`（`lib/orchestrator.js:436`） | 审批工具响应被完整检出阻塞；大仓库可达 10–30s/项；`git worktree add` 是重复劳动 |
| **B3** | 编排器热路径重复全量读写 | `lib/store.js:121` `readState` 每次都读盘 + `JSON.parse` + `cloneJson`，尽管插件是唯一写者；`lib/orchestrator.js:436-478` 每个解锁项 `mutateState` 后立刻 `readState`；`lib/orchestrator.js:711-712` 每次 merge 后再 `readState` | 8 项收敛时约 17 次全量状态读取、8 次全量写入，状态越大越慢（O(n²)） |
| **B4** | 卡死自愈被空闲退避拖慢 | `lib/orchestrator.js:972-1016` 看门狗空闲退避 30s→180s；`stallNudgeDelaySeconds` 默认 45s（`lib/config.js:212`） | 成员在安静期卡死时，最坏要等 180s 才进入判定，实际恢复可能 >4 分钟 |
| **B5** | Lead 工具 Schema 偏重 | `lib/tool-matrix.js:80` 对 lead 直接返回 `null`（全量 19 个工具，`index.js:98`）；`index.js:81-118` `syncAgentTools` 只增不减；`team_flow_plan` 2,177B 在整个 run 生命周期常驻 | Lead 每轮约 3.5k tokens 的 Schema；一个 run 几十轮，纯浪费 1–2 万 tokens |
| **B6** | 同一 diff 被重复计算 | `lib/orchestrator.js:582/605` 在 Reviewer 循环内部逐人调用 `computeDiffForItem`；`lib/tools/execution-and-review.js:331` 报告时、复审时各再算一次 | 每个 item 多 2–4 次 `git diff` 子进程；多 Reviewer 时线性放大 |
| **B7** | 派发并发无运行时上限 | `maxParallelItems` 只在 `lib/workflow/plan.js:248` 作为规划告警，编排器不读取；`runReconcilePass` 一次唤醒所有解锁 Worker | 大波次同时拉起 6–8 个模型会话，易触发限流/排队，单轮延迟上升，失败重试又增加 token |
| **B8** | 状态体积随 run 增长 | `lib/workflow/constants.js:73-74` `MAX_EVENTS=200`、`MAX_TEXT=4000`，事件最坏 800KB；`archiveApprovedItems` 默认 `false`（`lib/config.js:236`），已批准项的完整报告/评审常驻 `state.items`；`state.json` 以 2 空格美化写出（`lib/store.js:172`） | 每次 read/clone/write 都搬运冷数据；看板快照与状态解析同步变慢 |
| **B9** | 缺少运行时度量与门禁 | `bench/measure-payloads.mjs` 仅静态字节；`lib/telemetry.js` 无 reconcile 耗时、git 调用数、验证次数/命中数 | 无法证明优化收益，也无法防止回退 |

---

## 2. 目标与非目标

### 2.1 量化目标

| 指标 | 现状（PR-1 实测） | v2.5 目标 | 验证方式 |
|---|---:|---:|---|
| 同一 tree SHA 上验证命令执行次数 | 3 stages × 2 条重复命令 = **6 次真跑** | **每个唯一 (treeSha, command) 只真跑 1 次**（失败不缓存） | runtime bench + 单测 |
| 批准路径 git 子进程数（bench：2 items） | **64**（≈32/worktree） | **≤12（每 worktree ≤6）**；worktree 创建移出工具响应 | runtime bench 子进程计数 |
| Reconcile state 读取（8 items，5 轮） | **5 次**（≈1 次/轮） | **≤2 次/轮** | runtime bench 计数 |
| 卡死自愈最坏时延 | ≈225s（180s 退避 + 45s 判定） | **≤60s** | 注入时钟单测 |
| `tools.lead`（协调阶段） | 14,153 B | **≤11,800 B（-17%）**；阶段化后 ≤10,800 B | `measure-payloads --check` 新增行 |
| `state.json` 体积（20 items + 200 条满长事件） | **987,586 B** | **≤700,000 B（-29%）**（紧凑 JSON + 事件截断 + 冷数据归档） | runtime bench 夹具 |
| 运行时回归门禁 | 无 | `bench/measure-runtime.mjs --check` 纳入 CI | CI |
| 全量测试 | 361/361（PR-5 后；origin/main 332，PR-1 +4，PR-2 +11，PR-3 +5，PR-4 +3，PR-5 +6） | **保持全绿并新增 ≥30 条回归** | `node --test` |

> 说明：token 与墙钟的绝对值依赖具体仓库的测试套件时长，因此上表只锁定**可确定性复现的结构性指标**（执行次数、子进程数、读取次数、时延上界、字节数）。真实收益用 PR-1 建立的 bench 与 PR-7 的 live A/B 记录，不用估算值代替实测。
>
> **PR-1 的意外发现**：批准路径每个 worktree 约 32 个 git 子进程，远高于早期估算的 10–14。说明 presync/合并/清理路径的重复 `rev-parse`、`merge`、分支查询比预期更重，PR-3 的收益空间也更大；`--check` 当前预算先按实测值加余量设置，避免 CI 立刻变红，PR-3 落地后再收紧到目标值。

#### 2.1.1 PR-1 实测基线（2026-11-29，Node 22.14 / macOS）

| 指标 | 实测 | 当前回归预算 | v2.5 目标 |
|---|---:|---:|---:|
| `reconcile.state-reads`（8 items / 5 轮） | 5 calls | ≤10 | 每轮 ≤2 |
| `reconcile.stall-writes`（8 items） | 8 writes | ≤12 | 批量合并 |
| `stall.first-nudge` | 45 s | ≤60 s | ≤60 s |
| `provision.worktree-adds`（4 items） | 4 calls | ≤4 | 批量创建 |
| `provision.state-writes`（4 items） | 5 writes | ≤8 | 1 |
| `provision.git-calls`（4 items） | 26 calls | ≤40 | 24 |
| `approval.state-reads`（2 items） | 4 calls | ≤4 | 1 |
| `approval.git-calls`（2 items） | 64 calls | ≤80 | 12 |
| `verify.executions`（3 stages × 2 cmds） | 6 runs | ≤6 | 1 |
| `state.bytes`（20 items） | 987,586 B | ≤2,000,000 B | ≤700,000 B |

耗时类指标（首次 pass 3–4ms、worktree 创建 1.3s、批准合并 2.0s、state 读取 3.4ms）只记录不 gate，避免 CI 抖动。完整数据见 `docs/evidence/runtime-baseline.md`。

#### 2.1.2 PR-2 实测（2026-11-29，Node 22.14 / macOS）

| 指标 | PR-1 基线 | PR-2 实测 | 回归预算 | v2.5 目标 |
|---|---:|---:|---:|---:|
| `verify.executions`（3 stages × 2 cmds） | 6 runs | **1 run** | ≤1 | 1 |
| `verify.cache-hits`（3 stages） | 0 | **2 hits** | 记录不 gate | 2 |
| `state.bytes`（20 items） | 987,586 B | 987,831 B | ≤2,000,000 B | ≤700,000 B |

`state.bytes` 的 +245 B 来自新增的 run-scoped 验证配置字段，属于一次性成本。PR-2 新增 11 条测试，全量 347/347 通过，payload 与 architecture 门禁通过。

#### 2.1.3 PR-3 实测（2026-11-29，Node 22.14 / macOS）

| 指标 | 之前基线 | PR-3 实测 | 回归预算 | v2.5 目标 |
|---|---:|---:|---:|---:|
| `provision.state-writes`（4 items） | 5 writes | **1 write** | ≤2 | 1 |
| `provision.git-calls`（4 items） | 26 calls | **12 calls** | ≤20 | 12 |
| `approval.state-reads`（2 items） | 4 calls | **1 call** | ≤2 | 1 |
| `approval.git-calls`（2 items） | 64 calls | **17 calls** | ≤28 | 12 |
| `reconcile.state-reads`（8 items / 5 轮） | 5 calls | 5 calls（1/轮） | ≤10 | 每轮 ≤2 |
| `state.bytes`（20 items） | 987,831 B | **314,801 B** | ≤400,000 B | ≤700,000 B |

- 批准路径从 64 降到 17，PR-3 时**未达到 12 的目标**：剩余调用主要是仓库/分支探针（`gitStatus`、当前分支、`rev-parse`）、脏工作区检查、merge+commit，以及第二个 item 在第一个 merge 之后确实需要的 presync。PR-3 先把预算设到 28 防回退，12 的目标保留给后续 PR；该后续优化已落地，见 §2.1.7（17→12）。
- `state.bytes` 的下降来自紧凑 JSON 与 800 字事件截断；bench 夹具也改为走生产路径 `appendEvent`（200 条事件、每条 4000 字输入被截到 800），与旧夹具的 200×4000 字构造不再完全同口径。新写入的状态稳定在 ~315KB；**升级前已存在的长事件状态**要等事件随 `MAX_EVENTS` 轮换后才会降到同一水平。
- 批量 provisioning 的瞬时耗时在 0.7–2.8s 间波动（git 冷热缓存差异），耗时类只记录不 gate。
- PR-3 新增 5 条测试（`test/pr3-performance.test.mjs`），全量 352/352 通过（35.4s）；architecture、payload、runtime bench `--check` 全绿。

#### 2.1.4 PR-4 实测（2026-11-29，Node 22.14 / macOS）

| 场景 | 之前 | PR-4 实测 |
|---|---:|---:|
| 空闲退避已到 180s，存在 45s 后到期的 stall | 下一 tick 180s | **45s（截至截止时间）** |
| stall 截止时间已过 | 等满退避 | **250ms 立即唤醒** |
| 无 pending stall | 30/60/120/180s | 不变 |
| 运行级 `stallNudgeDelaySeconds` 覆盖 | 只影响判定 | **同时影响调度**（10s 覆盖 → 10s tick） |

- 只把「未升级的 stall 条目」纳入截止时间；升级给 Lead 后不再占用看门狗，退避恢复正常。
- 计划中的 `earliestCooldownDeadline`（可选）本次未实现：失败的通知不会写入 cooldown（只有成功发送才记录），没有可调度的重试截止时间；对已成功的 worktree-conflict 通知提前唤醒只会增加噪音。
- PR-4 新增 3 条测试（`test/pr4-watchdog-scheduling.test.mjs`），全量 355/355 通过（28.2s）；architecture、payload、runtime bench `--check` 全绿。

#### 2.1.5 PR-5 实测（2026-11-30，Node 22.14 / macOS）

| 指标 | PR-4 基线 | PR-5 实测 | 预算 / 目标 |
|---|---:|---:|---:|
| `team_flow_plan` schema | 2,177 B | **1,546 B** | ≤1,600 |
| `team_flow_item` schema | 1,300 B | **997 B** | ≤1,000 |
| `team_flow_report` schema | 1,132 B | **859 B** | ≤950 |
| `team_flow_review_submit` schema | 991 B | **850 B** | ≤850 |
| `tools.lead`（全量 19 个） | 14,153 B | **11,356 B** | ≤11,800 |
| `tools.lead.coordinate`（16 个） | — | **9,364 B** | ≤10,800 |
| `tools.lead.planned`（17 个，含待批计划） | — | **10,036 B** | ≤10,500（bench 预算） |
| `policy.lead` / `worker` / `reviewer` | 1,875 / 1,644 / 1,208 B | **2,069 / 1,729 / 1,335 B**（PR-5 当时；v2.5 终态为 2,045 / 1,704 / 1,316 B） | ≤3,200 / 2,200 / 1,800 |

- E1：压缩/删除工具参数 `description`，把操作要点移入对应角色 Policy；`team_flow_review_submit` 的 `findings[].id`（execute 自动生成）与 `findings[].suggestion`（仍被接受，Policy 保留提示）不再出现在 Schema 中，换取 141B 的达标空间。
- E2：Lead 默认只有 16 个启动工具；出现待批准计划时动态补回 `team_flow_plan_approval`，计划结算后移除；Lead 拥有未完成 item 时补回 `team_flow_report`/`team_flow_review_respond`，不再拥有时移除。`leadStageToolPruning:false` 或 `legacyAllTools:true` 回退 19 个。
- 当前协议（`assertMemberName`、plan/createItem 校验）仍禁止 Lead 成为 item owner，因此 owner-only 的补回分支目前是防御性逻辑；单测通过状态注入锁定「补回/移除」，后续若开放 Lead 接管无需再改工具层。
- PR-5 新增 6 条测试（`test/pr5-tool-surface.test.mjs` 4 条 + `test/plugin.test.mjs` 2 条），全量 361/361 通过（36.1s）；architecture、payload、runtime bench `--check` 全绿。

#### 2.1.6 PR-6 实测（2026-11-30，Node 22.14 / macOS）

| 指标 | 结果 | 预算 / 目标 |
|---|---:|---:|
| `state.bytes.20-items`（`archiveApprovedItems:false`） | **314,880 B** | ≤400,000 / ≤700,000 |
| 6 个解锁 item + `maxActiveWorkers:2` 首轮 dispatch | **2 条**（抑制 4） | 2 |
| 释放 1 个槽位后的补发 | **1 条**（worker-3） | ≥1 |
| `maxActiveWorkers:0` 首轮 dispatch | **6 条**（抑制 0） | 6 |
| `report.md` 的 `dispatchSuppressed` 行 | 出现 | 可观测 |

- C3：20-item 热态 314,880B 已低于 400,000B 回归预算，且远低于 700,000B 的 v2.5 目标；归档只把报告/评审细节移出热态，收益不足以抵消 dashboard 直接可读性的损失，因此 `archiveApprovedItems` 保持默认 `false`。归档回读与 gate 兼容继续由 `test/efficiency.test.mjs` 锁定。
- F：新增 `lib/dispatch-governor.js`；`wake-worker` 与 `lazy-spawn-worker` 在超过上限时不入队、不标记已通知，item 保持 READY，等 worker 完成（state rev 变化）或 watchdog 下一 tick 重新竞争槽位。每次拒绝累加 `dispatchSuppressed`，并随 gate/finalize 快照进 `state.orchestratorMetrics`。
- G1：新增 `reviewReuseHostVerify`（默认 `false`）；仅在 `standard` 深度、快照 SHA 与当前 HEAD 完全一致、且 run 配置的全部验证命令都被成功（或 allowedFailure）覆盖时追加「可复用但须抽样」提示；`deep`/`light` 与 flag 关闭时行为不变，且不做额外 git 探测。
- PR-6 新增 7 条测试（`test/pr6-dispatch-and-review-reuse.test.mjs`），全量 368/368 通过（23.8s）；architecture、payload、runtime bench `--check` 全绿。

#### 2.1.7 后续优化：批准路径探针复用（2026-11-30，Node 22.14 / macOS）

| 指标 | PR-3 / v2.5 | 本 PR | 预算 / 目标 |
|---|---:|---:|---:|
| `approval.git-calls.2-items` | 17 | **12** | ≤12 / 12 |
| `approval.state-reads.2-items` | 1 | **1** | ≤2 / 1 |
| `approval.duration.2-items` | 940 ms | **825 ms** | 仅记录 |

- `lib/git.js` 新增 `gitRepoContext`：只执行 `rev-parse --show-toplevel` 与 `rev-parse --abbrev-ref HEAD`，替代批处理中对完整 `gitStatus`（额外包含 porcelain 与 remote 探测）的逐项调用。
- `lib/worktree-manager.js` 新增 `createApprovalMergeContext`：每批 approval merge 只解析一次 repo root、current branch 与 run-branch HEAD；成功后原地推进 `branch` 与 `runHeadSha`，后续 item 直接复用。
- 每个 item 的 worktree 脏检查、第二个 item 在首个 merge 后所需的 presync、以及 merge 本身全部保留；没有为达标跳过安全检查。
- 不传 `repo` 的旧调用方仍走完整 `gitStatus` 路径；`autoMergeApprovedWorktree` 新增 `headSha` 返回值，供批处理更新 run HEAD。
- 新增 2 条测试（`test/git.test.mjs` 的 `gitRepoContext`、`test/pr3-performance.test.mjs` 的上下文复用），全量 **370/370** 通过；runtime bench 的 `approval.git-calls` 预算由 28 收紧到 **12**，10 项结构性门禁全绿。

> 注：本节 duration 是单次观测。后续发现 bench 的 git shim 首次执行会额外付出 2.8–3.1s 的系统扫描成本；已修复计时方式并重采，见 §2.1.8。940→825ms 不再作为收益结论。

#### 2.1.8 Bench 计时完整性修复（2026-11-30，Node 22.14 / macOS）

| 指标 | 修复前（受污染单次） | 预热后重采 | 说明 |
|---|---:|---:|---|
| `approval.duration.2-items` | 5,397–7,850 ms | **467–864 ms** | 首次 shim 执行多出约 2.8–3.1s |
| `provision.duration.4-items` | 4,872–9,381 ms | **352–656 ms** | 同上 |

- `bench/measure-runtime.mjs` 的 `createGitCounter` 在写入 shim 后先执行一次 `git --version` 预热，随后清空计数日志；调用方的计时块不再包含系统对新脚本的一次性扫描成本。
- 结构性计数与预算不变（17 项指标、10 项 gate 全绿）；耗时仍只记录、不 gate。
- 新采集原始输出：`docs/evidence/live-v25/bench-runtime-warmed.txt`；原 `bench-runtime.txt` 保留为 v2.5 历史采集。

#### 2.1.9 后续优化：批准上下文探针合并与预算收紧（2026-11-30，Node 22.14 / macOS）

| 指标 | #30 后 | 本 PR | 预算 / 目标 |
|---|---:|---:|---:|
| `approval.git-calls.2-items` | 12 | **11** | ≤11 / 12 |
| `approval.state-reads.2-items` | 1 | **1** | ≤1 / 1 |

- `gitRepoContext` 改为一次 `git rev-parse --show-toplevel --abbrev-ref HEAD` 同时读取 repo root 与当前分支；未出生 HEAD（刚 `git init`）等异常场景回退到原来的两步探测。
- 审批工具路径也传入 `createApprovalMergeContext`，用两次紧凑探测替代完整 `gitStatus` 的三次探测，并复用 run-head 供 presync 短路；每个 item 的 dirty 检查、presync 与 merge 本身不变。
- runtime bench 的回归预算按实测收紧：reconcile 状态读 10→5、provision 状态写 2→1、provision git 20→12、approval 状态读 2→1、approval git 12→11。
- 新增 1 条单测锁定「一次 git 调用返回 root+branch」；全量 **371/371** 通过，6 道门禁全绿。原始输出见 `docs/evidence/live-v25/bench-runtime-approval-context.txt`。

#### 2.1.10 CI 稳定性：provision 计数场景串行化（2026-11-30，Node 22.14 / macOS）

- 同一提交在 PR #38 的 CI 上出现分歧：node 24 为 4 adds / 12 calls，node 22 为 5 adds / 14 calls。多出的恰好是一次 `git worktree add` 重试（`repoRoot` + `add` 两次子进程）——并发 2 时慢机上的 worktree 元数据竞态，生产 `provisionWorktrees` 已按设计重试一次。
- 该场景 gate 的是每个 item 的子进程数，不是吞吐；改为 `worktreeProvisionConcurrency: 1` 后计数与 runner 时序脱钩，每 item 的调用数不变。本地连续 5 次均为 **4 adds / 12 calls**。
- 原始输出见 `docs/evidence/live-v25/bench-runtime-provision-determinism.txt`；决策记录见 ADR-008「bench determinism」规则。

#### 2.1.11 Provision 探针复用（2026-11-30，Node 22.14 / macOS）

| 指标 | 合并前 | 本 PR | 预算 / 目标 |
|---|---:|---:|---:|
| `provision.git-calls.4-items` | 12 | **6** | ≤6 / 6 |
| `provision.worktree-adds.4-items` | 4 | 4 | ≤4 |
| `provision.state-writes.4-items` | 1 | 1 | ≤1 / 1 |

- `provisionWorktrees` 不再调用完整 `gitStatus`（root + porcelain + remote 三次探测），改用一次 `gitRepoContext` 拿到 root；`gitWorktreeAdd` 新增可选 `root` 入参，批量 provisioning 把同一个 root 传给每次 add，省掉每个 worktree 的重复 `rev-parse --show-toplevel`。
- 4 个 worktree 的 git 子进程从 `3 + 4×2 + 1 = 12` 降到 `1 + 4×1 + 1 = 6`；worktree 数量与状态写次数不变。`worktreeProvisionConcurrency: 1` 的计数确定性保持不变。
- 新增 1 条单测锁定「提供 root 时 `gitWorktreeAdd` 只发一次 git 调用」；全量 **429/429** 通过，6 道门禁全绿。原始输出见 `docs/evidence/live-v25/bench-runtime-provision-probe-reuse.txt`；决策记录见 ADR-020。

#### 2.1.12 卡死 nudge 审计写入批量合并（2026-11-30，Node 22.14 / macOS）

| 指标 | 合并前 | 本 PR | 预算 / 目标 |
|---|---:|---:|---:|
| `reconcile.stall-writes.8-items` | 8 | **1** | ≤1 / 1 |
| `reconcile.state-reads.5-passes.8-items` | 5 | 5 | ≤5 |

- `createStallEventRecorder` 不再每条 nudge/escalation 都 `mutateState`，而是在一轮 reconcile 内缓存事件，由 `flush()` 在派发合并（`flushDispatches`）之前一次写入；`member/stall-nudge`、`member/stall-escalated` 事件内容、顺序与 timestamp 不变。
- 8 个卡死 item 的一轮 nudge 从 8 次状态写降到 **1** 次；`sentForRev` 与 `stallTracker` 的 revision 同步逻辑原样保留，只是从「每次写后同步」变为「整轮写后同步一次」。
- 新增 1 条单测：两个卡死 worker 在同一轮 reconcile 里共享 1 次 `mutateState`，且两条审计事件都落盘。全量 **438/438** 通过，6 道门禁全绿。原始输出见 `docs/evidence/live-v25/bench-runtime-stall-batched-writes.txt`；决策记录见 ADR-022。

### 2.2 明确不做（Non-Goals）

- **不降低验证强度**：缓存只在 `(tree SHA, command, cwd)` 完全一致且缓存未过期时复用；失败结果只做 60s 短缓存，且不会污染成功结果；脏工作区不落缓存；`deep` 评审仍可要求抽检。
- **不引入外部依赖**：继续保持纯 Node ESM、零 `dependencies`（ADR-001）。
- **不破坏 `state.json` 兼容**：所有新字段可选、有安全默认；旧状态可读。
- **不做自动审批、自动放宽门禁**：只优化执行路径，不改变质量判定语义。
- **不在本计划内重构看板 UI / `client.js`**：看板带宽已在 v1.25–v1.26 处理，与本计划的 agent 执行效率正交。
- **不实现跨进程状态写者**：`store.js` 的单进程假设保持不变。

---

## 3. 优化设计（Track A–H）

### Track A（P0）· 验证经济性：内容寻址缓存 + 去重 + 超时治理

#### A1. 内容寻址验证缓存（`verifyCache`）

核心不变量：**同一仓库内容（tree SHA）+ 同一命令字符串 ⇒ 结果可复用**。

- 新增 `lib/verify-cache.js` 与 `lib/verify-command.js`（零依赖）：
  - key：`sha256(treeSha + '\0' + command + '\0' + cwd)`（cwd 参与是因为测试可能依赖执行目录；同一 worktree 在 run 内路径稳定）。
  - `treeSha` 通过 `git rev-parse HEAD^{tree}` 获取；若工作区不干净（`git status --porcelain` 非空），**不落缓存**（避免把未提交内容误判为已验证）。
  - 值：`{ ok, exitCode, outputTail, durationMs, verifiedAt, hits }`，失败结果保留 `verifyFailureTtlSeconds`（默认 60s），成功结果保留 `verifyCacheTtlSeconds`（默认 1800s）。
  - 存储：`.agentteam/teams/<teamId>/verify-cache.json`（`store.verifyCachePath`），原子写，最多 `verifyCacheMaxEntries`（默认 200）条，按 `verifiedAt` 淘汰；读取失败一律 fail-open（视为 miss）。
- 执行层不把缓存塞进 `gitVerify`：新增 `verifyWithCache` 包装器负责“查缓存 / 跑 miss / 写缓存”，`gitVerify` 只负责规范化、去重与执行，避免 git 层依赖文件系统缓存。
  - `runHostVerifyIfEnabled` 与 `runIntegrationVerify` 接入；命中时结果标记 `cached: true`、`cachedAt`，写入 `hostVerified.cacheHits` / `integrationGate.cacheHits` 与事件 `verify/cache-hit`。
  - `runIntegrationVerify` 用 run branch 的 tree SHA 作为内容指纹，key 的 cwd 固定为主工作区；临时 detached worktree 路径不参与 key，finalize 重试才能命中。
- 协议层：`lib/protocol.js` 的可靠性区块展示 `verifyCacheHits`；轻量评审免复跑文案保持，标准评审可复用（见 Track G）。
- 开关：`verifyCache`（默认 `true`）、`verifyCacheTtlSeconds`、`verifyFailureTtlSeconds`、`verifyCacheMaxEntries`。
- 收益：3 stages × 2 条相同命令的 bench 从 6 次真跑降到 1 次（后两阶段命中缓存）；典型 run 的验证真跑次数降到「唯一 (tree, cwd) 数」。

#### A2. 命令去重与超时修正

- `gitVerify` 执行前对命令列表做**规范化去重**（只 trim 首尾空白，不合并内部空白），相同命令只跑一次，结果按首次出现位置返回。内部空白可能位于引号内，合并会改变 shell 语义，因此不做。
- `runHostVerifyIfEnabled` 目前硬编码 `timeoutMs: 60_000`（`lib/tools/execution-and-review.js:47`），而 `gitVerify` 默认超时是 10 分钟（`lib/git.js:28`）。改为 `hostVerifyTimeoutSeconds`（默认 **600s**），并支持命令级覆盖（见 A3）。
- `runIntegrationVerify` 的 `timeoutMs` 默认 120s（`lib/worktree-manager.js:584`）对真实测试套件过短，改为 `integrationVerifyTimeoutSeconds`（默认 **900s**）。
- 收益：消除「测试本身要 3 分钟、60s 超时直接判失败 → 空转返工」这类高代价误判。

#### A3. 可选并行执行

- `gitVerify` 增加 `concurrency`（默认 `1`，保守保持现状）：按索引分配 worker，结果顺序不变；任一失败不取消其它已启动命令（保留完整证据），但后续未启动命令可跳过（`failFast`，默认 `false`）。
- 配置 `verifyCommandConcurrency`（默认 `1`；PR-1 bench 后再决定是否把默认提到 `2`）。
- 命令级配置扩展：`gitVerifyCommands` 支持 `{ command, timeoutSeconds, allowedFailure }` 对象形式（字符串形式保持兼容）。`allowedFailure` 用于「预期会失败」的诊断命令，避免误阻断。

**验收**：新增 `test/verify-cache.test.mjs`（11 条）：
1. 同一 tree + 同一命令第二次执行命中缓存（用计数脚本验证只跑一次）；
2. tree 改变后缓存失效；
3. 失败结果短缓存 / TTL 过期后重跑；
4. 缓存文件损坏时 fail-open 重跑并修复；
5. 脏工作区不落缓存；
6. 命令去重与对象形式命令解析、`allowedFailure`；
7. 配置项（缓存开关、TTL、条数、host/integration 超时、并发度）；
8. 命令级 `timeoutSeconds` 覆盖全局超时；
9. host verification 第二次报告命中缓存；
10. integration verification 在 run branch 内容不变时跨重试命中缓存；
11. integration verification 在主工作区脏时不读取 run-branch 缓存。

---

### Track B（P0）· 关键路径瘦身：批准不做出库、预同步短路、批量状态、diff 复用

#### B1. 批准路径只做 merge，provision 交给编排器

- 从 `mergeAndProvisionAfterApproval`（`lib/tools/execution-and-review.js:76`）中移除同步 `autoProvisionWorktrees`；保留 `autoMergeApprovedWorktree`（它让 run branch 立刻前进，便于状态与后续合并）。
- 下游 worktree 创建统一由编排器在派发时 `ensureItemWorktree`（`lib/orchestrator.js:436`）完成；该路径已存在且带懒创建语义。
- 兼容：当 `autoOrchestrate === false`（编排器关闭）时，保留同步 provision 作为回退；由 `settings.deferWorktreeProvision`（默认 `true`）控制。
- 测试影响：现有断言「批准后 worktree 立即出现」的用例改为 `await orchestrator.whenIdle()` 后断言；新增「批准工具响应不包含 provision」的子进程计数用例。

#### B2. Presync 短路

- `autoMergeApprovedWorktree`（`lib/worktree-manager.js:358`）目前每次都对 worktree 执行 `git merge runBranch`，即使 run branch 自该 worktree 创建后从未前进。
- 在 `gitWorktreeAdd` 时记录 `worktreeBaseSha`（`rev-parse runBranch`）；合并前比较 `rev-parse state.git.branch`：
  - 相等 → 跳过 `gitWorktreeSync`（省 1–2 个 git 子进程与一次 merge）；
  - 不等 → 照旧 presync。
- 另：`gitMerge` 内部已有 `branchExists`、`currentBranch`、`switch`、`merge`、`commit`、`rev-parse`；可合并 `rev-parse HEAD` 与 squash commit 的返回值（`git commit` 输出已含新 SHA），减少 1 次子进程。

#### B3. 状态批量读写

- `runReconcilePass` 的解锁循环改为：
  1. 先收集所有需要 worktree 的 item；
  2. 有界并发（`worktreeProvisionConcurrency`，默认 `2`）执行 `gitWorktreeAdd`；
  3. **一次** `mutateState` 写入全部 provisioning 结果；
  4. 一次 `readState` 刷新本地状态（或直接使用 mutate 返回的内存状态）。
- merge 循环（`lib/orchestrator.js:706-716`）不再每项 `readState`：每轮 merge 后仅更新内存中的 `item.git`，循环结束统一刷新一次。
- `sendNotice` 的逐成员发送改为 `Promise.allSettled` 并行（同一成员内部的合并摘要逻辑不变）。

#### B4. diff 复用

- `runReconcilePass` 内维护 `Map<`${item.id}:${sinceSha}`, diff>`，Reviewer 循环与重审循环共用；TTL 为单次 pass。
- `lib/tools/execution-and-review.js` 的报告路径与复审路径复用同一 helper 的返回值（当前已基本一次，确认 `reviewDiffFor` 在多次 target 循环外）。
- 收益：每个 item 少 2–4 次 `git diff` 子进程；消息字节不变。

**验收**：`test/orchestrator.test.mjs` / `worktree-engine.test.mjs` 增加：
1. 批准响应耗时不随下游 item 数线性增长（子进程计数）；
2. presync 在 run branch 未前进时不执行（事件中无 `git/worktree-presynced`）；
3. 8-item 波次 provisioning 只写一次状态（`store.writeState` 调用计数）；
4. merge 循环读取 state 次数 ≤1；
5. 多 Reviewer 时 `git diff` 调用次数不随人数线性增长。

---

### Track C（P1）· 状态 I/O：读缓存、紧凑写出、冷数据

#### C1. stat 校验的读缓存

- `store.js` 明确假设「一个 Team 只有一个 Host 进程写状态」。据此在 `readState` 增加快速路径：
  - 若 `memoryStates` 有值，且 `fs.stat(path)` 的 `mtimeMs + size` 与上次写入记录一致 → 直接返回 `cloneJson(memoryStates)`，跳过读盘与 `JSON.parse`。
  - 写状态时记录 `{ path → { mtimeMs, size } }`；`stat` 失败则回退全量读。
- 新增开关 `stateReadCache`（默认 `true`）；设为 `false` 回退当前行为（每次读盘）。
- 风险：外部手工编辑 `state.json` 且 mtime 恰好相同（极低概率）——`size` 同时校验；且回退开关可用。

#### C2. 紧凑写出与事件截断

- `writeState` 使用 `JSON.stringify(state)`（无缩进）落盘；可读性通过 `report.md` / `team_flow_status` 保证。状态文件不再为人眼美化。
- `appendEvent` 的 detail 上限从 4000 收到 `eventDetailMaxChars`（默认 800，从 `state.settings` 读取，缺省回退常量）；`MAX_EVENTS` 保持 200。
- 收益：状态文件与每次 read/clone/write 成本下降；大 run 的 dashboard 快照同步变轻。

#### C3. 冷数据归档默认策略

- `archiveApprovedItems` 先保持默认 `false`；PR-1 bench 量化 20-item 状态体积后，若收益显著则在 v2.6 默认开启（`team_flow_read { archive_item_id }` 已支持回读）。
- 若开启，需验证看板「已批准项详情」仍可通过 `team_flow_read` 取到，且 gate 不依赖被清空的字段。

**评估（PR-6）**：runtime bench 的 20-item 热态为 **314,880B**，低于 400,000B 回归预算并远低于 700,000B 的 v2.5 目标；开启归档只把报告/评审细节移到冷文件，收益不足以抵消 dashboard 直接可读性的损失。因此维持默认 `false`；归档路径继续由 `test/efficiency.test.mjs` 锁定：批准后热态仅留 stub，`team_flow_read { archive_item_id }` 可回读完整证据，gate 仍通过并 finalize。

**验收**：`test/phase2-sandbox-and-store.test.mjs` 或新增 `test/store-performance.test.mjs`：
1. stat 未变时 `readFile` 调用次数为 0（注入 mock）；
2. 文件 mtime/size 变化后重新读盘；
3. 落盘为紧凑 JSON 且可正常解析；
4. 事件 detail 截断与 `MAX_EVENTS` 行为保持。

---

### Track D（P1）· 卡死自愈调度：按最早截止时间唤醒

- `scheduleNextWatchdogTick` 的延迟从固定 `computeNextWatchdogDelayMs()` 改为：
  ```text
  nextDelay = min(adaptiveWatchdogDelay, earliestStallDeadline, earliestCooldownDeadline)
  ```
  - `earliestStallDeadline`：所有 `stallTracker` 中 `lastSentAt + stallNudgeDelayMs` 的最小值（仅未升级、未进度变化的条目）。
  - `earliestCooldownDeadline`：需要重试的冲突/通知的 cooldown 到期时间（可选；至少覆盖 `worktree-conflict`）。
- 当存在「item 处于 RUNNING/IN_REVIEW 且对应成员 inactive」时，不做空闲退避（idleStreak 不增长）。
- 收益：卡死检测从最坏 225s 降到 ≤60s；恢复越早，空等越少。

**验收**：注入 `now` 的假时钟单测：
1. 空闲退避到 180s 时，若 45s 后有 stall 截止时间，下一 tick 在 45s 而非 180s；
2. 成员恢复 `running` 后退避正常增长；
3. 无 stall 时行为与现状一致。

**落地（PR-4）**：

- 新增 `lib/watchdog-scheduler.js`：纯函数 `computeWatchdogDelayMs` 取 `min(adaptive, earliestStallDeadline)`，公开常量 `WATCHDOG_MIN_DELAY_MS=250`；orchestrator 暴露只读的 `nextWatchdogDelayMs()` 便于测试与诊断。
- 每个 stall 条目在创建/刷新时记录 `delayMs`，来源优先 `state.settings.stallNudgeDelaySeconds`，回退插件设置，再回退 45s；运行中修改 run 级覆盖会在下一轮 reconcile 生效。
- `idleStreak` 在存在「未升级且成员未 running」的 stall 条目不增长；成员 running 时条目仍计入截止时间，因此从 running 变为 inactive 的卡死也能在 ≤45s 内被下一 tick 发现。成员真正推进进度后条目被清理，退避恢复正常增长。
- `earliestCooldownDeadline` 未实现，理由见 2.1.4。

---

### Track E（P1）· 工具表面：Schema 压缩与 Lead 阶段化

#### E1. Schema 文本压缩（静态、零行为变化）

- 目标 Top 4：`team_flow_plan` 2,177B → ≤1,600B；`team_flow_item` 1,300B → ≤1,000B；`team_flow_report` 1,132B → ≤950B；`team_flow_review_submit` 991B → ≤850B。
- 手法：参数 `description` 只保留类型语义与必填约束，把长操作指南移到对应角色的静态 Policy（Policy 有 2.2KB/1.8KB 预算，仍有余量）；删除重复示例。
- 预期 `tools.lead` 14,153B → ≤11,800B；其它角色同步受益（`tools.worker` -约 300B，`tools.reviewer` -约 150B）。

#### E2. Lead 阶段化工具（state-aware）

- `resolveAllowedToolNames` 对 lead 也返回集合（当前直接 `null`，`lib/tool-matrix.js:80`），但保持默认全集；仅当 `settings.leadStageToolPruning !== false` 时按状态裁剪：
  - `state === null`（尚未规划）：保留 `team_flow_plan`、`team_flow_staff`、`team_flow_status` 等启动集；
  - run 存在且 lead 不拥有任何未完成 item：移除 owner-only 的 `team_flow_report`、`team_flow_review_respond`（约 1.7KB）；
  - `planFirst` 未开启或当前无待批准计划：移除 `team_flow_plan_approval`（约 0.7KB）；
  - 其它协作工具保持，避免误删。
- 实现前提 1：`resolveAllowedToolNames` 需要新增 `memberName` 参数（`index.js` 从 `membership.name` 传入），才能判断「lead 是否拥有未完成 item」；`computeDuties` 的结果继续参与合并。
- 实现前提 2：`index.js` 的 `install()` 改为按工具名保存 disposer（`Map<name, dispose>`），`syncAgentTools` 支持**增删**（删除时调用对应 disposer），并保持 `refreshMemberTools` 在所有关键状态变更后调用（`team_flow_plan`、`team_flow_review_submit`、`team_flow_report` 已有触发点）。
- 回滚：`leadStageToolPruning: false` + 现有 `legacyAllTools: true` 双层回退。
- 注意：工具集变化会使该成员的 provider 前缀缓存失效一次；只在阶段切换时发生，收益（每轮约 -2.4KB）大于一次性失效成本。

**验收**：
1. `measure-payloads` 新增 `tools.lead.planned`、`tools.lead.coordinate` 两行并设预算；
2. 单测：lead 在无 item 所有权时工具集不含 report/respond；拥有 item 后 `refreshMemberTools` 自动补回；
3. `legacyAllTools` / `leadStageToolPruning=false` 回退到 19 个工具；
4. 全量测试通过，无工具缺失回归。

**落地（PR-5）**：

- E1 的 Top 4 全部达标（1,546 / 997 / 859 / 850B）；`tools.lead` 从 14,153B 降到 11,356B。Policy 仍有余量（lead 2,045/3,200、worker 1,704/2,200、reviewer 1,316/1,800；PR-5 当时为 2,069/1,729/1,335，PR-6 后小幅回落，以 `docs/evidence/live-v25/bench-payloads.txt` 为准），因此把操作要点放进 Policy 没有引发预算回退。
- `team_flow_review_submit` 的 `findings[].id` 由 execute 自动生成，`findings[].suggestion` 仍被接受；二者从 Schema 移除后共省 62B，配合顶层 description 压缩达到 850B 目标。评审 Policy 仍提示可选 `suggestion`。
- E2 的 `resolveAllowedToolNames` 对 lead 返回 `Set`；`install()` 返回 `Map<name, dispose>`，`syncAgentTools` 在 refresh 时增删工具。新增 `team_flow_plan_approval` 提交/批准后的 lead refresh，以及 repair 后的 lead refresh。
- 当前协议仍禁止 Lead 成为 item owner（`assertMemberName` 与 plan/createItem 校验），owner-only 分支暂无正常入口；保留该分支并用状态注入单测锁定，避免以后开放接管时再改工具层。
- 计划中的「`planFirst` 未开启就移除 plan_approval」条件简化为「无 pending plan 就移除」：没有待批计划时即使 `planFirst` 开启也无事可做，且有 pending 计划时 `planFirst` 必然开启。

---

### Track F（P2）· 派发并发治理

- 新增 `maxActiveWorkers`（默认 `0` = 不限制，保持现状；建议配置为 `maxParallelItems`）。
- 编排器在唤醒 Worker 前统计「当前已唤醒且未完成/未 idle 的 Worker 数」；超过上限的 item 保持 READY 但不发送 dispatch，待有 Worker 完成/空闲时再唤醒（事件驱动或 watchdog 下一 tick）。
- 与现有 `queuedDispatches` 摘要合并兼容：只为获得槽位的成员生成 dispatch。
- 收益：避免大波次同时拉起 6–8 个模型会话导致限流、排队与重试；用少量墙钟换稳定吞吐。
- 风险：独立 item 的墙钟可能变长；因此默认关闭，仅作为高压环境的可配置阀门。

**验收**：单测模拟 6 个解锁 item + `maxActiveWorkers: 2`，断言只发 2 条 dispatch，成员完成后补发；`0` 时行为不变。

**落地（PR-6）**：

- 新增 `lib/dispatch-governor.js`：`countActiveWorkers` 统计「非 Lead、状态为 running/provisioning、且拥有未完成 item」的成员；`createWorkerDispatchGovernor` 再计入本轮已获槽位但成员状态尚未更新的 Worker，默认上限 `0` 全部放行。
- 派发入口收口：`enqueueDispatch` 只拦截 `wake-worker`，`tryLazySpawn` 只拦截 `lazy-spawn-worker`，reviewer 派发不受影响。被拦截的 item 不写通知也不 `markNotified`，保持 READY，等 worker 完成或 watchdog 下一 tick 重新竞争槽位。
- 每次拒绝经 `onSuppressed` 累加 `metrics.dispatchSuppressed`，随 gate/finalize 快照进 `state.orchestratorMetrics`，并在 `report.md` 可靠性区块展示。
- 单测：6 个解锁 item + `maxActiveWorkers:2` 首轮只发 2 条、抑制 4 次；worker-2 保持 running 且 W1 批准后补发 worker-3（再抑制 3）；`0` 时 6 条全发、抑制 0。

---

### Track G（P2）· 评审经济学：信任扩展与风险分级验证

#### G1. hostVerified 信任从 `light` 扩展到 `standard`（可选）

- 当前 `lib/protocol.js:326-333` 只对 `light` 评审给出「免复跑」快路径。
- 新增 `reviewReuseHostVerify`（默认 `false`，先观测）：当 `depth === 'standard'`、`hostVerified.ok === true`、快照 SHA 与当前 worktree HEAD 一致、且 DoD 命令被覆盖时，协议提示「可复用主机快照，但至少抽样检查 1 条命令或 1 个关键文件」。
- `deep` 不变，必须独立验证。

**落地（PR-6）**：

- 新增 `reviewReuseHostVerify`（默认 `false`）并写入 runSettings。`hostVerifyReuseHint` 仅在 flag 开启、`depth === 'standard'`、`hostVerified.ok === true`、快照 SHA 与当前 HEAD 完全一致、且 `state.settings.gitVerifyCommands` 每条命令都被 0 退出或 allowedFailure 覆盖时返回提示；`deep`/`light` 与 flag 关闭时返回空串。
- `reviewRequestMessageWithHead` 只在条件可能满足时才做一次 `git rev-parse HEAD`（worktree 优先，worktree 关闭时回退团队工作区）；不满足时零额外 git 调用。
- orchestrator 以及 report/respond/repair 的 review 通知均改走该异步包装；re-review 文案不变。
- 单测覆盖 flag 关闭、`deep`、SHA 不匹配、命令缺失、命令失败、allowedFailure 与 HEAD 探测次数。

#### G2. 按风险分级选择验证命令（可选）

- 复用 `classifyDiffRisk` 的 `profile`：为纯文档/注释/测试文件的低风险改动提供 `lightVerifyCommands`（默认空 = 不启用）。
- 仅在 `risk.profile === 'docs'` 或 `changedLines ≤ N` 时使用；DoD 要求的命令仍必须执行。
- 这是可选的进一步降耗项，默认关闭，避免「低风险」误判放过真实回归。

**验收**：协议单测断言标准评审在满足条件时包含复用提示、不满足时不包含；`deep` 永不包含；开关关闭时行为与现状一致。

---

### Track H（P0，先做）· 度量闭环：运行时 bench + telemetry 计数器

#### H1. `bench/measure-runtime.mjs`

零依赖、临时目录建真实 git 仓库（CI 的 ubuntu 有 git），用可注入的假时钟/假成员测：

| 场景 | 指标 |
|---|---|
| 1/4/8 items 的 `runReconcilePass` | pass 耗时 p50/p95、`readState` 次数、`writeState` 次数、git 子进程数 |
| 4 项同时解锁 | provisioning 墙钟、worktree add 次数、状态写入次数 |
| 2-item + 1 rework 的验证链 | verify 真跑次数、cache 命中数、总验证墙钟（用 `sleep`/计数脚本模拟慢命令） |
| 卡死恢复 | 从成员 inactive 到首次 nudge 的模拟时延（假时钟） |
| 20-item 状态 | `state.json` 字节数、read/clone/write 耗时 |

- `--check` 模式对**结构性指标**设回归硬预算（耗时类只记录不 gate，避免 CI 抖动）。预算分两层：**当前回归上限**（实测值 + 余量，PR-1 立即生效）与 **v2.5 目标**（PR-2/PR-3 落地后逐步收紧）。当前值见 2.1.1 与 `docs/evidence/runtime-baseline.md`。
- 输出 Markdown 表格到 `docs/evidence/runtime-baseline.md`，作为后续 PR 的对比基线。

#### H2. Telemetry 计数器

- `lib/telemetry.js` 的 `computeReliabilityMetrics` 增加：
  - `verifyRuns` / `hostVerifiedPasses` / `hostVerifiedFailures`（`git/host-verified` 事件）
  - `verifyCacheHits`（`verify/cache-hit` 事件，PR-2 写入）
  - `integrationGateRuns`（`gate/integration-*` 事件）
  - `reconcilePasses` / `reconcileDurationMs` / `dispatchSuppressed`（进程内计数器，在 gate/finalize 时快照进 `state.orchestratorMetrics`，避免每轮 pass 写事件放大状态）
- `dispatchSuppressed` 字段在 PR-1 先预留并恒为 0，PR-6 的并发阀门开始累加。
- `toolSchemaBytes` 留到 PR-5 与工具表面裁剪一起实现，PR-1 不虚报。
- 看板/报告只展示，不新增轮询接口。

**验收**：bench 可在本地与 CI 运行；`--check` 接入 `.github/workflows/ci.yml`；基线文档入库。

---

## 4. 新增配置开关与回滚清单（`lib/config.js`）

| 配置项 | 默认值 | 含义 | 回滚 |
|---|---|---|---|
| `verifyCache` | `true` | 内容寻址验证缓存 | `false` 回退每次真跑 |
| `verifyCacheTtlSeconds` | `1800` | 成功结果缓存时长 | 调 0 等价关闭成功缓存 |
| `verifyFailureTtlSeconds` | `60` | 失败结果短缓存 | 调 0 不缓存失败 |
| `verifyCacheMaxEntries` | `200` | 缓存条数上限（LRU） | — |
| `hostVerifyTimeoutSeconds` | `600` | report 主机验证单命令超时 | 回退 60 |
| `integrationVerifyTimeoutSeconds` | `900` | 集成验证单命令超时 | 回退 120 |
| `verifyCommandConcurrency` | `1` | 验证命令并行度 | 1 = 现状 |
| `deferWorktreeProvision` | `true` | 批准后不在工具路径创建下游 worktree | `false` 回退同步创建 |
| `worktreeProvisionConcurrency` | `2` | 批量创建 worktree 的并发度 | `1` 串行 |
| `stateReadCache` | `true` | stat 校验的读缓存 | `false` 每次读盘 |
| `eventDetailMaxChars` | `800` | 事件 detail 上限 | `4000` 回退 |
| `leadStageToolPruning` | `true` | Lead 按状态裁剪工具 | `false` 回退全集 |
| `maxActiveWorkers` | `0` | 并发唤醒上限，0=不限 | `0` |
| `reviewReuseHostVerify` | `false` | 标准评审复用主机快照 | `false` |

所有开关遵循 AGENTS.md 的可逆原则；`state.json` 不新增必填字段，缓存文件缺失/损坏一律 fail-open。

---

## 5. PR 拆分与交付计划

严格遵循单分支单主题、本地 6 道门禁全绿、远端 CI 全绿后人工拍板。

| 阶段 | 分支名 | 主题 | 主要文件 | 独立验收 |
|---|---|---|---|---|
| **PR-0** | `docs/agent-execution-efficiency-plan` | 本计划入库 | `docs/43-agent-execution-efficiency-plan.md` | 文档评审通过，CI 全绿 |
| **PR-1** | `perf/runtime-bench-and-metrics` | Track H：运行时 bench + telemetry 计数器 + 基线证据 | `bench/measure-runtime.mjs`、`lib/telemetry.js`、`lib/orchestrator.js`、`lib/tools/plan-and-gate.js`、`lib/protocol.js`、`test/runtime-metrics.test.mjs`、`.github/workflows/ci.yml`、`docs/evidence/runtime-baseline.md` | bench 本地/CI 可跑；`--check` 结构性预算通过；基线数据入库 |
| **PR-2** | `perf/content-addressed-verify-cache` | Track A：验证缓存 + 去重 + 超时配置 + 可选并行 | `lib/verify-cache.js`、`lib/verify-command.js`、`lib/git.js`、`lib/store.js`、`lib/tools/execution-and-review.js`、`lib/worktree-manager.js`、`lib/orchestrator.js`、`lib/tools/plan-and-gate.js`、`lib/config.js`、`bench/measure-runtime.mjs`、`test/verify-cache.test.mjs` | 同 tree 只真跑一次；失败只短缓存；超时/并发开关生效；PR-1 bench 从 6 次降到 1 次；全量测试绿 |
| **PR-3** | `perf/approval-hot-path-and-state-io` | Track B + C1/C2：批准路径瘦身、presync 短路、批量状态、diff 复用、读缓存、紧凑状态 | `lib/tools/execution-and-review.js`、`lib/worktree-manager.js`、`lib/orchestrator.js`、`lib/store.js`、`lib/config.js`、对应测试 | 批准路径 git 子进程 64→17（预算 ≤28；目标 ≤12 未达，差额为仓库/分支探针与必要的后置 presync）；批量 provisioning 状态写 5→1；8-item pass 读状态 1/轮；新写入状态体积 314,801B（≤700KB）；全量 352/352 绿 |
| **PR-4** | `perf/stall-deadline-scheduling` | Track D：按最早截止时间调度看门狗 | `lib/watchdog-scheduler.js`、`lib/orchestrator.js`、`test/pr4-watchdog-scheduling.test.mjs` | 假时钟下：pending stall 把 180s 退避压到截止时间（已过期则 250ms）；无 stall 保持 30/60/120/180s；运行级 nudge 延迟同步影响调度；全量 355/355 绿 |
| **PR-5** | `perf/lead-tool-surface-and-schema-slimming` | Track E：Schema 压缩 + Lead 阶段化 | `lib/tools/*.js`、`lib/tool-matrix.js`、`lib/config.js`、`index.js`、`bench/measure-payloads.mjs`、`test/pr5-tool-surface.test.mjs`、`test/plugin.test.mjs` | `tools.lead` 14,153→11,356B（≤11,800）；协调阶段 9,364B（≤10,800）；Top4 1,546/997/859/850B 达标；回退开关单测有效；全量 361/361 绿 |
| **PR-6** | `perf/state-hygiene-and-dispatch-governor` | Track C3 + F + G：冷数据默认策略评估、并发阀门、标准评审复用（默认关） | `lib/config.js`、`lib/dispatch-governor.js`、`lib/orchestrator.js`、`lib/protocol.js`、`lib/worktree-manager.js`、`lib/tools/execution-and-review.js`、`lib/tools/plan-and-gate.js`、测试 | C3 评估：20-item 314,880B（≤400,000）；F：6 item + cap2 首轮 2 条、释放后补发 1 条；G1：flag 关闭/standard 匹配时提示，HEAD 探测按需；全量 368/368 绿 |
| **PR-7** | `docs/v25-efficiency-evidence` | 证据归档与收尾：结构性 bench 原始输出、live run 采集协议、`docs/42` 路线图标记、AGENTS/DECISIONS 同步 | `docs/evidence/live-v25/*`、`docs/42-*.md`、`AGENTS.md`、`docs/DECISIONS.md` | `docs/evidence/live-v25/` 归档真实 bench 与门禁输出；live run A/B 按 `live-run-capture.md` 待采集（不伪造）；全套 6 道门禁绿 |
| **后续** | `perf/approval-git-probe-reuse` | 补齐 PR-3 未达的批准路径目标：批内复用 repo/branch/run-head 探针 | `lib/git.js`、`lib/worktree-manager.js`、`lib/orchestrator.js`、`bench/measure-runtime.mjs`、`test/git.test.mjs`、`test/pr3-performance.test.mjs` | `approval.git-calls.2-items` 17→12（预算收紧到 12）；全量 370/370；6 道门禁绿 |
| **后续** | `perf/bench-timing-warmup` | 修复 runtime bench 计时污染：预热 git shim 后重采墙钟 | `bench/measure-runtime.mjs`、`docs/evidence/live-v25/bench-runtime-warmed.txt`、`docs/43-*.md`、`docs/DECISIONS.md`、`AGENTS.md` | shim 预热后 approval/provision duration 回落到亚秒级；17 项指标 / 10 项 gate 不变且全绿；原始输出入库 |
| **后续** | `perf/approval-context-compaction` | 合并批准上下文探针并收紧 runtime 预算 | `lib/git.js`、`lib/tools/execution-and-review.js`、`bench/measure-runtime.mjs`、`test/git.test.mjs`、`docs/evidence/live-v25/bench-runtime-provision-determinism.txt` | approval git 12→11（预算 11）；reconcile/provision/approval 预算按实测收紧；provision 计数场景串行化后 5 连跑稳定 4/12；371/371；6 道门禁绿 |
| **后续** | `perf/provision-probe-reuse` | 批量 provisioning 复用 repo root，去掉每个 worktree 的重复探测 | `lib/git/worktree.js`、`lib/worktree-manager.js`、`bench/measure-runtime.mjs`、`test/git.test.mjs`、`docs/evidence/live-v25/bench-runtime-provision-probe-reuse.txt` | provision git 12→6（预算 6）；4 adds / 1 state write 不变；429/429；6 道门禁绿 |
| **后续** | `perf/stall-batched-writes` | 一轮 reconcile 的卡死 nudge 审计事件合并为一次状态写 | `lib/orchestrator/stall.js`、`lib/orchestrator.js`、`bench/measure-runtime.mjs`、`test/orchestrator.test.mjs`、`docs/evidence/live-v25/bench-runtime-stall-batched-writes.txt` | `reconcile.stall-writes` 8→1（预算 1）；事件内容与顺序不变；438/438；6 道门禁绿 |

依赖关系：PR-1 先行为其它 PR 提供基线；PR-2 与 PR-3 可并行开发（文件重叠少，但都在 `execution-and-review.js`/`worktree-manager.js`，建议串行合并）；PR-4/PR-5 独立；PR-6 之后由 PR-7 堆叠做证据与文档收尾。

---

## 6. 终态验收标准

1. **验证不重复**：固定夹具（2 items + 1 rework + 2 reviewers）下，`verify` 事件的真跑次数 ≤ 唯一 `(treeSha, command)` 对数；缓存命中数 ≥ 1；失败结果不命中。
2. **关键路径不阻塞**：批准工具响应中不再出现 `git worktree add`；子进程计数 ≤6；下游 worktree 在 `orchestrator.whenIdle()` 后存在。
3. **状态 I/O 可度量**：8-item reconcile pass 的全量 `readState` ≤2；`state.json` 20-item 体积较基线下降 ≥30%。
4. **卡死恢复及时**：假时钟单测证明最坏 ≤60s；真实 run 的 `member/stall-nudge` 事件与成员 inactive 的时间差 ≤ 配置阈值 + 一个调度周期。
5. **工具表面达标**：`measure-payloads --check` 全绿，`tools.lead ≤ 11,800B`；阶段化与回退开关均有单测。
6. **零回归**：`tool-guard-kit`、`dsh-git-graph`、`agent-team-workflow`、payload bench、architecture guard 五道门禁全绿；新增测试 ≥30 条；Node 22/24 CI 全绿。
7. **可回滚**：上表 14 个开关逐一关闭均能回退到 v2.4 行为（至少单测覆盖关键 8 个）。
8. **有真实证据**：`docs/evidence/live-v25/` 提供同任务、同成员的 before/after token 与墙钟对比，注明样本量与波动。

---

## 7. 风险与防御矩阵

| 风险 | 影响 | 触发场景 | 防御 |
|---|---|---|---|
| 验证缓存复用了过期/环境相关结果 | 高 | 测试依赖外部服务、时钟、随机数据 | 仅缓存成功结果且 TTL 默认 30 分钟；key 含 tree SHA + 命令；失败不缓存；`verifyCache: false` 回退；缓存文件损坏 fail-open |
| 批准后下游 worktree 未及时创建 | 中 | `autoOrchestrate: false` 或事件丢失 | `deferWorktreeProvision` 仅在编排器启用时生效；watchdog 兜底；回退同步创建 |
| 批量/并行 provisioning 触发 git 锁竞争 | 中 | 同仓库并发 `worktree add` | 并发默认 2；失败项下一轮重试；保留串行开关 |
| lead 工具裁剪误删后续需要的工具 | 高 | 中途接管 item、发起评审 | 仅裁剪 owner-only 工具；状态变更后 `refreshMemberTools` 补回；`legacyAllTools` / `leadStageToolPruning=false` 双回退 |
| 读缓存看不到外部手工编辑 | 低 | 用户直接改 `state.json` | stat 的 mtime+size 双校验；`stateReadCache: false` 回退；文档注明单写者假设 |
| 紧凑 JSON 影响人工排障 | 低 | 开发者直接看状态文件 | 保留 `report.md` 与 `team_flow_status`；提供 `team_flow_read`；必要时临时用 `jq` |
| 看门狗提前唤醒增加空转 | 低 | 大量 stallTracker 临近截止 | 只对未升级、未进度变化的条目计算最早截止；无 stall 时行为不变；单测锁定 |
| 并发阀门降低独立任务吞吐 | 中 | 用户把 `maxActiveWorkers` 设得过小 | 默认 0（不限）；文档给出建议值 = `maxParallelItems`；监控 `dispatchSuppressed` |

---

## 8. 实施顺序与提醒

1. **PR-1 必须先落地**：没有运行时基线，后续收益无法证明，也容易把抖动当成优化。
2. PR-2、PR-3 是墙钟收益最大的两项，建议优先；PR-4、PR-5 可以在同一迭代并行。
3. 每次分支从最新 `origin/main` 切出；当前工作区的 sandbox 修复分支改动不属于本计划，不要混入。
4. 任何触及 `worktree-manager.js` / `orchestrator.js` 的行为变化，必须同步更新 `docs/DECISIONS.md`（ADR-003/004）与 `AGENTS.md` 的验证命令。
5. 阶段收尾时按全局规则提示 `/compact`，并保留：基线数字、已合入 PR、待办开关。
