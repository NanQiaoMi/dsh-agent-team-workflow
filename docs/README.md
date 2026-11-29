# dsh-agent-team-workflow 文档索引（`docs/`）

> 本索引梳理 `docs/` 目录下的全部文档，明确区分**当前有效的架构决策、核心协议与最新路线图**和**已完成的历史版本演进记录（v1.0–v1.25）及实机验证证据**，避免新会话误将早期版本计划当作当前待办。  
> 仓库全局入口与本地 CI 门禁命令请优先查阅根目录 [`AGENTS.md`](../AGENTS.md) 与 [`README.md`](../README.md)。

---

## 1. 当前有效：架构决策、协议与最新路线图

| 文档 | 说明 |
| --- | --- |
| [`DECISIONS.md`](DECISIONS.md) | 架构决策记录（ADR）：零外部依赖、Webview 沙箱、Barrel Facade 等核心约束 |
| [`42-reliability-and-efficiency-v2.1-plan.md`](42-reliability-and-efficiency-v2.1-plan.md) | v2.1+ 可靠性与效率深度优化路线图（交付版 v1.1） |
| [`03-architecture.md`](03-architecture.md) | Agent Team 总体架构设计（治理层：SOP、评审状态机、质量门禁、黑板与收敛判定） |
| [`04-workflow-protocol.md`](04-workflow-protocol.md) | 注入式工作流协议正文（SOP / Runbook） |
| [`02-dsh-plugin-api.md`](02-dsh-plugin-api.md) | DSH Host 插件 API 事实手册 |

---

## 2. 历史演进：调研、版本设计与验证记录（按演进阶段）

以下文档记录了从初始调研到 v1.25+ 的各阶段设计、审阅与实机验证事实，作为演进历史保留：

### 2.1 初始调研、基线验证与对抗性审阅（v1.0）
- [`01-research-claude-agent-teams.md`](01-research-claude-agent-teams.md) — Claude / Anthropic Agent Teams 调研
- [`05-verification.md`](05-verification.md) — 初始验证证据
- [`06-review-findings.md`](06-review-findings.md) — 对抗性审阅发现（独立 reviewer 复审版）
- [`07-review-resolution.md`](07-review-resolution.md) — 对抗性审阅处理结果
- [`08-live-run.md`](08-live-run.md) — 重启后首次真实 Live Run 端到端记录

### 2.2 实时看板、对等协作与自治团队（v1.1–v1.3）
- [`09-dashboard-design.md`](09-dashboard-design.md) — 实时监控看板设计
- [`10-dashboard-verification.md`](10-dashboard-verification.md) — 实时看板验证记录
- [`11-dashboard-live-rootcause.md`](11-dashboard-live-rootcause.md) — 看板 live 验证与 View 不出现根因
- [`12-peer-collaboration.md`](12-peer-collaboration.md) — 对等协作层（Peer Collaboration）设计
- [`13-collaboration-live-run.md`](13-collaboration-live-run.md) — 对等协作 live run 记录（workflow v2）
- [`14-member-autonomy.md`](14-member-autonomy.md) — 成员自治与提案活性（workflow v2.2）
- [`15-autonomy-live-run.md`](15-autonomy-live-run.md) — 成员自治 / 提案活性 live run 记录
- [`16-team-autonomy-pr.md`](16-team-autonomy-pr.md) — 团队自建 / PR 标准流程 / 看板降噪（v1.3）
- [`17-autonomy-pr-live-run.md`](17-autonomy-pr-live-run.md) — 自治团队 / 提案活性 live run（v1.3）

### 2.3 对标补齐、Worktree 并行与工具沙箱（v1.4–v1.9）
- [`18-claude-gap-analysis.md`](18-claude-gap-analysis.md) — 正式 Claude Code Agent Teams 对照与差距清单
- [`19-wave1-features.md`](19-wave1-features.md) — v1.4 新增能力契约（Wave 1）
- [`20-v14-live-run.md`](20-v14-live-run.md) — v1.4 live run 验证记录
- [`21-member-transcript.md`](21-member-transcript.md) — 成员 Transcript 视图设计（v1.5）
- [`22-transcript-live.md`](22-transcript-live.md) — 成员 Transcript 视图 live 验证（v1.5）
- [`23-v16-parallel-and-sandbox.md`](23-v16-parallel-and-sandbox.md) — v1.6 真并行 worktree 隔离 + 工作流能力沙箱
- [`24-v16-live.md`](24-v16-live.md) — v1.6 live 验证记录
- [`25-native-tool-sandbox.md`](25-native-tool-sandbox.md) — 原生工具沙箱（v1.7）
- [`26-v17-live.md`](26-v17-live.md) — v1.7 原生工具沙箱 live 验证
- [`27-tool-guard-kit.md`](27-tool-guard-kit.md) — 可复用工具沙箱库 `@local/dsh-tool-guard-kit`（v1.8）
- [`28-v18-live-demo.md`](28-v18-live-demo.md) — v1.8 live 演示记录
- [`29-board-design-v19.md`](29-board-design-v19.md) — 看板视觉重构（v1.9）

### 2.4 自驱动引擎、物理 Worktree 与能效优化（v1.16–v1.25）
- [`31-runtime-scope-guard.md`](31-runtime-scope-guard.md) — 运行时写范围守卫（v1.16.0）
- [`32-autonomous-orchestrator.md`](32-autonomous-orchestrator.md) — 自驱动状态机引擎与看门狗（v1.17.0）
- [`33-worktree-parallel-engine.md`](33-worktree-parallel-engine.md) — 物理 Worktree 自动化隔离体系（v1.18.0）
- [`34-desktop-and-distillation.md`](34-desktop-and-distillation.md) — 桌面集成与模型协议蒸馏（v1.19.0）
- [`35-pipeline-optimizations.md`](35-pipeline-optimizations.md) — 链路深度优化：零空转与极简能效（v1.20.0）
- [`36-autonomous-convergence-and-rework.md`](36-autonomous-convergence-and-rework.md) — 全自动闭环收敛与返工自驱动体系（v1.21.0）
- [`37-dashboard-status-enhancement.md`](37-dashboard-status-enhancement.md) — 全局看板与成员协作状态全景透视（v1.22.0）
- [`38-worktree-sync-and-conflict-healing.md`](38-worktree-sync-and-conflict-healing.md) — 多 Worktree 交叉同步、冲突自愈与升级仲裁（v1.23.0）
- [`39-post-audit-fixes-2026-11-05.md`](39-post-audit-fixes-2026-11-05.md) — 全量功能审计与修复（v1.23.1）
- [`40-cost-efficiency-plan.md`](40-cost-efficiency-plan.md) — 消耗与效率优化计划（v1.24 草案路线图）
- [`41-cost-efficiency-deep-dive.md`](41-cost-efficiency-deep-dive.md) — 消耗与效率深度优化设计与演进计划（v1.25+，Phase 1~3 已落地）

---

## 3. 历史验收证据（`docs/evidence/`）

- [`evidence/live-run/README.md`](evidence/live-run/README.md) · [`evidence/live-run/report.md`](evidence/live-run/report.md) — 初始 Live Run 样本与报告
- [`evidence/live-v14/run1-report.md`](evidence/live-v14/run1-report.md) — v1.4 Live Run 报告与观测 JSON
- `evidence/live-v16/`、`evidence/live-v17/`、`evidence/live-v18/` — 各版本状态快照与隔离验证证据
- `evidence/dashboard/` — 看板 UI 验收截图与 `live-checks.txt`
