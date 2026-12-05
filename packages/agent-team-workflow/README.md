# @local/dsh-agent-team-workflow

一个 **DeepSeek Harness** 插件（bundle），把「注入式标准工作流」叠加在原生 Agent Teams 之上：
计划 → 并行独立执行 → 相互审阅 → 质量门禁 → 收敛。

- **要求 DSH ≥ 0.2.1-rc.2**（Agent Team 已迁移到 subagent 运行时：成员即 Lead 的 subagent，身份/消息/生成/中断走 `ctx.subagents`）；
- 零外部依赖（纯 ESM，只 import `node:*`），可安装为本地链接包；
- 工具与提示段落按 **Agent 作用域**安装，只对 Team 成员生效；
- 运行态落在工作目录 `.agentteam/teams/<teamId>/state.json`（黑板）+ 同目录 `report.md`（报告）；每支 Team 独立目录。

## 它提供了什么

**提示注入**（每个 Team 成员的系统提示，`team:workflow` 段）

- 六阶段协议与角色职责；
- 不变量：写范围纪律、证据优先、独立评审、消息不构成交付、升级而不是停滞、不手改黑板；
- `next_actions` 是权威作业单。

- **实时监控看板（Web 端）**：`lib/dashboard.js`（零 import 聚合）+ `lib/dashboard-route.js` + `client.js`（`conversation.view` 团队看板），包含执行波次图、协作拓扑、事件流、门禁、阶段耗时指标、模型与思考路由面板及详情抽屉（含审阅标准/复杂度元数据）。
- **场景预设（`team_flow_plan { preset }`）**：内置 `fast-fix`、`feature`、`pr-review`、`deep-audit`、`fast-path` 五类工作流预设，自动配置返修预算、思考默认偏向、审阅深度与 DoD 严格度，并允许单工作项显式覆盖。`fast-path` 面向小任务：所有工作项交给一个 worker，主机验证代替同伴审阅。
- **自适应思考与模型路由（`lib/thinking-router.js` + `lib/thinking-plan.js`）**：通过 `agent.model.select()` 在步与步之间（`agent/pre-step`、看板每次提交后、安装时）记录思考档位与可选角色模型，并结合 `ctx.llm.resolveModelInfo` 只选用模型声明过的档位；按成员角色（Lead 规划/仲裁/协调）、工作项复杂度（`complexity` / `thinking_tier`）、返工与审阅深度自动选档。DSH ≥ 0.2.1-rc.2 在 `agent/request` 之前已固定本步模型与档位，因此该瀑布仅用于遥测观测。
- **分级 Review 与 PR 体系（`lib/review-policy.js`）**：按修改文件与 diff 行数自动分级 `light | standard | deep` 并匹配 6 类域 Rubric（`code | security | api | docs | tests | refactor`）；支持并行多审阅者通知与乱序提交、`dod_checks` 校验、`team_flow_git { action: "pr_inspect" }` PR 风险预检与结构化 Markdown PR Review 提交。
- **事件驱动编排与动态补齐**：订阅 `agent/status` 空闲事件，单飞防重入与同成员消息合并，支持 `lazyStaffing` 与 `take_review` / `claim` 等职责变更后的增量工具动态补齐。
- **v2.1 可靠性与效率加固**：Wave 1+ 懒建 Worktree（基于最新 `runBranch` 切出）与汇报范围内安全自动提交；沉默卡死分级轻推（`maxStallNudges`）及超限升级 Lead；合后集成验证门禁（`integrationVerifyCommands`）；计划静态预检（`preflightPlan`）、工具结构化纠偏提示与主机 `hostVerified` 实测快照（支撑 `light` 审阅免重复跑慢测）；`fast-fix` 场景化工具瘦身（`presetToolPruning`）及看板/报告可靠性归因指标。

**19 个模型工具**

