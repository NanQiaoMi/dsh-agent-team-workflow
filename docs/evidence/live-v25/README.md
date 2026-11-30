# v2.5 执行效率证据（docs/43 / PR-7）

> 采集日期：2026-11-30  
> 环境：macOS（darwin），Node v22.14.0，本地 SSD，单进程  
> 计划：`docs/43-agent-execution-efficiency-plan.md`  
> 代码基线：`docs/v25-efficiency-evidence`（堆叠在 PR-6 `d36c776` 之上）

## 1. 证据状态

| 证据类型 | 状态 | 文件 |
|---|---|---|
| 结构性 payload bench（真实命令输出） | ✅ 已采集 | [`bench-payloads.txt`](bench-payloads.txt) |
| 结构性 runtime bench（真实命令输出） | ✅ 已采集 | [`bench-runtime.txt`](bench-runtime.txt) |
| provision 计数确定性复核（真实命令输出） | ✅ 已采集 | [`bench-runtime-provision-determinism.txt`](bench-runtime-provision-determinism.txt) |
| provision 探针复用复核（真实命令输出） | ✅ 已采集 | [`bench-runtime-provision-probe-reuse.txt`](bench-runtime-provision-probe-reuse.txt) |
| 卡死 nudge 批量写复核（真实命令输出） | ✅ 已采集 | [`bench-runtime-stall-batched-writes.txt`](bench-runtime-stall-batched-writes.txt) |
| 三包测试与架构门禁 | ✅ 已采集 | [`gates.txt`](gates.txt) |
| 真实 live run 的 token / 墙钟 A/B | ⏳ 待采集 | [`live-run-capture.md`](live-run-capture.md) |

> **不包含虚构的 live run 数据。** 本目录只记录可直接复现的命令输出。
> PR-7 的「同任务、同成员的 before/after token 与墙钟对比」需要在具备 DSH 运行环境、
> 能发起真实模型调用的机器上按 `live-run-capture.md` 采集；采集完成前，该项验收保持未完成。

## 2. 结构性结果摘要

### 2.1 工具与策略体积（`node bench/measure-payloads.mjs --check`）

| 指标 | 实测 | 回归预算 |
|---|---:|---:|
| `tools.lead`（全量 19 工具） | **11,356 B** | ≤11,800 |
| `tools.lead.coordinate`（16 工具） | **9,364 B** | ≤9,800 |
| `tools.lead.planned`（17 工具，待批计划） | **10,036 B** | ≤10,500 |
| `tools.worker` | **6,486 B** | ≤11,000 |
| `tools.reviewer` | **4,092 B** | ≤7,500 |
| `tools.verifier` | **2,066 B** | ≤4,200 |
| `policy.lead` / `worker` / `reviewer` | **2,045 / 1,704 / 1,316 B** | ≤3,200 / 2,200 / 1,800 |

### 2.2 运行时结构指标（`node bench/measure-runtime.mjs --check`）

| 指标 | 实测 | 回归预算 / v2.5 目标 |
|---|---:|---:|
| reconcile 状态读取（5 passes × 8 items） | **5 calls** | ≤10 |
| reconcile stall 写入（8 items） | **8 writes** | ≤12 |
| 首次 nudge 延迟 | **45 s** | ≤60 / 60 |
| provision 状态写（4 items） | **1 write** | ≤2 / 1 |
| provision git 调用（4 items） | **12 calls** | ≤20 / 12 |
| approval 状态读取（2 items） | **1 call** | ≤2 / 1 |
| approval git 调用（2 items） | **17 calls** | ≤28 / 12 |
| verify 真跑（3 stages × 2 相同命令） | **1 run** | ≤1 / 1 |
| verify 缓存命中 | **2 hits** | — / 2 |
| 20-item 热态状态体积 | **314,880 B** | ≤400,000 / 700,000 |
| 20-item 状态读取 / 写入 | **1.4 ms / 4.4 ms** | 仅记录 |

耗时类指标是单次观测，只作信息参考；CI 只对结构性计数与字节数设硬门槛。runtime bench 中由 git shim 计数的耗时另有首次执行扫描成本，已预热后重采，见 §7；本表保留 v2.5 原始采集。

## 3. 与 v2.1 基线的方向性对比

> v2.1 基线见 `docs/42` §0.1（`main` `82e2004`）。两者之间还包含 v2.2–v2.4 的改动，
> 因此以下数字只说明演进方向，不是同一 commit 的严格 A/B。

| 指标 | v2.1 基线 | v2.5 | 变化 |
|---|---:|---:|---:|
| `tools.lead` | 23,724 B | **11,356 B** | **-52.1%** |
| `tools.worker` | 14,376 B | **6,486 B** | **-54.9%** |
| `tools.reviewer` | 8,365 B | **4,092 B** | **-51.1%** |
| `tools.verifier` | 4,477 B | **2,066 B** | **-53.9%** |
| `policy.lead` | 5,604 B | **2,045 B** | **-63.5%** |
| `policy.worker` | 1,644 B | 1,704 B | +3.7%（操作要点从 Schema 移入 Policy） |
| `policy.reviewer` | 1,208 B | 1,316 B | +8.9%（同上） |
| `status.full` | 7,784 B | 8,388 B | +7.8%（新增可靠性/用量字段） |
| 全量测试 | 252/253 | **368/368** | 全绿，+115 条 |
| approval git 子进程（2 items） | 64（PR-3 前） | **17** | -73.4% |
| verify 真跑（3 stages） | 6 | **1** | -83.3% |

测试数量从 252/253 增长到 368/368，其中包含本计划新增的 bench 断言与回归测试。