| 工具 | 权限 | 作用 |
| --- | --- | --- |
| `team_flow_plan` | Lead | 建 run：分解工作项、校验独立性、创建 backing 任务、算出波次、产出逐字可用的 spawn 简报 |
| `team_flow_status` | 成员 | 读黑板 + 该成员自己的 `next_actions` |
| `team_flow_report` | owner | 结构化交付（文件、命令+退出码、证据、风险、handoff_packet），自动指派评审并通知 |
| `team_flow_review_submit` | 指派 reviewer | verdict + 分级 findings + 审查证据 |
| `team_flow_review_respond` | owner | 逐条回应 finding（fixed/rebut/accepted_risk + 证据），开下一轮或升级 |
| `team_flow_gate` | Lead | 六类门禁检查；通过且 `finalize:true` 时写报告并收敛 |
| `team_flow_escalate` | 成员/Lead | 升级 blocker/冲突/范围变更/仲裁（只记录，不改 item 状态）；Lead 裁决 |
| `team_flow_repair` | Lead | 卡点修复：reopen / reassign / reset_review，必须写 reason |
| `team_flow_item` | 成员 | 自建工作项（自建/开放队列/指派同伴），自动建共享任务，与计划项同走评审与门禁 |
| `team_flow_staff` | Lead | 后续波次/掉队补员：按 item 的 owner/reviewer/开放池 spawn 或 wake，容量保护 ≤8 |
| `team_flow_git` | 成员/Lead | 标准 PR 流程：prepare 分支、commit 指定文件、verify、push、pr（gh 或 manual）、review、merge（门禁后）、worktree 隔离 |
| `team_flow_stop` | Lead/成员 | 优雅关闭：request/accept/reject/interrupt/status（成员可拒绝并说明） |
| `team_flow_plan_approval` | 成员/Lead | plan-first：提交计划、批准/拒绝（autoApprovePlan 可自动批准） |
| `team_flow_talk` | 成员 | 对等频道：向某成员或全队发消息（提问/回答/状态/反对），走原生 sendMessage 直投并写黑板 |
| `team_flow_work` | 成员 | 认领/释放开放队列项、邀请/接受评审、任务交接（offer/accept/decline） |
| `team_flow_decide` | 成员（resolve 仅 Lead） | 提案（DoD/范围/重规划/评审策略）与投票；平票升级，Lead 仲裁 |
| `team_flow_read` | 成员 | 拉取频道、提案、待认领、邀请、交接、未答问题与该 item 线程（含 handoff_packet） |
| `team_dev_lookup` | 成员/Lead | 零 grep 代码库结构速查：清单、模块、脚本命令、标准合同、任务原型模板、导出符号定位 |
| `team_dev_contract` | 成员/Lead | 标准接口合同管理：发布、读取、列表、校验导出符号（支持跨智能体无缝对接） |

**本地开发协助系统与结构库（devkit）**
- 静态结构扫描器：`bin/scan-devkit.mjs`，自动解析 `package.json`、模块入口、导出符号、测试套件与执行脚本，生成 `.agentteam/devkit/manifest.json`；
- 标准结构合同库：`.agentteam/devkit/contracts/*.json`，固化智能体间方法契约与模拟数据；
- 任务原型模板库：内置 5 大高频任务模式（`module_interface`、`core_implementation`、`integration_wiring`、`repro_bugfix`、`refactor_safe`）；
- 跨任务交接包：`team_flow_report` 支持 `handoff_packet`，唤醒后续智能体时自动注入上游合同与入口信息，彻底消除反复搜索与猜测。

**门禁**：报告存在、证据合格（非空命令+整数退出码+evidence）、依赖已批准、评审全批准且批准带 `evidence_checked`、findings 清零、写范围纪律（基于自报）、独立性与升级。

## 安装

```text
plugin_manager(action: "install_bundle", target: "<此目录绝对路径>")
```

`apply` 结果 `application: "applied"` 表示挂载成功；本地链接包首次换成新代码后建议重启一次。
卸载：`plugin_manager(action: "remove_bundle", target: "@local/dsh-agent-team-workflow")`。

## 配置（`cordis.patch.yml` 的 `config`）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `artifactsDir` | `.agentteam` | 黑板目录 |
| `maxReviewRounds` | `2` | 每项评审轮次上限（超限自动升级 Lead） |
| `maxParallelItems` | `4` | 单波次并行项建议上限 |
| `maxActiveWorkers` | `0` | 同时唤醒的 Worker 上限（`0` = 不限；建议设为 `maxParallelItems`），超限 item 保持 READY 待下次派发 |
| `maxItems` | `12` | 单 run 工作项上限 |
| `workerContext` | `fresh` | 成员上下文模式 |
| `injectPolicy` | `true` | 注入协议段 |
| `writeArtifacts` | `true` | 是否落盘 |
| `stateReadCache` | `true` | `state.json` 的 mtime/size 未变时复用内存态，避免重复解析 |
| `routeCaching` | `true` | 看板/成员路由 ETag/304、零拷贝响应复用与只读 devkit 读取 |
| `boardEfficiency` | `true` | 看板快照附带效率数据：关键路径、各阶段耗时、成员忙碌/空闲时间、模型调用、实时 token、P2–P5 生效计数 |
| `richToolPresentation` | `false` | DSH 原生 `presentCall`/`presentResult` 单行卡片（opt-in，待真机桌面探针） |
| `strictScopes` | `false` | 越界写是否判门禁失败 |
| `strictContracts` | `false` | handoff 契约不匹配是否判门禁失败 |
| `allowScopeOverlap` | `false` | 允许同波次写范围重叠（warning） |
| `autoNotify` | `true` | 自动通知评审/作者 |
| `requireReviewEvidence` | `true` | 批准型评审必须声明 `evidence_checked`，否则拒绝/门禁失败 |
| `nitTolerance` | `true` | 纯挑刺评审禁止打回（强制转为 approve_with_nits 避免无谓返工） |
| `archiveApprovedItems` | `false` (`true` in patch) | 已批准工作项详细证据沉降至冷存储，减小热态体积 |
| `eventDrivenOrchestrator` | `true` | 订阅 `agent/status` 空闲事件触发零延迟编排（配自适应 watchdog） |
| `lazyStaffing` | `false` (`true` in patch) | 按需派发后续波次 worker 与待审阅 reviewer |
| `thinkingRouting` | `auto` | 思考档位路由模式：`auto \| role \| off` |
| `thinkingDefaultBias` | `low` | 无 `medium` 档位模型（如 DeepSeek）的默认实现语义偏向：`low \| high` |
| `leadDowngradeAfterPlan` | `true` | Lead 仅在尚无运行计划时按 `high` 规划；`team_flow_plan` 建好计划后即按 `low` 协调（仲裁、合并冲突仍升到 `high`） |
| `fastPath` | `false` | 单 worker 快速路径：`team_flow_plan` 把所有工作项交给同一个 worker，不安排审阅者，主机验证通过才批准（需配置 `gitVerifyCommands`）；也可用 `preset: "fast-path"` 按次开启 |
| `parallelReviews` | `true` | 向多审阅者并行派发并允许乱序独立提交审阅 |
| `defaultReviewDepth` | `auto` | 默认审阅深度：`auto \| light \| standard \| deep` |
| `strictReviewRubric` | `false` | 开启后 `deep` 深度批准必须携带显式 `dod_checks` |
| `reviewReuseHostVerify` | `true` | `standard` 评审在快照 SHA 与当前 HEAD 一致且覆盖全部验证命令时提示可复用主机快照（仍须抽样检查） |
| `earlyDownstreamStart` | `true` | 未批准的上游均已进入评审且主机验证通过时，下游提前开工（Worktree 合入上游分支）；下游仍须等上游批准后才能报告。未配置验证命令时不生效（ADR-048） |
| `autoApproveLowRisk` | `true` | 首次报告被自动判为 `light`、不涉及高风险文件且主机验证通过时直接批准，跳过同伴评审。未配置验证命令时不生效（ADR-048） |
| `reviewerFanout` | `2` | 规划时把同一波次里同一审阅者的多个工作项分给最多 N 个审阅者（`1` 表示不分流，范围 1–4；ADR-048 起默认 2） |
| `autoWorktree` | `true` | 隔离开启时为已规划/新建工作项自动创建 Worktree |
| `lazyWorktreeProvision` | `true` | 仅预建已解锁波次 Worktree，Wave 1+ 等上游合入后按最新 `runBranch` 懒创建 |
| `deferWorktreeProvision` | `true` | 新解锁的 Worktree 交由编排器在派发时批量创建，而非审批时同步创建 |
| `worktreeProvisionConcurrency` | `2` | 批量创建 Worktree 的并发上限 |
| `autoCommitOnReport` | `true` | 汇报时检测范围内未提交改动并安全自动提交（越界改动拦截报错） |
| `autoPresyncWorktree` | `true` | 已批准 Worktree 合并前自动无冲突预同步最新 `runBranch` |
| `autoMergeWorktree` | `true` | 批准后将工作项 Worktree 分支 squash 合入 `runBranch` |
| `autoCleanupWorktrees` | `true` | 收尾时自动清理临时 Worktree |
| `maxStallNudges` | `2` | 同一 `rev` 沉默无进展成员的最大自动轻推次数（`0` 关闭），超限升级 Lead |
| `stallNudgeDelaySeconds` | `45` | 唤醒或上次轻推后判定成员停滞的最小等待秒数 |
| `integrationVerifyCommands` | `[]` | 全量合入 `runBranch` 后、Finalize 前必须通过的集成验证命令列表 |
| `hostVerifyOnReport` | `true` | 汇报时由主机实测 `gitVerifyCommands` 并生成绑定 SHA 的 `hostVerified` 快照 |
| `gitEnabled` | `false` | 是否启用 branch/commit/verify/push/PR/merge 工作流工具 |
| `gitBaseBranch` | `main` | 分支与 PR 的基线分支 |
| `gitRemote` | `origin` | 推送远端 |
| `gitBranchPrefix` | `agentteam/` | 工作项分支前缀 |
| `gitRequireVerify` | `false` | 门禁是否要求工作项先通过 git verify |
| `verifyCache` | `true` | 以 (tree SHA, command, cwd) 为键复用验证结果 |
| `verifyCacheTtlSeconds` | `1800` | 成功验证结果的可复用时长 |
| `verifyFailureTtlSeconds` | `60` | 失败验证结果的可复用时长（短缓存，避免掩盖修复） |
| `verifyCacheMaxEntries` | `200` | 单次运行验证缓存条目上限 |
| `hostVerifyTimeoutSeconds` | `600` | 单条 host verify 命令超时 |
| `integrationVerifyTimeoutSeconds` | `900` | 单条合入后集成验证命令超时 |
| `verifyCommandConcurrency` | `1` | 并行验证命令数（`1` 保持旧行为） |
| `presetToolPruning` | `true` | 在 `fast-fix` 等轻量预设下按协作活跃度裁剪冗余工具 Schema |
| `toolSurfaceStrategy` | `stable` | 工具面策略：`stable` 一次注册角色全量矩阵（运行中零变更，提示前缀稳定）；`dynamic` 保留阶段裁剪；`defer` 把暂不需要的工具标记 `deferLoading`（实验性，待实测） |
| `compactToolHistory` | `true` | 只读工具结果超过 8000 字符或同 `rev` 重复调用时，在生成时替换为紧凑摘要（不改写历史前缀） |
| `suppressNoOpWakeups` | `true` | 批准某成员的最后一项且其无其他待办/待审时，只写看板与事件流，不再发消息唤醒空转一轮 |
| `autoConcludeTerminalTools` | `false` | 汇报/评审成功且无其他待办时调用 `exec.concludeTurn()` 结束本轮（Probe-5 仅 host 侧验证，保持 opt-in） |
| `leadQuiescence` | `true` | 编排器自动派发时（`autoOrchestrate` 开启）引导 Lead 结束本轮而不是轮询 `wait_agent`/`team_flow_status`；自动派人全部成功后不再要求手动派人并结束 Lead 本轮；收尾后结束 Lead 本轮，已收尾的 run 再调 gate 不会被改写。关闭则恢复轮询式引导 |
| `briefContextDigest` | `true` | 派发 worker 时在简报中附上只读工作区速查图（≤12 个范围内文件、测试命令、devkit 模块，≤700 字符） |
| `structuredFailureDiagnostics` | `true` | 验证/合并失败时在相同字符预算内保留关键报错行（断言、堆栈、冲突标记），而不是只留尾部 |
| `orphanWorktreeGc` | `true` | 规划替换或收尾时清理目录已消失的 worktree 注册与超过 1 小时的 `.agentteam` 临时文件 |
| `eventDetailMaxChars` | `800` | 单条审计事件 detail 的最大字符数 |
| `boardPollMs` | `1200` | 看板基础轮询间隔（无变化时客户端退避） |
| `legacyAllTools` | `false` | 兼容模式：向所有成员注册全部工具，忽略角色裁剪 |
| `roleToolScoping` | `true` | 按角色过滤注册工具，降低 Schema 体积 |
| `leadStageToolPruning` | `true` | 按当前 run 状态裁剪 Lead 暂时用不到的工具 |
| `preReportCheck` | `true` | 汇报前预检：命令非零退出码快速失败 |
| `customWorkflows` | `false` | 自定义流程模板：开启后 `team_flow_plan` 可传 `workflow: "<模板名>"`，把每个条目按模板的阶段展开；不传时行为不变 |
| `workflowEditor` | `false` | 看板流程编辑器：开启后，只有 Lead 会话能在「流程库」里新建 / 复制 / 编辑 / 删除项目模板（写入 `<artifacts>/workflows/`）；钩子命令和验证命令永远不能在看板里编辑 |
| `runHistory` | `true` | 跨运行历史：每次运行结束（收尾或被替换）往 `<artifacts>/history.jsonl` 追加一行摘要（满 200 行轮转到 `history.1.jsonl`），看板「历史」面板显示趋势和两次运行对比；关闭后不再记录，已有记录仍可查看 |
| `workflows` | `{}` | 配置级流程模板 `{ 名字: { description?, settings?, stages: [...] } }`；项目内 `.agentteam/workflows/<名字>.json` 优先 |