## 4. 复现

在仓库根目录执行：

```bash
cd packages/tool-guard-kit && node --test test/*.test.mjs
cd packages/dsh-git-graph && node --test test/*.test.mjs
cd packages/agent-team-workflow
node bench/measure-payloads.mjs --check
node bench/measure-runtime.mjs --check
node bench/check-architecture.mjs --check
node --test test/*.test.mjs
```

原始输出见本目录的 `bench-payloads.txt`、`bench-runtime.txt` 与 `gates.txt`。

## 5. 缺口与下一步

1. **真实 live run A/B 未采集**：需要 DSH Host 与真实 provider。采集协议、样本量、
   环境固定项与字段定义见 [`live-run-capture.md`](live-run-capture.md)。
2. **样本量**：建议至少 3 次 before / 3 次 after，报告中位数与 min–max，并注明模型、
   provider、仓库 fixture 与测试命令。
3. **判定标准**：只有同时满足「同任务、同成员配置、同模型、同验证命令」的对照 run
   才可写入本目录；单次 run 或不同任务的数字只能作为观察，不能作为收益结论。

## 6. 后续优化（2026-11-30）

v2.5 合并后，批准路径改为批内复用 repo root / current branch / run-branch HEAD 探针，
`approval.git-calls.2-items` 从 **17** 降到 **12**，runtime bench 预算同步收紧到 12；
其余结构指标不变。详见 `docs/43` §2.1.7 与 ADR-009。本节不覆盖上文的 v2.5 原始采集：
`bench-runtime.txt` 仍保留当时 17 次调用的历史输出。

## 7. Bench 计时修复（2026-11-30）

runtime bench 的 git 计数器通过临时目录里的 `git` shim 记录每次子进程。macOS 对新建可执行脚本的首次执行会做一次系统扫描，实测额外耗时 **2.8–3.1s**；这段成本被计入了 `provision.duration` 与 `approval.duration`，使后续复跑的墙钟数据不可比。

修复：`createGitCounter` 在返回前用一次 `git --version` 预热 shim，随后清空计数日志；调用方的计时块不再包含扫描成本。结构性计数不变，耗时仍只记录、不 gate。

| 指标 | 修复前（受污染单次） | 预热后重采 |
|---|---:|---:|
| `provision.duration.4-items` | 4,872–9,381 ms | **352–656 ms** |
| `approval.duration.2-items` | 5,397–7,850 ms | **467–864 ms** |

原始输出见 [`bench-runtime-warmed.txt`](bench-runtime-warmed.txt)。原 `bench-runtime.txt` 保留为 v2.5 历史采集；`docs/43` §2.1.7 的 940→825ms 是同一噪声下的单次观测，不再作为收益结论。

## 8. 批准上下文探针合并（2026-11-30）

`gitRepoContext` 改为一次 `git rev-parse --show-toplevel --abbrev-ref HEAD` 同时读取 repo root 与当前分支；审批工具路径也复用 `createApprovalMergeContext`，替代完整 `gitStatus` 的三次探测。runtime bench 的 `approval.git-calls.2-items` 从 12 降到 **11**，`approval.state-reads` 保持 **1**。

同时按实测收紧 runtime 预算：reconcile 状态读 10→5、provision 状态写 2→1、provision git 20→12、approval 状态读 2→1、approval git 12→11。

原始输出见 [`bench-runtime-approval-context.txt`](bench-runtime-approval-context.txt)。

## 9. Bench 计数确定性（2026-11-30）

同一提交的 PR #38 CI 上，node 24 报 **4 adds / 12 git calls**，node 22 报 **5 adds / 14 calls**。差额正好是一次 `git worktree add` 重试（`repoRoot` + `add` 共两次子进程）：并发 2 时慢机上发生 worktree 元数据竞态，生产 `provisionWorktrees` 按设计重试一次，node 24 未触发。

该场景 gate 的是每个 item 的子进程数，不是吞吐，因此把计数场景改为 `worktreeProvisionConcurrency: 1`：每 item 调用数不变，计数不再随 runner 时序漂移。本地连续 5 次均为 **4 adds / 12 calls**。原始输出见 [`bench-runtime-provision-determinism.txt`](bench-runtime-provision-determinism.txt)。

## 10. Provision 探针复用（2026-11-30）

`provisionWorktrees` 只需要仓库 root，却先跑了一次完整 `gitStatus`（root、porcelain 摘要、remote 三次探测），随后每个 `git worktree add` 内部又各自探测一次 root。改为一次 `gitRepoContext` 拿 root，并通过 `gitWorktreeAdd` 新增的可选 `root` 入参传给每次 add。

4 个 worktree 的 git 子进程从 **12** 降到 **6**（`1 + 4×1 + 1`），worktree 数量（4）与状态写次数（1）不变。原始输出见 [`bench-runtime-provision-probe-reuse.txt`](bench-runtime-provision-probe-reuse.txt)，决策记录见 ADR-020。

## 11. 卡死 nudge 批量写（2026-11-30）

此前每个卡死 item 的 nudge/escalation 审计事件都会单独 `mutateState`，8 个 item 的一轮 reconcile 产生 8 次状态写。`createStallEventRecorder` 改为在轮内缓存事件，并在派发合并之前由 `flush()` 一次写入；事件内容、顺序与 timestamp 不变，revision 同步逻辑整体后移一次。

`reconcile.stall-writes.8-items` 从 **8** 降到 **1**（预算收紧到 1），状态读取保持 5 次。原始输出见 [`bench-runtime-stall-batched-writes.txt`](bench-runtime-stall-batched-writes.txt)，决策记录见 ADR-022。