### 自定义流程模板（ADR-033）

默认仍由 Lead 自己拆任务。只有用户明确指定流程时，Lead 才在 `team_flow_plan` 里传 `workflow`。每个条目会展开成"每个阶段一个条目"（id 为 `<条目>.<阶段>`），阶段之间用依赖串起来；下游条目的第一个阶段要等上游条目的最后一个阶段。

```json
{
  "description": "设计 → 实现 → 主机验证",
  "settings": { "maxReviewRounds": 1 },
  "stages": [
    { "id": "design", "title": "设计", "role": "architect", "gate": "human", "read_only": true, "instructions": "在报告里写设计说明" },
    { "id": "implement", "title": "实现", "gate": "peer-review" },
    { "id": "verify", "title": "验证", "role": "verifier", "gate": "host-verify", "read_only": true }
  ]
}
```

| 阶段字段 | 说明 |
|---|---|
| `id` | 小写短横线，最长 16 个字符 |
| `gate` | `peer-review`（同伴审查，默认）/ `host-verify`（主机验证通过才批准，需配置 `gitVerifyCommands`）/ `human`（由 Lead 确认）/ `none`（报告即批准） |
| `role` | 默认 `implementer`（沿用条目的负责人）；其他角色由同名成员负责，也可用 `owner` 指定 |
| `reviewers` | `peer-review` 阶段的审查者，不填则沿用条目的审查者 |
| `depends_on` | 依赖的阶段，不填则依赖上一个阶段 |
| `read_only` | 不分配写入范围 |
| `review_depth` / `complexity` | 覆盖条目的审查深度 / 复杂度 |
| `instructions` / `definition_of_done` | 写进该阶段 worker 简报的说明 / 追加的完成标准 |

`settings` 只能覆盖 `maxReviewRounds`、`defaultReviewDepth`、`thinkingDefaultBias`、`strictReviewRubric`、`parallelReviews`。模板不能包含钩子或验证命令；最多 8 个阶段，不支持条件分支（失败走现有的打回/返工）。运行开始时模板冻结进 `state.workflow`，运行中改模板不影响正在进行的运行。

看板上的「流程」面板（ADR-035）显示本次运行所用模板的流程图和各阶段进度（每个条目一行，每格一个阶段）；点「查看流程库」会读取一次可用模板（项目文件 + 配置，无效模板列出原因）和 5 个内置预设，不轮询。

打开 `workflowEditor` 后（ADR-036），Lead 会话的流程库里可以新建模板、复制任意模板、编辑或删除项目模板：增删阶段、上移/下移、设置角色 / 门禁 / 审查深度 / 只读 / 依赖 / 阶段说明，边改边校验并预览流程图。保存时服务端只接受模板字段，再用规划时的规则校验一遍，原子写入；文件在别处被改过时保存或删除会被拒绝并提示刷新。删除需要点两次确认。

### 跨运行历史（ADR-037）

每次运行结束时，插件往 `<artifacts>/history.jsonl` 追加一行摘要。运行收尾，或被 `team_flow_plan { replace: true }` 替换，都算结束。摘要包括：耗时和六段拆分、关键路径、条目数、返工轮次、首轮通过率、token 和模型调用次数，以及目标前 120 字。条目、事件和提示词都不会存进去。文件满 200 行时轮转到 `history.1.jsonl`（只保留一份）。

看板「历史」面板在打开或刷新时读取一次，不随轮询。面板里有：
- 最近 30 次运行的趋势柱状图，可以切换耗时 / token / 返工 / 首轮通过率；
- 运行列表；
- 任选两次运行逐项对比。

token 采集漏了成员时，标「不完整」，不参与打分。

P6 等实测结果用命令行导入，看板本身不写历史：

```bash
node bin/import-history.mjs --label arm-b ./p6-runs/arm-b --into ./.agentteam
```

脚本会递归查找 `state.json`，同一组名下已导入的运行会跳过，所以可以重复执行；加 `--dry-run` 只预览不写入。

无 `Config` 导出（避免 schemastery 依赖）；配置在 `resolveSettings` 中收敛并夹紧范围，生效值回显在 `team_flow_status.settings`。

## 目录

```
index.js            Cordis 插件入口（inject / apply / per-Agent 安装、按 toolSurfaceStrategy 维护工具面）
lib/config.js       配置解析、默认值与场景预设（fast-fix / feature / pr-review / deep-audit / fast-path）
lib/store.js        黑板持久化：原子写 + 进程内锁 + 路径解析
lib/roster.js       Team 花名册端口：基于 ctx.subagents 的身份 / 成员 / 消息 / 生成 / 中断
lib/workflow.js     纯状态机：计划校验、版本绑定、并行返修轮、门禁、next_actions
lib/protocol.js     注入文本：按角色协议、worker/reviewer 简报、Rubric 通知、最终报告
lib/thinking-router.js  agent.model.select() 思考档位/模型选择记录、能力探测缓存与路由遥测
lib/thinking-plan.js    纯函数：角色 × 阶段 × 复杂度 → 档位 + 可选角色模型
lib/review-policy.js    Diff 风险分级器、6 类 Rubric 清单、DoD 校验与 PR Review Markdown 格式化
lib/orchestrator.js     事件驱动编排器、同成员摘要合并与自适应 watchdog（策略循环）
lib/orchestrator/       单次编排内部件：notifications / stall / dispatch / convergence / scheduler
lib/git.js              安全 Git / Worktree / PR 检查（gitPrInspect）原语的 barrel facade
lib/git/                Git 子模块：core（共享辅助）/ repo / pr / worktree
lib/tools.js            19 个工具定义聚合入口（按领域拆分为 lib/tools/*.js）
lib/tools/              工具领域子模块（shared / plan-tools / gate-and-repair-tools / staff-and-stop-tools / execution-and-review / escalate-tool / git / collab / devkit）
lib/tool-matrix.js      基于角色与职责的工具装配矩阵
lib/telemetry.js        细粒度 Token 消耗归因度量与分角色占比统计
client.js               Web 端看板（conversation.view，纯 JS 动态模块，只 require('react')）
lib/dashboard.js        看板聚合（零 import 纯函数）：waves/状态归一化/阶段耗时/思考路由
lib/dashboard-route.js  GET /api/agent-team-workflow.snapshot（Connection 认证 Fetch 路由）
```

## 验证

```bash
NODE=~/.dsh/dsh-runtimes/dsh-plugin-desktop-primary-runtime/dependencies/node/bin/node
"$NODE" --test test/engine.test.mjs test/tools.integration.test.mjs test/plugin.test.mjs
```

449 个用例：计划校验与波次、批准绑定报告版本、累计返修预算与 nits 早停、多 reviewer、门禁六类、override/waived 与 finalize 参数回显、卡点修复、双重角色只 spawn 一次、Team 隔离、内存模式、工具权限、提示注入与拆除、真实 JSON Schema 校验；对等协作（认领/释放、评审邀请与接受、交接、提案投票与平票仲裁、阻断提案、频道与摘要、v1 板升级）；看板快照 v2（协作块/截断/防御降级）、路由状态码与降级、客户端模块契约与 v1/v2 快照渲染。

## 真机 A/B 验收

结构 bench（`bench/measure-*.mjs`）只证明代码路径的结构开销，不代表真机收益（ADR-008）。真实 DSH 运行的前后对比：

```bash
node bench/summarize-ab-runs.mjs \
  --before ../../docs/evidence/live-v26/before \
  --after ../../docs/evidence/live-v26/after \
  --out ../../docs/evidence/live-v26/ab-summary.md
```

脚本递归读取两侧 `state.json`，按中位数 / min–max 输出总 Token、KV-Cache 命中率、墙钟耗时、首轮通过率、卡死轻推次数、返修轮次与验证缓存命中率；未记录的指标显示 `n/a`，绝不补零。采集与目录约定见 `docs/evidence/live-v26/README.md`。

## 真实运行记录

2026-11-01 重启后在空目录跑通一次完整 live run（4 成员 / 2 并行项 / 约 5 分钟，含一次升级仲裁与两轮独立评审），
记录见仓库 `docs/08-live-run.md`，原始工件在 `docs/evidence/live-run/`。

## 边界

- 无法在运行时强制只读角色、无法用 hooks 阻断原生 `complete`、无 token 计量：这些能力本包不做伪称，只用「角色约定 + 门禁检查 + 报告审计」替代。
- 黑板是唯一真源；手改 `state.json` 会导致状态机不一致。
- 详细协议见仓库 `docs/03-architecture.md`、`docs/04-workflow-protocol.md`。
