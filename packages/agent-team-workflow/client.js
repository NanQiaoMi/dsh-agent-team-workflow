window.__ModuleLoader__.load({
  id: '@local/dsh-agent-team-workflow',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this plugin; also the View tab's copy seat. */
    const NS = 'agent-team-workflow'
    /** Authenticated Connection Fetch route served by the Host half (docs/09 §2). */
    const SNAPSHOT_PATH = '/api/agent-team-workflow.snapshot'
    /** Member panel route (docs/19 §5): GET member view, POST a message. */
    const MEMBER_PATH = '/api/agent-team-workflow.member'
    /** Read-only workflow catalogue route (docs/44 W3): fetched when the library opens. */
    const WORKFLOWS_PATH = '/api/agent-team-workflow.workflows'
    /** Read-only cross-run history route (docs/44 B3): fetched when the history view opens. */
    const HISTORY_PATH = '/api/agent-team-workflow.history'
    /** Runs drawn in the history trend and listed below it. */
    const HISTORY_SHOWN = 30
    /** Template groups listed in the history view (most runs first). */
    const HISTORY_MAX_GROUPS = 12
    /** Group key of runs planned without a template or preset. */
    const HISTORY_AUTO_GROUP = 'auto'
    /** Board refresh cadence; a hidden document skips every tick. */
    const POLL_MS = 1200
    /** Recent events shown by the event stream panel. */
    const EVENTS_LIMIT = 30
    /** Snapshot caps mirrored from the Host contract (defensive; the Host caps too). */
    const MAX_MEMBERS = 16
    const MAX_ITEMS = 64
    const MAX_RECORDS = 12
    /** Peer-collaboration caps mirrored from the Host contract (docs/12 §5). */
    const CHANNEL_LIMIT = 60
    const PROPOSAL_LIMIT = 32
    /** Peer↔peer links drawn by the topology (docs/16 §3 noise budget). */
    const PEER_EDGE_LIMIT = 8
    /** Channel bodies clamp to four lines; longer ones get an expand toggle. */
    const CHANNEL_CLAMP_LINES = 4
    /** Visual cells per channel line (CJK counts double), used without layout. */
    const CHANNEL_LINE_CELLS = 84

    // ---------------------------------------------------------------------
    // Copy (zh is the key-set source of truth; the contract test enforces parity)
    // ---------------------------------------------------------------------

    const zh = {
      'view.label': '团队看板',
      'board.title': 'Agent Team 实时看板',
      'header.run': '运行 {id}',
      'header.noRun': '当前会话还没有 run',
      'header.progress': '已批准 {done}/{total}',
      'header.updated': '更新于 {when}',
      'header.never': '尚未刷新',
      'header.refresh': '刷新',
      'header.pause': '暂停',
      'header.resume': '继续',
      'header.devkit': '架构与契约',
      'header.devkitTooltip': '查看工程架构模块与标准接口契约',
      'card.contractTitle': '标准契约: {id} (入口: {entry})',
      'drawer.handoffPacket': '下游交付契约包',
      'drawer.contractId': '契约标识',
      'drawer.contractEntry': '入口文件',
      'drawer.contractExports': '导出符号',
      'drawer.contractNotes': '交付说明',
      'drawer.contractValidation': '契约校验',
      'drawer.contractValid': '满足契约',
      'drawer.contractInvalid': '缺失导出: {missing}',
      'devkit.title': '工程架构与标准接口契约',
      'devkit.close': '关闭',
      'devkit.tabContracts': '标准契约 ({n})',
      'devkit.tabModules': '代码模块 ({n})',
      'devkit.tabHandoffs': '交接流转 ({n})',
      'devkit.noContracts': '尚未注册接口契约文件 (.agentteam/devkit/contracts/*.json)',
      'devkit.noModules': '未扫描到模块清单 (.agentteam/devkit/manifest.json)',
      'devkit.noHandoffs': '暂无包含交接契约包的工作项',
      'devkit.runtime': '运行时',
      'devkit.testRunner': '测试套件',
      'devkit.entry': '入口',
      'devkit.exports': '导出方法',
      'devkit.methods': '接口规范',
      'devkit.deliveringItems': '交付任务',
      'devkit.file': '契约文件',
      'header.members': '参与者 {n}',
      'stat.approved': '已批准',
      'stat.members': '参与者',
      'stat.open': '待处理',
      'stat.active': '活跃',
      'header.offline': '离线，显示上一次成功的数据',
      'header.paused': '轮询已暂停',
      'phase.planned': '已计划',
      'phase.reviewing': '评审中',
      'phase.converged': '已收敛',
      'phase.finalized': '已收尾',
      'phase.aborted': '已中止',
      'phase.unknown': '未知阶段',
      'status.pending': '待执行',
      'status.running': '执行中',
      'status.in_review': '评审中',
      'status.changes_requested': '待修改',
      'status.approved': '已批准',
      'status.escalated': '已升级',
      'status.unknown': '未知状态',
      'member.status.running': '运行中',
      'member.status.inactive': '空闲',
      'member.status.provisioning': '初始化中',
      'member.status.failed': '失败',
      'member.context.fresh': 'fresh',
      'member.context.fork': 'fork',
      'flow.title': '执行流程图',
      'flow.hint': '点击卡片查看 DoD、报告与评审记录',
      'flow.zoomGroup': '流程图缩放',
      'flow.zoomIn': '放大',
      'flow.zoomOut': '缩小',
      'flow.zoomFit': '适应宽度',
      'flow.zoomReset': '重置为 100%',
      'flow.dependencies': '依赖链',
      'flow.reviews': '评审关系',
      'flow.dependsOn': '依赖',
      'flow.unlocks': '解锁',
      'flow.wave': '第 {n} 波',
      'flow.waveUnknown': '未分层',
      'flow.owner': '执行者 {name}',
      'flow.round': '评审 {submitted}/{max}',
      'flow.empty': '还没有工作项',
      'topology.title': '协作拓扑',
      'topology.lead': 'Lead',
      'topology.members': '成员',
      'topology.items': '工作项',
      'topology.empty': '还没有成员或工作项',
      'topology.leadEdge': 'Lead → 成员',
      'topology.ownsEdge': '成员 → 工作项',
      'topology.reviewsEdge': '评审 → 被审项',
      'topology.zoneMembers': '成员',
      'topology.zoneItems': '工作项 · 按负责人对齐',
      'topology.groupedHint': '同一负责人的工作项同列，连线不会乱穿',
      'topology.peerStrip': '同伴消息',
      'topology.reviewNote': '工作项角标 = 评审人',
      'topology.reviewRelations': '评审关系',
      'topology.active': '活跃 {n}',
      'topology.reviewedBy': '评 {names}',
      'topology.noItems': '暂无负责项',
      'events.title': '事件流',
      'events.count': '最近 {n} 条',
      'events.empty': '还没有事件',
      'events.filter.all': '全部',
      'events.filter.review': '评审',
      'events.filter.escalation': '升级',
      'events.filter.repair': '修复',
      'events.filter.report': '交付',
      'events.actor': '由 {name}',
      'time.secondsAgo': '{n} 秒前',
      'time.minutesAgo': '{n} 分钟前',
      'time.secondsLeft': '{n} 秒后',
      'time.minutesLeft': '{n} 分钟后',
      'time.hoursLeft': '{n} 小时后',
      'gate.title': '门禁',
      'gate.none': '未评估：Lead 还没有运行 team_flow_gate',
      'gate.pass': '通过',
      'gate.fail': '未通过',
      'gate.overridden': '已覆盖',
      'gate.waived': '豁免 {n}',
      'gate.failures': '失败',
      'gate.warnings': '警告',
      'gate.teamFailures': '团队级失败',
      'gate.blockingEscalations': '阻塞升级',
      'gate.reportPath': '报告路径',
      'gate.statePath': '黑板路径',
      'gate.noReportPath': '尚未生成报告文件',
      'gate.copy': '复制',
      'gate.copied': '已复制',
      'gate.evaluatedAt': '评估于 {when}',
      'escalations.title': '升级',
      'escalations.empty': '没有升级记录',
      'escalations.blocking': '阻塞',
      'escalations.resolved': '已解决',
      'escalations.unresolved': '未解决',
      'escalations.resolution': '裁决',
      'escalations.by': '由 {name}',
      'escalations.item': '关联 {id}',
      'escalations.kind.blocker': '阻塞',
      'escalations.kind.conflict': '需求冲突',
      'escalations.kind.scope_change': '范围变更',
      'escalations.kind.decision': '待决策',
      'escalations.kind.arbitration': '仲裁',
      'escalations.kind.unknown': '其他',
      'empty.title': '看板为空',
      'empty.hint': '让 Lead 运行 team_flow_plan 建立 run；看板每 1.2 秒自动刷新。',
      'empty.boardMissing': '还没有找到黑板文件，run 建立后会自动出现在这里。',
      'empty.teamTitle': '当前团队成员',
      'diagnostics.title': '数据提示',
      'error.title': '看板渲染失败',
      'error.hint': '数据可能不完整，请刷新或稍后重试。',
      'error.retry': '重试',
      'error.noSession': '缺少会话标识，无法加载看板。',
      'error.boundary': '看板组件崩溃，已隐藏内容。',
      'drawer.title': '工作项详情',
      'drawer.close': '关闭',
      'drawer.subject': '标题',
      'drawer.owner': '执行者',
      'drawer.role': '角色',
      'drawer.status': '状态',
      'drawer.wave': '波次',
      'drawer.reviewers': '评审人',
      'drawer.writeScopes': '写范围',
      'drawer.blockedBy': '依赖',
      'drawer.dod': '完成定义（DoD）',
      'drawer.report': '交付报告',
      'drawer.noReport': '还没有提交报告',
      'drawer.files': '变更文件',
      'drawer.commands': '验证命令',
      'drawer.exitCode': '退出码',
      'drawer.evidence': '证据',
      'drawer.risks': '风险',
      'drawer.openQuestions': '未决问题',
      'drawer.deviation': '偏差说明',
      'drawer.submittedAt': '提交于 {when}',
      'drawer.reviews': '评审记录',
      'drawer.rounds': '已交 {submitted} 轮 / 重做 {rework} / 上限 {max}',
      'drawer.pendingReviewer': '待评审：{name}',
      'drawer.verdict': '结论',
      'drawer.summary': '摘要',
      'drawer.findings': '发现',
      'drawer.noFindings': '没有发现',
      'drawer.finding': '发现 {id}',
      'drawer.severity': '级别',
      'drawer.resolution': '处置',
      'drawer.resolution.accepted_by_reviewer': '已由评审确认',
      'drawer.resolution.fixed': '已修复',
      'drawer.resolution.rebut': '已反驳',
      'drawer.resolution.accepted_risk': '接受风险',
      'drawer.repairLog': '卡点修复记录',
      'drawer.noRepairLog': '没有修复记录',
      'drawer.repair.at': '时间',
      'drawer.repair.action': '动作',
      'drawer.repair.reason': '原因',
      'drawer.repair.owner': '负责人',
      'drawer.override': '判定覆盖',
      'drawer.task': '任务 {id}@{revision}',
      'drawer.noTask': '没有关联任务',
      'drawer.none': '无',
      'common.none': '无',
      'common.unknown': '未知',
      'channel.title': '协作频道',
      'channel.count': '最近 {n} 条',
      'channel.empty': '暂无协作消息',
      'channel.expand': '展开',
      'channel.collapse': '收起',
      'channel.replyTo': '回复 {id}',
      'channel.filter.all': '全部',
      'channel.filter.question': '提问',
      'channel.filter.answer': '回答',
      'channel.filter.proposal': '提案',
      'channel.filter.handoff': '交接',
      'channel.filter.status': '状态',
      'channel.kind.note': '备注',
      'channel.kind.question': '提问',
      'channel.kind.answer': '回答',
      'channel.kind.proposal': '提案',
      'channel.kind.objection': '反对',
      'channel.kind.handoff': '交接',
      'channel.kind.ack': '收到',
      'channel.kind.status': '状态',
      'channel.kind.unknown': '消息',
      'proposal.title': '提案与投票',
      'proposal.count': '{n} 条',
      'proposal.empty': '暂无提案',
      'proposal.by': '由 {name} 发起',
      'proposal.blocking': '阻断',
      'proposal.affected': '受影响 {affected} 人 · 已投 {total} 票',
      'proposal.resolution': '裁决',
      'proposal.noVotes': '还没有人投票',
      'proposal.deadline': '截止 {when}',
      'proposal.deadlineExpired': '已截止（{when}）',
      'proposal.autoResolved': '超时自动裁决',
      'proposal.overdue': '已截止·待裁决',
      'proposal.quorum': '法定 {n}',
      'proposal.vote.yes': '同意',
      'proposal.vote.no': '反对',
      'proposal.vote.abstain': '弃权',
      'proposal.kind.dod': '完成定义',
      'proposal.kind.scope': '范围',
      'proposal.kind.replan': '重规划',
      'proposal.kind.review_policy': '评审策略',
      'proposal.kind.handoff': '交接',
      'proposal.kind.unknown': '议题',
      'proposal.status.open': '进行中',
      'proposal.status.accepted': '已通过',
      'proposal.status.rejected': '已否决',
      'proposal.status.withdrawn': '已撤回',
      'proposal.status.escalated': '已升级',
      'proposal.status.unknown': '未知',
      'collab.fromTo': '{from} → {to}',
      'collab.team': '全队',
      'topology.peerEdge': '同伴 ↔ 同伴',
      'flow.claimed': '认领 {name}',
      'flow.openAssignment': '待认领',
      'flow.openQueue': '待认领队列',
      'flow.proposalsOpen': '提案中 {n}',
      'flow.memberItem': '自建',
      'flow.createdBy': '自建者 {name}',
      'drawer.assignment': '分派方式',
      'drawer.assignment.lead': 'Lead 指派',
      'drawer.assignment.open': '开放队列',
      'drawer.claim': '认领',
      'drawer.collab': '协作记录',
      'drawer.noCollab': '暂无协作记录',
      'drawer.thread': '讨论串',
      'drawer.reviewRequests': '评审邀请',
      'drawer.review.openInvite': '开放邀请',
      'drawer.review.status.open': '待回应',
      'drawer.review.status.accepted': '已接受',
      'drawer.review.status.declined': '已拒绝',
      'drawer.handoffs': '任务交接',
      'drawer.handoff.reason': '原因',
      'drawer.handoff.status.offered': '待回应',
      'drawer.handoff.status.accepted': '已接受',
      'drawer.handoff.status.declined': '已拒绝',
      'drawer.relatedProposals': '相关提案',
      'drawer.origin': '来源',
      'drawer.originPlan': '计划',
      'topology.idle': '空闲 {n} 人',
      'topology.idleNames': '空闲成员：{names}',
      'git.title': 'Git / PR',
      'git.branch': '分支 {branch}',
      'git.branchLabel': '分支',
      'git.base': '基线分支',
      'git.sha': '提交',
      'git.remote': '远程',
      'git.pushState': '推送',
      'git.pushed': '已推送',
      'git.notPushed': '未推送',
      'git.verifyState': '验证',
      'git.verifyOk': '已验证',
      'git.verifyFail': '验证失败',
      'git.verifyMissing': '未验证',
      'git.pr': 'PR #{number}',
      'git.prUnknown': 'PR',
      'git.prManual': 'PR（手动）',
      'git.merged': '已合并',
      'git.mergedAt': '合并时间',
      'git.prReview': 'PR 评审',
      'member.title': '成员',
      'member.close': '关闭',
      'member.loading': '加载中…',
      'member.unknown': '未知成员',
      'member.fetchError': '成员详情加载失败',
      'member.status': '状态',
      'member.role': '角色',
      'member.context': '上下文',
      'member.items': '当前工作项',
      'member.noItems': '暂无当前工作项',
      'member.activity': '最近活动',
      'member.noActivity': '暂无活动',
      'member.channel': '相关频道',
      'member.noChannel': '暂无相关消息',
      'member.roleDefinition': '角色定义',
      'member.noRoleDefinition': '无角色定义',
      'member.provider': '提供方',
      'member.prompt': '提示词',
      'member.plan': '计划',
      'member.noPlan': '无计划',
      'member.stopState': '停止状态',
      'member.noStop': '无停止请求',
      'member.message': '消息',
      'member.messagePlaceholder': '输入要发送给该成员的消息…',
      'member.send': '发消息',
      'member.sending': '发送中…',
      'member.sent': '已发送',
      'member.error': '发送失败：{message}',
      'member.emptyMessage': '消息不能为空',
      'member.stop.pending': '待回应',
      'member.stop.accepted': '已接受',
      'member.stop.rejected': '已拒绝',
      'member.stop.interrupted': '已中断',
      'plan.title': '计划',
      'plan.status': '状态',
      'plan.pending': '计划待批',
      'plan.approved': '计划已批',
      'plan.rejected': '计划被拒',
      'plan.steps': '步骤',
      'plan.files': '文件',
      'plan.risks': '风险',
      'plan.decidedBy': '决定人',
      'plan.reason': '理由',
      'member.transcript': '对话',
      'member.transcriptEmpty': '暂无对话记录',
      'member.transcriptUnavailable': '该 Host 未暴露会话日志',
      'member.transcriptTruncated': '仅显示最近 {n} 条',
      'member.role.user': '用户',
      'member.role.assistant': '助手',
      'member.role.system': '系统',
      'member.role.tool': '工具',
      'member.transcriptExpand': '展开',
      'member.transcriptCollapse': '收起',
      'board.usage': '用量',
      'board.usageEmpty': '尚无用量数据（gate 执行后采集）',
      'board.usageTotals': '合计',
      'board.usageCapturedAt': '采集于 {time}',
      'board.usageInput': '输入',
      'board.usageOutput': '输出',
      'board.usageCacheRead': '缓存读',
      'board.usageCacheWrite': '缓存写',
      'board.routing': '模型与思考路由',
      'board.routingRole': '角色',
      'board.routingModel': '模型',
      'board.routingEffort': '思考档位',
      'board.routingCalls': '调用',
      'board.routingBudget': '预算降档',
      'board.routingEscalated': '升档',
      'board.timings': '阶段耗时',
      'board.timingTotal': '总耗时',
      'board.timingAvgImpl': '平均实现',
      'board.timingAvgReview': '平均审阅',
      'board.timingRework': '返工轮次',
      'board.reliability': '可靠性与自愈',
      'board.relFirstPass': '首轮通过率',
      'board.relStalls': '轻推 / 升级',
      'board.relGit': '自动提交 / 冲突',
      'board.relPresyncs': '自动预同步',
      'board.relIntegration': '合后集成门禁',
      'board.relPass': '通过',
      'board.relFail': '失败',
      'board.relSkipped': '未配置',
      'wf.title': '流程',
      'wf.none': '本次运行没有使用自定义流程模板（由 Lead 自动安排）',
      'wf.run': '{name} · {source}',
      'wf.source.project': '项目模板',
      'wf.source.config': '配置模板',
      'wf.source.builtin': '内置模板',
      'wf.stageDone': '{done}/{total} 完成',
      'wf.parents': '各工作项进度',
      'wf.parentDone': '{done}/{total}',
      'wf.truncated': '只显示前 {n} 项',
      'wf.gate.peer-review': '同伴审查',
      'wf.gate.host-verify': '主机验证',
      'wf.gate.human': '人工确认',
      'wf.gate.none': '无门禁',
      'wf.readOnly': '只读',
      'wf.libraryOpen': '查看流程库',
      'wf.libraryClose': '收起流程库',
      'wf.libraryReload': '刷新',
      'wf.library': '流程库',
      'wf.libraryHint': '模板在 <artifacts>/workflows/*.json 或插件配置 workflows 中维护；内置模板随插件提供，同名时 项目 > 配置 > 内置',
      'wf.loading': '正在读取…',
      'wf.loadError': '读取失败：{error}',
      'wf.disabled': 'customWorkflows 开关未开启：模板可以查看，但规划时不能使用',
      'wf.templates': '模板',
      'wf.noTemplates': '还没有自定义模板',
      'wf.invalid': '模板无效',
      'wf.shadowed': '配置中的 {names} 被同名项目模板覆盖',
      'wf.shadowedBuiltin': '内置模板 {names} 被同名项目或配置模板覆盖',
      'wf.settingsOnly': '只调参数：调整审查轮数、深度与思考偏好，不拆分阶段',
      'hist.title': '历史',
      'hist.hint': '共 {n} 次运行',
      'hist.open': '查看历史',
      'hist.close': '收起历史',
      'hist.reload': '刷新',
      'hist.loading': '正在读取…',
      'hist.loadError': '读取失败：{error}',
      'hist.disabled': 'runHistory 开关已关闭：不再记录新的运行，已有记录仍可查看',
      'hist.empty': '还没有记录。每次运行收尾（或被 replace 替换）后会追加一行摘要；P6 实测结果可用 import-history 命令导入',
      'hist.skipped': '{n} 行无法识别，已跳过',
      'hist.metric.wallMs': '总耗时',
      'hist.metric.tokens': 'Token',
      'hist.metric.reworkRounds': '返工轮次',
      'hist.metric.firstPassApproveRate': '首轮通过率',
      'hist.metric.criticalPathMs': '关键路径',
      'hist.metric.modelCalls': '模型调用',
      'hist.metric.leadCalls': 'Lead 调用',
      'hist.metric.stallNudges': '轻推次数',
      'hist.metric.items': '工作项（通过/总数）',
      'hist.metric.phase': '阶段：{phase}',
      'hist.trend': '趋势（最近 {n} 次，左旧右新）',
      'hist.noValue': '无数据',
      'hist.outcome.finalized': '已收尾',
      'hist.outcome.aborted': '已替换',
      'hist.outcome.unfinished': '未完成',
      'hist.source.live': '实时',
      'hist.source.import': '导入：{label}',
      'hist.incomplete': '不完整',
      'hist.incompleteHint': 'Token 采集漏了成员，数值偏低，不宜直接对比',
      'hist.pick': '对比',
      'hist.picked': '已选',
      'hist.pickHint': '勾选两次运行进行对比',
      'hist.compare': '对比：{a} → {b}',
      'hist.compareClear': '清除选择',
      'hist.col.metric': '指标',
      'hist.col.delta': '变化',
      'hist.list': '运行记录（最新在上）',
      'hist.group.all': '全部（{n}）',
      'hist.group.chip': '{name}（{n}）',
      'hist.group.auto': '自动（未用模板）',
      'hist.group.hidden': '另有 {n} 个分组未列出（只列运行最多的 {max} 个）',
      'hist.groups': '按模板分组（只统计已收尾的运行；中位数，括号内为最小–最大）',
      'hist.groupCol.name': '模板 / 预设',
      'hist.groupCol.runs': '收尾/总数',
      'hist.groupPick': '对比',
      'hist.groupPicked': '已选',
      'hist.groupPickHint': '选两个分组对比中位数，例如「模板 vs 自动」',
      'hist.groupCompare': '分组对比：{a} → {b}',
      'hist.groupCaveat': '看板上的分组对比仅供参考：样本少、任务不同都会影响结果；结论须按 ADR-008 归档真实运行后再下',
      'hist.groupTokensN': '{n} 次完整采集',
      'wf.ed.new': '新建模板',
      'wf.ed.edit': '编辑',
      'wf.ed.copy': '复制',
      'wf.ed.delete': '删除',
      'wf.ed.deleteConfirm': '确认删除 {name}',
      'wf.ed.deleteHint': '会删除 {path}；若文件在 git 里可从 git 恢复',
      'wf.ed.cancel': '取消',
      'wf.ed.save': '保存',
      'wf.ed.saving': '正在保存…',
      'wf.ed.titleNew': '新建流程模板',
      'wf.ed.titleEdit': '编辑 {name}',
      'wf.ed.titleCopy': '复制为新模板',
      'wf.ed.name': '模板名',
      'wf.ed.description': '说明',
      'wf.ed.stages': '阶段（最多 {n} 个）',
      'wf.ed.addStage': '添加阶段',
      'wf.ed.up': '上移',
      'wf.ed.down': '下移',
      'wf.ed.remove': '移除',
      'wf.ed.id': '阶段 id',
      'wf.ed.stageTitle': '标题',
      'wf.ed.role': '角色',
      'wf.ed.gate': '门禁',
      'wf.ed.depth': '审查深度',
      'wf.ed.readOnly': '只读（不分配写入范围）',
      'wf.ed.customDeps': '自定义依赖（不勾选则依赖上一阶段）',
      'wf.ed.instructions': '给该阶段 worker 的说明',
      'wf.ed.preview': '预览',
      'wf.ed.noCommands': '钩子命令与验证命令不能在看板里编辑，只能在插件配置里改',
      'wf.ed.readOnlyNote': '编辑功能未开启（需打开 workflowEditor 开关，且只有 Lead 会话可编辑）',
      'wf.ed.conflict': '文件已在别处被修改，请刷新流程库后再改',
      'wf.ed.failed': '保存失败：{error}',
      'wf.ed.err.name': '模板名只能用小写字母、数字和短横线，最长 40 个字符',
      'wf.ed.err.count': '阶段数必须在 1 到 {n} 之间',
      'wf.ed.err.id': '阶段 id「{id}」只能用小写字母、数字和短横线，最长 16 个字符',
      'wf.ed.err.dup': '阶段 id「{id}」重复',
      'wf.ed.err.dep': '阶段「{id}」依赖了不存在的阶段「{dep}」',
      'wf.ed.err.self': '阶段「{id}」不能依赖自己',
      'wf.ed.err.cycle': '阶段之间的依赖形成了环',
      'wf.ed.err.role': '阶段「{id}」的角色只能用小写字母、数字和短横线',
      'wf.preset.rounds': '审查 ≤{n} 轮',
      'wf.preset.depth': '深度 {depth}',
      'wf.preset.bias': '思考 {bias}',
      'wf.preset.strict': '严格评审',
      'wf.preset.fastPath': '单人快速通道',
      'wf.preset.complexity': '条目复杂度 {value}',
      'wf.preset.itemDepth': '条目深度 {depth}',
      'wf.ed.settings': '运行参数（不填则沿用插件配置）',
      'wf.ed.itemDefaults': '条目默认值（Lead 写明的值优先）',
      'wf.ed.inherit': '沿用',
      'wf.ed.rounds': '审查轮数上限',
      'wf.ed.defaultDepth': '默认审查深度',
      'wf.ed.bias': '思考偏好',
      'wf.ed.strict': '严格评审',
      'wf.ed.parallel': '并行审查',
      'wf.ed.complexity': '条目复杂度',
      'wf.ed.itemDepth': '条目审查深度',
      'wf.ed.fastPathDropped': '单人快速通道只属于内置模板，复制时已去掉',
      'wf.ed.settingsOnlyPreview': '只调参数，不拆分阶段：条目按 Lead 的计划原样执行',
      'wf.ed.err.empty': '至少需要一个阶段；不拆阶段时请至少设置一项运行参数或条目默认值',
      'wf.ed.err.rounds': '审查轮数上限必须是 1 到 10 的整数',
      'eff.title': '效率',
      'eff.empty': '暂无效率数据（还没有运行，或已关闭 boardEfficiency 开关）',
      'eff.running': '运行中 · 已用 {wall}',
      'eff.finished': '已结束 · 总耗时 {wall}',
      'eff.bottleneck': '{phase}占 {share}，是最大瓶颈',
      'eff.noBottleneck': '还没有可拆分的耗时',
      'eff.split': '耗时拆分（沿关键路径，六段合计 = 总耗时）',
      'eff.phase.plan': '规划',
      'eff.phase.wait': '等待',
      'eff.phase.implement': '实现',
      'eff.phase.review': '审查',
      'eff.phase.rework': '返工',
      'eff.phase.finalize': '收尾',
      'eff.timeline': '成员时间线',
      'eff.timelineHint': '条内各阶段按时长依次排列（不代表真实先后）',
      'eff.timelineHintRecorded': '条内各阶段按记录到的真实起止时间绘制',
      'eff.phase.escalated': '升级仲裁',
      'eff.critical': '关键路径 {n} 项 · {ms}',
      'eff.criticalLegend': '关键路径',
      'eff.runningLegend': '进行中',
      'eff.gatedBy': '被 {id} 卡住',
      'eff.unassigned': '未分配',
      'eff.timelineEmpty': '还没有工作项',
      'eff.members': '成员负载',
      'eff.colBusy': '忙碌',
      'eff.colIdle': '空闲',
      'eff.colShare': '忙碌占比',
      'eff.colCalls': '模型调用',
      'eff.colTokens': 'Token',
      'eff.leadShare': 'Lead 调用占比 {share}（{lead} / {total}）',
      'eff.leadWakes': 'Lead 被唤醒 {n} 次',
      'eff.optimizations': '优化生效',
      'eff.optAutoApproved': '低风险自动批准 {n}',
      'eff.optFastPath': '单人快速通道 {n}',
      'eff.optEarlyStarted': '提前开工 {n}',
      'eff.optVerifyCacheHits': '验证缓存命中 {n}',
      'eff.optHostVerifyRuns': '主机验证 {n}',
      'eff.optNone': '本次运行还没有触发优化',
      'sw.title': '开关生效',
      'sw.autoApprove': '低风险自动批准',
      'sw.earlyStart': '下游提前开工',
      'sw.fanout': '评审分流',
      'sw.state.on': '开',
      'sw.state.off': '关',
      'sw.state.inert': '开着但不会生效',
      'sw.state.unknown': '未记录',
      'sw.reason.no-verify-commands': '本次运行没有配置验证命令，主机验证不会运行',
      'sw.reason.host-verify-off': '主机验证已关闭（hostVerifyOnReport: false）',
      'sw.notFired': '本次尚未触发',
      'sw.autoSummary': '自动通过 {n} 项，省掉 {n} 次同伴评审',
      'sw.earlySummary': '提前开工 {n} 项',
      'sw.earlyLead': '，合计比等上游批准早 {dur}',
      'sw.earlyRow': '{id} ← {from}',
      'sw.earlyRowLead': '早 {dur}',
      'sw.earlyRowPending': '上游待批准',
      'sw.verifiedAt': '验证 {sha}',
      'sw.fanoutSummary': '每位评审员最多分给 {limit} 人，改派 {n} 项',
      'sw.fanoutRow': '{name}（分自 {from}）：{items}',
      'eff.lowerBound': '事件日志已截断，计数为下限',
      'eff.tokens': 'Token 消耗',
      'eff.tokensTotal': '总计',
      'eff.tokensPerMinute': '每分钟',
      'eff.historyNote': '曲线只包含本页面打开后轮询到的 {n} 个采样点（最多 {max} 个），刷新页面后清空',
      'eff.historyWaiting': '至少两个采样点才能画曲线；本页面打开后才开始记录，刷新页面后清空',
      'eff.seriesNote': '曲线来自服务端记录的 {n} 个采样点，覆盖整个运行，刷新不丢',
      'drawer.reviewStandard': '审阅标准',
      'drawer.complexity': '复杂度',
      'pipeline.title': '协作流水线',
      'pipeline.planning': '规划拆解',
      'pipeline.implementing': '并行实现',
      'pipeline.reviewing': '交叉评审',
      'pipeline.reworking': '缺陷返工',
      'pipeline.converged': '终审收敛',
      'pipeline.stageCount': '{n} 项',
      'pipeline.noticeReworking': '发现缺陷，成员正在针对性修改中',
      'pipeline.noticeConverged': '所有工作项已批准，等待全自动终审',
      'pipeline.noticeFinalized': '协作已收敛并完成收尾归档',
      'card.summary': '交付摘要',
      'card.findingLabel': '待修复缺陷',
      'card.findingTooltip': '[{id}] {claim}',
      'card.worktree': '物理隔离',
      'card.merged': '已合入',
      'git.worktree': 'Worktree 分支',
      'git.worktreePath': '工作区路径',
      'git.mergeConflict': '合入冲突',
    }

    const en = {
      'view.label': 'Team board',
      'board.title': 'Live Agent Team board',
      'header.run': 'Run {id}',
      'header.noRun': 'This conversation has no run yet',
      'header.progress': '{done}/{total} approved',
      'header.updated': 'updated {when}',
      'header.never': 'not refreshed yet',
      'header.refresh': 'Refresh',
      'header.pause': 'Pause',
      'header.resume': 'Resume',
      'header.devkit': 'Architecture & Contracts',
      'header.devkitTooltip': 'Inspect codebase architecture modules and interface contracts',
      'card.contractTitle': 'Interface contract: {id} (entry: {entry})',
      'drawer.handoffPacket': 'Downstream Handoff Packet',
      'drawer.contractId': 'Contract ID',
      'drawer.contractEntry': 'Entry Point',
      'drawer.contractExports': 'Exported Symbols',
      'drawer.contractNotes': 'Usage Notes',
      'drawer.contractValidation': 'Contract Validation',
      'drawer.contractValid': 'Satisfied',
      'drawer.contractInvalid': 'Missing exports: {missing}',
      'devkit.title': 'Architecture & Interface Contracts',
      'devkit.close': 'Close',
      'devkit.tabContracts': 'Contracts ({n})',
      'devkit.tabModules': 'Modules ({n})',
      'devkit.tabHandoffs': 'Handoffs ({n})',
      'devkit.noContracts': 'No registered interface contracts (.agentteam/devkit/contracts/*.json)',
      'devkit.noModules': 'No scanned module manifest (.agentteam/devkit/manifest.json)',
      'devkit.noHandoffs': 'No work items with handoff packets yet',
      'devkit.runtime': 'Runtime',
      'devkit.testRunner': 'Test Runner',
      'devkit.entry': 'Entry',
      'devkit.exports': 'Exports',
      'devkit.methods': 'Methods',
      'devkit.deliveringItems': 'Delivering Items',
      'devkit.file': 'Contract File',
      'header.members': '{n} member(s)',
      'stat.approved': 'Approved',
      'stat.members': 'Members',
      'stat.open': 'Open',
      'stat.active': 'Active',
      'header.offline': 'Offline, showing the last successful snapshot',
      'header.paused': 'Polling paused',
      'phase.planned': 'planned',
      'phase.reviewing': 'reviewing',
      'phase.converged': 'converged',
      'phase.finalized': 'finalized',
      'phase.aborted': 'aborted',
      'phase.unknown': 'unknown phase',
      'status.pending': 'pending',
      'status.running': 'running',
      'status.in_review': 'in review',
      'status.changes_requested': 'changes requested',
      'status.approved': 'approved',
      'status.escalated': 'escalated',
      'status.unknown': 'unknown status',
      'member.status.running': 'running',
      'member.status.inactive': 'idle',
      'member.status.provisioning': 'starting',
      'member.status.failed': 'failed',
      'member.context.fresh': 'fresh',
      'member.context.fork': 'fork',
      'flow.title': 'Execution flow',
      'flow.hint': 'Click a card for its DoD, report, and review records',
      'flow.zoomGroup': 'Flow map zoom',
      'flow.zoomIn': 'Zoom in',
      'flow.zoomOut': 'Zoom out',
      'flow.zoomFit': 'Fit width',
      'flow.zoomReset': 'Reset to 100%',
      'flow.dependencies': 'Dependencies',
      'flow.reviews': 'Reviews',
      'flow.dependsOn': 'dep',
      'flow.unlocks': 'unlocks',
      'flow.wave': 'Wave {n}',
      'flow.waveUnknown': 'unscheduled',
      'flow.owner': 'owner {name}',
      'flow.round': 'round {submitted}/{max}',
      'flow.empty': 'No work items yet',
      'topology.title': 'Collaboration topology',
      'topology.lead': 'Lead',
      'topology.members': 'members',
      'topology.items': 'items',
      'topology.empty': 'No members or work items yet',
      'topology.leadEdge': 'Lead → member',
      'topology.ownsEdge': 'member → item',
      'topology.reviewsEdge': 'reviewer → item',
      'topology.zoneMembers': 'Members',
      'topology.zoneItems': 'Items · aligned by owner',
      'topology.groupedHint': 'Items owned by one member share a column',
      'topology.peerStrip': 'Peer messages',
      'topology.reviewNote': 'item badge = reviewer',
      'topology.reviewRelations': 'Reviews',
      'topology.active': '{n} active',
      'topology.reviewedBy': 'review {names}',
      'topology.noItems': 'no items',
      'events.title': 'Event stream',
      'events.count': 'latest {n}',
      'events.empty': 'No events yet',
      'events.filter.all': 'all',
      'events.filter.review': 'review',
      'events.filter.escalation': 'escalation',
      'events.filter.repair': 'repair',
      'events.filter.report': 'report',
      'events.actor': 'by {name}',
      'time.secondsAgo': '{n}s ago',
      'time.minutesAgo': '{n}m ago',
      'time.secondsLeft': 'in {n}s',
      'time.minutesLeft': 'in {n} min',
      'time.hoursLeft': 'in {n}h',
      'gate.title': 'Quality gate',
      'gate.none': 'Not evaluated: the Lead has not run team_flow_gate yet',
      'gate.pass': 'pass',
      'gate.fail': 'fail',
      'gate.overridden': 'overridden',
      'gate.waived': 'waived {n}',
      'gate.failures': 'failures',
      'gate.warnings': 'warnings',
      'gate.teamFailures': 'team-level failures',
      'gate.blockingEscalations': 'blocking escalations',
      'gate.reportPath': 'report path',
      'gate.statePath': 'board path',
      'gate.noReportPath': 'No report file written yet',
      'gate.copy': 'copy',
      'gate.copied': 'copied',
      'gate.evaluatedAt': 'evaluated {when}',
      'escalations.title': 'Escalations',
      'escalations.empty': 'No escalations',
      'escalations.blocking': 'blocking',
      'escalations.resolved': 'resolved',
      'escalations.unresolved': 'unresolved',
      'escalations.resolution': 'resolution',
      'escalations.by': 'by {name}',
      'escalations.item': 'item {id}',
      'escalations.kind.blocker': 'blocker',
      'escalations.kind.conflict': 'conflict',
      'escalations.kind.scope_change': 'scope change',
      'escalations.kind.decision': 'decision',
      'escalations.kind.arbitration': 'arbitration',
      'escalations.kind.unknown': 'other',
      'empty.title': 'Board is empty',
      'empty.hint': 'Ask the Lead to run team_flow_plan; the board refreshes every 1.2s.',
      'empty.boardMissing': 'No board file found yet; it appears here once a run is planned.',
      'empty.teamTitle': 'Current team members',
      'diagnostics.title': 'Data notes',
      'error.title': 'Board failed to render',
      'error.hint': 'The data may be incomplete; refresh or retry shortly.',
      'error.retry': 'Retry',
      'error.noSession': 'No session id: the board cannot load.',
      'error.boundary': 'The board component crashed and its content was hidden.',
      'drawer.title': 'Work item detail',
      'drawer.close': 'Close',
      'drawer.subject': 'subject',
      'drawer.owner': 'owner',
      'drawer.role': 'role',
      'drawer.status': 'status',
      'drawer.wave': 'wave',
      'drawer.reviewers': 'reviewers',
      'drawer.writeScopes': 'write scopes',
      'drawer.blockedBy': 'blocked by',
      'drawer.dod': 'Definition of done',
      'drawer.report': 'Work report',
      'drawer.noReport': 'No report submitted yet',
      'drawer.files': 'changed files',
      'drawer.commands': 'verification commands',
      'drawer.exitCode': 'exit',
      'drawer.evidence': 'evidence',
      'drawer.risks': 'risks',
      'drawer.openQuestions': 'open questions',
      'drawer.deviation': 'deviation',
      'drawer.submittedAt': 'submitted {when}',
      'drawer.reviews': 'Review records',
      'drawer.rounds': '{submitted} submitted / {rework} rework / max {max}',
      'drawer.pendingReviewer': 'awaiting {name}',
      'drawer.verdict': 'verdict',
      'drawer.summary': 'summary',
      'drawer.findings': 'findings',
      'drawer.noFindings': 'No findings',
      'drawer.finding': 'finding {id}',
      'drawer.severity': 'severity',
      'drawer.resolution': 'resolution',
      'drawer.resolution.accepted_by_reviewer': 'accepted by reviewer',
      'drawer.resolution.fixed': 'fixed',
      'drawer.resolution.rebut': 'rebutted',
      'drawer.resolution.accepted_risk': 'accepted risk',
      'drawer.repairLog': 'Repair log',
      'drawer.noRepairLog': 'No repair entries',
      'drawer.repair.at': 'at',
      'drawer.repair.action': 'action',
      'drawer.repair.reason': 'reason',
      'drawer.repair.owner': 'owner',
      'drawer.override': 'gate override',
      'drawer.task': 'task {id}@{revision}',
      'drawer.noTask': 'No backing task',
      'drawer.none': 'none',
      'common.none': 'none',
      'common.unknown': 'unknown',
      'channel.title': 'Collaboration channel',
      'channel.count': 'latest {n}',
      'channel.empty': 'No collaboration messages yet',
      'channel.expand': 'expand',
      'channel.collapse': 'collapse',
      'channel.replyTo': 'reply to {id}',
      'channel.filter.all': 'all',
      'channel.filter.question': 'question',
      'channel.filter.answer': 'answer',
      'channel.filter.proposal': 'proposal',
      'channel.filter.handoff': 'handoff',
      'channel.filter.status': 'status',
      'channel.kind.note': 'note',
      'channel.kind.question': 'question',
      'channel.kind.answer': 'answer',
      'channel.kind.proposal': 'proposal',
      'channel.kind.objection': 'objection',
      'channel.kind.handoff': 'handoff',
      'channel.kind.ack': 'ack',
      'channel.kind.status': 'status',
      'channel.kind.unknown': 'message',
      'proposal.title': 'Proposals and votes',
      'proposal.count': '{n} item(s)',
      'proposal.empty': 'No proposals yet',
      'proposal.by': 'by {name}',
      'proposal.blocking': 'blocking',
      'proposal.affected': 'affected {affected} · votes {total}',
      'proposal.resolution': 'resolution',
      'proposal.noVotes': 'No votes yet',
      'proposal.deadline': 'due {when}',
      'proposal.deadlineExpired': 'expired ({when})',
      'proposal.autoResolved': 'auto-resolved',
      'proposal.overdue': 'overdue · awaiting decision',
      'proposal.quorum': 'quorum {n}',
      'proposal.vote.yes': 'yes',
      'proposal.vote.no': 'no',
      'proposal.vote.abstain': 'abstain',
      'proposal.kind.dod': 'DoD',
      'proposal.kind.scope': 'scope',
      'proposal.kind.replan': 'replan',
      'proposal.kind.review_policy': 'review policy',
      'proposal.kind.handoff': 'handoff',
      'proposal.kind.unknown': 'topic',
      'proposal.status.open': 'open',
      'proposal.status.accepted': 'accepted',
      'proposal.status.rejected': 'rejected',
      'proposal.status.withdrawn': 'withdrawn',
      'proposal.status.escalated': 'escalated',
      'proposal.status.unknown': 'unknown',
      'collab.fromTo': '{from} → {to}',
      'collab.team': 'team',
      'topology.peerEdge': 'peer ↔ peer',
      'flow.claimed': 'claimed by {name}',
      'flow.openAssignment': 'unclaimed',
      'flow.openQueue': 'Open queue',
      'flow.proposalsOpen': '{n} proposal(s)',
      'flow.memberItem': 'member',
      'flow.createdBy': 'created by {name}',
      'drawer.assignment': 'assignment',
      'drawer.assignment.lead': 'assigned by Lead',
      'drawer.assignment.open': 'open queue',
      'drawer.claim': 'claim',
      'drawer.collab': 'Collaboration record',
      'drawer.noCollab': 'No collaboration records',
      'drawer.thread': 'thread',
      'drawer.reviewRequests': 'review requests',
      'drawer.review.openInvite': 'open invite',
      'drawer.review.status.open': 'open',
      'drawer.review.status.accepted': 'accepted',
      'drawer.review.status.declined': 'declined',
      'drawer.handoffs': 'handoffs',
      'drawer.handoff.reason': 'reason',
      'drawer.handoff.status.offered': 'offered',
      'drawer.handoff.status.accepted': 'accepted',
      'drawer.handoff.status.declined': 'declined',
      'drawer.relatedProposals': 'related proposals',
      'drawer.origin': 'origin',
      'drawer.originPlan': 'planned',
      'topology.idle': '{n} idle',
      'topology.idleNames': 'idle members: {names}',
      'git.title': 'Git / PR',
      'git.branch': 'branch {branch}',
      'git.branchLabel': 'branch',
      'git.base': 'base',
      'git.sha': 'commit',
      'git.remote': 'remote',
      'git.pushState': 'push',
      'git.pushed': 'pushed',
      'git.notPushed': 'not pushed',
      'git.verifyState': 'verify',
      'git.verifyOk': 'verified',
      'git.verifyFail': 'verify failed',
      'git.verifyMissing': 'not verified',
      'git.pr': 'PR #{number}',
      'git.prUnknown': 'PR',
      'git.prManual': 'PR (manual)',
      'git.merged': 'merged',
      'git.mergedAt': 'merged at',
      'git.prReview': 'PR review',
      'member.title': 'Member',
      'member.close': 'close',
      'member.loading': 'Loading…',
      'member.unknown': 'Unknown member',
      'member.fetchError': 'Could not load the member view',
      'member.status': 'status',
      'member.role': 'role',
      'member.context': 'context',
      'member.items': 'Current items',
      'member.noItems': 'No current items',
      'member.activity': 'Recent activity',
      'member.noActivity': 'No recent activity',
      'member.channel': 'Related messages',
      'member.noChannel': 'No related messages',
      'member.roleDefinition': 'Role definition',
      'member.noRoleDefinition': 'No role definition',
      'member.provider': 'provider',
      'member.prompt': 'prompt',
      'member.plan': 'Plan',
      'member.noPlan': 'No plan',
      'member.stopState': 'Stop request',
      'member.noStop': 'No stop request',
      'member.message': 'Message',
      'member.messagePlaceholder': 'Type a message for this member…',
      'member.send': 'Send',
      'member.sending': 'Sending…',
      'member.sent': 'Sent',
      'member.error': 'Send failed: {message}',
      'member.emptyMessage': 'The message cannot be empty',
      'member.stop.pending': 'awaiting response',
      'member.stop.accepted': 'accepted',
      'member.stop.rejected': 'rejected',
      'member.stop.interrupted': 'interrupted',
      'plan.title': 'Plan',
      'plan.status': 'status',
      'plan.pending': 'plan pending',
      'plan.approved': 'plan approved',
      'plan.rejected': 'plan rejected',
      'plan.steps': 'steps',
      'plan.files': 'files',
      'plan.risks': 'risks',
      'plan.decidedBy': 'decided by',
      'plan.reason': 'reason',
      'member.transcript': 'Transcript',
      'member.transcriptEmpty': 'No transcript yet',
      'member.transcriptUnavailable': 'this Host does not expose the session log',
      'member.transcriptTruncated': 'showing the latest {n} messages',
      'member.role.user': 'user',
      'member.role.assistant': 'assistant',
      'member.role.system': 'system',
      'member.role.tool': 'tool',
      'member.transcriptExpand': 'expand',
      'member.transcriptCollapse': 'collapse',
      'board.usage': 'Token usage',
      'board.usageEmpty': 'No usage yet (captured when the gate runs)',
      'board.usageTotals': 'Totals',
      'board.usageCapturedAt': 'captured {time}',
      'board.usageInput': 'input',
      'board.usageOutput': 'output',
      'board.usageCacheRead': 'cache read',
      'board.usageCacheWrite': 'cache write',
      'board.routing': 'Model & thinking routing',
      'board.routingRole': 'role',
      'board.routingModel': 'model',
      'board.routingEffort': 'effort',
      'board.routingCalls': 'calls',
      'board.routingBudget': 'budget',
      'board.routingEscalated': 'escalated',
      'board.timings': 'Phase timings',
      'board.timingTotal': 'Total',
      'board.timingAvgImpl': 'Avg implement',
      'board.timingAvgReview': 'Avg review',
      'board.timingRework': 'Rework rounds',
      'board.reliability': 'Reliability & recovery',
      'board.relFirstPass': 'First-pass rate',
      'board.relStalls': 'Nudges / escalations',
      'board.relGit': 'Auto-commits / conflicts',
      'board.relPresyncs': 'Auto-presyncs',
      'board.relIntegration': 'Integration gate',
      'board.relPass': 'pass',
      'board.relFail': 'fail',
      'board.relSkipped': 'skipped',
      'wf.title': 'Workflow',
      'wf.none': 'This run did not use a custom workflow template (the Lead plans it)',
      'wf.run': '{name} · {source}',
      'wf.source.project': 'project template',
      'wf.source.config': 'config template',
      'wf.source.builtin': 'built-in template',
      'wf.stageDone': '{done}/{total} done',
      'wf.parents': 'Progress per item',
      'wf.parentDone': '{done}/{total}',
      'wf.truncated': 'showing the first {n} items',
      'wf.gate.peer-review': 'peer review',
      'wf.gate.host-verify': 'host verify',
      'wf.gate.human': 'human',
      'wf.gate.none': 'no gate',
      'wf.readOnly': 'read-only',
      'wf.libraryOpen': 'Open workflow library',
      'wf.libraryClose': 'Close workflow library',
      'wf.libraryReload': 'Reload',
      'wf.library': 'Workflow library',
      'wf.libraryHint': 'Templates live in <artifacts>/workflows/*.json or the plugin config workflows; built-ins ship with the plugin, and a name resolves project > config > built-in',
      'wf.loading': 'Loading…',
      'wf.loadError': 'Could not load: {error}',
      'wf.disabled': 'The customWorkflows switch is off: templates are listed but cannot be planned with',
      'wf.templates': 'Templates',
      'wf.noTemplates': 'No custom templates yet',
      'wf.invalid': 'invalid template',
      'wf.shadowed': 'config {names} shadowed by a project template of the same name',
      'wf.shadowedBuiltin': 'built-in {names} shadowed by a project or config template of the same name',
      'wf.settingsOnly': 'Settings only: tunes review rounds, depth and thinking bias without splitting stages',
      'hist.title': 'History',
      'hist.hint': '{n} runs',
      'hist.open': 'Show history',
      'hist.close': 'Hide history',
      'hist.reload': 'Refresh',
      'hist.loading': 'Loading…',
      'hist.loadError': 'Failed to load: {error}',
      'hist.disabled': 'The runHistory switch is off: new runs are not recorded, existing lines stay readable',
      'hist.empty': 'No runs recorded yet. A summary line is appended when a run finalizes (or is replaced); P6 measured runs can be added with the import-history command',
      'hist.skipped': '{n} unreadable line(s) skipped',
      'hist.metric.wallMs': 'Wall time',
      'hist.metric.tokens': 'Tokens',
      'hist.metric.reworkRounds': 'Rework rounds',
      'hist.metric.firstPassApproveRate': 'First-pass approval',
      'hist.metric.criticalPathMs': 'Critical path',
      'hist.metric.modelCalls': 'Model calls',
      'hist.metric.leadCalls': 'Lead calls',
      'hist.metric.stallNudges': 'Stall nudges',
      'hist.metric.items': 'Items (approved/total)',
      'hist.metric.phase': 'Phase: {phase}',
      'hist.trend': 'Trend (last {n} runs, oldest left)',
      'hist.noValue': 'no data',
      'hist.outcome.finalized': 'Finalized',
      'hist.outcome.aborted': 'Replaced',
      'hist.outcome.unfinished': 'Unfinished',
      'hist.source.live': 'Live',
      'hist.source.import': 'Imported: {label}',
      'hist.incomplete': 'incomplete',
      'hist.incompleteHint': 'Token capture missed members; the value under-reports and should not be compared',
      'hist.pick': 'Compare',
      'hist.picked': 'Picked',
      'hist.pickHint': 'Pick two runs to compare',
      'hist.compare': 'Compare: {a} → {b}',
      'hist.compareClear': 'Clear selection',
      'hist.col.metric': 'Metric',
      'hist.col.delta': 'Change',
      'hist.list': 'Runs (newest first)',
      'hist.group.all': 'All ({n})',
      'hist.group.chip': '{name} ({n})',
      'hist.group.auto': 'Auto (no template)',
      'hist.group.hidden': '{n} more groups not listed (only the {max} with the most runs)',
      'hist.groups': 'By template (finalized runs only; median, min–max in brackets)',
      'hist.groupCol.name': 'Template / preset',
      'hist.groupCol.runs': 'Finalized/total',
      'hist.groupPick': 'Compare',
      'hist.groupPicked': 'Picked',
      'hist.groupPickHint': 'Pick two groups to compare their medians, e.g. template vs auto',
      'hist.groupCompare': 'Group comparison: {a} → {b}',
      'hist.groupCaveat': 'Board group comparisons are indicative only: small samples and different tasks skew them; conclusions need real runs archived under ADR-008',
      'hist.groupTokensN': '{n} complete captures',
      'wf.ed.new': 'New template',
      'wf.ed.edit': 'Edit',
      'wf.ed.copy': 'Copy',
      'wf.ed.delete': 'Delete',
      'wf.ed.deleteConfirm': 'Confirm delete {name}',
      'wf.ed.deleteHint': 'Deletes {path}; restore it from git if it was committed',
      'wf.ed.cancel': 'Cancel',
      'wf.ed.save': 'Save',
      'wf.ed.saving': 'Saving…',
      'wf.ed.titleNew': 'New workflow template',
      'wf.ed.titleEdit': 'Edit {name}',
      'wf.ed.titleCopy': 'Copy as a new template',
      'wf.ed.name': 'Template name',
      'wf.ed.description': 'Description',
      'wf.ed.stages': 'Stages (at most {n})',
      'wf.ed.addStage': 'Add stage',
      'wf.ed.up': 'Up',
      'wf.ed.down': 'Down',
      'wf.ed.remove': 'Remove',
      'wf.ed.id': 'Stage id',
      'wf.ed.stageTitle': 'Title',
      'wf.ed.role': 'Role',
      'wf.ed.gate': 'Gate',
      'wf.ed.depth': 'Review depth',
      'wf.ed.readOnly': 'Read-only (no write scope)',
      'wf.ed.customDeps': 'Custom dependencies (unchecked: the previous stage)',
      'wf.ed.instructions': 'Instructions for this stage\'s worker',
      'wf.ed.preview': 'Preview',
      'wf.ed.noCommands': 'Hook and verify commands cannot be edited on the board; change them in the plugin config',
      'wf.ed.readOnlyNote': 'Editing is off (turn on the workflowEditor switch; only the Lead session can edit)',
      'wf.ed.conflict': 'The file was changed elsewhere; reload the library and edit again',
      'wf.ed.failed': 'Save failed: {error}',
      'wf.ed.err.name': 'Template names use lowercase letters, digits and hyphens, at most 40 characters',
      'wf.ed.err.count': 'A template needs 1 to {n} stages',
      'wf.ed.err.id': 'Stage id "{id}" must use lowercase letters, digits and hyphens, at most 16 characters',
      'wf.ed.err.dup': 'Stage id "{id}" is repeated',
      'wf.ed.err.dep': 'Stage "{id}" depends on unknown stage "{dep}"',
      'wf.ed.err.self': 'Stage "{id}" cannot depend on itself',
      'wf.ed.err.cycle': 'Stage dependencies form a cycle',
      'wf.ed.err.role': 'The role of stage "{id}" must use lowercase letters, digits and hyphens',
      'wf.preset.rounds': '≤{n} review rounds',
      'wf.preset.depth': 'depth {depth}',
      'wf.preset.bias': 'thinking {bias}',
      'wf.preset.strict': 'strict rubric',
      'wf.preset.fastPath': 'single-worker fast path',
      'wf.preset.complexity': 'item complexity {value}',
      'wf.preset.itemDepth': 'item depth {depth}',
      'wf.ed.settings': 'Run settings (blank inherits the plugin config)',
      'wf.ed.itemDefaults': 'Item defaults (values the Lead writes win)',
      'wf.ed.inherit': 'inherit',
      'wf.ed.rounds': 'Max review rounds',
      'wf.ed.defaultDepth': 'Default review depth',
      'wf.ed.bias': 'Thinking bias',
      'wf.ed.strict': 'Strict rubric',
      'wf.ed.parallel': 'Parallel reviews',
      'wf.ed.complexity': 'Item complexity',
      'wf.ed.itemDepth': 'Item review depth',
      'wf.ed.fastPathDropped': 'The single-worker fast path belongs to the built-in template and was dropped from the copy',
      'wf.ed.settingsOnlyPreview': 'Settings only, no stages: items run as the Lead planned them',
      'wf.ed.err.empty': 'Add at least one stage, or set a run setting or item default for a settings-only template',
      'wf.ed.err.rounds': 'Max review rounds must be an integer from 1 to 10',
      'eff.title': 'Efficiency',
      'eff.empty': 'No efficiency data yet (no run, or the boardEfficiency switch is off)',
      'eff.running': 'Running · {wall} elapsed',
      'eff.finished': 'Finished · {wall} total',
      'eff.bottleneck': '{phase} takes {share}, the biggest bottleneck',
      'eff.noBottleneck': 'Nothing to split yet',
      'eff.split': 'Time split (along the critical path; the six phases add up to the wall-clock)',
      'eff.phase.plan': 'Plan',
      'eff.phase.wait': 'Wait',
      'eff.phase.implement': 'Implement',
      'eff.phase.review': 'Review',
      'eff.phase.rework': 'Rework',
      'eff.phase.finalize': 'Finalize',
      'eff.timeline': 'Member timeline',
      'eff.timelineHint': 'Phases inside a bar are laid out by duration, not in their real order',
      'eff.timelineHintRecorded': 'Phases inside a bar are drawn at their recorded start and end times',
      'eff.phase.escalated': 'Escalated',
      'eff.critical': 'Critical path: {n} item(s) · {ms}',
      'eff.criticalLegend': 'Critical path',
      'eff.runningLegend': 'In progress',
      'eff.gatedBy': 'Blocked by {id}',
      'eff.unassigned': 'Unassigned',
      'eff.timelineEmpty': 'No work items yet',
      'eff.members': 'Member load',
      'eff.colBusy': 'Busy',
      'eff.colIdle': 'Idle',
      'eff.colShare': 'Busy share',
      'eff.colCalls': 'Model calls',
      'eff.colTokens': 'Tokens',
      'eff.leadShare': 'Lead share of model calls: {share} ({lead} / {total})',
      'eff.leadWakes': 'Lead woken {n} times',
      'eff.optimizations': 'Optimizations applied',
      'eff.optAutoApproved': 'Low-risk auto-approved {n}',
      'eff.optFastPath': 'Fast path {n}',
      'eff.optEarlyStarted': 'Early start {n}',
      'eff.optVerifyCacheHits': 'Verify cache hits {n}',
      'eff.optHostVerifyRuns': 'Host verify runs {n}',
      'eff.optNone': 'No optimization has fired in this run yet',
      'sw.title': 'Switch effects',
      'sw.autoApprove': 'Low-risk auto-approval',
      'sw.earlyStart': 'Early downstream start',
      'sw.fanout': 'Reviewer fan-out',
      'sw.state.on': 'On',
      'sw.state.off': 'Off',
      'sw.state.inert': 'On but cannot fire',
      'sw.state.unknown': 'Not recorded',
      'sw.reason.no-verify-commands': 'No verify commands are configured for this run, so host verify never runs',
      'sw.reason.host-verify-off': 'Host verify is off (hostVerifyOnReport: false)',
      'sw.notFired': 'Not fired yet in this run',
      'sw.autoSummary': '{n} item(s) auto-approved, {n} peer review(s) skipped',
      'sw.earlySummary': '{n} item(s) started early',
      'sw.earlyLead': ', {dur} ahead of upstream approval in total',
      'sw.earlyRow': '{id} ← {from}',
      'sw.earlyRowLead': '{dur} early',
      'sw.earlyRowPending': 'upstream pending approval',
      'sw.verifiedAt': 'verified {sha}',
      'sw.fanoutSummary': 'Up to {limit} reviewers per original reviewer, {n} item(s) reassigned',
      'sw.fanoutRow': '{name} (from {from}): {items}',
      'eff.lowerBound': 'The event log is truncated; counts are lower bounds',
      'eff.tokens': 'Token spend',
      'eff.tokensTotal': 'Total',
      'eff.tokensPerMinute': 'Per minute',
      'eff.historyNote': 'The curve only holds the {n} sample(s) polled since this page opened (at most {max}); a reload clears it',
      'eff.historyWaiting': 'Two samples are needed for a curve; recording starts when this page opens and a reload clears it',
      'eff.seriesNote': 'Curve from {n} samples recorded by the host across the whole run; survives a reload',
      'drawer.reviewStandard': 'Review standard',
      'drawer.complexity': 'Complexity',
      'pipeline.title': 'Collaboration Pipeline',
      'pipeline.planning': 'Planning',
      'pipeline.implementing': 'Implementing',
      'pipeline.reviewing': 'Reviewing',
      'pipeline.reworking': 'Reworking',
      'pipeline.converged': 'Converged',
      'pipeline.stageCount': '{n} item(s)',
      'pipeline.noticeReworking': 'Defects reported, targeted rework in progress',
      'pipeline.noticeConverged': 'All items approved, awaiting final review',
      'pipeline.noticeFinalized': 'Converged and finalized',
      'card.summary': 'Delivery Summary',
      'card.findingLabel': 'Pending Fix',
      'card.findingTooltip': '[{id}] {claim}',
      'card.worktree': 'Worktree',
      'card.merged': 'Merged',
      'git.worktree': 'Worktree Branch',
      'git.worktreePath': 'Worktree Path',
      'git.mergeConflict': 'Merge Conflict',
    }

    // ---------------------------------------------------------------------
    // Status / tone tables (docs/09 §4 visual mapping)
    // ---------------------------------------------------------------------

    const STATUS_TONES = { approved: 'success', in_review: 'brand', running: 'brand', changes_requested: 'warn', escalated: 'error', pending: 'idle' }
    const PHASE_TONES = { planned: 'idle', reviewing: 'brand', converged: 'success', finalized: 'success', aborted: 'error' }
    const MEMBER_TONES = { running: 'brand', inactive: 'idle', provisioning: 'warn', failed: 'error' }
    const VERDICT_TONES = { approve: 'success', approve_with_nits: 'success', request_changes: 'warn', block: 'error' }
    const SEVERITY_TONES = { blocker: 'error', major: 'error', minor: 'warn', nit: 'idle' }
    const EVENT_FAMILIES = ['all', 'review', 'escalation', 'repair', 'report']
    const CHANNEL_KIND_TONES = { note: 'idle', question: 'brand', answer: 'success', proposal: 'warn', objection: 'error', handoff: 'brand', ack: 'idle', status: 'idle' }
    const PROPOSAL_STATUS_TONES = { open: 'brand', accepted: 'success', rejected: 'error', withdrawn: 'idle', escalated: 'error' }
    const VOTE_TONES = { yes: 'success', no: 'error', abstain: 'idle' }
    const REVIEW_REQUEST_TONES = { open: 'warn', accepted: 'success', declined: 'idle' }
    const HANDOFF_TONES = { offered: 'warn', accepted: 'success', declined: 'idle' }
    const PLAN_STATUS_TONES = { pending: 'warn', approved: 'success', rejected: 'error' }
    const STOP_STATUS_TONES = { pending: 'warn', accepted: 'success', rejected: 'error', interrupted: 'idle' }
    const TRANSCRIPT_ROLE_TONES = { user: 'brand', assistant: 'success', system: 'idle', tool: 'warn' }
    const CHANNEL_FILTERS = ['all', 'question', 'answer', 'proposal', 'handoff', 'status']
    const PROPOSAL_BLOCKING_KINDS = ['dod', 'scope', 'replan']
    const FLOW = {
      cardWidth: 208,
      cardHeight: 168,
      /** Shorter cards for items without a Git row: no dead space in the middle. */
      cardHeightNoGit: 150,
      columnGap: 72,
      rowGap: 32,
      padX: 14,
      padTop: 30,
      padBottom: 16,
      loopWidth: 56,
    }

    // ---------------------------------------------------------------------
    // Defensive readers: every snapshot field is optional (docs/09 §4 容错)
    // ---------------------------------------------------------------------

    /** @returns a definite string for visible text. */
    function str(value, fallback) {
      if (typeof value === 'string') return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      return typeof fallback === 'string' ? fallback : ''
    }

    /** @returns a finite number, else `fallback`. */
    function num(value, fallback) {
      if (typeof value === 'number' && Number.isFinite(value)) return value
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value)
        if (Number.isFinite(parsed)) return parsed
      }
      return fallback
    }

    /** @returns the value as an array, else an empty array. */
    function toArray(value) {
      return Array.isArray(value) ? value : []
    }

    /** @returns whether the value is a plain record (not an array, not null). */
    function isRecord(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    /** @returns `[ISO string] -> epoch ms`, `NaN` when unparsable. */
    function parseTime(value) {
      if (typeof value === 'number' && Number.isFinite(value)) return value
      if (typeof value !== 'string' || value === '') return Number.NaN
      const parsed = Date.parse(value)
      return Number.isFinite(parsed) ? parsed : Number.NaN
    }

    /** @returns a one-decimal number for SVG coordinates. */
    function round1(value) {
      return Math.round(value * 10) / 10
    }

    /** @returns a two-decimal number (opacity bands need the extra digit). */
    function round2(value) {
      return Math.round(value * 100) / 100
    }

    /** @returns a cubic path between two anchor points (top-down flow). */
    function linkPath(x1, y1, x2, y2) {
      const mid = (y1 + y2) / 2
      return 'M' + round1(x1) + ',' + round1(y1) + ' C' + round1(x1) + ',' + round1(mid) + ' ' + round1(x2) + ',' + round1(mid) + ' ' + round1(x2) + ',' + round1(y2)
    }

    /**
     * @returns a bowing cubic arc between two peer nodes (percentage space).
     *   `direction` flips the bow so A→B and B→A render as a lens, not a line.
     */
    function peerArc(x1, y1, x2, y2, direction) {
      const dx = x2 - x1
      const dy = y2 - y1
      const length = Math.sqrt(dx * dx + dy * dy)
      if (length === 0) return linkPath(x1, y1, x2, y2)
      const bulge = Math.min(10, Math.max(3, length * 0.12)) * (direction >= 0 ? 1 : -1)
      const controlX = (x1 + x2) / 2 + (-dy / length) * bulge
      const controlY = (y1 + y2) / 2 + (dx / length) * bulge
      const c1x = x1 + (2 / 3) * (controlX - x1)
      const c1y = y1 + (2 / 3) * (controlY - y1)
      const c2x = x2 + (2 / 3) * (controlX - x2)
      const c2y = y2 + (2 / 3) * (controlY - y2)
      return 'M' + round1(x1) + ',' + round1(y1) + ' C' + round1(c1x) + ',' + round1(c1y) + ' ' + round1(c2x) + ',' + round1(c2y) + ' ' + round1(x2) + ',' + round1(y2)
    }

    /**
     * @returns an orthogonal routed review link: drop to a shared lane, run
     *   horizontally, then drop into the item. Long diagonals read as noise.
     */
    function reviewPath(x1, y1, x2, y2, laneY) {
      const lane = Number.isFinite(laneY) ? laneY : (y1 + y2) / 2
      return 'M' + round1(x1) + ',' + round1(y1) + ' L' + round1(x1) + ',' + round1(lane) +
        ' L' + round1(x2) + ',' + round1(lane) + ' L' + round1(x2) + ',' + round1(y2)
    }

    /** @returns a human message for a thrown value. */
    function messageOf(cause) {
      if (cause instanceof Error) return cause.message
      if (cause && typeof cause === 'object' && typeof cause.message === 'string') return cause.message
      return str(cause, 'unknown error')
    }

    /** Wrap the framework `t` so a missing key never leaks a raw namespace key. */
    function makeTr(t) {
      const translate = typeof t === 'function' ? t : null
      return function tr(key, params, fallback) {
        if (translate !== null) {
          let value
          try {
            value = translate(key, params)
          } catch (ignored) {
            value = undefined
          }
          if (typeof value === 'string' && value.length > 0 && value !== key) return value
        }
        return typeof fallback === 'string' ? fallback : key
      }
    }

    /**
     * @returns a cutoff label for one proposal deadline: the remaining time
     *   while it is still running, the elapsed time once it has passed.
     */
    function deadlineLabel(deadlineMs, nowMs, tr) {
      if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) return ''
      const delta = deadlineMs - nowMs
      if (delta > 0) {
        const seconds = Math.ceil(delta / 1000)
        if (seconds < 60) return tr('proposal.deadline', { when: tr('time.secondsLeft', { n: seconds }) })
        const minutes = Math.ceil(delta / 60000)
        if (minutes < 60) return tr('proposal.deadline', { when: tr('time.minutesLeft', { n: minutes }) })
        return tr('proposal.deadline', { when: tr('time.hoursLeft', { n: Math.ceil(delta / 3600000) }) })
      }
      return tr('proposal.deadlineExpired', { when: relativeTime(deadlineMs, nowMs, tr) })
    }

    /** @returns the local datetime of one instant for a tooltip; '' when unknown. */
    function absoluteTime(atMs) {
      if (!Number.isFinite(atMs) || atMs <= 0) return ''
      try {
        return new Date(atMs).toLocaleString()
      } catch (ignored) {
        return ''
      }
    }

    /** @returns a short relative-time label (`n 秒前` / `n 分钟前`). */
    function relativeTime(atMs, nowMs, tr) {
      if (!Number.isFinite(atMs) || atMs <= 0) return ''
      const seconds = Math.max(0, Math.floor((nowMs - atMs) / 1000))
      if (seconds < 60) return tr('time.secondsAgo', { n: seconds })
      return tr('time.minutesAgo', { n: Math.floor(seconds / 60) })
    }

    /** @returns one of `review` / `escalation` / `repair` / `report` / `other`. */
    function eventFamily(type) {
      const value = str(type).toLowerCase()
      if (value.indexOf('review') !== -1) return 'review'
      if (value.indexOf('escalat') !== -1) return 'escalation'
      if (value.indexOf('repair') !== -1) return 'repair'
      if (value.indexOf('report') !== -1) return 'report'
      return 'other'
    }

    /** @returns the normalized item status (unknown values read as pending). */
    function normalizeStatus(value) {
      const status = str(value, 'pending')
      return Object.prototype.hasOwnProperty.call(STATUS_TONES, status) ? status : 'pending'
    }

    /** @returns the tone class suffix for one item status. */
    function statusTone(status) {
      return STATUS_TONES[status] || 'idle'
    }

    /** @returns the translated label of one item status. */
    function statusLabel(tr, status) {
      return tr('status.' + status, undefined, tr('status.unknown'))
    }

    /** @returns one translated member-status label. */
    function memberStatusLabel(tr, status) {
      const key = 'member.status.' + str(status, 'inactive')
      return tr(key, undefined, tr('common.unknown'))
    }

    /** @returns the tone used by one member-status node. */
    function memberTone(status) {
      return MEMBER_TONES[str(status)] || 'idle'
    }

    /** @returns a translated spawn-context label (`fresh` / `fork`). */
    function contextLabel(tr, context) {
      const value = str(context, 'fresh')
      return tr('member.context.' + value, undefined, value)
    }

    /** @returns a translated phase label. */
    function phaseLabel(tr, phase) {
      const key = 'phase.' + str(phase, 'unknown')
      return tr(key, undefined, tr('phase.unknown'))
    }

    /** @returns the tone used by one phase badge. */
    function phaseTone(phase) {
      return PHASE_TONES[str(phase)] || 'idle'
    }

    /** @returns a translated escalation-kind label. */
    function escalationKindLabel(tr, kind) {
      const key = 'escalations.kind.' + str(kind, 'unknown')
      return tr(key, undefined, tr('escalations.kind.unknown'))
    }

    /** @returns a translated finding-resolution label (`null` reads as none). */
    function resolutionLabel(tr, resolution) {
      const value = str(resolution)
      if (value === '') return tr('common.none')
      return tr('drawer.resolution.' + value, undefined, value)
    }

    /** @returns a translated channel-message-kind label (docs/12 §2). */
    function channelKindLabel(tr, kind) {
      const value = str(kind, 'note')
      return tr('channel.kind.' + value, undefined, tr('channel.kind.unknown'))
    }

    /** @returns a translated proposal-kind label. */
    function proposalKindLabel(tr, kind) {
      const value = str(kind, 'dod')
      return tr('proposal.kind.' + value, undefined, tr('proposal.kind.unknown'))
    }

    /** @returns a translated proposal-status label. */
    function proposalStatusLabel(tr, status) {
      const value = str(status, 'open')
      return tr('proposal.status.' + value, undefined, tr('proposal.status.unknown'))
    }

    /** @returns a translated review-request status label. */
    function reviewRequestStatusLabel(tr, status) {
      const value = str(status, 'open')
      return tr('drawer.review.status.' + value, undefined, value)
    }

    /** @returns a translated handoff status label. */
    function handoffStatusLabel(tr, status) {
      const value = str(status, 'offered')
      return tr('drawer.handoff.status.' + value, undefined, value)
    }

    /** @returns `yes` / `no` / `abstain` (unknown votes read as abstain). */
    /** @returns the plan status label (docs/19 §4). */
    function planStatusLabel(tr, status) {
      if (status === 'approved') return tr('plan.approved')
      if (status === 'rejected') return tr('plan.rejected')
      return tr('plan.pending')
    }

    /** @returns the transcript role label (docs/21). */
    function transcriptRoleLabel(tr, role) {
      if (role === 'user') return tr('member.role.user')
      if (role === 'assistant') return tr('member.role.assistant')
      if (role === 'tool') return tr('member.role.tool')
      return tr('member.role.system')
    }

    /** @returns the stop status label (docs/19 §2). */
    function stopStatusLabel(tr, status) {
      if (status === 'accepted') return tr('member.stop.accepted')
      if (status === 'rejected') return tr('member.stop.rejected')
      if (status === 'interrupted') return tr('member.stop.interrupted')
      return tr('member.stop.pending')
    }

    function normalizeVoteValue(value) {
      const vote = str(value, 'abstain')
      return vote === 'yes' || vote === 'no' || vote === 'abstain' ? vote : 'abstain'
    }

    // ---------------------------------------------------------------------
    // Snapshot normalization (never throws; all fields optional)
    // ---------------------------------------------------------------------

    function normalizeTeam(snapshot) {
      const team = snapshot && typeof snapshot === 'object' ? snapshot.team : null
      const rawMe = team && typeof team === 'object' ? team.me : null
      const me = rawMe && typeof rawMe === 'object' ? { name: str(rawMe.name), role: str(rawMe.role) } : null
      const members = toArray(team && team.members)
        .filter((member) => member && typeof member === 'object')
        .slice(0, MAX_MEMBERS)
        .map((member) => ({
          name: str(member.name, '?'),
          role: str(member.role, 'teammate'),
          status: str(member.status, 'inactive'),
          context: str(member.context, 'fresh'),
        }))
      const tasks = toArray(team && team.tasks).filter((task) => task && typeof task === 'object')
      return { me, members, tasks }
    }

    function normalizeReviews(raw) {
      const reviews = raw && typeof raw === 'object' ? raw : {}
      return {
        reworkRounds: num(reviews.reworkRounds, 0),
        submittedRounds: num(reviews.submittedRounds, 0),
        maxRounds: num(reviews.maxRounds, 2),
        pendingReviewer: reviews.pendingReviewer === null || reviews.pendingReviewer === undefined ? '' : str(reviews.pendingReviewer),
        verdicts: toArray(reviews.verdicts),
        records: toArray(reviews.records),
      }
    }

    function normalizeRepairLog(item) {
      const entries = toArray(item.repairLog)
      if (entries.length > 0) return entries
      const legacy = toArray(item.repairHistory)
      return legacy
    }

    function normalizeItem(raw, runGit) {
      const item = raw && typeof raw === 'object' ? raw : {}
      return {
        id: str(item.id, '?'),
        subject: str(item.subject),
        owner: str(item.owner),
        role: str(item.role, 'implementer'),
        status: normalizeStatus(item.status),
        wave: num(item.wave, 1),
        writeScopes: toArray(item.writeScopes).map((value) => str(value)).filter(Boolean),
        blockedBy: toArray(item.blockedBy).map((value) => str(value)).filter(Boolean),
        definitionOfDone: toArray(item.definitionOfDone).map((value) => str(value)).filter(Boolean),
        reviewers: toArray(item.reviewers).map((value) => str(value)).filter(Boolean),
        needsReview: item.needsReview !== false,
        complexity: str(item.complexity, 'normal'),
        reviewDepth: str(item.reviewDepth),
        reviewProfile: str(item.reviewProfile),
        task: item.task && typeof item.task === 'object' ? item.task : null,
        report: item.report && typeof item.report === 'object' ? item.report : null,
        reviews: normalizeReviews(item.reviews),
        openFindings: num(item.openFindings, 0),
        override: typeof item.override === 'string' && item.override !== '' ? item.override : null,
        repairLog: normalizeRepairLog(item),
        assignment: str(item.assignment, 'lead') === 'open' ? 'open' : 'lead',
        claim: normalizeClaimOrNull(item.claim),
        reviewRequests: toArray(item.reviewRequests).filter(isRecord).map(normalizeReviewRequest),
        handoffs: toArray(item.handoffs).filter(isRecord).map(normalizeHandoff),
        thread: toArray(item.thread).filter(isRecord).map(normalizeChannelEntry),
        openProposals: num(item.openProposals, 0),
        // docs/14 §4: peers may create items mid-run; planned items keep the default.
        origin: str(item.origin, 'plan') === 'member' ? 'member' : 'plan',
        createdBy: str(item.createdBy),
        git: normalizeGit(item.git, runGit),
        plan: normalizePlan(item.plan),
        handoffPacket: normalizeHandoffPacket(item.handoffPacket),
        summaryPreview:
          typeof item.summaryPreview === 'string' && item.summaryPreview.trim() !== ''
            ? item.summaryPreview.trim()
            : item.report && typeof item.report.summary === 'string' && item.report.summary.trim() !== ''
              ? item.report.summary.trim().slice(0, 140)
              : null,
        latestFinding:
          item.latestFinding && typeof item.latestFinding === 'object'
            ? {
                id: str(item.latestFinding.id),
                severity: str(item.latestFinding.severity, 'major'),
                file: str(item.latestFinding.file),
                line: num(item.latestFinding.line, Number.NaN),
                claim: str(item.latestFinding.claim),
              }
            : null,
      }
    }

    /**
     * @returns the normalized `items[].git` block, or null when the item has no
     *   git record. Only the item record gates the badges; the run-level record
     *   (`run.git`: branch/base/pushedAt/pr/mergedAt) fills in what the item
     *   record does not carry — that is how the Host aggregates a run that uses
     *   one branch and one pull request for several items (docs/16 §2.3).
     */
    function normalizeGit(raw, runGit) {
      if (!isRecord(raw)) return null
      const run = isRecord(runGit) ? runGit : {}
      const verify = isRecord(raw.verify)
        ? {
            ok: raw.verify.ok === true,
            at: parseTime(raw.verify.at),
            results: toArray(raw.verify.results)
              .filter(isRecord)
              .slice(-4)
              .map((result) => ({ command: str(result.command), exitCode: num(result.exitCode, Number.NaN) })),
          }
        : null
      const prRaw = isRecord(raw.pr) ? raw.pr : isRecord(run.pr) ? run.pr : null
      const pr =
        prRaw === null
          ? null
          : { url: str(prRaw.url), number: num(prRaw.number, Number.NaN), mode: str(prRaw.mode), status: str(prRaw.status) }
      const declaredPush = raw.pushed
      const pushed =
        declaredPush === true ||
        (declaredPush === undefined && (Number.isFinite(parseTime(run.pushedAt)) || str(run.pushedSha) !== ''))
      const itemMerged = parseTime(raw.mergedAt)
      return {
        branch: str(raw.branch, str(run.branch)),
        base: str(raw.base, str(run.base)),
        sha: str(raw.sha, str(run.pushedSha)),
        remote: str(raw.remote, str(run.remote)),
        pushed,
        verify,
        pr,
        prReview: isRecord(raw.prReview) ? { verdict: str(raw.prReview.verdict), mode: str(raw.prReview.mode) } : null,
        mergedAt: Number.isFinite(itemMerged) ? itemMerged : parseTime(run.mergedAt),
        commits: toArray(raw.commits).length,
        worktree: str(raw.worktree),
        worktreeBranch: str(raw.worktreeBranch),
        worktreePath: str(raw.worktreePath),
        worktreeMerged: raw.worktreeMerged === true || Number.isFinite(parseTime(raw.worktreeMergedAt)),
        worktreeMergedAt: parseTime(raw.worktreeMergedAt),
        worktreePresynced: raw.worktreePresynced === true || Number.isFinite(parseTime(raw.worktreePresyncedAt)),
        worktreePresyncedAt: parseTime(raw.worktreePresyncedAt),
        worktreeMergeError: str(raw.worktreeMergeError),
      }
    }

    /** @returns the run-level git record (`run.git`), or null when absent. */
    function normalizeRunGit(run) {
      return isRecord(run) && isRecord(run.git) ? run.git : null
    }

    /** @returns the run's items with their git records enriched from `run.git`. */
    function normalizeRunItems(run) {
      const runGit = normalizeRunGit(run)
      return toArray(run && run.items).map((item) => normalizeItem(item, runGit))
    }

    /** @returns the normalized `items[].plan` block (docs/19 §4), or null. */
    function normalizePlan(raw) {
      if (!isRecord(raw)) return null
      const status = str(raw.status)
      return {
        steps: toArray(raw.steps)
          .map((step) => str(step))
          .filter((step) => step !== ''),
        files: toArray(raw.files)
          .map((file) => str(file))
          .filter((file) => file !== ''),
        risks: toArray(raw.risks)
          .map((risk) => str(risk))
          .filter((risk) => risk !== ''),
        status: status === 'pending' || status === 'approved' || status === 'rejected' ? status : null,
        decidedBy: str(raw.decidedBy),
        reason: str(raw.reason),
        submittedBy: str(raw.submittedBy),
        submittedAt: parseTime(raw.submittedAt),
        decidedAt: parseTime(raw.decidedAt),
      }
    }

    /** @returns the normalized handoffPacket block, or null. */
    function normalizeHandoffPacket(raw) {
      if (!isRecord(raw)) return null
      const contractId = str(raw.contractId || raw.contract_id)
      if (!contractId) return null
      const val = isRecord(raw.validation) ? raw.validation : null
      return {
        contractId,
        entry: str(raw.entry) || null,
        exports: toArray(raw.exports).map((v) => str(v)).filter(Boolean),
        notes: typeof raw.notes === 'string' && raw.notes.trim() !== '' ? raw.notes.trim() : null,
        validation: val
          ? {
              ok: val.ok === true,
              missing: toArray(val.missing).map((v) => str(v)).filter(Boolean),
              error: str(val.error) || null,
            }
          : null,
      }
    }

    /** @returns the normalized stop request (docs/19 §2). */
    function normalizeStop(raw) {
      const stop = isRecord(raw) ? raw : {}
      const status = str(stop.status)
      return {
        id: str(stop.id),
        at: parseTime(stop.at),
        by: str(stop.by),
        target: str(stop.target),
        mode: str(stop.mode) === 'interrupt' ? 'interrupt' : 'graceful',
        status: status === 'accepted' || status === 'rejected' || status === 'interrupted' ? status : 'pending',
        reason: str(stop.reason),
        decidedAt: parseTime(stop.decidedAt),
      }
    }

    /**
     * @returns the normalized transcript block (docs/21). The Host projects the
     *   session log best-effort, so a missing/blocked block degrades to
     *   "unavailable" instead of hiding the whole member view.
     */
    function normalizeTranscript(raw) {
      if (!isRecord(raw)) return { available: false, messages: [], truncated: false, totalEvents: 0, error: '' }
      const messages = toArray(raw.messages)
        .filter(isRecord)
        .map((message) => {
          const seq = num(message.seq, Number.NaN)
          return {
            seq: Number.isFinite(seq) ? seq : null,
            role: str(message.role) === 'user' || str(message.role) === 'assistant' || str(message.role) === 'tool' ? str(message.role) : 'system',
            text: str(message.text),
          }
        })
        .filter((message) => message.text !== '')
      return {
        available: raw.available === true,
        messages,
        truncated: raw.truncated === true,
        totalEvents: num(raw.totalEvents, 0),
        error: str(raw.error),
      }
    }

    /** @returns the normalized payload of the member route (docs/19 §5). */
    function normalizeMemberView(raw) {
      const member = isRecord(raw) ? raw : {}
      const stop = isRecord(member.stop) ? member.stop : null
      const plan = isRecord(member.plan) ? member.plan : null
      const roleDefinition = isRecord(member.roleDefinition) ? member.roleDefinition : null
      return {
        name: str(member.name),
        role: str(member.role),
        status: str(member.status),
        context: str(member.context),
        currentItems: toArray(member.currentItems)
          .filter(isRecord)
          .map((item) => ({ id: str(item.id), subject: str(item.subject), status: str(item.status), role: str(item.role) })),
        recentActivity: toArray(member.recentActivity)
          .filter(isRecord)
          .map((event) => ({ at: parseTime(event.at), type: str(event.type), detail: str(event.detail) })),
        channel: toArray(member.channel)
          .filter(isRecord)
          .map((entry) => ({
            id: str(entry.id),
            at: parseTime(entry.at),
            from: str(entry.from),
            to: str(entry.to),
            kind: str(entry.kind),
            text: str(entry.text),
            itemId: str(entry.itemId !== undefined ? entry.itemId : entry.item_id),
          })),
        stop:
          stop === null
            ? null
            : {
                id: str(stop.id),
                status: str(stop.status, 'pending'),
                at: parseTime(stop.at),
                reason: str(stop.reason),
                mode: str(stop.mode),
              },
        plan: plan === null ? null : { itemId: str(plan.itemId), status: str(plan.status) },
        transcript: normalizeTranscript(member.transcript),
        roleDefinition:
          roleDefinition === null
            ? null
            : { role: str(roleDefinition.role), provider: str(roleDefinition.provider), prompt: str(roleDefinition.prompt) },
      }
    }

    function normalizeReport(raw) {
      if (!raw || typeof raw !== 'object') return null
      return {
        summary: str(raw.summary),
        files: toArray(raw.files).map((value) => str(value)).filter(Boolean),
        commands: toArray(raw.commands)
          .filter((command) => command && typeof command === 'object')
          .map((command) => ({
            command: str(command.command),
            exitCode: command.exitCode === null || command.exitCode === undefined ? null : num(command.exitCode, Number.NaN),
            note: typeof command.note === 'string' && command.note !== '' ? command.note : '',
          })),
        evidence: toArray(raw.evidence).map((value) => str(value)).filter(Boolean),
        risks: toArray(raw.risks).map((value) => str(value)).filter(Boolean),
        openQuestions: toArray(raw.openQuestions).map((value) => str(value)).filter(Boolean),
        deviation: str(raw.deviation),
        submittedAt: str(raw.submittedAt),
      }
    }

    function normalizeRecord(raw) {
      const record = raw && typeof raw === 'object' ? raw : {}
      return {
        round: num(record.round, 0),
        reviewer: str(record.reviewer),
        status: str(record.status),
        verdict: str(record.verdict),
        summary: str(record.summary),
        findings: toArray(record.findings)
          .filter((finding) => finding && typeof finding === 'object')
          .map((finding) => ({
            id: str(finding.id),
            severity: str(finding.severity, 'nit'),
            file: str(finding.file),
            line: finding.line === null || finding.line === undefined ? Number.NaN : num(finding.line, Number.NaN),
            claim: str(finding.claim),
            suggestion: str(finding.suggestion),
            resolution: typeof finding.resolution === 'string' ? finding.resolution : '',
          })),
      }
    }

    function normalizeGate(run) {
      const gate = run && typeof run === 'object' && run.gate && typeof run.gate === 'object' ? run.gate : null
      if (gate === null) return null
      return {
        pass: gate.pass === true,
        evaluatedAt: str(gate.evaluatedAt),
        itemGates: toArray(gate.itemGates)
          .filter((entry) => entry && typeof entry === 'object')
          .map((entry) => ({
            id: str(entry.id, '?'),
            pass: entry.pass === true,
            overridden: entry.overridden === true,
            overrideReason: str(entry.overrideReason),
            waived: toArray(entry.waived).map((value) => str(value)).filter(Boolean),
            failures: toArray(entry.failures).map((value) => str(value)).filter(Boolean),
            warnings: toArray(entry.warnings).map((value) => str(value)).filter(Boolean),
          })),
        teamFailures: toArray(gate.teamFailures).map((value) => str(value)).filter(Boolean),
        blockingEscalations: toArray(gate.blockingEscalations).map((value) => str(value)).filter(Boolean),
      }
    }

    function normalizeEscalation(raw) {
      const escalation = raw && typeof raw === 'object' ? raw : {}
      return {
        id: str(escalation.id, '?'),
        kind: str(escalation.kind, 'decision'),
        subject: str(escalation.subject),
        detail: str(escalation.detail),
        blocking: escalation.blocking === true,
        itemId: str(escalation.itemId),
        createdBy: str(escalation.createdBy),
        resolved: escalation.resolved === true,
        resolution: str(escalation.resolution),
        resolvedBy: str(escalation.resolvedBy),
        resolvedAt: str(escalation.resolvedAt),
      }
    }

    function normalizeEvent(raw) {
      const event = raw && typeof raw === 'object' ? raw : {}
      return {
        at: parseTime(event.at),
        type: str(event.type, '?'),
        actor: str(event.actor),
        detail: str(event.detail),
      }
    }

    function normalizeArtifacts(run) {
      const artifacts = run && typeof run === 'object' && run.artifacts && typeof run.artifacts === 'object' ? run.artifacts : {}
      return {
        root: str(artifacts.root),
        statePath: str(artifacts.statePath),
        reportPath: str(artifacts.reportPath),
      }
    }

    function normalizeDiagnostics(snapshot) {
      const diagnostics = snapshot && typeof snapshot === 'object' && snapshot.diagnostics && typeof snapshot.diagnostics === 'object' ? snapshot.diagnostics : {}
      return {
        boardSource: str(diagnostics.boardSource, 'missing'),
        warnings: toArray(diagnostics.warnings).map((value) => str(value)).filter(Boolean).slice(0, 8),
      }
    }

    // ---------------------------------------------------------------------
    // Peer collaboration (docs/12 §5): one channel, proposals with tallies,
    // open queue, review invitations, handoffs, and peer-message edges.
    // Every field is optional so a v1 snapshot renders the v1 board.
    // ---------------------------------------------------------------------

    function normalizeChannelEntry(raw) {
      const entry = isRecord(raw) ? raw : {}
      const refs = isRecord(entry.refs) ? entry.refs : {}
      return {
        id: str(entry.id, '?'),
        at: parseTime(entry.at),
        from: str(entry.from, '?'),
        to: str(entry.to, 'team'),
        kind: str(entry.kind, 'note'),
        text: str(entry.text),
        itemId: str(entry.itemId, str(refs.itemId)),
        findingId: str(entry.findingId, str(refs.findingId)),
        proposalId: str(entry.proposalId, str(refs.proposalId)),
        replyTo: str(entry.replyTo),
      }
    }

    function normalizeVote(raw) {
      const vote = isRecord(raw) ? raw : {}
      return {
        by: str(vote.by, '?'),
        at: parseTime(vote.at),
        vote: normalizeVoteValue(vote.vote),
        comment: str(vote.comment),
      }
    }

    function normalizeProposal(raw) {
      const proposal = isRecord(raw) ? raw : {}
      const votes = toArray(proposal.votes).filter(isRecord).map(normalizeVote)
      const tallyRaw = isRecord(proposal.tally) ? proposal.tally : {}
      const tally = {
        yes: num(tallyRaw.yes, votes.filter((vote) => vote.vote === 'yes').length),
        no: num(tallyRaw.no, votes.filter((vote) => vote.vote === 'no').length),
        abstain: num(tallyRaw.abstain, votes.filter((vote) => vote.vote === 'abstain').length),
        affected: num(tallyRaw.affected, votes.length),
        total: num(tallyRaw.total, Math.max(num(tallyRaw.affected, votes.length), votes.length)),
      }
      return {
        id: str(proposal.id, '?'),
        at: parseTime(proposal.at),
        by: str(proposal.by, '?'),
        kind: str(proposal.kind, 'unknown'),
        itemId: str(proposal.itemId),
        text: str(proposal.text),
        status: str(proposal.status, 'open'),
        votes,
        tally,
        resolvedAt: parseTime(proposal.resolvedAt),
        resolution: str(proposal.resolution),
        // docs/14 §2: liveness fields (absent on older boards).
        deadline: parseTime(proposal.deadline),
        autoResolved: proposal.autoResolved === true,
        quorum: num(proposal.quorum, Number.NaN),
      }
    }

    function normalizeClaim(raw) {
      const claim = isRecord(raw) ? raw : {}
      const lease = num(claim.leaseMinutes, Number.NaN)
      return {
        by: str(claim.by),
        at: parseTime(claim.at),
        leaseMinutes: Number.isFinite(lease) ? lease : null,
        note: str(claim.note),
      }
    }

    /** @returns the claim, or null when the item is unclaimed/malformed. */
    function normalizeClaimOrNull(raw) {
      if (!isRecord(raw)) return null
      const claim = normalizeClaim(raw)
      return claim.by === '' ? null : claim
    }

    function normalizeReviewRequest(raw) {
      const request = isRecord(raw) ? raw : {}
      const status = str(request.status, 'open')
      return {
        by: str(request.by, '?'),
        at: parseTime(request.at),
        reviewer: str(request.reviewer),
        status: status === 'open' || status === 'accepted' || status === 'declined' ? status : 'open',
        respondedAt: parseTime(request.respondedAt),
        response: str(request.response),
      }
    }

    function normalizeHandoff(raw) {
      const handoff = isRecord(raw) ? raw : {}
      const status = str(handoff.status, 'offered')
      return {
        itemId: str(handoff.itemId),
        by: str(handoff.by, '?'),
        at: parseTime(handoff.at),
        to: str(handoff.to, '?'),
        reason: str(handoff.reason),
        status: status === 'offered' || status === 'accepted' || status === 'declined' ? status : 'offered',
        respondedAt: parseTime(handoff.respondedAt),
      }
    }

    function normalizePeerEdge(raw) {
      const edge = isRecord(raw) ? raw : {}
      return {
        from: str(edge.from, '?'),
        to: str(edge.to, '?'),
        count: Math.max(1, num(edge.count, 1)),
        kinds: toArray(edge.kinds).map((value) => str(value)).filter(Boolean),
      }
    }

    function normalizePendingReview(raw) {
      const pending = isRecord(raw) ? raw : {}
      return {
        itemId: str(pending.itemId),
        requestedBy: str(pending.requestedBy, '?'),
        reviewer: str(pending.reviewer),
        at: parseTime(pending.at),
      }
    }

    /** @returns the normalized `run.collaboration` block (`present=false` for v1). */
    function normalizeCollaboration(run) {
      const raw = isRecord(run) && isRecord(run.collaboration) ? run.collaboration : null
      if (raw === null) {
        return { channel: [], proposals: [], openQueue: [], pendingReviews: [], handoffs: [], edges: [], stops: [] }
      }
      return {
        channel: toArray(raw.channel).filter(isRecord).map(normalizeChannelEntry),
        proposals: toArray(raw.proposals).filter(isRecord).map(normalizeProposal),
        openQueue: toArray(raw.openQueue).map((value) => str(value)).filter(Boolean),
        pendingReviews: toArray(raw.pendingReviews).filter(isRecord).map(normalizePendingReview),
        handoffs: toArray(raw.handoffs).filter(isRecord).map(normalizeHandoff),
        edges: toArray(raw.edges).filter(isRecord).map(normalizePeerEdge),
        stops: toArray(raw.stops).filter(isRecord).map(normalizeStop),
      }
    }

    // ---------------------------------------------------------------------
    // Layout: execution flow (wave columns) and collaboration topology
    // ---------------------------------------------------------------------

    /**
     * Order the work items into columns: `run.waves` first (Host-computed),
     * then any item the Host did not place (dependency cycle / older board)
     * grouped by its own numeric wave so nothing silently disappears.
     * @returns `[{ label, items }]`.
     */
    function computeColumns(run) {
      const items = normalizeRunItems(run).slice(0, MAX_ITEMS)
      const byId = new Map()
      for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item)
      const columns = []
      const placed = new Set()
      toArray(run && run.waves).forEach((wave, waveIndex) => {
        const waveItems = []
        for (const rawId of toArray(wave)) {
          const id = str(rawId)
          const item = byId.get(id)
          if (item === undefined || placed.has(id)) continue
          placed.add(id)
          waveItems.push(item)
        }
        if (waveItems.length > 0) columns.push({ label: waveIndex + 1, items: waveItems })
      })
      const leftovers = items.filter((item) => !placed.has(item.id))
      if (leftovers.length > 0) {
        const groups = new Map()
        for (const item of leftovers) {
          const wave = num(item.wave, 0)
          const key = String(wave)
          if (!groups.has(key)) groups.set(key, { label: wave, items: [] })
          groups.get(key).items.push(item)
        }
        const sorted = [...groups.values()].sort((left, right) => left.label - right.label)
        for (const group of sorted) columns.push(group)
      }
      return columns
    }

    /**
     * Absolute layout of the flow canvas: one column per wave, one row per
     * item, cubic dependency arrows, and a review self-loop per reviewed item.
     * @returns `{ columns, cards, edges, loops, width, height }`.
     */
    function computeFlowLayout(run) {
      const columns = computeColumns(run)
      const cards = []
      const positions = new Map()
      let maxRows = 0
      columns.forEach((column, columnIndex) => {
        if (column.items.length > maxRows) maxRows = column.items.length
        column.items.forEach((item, rowIndex) => {
          const x = FLOW.padX + columnIndex * (FLOW.cardWidth + FLOW.columnGap)
          const y = FLOW.padTop + rowIndex * (FLOW.cardHeight + FLOW.rowGap)
          // Rows keep the full card height; a card without a Git row is simply
          // shorter, which removes the dead space above its bottom-anchored flags.
          const height = item.git === null ? FLOW.cardHeightNoGit : FLOW.cardHeight
          if (!positions.has(item.id)) positions.set(item.id, { x, y, height })
          cards.push({ key: 'card-' + item.id, item, x, y, height })
        })
      })
      const width = columns.length === 0 ? 0 : FLOW.padX * 2 + columns.length * FLOW.cardWidth + (columns.length - 1) * FLOW.columnGap + FLOW.loopWidth
      const height = columns.length === 0 ? 0 : FLOW.padTop + maxRows * FLOW.cardHeight + Math.max(0, maxRows - 1) * FLOW.rowGap + FLOW.padBottom
      // Dependencies are a relation list plus per-card chips now: long curved
      // arrows crossed cards as soon as a run had more than a few items.
      const edges = []
      const relations = []
      const children = new Map()
      for (const card of cards) {
        for (const dependencyId of card.item.blockedBy) {
          if (!positions.has(dependencyId)) continue
          relations.push({ key: 'dep-' + dependencyId + '-' + card.item.id, from: dependencyId, to: card.item.id })
          if (!children.has(dependencyId)) children.set(dependencyId, [])
          children.get(dependencyId).push(card.item.id)
        }
      }
      for (const card of cards) card.unlocks = children.get(card.item.id) || []
      const loops = []
      for (const card of cards) {
        const reviews = card.item.reviews
        const reviewed = reviews.submittedRounds > 0 || reviews.reworkRounds > 0 || reviews.pendingReviewer !== ''
        if (!reviewed) continue
        const startX = card.x + FLOW.cardWidth
        const cardHeight = Number.isFinite(card.height) ? card.height : FLOW.cardHeight
        const midY = card.y + cardHeight / 2
        loops.push({
          key: 'loop-' + card.item.id,
          d: 'M' + round1(startX) + ',' + round1(midY - 15) + ' C' + round1(startX + 26) + ',' + round1(midY - 15) + ' ' + round1(startX + 26) + ',' + round1(midY + 15) + ' ' + round1(startX) + ',' + round1(midY + 15),
          labelX: startX + 28,
          labelY: midY + 3,
          label: 'R' + reviews.submittedRounds + '/' + reviews.maxRounds,
        })
      }
      return { columns, cards, edges, relations, loops, width, height }
    }

    /**
     * Distribute `count` nodes over one or two rows inside a percentage box.
     * @returns `{ nodes: [{ x, y }] (0..100 percentage coordinates), perRow }`.
     */
    function spreadNodes(count, singleRowY, firstRowY, secondRowY, margin = 7) {
      if (count <= 0) return { nodes: [], perRow: 1 }
      const rows = count > 6 ? 2 : 1
      const perRow = Math.ceil(count / rows)
      const nodes = []
      for (let index = 0; index < count; index += 1) {
        const row = Math.min(rows - 1, Math.floor(index / perRow))
        const inRow = index - row * perRow
        const countInRow = Math.min(perRow, count - row * perRow)
        const x = countInRow <= 1 ? 50 : margin + (inRow * (100 - margin * 2)) / (countInRow - 1)
        const y = rows === 1 ? singleRowY : row === 0 ? firstRowY : secondRowY
        nodes.push({ x: round1(x), y })
      }
      return { nodes, perRow }
    }

    /**
     * Width cap (percentage) that keeps `perRow` nodes from overlapping.
     * @returns the `max-width` percentage for one node in the row.
     */
    function nodeWidth(perRow, cap, floor) {
      if (perRow <= 1) return cap
      const gap = 86 / (perRow - 1)
      return Math.min(cap, Math.max(floor, gap * 0.9))
    }

    /**
     * Percentage layout for the topology panel: Lead on top, members in the
     * middle band, work items at the bottom, with Lead→member, owner→item, and
     * reviewer→item links.
     * @returns `{ lead, memberNodes, itemNodes, edges }`.
     */
    /**
     * Split the roster into participants (members with work/review/channel
     * activity, plus anyone not idle) and the idle members to fold into one node.
     * @returns `{ participants, idle }` member records.
     */
    function splitParticipants(team, items, collaboration) {
      const leadName = team.me && team.me.name ? team.me.name : ''
      const active = new Set()
      const mark = (name) => {
        const value = str(name)
        if (value !== '') active.add(value)
      }
      for (const item of items) {
        mark(item.owner)
        for (const reviewer of item.reviewers) mark(reviewer)
        if (item.claim !== null) mark(item.claim.by)
        for (const request of item.reviewRequests) {
          mark(request.by)
          mark(request.reviewer)
        }
        for (const handoff of item.handoffs) {
          mark(handoff.by)
          mark(handoff.to)
        }
      }
      if (isRecord(collaboration)) {
        // Deliberately NOT `collaboration.edges`: a `to:"team"` broadcast fans
        // out into an edge to every roster member, so trusting edges would
        // promote silent/idle members back into the drawn set.
        for (const entry of collaboration.channel) {
          mark(entry.from)
          if (entry.to !== 'team') mark(entry.to)
        }
        for (const pending of collaboration.pendingReviews) mark(pending.requestedBy)
        for (const handoff of collaboration.handoffs) {
          mark(handoff.by)
          mark(handoff.to)
        }
        for (const proposal of collaboration.proposals) mark(proposal.by)
      }
      const participants = []
      const idle = []
      for (const member of team.members) {
        // The Lead already owns its own node; folding it into 「空闲 N 人」
        // would double-count the Lead and inflate the idle number.
        if (member.name === '' || (leadName !== '' && member.name === leadName)) continue
        const busy = member.status !== 'inactive' || active.has(member.name)
        if (busy) participants.push(member)
        else idle.push(member)
      }
      return { participants, idle }
    }

    function computeTopology(team, items, collaboration) {
      const leadName = team.me && team.me.name ? team.me.name : ''
      const lead = { x: 50, y: 8, name: leadName }
      const split = splitParticipants(team, items, collaboration)
      // Defensive cap: the layout supports two rows, so keep the drawn set bounded.
      const participants = split.participants.slice(0, 12)
      const memberSpread = spreadNodes(participants.length, 34, 26, 42, 10)
      const memberRows = participants.length > 6 ? 2 : 1
      // docs/19 §2: a pending graceful stop marks its target with a warn dot.
      const pendingStops = new Map()
      for (const stop of toArray(isRecord(collaboration) ? collaboration.stops : [])) {
        if (stop.status === 'pending' && stop.target !== '') pendingStops.set(stop.target, stop)
      }
      const memberNodes = participants.map((member, index) => ({
        key: 'member-' + member.name + '-' + index,
        member,
        stop: pendingStops.get(member.name) || null,
        x: memberSpread.nodes[index].x,
        y: memberSpread.nodes[index].y,
      }))
      const idleNode =
        split.idle.length === 0
          ? null
          : {
              key: 'idle',
              count: split.idle.length,
              names: split.idle.map((member) => member.name).join(', '),
              x: 92,
              y: 10,
            }
      // Work items are grouped by owner and aligned under that member's column,
      // so owner→item links read as short vertical lines instead of a web.
      const ownerOf = new Map()
      for (const node of memberNodes) ownerOf.set(node.member.name, node)
      const placements = new Map()
      const occupied = new Set()
      const unassigned = []
      // Two member rows can share an x column; items are placed on the first
      // free band instead of stacking two ids on top of each other.
      for (const item of items) {
        const ownerNode = ownerOf.get(item.owner)
        if (ownerNode === undefined) {
          unassigned.push(item)
          continue
        }
        let chosen = null
        for (const rowY of [72, 85]) {
          const slot = ownerNode.x.toFixed(1) + '|' + rowY
          if (!occupied.has(slot)) {
            chosen = { x: ownerNode.x, y: rowY, slot }
            break
          }
        }
        if (chosen === null) {
          const direction = ownerNode.x <= 50 ? 1 : -1
          const x = Math.max(6, Math.min(94, ownerNode.x + 4 * direction))
          chosen = { x, y: 85, slot: x.toFixed(1) + '|85' }
        }
        occupied.add(chosen.slot)
        placements.set(item.id, { x: chosen.x, y: chosen.y })
      }
      const unassignedSpread = spreadNodes(unassigned.length, 91, 86, 96)
      unassigned.forEach((item, index) => {
        placements.set(item.id, unassignedSpread.nodes[index])
      })
      const itemNodes = items.map((item) => ({
        key: 'item-' + item.id,
        item,
        x: placements.get(item.id)?.x ?? 50,
        y: placements.get(item.id)?.y ?? 90,
      }))
      const itemSpread = { perRow: Math.max(1, Math.min(items.length, 10)) }
      const itemWidth = Math.max(14, Math.min(20, Math.floor(86 / Math.max(1, items.length))))
      const edges = []
      // Lead → members uses an org-chart bus: one spine, one bus per row and
      // short drops. Nine individual curves turn into a readable fan otherwise.
      const rowYs = [...new Set(memberNodes.map((node) => node.y))].sort((left, right) => left - right)
      let busFromY = lead.y + 4.5
      rowYs.forEach((rowY, rowIndex) => {
        const rowNodes = memberNodes.filter((node) => node.y === rowY)
        const minX = Math.min(...rowNodes.map((node) => node.x)) - 4
        const maxX = Math.max(...rowNodes.map((node) => node.x)) + 4
        const busY = rowY - 13
        edges.push({
          key: 'lead-spine-' + rowIndex,
          className: 'atw-edge--lead atw-edge--lead-bus',
          d: 'M' + round1(lead.x) + ',' + round1(busFromY) + ' L' + round1(lead.x) + ',' + round1(busY),
        })
        edges.push({
          key: 'lead-bus-' + rowIndex,
          className: 'atw-edge--lead atw-edge--lead-bus',
          d: 'M' + round1(minX) + ',' + round1(busY) + ' L' + round1(maxX) + ',' + round1(busY),
        })
        for (const node of rowNodes) {
          edges.push({
            key: 'lead-' + node.key,
            className: 'atw-edge--lead',
            d: 'M' + round1(node.x) + ',' + round1(busY) + ' L' + round1(node.x) + ',' + round1(rowY - 4.5),
            arrow: true,
          })
        }
        busFromY = busY
      })
      const byName = new Map()
      for (const node of memberNodes) if (!byName.has(node.member.name)) byName.set(node.member.name, node)
      // Peer links may target the Lead too (a member can message the Lead directly).
      if (leadName !== '' && !byName.has(leadName)) byName.set(leadName, { x: lead.x, y: lead.y, key: 'lead' })
      for (const node of itemNodes) {
        const owner = byName.get(node.item.owner)
        if (owner !== undefined) {
          edges.push({
            key: 'owns-' + node.key,
            className: 'atw-edge--owns',
            d: linkPath(owner.x, owner.y + 4.5, node.x, node.y - 4.5),
            arrow: true,
          })
        }
      }
      // Peer↔peer noise budget: only participants, only meaningful counts, top N.
      const candidates = []
      for (const edge of toArray(isRecord(collaboration) ? collaboration.edges : [])) {
        if (edge.from === edge.to) continue
        const fromNode = byName.get(edge.from)
        const toNode = byName.get(edge.to)
        if (fromNode === undefined || toNode === undefined) continue
        candidates.push({ edge, fromNode, toNode })
      }
      const nodeCount = memberNodes.length + 1
      const threshold = nodeCount <= 4 ? 1 : 2
      const ranked = candidates
        .filter((entry) => num(entry.edge.count, 1) >= threshold)
        .sort((left, right) => num(right.edge.count, 1) - num(left.edge.count, 1))
        .slice(0, PEER_EDGE_LIMIT)
      const counts = ranked.map((entry) => num(entry.edge.count, 1))
      const maxCount = counts.length === 0 ? 1 : Math.max(...counts)
      const minCount = counts.length === 0 ? 1 : Math.min(...counts)
      const peerEdges = ranked.map((entry) => {
        const count = num(entry.edge.count, 1)
        const ratio = maxCount === minCount ? 0.5 : (count - minCount) / (maxCount - minCount)
        return {
          key: 'peer-' + entry.edge.from + '-' + entry.edge.to,
          from: entry.edge.from,
          to: entry.edge.to,
          count,
          kinds: entry.edge.kinds,
          d: peerArc(entry.fromNode.x, entry.fromNode.y, entry.toNode.x, entry.toNode.y, entry.edge.from < entry.edge.to ? 1 : -1),
          width: round1(0.8 + ratio * 1.6),
          opacity: round2(0.25 + ratio * 0.3),
        }
      })
      // docs/12 §6: once peers talk to each other, de-emphasize the Lead spokes
      // so the board reads "peers collaborating", not only "Lead dispatching".
      const hasPeerEdges = peerEdges.length > 0
      if (hasPeerEdges) {
        for (const edge of edges) if (edge.className === 'atw-edge--lead') edge.className = 'atw-edge--lead atw-edge--lead-muted'
      }
      // Owner columns make the map responsive: flex children wrap by width,
      // so node count never causes overlap or clipping.
      const columnByOwner = new Map()
      for (const node of memberNodes) {
        columnByOwner.set(node.member.name, { key: node.key, member: node.member, stop: node.stop, items: [] })
      }
      const unassignedItems = []
      for (const node of itemNodes) {
        const column = columnByOwner.get(node.item.owner)
        if (column === undefined) unassignedItems.push(node.item)
        else column.items.push(node.item)
      }
      return {
        lead,
        memberNodes,
        columns: Array.from(columnByOwner.values()),
        unassignedItems,
        idleNode,
        itemNodes,
        edges,
        peerEdges,
        peerSummary: ranked.slice(0, 3),
        hasPeerEdges,
        memberRows,
        participantCount: memberNodes.length,
        idleCount: split.idle.length,
        itemWidth,
      }
    }

    // ---------------------------------------------------------------------
    // Styles: only the theme tokens enumerated by docs/09 §4 are used (the
    // alias palette: bg / border / label / brand / state), so the board follows
    // both light and dark themes; every class is `atw-` prefixed and dies with
    // the component.
    // ---------------------------------------------------------------------

    const STYLES = `
/* ------------------------------------------------------------------
 * Design system: monochrome shadcn-style layer (canvas → surface → paper).
 * Derived from the host theme tokens so light and dark both keep the same
 * tonal hierarchy: 24px cards, 18px pills, hairline borders, quiet elevation.
 * ------------------------------------------------------------------ */
.atw-root{--atw-canvas:var(--dsw-alias-bg-base);--atw-paper:var(--dsw-alias-bg-layer-1);--atw-surface:var(--dsw-alias-bg-layer-2);--atw-fill:var(--dsw-alias-bg-overlay);--atw-ink:var(--dsw-alias-label-primary);--atw-muted:var(--dsw-alias-label-secondary);--atw-hairline:var(--dsw-alias-border-l2);--atw-hairline-soft:var(--dsw-alias-border-l1);--atw-brand:var(--dsw-alias-brand-primary);--atw-success:var(--dsw-alias-state-success-primary);--atw-warn:var(--dsw-alias-state-warn-primary);--atw-error:var(--dsw-alias-state-error-primary);--atw-idle:var(--dsw-alias-state-idle-primary);--atw-radius-card:24px;--atw-radius-pill:18px;--atw-radius-nested:10px;--atw-shadow-card:0 0 0 1px color-mix(in oklab,var(--atw-ink) 5%,transparent),0 1px 3px color-mix(in oklab,var(--atw-ink) 9%,transparent),0 1px 2px -1px color-mix(in oklab,var(--atw-ink) 9%,transparent);position:relative;display:flex;flex-direction:column;box-sizing:border-box;min-height:100%;padding:24px 28px 32px;color:var(--atw-ink);background:var(--atw-canvas);font-family:'Geist','Inter',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;font-size:14px;line-height:1.43;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.atw-scroll{display:flex;flex-direction:column;gap:20px;min-width:0;width:100%;max-width:1280px;margin:0 auto}
.atw-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.atw-muted{color:var(--atw-muted);font-size:12px;line-height:1.33;overflow-wrap:anywhere}
.atw-title{font-size:30px;line-height:1.2;font-weight:600;letter-spacing:-0.025em;color:var(--atw-ink)}
.atw-subtitle{color:var(--atw-muted);font-size:14px;line-height:1.43;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;max-width:min(72vw,860px)}
.atw-header{display:flex;align-items:flex-start;justify-content:space-between;gap:24px;flex-wrap:wrap;box-sizing:border-box;padding:4px 4px 0}
.atw-header-main{display:flex;flex-direction:column;gap:10px;min-width:0;flex:1 1 360px}
.atw-header-side{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;padding-top:6px}
.atw-stats{display:inline-flex;align-items:stretch;gap:0;flex-wrap:nowrap;margin-top:6px;border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-card);background:var(--atw-paper);box-shadow:var(--atw-shadow-card);overflow:hidden;width:max-content;max-width:100%}
.atw-stat{display:flex;flex-direction:column;gap:2px;flex:0 0 auto;min-width:112px;padding:14px 22px;border-right:1px solid var(--atw-hairline-soft)}
.atw-stat:last-child{border-right:none}
.atw-stat-value{font-size:30px;line-height:1.1;font-weight:600;letter-spacing:-0.025em;color:var(--atw-ink);font-variant-numeric:tabular-nums}
.atw-stat-label{color:var(--atw-muted);font-size:12px;line-height:1.33;letter-spacing:.05em;text-transform:uppercase}
.atw-stat--progress{padding-right:24px}
.atw-stat .atw-progress-track{width:120px;height:6px;margin-top:6px}
.atw-meta{color:var(--atw-muted);font-size:12px;line-height:1.33;white-space:nowrap}
.atw-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;border:1px solid transparent;border-radius:var(--atw-radius-pill);background:var(--atw-fill);color:var(--atw-ink);font:inherit;font-size:13px;font-weight:500;line-height:1;padding:0 14px;cursor:pointer;transition:background-color .12s ease,color .12s ease,box-shadow .12s ease}
.atw-btn:hover{background:color-mix(in oklab,var(--atw-ink) 8%,var(--atw-paper))}
.atw-btn:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-btn--primary{background:var(--atw-ink);color:var(--atw-paper)}
.atw-btn--primary:hover{background:color-mix(in oklab,var(--atw-ink) 88%,var(--atw-paper))}
.atw-btn--ghost{background:var(--atw-fill);color:var(--atw-ink)}
.atw-btn--outline{background:transparent;border-color:var(--atw-hairline)}
.atw-btn:disabled{cursor:not-allowed;opacity:.5}
.atw-badge{display:inline-flex;align-items:center;box-sizing:border-box;border:1px solid transparent;border-radius:var(--atw-radius-pill);background:var(--atw-fill);color:var(--atw-ink);font-size:12px;font-weight:500;line-height:1.33;padding:2px 10px;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.atw-badge--brand{background:color-mix(in oklab,var(--atw-brand) 12%,var(--atw-paper));color:var(--atw-brand)}
.atw-badge--success{background:color-mix(in oklab,var(--atw-success) 14%,var(--atw-paper));color:var(--atw-success)}
.atw-badge--warn{background:color-mix(in oklab,var(--atw-warn) 16%,var(--atw-paper));color:var(--atw-warn)}
.atw-badge--error{background:color-mix(in oklab,var(--atw-error) 14%,var(--atw-paper));color:var(--atw-error)}
.atw-badge--idle{background:var(--atw-fill);color:var(--atw-muted)}
.atw-badge--member{background:color-mix(in oklab,var(--atw-brand) 12%,var(--atw-paper));color:var(--atw-brand)}
.atw-badge--auto{background:color-mix(in oklab,var(--atw-warn) 16%,var(--atw-paper));color:var(--atw-warn)}
.atw-badge--solid{background:var(--atw-ink);color:var(--atw-paper)}
.atw-progress{display:flex;align-items:center;gap:8px}
.atw-progress-track{width:120px;height:6px;border-radius:var(--atw-radius-pill);background:var(--atw-fill);overflow:hidden}
.atw-progress-fill{height:100%;border-radius:var(--atw-radius-pill);background:var(--atw-success);transition:width .2s ease}
.atw-error-strip{display:flex;align-items:center;justify-content:space-between;gap:12px;box-sizing:border-box;border:1px solid color-mix(in oklab,var(--atw-error) 35%,var(--atw-hairline));border-radius:var(--atw-radius-nested);background:color-mix(in oklab,var(--atw-error) 8%,var(--atw-paper));padding:8px 12px;color:var(--atw-error);font-size:12px;line-height:1.33}
.atw-error-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.atw-pipeline-banner{display:flex;flex-direction:column;gap:8px;padding:10px 14px;background:var(--atw-paper);border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-nested);box-shadow:var(--atw-shadow-card)}
.atw-pipeline-steps{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.atw-pipeline-step{display:flex;align-items:center;gap:8px}
.atw-pipeline-step-head{display:flex;align-items:center;gap:6px;padding:3px 8px;border-radius:var(--atw-radius-nested);font-size:12px;line-height:1.33}
.atw-pipeline-step--active .atw-pipeline-step-head{background:color-mix(in oklab,var(--atw-brand) 12%,var(--atw-paper));border:1px solid var(--atw-brand);color:var(--atw-ink);font-weight:600}
.atw-pipeline-step--done .atw-pipeline-step-head{background:color-mix(in oklab,var(--atw-success) 10%,var(--atw-paper));border:1px solid var(--atw-hairline);color:var(--atw-success)}
.atw-pipeline-step--upcoming .atw-pipeline-step-head{background:transparent;border:1px dashed var(--atw-hairline);color:var(--atw-muted)}
.atw-pipeline-step-num{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;font-size:10px;font-weight:700;background:color-mix(in oklab,var(--atw-ink) 8%,var(--atw-paper))}
.atw-pipeline-step-label{font-size:12px}
.atw-pipeline-step-count{font-size:10px;padding:1px 5px;border-radius:999px;background:color-mix(in oklab,var(--atw-ink) 10%,var(--atw-paper));font-weight:500}
.atw-pipeline-arrow{color:var(--atw-muted);font-size:12px;user-select:none}
.atw-pipeline-notice{font-size:11px;line-height:1.33;padding:4px 8px;border-radius:var(--atw-radius-nested)}
.atw-pipeline-notice--warn{background:color-mix(in oklab,var(--atw-warn) 10%,var(--atw-paper));color:var(--atw-warn);border-left:3px solid var(--atw-warn)}
.atw-pipeline-notice--brand{background:color-mix(in oklab,var(--atw-brand) 10%,var(--atw-paper));color:var(--atw-brand);border-left:3px solid var(--atw-brand)}
.atw-pipeline-notice--success{background:color-mix(in oklab,var(--atw-success) 10%,var(--atw-paper));color:var(--atw-success);border-left:3px solid var(--atw-success)}
.atw-card-finding{display:flex;align-items:center;gap:4px;overflow:hidden;font-size:11px;line-height:1.2;color:var(--atw-error);background:color-mix(in oklab,var(--atw-error) 8%,var(--atw-paper));border-radius:var(--atw-radius-nested);padding:2px 4px}
.atw-card-finding-badge{flex:none;font-weight:600;font-size:10px}
.atw-card-finding-text{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.atw-card-summary{display:flex;align-items:center;gap:4px;overflow:hidden;font-size:11px;line-height:1.2;color:var(--atw-muted);background:color-mix(in oklab,var(--atw-ink) 4%,var(--atw-paper));border-radius:var(--atw-radius-nested);padding:2px 4px}
.atw-card-summary-icon{flex:none;font-size:10px}
.atw-card-summary-text{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.atw-main{display:grid;grid-template-columns:minmax(0,1fr);gap:20px;align-items:start;min-width:0}
.atw-lower{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;align-items:start;min-width:0}
.atw-events-row{display:grid;grid-template-columns:minmax(0,1fr);gap:20px;min-width:0}
@media (max-width:1180px){.atw-main,.atw-collab,.atw-lower{grid-template-columns:minmax(0,1fr)}}
.atw-panel{display:flex;flex-direction:column;box-sizing:border-box;min-width:0;min-height:240px;max-height:320px;border:1px solid var(--atw-hairline);border-radius:var(--atw-radius-card);background:var(--atw-paper);box-shadow:var(--atw-shadow-card);overflow:hidden;transition:box-shadow .15s ease}
.atw-panel:hover{box-shadow:0 0 0 1px color-mix(in oklab,var(--atw-ink) 7%,transparent),0 2px 6px color-mix(in oklab,var(--atw-ink) 10%,transparent),0 2px 4px -1px color-mix(in oklab,var(--atw-ink) 8%,transparent)}
.atw-panel--flow{max-height:520px}
.atw-panel--topo{max-height:440px;min-height:380px}
.atw-panel-head{display:flex;flex:none;align-items:center;justify-content:space-between;gap:12px;min-width:0;box-sizing:border-box;padding:18px 20px 0}
.atw-panel-title{font-size:12px;font-weight:600;line-height:1.33;letter-spacing:.05em;text-transform:uppercase;color:var(--atw-muted);white-space:nowrap}
.atw-panel-hint{min-width:0;color:var(--atw-muted);font-size:12px;font-weight:400;line-height:1.33;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.atw-panel-body{padding:14px 20px 20px;min-width:0;flex:1 1 auto;min-height:0;overflow:auto;scrollbar-width:thin}
.atw-panel-body--flush{padding:0}
.atw-panel-body>.atw-muted:only-child{display:flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:120px;margin:0;border:1px dashed var(--atw-hairline);border-radius:var(--atw-radius-nested);background:color-mix(in oklab,var(--atw-surface) 50%,var(--atw-paper));text-align:center;padding:20px}
.atw-panel-body>.atw-muted:only-child:before{content:''}
.atw-flow-scroll{position:relative;overflow:auto;cursor:grab;user-select:none;scrollbar-width:thin;overscroll-behavior:contain}
.atw-flow-scroll:active{cursor:grabbing}
.atw-flow-canvas{position:relative;transform-origin:top left}
.atw-zoom{display:flex;align-items:center;gap:4px;flex:none}
.atw-zoom-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:26px;padding:0 6px;border:1px solid transparent;border-radius:999px;background:var(--atw-fill);color:var(--atw-ink);font:inherit;font-size:12px;font-weight:500;line-height:1;cursor:pointer}
.atw-zoom-btn:hover{background:color-mix(in oklab,var(--atw-ink) 8%,var(--atw-paper))}
.atw-zoom-btn:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-zoom-btn--text{padding:0 10px;font-size:11px;color:var(--atw-muted)}
.atw-zoom-value{min-width:38px;text-align:center;color:var(--atw-muted);font-size:11px;font-variant-numeric:tabular-nums;line-height:1}
.atw-wave-label{position:absolute;color:var(--atw-muted);font-size:11px;line-height:1.33;letter-spacing:.05em;text-transform:uppercase;white-space:nowrap}
.atw-svg{position:absolute;left:0;top:0;pointer-events:none;color:var(--atw-muted)}
.atw-edge{fill:none;stroke:currentColor;stroke-width:1;opacity:.5;vector-effect:non-scaling-stroke}
.atw-edge--dep{color:var(--atw-brand);opacity:.65}
.atw-edge--lead{opacity:.5}
.atw-edge--owns{opacity:.4}
.atw-edge--review{stroke-dasharray:4 3;color:var(--atw-brand);opacity:.85}
.atw-edge--loop{stroke-dasharray:3 3;color:var(--atw-warn);opacity:.9}
.atw-arrow{fill:currentColor}
.atw-loop-text{fill:var(--atw-warn);font-size:9px}
.atw-card{position:absolute;display:flex;flex-direction:column;gap:4px;box-sizing:border-box;padding:10px 12px;border:1px solid var(--atw-hairline);border-left:3px solid var(--atw-idle);border-radius:var(--atw-radius-nested);background:var(--atw-paper);color:var(--atw-ink);font:inherit;font-size:13px;line-height:1.33;text-align:left;cursor:pointer;overflow:hidden;box-shadow:0 1px 2px color-mix(in oklab,var(--atw-ink) 4%,transparent);transition:transform .12s ease,box-shadow .12s ease,background-color .12s ease}
.atw-card:hover{transform:translateY(-1px);background:color-mix(in oklab,var(--atw-ink) 2%,var(--atw-paper));box-shadow:0 2px 6px color-mix(in oklab,var(--atw-ink) 8%,transparent)}
.atw-card:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-card--success{border-left-color:var(--atw-success)}
.atw-card--brand{border-left-color:var(--atw-brand)}
.atw-card--warn{border-left-color:var(--atw-warn)}
.atw-card--error{border-left-color:var(--atw-error)}
.atw-card--idle{border-left-color:var(--atw-idle)}
.atw-card--pending-review{box-shadow:inset 0 0 0 1px var(--atw-warn),0 1px 2px color-mix(in oklab,var(--atw-ink) 4%,transparent)}
.atw-card--selected{box-shadow:inset 0 0 0 2px var(--atw-brand),0 2px 6px color-mix(in oklab,var(--atw-ink) 8%,transparent)}
.atw-card-head{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden}
.atw-card-head,.atw-card-subject,.atw-card-meta,.atw-card-git{flex:none}
.atw-card-id{flex:none;font-size:12px;font-weight:600;letter-spacing:.02em}
.atw-card-subject{max-height:38px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;line-clamp:2;-webkit-box-orient:vertical;font-size:13px;line-height:1.43}
.atw-card-meta{overflow:hidden;color:var(--atw-muted);font-size:12px;line-height:1.33;white-space:nowrap;text-overflow:ellipsis}
.atw-card-flags{display:flex;align-items:center;gap:6px;flex-wrap:wrap;max-height:38px;margin-top:auto;overflow:hidden;color:var(--atw-muted);font-size:12px;line-height:1.33}
.atw-card-pending{overflow:hidden;color:var(--atw-warn);white-space:nowrap;text-overflow:ellipsis}
.atw-card-git{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;font-size:11px;line-height:1.33;white-space:nowrap}
.atw-badge--git{max-width:148px;font-size:11px;line-height:1.33;padding:1px 8px}
.atw-badge--link{text-decoration:none;cursor:pointer}
.atw-link{color:var(--atw-brand);text-decoration:underline;overflow-wrap:anywhere}
.atw-topo-canvas{position:relative;height:300px;border-radius:var(--atw-radius-pill);background:var(--atw-surface);overflow:hidden;border:1px solid var(--atw-hairline-soft)}
.atw-topo-svg{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;color:var(--atw-muted)}
.atw-node{position:absolute;z-index:1;display:flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:4px 12px;border:1px solid var(--atw-hairline);border-radius:var(--atw-radius-pill);background:var(--atw-paper);color:var(--atw-ink);font-size:12px;line-height:1.33;font-weight:500;white-space:nowrap;box-shadow:0 1px 2px color-mix(in oklab,var(--atw-ink) 4%,transparent);transform:translate(-50%,-50%)}
.atw-node--idle{border-style:dashed;border-color:var(--atw-idle);color:var(--atw-muted);max-width:26%;padding:3px 10px;font-size:11px}
.atw-node--lead{max-width:52%;border-color:var(--atw-ink);background:var(--atw-ink);color:var(--atw-paper);font-weight:600}
.atw-node-sub{max-width:110px;overflow:hidden;color:inherit;opacity:.75;font-weight:400;text-overflow:ellipsis}
.atw-node--item{max-width:12%;padding:3px 9px;font-size:11px;line-height:1.33}
.atw-node--st-running{border-color:var(--atw-brand);animation:atw-pulse 1.8s ease-in-out infinite}
.atw-node--st-inactive{opacity:.55}
.atw-node--st-provisioning{border-style:dashed}
.atw-node--st-failed{border-color:var(--atw-error);color:var(--atw-error)}
.atw-node--tone-success{border-color:var(--atw-success);color:var(--atw-success)}
.atw-node--tone-brand{border-color:var(--atw-brand);color:var(--atw-brand)}
.atw-node--tone-warn{border-color:var(--atw-warn);color:var(--atw-warn)}
.atw-node--tone-error{border-color:var(--atw-error);color:var(--atw-error)}
.atw-node--tone-idle{color:var(--atw-muted)}
.atw-topo-zone{position:absolute;z-index:2;left:12px;color:var(--atw-muted);font-size:10px;line-height:1.33;letter-spacing:.06em;text-transform:uppercase;pointer-events:none}
.atw-topo-zone--members{top:20%}
.atw-topo-zone--items{top:56%}
.atw-topo-empty{display:flex;align-items:center;justify-content:center;height:100%;color:var(--atw-muted);font-size:12px}
.atw-legend{display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-top:12px;color:var(--atw-muted);font-size:11px;line-height:1.33}
.atw-legend-item{display:inline-flex;align-items:center;gap:6px}
.atw-legend-line{display:inline-block;width:18px;height:0;border-top:1px solid var(--atw-muted)}
.atw-legend-line--review{border-top-style:dashed;border-top-color:var(--atw-brand)}
.atw-legend-line--owns{border-top-color:var(--atw-muted);opacity:.6}
.atw-dot{flex:none;width:6px;height:6px;border-radius:50%;background:currentColor}
.atw-filters{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.atw-filter{border:1px solid transparent;border-radius:var(--atw-radius-pill);background:var(--atw-fill);color:var(--atw-muted);font:inherit;font-size:12px;font-weight:500;line-height:1.33;padding:3px 12px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.atw-filter:hover{background:color-mix(in oklab,var(--atw-ink) 8%,var(--atw-paper));color:var(--atw-ink)}
.atw-filter:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-filter--active{background:var(--atw-ink);color:var(--atw-paper)}
.atw-panel--events{max-height:460px}
.atw-events{display:flex;flex-direction:column;gap:6px;padding:2px 0}
.atw-event{display:grid;grid-template-columns:66px 108px minmax(0,1fr) max-content;align-items:start;gap:14px;min-width:0;padding:10px 14px;border:0;border-bottom:1px solid var(--atw-hairline-soft);background:transparent;font-size:13px;line-height:1.43;transition:background-color .12s ease}
.atw-event:hover{background:color-mix(in oklab,var(--atw-ink) 2%,var(--atw-paper))}
.atw-event:last-child{border-bottom:none}
.atw-event-time{color:var(--atw-muted);font-size:11px;line-height:1.45;white-space:nowrap;font-variant-numeric:tabular-nums;padding-top:1px}
.atw-event-type{color:var(--atw-muted);font-size:11px;font-weight:500;line-height:1.45;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-top:1px}
.atw-event-detail{min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.atw-event-actor{color:var(--atw-muted);font-size:11px;line-height:1.45;white-space:nowrap;justify-self:end;padding-top:1px}
.atw-event--review .atw-event-type{color:var(--atw-brand)}
.atw-event--escalation .atw-event-type{color:var(--atw-error)}
.atw-event--repair .atw-event-type{color:var(--atw-warn)}
.atw-event--report .atw-event-type{color:var(--atw-success)}
.atw-gate{display:flex;flex-direction:column;gap:10px;font-size:13px;line-height:1.43}
.atw-gate-item{display:flex;flex-direction:column;gap:4px;padding-bottom:10px;border-bottom:1px solid var(--atw-hairline-soft)}
.atw-gate-item:last-child{border-bottom:none;padding-bottom:0}
.atw-gate-head{display:flex;align-items:center;gap:8px;min-width:0}
.atw-gate-id{flex:none;font-weight:600}
.atw-gate-line{color:var(--atw-muted);overflow-wrap:anywhere}
.atw-gate-line--error{color:var(--atw-error)}
.atw-gate-line--warn{color:var(--atw-warn)}
.atw-path{display:flex;align-items:center;gap:8px;min-width:0}
.atw-path-text{min-width:0;overflow:hidden;color:var(--atw-muted);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.33;white-space:nowrap;text-overflow:ellipsis;user-select:text}
.atw-esc-list{display:flex;flex-direction:column;gap:8px}
.atw-esc{display:flex;flex-direction:column;gap:4px;padding:12px 14px;border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-nested);background:var(--atw-surface);font-size:13px;line-height:1.43}
.atw-esc--blocking{border-color:color-mix(in oklab,var(--atw-error) 60%,var(--atw-hairline))}
.atw-esc-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.atw-esc-subject{font-weight:600;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.atw-esc-detail{color:var(--atw-muted);overflow-wrap:anywhere}
.atw-esc-resolution{overflow-wrap:anywhere}
.atw-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;box-sizing:border-box;min-height:160px;border:1px dashed var(--atw-hairline);border-radius:var(--atw-radius-card);background:color-mix(in oklab,var(--atw-surface) 60%,var(--atw-paper));padding:28px 24px;text-align:center}
.atw-empty-title{font-size:16px;line-height:1.43;font-weight:600;color:var(--atw-ink)}
.atw-member-list{display:flex;flex-direction:column;gap:6px;font-size:13px;line-height:1.43}
.atw-member-line{display:flex;align-items:center;gap:8px;min-width:0}
.atw-member-line--button{box-sizing:border-box;width:100%;padding:4px 6px;margin:0 -6px;border:1px solid transparent;border-radius:var(--atw-radius-nested);background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease}
.atw-member-line--button:hover{color:var(--atw-ink);background:var(--atw-fill)}
.atw-member-line--button:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-node-stop{flex:none;width:7px;height:7px;border-radius:50%;background:var(--atw-warn);box-shadow:0 0 0 2px color-mix(in oklab,var(--atw-warn) 25%,transparent)}
.atw-member{position:fixed;top:80px;right:16px;z-index:41;display:flex;flex-direction:column;box-sizing:border-box;width:min(400px,calc(100vw - 32px));max-height:calc(100vh - 180px);border:1px solid var(--atw-hairline);border-radius:var(--atw-radius-card);background:var(--atw-paper);box-shadow:0 12px 40px color-mix(in oklab,var(--atw-ink) 18%,transparent),0 0 0 1px color-mix(in oklab,var(--atw-ink) 5%,transparent);overflow:hidden}
.atw-member-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;box-sizing:border-box;padding:16px 18px 12px;border-bottom:1px solid var(--atw-hairline-soft)}
.atw-member-heading{display:flex;flex-direction:column;gap:4px;min-width:0}
.atw-member-title{font-size:16px;line-height:1.43;font-weight:600;letter-spacing:-0.01em;overflow-wrap:anywhere}
.atw-member-body{display:flex;flex-direction:column;gap:14px;flex:1;min-height:0;overflow:auto;padding:16px 18px 20px;scrollbar-width:thin}
.atw-member-item{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:13px;line-height:1.43}
.atw-member-event{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:12px;line-height:1.33}
.atw-member-text{min-width:0;overflow-wrap:anywhere;font-size:13px;line-height:1.43}
.atw-member-message{display:flex;flex-direction:column;gap:4px;min-width:0;padding-bottom:10px;border-bottom:1px solid var(--atw-hairline-soft)}
.atw-member-message:last-child{border-bottom:none;padding-bottom:0}
.atw-member-channel-text{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;line-height:1.43;overflow-wrap:anywhere;color:var(--atw-ink)}
.atw-member-role{display:flex;flex-direction:column;gap:6px;min-width:0}
.atw-member-transcript{display:flex;flex-direction:column;gap:8px;min-width:0}
.atw-member-transcript-list{display:flex;flex-direction:column;gap:8px;min-width:0}
.atw-member-transcript-item{display:flex;flex-direction:column;gap:4px;min-width:0;padding-bottom:10px;border-bottom:1px solid var(--atw-hairline-soft)}
.atw-member-transcript-item:last-child{border-bottom:none;padding-bottom:0}
.atw-member-transcript-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.atw-member-transcript-text{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;color:var(--atw-muted);font-size:13px;line-height:1.43;overflow-wrap:anywhere}
.atw-member-transcript-item--button{cursor:pointer;border-radius:var(--atw-radius-nested);padding:6px 8px;margin:0 -8px;transition:background-color .12s ease}
.atw-member-transcript-item--button:hover{background:var(--atw-fill)}
.atw-member-transcript-item--button:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-member-transcript-text--expanded{display:block;overflow:visible}
.atw-member-transcript-toggle{color:var(--atw-brand);font-size:12px;line-height:1.33;font-weight:500}
.atw-usage-wrap{display:grid;grid-template-columns:minmax(0,1fr);gap:20px;min-width:0}
.atw-usage-table{display:flex;flex-direction:column;gap:0;min-width:0}
.atw-usage-line{display:grid;grid-template-columns:minmax(96px,1.6fr) repeat(4,minmax(0,1fr));gap:12px;align-items:center;min-width:0;font-size:13px;line-height:1.43;padding:8px 0;border-bottom:1px solid var(--atw-hairline-soft)}
.atw-usage-line:last-child{border-bottom:none}
.atw-usage-head{color:var(--atw-muted);font-weight:500;font-size:11px;letter-spacing:.05em;text-transform:uppercase;padding-top:0}
.atw-usage-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.atw-usage-cell{text-align:right;font-variant-numeric:tabular-nums;color:var(--atw-ink)}
.atw-usage-head .atw-usage-cell{color:var(--atw-muted)}
.atw-usage-totals{border-top:1px solid var(--atw-hairline);border-bottom:none;margin-top:4px;padding-top:10px;font-weight:600}
.atw-timing-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:12px}
.atw-timing-card{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-radius:var(--atw-radius-nested);background:var(--atw-fill)}
.atw-timing-label{font-size:11px;line-height:1.33;color:var(--atw-muted);text-transform:uppercase;letter-spacing:.04em}
.atw-timing-value{font-size:15px;line-height:1.33;font-weight:600;font-variant-numeric:tabular-nums;color:var(--atw-ink)}
.atw-panel.atw-eff{max-height:none;min-height:0}
.atw-eff-body{display:flex;flex-direction:column;gap:18px;min-width:0}
.atw-eff-bottleneck{font-size:15px;font-weight:600;line-height:1.4;color:var(--atw-ink)}
.atw-eff-sub{color:var(--atw-muted);font-size:12px;font-weight:500;line-height:1.33;margin-bottom:6px}
.atw-eff-phasebar{display:flex;height:14px;border-radius:999px;overflow:hidden;background:var(--atw-fill)}
.atw-eff-seg{height:100%;min-width:2px}
.atw-eff-seg--plan{background:var(--atw-idle)}
.atw-eff-seg--wait{background:color-mix(in oklab,var(--atw-warn) 70%,var(--atw-paper))}
.atw-eff-seg--implement{background:var(--atw-brand)}
.atw-eff-seg--review{background:var(--atw-success)}
.atw-eff-seg--rework{background:var(--atw-error)}
.atw-eff-seg--finalize{background:color-mix(in oklab,var(--atw-idle) 55%,var(--atw-paper))}
.atw-eff-seg--escalated{background:var(--atw-warn)}
.atw-eff-seg--at{position:absolute;top:0;bottom:0;height:auto}
.atw-eff-legend{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:8px;font-size:12px;line-height:1.33;color:var(--atw-muted)}
.atw-eff-legend-item{display:inline-flex;align-items:center;gap:6px;font-variant-numeric:tabular-nums}
.atw-eff-swatch{display:inline-block;width:10px;height:10px;border-radius:3px}
.atw-eff-swatch--critical{background:none;box-shadow:inset 0 0 0 2px var(--atw-ink)}
.atw-eff-swatch--running{background:none;box-shadow:inset 0 0 0 1px var(--atw-muted);border-right:2px dashed var(--atw-muted)}
.atw-eff-gantt{display:flex;flex-direction:column;gap:4px;min-width:0}
.atw-eff-row{display:grid;grid-template-columns:minmax(80px,140px) minmax(0,1fr);gap:10px;align-items:start}
.atw-eff-row-name{font-size:12px;font-weight:500;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.atw-eff-track{position:relative;border-radius:6px;background:color-mix(in oklab,var(--atw-fill) 60%,transparent)}
.atw-eff-wait{position:absolute;height:16px;margin-top:2px;border-radius:4px;z-index:0;background:repeating-linear-gradient(135deg,color-mix(in oklab,var(--atw-warn) 35%,transparent) 0 4px,transparent 4px 8px)}
.atw-eff-bar{position:absolute;display:flex;box-sizing:border-box;height:16px;margin-top:2px;min-width:3px;border-radius:4px;overflow:hidden;z-index:1;background:color-mix(in oklab,var(--atw-idle) 30%,var(--atw-paper));cursor:default}
.atw-eff-bar--critical{box-shadow:0 0 0 2px var(--atw-ink);z-index:2}
.atw-eff-bar--running{border-right:2px dashed var(--atw-ink)}
.atw-eff-bar-label{position:absolute;left:5px;top:0;max-width:calc(100% - 8px);overflow:hidden;color:var(--atw-ink);text-shadow:0 0 3px var(--atw-paper),0 0 2px var(--atw-paper);font-size:10px;font-weight:600;line-height:16px;white-space:nowrap;text-overflow:ellipsis;pointer-events:none}
.atw-eff-row-wrap{min-width:0}
.atw-wf-body{display:flex;flex-direction:column;gap:12px;min-width:0}
.atw-wf-sub{font-size:12px;font-weight:600;color:var(--atw-muted)}
.atw-wf-pipe{display:flex;align-items:stretch;gap:6px;overflow-x:auto;padding-bottom:2px}
.atw-wf-col{display:flex;flex-direction:column;justify-content:center;gap:6px;min-width:0}
.atw-wf-arrow{display:flex;align-items:center;color:var(--atw-muted);font-size:14px;padding:0 2px}
.atw-wf-stage{display:flex;flex-direction:column;gap:3px;min-width:120px;max-width:200px;padding:7px 9px;border-radius:8px;border:1px solid var(--atw-hairline-soft);background:var(--atw-paper)}
.atw-wf-stage--done{border-color:color-mix(in oklab,var(--atw-success) 45%,transparent)}
.atw-wf-stage--active{border-color:color-mix(in oklab,var(--atw-brand) 55%,transparent);box-shadow:0 0 0 1px color-mix(in oklab,var(--atw-brand) 30%,transparent)}
.atw-wf-stage-title{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.atw-wf-stage-meta{display:flex;flex-wrap:wrap;gap:4px;align-items:center;font-size:11px;color:var(--atw-muted)}
.atw-wf-rows{display:flex;flex-direction:column;min-width:0}
.atw-wf-row{display:grid;grid-template-columns:minmax(120px,1.4fr) minmax(0,3fr) 48px;gap:10px;align-items:center;padding:5px 0;border-bottom:1px solid var(--atw-hairline-soft);font-size:12px}
.atw-wf-row:last-child{border-bottom:none}
.atw-wf-row-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.atw-wf-cells{display:flex;gap:3px}
.atw-wf-cell{flex:1 1 0;height:10px;border-radius:3px;background:var(--atw-fill)}
.atw-wf-cell--success{background:var(--atw-success)}
.atw-wf-cell--brand{background:var(--atw-brand)}
.atw-wf-cell--warn{background:var(--atw-warn)}
.atw-wf-cell--error{background:var(--atw-error)}
.atw-wf-lib{display:flex;flex-direction:column;gap:10px;padding-top:10px;border-top:1px solid var(--atw-hairline-soft)}
.atw-wf-card{display:flex;flex-direction:column;gap:6px;padding:9px 11px;border-radius:8px;background:color-mix(in oklab,var(--atw-fill) 55%,transparent)}
.atw-wf-card-head{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:13px;font-weight:600}
.atw-wf-errors{margin:0;padding-left:18px;font-size:12px;color:var(--atw-error)}
.atw-wf-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.atw-wf-editor{display:flex;flex-direction:column;gap:10px;padding:11px;border-radius:8px;border:1px solid var(--atw-hairline-soft)}
.atw-wf-field{display:flex;flex-direction:column;gap:3px;min-width:0;font-size:11px;color:var(--atw-muted)}
.atw-wf-input{box-sizing:border-box;width:100%;min-height:30px;padding:5px 9px;border:1px solid var(--atw-hairline-soft);border-radius:6px;background:var(--atw-paper);color:var(--atw-ink);font:inherit;font-size:12px}
.atw-wf-input:focus-visible{outline:none;border-color:var(--atw-hairline);box-shadow:0 0 0 1px var(--atw-hairline)}
.atw-wf-textarea{min-height:52px;resize:vertical}
.atw-wf-stage-edit{display:flex;flex-direction:column;gap:7px;padding:9px;border-radius:8px;background:color-mix(in oklab,var(--atw-fill) 55%,transparent)}
.atw-wf-stage-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:7px}
.atw-wf-check{display:flex;gap:5px;align-items:center;font-size:12px;color:var(--atw-ink)}
.atw-wf-deps{display:flex;flex-wrap:wrap;gap:8px}
.atw-btn--danger{background:color-mix(in oklab,var(--atw-error) 14%,var(--atw-paper));color:var(--atw-error)}
.atw-hist-wrap{display:block}
.atw-hist-body{display:flex;flex-direction:column;gap:10px}
.atw-hist-metrics{display:flex;flex-wrap:wrap;gap:6px}
.atw-hist-chart{display:flex;align-items:flex-end;gap:3px;height:96px;padding:4px 0;border-bottom:1px solid var(--atw-line)}
.atw-hist-col{flex:1 1 0;min-width:4px;max-width:28px;height:100%;display:flex;align-items:flex-end;cursor:pointer;background:none;border:0;padding:0}
.atw-hist-bar{width:100%;min-height:2px;border-radius:3px 3px 0 0;background:color-mix(in oklab,var(--atw-brand) 55%,var(--atw-paper))}
.atw-hist-bar--import{background:color-mix(in oklab,var(--atw-warn) 55%,var(--atw-paper))}
.atw-hist-bar--empty{background:repeating-linear-gradient(45deg,var(--atw-fill),var(--atw-fill) 3px,transparent 3px,transparent 6px);height:6px}
.atw-hist-bar--picked{box-shadow:0 0 0 2px var(--atw-ink)}
.atw-hist-list{display:flex;flex-direction:column;gap:4px}
.atw-hist-row{display:grid;grid-template-columns:auto 130px auto minmax(0,1fr) auto;gap:8px;align-items:center;font-size:12px;padding:4px 6px;border-radius:6px;background:var(--atw-fill)}
.atw-hist-row--picked{box-shadow:inset 0 0 0 1px var(--atw-brand)}
.atw-hist-goal{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--atw-ink)}
.atw-hist-nums{color:var(--atw-muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.atw-hist-compare{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;gap:4px 12px;font-size:12px;font-variant-numeric:tabular-nums}
.atw-hist-compare-head{font-weight:600;color:var(--atw-muted)}
.atw-hist-chips{display:flex;flex-wrap:wrap;gap:6px}
.atw-hist-groups{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto auto auto auto;gap:4px 12px;align-items:center;font-size:12px;font-variant-numeric:tabular-nums}
.atw-hist-better{color:var(--atw-success)}
.atw-hist-worse{color:var(--atw-error)}
.atw-wf-problems{margin:0;padding-left:18px;font-size:12px;color:var(--atw-warn)}
.atw-eff-axis{display:flex;justify-content:space-between;color:var(--atw-muted);font-size:10px;font-variant-numeric:tabular-nums}
.atw-eff-table{display:flex;flex-direction:column;min-width:0}
.atw-eff-line{display:grid;grid-template-columns:minmax(96px,1.6fr) repeat(5,minmax(0,1fr));gap:12px;align-items:center;padding:7px 0;border-bottom:1px solid var(--atw-hairline-soft);font-size:13px;line-height:1.43}
.atw-eff-line:last-child{border-bottom:none}
.atw-eff-line--head{color:var(--atw-muted);font-size:11px;font-weight:500;letter-spacing:.05em;text-transform:uppercase;padding-top:0}
.atw-eff-cell{text-align:right;font-variant-numeric:tabular-nums}
.atw-eff-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.atw-eff-role{color:var(--atw-muted);font-weight:400;margin-left:6px}
.atw-eff-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.atw-eff-switches{display:flex;flex-direction:column;gap:8px}
.atw-sw-row{display:flex;flex-direction:column;gap:2px}
.atw-sw-head{display:flex;align-items:center;gap:8px}
.atw-sw-name{font-size:13px;font-weight:500}
.atw-sw-state{padding:1px 8px;border-radius:999px;font-size:11px;line-height:1.6;background:color-mix(in oklab,var(--atw-ink) 8%,var(--atw-paper))}
.atw-sw-state[data-state="on"]{background:color-mix(in oklab,var(--atw-success) 16%,var(--atw-paper))}
.atw-sw-state[data-state="inert"]{background:color-mix(in oklab,var(--atw-warn) 18%,var(--atw-paper))}
.atw-sw-items{margin:2px 0 0;padding-left:18px;font-size:12px;line-height:1.5}
.atw-eff-chip{padding:2px 10px;border-radius:999px;background:color-mix(in oklab,var(--atw-success) 14%,var(--atw-paper));color:var(--atw-ink);font-size:12px;font-weight:500;line-height:1.5}
.atw-eff-note{color:var(--atw-muted);font-size:12px;line-height:1.43}
.atw-eff-tokens{display:grid;grid-template-columns:repeat(2,minmax(120px,max-content)) minmax(160px,1fr);gap:12px;align-items:stretch}
.atw-eff-spark{width:100%;height:48px;color:var(--atw-brand);border-radius:var(--atw-radius-nested);background:var(--atw-fill)}
.atw-eff-spark polyline{fill:none;stroke:currentColor;stroke-width:1.5;vector-effect:non-scaling-stroke}
.atw-routing-table{display:flex;flex-direction:column;gap:0;min-width:0}
.atw-routing-line{display:grid;grid-template-columns:minmax(84px,1.2fr) minmax(72px,.9fr) minmax(96px,1.4fr) minmax(72px,.8fr) minmax(48px,.5fr);gap:10px;align-items:center;min-width:0;font-size:13px;line-height:1.43;padding:8px 0;border-bottom:1px solid var(--atw-hairline-soft)}
.atw-routing-line:last-child{border-bottom:none}
.atw-routing-head{color:var(--atw-muted);font-weight:500;font-size:11px;letter-spacing:.05em;text-transform:uppercase;padding-top:0}
.atw-routing-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.atw-routing-cell{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--atw-ink)}
.atw-routing-head .atw-routing-cell{color:var(--atw-muted)}
.atw-member-prompt{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;color:var(--atw-muted);font-size:12px;line-height:1.43;overflow-wrap:anywhere}
.atw-member-composer{display:flex;flex-direction:column;gap:8px;padding-top:12px;border-top:1px solid var(--atw-hairline-soft)}
.atw-member-input{box-sizing:border-box;width:100%;min-height:38px;padding:8px 14px;border:1px solid transparent;border-radius:var(--atw-radius-pill);background:var(--atw-fill);color:var(--atw-ink);font:inherit;font-size:13px;line-height:1.43;transition:background-color .12s ease,box-shadow .12s ease}
.atw-member-input:focus-visible{outline:none;border-color:var(--atw-hairline);box-shadow:0 0 0 1px var(--atw-hairline)}
.atw-member-send{align-self:flex-start}
.atw-member-status{font-size:12px;line-height:1.33;color:var(--atw-muted)}
.atw-member-status--ok{color:var(--atw-success)}
.atw-member-status--error{color:var(--atw-error)}
.atw-member-error{color:var(--atw-error);font-size:12px;line-height:1.33;overflow-wrap:anywhere}
.atw-node--member{cursor:pointer}
.atw-error-card{display:flex;flex-direction:column;gap:8px;box-sizing:border-box;border:1px solid color-mix(in oklab,var(--atw-error) 40%,var(--atw-hairline));border-radius:var(--atw-radius-card);background:var(--atw-paper);padding:20px 22px;box-shadow:var(--atw-shadow-card)}
.atw-error-title{font-size:16px;line-height:1.43;font-weight:600;color:var(--atw-error)}
.atw-error-detail{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.43;color:var(--atw-muted);overflow-wrap:anywhere}
.atw-drawer{position:fixed;top:80px;right:16px;z-index:40;display:flex;flex-direction:column;box-sizing:border-box;width:min(460px,calc(100vw - 32px));max-height:calc(100vh - 180px);border:1px solid var(--atw-hairline);border-radius:var(--atw-radius-card);background:var(--atw-paper);box-shadow:0 12px 40px color-mix(in oklab,var(--atw-ink) 18%,transparent),0 0 0 1px color-mix(in oklab,var(--atw-ink) 5%,transparent);overflow:hidden}
.atw-drawer-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;box-sizing:border-box;padding:16px 18px 12px;border-bottom:1px solid var(--atw-hairline-soft)}
.atw-drawer-heading{display:flex;flex-direction:column;gap:4px;min-width:0}
.atw-drawer-title{font-size:16px;line-height:1.43;font-weight:600;letter-spacing:-0.01em;overflow-wrap:anywhere}
.atw-drawer-body{display:flex;flex-direction:column;gap:16px;flex:1;min-height:0;overflow:auto;padding:16px 18px 20px;scrollbar-width:thin}
.atw-rel-chip--contract{color:var(--atw-brand);background:color-mix(in oklab,var(--atw-brand) 10%,var(--atw-paper));border:1px solid color-mix(in oklab,var(--atw-brand) 25%,transparent);cursor:pointer}
.atw-rel-chip--contract:hover{background:color-mix(in oklab,var(--atw-brand) 20%,var(--atw-paper))}
.atw-devkit{position:fixed;top:80px;right:16px;z-index:42;display:flex;flex-direction:column;box-sizing:border-box;width:min(520px,calc(100vw - 32px));max-height:calc(100vh - 180px);border:1px solid var(--atw-hairline);border-radius:var(--atw-radius-card);background:var(--atw-paper);box-shadow:0 12px 40px color-mix(in oklab,var(--atw-ink) 18%,transparent),0 0 0 1px color-mix(in oklab,var(--atw-ink) 5%,transparent);overflow:hidden}
.atw-devkit-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;box-sizing:border-box;padding:16px 18px 12px;border-bottom:1px solid var(--atw-hairline-soft)}
.atw-devkit-heading{display:flex;flex-direction:column;gap:4px;min-width:0}
.atw-devkit-title{font-size:16px;line-height:1.43;font-weight:600;letter-spacing:-0.01em;overflow-wrap:anywhere}
.atw-devkit-tabs{display:flex;align-items:center;gap:6px;box-sizing:border-box;padding:8px 18px;border-bottom:1px solid var(--atw-hairline-soft);background:var(--atw-fill)}
.atw-devkit-tab{padding:4px 10px;font-size:12px;font-weight:500;border:none;border-radius:var(--atw-radius-pill);background:transparent;color:var(--atw-muted);cursor:pointer;transition:background-color .12s ease,color .12s ease}
.atw-devkit-tab:hover{color:var(--atw-ink);background:color-mix(in oklab,var(--atw-ink) 6%,transparent)}
.atw-devkit-tab--active{color:var(--atw-paper);background:var(--atw-brand);font-weight:600}
.atw-devkit-tab--active:hover{color:var(--atw-paper);background:var(--atw-brand)}
.atw-devkit-body{display:flex;flex-direction:column;gap:14px;flex:1;min-height:0;overflow:auto;padding:16px 18px 20px;scrollbar-width:thin}
.atw-devkit-card{display:flex;flex-direction:column;gap:6px;box-sizing:border-box;padding:12px 14px;border:1px solid var(--atw-hairline);border-radius:var(--atw-radius-nested);background:var(--atw-paper);box-shadow:0 1px 3px color-mix(in oklab,var(--atw-ink) 4%,transparent)}
.atw-devkit-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.atw-devkit-card-title{font-size:14px;font-weight:600;letter-spacing:-0.01em;color:var(--atw-ink);overflow-wrap:anywhere}
.atw-devkit-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:var(--atw-radius-pill);font-size:11px;font-weight:600;background:color-mix(in oklab,var(--atw-brand) 12%,var(--atw-paper));color:var(--atw-brand)}
.atw-devkit-methods{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}
.atw-devkit-method-chip{padding:1px 6px;border-radius:var(--atw-radius-nested);font-size:11px;font-family:monospace;background:var(--atw-fill);color:var(--atw-ink);border:1px solid var(--atw-hairline-soft)}
.atw-section{display:flex;flex-direction:column;gap:8px;min-width:0}
.atw-section-title{color:var(--atw-muted);font-size:11px;line-height:1.33;font-weight:500;letter-spacing:.05em;text-transform:uppercase}
.atw-list{display:flex;flex-direction:column;gap:4px;margin:0;padding-left:18px;font-size:13px;line-height:1.43;overflow-wrap:anywhere}
.atw-kv{display:flex;gap:8px;min-width:0;font-size:13px;line-height:1.43}
.atw-kv-key{flex:none;min-width:72px;color:var(--atw-muted)}
.atw-kv-value{min-width:0;overflow-wrap:anywhere}
.atw-pre{margin:0;padding:10px 12px;border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-nested);background:var(--atw-surface);color:var(--atw-muted);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.43;white-space:pre-wrap;overflow-wrap:anywhere}
.atw-command{display:flex;align-items:baseline;gap:8px;min-width:0;font-size:13px;line-height:1.43}
.atw-command-text{min-width:0;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.43}
.atw-finding{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-nested);background:var(--atw-surface);font-size:13px;line-height:1.43}
.atw-finding-claim{overflow-wrap:anywhere}
.atw-record{display:flex;flex-direction:column;gap:6px;padding:12px 14px;border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-nested);background:var(--atw-surface)}
.atw-record-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.atw-record-summary{color:var(--atw-muted);overflow-wrap:anywhere}
.atw-right{min-width:0;margin-left:auto}
.atw-collab{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:20px;align-items:start;min-width:0}
.atw-flow-stack{display:flex;flex-direction:column;gap:12px;min-width:0}
.atw-collab-row{display:flex;flex-direction:column;gap:4px;box-sizing:border-box;min-width:0;padding:10px 12px;border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-nested);background:var(--atw-paper)}
.atw-collab-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.atw-collab-text{font-size:13px;line-height:1.43;overflow-wrap:anywhere}
.atw-collab-sub{color:var(--atw-muted);font-size:12px;line-height:1.33;overflow-wrap:anywhere}
.atw-channel{display:flex;flex-direction:column}
.atw-channel-item{display:flex;flex-direction:column;gap:4px;min-width:0;padding:10px 12px;border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-nested);background:var(--atw-paper);margin-bottom:8px}
.atw-channel-item:last-child{margin-bottom:0}
.atw-channel-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.atw-channel-from{min-width:0;max-width:46%;overflow:hidden;font-size:12px;line-height:1.33;font-weight:500;white-space:nowrap;text-overflow:ellipsis}
.atw-channel-time{margin-left:auto;color:var(--atw-muted);font-size:11px;line-height:1.33;white-space:nowrap}
.atw-channel-ref{box-sizing:border-box;border:1px solid transparent;border-radius:var(--atw-radius-pill);background:var(--atw-fill);color:var(--atw-muted);font:inherit;font-size:11px;line-height:1.33;padding:1px 8px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.atw-channel-ref:hover{background:color-mix(in oklab,var(--atw-ink) 8%,var(--atw-paper));color:var(--atw-ink)}
.atw-channel-ref:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-channel-text{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;line-height:1.43;overflow-wrap:anywhere}
.atw-channel-text--expanded{display:block;overflow:visible}
.atw-channel-toggle{align-self:flex-start;margin-top:2px;padding:0;border:0;background:none;color:var(--atw-brand);font:inherit;font-size:12px;line-height:1.33;font-weight:500;cursor:pointer}
.atw-channel-toggle:hover{text-decoration:underline}
.atw-open-queue{display:flex;flex-direction:column;gap:10px;min-width:0}
.atw-open-queue-label{color:var(--atw-muted);font-size:11px;line-height:1.33;font-weight:500;letter-spacing:.05em;text-transform:uppercase}
.atw-open-queue-cards{display:flex;gap:10px;flex-wrap:wrap;min-width:0}
.atw-open-card{display:flex;flex-direction:column;gap:4px;box-sizing:border-box;width:180px;padding:12px 14px;border:1px dashed var(--atw-hairline);border-radius:var(--atw-radius-nested);background:color-mix(in oklab,var(--atw-surface) 55%,var(--atw-paper));color:var(--atw-ink);font:inherit;font-size:13px;line-height:1.43;text-align:left;cursor:pointer;min-width:0;transition:background-color .12s ease}
.atw-open-card:hover{background:var(--atw-fill)}
.atw-open-card:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-open-card-head{display:flex;align-items:center;gap:6px;min-width:0}
.atw-open-card-subject{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.atw-open-card-meta{overflow:hidden;color:var(--atw-muted);font-size:12px;line-height:1.33;white-space:nowrap;text-overflow:ellipsis}
.atw-proposal-list{display:flex;flex-direction:column;gap:10px}
.atw-proposal{display:flex;flex-direction:column;gap:6px;box-sizing:border-box;min-width:0;padding:12px 14px;border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-nested);background:var(--atw-paper)}
.atw-proposal--blocking{border-color:color-mix(in oklab,var(--atw-warn) 55%,var(--atw-hairline))}
.atw-proposal-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.atw-proposal-by{color:var(--atw-muted);font-size:12px;line-height:1.33}
.atw-proposal-text{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;line-height:1.43;overflow-wrap:anywhere}
.atw-proposal-tally{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.atw-proposal-meta{color:var(--atw-muted);font-size:12px;line-height:1.33}
.atw-proposal-deadline{color:var(--atw-muted);font-size:12px;line-height:1.33;white-space:nowrap}
.atw-proposal-voters{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.atw-proposal-resolution{color:var(--atw-muted);font-size:13px;line-height:1.43;overflow-wrap:anywhere}
.atw-collab-list{display:flex;flex-direction:column;gap:8px;min-width:0}
.atw-topo-note{margin-top:8px;color:var(--atw-muted);font-size:11px;line-height:1.33}
.atw-badge--review{background:color-mix(in oklab,var(--atw-brand) 10%,var(--atw-paper));color:var(--atw-brand);font-size:10px;padding:1px 7px}
.atw-live-dot{display:inline-block;flex:none;width:7px;height:7px;margin-right:6px;border-radius:50%;background:var(--atw-success);box-shadow:0 0 0 2px color-mix(in oklab,var(--atw-success) 22%,transparent);vertical-align:middle;animation:atw-pulse 1.6s ease-in-out infinite}
.atw-topo-col{transition:background-color .15s ease,border-color .15s ease,opacity .15s ease}
.atw-topo-col--active{border-color:color-mix(in oklab,var(--atw-success) 38%,var(--atw-hairline));background:color-mix(in oklab,var(--atw-success) 7%,var(--atw-paper));box-shadow:0 0 0 1px color-mix(in oklab,var(--atw-success) 22%,transparent)}
.atw-topo-col--active .atw-topo-col-head{border-color:color-mix(in oklab,var(--atw-success) 40%,var(--atw-hairline))}
.atw-topo-col--active .atw-dot{background:var(--atw-success);animation:atw-pulse 1.6s ease-in-out infinite}
.atw-topo-col--inactive{opacity:.82}
.atw-topo-col--inactive .atw-topo-col-head{opacity:1}
.atw-topo-col--inactive:hover{opacity:1}
.atw-badge--live{background:color-mix(in oklab,var(--atw-success) 14%,var(--atw-paper));color:var(--atw-success);font-size:10px;padding:1px 7px}
.atw-card-flags .atw-rel-chip{font-size:10px;padding:1px 7px;max-width:150px;overflow:hidden;text-overflow:ellipsis}
.atw-rel-strip{display:flex;flex-direction:column;gap:6px;margin-top:12px;padding:10px 2px 0;border-top:1px dashed var(--atw-hairline)}
.atw-rel-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.atw-rel-label{color:var(--atw-muted);font-size:11px;font-weight:500;line-height:1.33;letter-spacing:.04em;text-transform:uppercase;min-width:64px}
.atw-rel-chip{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;max-width:100%;padding:2px 10px;border-radius:999px;background:var(--atw-fill);color:var(--atw-ink);font-size:11px;font-weight:500;line-height:1.33;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.atw-rel-chip--out{background:color-mix(in oklab,var(--atw-brand) 10%,var(--atw-paper));color:var(--atw-brand)}
.atw-topo-reviews{margin-top:10px}
.atw-peer-strip{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;color:var(--atw-muted);font-size:12px;line-height:1.33}
.atw-peer-strip-label{font-weight:500;letter-spacing:.05em;text-transform:uppercase;font-size:11px}
.atw-peer-chip{border-radius:var(--atw-radius-pill);background:var(--atw-fill);padding:2px 10px;color:var(--atw-ink);font-weight:500}
.atw-edge--topo{stroke-width:1.2}
.atw-edge--topo.atw-edge--owns{opacity:.5}
.atw-edge--topo.atw-edge--lead{opacity:.45}
.atw-edge--lead-bus{opacity:.3}
.atw-edge--topo.atw-edge--review{stroke-dasharray:3 4;opacity:.9}
.atw-topo-canvas{position:relative;height:auto;border:none;background:none;overflow:visible;border-radius:0}
.atw-topo-flex{display:flex;flex-direction:column;gap:16px;min-width:0}
.atw-topo-leadrow{display:flex;align-items:center;justify-content:center;gap:12px;flex-wrap:wrap;padding:4px 0 2px}
.atw-topo-leadrow .atw-node{position:static;transform:none;max-width:100%}
.atw-topo-grid{display:flex;flex-wrap:wrap;justify-content:center;align-items:flex-start;gap:14px;min-width:0}
.atw-topo-col{display:flex;flex-direction:column;align-items:center;gap:9px;box-sizing:border-box;flex:0 1 252px;min-width:218px;max-width:330px;padding:12px 12px 12px;border:1px solid var(--atw-hairline-soft);border-radius:var(--atw-radius-card);background:color-mix(in oklab,var(--atw-surface) 45%,var(--atw-paper))}
.atw-topo-col-head{position:static;transform:none;display:flex;align-items:center;flex-wrap:wrap;row-gap:4px;justify-content:flex-start;gap:6px;box-sizing:border-box;width:100%;max-width:100%;padding:4px 12px;border:1px solid var(--atw-hairline);border-radius:var(--atw-radius-pill);background:var(--atw-paper);color:var(--atw-ink);font:inherit;font-size:12px;line-height:1.33;font-weight:500;cursor:pointer}
.atw-topo-col-head:hover{background:var(--atw-fill)}
.atw-topo-col-head:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-topo-col-name{flex:1 1 auto;min-width:0;overflow:hidden;font-weight:600;text-overflow:ellipsis;white-space:nowrap}
.atw-topo-col-head .atw-badge{flex:none}
.atw-topo-col-head .atw-node-stop{flex:none}
.atw-topo-items{display:flex;flex-direction:column;gap:6px;width:100%;flex:1 1 auto}
.atw-topo-item{position:static;transform:none;display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;max-width:none;padding:5px 10px;border:1px solid var(--atw-hairline);border-radius:var(--atw-radius-pill);background:var(--atw-paper);color:var(--atw-ink);font:inherit;font-size:12px;line-height:1.33;text-align:left;cursor:pointer;white-space:nowrap}
.atw-topo-item:hover{background:color-mix(in oklab,var(--atw-ink) 3%,var(--atw-paper))}
.atw-topo-item:focus-visible{outline:2px solid var(--atw-brand);outline-offset:2px}
.atw-topo-item .atw-badge{margin-left:auto;flex:none;max-width:62%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.atw-topo-item-id{overflow:hidden;font-weight:600;text-overflow:ellipsis}
.atw-topo-emptycol{display:flex;align-items:center;justify-content:center;flex:1 1 auto;min-height:64px;color:var(--atw-muted);font-size:11px;line-height:1.33;padding:0}
.atw-topo-unassigned{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 2px 0;border-top:1px dashed var(--atw-hairline)}
.atw-topo-unassigned-label{color:var(--atw-muted);font-size:11px;font-weight:500;letter-spacing:.04em;text-transform:uppercase}
.atw-topo-unassigned .atw-topo-item{width:auto;max-width:220px}
.atw-panel--topo{max-height:640px;min-height:0}
@keyframes atw-pulse{0%,100%{opacity:1}50%{opacity:.45}}
@media (max-width:720px){.atw-root{padding:16px}.atw-title{font-size:24px}.atw-header{gap:16px}.atw-stat{padding:10px 14px;min-width:88px}.atw-stat-value{font-size:24px}.atw-scroll{gap:16px}.atw-main,.atw-lower,.atw-collab{gap:16px}}
@media (prefers-reduced-motion:reduce){.atw-node--st-running{animation:none}.atw-live-dot,.atw-topo-col--active .atw-dot{animation:none}.atw-card,.atw-panel,.atw-btn,.atw-filter,.atw-event,.atw-member-line--button,.atw-member-transcript-item--button{transition:none}.atw-card:hover{transform:none}}
`

    // ---------------------------------------------------------------------
    // Small render helpers
    // ---------------------------------------------------------------------

    function badge(label, tone, key) {
      return h('span', { key, className: 'atw-badge' + (tone ? ' atw-badge--' + tone : '') }, label)
    }

    function panelHead(title, hint) {
      return h(
        'div',
        { className: 'atw-panel-head' },
        h('span', { className: 'atw-panel-title' }, title),
        hint ? h('span', { className: 'atw-panel-hint', title: hint }, hint) : null,
      )
    }

    function kvRow(key, label, value, element) {
      return h(
        'div',
        { key, className: 'atw-kv' },
        h('span', { className: 'atw-kv-key' }, label),
        h('span', { className: 'atw-kv-value' }, element === undefined ? value : element),
      )
    }

    function bulletList(key, title, entries) {
      if (entries.length === 0) return null
      return h(
        'div',
        { key, className: 'atw-section' },
        h('div', { className: 'atw-section-title' }, title),
        h('ul', { className: 'atw-list' }, entries.map((entry, index) => h('li', { key: key + '-' + index }, entry))),
      )
    }

    function legendLine(key, text, modifier) {
      return h(
        'span',
        { key, className: 'atw-legend-item' },
        h('span', { className: 'atw-legend-line' + (modifier ? ' ' + modifier : '') }),
        text,
      )
    }

    // ---------------------------------------------------------------------
    // Panels
    // ---------------------------------------------------------------------

    function renderHeader(view, run, team) {
      const tr = view.tr
      const items = run ? normalizeRunItems(run) : []
      const counts = run && run.counts && typeof run.counts === 'object' ? run.counts : null
      const total = counts === null ? items.length : num(counts.total, items.length)
      const approvedFromCounts = counts === null ? Number.NaN : num(counts.approved, Number.NaN)
      const approved = Number.isFinite(approvedFromCounts) ? approvedFromCounts : items.filter((item) => item.status === 'approved').length
      const ratio = total > 0 ? Math.max(0, Math.min(100, (approved / total) * 100)) : 0
      const updated = view.lastUpdated > 0 ? tr('header.updated', { when: relativeTime(view.lastUpdated, view.now, tr) }) : tr('header.never')
      const runId = run && run.id ? str(run.id) : ''
      const openCount = items.filter((item) => item.status === 'pending' || item.status === 'in_review' || item.status === 'changes_requested').length
      const activeCount = team.members.filter((member) => member.status === 'running').length
      const stat = (key, value, label) =>
        h(
          'div',
          { key, className: 'atw-stat' },
          h('span', { className: 'atw-stat-value' }, value),
          h('span', { className: 'atw-stat-label' }, label),
        )
      return h(
        'div',
        { className: 'atw-header' },
        h(
          'div',
          { className: 'atw-header-main' },
          h('div', { className: 'atw-title' }, tr('board.title')),
          h(
            'div',
            { className: 'atw-subtitle', title: run && run.objective ? str(run.objective) : undefined },
            run ? str(run.objective, tr('header.noRun')) : tr('header.noRun'),
          ),
          run
            ? h(
                'div',
                { className: 'atw-stats' },
                stat('approved', approved + '/' + total, tr('stat.approved')),
                stat('members', String(team.members.length), tr('stat.members')),
                stat('active', String(activeCount), tr('stat.active')),
                stat('open', String(openCount), tr('stat.open')),
              )
            : null,
        ),
        h(
          'div',
          { className: 'atw-header-side' },
          runId ? badge(tr('header.run', { id: runId }), 'idle', 'run-id') : null,
          run ? badge(phaseLabel(tr, run.phase), phaseTone(run.phase), 'phase') : null,
          run
            ? h(
                'span',
                { key: 'progress', className: 'atw-progress', title: tr('header.progress', { done: approved, total }) },
                h('span', { className: 'atw-meta' }, tr('header.progress', { done: approved, total })),
                h(
                  'span',
                  { className: 'atw-progress-track' },
                  h('span', { className: 'atw-progress-fill', style: { width: ratio + '%' } }),
                ),
              )
            : null,
          h('span', { key: 'updated', className: 'atw-meta' }, updated),
          h('span', { key: 'members', className: 'atw-meta' }, tr('header.members', { n: team.members.length })),
          view.paused ? badge(tr('header.paused'), 'warn', 'paused') : null,
          h('button', { key: 'refresh', className: 'atw-btn atw-btn--primary', type: 'button', onClick: view.actions.refresh }, tr('header.refresh')),
          h(
            'button',
            {
              key: 'devkit',
              className: 'atw-btn atw-btn--ghost' + (view.devkitOpen ? ' atw-btn--active' : ''),
              type: 'button',
              onClick: view.actions.toggleDevkit,
              title: tr('header.devkitTooltip'),
            },
            '🏛️ ' + tr('header.devkit'),
          ),
          h(
            'button',
            { key: 'pause', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: view.actions.togglePaused },
            view.paused ? tr('header.resume') : tr('header.pause'),
          ),
        ),
      )
    }

    function renderOfflineStrip(view) {
      if (!view.error) return null
      const tr = view.tr
      const detail = str(view.error.message)
      return h(
        'div',
        { className: 'atw-error-strip', role: 'alert' },
        h('span', { className: 'atw-error-text', title: detail }, tr('header.offline') + (detail ? ' · ' + detail : '')),
        h('button', { className: 'atw-btn atw-btn--primary', type: 'button', onClick: view.actions.refresh }, tr('error.retry')),
      )
    }

    function renderPipelineBanner(view, run) {
      if (!run) return null
      const tr = view.tr
      const items = run.items ? normalizeRunItems(run) : []
      const stage =
        run.pipelineStage ||
        (items.some((i) => i.status === 'changes_requested')
          ? 'reworking'
          : items.some((i) => i.status === 'in_review')
            ? 'reviewing'
            : items.some((i) => i.status === 'running')
              ? 'implementing'
              : items.length > 0 && items.every((i) => i.status === 'approved')
                ? 'converged'
                : 'planning')

      const stageOrder = ['planning', 'implementing', 'reviewing', 'reworking', 'converged']
      const currentKey = stage === 'finalized' ? 'converged' : stage
      const stageIndex = stageOrder.indexOf(currentKey)

      const counts = {
        planning: items.filter((i) => i.status === 'pending').length,
        implementing: items.filter((i) => i.status === 'running').length,
        reviewing: items.filter((i) => i.status === 'in_review').length,
        reworking: items.filter((i) => i.status === 'changes_requested').length,
        converged: items.filter((i) => i.status === 'approved').length,
      }

      const steps = stageOrder.map((key, index) => {
        let stateClass = 'atw-pipeline-step--upcoming'
        if (index < stageIndex || stage === 'finalized') {
          stateClass = 'atw-pipeline-step--done'
        } else if (index === stageIndex) {
          stateClass = 'atw-pipeline-step--active'
        }
        const label =
          key === 'planning'
            ? tr('pipeline.planning')
            : key === 'implementing'
              ? tr('pipeline.implementing')
              : key === 'reviewing'
                ? tr('pipeline.reviewing')
                : key === 'reworking'
                  ? tr('pipeline.reworking')
                  : tr('pipeline.converged')
        const count = counts[key]
        return h(
          'div',
          { key, className: 'atw-pipeline-step ' + stateClass },
          h(
            'div',
            { className: 'atw-pipeline-step-head' },
            h('span', { className: 'atw-pipeline-step-num' }, String(index + 1)),
            h('span', { className: 'atw-pipeline-step-label' }, label),
            count > 0 ? h('span', { className: 'atw-pipeline-step-count' }, tr('pipeline.stageCount', { n: count })) : null,
          ),
          index < stageOrder.length - 1 ? h('span', { key: 'arrow-' + key, className: 'atw-pipeline-arrow', 'aria-hidden': true }, '→') : null,
        )
      })

      let notice = null
      if (stage === 'reworking') {
        notice = h('div', { key: 'notice', className: 'atw-pipeline-notice atw-pipeline-notice--warn' }, tr('pipeline.noticeReworking'))
      } else if (stage === 'finalized') {
        notice = h('div', { key: 'notice', className: 'atw-pipeline-notice atw-pipeline-notice--success' }, tr('pipeline.noticeFinalized'))
      } else if (stage === 'converged') {
        notice = h('div', { key: 'notice', className: 'atw-pipeline-notice atw-pipeline-notice--brand' }, tr('pipeline.noticeConverged'))
      }

      return h(
        'div',
        { className: 'atw-pipeline-banner' },
        h('div', { className: 'atw-pipeline-steps' }, steps),
        notice,
      )
    }

    /** @returns one small Git/PR badge (kept on the shared `atw-badge` scale). */
    function gitBadge(label, tone, key) {
      return h('span', { key, className: 'atw-badge atw-badge--git' + (tone ? ' atw-badge--' + tone : '') }, label)
    }

    /** @returns the compact Git/PR badge row of one flow card, or null. */
    function renderGitBadges(view, git) {
      if (git === null) return null
      const tr = view.tr
      const badges = []
      if (git.branch !== '') {
        badges.push(h('span', { key: 'branch', className: 'atw-badge atw-badge--git', title: git.branch }, tr('git.branch', { branch: git.branch })))
      }
      if (git.worktreeBranch !== '' && git.worktreeBranch !== git.branch) {
        if (git.worktreeMergeError !== '') {
          badges.push(
            h(
              'span',
              {
                key: 'worktree-conflict',
                className: 'atw-badge atw-badge--error',
                title: git.worktreeMergeError,
              },
              '⚠ ' + tr('git.mergeConflict'),
            ),
          )
        } else {
          badges.push(
            h(
              'span',
              {
                key: 'worktree',
                className: 'atw-badge atw-badge--git' + (git.worktreeMerged ? ' atw-badge--success' : ''),
                title: git.worktreePath || git.worktreeBranch,
              },
              git.worktreeMerged ? '✓ ' + tr('card.merged') : '⎇ ' + tr('card.worktree'),
            ),
          )
        }
      }
      if (git.pushed) badges.push(gitBadge(tr('git.pushed'), 'success', 'pushed'))
      if (git.verify !== null) badges.push(gitBadge(git.verify.ok ? tr('git.verifyOk') : tr('git.verifyFail'), git.verify.ok ? 'success' : 'error', 'verify'))
      if (git.pr !== null) {
        const label = Number.isFinite(git.pr.number) ? tr('git.pr', { number: git.pr.number }) : tr('git.prUnknown')
        const clickable = git.pr.mode === 'gh' && git.pr.url !== ''
        badges.push(
          clickable
            ? h(
                'a',
                { key: 'pr', className: 'atw-badge atw-badge--git atw-badge--brand atw-badge--link', href: git.pr.url, target: '_blank', rel: 'noreferrer noopener', title: git.pr.url },
                label,
              )
            : h('span', { key: 'pr', className: 'atw-badge atw-badge--git', title: git.pr.mode === 'manual' ? tr('git.prManual') : git.pr.url }, label),
        )
      }
      if (Number.isFinite(git.mergedAt)) badges.push(gitBadge(tr('git.merged'), 'success', 'merged'))
      if (badges.length === 0) return null
      return h('div', { className: 'atw-card-git' }, badges)
    }

    /** @returns the drawer's plan-first block (docs/19 §4), or null without a plan. */
    function renderPlanSection(view, item) {
      const tr = view.tr
      const plan = item.plan
      if (plan === null) return null
      const blocks = [
        kvRow(
          'plan-status',
          tr('plan.status'),
          badge(plan.status === null ? tr('plan.pending') : planStatusLabel(tr, plan.status), plan.status === null ? 'idle' : PLAN_STATUS_TONES[plan.status] || 'idle'),
        ),
      ]
      if (plan.decidedBy !== '') blocks.push(kvRow('plan-decided-by', tr('plan.decidedBy'), plan.decidedBy))
      if (plan.reason !== '') blocks.push(kvRow('plan-reason', tr('plan.reason'), plan.reason))
      const lists = [
        bulletList('plan-steps', tr('plan.steps'), plan.steps),
        bulletList('plan-files', tr('plan.files'), plan.files),
        bulletList('plan-risks', tr('plan.risks'), plan.risks),
      ].filter((block) => block !== null)
      return h('div', { key: 'plan', className: 'atw-section' }, h('div', { className: 'atw-section-title' }, tr('plan.title')), blocks, lists)
    }

    /** @returns the drawer's Git/PR detail block, or null when the item has no git record. */
    function renderGitSection(view, item) {
      const tr = view.tr
      const git = item.git
      if (git === null) return null
      const rows = []
      if (git.branch !== '') rows.push(kvRow('git-branch', tr('git.branchLabel'), git.branch))
      if (git.base !== '') rows.push(kvRow('git-base', tr('git.base'), git.base))
      if (git.sha !== '') rows.push(kvRow('git-sha', tr('git.sha'), git.sha))
      if (git.remote !== '') rows.push(kvRow('git-remote', tr('git.remote'), git.remote))
      if (git.worktreeBranch !== '') {
        rows.push(kvRow('git-worktree', tr('git.worktree'), git.worktreeBranch + (git.worktreeMerged ? ' (' + tr('card.merged') + ')' : '')))
      }
      if (git.worktreePath !== '') {
        rows.push(kvRow('git-worktree-path', tr('git.worktreePath'), git.worktreePath))
      }
      if (git.worktreeMergeError !== '') {
        rows.push(kvRow('git-worktree-error', tr('git.mergeConflict'), git.worktreeMergeError))
      }
      rows.push(kvRow('git-push', tr('git.pushState'), badge(git.pushed ? tr('git.pushed') : tr('git.notPushed'), git.pushed ? 'success' : 'idle')))
      rows.push(
        kvRow(
          'git-verify',
          tr('git.verifyState'),
          git.verify === null
            ? tr('git.verifyMissing')
            : h(
                'span',
                { className: 'atw-row' },
                badge(git.verify.ok ? tr('git.verifyOk') : tr('git.verifyFail'), git.verify.ok ? 'success' : 'error'),
                Number.isFinite(git.verify.at) ? h('span', { className: 'atw-muted' }, relativeTime(git.verify.at, view.now, tr)) : null,
              ),
        ),
      )
      if (git.pr !== null) {
        const label = Number.isFinite(git.pr.number) ? tr('git.pr', { number: git.pr.number }) : tr('git.prUnknown')
        rows.push(
          kvRow(
            'git-pr',
            label,
            h(
              'span',
              { className: 'atw-row' },
              git.pr.url !== ''
                ? h('a', { className: 'atw-link', href: git.pr.url, target: '_blank', rel: 'noreferrer noopener' }, git.pr.url)
                : tr('git.prManual'),
              git.pr.mode !== '' ? h('span', { className: 'atw-muted' }, git.pr.mode) : null,
              git.pr.status !== '' ? h('span', { className: 'atw-muted' }, git.pr.status) : null,
            ),
          ),
        )
      }
      if (git.prReview !== null) {
        rows.push(kvRow('git-pr-review', tr('git.prReview'), badge(str(git.prReview.verdict, tr('common.unknown')), 'idle')))
      }
      if (git.verify !== null && git.verify.results.length > 0) {
        rows.push(
          h(
            'div',
            { key: 'git-verify-results', className: 'atw-section' },
            git.verify.results.map((result, index) =>
              h(
                'div',
                { key: 'git-verify-' + index, className: 'atw-command' },
                h('span', { className: 'atw-command-text' }, str(result.command, tr('drawer.none'))),
                badge(
                  tr('drawer.exitCode') + ' ' + (Number.isFinite(result.exitCode) ? String(result.exitCode) : '-'),
                  result.exitCode === 0 ? 'success' : Number.isFinite(result.exitCode) ? 'error' : 'idle',
                ),
              ),
            ),
          ),
        )
      }
      if (Number.isFinite(git.mergedAt)) rows.push(kvRow('git-merged', tr('git.mergedAt'), relativeTime(git.mergedAt, view.now, tr)))
      return h('div', { key: 'git', className: 'atw-section' }, h('div', { className: 'atw-section-title' }, tr('git.title')), rows)
    }

    function renderFindingPreview(view, finding) {
      const tr = view.tr
      const loc = finding.file ? (Number.isFinite(finding.line) ? finding.file + ':' + finding.line : finding.file) : ''
      const text = (loc ? '[' + loc + '] ' : '') + finding.claim
      return h(
        'div',
        {
          key: 'latest-finding',
          className: 'atw-card-finding',
          title: tr('card.findingTooltip', { id: finding.id || '?', claim: finding.claim }),
        },
        h('span', { className: 'atw-card-finding-badge' }, tr('card.findingLabel')),
        h('span', { className: 'atw-card-finding-text' }, text),
      )
    }

    function renderSummaryPreview(view, summary) {
      return h(
        'div',
        {
          key: 'summary-preview',
          className: 'atw-card-summary',
          title: summary,
        },
        h('span', { className: 'atw-card-summary-icon' }, '💬'),
        h('span', { className: 'atw-card-summary-text' }, summary),
      )
    }

    function renderItemCard(view, card, activeOwners = new Set()) {
      const tr = view.tr
      const item = card.item
      const tone = statusTone(item.status)
      const reviews = item.reviews
      const selected = view.selectedItemId !== null && view.selectedItemId === item.id
      let className = 'atw-card atw-card--' + tone
      if (reviews.pendingReviewer !== '') className += ' atw-card--pending-review'
      if (selected) className += ' atw-card--selected'
      const claimBy = item.claim === null ? '' : item.claim.by
      const claimable = item.assignment === 'open' && claimBy === '' && item.status === 'pending'
      const proposalsOpen = Number.isFinite(item.openProposals) && item.openProposals > 0
      const memberCreated = item.origin === 'member'
      return h(
        'div',
        {
          key: card.key,
          className,
          role: 'button',
          tabIndex: 0,
          'aria-pressed': selected,
          title: item.subject,
          style: {
            left: card.x + 'px',
            top: card.y + 'px',
            width: FLOW.cardWidth + 'px',
            height: (Number.isFinite(card.height) ? card.height : FLOW.cardHeight) + 'px',
          },
          onClick: () => view.actions.toggleItem(item.id),
          onKeyDown: (event) => {
            if (event && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault()
              view.actions.toggleItem(item.id)
            }
          },
        },
        h(
          'div',
          { className: 'atw-card-head' },
          h('span', { className: 'atw-card-id' }, item.id),
          badge(statusLabel(tr, item.status), tone, 'status'),
        ),
        h('div', { className: 'atw-card-subject' }, str(item.subject, tr('drawer.none'))),
        h(
          'div',
          { className: 'atw-card-meta' },
          activeOwners.has(item.owner)
            ? h('span', { key: 'live', className: 'atw-live-dot', title: tr('member.status.running'), 'aria-hidden': true })
            : null,
          tr('flow.owner', { name: str(item.owner, tr('common.unknown')) }),
        ),
        renderGitBadges(view, item.git),
        item.latestFinding !== null
          ? renderFindingPreview(view, item.latestFinding)
          : item.summaryPreview !== null
            ? renderSummaryPreview(view, item.summaryPreview)
            : null,
        h(
          'div',
          { className: 'atw-card-flags' },
          h('span', { key: 'round' }, tr('flow.round', { submitted: reviews.submittedRounds, max: reviews.maxRounds })),
          item.blockedBy.length > 0
            ? h(
                'span',
                { key: 'deps', className: 'atw-rel-chip', title: item.blockedBy.join(', ') },
                tr('flow.dependsOn') + ' ' + item.blockedBy.join(' · '),
              )
            : card.unlocks.length > 0
              ? h(
                  'span',
                  { key: 'unlocks', className: 'atw-rel-chip atw-rel-chip--out', title: card.unlocks.join(', ') },
                  tr('flow.unlocks') + ' ' + card.unlocks.join(' · '),
                )
              : null,
          // docs/19 §5.2: plan-first state rides on the card; the rest of the
          // flags stay in the detail drawer (docs/16 §3 noise budget).
          item.plan !== null && item.plan.status !== null
            ? badge(planStatusLabel(tr, item.plan.status), PLAN_STATUS_TONES[item.plan.status] || 'idle', 'plan')
            : null,
          memberCreated
            ? h(
                'span',
                {
                  key: 'origin',
                  className: 'atw-badge atw-badge--member',
                  title: item.createdBy === '' ? undefined : tr('flow.createdBy', { name: item.createdBy }),
                },
                tr('flow.memberItem'),
              )
            : claimBy !== ''
              ? badge(tr('flow.claimed', { name: claimBy }), 'brand', 'claim')
              : claimable
                ? badge(tr('flow.openAssignment'), 'warn', 'open')
                : proposalsOpen
                  ? badge(tr('flow.proposalsOpen', { n: item.openProposals }), 'warn', 'proposals')
                  : null,
          item.handoffPacket && item.handoffPacket.contractId
            ? h(
                'span',
                {
                  key: 'contract-chip',
                  className: 'atw-rel-chip atw-rel-chip--contract',
                  title: tr('card.contractTitle', { id: item.handoffPacket.contractId, entry: item.handoffPacket.entry || '' }),
                  onClick: (e) => {
                    e.stopPropagation()
                    view.actions.openDevkit('handoffs')
                  },
                },
                '📜 ' + item.handoffPacket.contractId,
              )
            : null,
        ),
      )
    }

    function renderOpenQueueCard(view, entry) {
      const tr = view.tr
      const item = entry.item
      const subject = item === null ? '' : item.subject
      return h(
        'div',
        {
          key: entry.key,
          className: 'atw-open-card',
          role: 'button',
          tabIndex: 0,
          title: entry.id + (subject !== '' ? ' · ' + subject : ''),
          onClick: () => view.actions.toggleItem(entry.id),
          onKeyDown: (event) => {
            if (event && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault()
              view.actions.toggleItem(entry.id)
            }
          },
        },
        h('div', { className: 'atw-open-card-head' }, h('span', { className: 'atw-card-id' }, entry.id), badge(tr('flow.openAssignment'), 'warn', 'open')),
        h('div', { className: 'atw-open-card-subject' }, str(subject, tr('drawer.none'))),
        h('div', { className: 'atw-open-card-meta' }, tr('flow.owner', { name: tr('drawer.none') })),
      )
    }

    function renderFlowPanel(view, run, team) {
      const tr = view.tr
      const layout = computeFlowLayout(run)
      const activeOwners = new Set(team.members.filter((member) => member.status === 'running').map((member) => member.name))
      const zoomHead = h(
        'div',
        { className: 'atw-panel-head' },
        h('span', { className: 'atw-panel-title' }, tr('flow.title'), h('span', { className: 'atw-panel-hint' }, ' ' + tr('flow.hint'))),
        h(
          'div',
          { className: 'atw-zoom', role: 'group', 'aria-label': tr('flow.zoomGroup') },
          h(
            'button',
            {
              key: 'out',
              type: 'button',
              className: 'atw-zoom-btn',
              title: tr('flow.zoomOut'),
              'aria-label': tr('flow.zoomOut'),
              onClick: () => view.actions.zoomFlowBy(-0.1),
            },
            '−',
          ),
          h('span', { className: 'atw-zoom-value', 'aria-live': 'polite' }, Math.round(view.flowZoom * 100) + '%'),
          h(
            'button',
            {
              key: 'in',
              type: 'button',
              className: 'atw-zoom-btn',
              title: tr('flow.zoomIn'),
              'aria-label': tr('flow.zoomIn'),
              onClick: () => view.actions.zoomFlowBy(0.1),
            },
            '+',
          ),
          h(
            'button',
            {
              key: 'fit',
              type: 'button',
              className: 'atw-zoom-btn atw-zoom-btn--text',
              title: tr('flow.zoomFit'),
              'aria-label': tr('flow.zoomFit'),
              onClick: () => view.actions.fitFlow(),
            },
            tr('flow.zoomFit'),
          ),
          h(
            'button',
            {
              key: 'reset',
              type: 'button',
              className: 'atw-zoom-btn atw-zoom-btn--text',
              title: tr('flow.zoomReset'),
              'aria-label': tr('flow.zoomReset'),
              onClick: () => view.actions.resetFlowZoom(),
            },
            '100%',
          ),
        ),
      )
      const body =
        layout.cards.length === 0
          ? h('div', { className: 'atw-muted' }, tr('flow.empty'))
          : h(
              'div',
              {
                className: 'atw-flow-scroll',
                ref: view.flowScrollRef,
                onPointerDown: view.actions.flowPointerDown,
                onPointerMove: view.actions.flowPointerMove,
                onPointerUp: view.actions.flowPointerUp,
                onPointerLeave: view.actions.flowPointerUp,
              },
              h(
                'div',
                { className: 'atw-flow-canvas', ref: view.flowStageRef, style: { width: layout.width + 'px', height: layout.height + 'px', zoom: view.flowZoom } },
                h(
                  'svg',
                  {
                    className: 'atw-svg',
                    width: layout.width,
                    height: layout.height,
                    viewBox: '0 0 ' + layout.width + ' ' + layout.height,
                    'aria-hidden': true,
                  },
                  h(
                    'defs',
                    null,
                    h(
                      'marker',
                      {
                        id: view.markerId,
                        viewBox: '0 0 8 8',
                        refX: 7,
                        refY: 4,
                        markerWidth: 7,
                        markerHeight: 7,
                        orient: 'auto-start-reverse',
                      },
                      h('polygon', { className: 'atw-arrow', points: '0,0 8,4 0,8' }),
                    ),
                  ),
                  layout.edges.map((edge) =>
                    h('path', { key: edge.key, className: 'atw-edge ' + edge.className, d: edge.d, markerEnd: 'url(#' + view.markerId + ')' }),
                  ),
                ),
                layout.columns.map((column, index) =>
                  h(
                    'div',
                    {
                      key: 'wave-' + index,
                      className: 'atw-wave-label',
                      style: { left: FLOW.padX + index * (FLOW.cardWidth + FLOW.columnGap) + 'px', top: '3px' },
                    },
                    column.label > 0 ? tr('flow.wave', { n: column.label }) : tr('flow.waveUnknown'),
                  ),
                ),
                layout.cards.map((card) => renderItemCard(view, card, activeOwners)),
              ),
            )
      const collaboration = normalizeCollaboration(run)
      const byId = new Map()
      for (const card of layout.cards) if (!byId.has(card.item.id)) byId.set(card.item.id, card.item)
      const queue = collaboration.openQueue.map((id, index) => ({ key: 'open-' + index + '-' + id, id, item: byId.get(id) || null }))
      const lane =
        queue.length === 0
          ? null
          : h(
              'div',
              { className: 'atw-open-queue' },
              h('div', { className: 'atw-open-queue-label' }, tr('flow.openQueue')),
              h('div', { className: 'atw-open-queue-cards' }, queue.map((entry) => renderOpenQueueCard(view, entry))),
            )
      const reviewGroups = new Map()
      for (const card of layout.cards) {
        for (const reviewer of card.item.reviewers) {
          if (!reviewGroups.has(reviewer)) reviewGroups.set(reviewer, [])
          reviewGroups.get(reviewer).push(card.item.id)
        }
      }
      const relationStrip =
        layout.relations.length === 0 && reviewGroups.size === 0
          ? null
          : h(
              'div',
              { className: 'atw-rel-strip' },
              layout.relations.length === 0
                ? null
                : h(
                    'div',
                    { className: 'atw-rel-group' },
                    h('span', { className: 'atw-rel-label' }, tr('flow.dependencies')),
                    layout.relations.map((relation) =>
                      h('span', { key: relation.key, className: 'atw-rel-chip', title: relation.from + ' → ' + relation.to }, relation.from + ' → ' + relation.to),
                    ),
                  ),
              reviewGroups.size === 0
                ? null
                : h(
                    'div',
                    { className: 'atw-rel-group' },
                    h('span', { className: 'atw-rel-label' }, tr('flow.reviews')),
                    Array.from(reviewGroups.entries()).map(([reviewer, ids]) =>
                      h(
                        'span',
                        { key: 'review-' + reviewer, className: 'atw-rel-chip atw-rel-chip--out', title: reviewer + ' → ' + ids.join(', ') },
                        reviewer + ' → ' + ids.join(' · '),
                      ),
                    ),
                  ),
            )
      return h(
        'section',
        { className: 'atw-panel atw-panel--flow' },
        zoomHead,
        h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-flow-stack' }, lane, body, relationStrip)),
      )
    }

    function renderTopologyPanel(view, team, run) {
      const tr = view.tr
      const items = run ? normalizeRunItems(run) : []
      const topology = computeTopology(team, items, normalizeCollaboration(run))
      const activeCount = topology.columns.filter((column) => column.member.status === 'running').length
      const hint =
        tr('topology.members') +
        ' ' +
        topology.participantCount +
        ' · ' +
        tr('topology.items') +
        ' ' +
        items.length +
        (activeCount > 0 ? ' · ' + tr('topology.active', { n: activeCount }) : '') +
        (topology.idleCount > 0 ? ' · ' + tr('topology.idle', { n: topology.idleCount }) : '')
      const empty = team.members.length === 0 && items.length === 0
      const itemTitle = (item) =>
        item.id +
        ' · ' +
        statusLabel(tr, item.status) +
        (item.subject ? ' · ' + item.subject : '') +
        (item.reviewers.length > 0 ? ' · ' + tr('topology.reviewedBy', { names: item.reviewers.join(', ') }) : '')
      const itemChip = (item) =>
        h(
          'button',
          {
            key: 'item-' + item.id,
            type: 'button',
            className: 'atw-topo-item atw-node atw-node--item atw-node--tone-' + statusTone(item.status),
            title: itemTitle(item),
            onClick: () => view.actions.toggleItem(item.id),
          },
          h('span', { className: 'atw-dot' }),
          h('span', { className: 'atw-topo-item-id' }, item.id),
          item.reviewers.length === 0
            ? null
            : h(
                'span',
                { key: 'review', className: 'atw-badge atw-badge--review' },
                tr('topology.reviewedBy', { names: item.reviewers.length > 1 ? '×' + item.reviewers.length : item.reviewers[0] }),
              ),
        )
      return h(
        'section',
        { className: 'atw-panel atw-panel--topo' },
        panelHead(tr('topology.title'), hint),
        h(
          'div',
          { className: 'atw-panel-body' },
          h(
            'div',
            { className: 'atw-topo-canvas' },
            h(
            'div',
            { className: 'atw-topo-flex' },
            h(
              'div',
              { className: 'atw-topo-leadrow' },
              h(
                'div',
                { className: 'atw-node atw-node--lead' },
                h('span', { className: 'atw-dot' }),
                h('span', null, tr('topology.lead')),
                topology.lead.name ? h('span', { className: 'atw-node-sub', title: topology.lead.name }, topology.lead.name) : null,
              ),
              topology.idleNode === null
                ? null
                : h(
                    'div',
                    {
                      key: 'idle',
                      className: 'atw-node atw-node--idle',
                      title: tr('topology.idleNames', { names: topology.idleNode.names }),
                    },
                    h('span', { className: 'atw-dot' }),
                    h('span', null, tr('topology.idle', { n: topology.idleNode.count })),
                  ),
            ),
            topology.columns.length > 0
              ? h(
                  'div',
                  { className: 'atw-topo-grid' },
                  topology.columns.map((column) =>
                    h(
                      'div',
                      {
                        key: column.key,
                        className:
                          'atw-topo-col' +
                          (column.member.status === 'running' ? ' atw-topo-col--active' : '') +
                          (column.member.status === 'inactive' ? ' atw-topo-col--inactive' : ''),
                      },
                      h(
                        'button',
                        {
                          key: 'head',
                          type: 'button',
                          className:
                            'atw-node atw-node--member atw-topo-col-head atw-node--st-' + str(column.member.status, 'inactive'),
                          title:
                            column.member.name +
                            ' · ' +
                            memberStatusLabel(tr, column.member.status) +
                            ' · ' +
                            contextLabel(tr, column.member.context),
                          onClick: () => view.actions.openMember(column.member.name),
                        },
                        h('span', { className: 'atw-dot' }),
                        h('span', { className: 'atw-topo-col-name', title: column.member.name }, column.member.name),
                        column.member.status === 'running'
                          ? h('span', { key: 'live', className: 'atw-badge atw-badge--live' }, tr('member.status.running'))
                          : null,
                        column.stop === null ? null : h('span', { key: 'stop', className: 'atw-node-stop', title: tr('member.stop.pending') }),
                      ),
                      h(
                        'div',
                        { className: 'atw-topo-items' },
                        column.items.length === 0
                          ? h('div', { key: 'none', className: 'atw-topo-emptycol' }, tr('topology.noItems'))
                          : column.items.map(itemChip),
                      ),
                    ),
                  ),
                )
              : null,
            topology.unassignedItems.length > 0
              ? h(
                  'div',
                  { className: 'atw-topo-unassigned' },
                  h('span', { className: 'atw-topo-unassigned-label' }, tr('flow.openQueue')),
                  topology.unassignedItems.map(itemChip),
                )
              : null,
            empty ? h('div', { className: 'atw-topo-empty' }, tr('topology.empty')) : null,
          ),
          ),
          h(
            'div',
            { className: 'atw-legend' },
            legendLine('legend-members', tr('topology.zoneMembers')),
            legendLine('legend-owns', tr('topology.ownsEdge'), 'atw-legend-line--owns'),
          ),
          h('div', { className: 'atw-topo-note' }, tr('topology.reviewNote')),
          (() => {
            const reviewGroups = new Map()
            for (const item of items) {
              for (const reviewer of item.reviewers) {
                if (!reviewGroups.has(reviewer)) reviewGroups.set(reviewer, [])
                reviewGroups.get(reviewer).push(item.id)
              }
            }
            if (reviewGroups.size === 0) return null
            return h(
              'div',
              { className: 'atw-rel-group atw-topo-reviews' },
              h('span', { className: 'atw-rel-label' }, tr('topology.reviewRelations')),
              Array.from(reviewGroups.entries()).map(([reviewer, ids]) =>
                h(
                  'span',
                  { key: 'review-' + reviewer, className: 'atw-rel-chip atw-rel-chip--out', title: reviewer + ' → ' + ids.join(', ') },
                  reviewer + ' → ' + ids.join(' · '),
                ),
              ),
            )
          })(),
          topology.peerSummary.length === 0
            ? null
            : h(
                'div',
                { className: 'atw-peer-strip' },
                h('span', { className: 'atw-peer-strip-label' }, tr('topology.peerStrip')),
                topology.peerSummary.map((entry) =>
                  h(
                    'span',
                    { key: entry.edge.from + '-' + entry.edge.to, className: 'atw-peer-chip', title: entry.edge.kinds.join(', ') },
                    entry.edge.from + ' ↔ ' + entry.edge.to + ' · ' + entry.edge.count,
                  ),
                ),
              ),
        ),
      )
    }

    function renderEventsPanel(view, run) {
      const tr = view.tr
      const all = toArray(run && run.events).map(normalizeEvent)
      const filtered = view.filter === 'all' ? all : all.filter((event) => eventFamily(event.type) === view.filter)
      const rows = filtered.slice(-EVENTS_LIMIT).reverse()
      const head = h(
        'div',
        { className: 'atw-panel-head' },
        h('span', { className: 'atw-panel-title' }, tr('events.title'), h('span', { className: 'atw-panel-hint' }, ' ' + tr('events.count', { n: rows.length }))),
        h(
          'div',
          { className: 'atw-filters' },
          EVENT_FAMILIES.map((family) =>
            h(
              'button',
              {
                key: family,
                type: 'button',
                className: 'atw-filter' + (view.filter === family ? ' atw-filter--active' : ''),
                onClick: () => view.actions.setFilter(family),
              },
              tr('events.filter.' + family),
            ),
          ),
        ),
      )
      const body =
        rows.length === 0
          ? h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-muted' }, tr('events.empty')))
          : h(
              'div',
              { className: 'atw-panel-body atw-panel-body--flush' },
              h(
                'div',
                { className: 'atw-events' },
                rows.map((event, index) =>
                  h(
                    'div',
                    {
                      key: 'event-' + index,
                      className: 'atw-event atw-event--' + eventFamily(event.type),
                    },
                    h('span', { className: 'atw-event-time' }, relativeTime(event.at, view.now, tr)),
                    h('span', { className: 'atw-event-type' }, event.type),
                    h('span', { className: 'atw-event-detail', title: event.detail }, event.detail),
                    event.actor ? h('span', { className: 'atw-event-actor' }, tr('events.actor', { name: event.actor })) : null,
                  ),
                ),
              ),
            )
      return h('section', { className: 'atw-panel atw-panel--events' }, head, body)
    }

    function renderPathRow(view, key, label, path, copyKey) {
      const tr = view.tr
      if (!path) {
        return h(
          'div',
          { key, className: 'atw-kv' },
          h('span', { className: 'atw-kv-key' }, label),
          h('span', { className: 'atw-kv-value atw-muted' }, tr('gate.noReportPath')),
        )
      }
      const copied = view.copiedPath !== null && view.copiedPath === copyKey
      return h(
        'div',
        { key, className: 'atw-kv atw-path' },
        h('span', { className: 'atw-kv-key' }, label),
        h('span', { className: 'atw-path-text', title: path }, path),
        h('button', { className: 'atw-btn', type: 'button', onClick: () => view.actions.copy(path, copyKey) }, copied ? tr('gate.copied') : tr('gate.copy')),
      )
    }

    function renderGatePanel(view, run) {
      const tr = view.tr
      const gate = normalizeGate(run)
      const artifacts = normalizeArtifacts(run)
      const rows = []
      if (gate === null) {
        rows.push(h('div', { key: 'none', className: 'atw-muted' }, tr('gate.none')))
      } else {
        rows.push(
          h(
            'div',
            { key: 'overall', className: 'atw-row' },
            badge(gate.pass ? tr('gate.pass') : tr('gate.fail'), gate.pass ? 'success' : 'error', 'overall'),
            gate.evaluatedAt ? h('span', { className: 'atw-meta' }, tr('gate.evaluatedAt', { when: relativeTime(parseTime(gate.evaluatedAt), view.now, tr) })) : null,
          ),
        )
        for (const entry of gate.itemGates) {
          rows.push(
            h(
              'div',
              { key: 'gate-' + entry.id, className: 'atw-gate-item' },
              h(
                'div',
                { className: 'atw-gate-head' },
                h('span', { className: 'atw-gate-id' }, entry.id),
                badge(entry.pass ? tr('gate.pass') : tr('gate.fail'), entry.pass ? 'success' : 'error'),
                entry.overridden ? badge(tr('gate.overridden'), 'warn') : null,
                entry.waived.length > 0 ? badge(tr('gate.waived', { n: entry.waived.length }), 'warn') : null,
              ),
              entry.overrideReason ? h('div', { className: 'atw-gate-line atw-gate-line--warn' }, entry.overrideReason) : null,
              entry.failures.map((failure, index) =>
                h('div', { key: 'failure-' + index, className: 'atw-gate-line atw-gate-line--error' }, tr('gate.failures') + ': ' + failure),
              ),
              entry.warnings.map((warning, index) =>
                h('div', { key: 'warning-' + index, className: 'atw-gate-line atw-gate-line--warn' }, tr('gate.warnings') + ': ' + warning),
              ),
            ),
          )
        }
        if (gate.teamFailures.length > 0) {
          rows.push(
            h(
              'div',
              { key: 'team-failures', className: 'atw-gate-item' },
              h('div', { className: 'atw-gate-head' }, h('span', { className: 'atw-gate-id' }, tr('gate.teamFailures'))),
              gate.teamFailures.map((failure, index) =>
                h('div', { key: 'team-failure-' + index, className: 'atw-gate-line atw-gate-line--error' }, failure),
              ),
            ),
          )
        }
        if (gate.blockingEscalations.length > 0) {
          rows.push(
            h(
              'div',
              { key: 'blocking', className: 'atw-gate-item' },
              h('div', { className: 'atw-gate-head' }, h('span', { className: 'atw-gate-id' }, tr('gate.blockingEscalations'))),
              h('div', { className: 'atw-row' }, gate.blockingEscalations.map((id, index) => badge(id, 'error', 'blocking-' + index))),
            ),
          )
        }
      }
      rows.push(renderPathRow(view, 'report-path', tr('gate.reportPath'), artifacts.reportPath, 'report:' + artifacts.reportPath))
      if (artifacts.statePath) rows.push(renderPathRow(view, 'state-path', tr('gate.statePath'), artifacts.statePath, 'state:' + artifacts.statePath))
      return h(
        'section',
        { className: 'atw-panel' },
        panelHead(tr('gate.title'), null),
        h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-gate' }, rows)),
      )
    }

    function renderEscalationsPanel(view, run) {
      const tr = view.tr
      const escalations = toArray(run && run.escalations).map(normalizeEscalation)
      const body =
        escalations.length === 0
          ? h('div', { className: 'atw-muted' }, tr('escalations.empty'))
          : h(
              'div',
              { className: 'atw-esc-list' },
              escalations
                .slice()
                .reverse()
                .map((escalation, index) =>
                  h(
                    'div',
                    {
                      key: 'esc-' + escalation.id + '-' + index,
                      className: 'atw-esc' + (escalation.blocking && !escalation.resolved ? ' atw-esc--blocking' : ''),
                    },
                    h(
                      'div',
                      { className: 'atw-esc-head' },
                      badge(escalationKindLabel(tr, escalation.kind), escalation.blocking ? 'error' : 'idle'),
                      escalation.blocking ? badge(tr('escalations.blocking'), 'error') : null,
                      badge(escalation.resolved ? tr('escalations.resolved') : tr('escalations.unresolved'), escalation.resolved ? 'success' : escalation.blocking ? 'error' : 'warn'),
                      escalation.itemId ? h('span', { className: 'atw-meta' }, tr('escalations.item', { id: escalation.itemId })) : null,
                    ),
                    escalation.subject ? h('div', { className: 'atw-esc-subject', title: escalation.subject }, escalation.subject) : null,
                    escalation.detail ? h('div', { className: 'atw-esc-detail' }, escalation.detail) : null,
                    escalation.createdBy ? h('div', { className: 'atw-esc-detail' }, tr('escalations.by', { name: escalation.createdBy })) : null,
                    escalation.resolution
                      ? h('div', { className: 'atw-esc-resolution' }, tr('escalations.resolution') + ': ' + escalation.resolution)
                      : null,
                  ),
                ),
            )
      return h('section', { className: 'atw-panel' }, panelHead(tr('escalations.title'), null), h('div', { className: 'atw-panel-body' }, body))
    }

    function renderMemberLines(view, team, collaboration) {
      const tr = view.tr
      if (team.members.length === 0) return h('div', { className: 'atw-muted' }, tr('common.none'))
      const pendingStops = new Set()
      for (const stop of toArray(isRecord(collaboration) ? collaboration.stops : [])) {
        if (stop.status === 'pending' && stop.target !== '') pendingStops.add(stop.target)
      }
      return h(
        'div',
        { className: 'atw-member-list' },
        team.members.map((member, index) =>
          h(
            'button',
            {
              key: 'member-line-' + index,
              type: 'button',
              className: 'atw-member-line atw-member-line--button',
              onClick: () => view.actions.openMember(member.name),
            },
            h('span', { className: 'atw-node-sub', title: member.name }, member.name),
            h('span', { className: 'atw-muted' }, member.role),
            badge(memberStatusLabel(tr, member.status), memberTone(member.status)),
            badge(contextLabel(tr, member.context), member.context === 'fork' ? 'warn' : 'idle'),
            pendingStops.has(member.name) ? h('span', { key: 'stop', className: 'atw-node-stop', title: tr('member.stop.pending') }) : null,
          ),
        ),
      )
    }

    function renderEmptyState(view, team, diagnostics) {
      const tr = view.tr
      return h(
        'div',
        { className: 'atw-empty' },
        h('div', { className: 'atw-empty-title' }, tr('empty.title')),
        h('div', { className: 'atw-muted' }, tr('empty.hint')),
        diagnostics.boardSource === 'missing' ? h('div', { className: 'atw-muted' }, tr('empty.boardMissing')) : null,
        h('div', { className: 'atw-section-title' }, tr('empty.teamTitle')),
        renderMemberLines(view, team, null),
      )
    }

    function renderDiagnostics(view, diagnostics) {
      if (diagnostics.warnings.length === 0) return null
      return h(
        'div',
        { className: 'atw-section' },
        h('div', { className: 'atw-section-title' }, view.tr('diagnostics.title')),
        h('ul', { className: 'atw-list' }, diagnostics.warnings.map((warning, index) => h('li', { key: 'diag-' + index }, warning))),
      )
    }

    function renderErrorCard(tr, detail) {
      return h(
        'div',
        { className: 'atw-error-card' },
        h('div', { className: 'atw-error-title' }, tr('error.title')),
        detail ? h('div', { className: 'atw-error-detail' }, detail) : null,
        h('div', { className: 'atw-muted' }, tr('error.hint')),
      )
    }

    /**
     * @returns true when a channel body would exceed the four-line clamp.
     *   A visual-cell estimate keeps the board layout-free: CJK glyphs take two
     *   cells, and the toggle only needs to be roughly right for long bodies.
     */
    function channelNeedsToggle(text) {
      if (text === '') return false
      let visualLines = 0
      for (const line of text.split('\n')) {
        let cells = 0
        for (const char of line) cells += char.codePointAt(0) > 0x2e80 ? 2 : 1
        visualLines += Math.max(1, Math.ceil(cells / CHANNEL_LINE_CELLS))
      }
      return visualLines > CHANNEL_CLAMP_LINES
    }

    /** @returns a stable expand/collapse key for one channel entry. */
    function channelEntryKey(entry, index) {
      if (entry.id !== '') return 'id:' + entry.id
      if (Number.isFinite(entry.at)) return 'at:' + entry.at + ':' + entry.from
      return 'idx:' + index
    }

    function renderChannelRow(view, entry, index, options) {
      const tr = view.tr
      const to = entry.to === 'team' || entry.to === '' ? tr('collab.team') : entry.to
      const reply = entry.replyTo === '' ? undefined : tr('channel.replyTo', { id: entry.replyTo })
      const showRef = !(options !== undefined && options.hideRef === true)
      const text = str(entry.text)
      const messageKey = channelEntryKey(entry, index)
      const expandable = channelNeedsToggle(text)
      const expanded = toArray(view.expandedMessages).indexOf(messageKey) !== -1
      return h(
        'div',
        { key: 'channel-' + index + '-' + entry.id, className: 'atw-channel-item', title: reply },
        h(
          'div',
          { className: 'atw-channel-head' },
          badge(channelKindLabel(tr, entry.kind), CHANNEL_KIND_TONES[entry.kind] || 'idle', 'kind'),
          h('span', { className: 'atw-channel-from' }, tr('collab.fromTo', { from: entry.from, to })),
          showRef && entry.itemId !== ''
            ? h(
                'button',
                { key: 'ref', type: 'button', className: 'atw-channel-ref', title: entry.itemId, onClick: () => view.actions.toggleItem(entry.itemId) },
                entry.itemId,
              )
            : null,
          h('span', { className: 'atw-channel-time' }, relativeTime(entry.at, view.now, tr)),
        ),
        h('div', { className: 'atw-channel-text' + (expanded ? ' atw-channel-text--expanded' : '') }, text),
        expandable
          ? h(
              'button',
              { key: 'toggle', type: 'button', className: 'atw-channel-toggle', onClick: () => view.actions.toggleMessage(messageKey) },
              expanded ? tr('channel.collapse') : tr('channel.expand'),
            )
          : null,
      )
    }

    /** Newest-first channel stream with kind filters (docs/12 §6.1). */
    function renderChannelPanel(view, run) {
      const tr = view.tr
      const collaboration = normalizeCollaboration(run)
      const ordered = collaboration.channel.slice().sort((left, right) => {
        const a = Number.isFinite(left.at) ? left.at : 0
        const b = Number.isFinite(right.at) ? right.at : 0
        return a - b
      })
      const capped = ordered.slice(-CHANNEL_LIMIT).reverse()
      const active = view.channelFilter
      const filtered = active === 'all' ? capped : capped.filter((entry) => entry.kind === active)
      const head = h(
        'div',
        { className: 'atw-panel-head' },
        h(
          'span',
          { className: 'atw-panel-title' },
          tr('channel.title'),
          h('span', { className: 'atw-panel-hint' }, ' ' + tr('channel.count', { n: filtered.length })),
        ),
        h(
          'div',
          { className: 'atw-filters' },
          CHANNEL_FILTERS.map((family) =>
            h(
              'button',
              {
                key: family,
                type: 'button',
                className: 'atw-filter' + (active === family ? ' atw-filter--active' : ''),
                onClick: () => view.actions.setChannelFilter(family),
              },
              tr('channel.filter.' + family),
            ),
          ),
        ),
      )
      const body =
        filtered.length === 0
          ? h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-muted' }, tr('channel.empty')))
          : h(
              'div',
              { className: 'atw-panel-body atw-panel-body--flush' },
              h('div', { className: 'atw-channel' }, filtered.map((entry, index) => renderChannelRow(view, entry, index))),
            )
      return h('section', { className: 'atw-panel' }, head, body)
    }

    function renderProposalCard(view, proposal, index) {
      const tr = view.tr
      const tally = proposal.tally
      const blocking = proposal.status === 'open' && PROPOSAL_BLOCKING_KINDS.indexOf(proposal.kind) !== -1
      const deadline = deadlineLabel(proposal.deadline, view.now, tr)
      const quorumShown = Number.isFinite(proposal.quorum) && proposal.quorum > 0
      const overdue =
        Number.isFinite(proposal.deadline) && proposal.deadline > 0 && proposal.deadline < view.now && proposal.autoResolved !== true
      return h(
        'div',
        { key: 'proposal-' + index + '-' + proposal.id, className: 'atw-proposal' + (blocking ? ' atw-proposal--blocking' : '') },
        h(
          'div',
          { className: 'atw-proposal-head' },
          badge(proposalKindLabel(tr, proposal.kind), 'idle', 'kind'),
          badge(proposalStatusLabel(tr, proposal.status), PROPOSAL_STATUS_TONES[proposal.status] || 'idle', 'status'),
          proposal.autoResolved ? h('span', { key: 'auto', className: 'atw-badge atw-badge--auto' }, tr('proposal.autoResolved')) : null,
          overdue ? h('span', { key: 'overdue', className: 'atw-badge atw-badge--warn' }, tr('proposal.overdue')) : null,
          blocking ? badge(tr('proposal.blocking'), 'warn', 'blocking') : null,
          proposal.itemId !== ''
            ? h(
                'button',
                { key: 'ref', type: 'button', className: 'atw-channel-ref', title: proposal.itemId, onClick: () => view.actions.toggleItem(proposal.itemId) },
                proposal.itemId,
              )
            : null,
          h('span', { className: 'atw-proposal-by' }, tr('proposal.by', { name: proposal.by })),
          h('span', { className: 'atw-channel-time' }, relativeTime(proposal.at, view.now, tr)),
          deadline !== ''
            ? h('span', { key: 'deadline', className: 'atw-proposal-deadline', title: absoluteTime(proposal.deadline) }, deadline)
            : null,
        ),
        h('div', { className: 'atw-proposal-text' }, proposal.text),
        h(
          'div',
          { className: 'atw-proposal-tally' },
          badge(tr('proposal.vote.yes') + ' ' + tally.yes, 'success', 'yes'),
          badge(tr('proposal.vote.no') + ' ' + tally.no, 'error', 'no'),
          badge(tr('proposal.vote.abstain') + ' ' + tally.abstain, 'idle', 'abstain'),
          h('span', { className: 'atw-proposal-meta' }, tr('proposal.affected', { affected: tally.affected, total: tally.total })),
          quorumShown ? h('span', { key: 'quorum', className: 'atw-proposal-meta' }, tr('proposal.quorum', { n: proposal.quorum })) : null,
        ),
        proposal.votes.length === 0
          ? h('div', { className: 'atw-proposal-meta' }, tr('proposal.noVotes'))
          : h(
              'div',
              { className: 'atw-proposal-voters' },
              proposal.votes.map((vote, voterIndex) => badge(vote.by, VOTE_TONES[vote.vote] || 'idle', 'voter-' + voterIndex)),
            ),
        proposal.resolution !== '' ? h('div', { className: 'atw-proposal-resolution' }, tr('proposal.resolution') + ': ' + proposal.resolution) : null,
      )
    }

    /** Newest-first proposal list with tallies and voters (docs/12 §6.2). */
    function renderProposalsPanel(view, run) {
      const tr = view.tr
      const collaboration = normalizeCollaboration(run)
      const ordered = collaboration.proposals.slice().sort((left, right) => {
        const a = Number.isFinite(left.at) ? left.at : 0
        const b = Number.isFinite(right.at) ? right.at : 0
        return a - b
      })
      const proposals = ordered.slice(-PROPOSAL_LIMIT).reverse()
      const body =
        proposals.length === 0
          ? h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-muted' }, tr('proposal.empty')))
          : h(
              'div',
              { className: 'atw-panel-body' },
              h('div', { className: 'atw-proposal-list' }, proposals.map((proposal, index) => renderProposalCard(view, proposal, index))),
            )
      return h('section', { className: 'atw-panel' }, panelHead(tr('proposal.title'), tr('proposal.count', { n: proposals.length })), body)
    }

    /** Drawer block: this item's thread, review invitations, handoffs, proposals. */
    function renderCollabSection(view, item, collaboration) {
      const tr = view.tr
      const blocks = []
      const thread = item.thread.slice(-MAX_RECORDS)
      if (thread.length > 0) {
        blocks.push(
          h(
            'div',
            { key: 'thread', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('drawer.thread')),
            h('div', { className: 'atw-collab-list' }, thread.map((entry, index) => renderChannelRow(view, entry, index, { hideRef: true }))),
          ),
        )
      }
      const reviewRequests =
        item.reviewRequests.length > 0
          ? item.reviewRequests
          : toArray(collaboration.pendingReviews)
              .filter((pending) => pending.itemId !== '' && pending.itemId === item.id)
              .map((pending) => ({ by: pending.requestedBy, at: pending.at, reviewer: pending.reviewer, status: 'open', respondedAt: Number.NaN, response: '' }))
      if (reviewRequests.length > 0) {
        blocks.push(
          h(
            'div',
            { key: 'review-requests', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('drawer.reviewRequests')),
            h(
              'div',
              { className: 'atw-collab-list' },
              reviewRequests.map((request, index) =>
                h(
                  'div',
                  { key: 'review-request-' + index, className: 'atw-collab-row' },
                  h(
                    'div',
                    { className: 'atw-collab-head' },
                    h(
                      'span',
                      { className: 'atw-collab-text' },
                      tr('collab.fromTo', { from: request.by, to: request.reviewer === '' ? tr('drawer.review.openInvite') : request.reviewer }),
                    ),
                    badge(reviewRequestStatusLabel(tr, request.status), REVIEW_REQUEST_TONES[request.status] || 'idle'),
                    h('span', { className: 'atw-collab-sub' }, relativeTime(request.at, view.now, tr)),
                  ),
                  request.response !== '' ? h('div', { className: 'atw-collab-sub' }, request.response) : null,
                ),
              ),
            ),
          ),
        )
      }
      const handoffs =
        item.handoffs.length > 0
          ? item.handoffs
          : toArray(collaboration.handoffs).filter((handoff) => handoff.itemId !== '' && handoff.itemId === item.id)
      if (handoffs.length > 0) {
        blocks.push(
          h(
            'div',
            { key: 'handoffs', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('drawer.handoffs')),
            h(
              'div',
              { className: 'atw-collab-list' },
              handoffs.map((handoff, index) =>
                h(
                  'div',
                  { key: 'handoff-' + index, className: 'atw-collab-row' },
                  h(
                    'div',
                    { className: 'atw-collab-head' },
                    h('span', { className: 'atw-collab-text' }, tr('collab.fromTo', { from: handoff.by, to: handoff.to })),
                    badge(handoffStatusLabel(tr, handoff.status), HANDOFF_TONES[handoff.status] || 'idle'),
                    h('span', { className: 'atw-collab-sub' }, relativeTime(handoff.at, view.now, tr)),
                  ),
                  handoff.reason !== '' ? h('div', { className: 'atw-collab-sub' }, tr('drawer.handoff.reason') + ': ' + handoff.reason) : null,
                ),
              ),
            ),
          ),
        )
      }
      const related = collaboration.proposals.filter((proposal) => proposal.itemId !== '' && proposal.itemId === item.id)
      if (related.length > 0) {
        blocks.push(
          h(
            'div',
            { key: 'related-proposals', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('drawer.relatedProposals')),
            h(
              'div',
              { className: 'atw-collab-list' },
              related.map((proposal, index) =>
                h(
                  'div',
                  { key: 'related-proposal-' + index, className: 'atw-collab-row' },
                  h(
                    'div',
                    { className: 'atw-collab-head' },
                    badge(proposalKindLabel(tr, proposal.kind), 'idle'),
                    badge(proposalStatusLabel(tr, proposal.status), PROPOSAL_STATUS_TONES[proposal.status] || 'idle'),
                    h(
                      'span',
                      { className: 'atw-collab-sub' },
                      tr('proposal.vote.yes') +
                        ' ' +
                        proposal.tally.yes +
                        ' · ' +
                        tr('proposal.vote.no') +
                        ' ' +
                        proposal.tally.no +
                        ' · ' +
                        tr('proposal.vote.abstain') +
                        ' ' +
                        proposal.tally.abstain,
                    ),
                  ),
                  h('div', { className: 'atw-collab-text' }, proposal.text),
                  proposal.resolution !== ''
                    ? h('div', { className: 'atw-collab-sub' }, tr('proposal.resolution') + ': ' + proposal.resolution)
                    : null,
                ),
              ),
            ),
          ),
        )
      }
      if (blocks.length === 0) {
        return h(
          'div',
          { key: 'collab', className: 'atw-section' },
          h('div', { className: 'atw-section-title' }, tr('drawer.collab')),
          h('div', { className: 'atw-muted' }, tr('drawer.noCollab')),
        )
      }
      return h('div', { key: 'collab', className: 'atw-section' }, h('div', { className: 'atw-section-title' }, tr('drawer.collab')), blocks)
    }

    function renderDrawer(view, item, collaboration) {
      const tr = view.tr
      const report = normalizeReport(item.report)
      const sections = []
      const meta = [
        kvRow('subject', tr('drawer.subject'), str(item.subject, tr('drawer.none'))),
        kvRow('owner', tr('drawer.owner'), str(item.owner, tr('common.unknown'))),
        kvRow('role', tr('drawer.role'), str(item.role, tr('common.unknown'))),
        kvRow(
          'origin',
          tr('drawer.origin'),
          item.origin === 'member'
            ? tr('flow.memberItem') + (item.createdBy === '' ? '' : ' · ' + item.createdBy)
            : tr('drawer.originPlan'),
        ),
        kvRow('assignment', tr('drawer.assignment'), tr('drawer.assignment.' + item.assignment, undefined, item.assignment)),
        kvRow(
          'claim',
          tr('drawer.claim'),
          item.claim === null
            ? tr('common.none')
            : item.claim.by + (Number.isFinite(item.claim.at) ? ' · ' + relativeTime(item.claim.at, view.now, tr) : ''),
        ),
        kvRow('status', tr('drawer.status'), badge(statusLabel(tr, item.status), statusTone(item.status))),
        kvRow('wave', tr('drawer.wave'), item.wave > 0 ? String(item.wave) : tr('drawer.none')),
        kvRow('reviewers', tr('drawer.reviewers'), item.reviewers.length > 0 ? item.reviewers.join(', ') : tr('drawer.none')),
        kvRow('writeScopes', tr('drawer.writeScopes'), item.writeScopes.length > 0 ? item.writeScopes.join(', ') : tr('drawer.none')),
        kvRow('blockedBy', tr('drawer.blockedBy'), item.blockedBy.length > 0 ? item.blockedBy.join(', ') : tr('drawer.none')),
      ]
      if (item.reviewDepth !== '' || item.reviewProfile !== '') {
        meta.push(
          kvRow(
            'reviewStandard',
            tr('drawer.reviewStandard'),
            [item.reviewDepth, item.reviewProfile].filter((part) => part !== '').join(' / '),
          ),
        )
      }
      if (item.complexity !== '' && item.complexity !== 'normal') {
        meta.push(kvRow('complexity', tr('drawer.complexity'), item.complexity))
      }
      if (item.task) {
        meta.push(
          kvRow(
            'task',
            tr('drawer.task', { id: str(item.task.id, '?'), revision: str(item.task.revision, '?') }),
            str(item.task.status, tr('common.unknown')),
          ),
        )
      } else {
        meta.push(kvRow('task', tr('drawer.noTask'), tr('common.none')))
      }
      sections.push(h('div', { key: 'meta', className: 'atw-section' }, meta))
      const planSection = renderPlanSection(view, item)
      if (planSection !== null) sections.push(planSection)
      const gitSection = renderGitSection(view, item)
      if (gitSection !== null) sections.push(gitSection)
      sections.push(bulletList('dod', tr('drawer.dod'), item.definitionOfDone))
      if (item.override !== null) {
        sections.push(
          h(
            'div',
            { key: 'override', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('drawer.override')),
            h('div', { className: 'atw-pre' }, item.override),
          ),
        )
      }
      const reportRows = []
      if (report === null) {
        reportRows.push(h('div', { key: 'no-report', className: 'atw-muted' }, tr('drawer.noReport')))
      } else {
        if (report.summary) {
          reportRows.push(
            h(
              'div',
              { key: 'summary', className: 'atw-kv' },
              h('span', { className: 'atw-kv-key' }, tr('drawer.summary')),
              h('span', { className: 'atw-kv-value' }, report.summary),
            ),
          )
        }
        if (report.submittedAt) {
          reportRows.push(
            h(
              'div',
              { key: 'submitted', className: 'atw-muted' },
              tr('drawer.submittedAt', { when: relativeTime(parseTime(report.submittedAt), view.now, tr) }),
            ),
          )
        }
        if (report.files.length > 0) {
          reportRows.push(
            h(
              'div',
              { key: 'files', className: 'atw-section' },
              h('div', { className: 'atw-section-title' }, tr('drawer.files')),
              h('ul', { className: 'atw-list' }, report.files.map((file, index) => h('li', { key: 'file-' + index }, file))),
            ),
          )
        }
        if (report.commands.length > 0) {
          reportRows.push(
            h(
              'div',
              { key: 'commands', className: 'atw-section' },
              h('div', { className: 'atw-section-title' }, tr('drawer.commands')),
              h(
                'div',
                { className: 'atw-list' },
                report.commands.map((command, index) =>
                  h(
                    'div',
                    { key: 'command-' + index, className: 'atw-command' },
                    h('span', { className: 'atw-command-text' }, str(command.command, tr('drawer.none'))),
                    badge(
                      tr('drawer.exitCode') + ' ' + (Number.isFinite(command.exitCode) ? String(command.exitCode) : '-'),
                      command.exitCode === 0 ? 'success' : Number.isFinite(command.exitCode) ? 'error' : 'idle',
                    ),
                  ),
                ),
              ),
            ),
          )
        }
        reportRows.push(bulletList('evidence', tr('drawer.evidence'), report.evidence))
        reportRows.push(bulletList('risks', tr('drawer.risks'), report.risks))
        reportRows.push(bulletList('questions', tr('drawer.openQuestions'), report.openQuestions))
        if (report.deviation) {
          reportRows.push(
            h(
              'div',
              { key: 'deviation', className: 'atw-section' },
              h('div', { className: 'atw-section-title' }, tr('drawer.deviation')),
              h('div', { className: 'atw-pre' }, report.deviation),
            ),
          )
        }
      }
      sections.push(h('div', { key: 'report', className: 'atw-section' }, h('div', { className: 'atw-section-title' }, tr('drawer.report')), reportRows))

      if (item.handoffPacket && item.handoffPacket.contractId) {
        const hp = item.handoffPacket
        const hpRows = [
          h(
            'div',
            { key: 'hp-contract', className: 'atw-kv' },
            h('span', { className: 'atw-kv-key' }, tr('drawer.contractId')),
            h('span', { className: 'atw-kv-value' }, h('code', null, hp.contractId)),
          ),
        ]
        if (hp.entry) {
          hpRows.push(
            h(
              'div',
              { key: 'hp-entry', className: 'atw-kv' },
              h('span', { className: 'atw-kv-key' }, tr('drawer.contractEntry')),
              h('span', { className: 'atw-kv-value' }, hp.entry),
            ),
          )
        }
        if (Array.isArray(hp.exports) && hp.exports.length > 0) {
          hpRows.push(
            h(
              'div',
              { key: 'hp-exports', className: 'atw-section' },
              h('div', { className: 'atw-section-title' }, tr('drawer.contractExports')),
              h(
                'div',
                { className: 'atw-devkit-methods' },
                hp.exports.map((e, ei) => h('span', { key: 'ex-' + ei, className: 'atw-devkit-method-chip' }, e)),
              ),
            ),
          )
        }
        if (hp.notes) {
          hpRows.push(
            h(
              'div',
              { key: 'hp-notes', className: 'atw-kv' },
              h('span', { className: 'atw-kv-key' }, tr('drawer.contractNotes')),
              h('span', { className: 'atw-kv-value' }, hp.notes),
            ),
          )
        }
        if (hp.validation) {
          hpRows.push(
            h(
              'div',
              { key: 'hp-val', className: 'atw-kv' },
              h('span', { className: 'atw-kv-key' }, tr('drawer.contractValidation')),
              h(
                'span',
                { className: 'atw-kv-value' },
                hp.validation.ok
                  ? badge(tr('drawer.contractValid'), 'brand')
                  : badge(
                      tr('drawer.contractInvalid', {
                        missing: (hp.validation.missing || []).join(', ') || hp.validation.error || '',
                      }),
                      'warn',
                    ),
              ),
            ),
          )
        }
        sections.push(
          h(
            'div',
            { key: 'handoff-packet', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('drawer.handoffPacket')),
            hpRows,
          ),
        )
      }

      const reviews = item.reviews
      const reviewRows = [
        h(
          'div',
          { key: 'rounds', className: 'atw-muted' },
          tr('drawer.rounds', { submitted: reviews.submittedRounds, rework: reviews.reworkRounds, max: reviews.maxRounds }),
        ),
      ]
      if (reviews.pendingReviewer !== '') {
        reviewRows.push(h('div', { key: 'pending', className: 'atw-card-pending' }, tr('drawer.pendingReviewer', { name: reviews.pendingReviewer })))
      }
      if (reviews.verdicts.length > 0) {
        reviewRows.push(
          h(
            'div',
            { key: 'verdicts', className: 'atw-row' },
            reviews.verdicts.map((verdict, index) => {
              const value = verdict && typeof verdict === 'object' ? verdict : {}
              const label = str(value.verdict, tr('common.unknown'))
              const round = num(value.round, 0)
              return badge((round > 0 ? 'R' + round + ' ' : '') + label, VERDICT_TONES[label] || 'idle', 'verdict-' + index)
            }),
          ),
        )
      }
      const records = reviews.records.map(normalizeRecord)
      if (records.length === 0) {
        reviewRows.push(h('div', { key: 'no-records', className: 'atw-muted' }, tr('drawer.noFindings')))
      }
      for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
        const record = records[recordIndex]
        const findings = record.findings
        reviewRows.push(
          h(
            'div',
            { key: 'record-' + recordIndex + '-' + record.round, className: 'atw-record' },
            h(
              'div',
              { className: 'atw-record-head' },
              badge('R' + record.round, 'idle'),
              h('span', { className: 'atw-kv-value' }, record.reviewer || tr('common.unknown')),
              h('span', { className: 'atw-muted' }, tr('drawer.verdict') + ':'),
              badge(str(record.verdict, tr('common.unknown')), VERDICT_TONES[record.verdict] || 'idle'),
            ),
            record.summary ? h('div', { className: 'atw-record-summary' }, record.summary) : null,
            h(
              'div',
              { className: 'atw-section' },
              h('div', { className: 'atw-section-title' }, tr('drawer.findings') + (findings.length > 0 ? ' · ' + findings.length : '')),
              findings.length === 0
                ? h('div', { className: 'atw-muted' }, tr('drawer.noFindings'))
                : findings.map((finding, index) =>
                    h(
                      'div',
                      { key: 'finding-' + index, className: 'atw-finding' },
                      h(
                        'div',
                        { className: 'atw-row' },
                        badge(str(finding.severity, tr('drawer.severity')), SEVERITY_TONES[finding.severity] || 'idle'),
                        finding.id ? h('span', { className: 'atw-muted' }, tr('drawer.finding', { id: finding.id })) : null,
                        finding.file
                          ? h('span', { className: 'atw-muted' }, finding.file + (Number.isFinite(finding.line) ? ':' + finding.line : ''))
                          : null,
                        h('span', { className: 'atw-muted atw-right' }, tr('drawer.resolution') + ': ' + resolutionLabel(tr, finding.resolution)),
                      ),
                      h('div', { className: 'atw-finding-claim' }, finding.claim),
                      finding.suggestion ? h('div', { className: 'atw-muted' }, finding.suggestion) : null,
                    ),
                  ),
            ),
          ),
        )
      }
      sections.push(h('div', { key: 'reviews', className: 'atw-section' }, h('div', { className: 'atw-section-title' }, tr('drawer.reviews')), reviewRows))

      const repairEntries = item.repairLog.slice(-MAX_RECORDS)
      const repairRows = []
      if (repairEntries.length === 0) {
        repairRows.push(h('div', { key: 'no-repair', className: 'atw-muted' }, tr('drawer.noRepairLog')))
      }
      for (const entry of repairEntries) {
        const value = entry && typeof entry === 'object' ? entry : {}
        const lines = []
        if (value.at) lines.push(tr('drawer.repair.at') + ': ' + str(value.at))
        if (value.action) lines.push(tr('drawer.repair.action') + ': ' + str(value.action))
        if (value.owner) lines.push(tr('drawer.repair.owner') + ': ' + str(value.owner))
        if (value.reason) lines.push(tr('drawer.repair.reason') + ': ' + str(value.reason))
        repairRows.push(
          h(
            'div',
            { key: 'repair-' + repairRows.length, className: 'atw-pre' },
            lines.length > 0 ? lines.join('\n') : stringify(value),
          ),
        )
      }
      sections.push(h('div', { key: 'repair', className: 'atw-section' }, h('div', { className: 'atw-section-title' }, tr('drawer.repairLog')), repairRows))
      sections.push(renderCollabSection(view, item, isRecord(collaboration) ? collaboration : { proposals: [] }))

      return h(
        'aside',
        { className: 'atw-drawer', role: 'dialog', 'aria-label': tr('drawer.title'), 'aria-modal': false },
        h(
          'div',
          { className: 'atw-drawer-head' },
          h(
            'div',
            { className: 'atw-drawer-heading' },
            h('div', { className: 'atw-drawer-title' }, item.id + ' · ' + str(item.subject, tr('drawer.title'))),
            h('div', { className: 'atw-row' }, badge(statusLabel(tr, item.status), statusTone(item.status)), item.reviewers.length > 0 ? h('span', { className: 'atw-meta' }, item.reviewers.join(', ')) : null),
          ),
          h('button', { className: 'atw-btn', type: 'button', onClick: view.actions.closeItem }, tr('drawer.close')),
        ),
        h('div', { className: 'atw-drawer-body' }, sections),
      )
    }

    /** Best-effort serialization of one unknown repair entry (never throws). */
    function stringify(value) {
      try {
        return JSON.stringify(value)
      } catch (ignored) {
        return String(value)
      }
    }

    /** @returns a stable expand/collapse key for one transcript message. */
    function transcriptMessageKey(message, index) {
      return Number.isFinite(message.seq) ? 'seq:' + message.seq : 'idx:' + index
    }

    /** @returns true when one transcript body is likely to exceed three lines. */
    function transcriptNeedsToggle(text) {
      if (text === '') return false
      let visualLines = 0
      for (const line of text.split('\n')) {
        let cells = 0
        for (const char of line) cells += char.codePointAt(0) > 0x2e80 ? 2 : 1
        visualLines += Math.max(1, Math.ceil(cells / CHANNEL_LINE_CELLS))
      }
      return visualLines > 3
    }

    /** @returns the normalized `run.usage` block (docs/19 §6), or null. */
    function normalizeUsage(raw) {
      if (!isRecord(raw)) return null
      const bucket = (value) =>
        isRecord(value)
          ? {
              input: num(value.uncachedInputTokens, 0),
              output: num(value.outputTokens, 0),
              cacheRead: num(value.cacheReadTokens, 0),
              cacheWrite: num(value.cacheWriteTokens, 0),
            }
          : null
      const members = []
      if (isRecord(raw.members)) {
        for (const name of Object.keys(raw.members)) {
          const entry = bucket(raw.members[name])
          if (entry !== null) members.push({ name: name, input: entry.input, output: entry.output, cacheRead: entry.cacheRead, cacheWrite: entry.cacheWrite })
        }
      }
      members.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      const totals = bucket(raw.totals)
      if (totals === null && members.length === 0) return null
      return { capturedAt: parseTime(raw.capturedAt), members, totals }
    }

    /** @returns a grouping-separated integer (1234567 -> "1,234,567"). */
    function formatCount(value) {
      return String(Math.round(num(value, 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    /** @returns local HH:mm:ss for one timestamp, or ''. */
    function clockTime(atMs) {
      if (!Number.isFinite(atMs) || atMs <= 0) return ''
      try {
        const date = new Date(atMs)
        const pad = (value) => (value < 10 ? '0' + value : String(value))
        return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
      } catch (ignored) {
        return ''
      }
    }

    /** @returns the token usage panel (docs/19 §6): numbers only, never faked. */
    function renderUsagePanel(view, run) {
      const tr = view.tr
      const usage = normalizeUsage(run === null || run === undefined ? null : run.usage)
      const captured = usage !== null ? clockTime(usage.capturedAt) : ''
      const head = panelHead(tr('board.usage'), captured === '' ? null : tr('board.usageCapturedAt', { time: captured }))
      if (usage === null) {
        return h(
          'section',
          { className: 'atw-panel atw-usage' },
          head,
          h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-muted' }, tr('board.usageEmpty'))),
        )
      }
      const columns = ['input', 'output', 'cacheRead', 'cacheWrite']
      const row = (key, className, name, values, raw) =>
        h(
          'div',
          { key: key, className: className },
          h('span', { key: 'name', className: 'atw-usage-name', title: name }, name),
          columns.map((column) => h('span', { key: column, className: 'atw-usage-cell' }, raw === true ? values[column] : formatCount(values[column]))),
        )
      const lines = [
        row('usage-head', 'atw-usage-line atw-usage-head', '', { input: tr('board.usageInput'), output: tr('board.usageOutput'), cacheRead: tr('board.usageCacheRead'), cacheWrite: tr('board.usageCacheWrite') }, true),
      ]
      for (const member of usage.members) lines.push(row('usage-' + member.name, 'atw-usage-line', member.name, member))
      if (usage.totals !== null) lines.push(row('usage-totals', 'atw-usage-line atw-usage-totals', tr('board.usageTotals'), usage.totals))
      return h('section', { className: 'atw-panel atw-usage' }, head, h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-usage-table' }, lines)))
    }

    /** Normalize the board's switch-effect block (ADR-050); null when absent. */
    function switchModel(raw) {
      if (!isRecord(raw)) return null
      const stateOf = (entry) => {
        const state = isRecord(entry) ? str(entry.state) : ''
        return state === 'on' || state === 'off' || state === 'inert' ? state : 'unknown'
      }
      const reasonOf = (entry) => (isRecord(entry) ? str(entry.reason) : '')
      const auto = isRecord(raw.autoApproveLowRisk) ? raw.autoApproveLowRisk : {}
      const early = isRecord(raw.earlyDownstreamStart) ? raw.earlyDownstreamStart : {}
      const fan = isRecord(raw.reviewerFanout) ? raw.reviewerFanout : {}
      const names = (value) => toArray(value).map((entry) => str(entry)).filter((entry) => entry !== '')
      return {
        autoApprove: {
          state: stateOf(auto),
          reason: reasonOf(auto),
          count: Math.max(0, num(auto.count, 0)),
          items: toArray(auto.items).filter(isRecord).map((row) => ({ id: str(row.id, '?'), reasons: names(row.reasons), sha: str(row.sha) })),
        },
        earlyStart: {
          state: stateOf(early),
          reason: reasonOf(early),
          count: Math.max(0, num(early.count, 0)),
          totalLeadMs: early.totalLeadMs === null ? null : num(early.totalLeadMs, null),
          items: toArray(early.items).filter(isRecord).map((row) => ({ id: str(row.id, '?'), from: names(row.from), leadMs: row.leadMs === null ? null : num(row.leadMs, null) })),
        },
        fanout: {
          state: stateOf(fan),
          limit: num(fan.limit, null),
          count: Math.max(0, num(fan.count, 0)),
          reviewers: toArray(fan.reviewers).filter(isRecord).map((row) => ({ name: str(row.name, '?'), from: str(row.from, '?'), items: names(row.items) })),
        },
      }
    }

    /** Switch-effect panel: one row per review switch (ADR-050). */
    function renderSwitchEffects(tr, model) {
      if (model === null) return null
      const row = (key, label, entry, summary, details) =>
        h(
          'div',
          { key, className: 'atw-sw-row', 'data-switch': key, 'data-state': entry.state },
          h(
            'div',
            { className: 'atw-sw-head' },
            h('span', { className: 'atw-sw-name' }, label),
            h('span', { className: 'atw-sw-state', 'data-state': entry.state }, tr('sw.state.' + entry.state)),
          ),
          entry.state === 'inert' && entry.reason !== ''
            ? h('div', { className: 'atw-eff-note atw-sw-reason' }, tr('sw.reason.' + entry.reason))
            : null,
          // An old state records no setting, yet its effects still show.
          entry.state === 'on' || entry.count > 0 ? h('div', { className: 'atw-eff-note atw-sw-summary' }, summary) : null,
          details.length > 0 ? h('ul', { className: 'atw-sw-items' }, details) : null,
        )
      const auto = model.autoApprove
      const early = model.earlyStart
      const fan = model.fanout
      const autoRows = auto.items.map((item) =>
        h('li', { key: item.id }, [item.id, item.reasons.join(', '), item.sha !== '' ? tr('sw.verifiedAt', { sha: item.sha.slice(0, 7) }) : ''].filter((part) => part !== '').join(' · ')),
      )
      const earlyRows = early.items.map((item) =>
        h(
          'li',
          { key: item.id },
          tr('sw.earlyRow', { id: item.id, from: item.from.join(', ') }) +
            ' · ' +
            (item.leadMs === null ? tr('sw.earlyRowPending') : tr('sw.earlyRowLead', { dur: formatDurationMs(item.leadMs) })),
        ),
      )
      const fanRows = fan.reviewers.map((entry) => h('li', { key: entry.name }, tr('sw.fanoutRow', { name: entry.name, from: entry.from, items: entry.items.join(', ') })))
      const earlySummary =
        early.count === 0
          ? tr('sw.notFired')
          : tr('sw.earlySummary', { n: early.count }) + (early.totalLeadMs !== null && early.totalLeadMs > 0 ? tr('sw.earlyLead', { dur: formatDurationMs(early.totalLeadMs) }) : '')
      return h(
        'div',
        { key: 'switches', className: 'atw-eff-switches' },
        h('div', { className: 'atw-eff-sub' }, tr('sw.title')),
        row('autoApproveLowRisk', tr('sw.autoApprove'), auto, auto.count === 0 ? tr('sw.notFired') : tr('sw.autoSummary', { n: auto.count }), autoRows),
        row('earlyDownstreamStart', tr('sw.earlyStart'), early, earlySummary, earlyRows),
        row('reviewerFanout', tr('sw.fanout'), fan, fan.count === 0 ? tr('sw.notFired') : tr('sw.fanoutSummary', { limit: fan.limit ?? '?', n: fan.count }), fanRows),
      )
    }

    function formatDurationMs(ms) {
      if (!Number.isFinite(ms) || ms < 0) return '-'
      if (ms < 1000) return String(Math.round(ms)) + 'ms'
      const sec = Math.round(ms / 100) / 10
      if (sec < 60) return String(sec) + 's'
      const mins = Math.floor(sec / 60)
      const rem = Math.round(sec % 60)
      return String(mins) + 'm ' + String(rem) + 's'
    }

    function renderTimingsPanel(view, run) {
      const tr = view.tr
      const timings = run !== null && run !== undefined && isRecord(run.timings) ? run.timings : null
      if (timings === null) return null
      const totalMs = num(timings.totalMs, Number.NaN)
      if (!Number.isFinite(totalMs)) return null
      const metric = (key, label, value) =>
        h(
          'div',
          { key: key, className: 'atw-timing-card' },
          h('span', { className: 'atw-timing-label' }, label),
          h('span', { className: 'atw-timing-value' }, value),
        )
      const cards = [
        metric('total', tr('board.timingTotal'), formatDurationMs(totalMs)),
        metric('avgImpl', tr('board.timingAvgImpl'), formatDurationMs(num(timings.avgImplementMs, Number.NaN))),
        metric('avgRev', tr('board.timingAvgReview'), formatDurationMs(num(timings.avgReviewMs, Number.NaN))),
        metric('rework', tr('board.timingRework'), String(num(timings.reworkTotal, 0))),
      ]
      return h(
        'section',
        { className: 'atw-panel atw-timings' },
        panelHead(tr('board.timings'), null),
        h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-timing-grid' }, cards)),
      )
    }

    function renderReliabilityPanel(view, run) {
      const tr = view.tr
      const rel = run !== null && run !== undefined && isRecord(run.reliability) ? run.reliability : null
      if (rel === null) return null
      const metric = (key, label, value) =>
        h(
          'div',
          { key: key, className: 'atw-timing-card' },
          h('span', { className: 'atw-timing-label' }, label),
          h('span', { className: 'atw-timing-value' }, value),
        )
      const rateNum = num(rel.firstPassApproveRate, Number.NaN)
      const firstPassText = Number.isFinite(rateNum) ? String(Math.round(rateNum * 100)) + '%' : '-'
      const intGate = isRecord(rel.integrationGate) ? rel.integrationGate : null
      const intText = intGate === null
        ? tr('board.relSkipped')
        : (intGate.pass === true ? tr('board.relPass') : tr('board.relFail')) + ' (' + formatDurationMs(num(intGate.durationMs, 0)) + ')'
      const cards = [
        metric('firstPass', tr('board.relFirstPass'), firstPassText),
        metric('stalls', tr('board.relStalls'), String(num(rel.stallNudges, 0)) + ' / ' + String(num(rel.stallEscalations, 0))),
        metric('git', tr('board.relGit'), String(num(rel.autoCommits, 0)) + ' / ' + String(num(rel.mergeConflicts, 0))),
        metric('presyncs', tr('board.relPresyncs'), String(num(rel.autoPresyncs, 0))),
        metric('integration', tr('board.relIntegration'), intText),
      ]
      return h(
        'section',
        { className: 'atw-panel atw-reliability' },
        panelHead(tr('board.reliability'), null),
        h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-timing-grid' }, cards)),
      )
    }

    // ---------------------------------------------------------------------
    // Efficiency view (docs/44 B2, ADR-034): renders `run.efficiency` (B1)
    // ---------------------------------------------------------------------

    /** Run-level phases, in pipeline order (mirrors lib/dashboard/efficiency.js). */
    const EFFICIENCY_PHASES = ['plan', 'wait', 'implement', 'review', 'rework', 'finalize']
    /** Phases drawn inside one timeline bar, in the order they are laid out. */
    const BAR_PHASES = ['implement', 'review', 'rework']
    /** Phases a recorded segment may carry (lib/dashboard/efficiency.js SEGMENT_PHASE values). */
    const SEGMENT_PHASES = ['implement', 'review', 'rework', 'escalated']
    const MAX_ITEM_SEGMENTS = 16
    /** Token samples kept for the sparkline; page-local, cleared on reload. */
    const TOKEN_HISTORY_LIMIT = 120
    /** Derived timeline model per efficiency object: polls that bring no change reuse it. */
    const efficiencyModels = new WeakMap()

    const percentOf = (part, whole) => (whole > 0 ? Math.max(0, Math.min(100, (part / whole) * 100)) : 0)
    const shareText = (value) => String(Math.round(num(value, 0) * 100)) + '%'

    /**
     * Normalize `run.efficiency` and lay the timeline out into member rows and
     * lanes. Pure; cached per source object so a 304/unchanged poll costs nothing.
     * @returns the view model, or null when there is no efficiency block.
     */
    function efficiencyModel(raw) {
      if (!isRecord(raw)) return null
      const cached = efficiencyModels.get(raw)
      if (cached !== undefined) return cached
      const wall = Math.max(0, num(raw.wallMs, 0))
      const phasesRaw = isRecord(raw.phases) ? raw.phases : {}
      const phases = EFFICIENCY_PHASES.map((phase) => ({ phase, ms: Math.max(0, num(phasesRaw[phase], 0)) }))
      const bottleneck = isRecord(raw.bottleneck) && EFFICIENCY_PHASES.indexOf(str(raw.bottleneck.phase)) !== -1
        ? { phase: str(raw.bottleneck.phase), ms: num(raw.bottleneck.ms, 0), share: num(raw.bottleneck.share, 0) }
        : null
      const items = toArray(raw.items).filter(isRecord).slice(0, MAX_ITEMS).map((item) => {
        const released = Math.max(0, Math.min(wall, num(item.readyOffsetMs, 0)))
        const endRaw = item.endOffsetMs === null || item.endOffsetMs === undefined ? Number.NaN : num(item.endOffsetMs, Number.NaN)
        const running = !Number.isFinite(endRaw)
        // Recorded segments (docs/45 B4): [phase, startOffsetMs, endOffsetMs].
        // When present the bar starts at the first real phase, not at release.
        const segments = toArray(item.segments)
          .filter((entry) => Array.isArray(entry) && entry.length === 3 && SEGMENT_PHASES.indexOf(entry[0]) !== -1)
          .slice(0, MAX_ITEM_SEGMENTS)
          .map((entry) => ({ phase: entry[0], start: Math.max(0, Math.min(wall, num(entry[1], 0))), end: Math.max(0, Math.min(wall, num(entry[2], 0))) }))
          .filter((entry) => entry.end > entry.start)
        const ready = segments.length > 0 ? segments[0].start : released
        const lastEnd = segments.length > 0 ? segments[segments.length - 1].end : ready
        const end = running ? wall : Math.max(ready, lastEnd, Math.min(wall, endRaw))
        return {
          id: str(item.id, '?'),
          owner: str(item.owner),
          ready,
          end,
          segments,
          running,
          waitMs: Math.max(0, num(item.waitMs, 0)),
          implementMs: Math.max(0, num(item.implementMs, 0)),
          reviewMs: Math.max(0, num(item.reviewMs, 0)),
          reworkMs: Math.max(0, num(item.reworkMs, 0)),
          gatedBy: str(item.gatedBy),
          critical: item.critical === true,
        }
      })
      // One row per member; items of one member whose bars overlap stack into
      // lanes. Wait stripes sit behind the bars, so they never open a lane.
      const rowsByOwner = new Map()
      for (const item of items.slice().sort((left, right) => left.ready - right.ready || left.end - right.end)) {
        const row = rowsByOwner.get(item.owner) || { owner: item.owner, lanes: [] }
        let lane = row.lanes.find((entry) => entry.end <= item.ready)
        if (lane === undefined) {
          lane = { end: 0, items: [] }
          row.lanes.push(lane)
        }
        lane.items.push(item)
        lane.end = Math.max(item.end, item.ready)
        rowsByOwner.set(item.owner, row)
      }
      const rows = [...rowsByOwner.values()].sort((left, right) => (left.owner === '' ? 1 : right.owner === '' ? -1 : 0))
      const critical = isRecord(raw.criticalPath) ? raw.criticalPath : {}
      const opt = isRecord(raw.optimizations) ? raw.optimizations : {}
      const calls = isRecord(raw.modelCalls) ? raw.modelCalls : {}
      const tokens = isRecord(raw.tokens) ? raw.tokens : {}
      const series = toArray(tokens.series)
        .filter((point) => Array.isArray(point) && point.length === 2)
        .map((point) => ({ x: num(point[0], Number.NaN), y: num(point[1], Number.NaN) }))
        .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
        .slice(-TOKEN_HISTORY_LIMIT)
      const model = {
        wall,
        finished: raw.finished === true,
        recorded: raw.recorded === true,
        leadWakes: raw.leadWakes === null || raw.leadWakes === undefined ? null : num(raw.leadWakes, null),
        phases,
        bottleneck,
        rows,
        itemCount: items.length,
        allSegmented: items.some((item) => item.segments.length > 0) && items.every((item) => item.segments.length > 0 || item.implementMs + item.reviewMs + item.reworkMs === 0),
        critical: { count: toArray(critical.items).length, ms: num(critical.ms, 0) },
        members: toArray(raw.members).filter(isRecord).slice(0, MAX_MEMBERS).map((member) => ({
          name: str(member.name, '?'),
          role: str(member.role),
          busyMs: num(member.busyMs, 0),
          idleMs: num(member.idleMs, 0),
          busyShare: num(member.busyShare, 0),
          modelCalls: num(member.modelCalls, 0),
          tokens: num(member.tokens, 0),
          measured: member.activeMs !== null && member.activeMs !== undefined,
        })),
        modelCalls: { lead: num(calls.lead, 0), total: num(calls.total, 0), leadShare: num(calls.leadShare, 0) },
        tokens: { total: num(tokens.total, 0), perMinute: num(tokens.tokensPerMinute, 0), series },
        optimizations: {
          autoApproved: num(opt.autoApproved, 0),
          fastPath: num(opt.fastPath, 0),
          earlyStarted: num(opt.earlyStarted, 0),
          verifyCacheHits: num(opt.verifyCacheHits, 0),
          hostVerifyRuns: num(opt.hostVerifyRuns, 0),
          eventsTruncated: opt.eventsTruncated === true,
        },
        switches: switchModel(raw.switches),
      }
      efficiencyModels.set(raw, model)
      return model
    }

    /**
     * Append one token sample when a new efficiency block arrives. The history
     * lives only in this mounted board: nothing is persisted or back-filled.
     * x is the run's own elapsed time (`wallMs`), y the cumulative token total.
     */
    function recordTokenSample(store, run) {
      if (!isRecord(run) || !isRecord(run.efficiency)) return
      const eff = run.efficiency
      if (store.source === eff) return
      store.source = eff
      const runId = str(run.id)
      if (runId !== store.runId) {
        store.runId = runId
        store.points = []
      }
      const x = num(eff.wallMs, Number.NaN)
      const y = isRecord(eff.tokens) ? num(eff.tokens.total, Number.NaN) : Number.NaN
      if (!Number.isFinite(x) || !Number.isFinite(y)) return
      const last = store.points.length > 0 ? store.points[store.points.length - 1] : null
      if (last !== null && x <= last.x) return
      store.points = store.points.concat([{ x, y }]).slice(-TOKEN_HISTORY_LIMIT)
    }

    function renderTokenSparkline(points) {
      const first = points[0]
      const last = points[points.length - 1]
      const spanX = Math.max(1, last.x - first.x)
      let minY = first.y
      let maxY = first.y
      for (const point of points) {
        if (point.y < minY) minY = point.y
        if (point.y > maxY) maxY = point.y
      }
      const spanY = Math.max(1, maxY - minY)
      const coords = points
        .map((point) => (((point.x - first.x) / spanX) * 100).toFixed(2) + ',' + (46 - ((point.y - minY) / spanY) * 44).toFixed(2))
        .join(' ')
      return h(
        'svg',
        { className: 'atw-eff-spark', viewBox: '0 0 100 48', preserveAspectRatio: 'none', role: 'img', 'aria-hidden': true },
        h('polyline', { points: coords }),
      )
    }

    function renderEfficiencyBar(view, item, wall) {
      const tr = view.tr
      const span = Math.max(0, item.end - item.ready)
      const parts = []
      if (item.waitMs > 0) {
        const waitStart = Math.max(0, item.ready - item.waitMs)
        parts.push(
          h('div', {
            key: 'wait',
            className: 'atw-eff-wait',
            style: { left: percentOf(waitStart, wall) + '%', width: percentOf(item.ready - waitStart, wall) + '%' },
          }),
        )
      }
      const segments = []
      let used = 0
      if (item.segments.length > 0) {
        // Recorded phases sit at their real offsets inside the bar.
        item.segments.forEach((segment, index) => {
          if (span <= 0) return
          const left = percentOf(Math.max(0, segment.start - item.ready), span)
          const width = Math.min(100 - left, percentOf(segment.end - Math.max(segment.start, item.ready), span))
          if (width <= 0) return
          segments.push(h('div', { key: 's' + index, className: 'atw-eff-seg atw-eff-seg--at atw-eff-seg--' + segment.phase, style: { left: left + '%', width: width + '%' } }))
        })
      }
      for (const phase of item.segments.length > 0 ? [] : BAR_PHASES) {
        const ms = item[phase + 'Ms']
        if (ms <= 0 || span <= 0) continue
        const width = Math.min(100 - used, percentOf(ms, span))
        if (width <= 0) continue
        used += width
        segments.push(h('div', { key: phase, className: 'atw-eff-seg atw-eff-seg--' + phase, style: { width: width + '%' } }))
      }
      const title = [
        item.id + (item.owner ? ' · ' + item.owner : ''),
        tr('eff.phase.wait') + ' ' + formatDurationMs(item.waitMs),
        tr('eff.phase.implement') + ' ' + formatDurationMs(item.implementMs),
        tr('eff.phase.review') + ' ' + formatDurationMs(item.reviewMs),
        tr('eff.phase.rework') + ' ' + formatDurationMs(item.reworkMs),
      ]
      if (item.gatedBy) title.push(tr('eff.gatedBy', { id: item.gatedBy }))
      if (item.critical) title.push(tr('eff.criticalLegend'))
      if (item.running) title.push(tr('eff.runningLegend'))
      parts.push(
        h(
          'div',
          {
            key: 'bar',
            className: 'atw-eff-bar' + (item.critical ? ' atw-eff-bar--critical' : '') + (item.running ? ' atw-eff-bar--running' : ''),
            style: { left: percentOf(item.ready, wall) + '%', width: percentOf(span, wall) + '%' },
            title: title.join('\n'),
            'data-item': item.id,
          },
          segments,
          h('span', { className: 'atw-eff-bar-label' }, item.id),
        ),
      )
      return parts
    }

    function renderEfficiencyTimeline(view, model) {
      const tr = view.tr
      if (model.rows.length === 0) return h('div', { className: 'atw-muted' }, tr('eff.timelineEmpty'))
      const rows = model.rows.map((row) =>
        h(
          'div',
          { key: 'row-' + (row.owner || '-'), className: 'atw-eff-row' },
          h('span', { className: 'atw-eff-row-name', title: row.owner || tr('eff.unassigned') }, row.owner || tr('eff.unassigned')),
          h(
            'div',
            { className: 'atw-eff-track', style: { height: row.lanes.length * 20 + 'px' } },
            row.lanes.map((lane, index) =>
              h(
                'div',
                { key: 'lane-' + index, style: { position: 'absolute', left: 0, right: 0, top: index * 20 + 'px', height: '20px' } },
                lane.items.map((item) => h('div', { key: item.id }, renderEfficiencyBar(view, item, model.wall))),
              ),
            ),
          ),
        ),
      )
      const ticks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => h('span', { key: 'tick-' + fraction }, formatDurationMs(model.wall * fraction)))
      return h('div', { className: 'atw-eff-gantt' }, rows, h('div', { className: 'atw-eff-row' }, h('span', null), h('div', { className: 'atw-eff-axis' }, ticks)))
    }

    /** @returns the efficiency view (docs/44 B2): always rendered, empty when no data. */
    function renderEfficiencyPanel(view, run) {
      const tr = view.tr
      const model = efficiencyModel(run === null || run === undefined ? null : run.efficiency)
      if (model === null) {
        return h(
          'section',
          { className: 'atw-panel atw-eff' },
          panelHead(tr('eff.title'), null),
          h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-muted atw-eff-empty' }, tr('eff.empty'))),
        )
      }
      const wallText = formatDurationMs(model.wall)
      const head = panelHead(tr('eff.title'), model.finished ? tr('eff.finished', { wall: wallText }) : tr('eff.running', { wall: wallText }))

      const bottleneck = h(
        'div',
        { key: 'bottleneck', className: 'atw-eff-bottleneck' },
        model.bottleneck === null
          ? tr('eff.noBottleneck')
          : tr('eff.bottleneck', { phase: tr('eff.phase.' + model.bottleneck.phase), share: shareText(model.bottleneck.share) }),
      )

      const phaseSum = model.phases.reduce((sum, entry) => sum + entry.ms, 0)
      const split = h(
        'div',
        { key: 'split', className: 'atw-eff-split' },
        h('div', { className: 'atw-eff-sub' }, tr('eff.split')),
        h(
          'div',
          { className: 'atw-eff-phasebar' },
          model.phases
            .filter((entry) => entry.ms > 0)
            .map((entry) =>
              h('div', {
                key: entry.phase,
                className: 'atw-eff-seg atw-eff-seg--' + entry.phase,
                style: { width: percentOf(entry.ms, phaseSum) + '%' },
                title: tr('eff.phase.' + entry.phase) + ' ' + formatDurationMs(entry.ms),
              }),
            ),
        ),
        h(
          'div',
          { className: 'atw-eff-legend' },
          model.phases.map((entry) =>
            h(
              'span',
              { key: entry.phase, className: 'atw-eff-legend-item' },
              h('span', { className: 'atw-eff-swatch atw-eff-seg--' + entry.phase }),
              tr('eff.phase.' + entry.phase) + ' ' + formatDurationMs(entry.ms) + ' · ' + String(Math.round(percentOf(entry.ms, model.wall))) + '%',
            ),
          ),
        ),
      )

      const timeline = h(
        'div',
        { key: 'timeline', className: 'atw-eff-timeline' },
        h('div', { className: 'atw-eff-sub' }, tr('eff.timeline') + ' · ' + tr('eff.critical', { n: model.critical.count, ms: formatDurationMs(model.critical.ms) })),
        renderEfficiencyTimeline(view, model),
        h(
          'div',
          { className: 'atw-eff-legend' },
          h('span', { key: 'critical', className: 'atw-eff-legend-item' }, h('span', { className: 'atw-eff-swatch atw-eff-swatch--critical' }), tr('eff.criticalLegend')),
          h('span', { key: 'running', className: 'atw-eff-legend-item' }, h('span', { className: 'atw-eff-swatch atw-eff-swatch--running' }), tr('eff.runningLegend')),
          h('span', { key: 'wait', className: 'atw-eff-legend-item' }, h('span', { className: 'atw-eff-swatch atw-eff-seg--wait' }), tr('eff.phase.wait')),
          h('span', { key: 'hint', className: 'atw-eff-legend-item' }, tr(model.recorded && model.allSegmented ? 'eff.timelineHintRecorded' : 'eff.timelineHint')),
        ),
      )

      const line = (key, className, cells) =>
        h(
          'div',
          { key, className: 'atw-eff-line' + (className ? ' ' + className : '') },
          h('span', { className: 'atw-eff-name' }, cells[0]),
          cells.slice(1).map((cell, index) => h('span', { key: 'c' + index, className: 'atw-eff-cell' }, cell)),
        )
      const memberRows = [
        line('head', 'atw-eff-line--head', ['', tr('eff.colBusy'), tr('eff.colIdle'), tr('eff.colShare'), tr('eff.colCalls'), tr('eff.colTokens')]),
      ]
      for (const member of model.members) {
        // B1 measures busy time from item spans; the Lead owns none, so without
        // a recorded timeline (B4) a zero means "not measured", not "idle".
        const unmeasured = member.role === 'lead' && !member.measured && member.busyMs === 0
        memberRows.push(
          line('m-' + member.name, '', [
            [member.name, member.role ? h('span', { key: 'role', className: 'atw-eff-role' }, member.role) : null],
            unmeasured ? '-' : formatDurationMs(member.busyMs),
            unmeasured ? '-' : formatDurationMs(member.idleMs),
            unmeasured ? '-' : shareText(member.busyShare),
            String(member.modelCalls),
            formatCount(member.tokens),
          ]),
        )
      }
      const members = h(
        'div',
        { key: 'members', className: 'atw-eff-members' },
        h('div', { className: 'atw-eff-sub' }, tr('eff.members')),
        h('div', { className: 'atw-eff-table' }, memberRows),
        model.modelCalls.total > 0
          ? h('div', { className: 'atw-eff-note atw-eff-lead' }, tr('eff.leadShare', { share: shareText(model.modelCalls.leadShare), lead: model.modelCalls.lead, total: model.modelCalls.total }))
          : null,
        model.leadWakes !== null ? h('div', { className: 'atw-eff-note atw-eff-wakes' }, tr('eff.leadWakes', { n: model.leadWakes })) : null,
      )

      const opt = model.optimizations
      const chips = [
        ['autoApproved', 'eff.optAutoApproved'],
        ['fastPath', 'eff.optFastPath'],
        ['earlyStarted', 'eff.optEarlyStarted'],
        ['verifyCacheHits', 'eff.optVerifyCacheHits'],
        ['hostVerifyRuns', 'eff.optHostVerifyRuns'],
      ]
        .filter((entry) => opt[entry[0]] > 0)
        .filter((entry) => model.switches === null || (entry[0] !== 'autoApproved' && entry[0] !== 'earlyStarted'))
        .map((entry) => h('span', { key: entry[0], className: 'atw-eff-chip', 'data-opt': entry[0] }, tr(entry[1], { n: opt[entry[0]] })))
      const optimizations = h(
        'div',
        { key: 'opt', className: 'atw-eff-opt' },
        h('div', { className: 'atw-eff-sub' }, tr('eff.optimizations')),
        h(
          'div',
          { className: 'atw-eff-chips' },
          chips.length > 0 ? chips : h('span', { className: 'atw-eff-note' }, tr('eff.optNone')),
          opt.eventsTruncated ? h('span', { className: 'atw-eff-note atw-eff-lowerbound' }, tr('eff.lowerBound')) : null,
        ),
      )

      // Host-recorded samples (B4) span the whole run and survive a reload;
      // the page-local history remains for boards without them.
      const fromServer = model.tokens.series.length >= 2
      const history = fromServer ? model.tokens.series : Array.isArray(view.tokenHistory) ? view.tokenHistory : []
      const metric = (key, label, value) =>
        h('div', { key, className: 'atw-timing-card' }, h('span', { className: 'atw-timing-label' }, label), h('span', { className: 'atw-timing-value' }, value))
      const tokens = h(
        'div',
        { key: 'tokens', className: 'atw-eff-tokenblock' },
        h('div', { className: 'atw-eff-sub' }, tr('eff.tokens')),
        h(
          'div',
          { className: 'atw-eff-tokens' },
          metric('total', tr('eff.tokensTotal'), formatCount(model.tokens.total)),
          metric('tpm', tr('eff.tokensPerMinute'), formatCount(model.tokens.perMinute)),
          history.length >= 2 ? renderTokenSparkline(history) : null,
        ),
        h(
          'div',
          { className: 'atw-eff-note atw-eff-history' },
          fromServer
            ? tr('eff.seriesNote', { n: history.length })
            : history.length >= 2 ? tr('eff.historyNote', { n: history.length, max: TOKEN_HISTORY_LIMIT }) : tr('eff.historyWaiting'),
        ),
      )

      return h(
        'section',
        { className: 'atw-panel atw-eff' },
        head,
        h('div', { className: 'atw-panel-body atw-eff-body' }, bottleneck, split, timeline, members, renderSwitchEffects(tr, model.switches), optimizations, tokens),
      )
    }

    function renderRoutingPanel(view, run) {
      const tr = view.tr
      const entries = run !== null && run !== undefined ? toArray(run.routing).filter(isRecord) : []
      if (entries.length === 0) return null
      const line = (key, className, cells) =>
        h(
          'div',
          { key: key, className: className },
          h('span', { className: 'atw-routing-name' }, cells[0]),
          h('span', { className: 'atw-routing-cell' }, cells[1]),
          h('span', { className: 'atw-routing-cell' }, cells[2]),
          h('span', { className: 'atw-routing-cell' }, cells[3]),
          h('span', { className: 'atw-routing-cell' }, cells[4]),
        )
      const rows = [
        line('routing-head', 'atw-routing-line atw-routing-head', ['', tr('board.routingRole'), tr('board.routingModel'), tr('board.routingEffort'), tr('board.routingCalls')]),
      ]
      for (const entry of entries) {
        const modelLabel = str(entry.model, '-')
        const baseEffort = str(entry.resolvedEffort, str(entry.requestedTier, '-'))
        const stage = str(entry.stage)
        const effortSuffix = entry.budgetDowngraded === true
          ? ' · ' + tr('board.routingBudget')
          : (stage === 'stall-recovery' || stage === 'review-stall-recovery' || stage === 'rework-deep'
            ? ' · ' + tr('board.routingEscalated')
            : '')
        const effortLabel = baseEffort + effortSuffix
        rows.push(
          line('routing-' + str(entry.member, 'm'), 'atw-routing-line', [
            str(entry.member, '-'),
            str(entry.role, '-'),
            modelLabel,
            effortLabel,
            String(num(entry.calls, 0)),
          ]),
        )
      }
      return h(
        'section',
        { className: 'atw-panel atw-routing' },
        panelHead(tr('board.routing'), null),
        h('div', { className: 'atw-panel-body' }, h('div', { className: 'atw-routing-table' }, rows)),
      )
    }

    /** @returns the composer status line: sending / sent / error / empty. */
    function memberStatusLine(view) {
      const tr = view.tr
      const state = view.memberSendState
      if (state === 'sending') return h('span', { key: 'member-status', className: 'atw-member-status' }, tr('member.sending'))
      if (state === 'sent') return h('span', { key: 'member-status', className: 'atw-member-status atw-member-status--ok' }, tr('member.sent'))
      if (isRecord(state) && state.error !== undefined) {
        return h('span', { key: 'member-status', className: 'atw-member-status atw-member-status--error' }, tr('member.error', { message: state.error }))
      }
      if (isRecord(state) && state.empty === true) {
        return h('span', { key: 'member-status', className: 'atw-member-status atw-member-status--error' }, tr('member.emptyMessage'))
      }
      return null
    }

    /**
     * Member panel (docs/19 §5.2): the roster data is always available from the
     * snapshot, while the richer view comes from the member route.
     */
    function renderMemberDrawer(view, team, collaboration) {
      const tr = view.tr
      const name = view.memberName
      if (name === null) return null
      const roster = team.members.find((member) => member.name === name) || null
      const detail = view.memberView
      const known = roster !== null || detail !== null
      const runStops = toArray(isRecord(collaboration) ? collaboration.stops : []).filter((stop) => stop.target === name)
      const runStop = runStops.length === 0 ? null : runStops[runStops.length - 1]
      const stop =
        detail !== null && detail.stop !== null
          ? detail.stop
          : runStop === null
            ? null
            : { id: runStop.id, status: runStop.status, at: runStop.at, reason: runStop.reason, mode: runStop.mode }
      const sections = []

      if (!known && view.memberLoading) {
        sections.push(h('div', { key: 'member-loading', className: 'atw-muted' }, tr('member.loading')))
      }
      if (view.memberError !== null) {
        sections.push(
          h(
            'div',
            { key: 'member-error', className: 'atw-member-error' },
            tr('member.fetchError') + (view.memberError.message ? ': ' + view.memberError.message : ''),
          ),
        )
      }
      if (!known && !view.memberLoading) {
        sections.push(h('div', { key: 'member-unknown', className: 'atw-muted' }, tr('member.unknown')))
      }

      const role = detail !== null && detail.role !== '' ? detail.role : roster === null ? '' : roster.role
      const status = detail !== null && detail.status !== '' ? detail.status : roster === null ? '' : roster.status
      const context = detail !== null && detail.context !== '' ? detail.context : roster === null ? '' : roster.context
      const identityRows = [kvRow('member-name', tr('member.title'), name)]
      if (role !== '') identityRows.push(kvRow('member-role', tr('member.role'), role))
      if (status !== '') identityRows.push(kvRow('member-status', tr('member.status'), badge(memberStatusLabel(tr, status), memberTone(status))))
      if (context !== '') identityRows.push(kvRow('member-context', tr('member.context'), badge(contextLabel(tr, context), context === 'fork' ? 'warn' : 'idle')))
      sections.push(h('div', { key: 'member-identity', className: 'atw-section' }, identityRows))

      sections.push(
        h(
          'div',
          { key: 'member-stop', className: 'atw-section' },
          h('div', { className: 'atw-section-title' }, tr('member.stopState')),
          stop === null
            ? h('div', { className: 'atw-muted' }, tr('member.noStop'))
            : h(
                'div',
                { className: 'atw-row' },
                badge(stopStatusLabel(tr, stop.status), STOP_STATUS_TONES[stop.status] || 'idle'),
                stop.mode !== '' ? h('span', { className: 'atw-muted' }, stop.mode) : null,
                stop.reason !== '' ? h('span', { className: 'atw-member-text' }, stop.reason) : null,
              ),
        ),
      )

      const plan = detail === null ? null : detail.plan
      sections.push(
        h(
          'div',
          { key: 'member-plan', className: 'atw-section' },
          h('div', { className: 'atw-section-title' }, tr('member.plan')),
          plan === null
            ? h('div', { className: 'atw-muted' }, tr('member.noPlan'))
            : h(
                'div',
                { className: 'atw-row' },
                badge(planStatusLabel(tr, plan.status), PLAN_STATUS_TONES[plan.status] || 'idle'),
                plan.itemId !== '' ? h('span', { className: 'atw-muted' }, plan.itemId) : null,
              ),
        ),
      )

      if (detail !== null) {
        sections.push(
          h(
            'div',
            { key: 'member-items', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('member.items')),
            detail.currentItems.length === 0
              ? h('div', { className: 'atw-muted' }, tr('member.noItems'))
              : detail.currentItems.map((item, index) =>
                  h(
                    'div',
                    { key: 'member-item-' + index, className: 'atw-member-item' },
                    h('span', { className: 'atw-card-id' }, item.id),
                    h('span', { className: 'atw-member-text' }, item.subject),
                    item.status !== '' ? badge(statusLabel(tr, item.status), statusTone(item.status)) : null,
                    item.role !== '' ? h('span', { className: 'atw-muted' }, item.role) : null,
                  ),
                ),
          ),
        )
        sections.push(
          h(
            'div',
            { key: 'member-activity', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('member.activity')),
            detail.recentActivity.length === 0
              ? h('div', { className: 'atw-muted' }, tr('member.noActivity'))
              : detail.recentActivity.map((event, index) =>
                  h(
                    'div',
                    { key: 'member-event-' + index, className: 'atw-member-event' },
                    h('span', { className: 'atw-muted' }, relativeTime(event.at, view.now, tr)),
                    h('span', { className: 'atw-muted' }, event.type),
                    h('span', { className: 'atw-member-text' }, event.detail),
                  ),
                ),
          ),
        )
        sections.push(
          h(
            'div',
            { key: 'member-channel', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('member.channel')),
            detail.channel.length === 0
              ? h('div', { className: 'atw-muted' }, tr('member.noChannel'))
              : detail.channel.map((entry, index) =>
                  h(
                    'div',
                    { key: 'member-message-' + index, className: 'atw-member-message' },
                    h(
                      'div',
                      { className: 'atw-row' },
                      badge(channelKindLabel(tr, entry.kind), CHANNEL_KIND_TONES[entry.kind] || 'idle'),
                      h('span', { className: 'atw-muted' }, entry.from + ' → ' + (entry.to === 'team' || entry.to === '' ? tr('collab.team') : entry.to)),
                      h('span', { className: 'atw-channel-time' }, relativeTime(entry.at, view.now, tr)),
                    ),
                    h('div', { className: 'atw-member-channel-text' }, entry.text),
                  ),
                ),
          ),
        )
        const transcript = detail.transcript
        const transcriptTitle =
          transcript.truncated && transcript.messages.length > 0
            ? tr('member.transcript') + ' · ' + tr('member.transcriptTruncated', { n: transcript.messages.length })
            : tr('member.transcript')
        let transcriptBody
        if (!transcript.available) {
          transcriptBody = h(
            'div',
            { key: 'member-transcript-unavailable', className: 'atw-muted', title: transcript.error !== '' ? transcript.error : undefined },
            tr('member.transcriptUnavailable'),
          )
        } else if (transcript.messages.length === 0) {
          transcriptBody = h('div', { key: 'member-transcript-empty', className: 'atw-muted' }, tr('member.transcriptEmpty'))
        } else {
          transcriptBody = h(
            'div',
            { key: 'member-transcript-list', className: 'atw-member-transcript-list' },
            transcript.messages.map((message, index) => {
              const messageKey = transcriptMessageKey(message, index)
              const expanded = toArray(view.expandedTranscript).indexOf(messageKey) !== -1
              const expandable = transcriptNeedsToggle(message.text)
              return h(
                'div',
                {
                  key: 'member-transcript-' + index,
                  className: 'atw-member-transcript-item atw-member-transcript-item--button' + (expanded ? ' atw-member-transcript-item--expanded' : ''),
                  role: 'button',
                  tabIndex: 0,
                  onClick: () => view.actions.toggleTranscript(messageKey),
                  onKeyDown: (event) => {
                    if (event && (event.key === 'Enter' || event.key === ' ')) {
                      event.preventDefault()
                      view.actions.toggleTranscript(messageKey)
                    }
                  },
                },
                h(
                  'div',
                  { className: 'atw-member-transcript-head' },
                  badge(transcriptRoleLabel(tr, message.role), TRANSCRIPT_ROLE_TONES[message.role] || 'idle'),
                  Number.isFinite(message.seq) ? h('span', { className: 'atw-muted' }, '#' + message.seq) : null,
                  expandable
                    ? h(
                        'span',
                        { key: 'toggle', className: 'atw-member-transcript-toggle' },
                        expanded ? tr('member.transcriptCollapse') : tr('member.transcriptExpand'),
                      )
                    : null,
                ),
                h('div', { className: 'atw-member-transcript-text' + (expanded ? ' atw-member-transcript-text--expanded' : '') }, message.text),
              )
            }),
          )
        }
        sections.push(
          h('div', { key: 'member-transcript', className: 'atw-section atw-member-transcript' }, h('div', { className: 'atw-section-title' }, transcriptTitle), transcriptBody),
        )
        sections.push(
          h(
            'div',
            { key: 'member-role-def', className: 'atw-section' },
            h('div', { className: 'atw-section-title' }, tr('member.roleDefinition')),
            detail.roleDefinition === null
              ? h('div', { className: 'atw-muted' }, tr('member.noRoleDefinition'))
              : h(
                  'div',
                  { className: 'atw-member-role' },
                  detail.roleDefinition.role !== '' ? h('div', { className: 'atw-row' }, badge(detail.roleDefinition.role, 'brand')) : null,
                  detail.roleDefinition.provider !== '' ? kvRow('member-provider', tr('member.provider'), detail.roleDefinition.provider) : null,
                  detail.roleDefinition.prompt !== ''
                    ? h(
                        'div',
                        { className: 'atw-member-role' },
                        h('div', { className: 'atw-kv-key' }, tr('member.prompt')),
                        h('div', { className: 'atw-member-prompt' }, detail.roleDefinition.prompt),
                      )
                    : null,
                ),
          ),
        )
      }

      if (known) {
        sections.push(
          h(
            'div',
            { key: 'member-composer', className: 'atw-member-composer' },
            h('div', { className: 'atw-section-title' }, tr('member.message')),
            h('input', {
              className: 'atw-member-input',
              type: 'text',
              value: view.memberMessage,
              placeholder: tr('member.messagePlaceholder'),
              onChange: (event) => view.actions.setMemberMessage(event && event.target ? event.target.value : ''),
            }),
            h(
              'div',
              { className: 'atw-row' },
              h(
                'button',
                { className: 'atw-btn atw-member-send', type: 'button', onClick: () => view.actions.sendMemberMessage() },
                view.memberSendState === 'sending' ? tr('member.sending') : tr('member.send'),
              ),
              memberStatusLine(view),
            ),
          ),
        )
      }

      return h(
        'aside',
        { className: 'atw-member', role: 'dialog', 'aria-label': tr('member.title'), 'aria-modal': false },
        h(
          'div',
          { className: 'atw-member-head' },
          h(
            'div',
            { className: 'atw-member-heading' },
            h('div', { className: 'atw-member-title' }, tr('member.title') + ' · ' + name),
            h('div', { className: 'atw-muted' }, role),
          ),
          h('button', { className: 'atw-btn', type: 'button', onClick: () => view.actions.closeMember() }, tr('member.close')),
        ),
        h('div', { className: 'atw-member-body' }, sections),
      )
    }

    function renderDevkitDrawer(view, devkit, items) {
      const tr = view.tr
      const d = devkit && typeof devkit === 'object' ? devkit : null
      const project = d && d.project ? d.project : tr('common.unknown')
      const runtime = d && d.runtime ? (d.runtime.type || 'node') + '/' + (d.runtime.module || 'esm') : 'node/esm'
      const testRunner = d && d.runtime && d.runtime.testRunner ? d.runtime.testRunner : 'node --test'
      const contracts = d && Array.isArray(d.contracts) ? d.contracts : []
      const modules = d && d.modules && typeof d.modules === 'object' ? Object.entries(d.modules) : []
      const activeTab = view.devkitTab || 'contracts'

      const handoffItems = (items || []).filter((item) => item.handoffPacket && item.handoffPacket.contractId)

      const tabs = [
        h(
          'button',
          {
            key: 'tab-contracts',
            className: 'atw-devkit-tab' + (activeTab === 'contracts' ? ' atw-devkit-tab--active' : ''),
            type: 'button',
            onClick: () => view.actions.setDevkitTab('contracts'),
          },
          tr('devkit.tabContracts', { n: contracts.length }),
        ),
        h(
          'button',
          {
            key: 'tab-modules',
            className: 'atw-devkit-tab' + (activeTab === 'modules' ? ' atw-devkit-tab--active' : ''),
            type: 'button',
            onClick: () => view.actions.setDevkitTab('modules'),
          },
          tr('devkit.tabModules', { n: modules.length }),
        ),
        h(
          'button',
          {
            key: 'tab-handoffs',
            className: 'atw-devkit-tab' + (activeTab === 'handoffs' ? ' atw-devkit-tab--active' : ''),
            type: 'button',
            onClick: () => view.actions.setDevkitTab('handoffs'),
          },
          tr('devkit.tabHandoffs', { n: handoffItems.length }),
        ),
      ]

      let body
      if (activeTab === 'contracts') {
        if (contracts.length === 0) {
          body = h('div', { className: 'atw-muted' }, tr('devkit.noContracts'))
        } else {
          body = contracts.map((c, i) => {
            const deliverers = handoffItems.filter((it) => it.handoffPacket.contractId === c.id)
            return h(
              'div',
              { key: 'contract-' + i, className: 'atw-devkit-card' },
              h(
                'div',
                { className: 'atw-devkit-card-head' },
                h('div', { className: 'atw-devkit-card-title' }, c.title || c.id),
                badge('v' + (c.version || '1.0.0'), 'brand'),
              ),
              h(
                'div',
                { className: 'atw-kv' },
                h('span', { className: 'atw-kv-key' }, tr('drawer.contractId')),
                h('span', { className: 'atw-kv-value' }, h('code', null, c.id)),
              ),
              c.file
                ? h(
                    'div',
                    { className: 'atw-kv' },
                    h('span', { className: 'atw-kv-key' }, tr('devkit.file')),
                    h('span', { className: 'atw-kv-value' }, c.file),
                  )
                : null,
              Array.isArray(c.methods) && c.methods.length > 0
                ? h(
                    'div',
                    { className: 'atw-section' },
                    h('div', { className: 'atw-section-title' }, tr('devkit.methods')),
                    h(
                      'div',
                      { className: 'atw-devkit-methods' },
                      c.methods.map((m, mi) => h('span', { key: 'm-' + mi, className: 'atw-devkit-method-chip' }, m + '()')),
                    ),
                  )
                : null,
              deliverers.length > 0
                ? h(
                    'div',
                    { className: 'atw-section' },
                    h('div', { className: 'atw-section-title' }, tr('devkit.deliveringItems')),
                    h(
                      'div',
                      { className: 'atw-list' },
                      deliverers.map((dItem) =>
                        h(
                          'button',
                          {
                            key: 'del-' + dItem.id,
                            className: 'atw-btn atw-btn--ghost',
                            type: 'button',
                            style: { textAlign: 'left', padding: '4px 8px', width: '100%', boxSizing: 'border-box' },
                            onClick: () => {
                              view.actions.closeDevkit()
                              view.actions.toggleItem(dItem.id)
                            },
                          },
                          dItem.id + ': ' + dItem.subject + ' (' + dItem.owner + ')',
                        ),
                      ),
                    ),
                  )
                : null,
            )
          })
        }
      } else if (activeTab === 'modules') {
        if (modules.length === 0) {
          body = h('div', { className: 'atw-muted' }, tr('devkit.noModules'))
        } else {
          body = modules.map(([name, mod], i) =>
            h(
              'div',
              { key: 'module-' + i, className: 'atw-devkit-card' },
              h(
                'div',
                { className: 'atw-devkit-card-head' },
                h('div', { className: 'atw-devkit-card-title' }, name),
                badge((mod.exportsCount || 0) + ' ' + tr('devkit.exports'), 'idle'),
              ),
              h(
                'div',
                { className: 'atw-kv' },
                h('span', { className: 'atw-kv-key' }, tr('devkit.entry')),
                h('span', { className: 'atw-kv-value' }, h('code', null, mod.entry || mod.path)),
              ),
              Array.isArray(mod.exports) && mod.exports.length > 0
                ? h(
                    'div',
                    { className: 'atw-devkit-methods' },
                    mod.exports.slice(0, 20).map((exp, ei) => h('span', { key: 'e-' + ei, className: 'atw-devkit-method-chip' }, exp)),
                  )
                : null,
            ),
          )
        }
      } else {
        if (handoffItems.length === 0) {
          body = h('div', { className: 'atw-muted' }, tr('devkit.noHandoffs'))
        } else {
          body = handoffItems.map((item) => {
            const hp = item.handoffPacket
            return h(
              'div',
              { key: 'hp-' + item.id, className: 'atw-devkit-card' },
              h(
                'div',
                { className: 'atw-devkit-card-head' },
                h('div', { className: 'atw-devkit-card-title' }, item.id + ': ' + item.subject),
                badge(item.owner || tr('common.unknown'), 'brand'),
              ),
              h(
                'div',
                { className: 'atw-kv' },
                h('span', { className: 'atw-kv-key' }, tr('drawer.contractId')),
                h('span', { className: 'atw-kv-value' }, h('code', null, hp.contractId)),
              ),
              hp.entry
                ? h(
                    'div',
                    { className: 'atw-kv' },
                    h('span', { className: 'atw-kv-key' }, tr('drawer.contractEntry')),
                    h('span', { className: 'atw-kv-value' }, hp.entry),
                  )
                : null,
              Array.isArray(hp.exports) && hp.exports.length > 0
                ? h(
                    'div',
                    { className: 'atw-section' },
                    h('div', { className: 'atw-section-title' }, tr('drawer.contractExports')),
                    h(
                      'div',
                      { className: 'atw-devkit-methods' },
                      hp.exports.map((e, ei) => h('span', { key: 'hpe-' + ei, className: 'atw-devkit-method-chip' }, e)),
                    ),
                  )
                : null,
              hp.notes
                ? h(
                    'div',
                    { className: 'atw-kv' },
                    h('span', { className: 'atw-kv-key' }, tr('drawer.contractNotes')),
                    h('span', { className: 'atw-kv-value' }, hp.notes),
                  )
                : null,
              h(
                'button',
                {
                  className: 'atw-btn atw-btn--ghost',
                  type: 'button',
                  style: { alignSelf: 'flex-start', marginTop: '4px' },
                  onClick: () => {
                    view.actions.closeDevkit()
                    view.actions.toggleItem(item.id)
                  },
                },
                tr('flow.hint') + ' (' + item.id + ')',
              ),
            )
          })
        }
      }

      return h(
        'aside',
        { className: 'atw-devkit', role: 'dialog', 'aria-label': tr('devkit.title'), 'aria-modal': false },
        h(
          'div',
          { className: 'atw-devkit-head' },
          h(
            'div',
            { className: 'atw-devkit-heading' },
            h('div', { className: 'atw-devkit-title' }, tr('devkit.title')),
            h('div', { className: 'atw-muted' }, project + ' · ' + runtime + ' · ' + testRunner),
          ),
          h('button', { className: 'atw-btn', type: 'button', onClick: () => view.actions.closeDevkit() }, tr('devkit.close')),
        ),
        h('div', { className: 'atw-devkit-tabs' }, tabs),
        h('div', { className: 'atw-devkit-body' }, body),
      )
    }

    // ---------------------------------------------------------------------
    // Workflow view (docs/44 W3, ADR-035): the run's template pipeline with
    // per-stage progress, plus a read-only library of templates and presets
    // fetched from the workflow catalogue route when the user opens it.
    // ---------------------------------------------------------------------

    const WORKFLOW_GATE_TONES = { 'peer-review': 'brand', 'host-verify': 'success', human: 'warn', none: 'idle' }

    /** @returns stages grouped into dependency columns (a stage sits right of every stage it depends on). */
    function workflowColumns(stages) {
      const depth = {}
      const columns = []
      for (const stage of stages) {
        let column = 0
        for (const dep of stage.dependsOn) if (Object.prototype.hasOwnProperty.call(depth, dep)) column = Math.max(column, depth[dep] + 1)
        depth[stage.id] = column
        while (columns.length <= column) columns.push([])
        columns[column].push(stage)
      }
      return columns
    }

    /** @returns stages normalized defensively from a snapshot or catalogue payload. */
    function workflowStages(raw) {
      return (Array.isArray(raw) ? raw : []).filter(isRecord).slice(0, 8).map((stage) => ({
        id: str(stage.id),
        title: str(stage.title, str(stage.id)),
        role: str(stage.role, 'implementer'),
        gate: str(stage.gate, 'peer-review'),
        dependsOn: Array.isArray(stage.dependsOn) ? stage.dependsOn.map((dep) => str(dep)).filter((dep) => dep !== '') : [],
        readOnly: stage.readOnly === true,
        counts: isRecord(stage.counts) ? stage.counts : null,
      })).filter((stage) => stage.id !== '')
    }

    function gateBadge(tr, gate, key) {
      return badge(tr('wf.gate.' + gate, undefined, gate), WORKFLOW_GATE_TONES[gate] || 'idle', key)
    }

    /** @returns one pipeline drawing; stages with counts show progress. */
    function renderPipeline(tr, stages, keyPrefix) {
      const columns = workflowColumns(stages)
      const parts = []
      columns.forEach((column, index) => {
        if (index > 0) parts.push(h('div', { key: keyPrefix + '-arrow-' + index, className: 'atw-wf-arrow', 'aria-hidden': true }, '→'))
        parts.push(
          h(
            'div',
            { key: keyPrefix + '-col-' + index, className: 'atw-wf-col' },
            column.map((stage) => {
              const counts = stage.counts
              let total = 0
              let done = 0
              let active = 0
              if (counts !== null) {
                for (const key of Object.keys(counts)) total += Number(counts[key]) || 0
                done = Number(counts.approved) || 0
                active = total - done - (Number(counts.pending) || 0)
              }
              const state = counts === null || total === 0 ? '' : done === total ? ' atw-wf-stage--done' : active > 0 ? ' atw-wf-stage--active' : ''
              return h(
                'div',
                { key: stage.id, className: 'atw-wf-stage' + state, 'data-stage': stage.id, title: stage.id + ' · ' + stage.role },
                h('div', { className: 'atw-wf-stage-title' }, stage.title),
                h(
                  'div',
                  { className: 'atw-wf-stage-meta' },
                  gateBadge(tr, stage.gate, 'gate'),
                  h('span', { key: 'role' }, stage.role),
                  stage.readOnly ? badge(tr('wf.readOnly'), 'idle', 'ro') : null,
                  counts !== null && total > 0 ? h('span', { key: 'done', className: 'atw-wf-stage-done' }, tr('wf.stageDone', { done, total })) : null,
                ),
              )
            }),
          ),
        )
      })
      return h('div', { key: keyPrefix, className: 'atw-wf-pipe' }, parts)
    }

    function renderRunWorkflow(view, raw) {
      const tr = view.tr
      const stages = workflowStages(raw.stages)
      const parents = (Array.isArray(raw.parents) ? raw.parents : []).filter(isRecord)
      const out = [
        h('div', { key: 'name', className: 'atw-wf-card-head' }, str(raw.name), badge(tr('wf.source.' + (raw.source === 'project' ? 'project' : 'config')), 'idle', 'src')),
      ]
      if (str(raw.description) !== '') out.push(h('div', { key: 'desc', className: 'atw-muted' }, str(raw.description)))
      out.push(renderPipeline(tr, stages, 'run-pipe'))
      if (parents.length > 0) {
        out.push(h('div', { key: 'psub', className: 'atw-wf-sub' }, tr('wf.parents')))
        out.push(
          h(
            'div',
            { key: 'rows', className: 'atw-wf-rows' },
            parents.map((parent) => {
              const cells = isRecord(parent.stages) ? parent.stages : {}
              return h(
                'div',
                { key: str(parent.id), className: 'atw-wf-row', 'data-parent': str(parent.id) },
                h('span', { className: 'atw-wf-row-name', title: str(parent.subject) }, str(parent.id) + (str(parent.subject) !== '' ? ' · ' + str(parent.subject) : '')),
                h(
                  'span',
                  { className: 'atw-wf-cells' },
                  stages.map((stage) => {
                    const cell = isRecord(cells[stage.id]) ? cells[stage.id] : null
                    const status = cell === null ? 'pending' : normalizeStatus(cell.status)
                    return h('span', {
                      key: stage.id,
                      className: 'atw-wf-cell atw-wf-cell--' + (cell === null ? 'none' : statusTone(status)),
                      'data-status': cell === null ? 'none' : status,
                      title: stage.title + ' · ' + statusLabel(tr, status) + (cell !== null && str(cell.owner) !== '' ? ' · ' + str(cell.owner) : ''),
                    })
                  }),
                ),
                h('span', { className: 'atw-meta' }, tr('wf.parentDone', { done: Number(parent.done) || 0, total: stages.length })),
              )
            }),
          ),
        )
        if (raw.truncated === true) out.push(h('div', { key: 'trunc', className: 'atw-muted' }, tr('wf.truncated', { n: parents.length })))
      }
      return out
    }

    function presetChips(tr, preset) {
      const settings = isRecord(preset.settings) ? preset.settings : {}
      const chips = []
      if (Number.isInteger(settings.maxReviewRounds)) chips.push(badge(tr('wf.preset.rounds', { n: settings.maxReviewRounds }), 'idle', 'rounds'))
      if (str(settings.defaultReviewDepth) !== '') chips.push(badge(tr('wf.preset.depth', { depth: str(settings.defaultReviewDepth) }), 'idle', 'depth'))
      if (str(settings.thinkingDefaultBias) !== '') chips.push(badge(tr('wf.preset.bias', { bias: str(settings.thinkingDefaultBias) }), 'idle', 'bias'))
      if (settings.strictReviewRubric === true) chips.push(badge(tr('wf.preset.strict'), 'warn', 'strict'))
      if (settings.fastPath === true) chips.push(badge(tr('wf.preset.fastPath'), 'success', 'fast'))
      const defaults = isRecord(preset.itemDefaults) ? preset.itemDefaults : {}
      if (str(defaults.complexity) !== '') chips.push(badge(tr('wf.preset.complexity', { value: str(defaults.complexity) }), 'idle', 'complexity'))
      if (str(defaults.reviewDepth) !== '') chips.push(badge(tr('wf.preset.itemDepth', { depth: str(defaults.reviewDepth) }), 'idle', 'itemDepth'))
      return chips
    }

    /** @returns the catalogue source key used for badges (`project` | `config` | `builtin`). */
    function workflowSourceKey(source) {
      return source === 'project' || source === 'builtin' ? source : 'config'
    }

    // ---------------------------------------------------------------------
    // Workflow editor (docs/44 W4, ADR-036): create, copy, edit and delete
    // project templates. Only template fields are editable (never hooks or
    // verify commands); the Host validates again and writes atomically.
    // ---------------------------------------------------------------------

    const WORKFLOW_GATES = ['peer-review', 'host-verify', 'human', 'none']
    const WORKFLOW_DEPTHS = ['auto', 'light', 'standard', 'deep']
    const WORKFLOW_MAX_STAGES = 8
    const WORKFLOW_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
    const WORKFLOW_COMPLEXITIES = ['trivial', 'normal', 'complex']
    const WORKFLOW_BIASES = ['low', 'high']
    /** Monotonic key so stage rows keep their identity while ids are edited. */
    let workflowStageSeq = 0

    function draftStage(raw) {
      workflowStageSeq += 1
      const source = isRecord(raw) ? raw : {}
      const stage = {}
      for (const key of Object.keys(source)) stage[key] = source[key]
      stage._key = 'st' + workflowStageSeq
      return stage
    }

    /** @returns an editor draft from a catalogue entry (or a blank one). */
    function makeWorkflowDraft(mode, entry) {
      const doc = entry && isRecord(entry.document) ? entry.document : null
      const stages = doc !== null && Array.isArray(doc.stages) ? doc.stages.filter(isRecord).map(draftStage) : [draftStage({ id: 'implement', title: 'Implement', gate: 'peer-review' })]
      const baseName = entry ? str(entry.name) : ''
      const settings = doc !== null && isRecord(doc.settings) ? Object.assign({}, doc.settings) : null
      // The fast path is reserved to the built-in template (ADR-043): a copy drops it.
      const fastPathDropped = settings !== null && Object.prototype.hasOwnProperty.call(settings, 'fastPath')
      if (fastPathDropped) delete settings.fastPath
      return {
        mode,
        name: mode === 'copy' ? (baseName + '-copy').slice(0, 40) : baseName,
        hash: mode === 'edit' && entry && typeof entry.hash === 'string' ? entry.hash : null,
        description: doc !== null ? str(doc.description) : '',
        settings: settings !== null && Object.keys(settings).length > 0 ? settings : null,
        itemDefaults: doc !== null && isRecord(doc.item_defaults) && Object.keys(doc.item_defaults).length > 0 ? Object.assign({}, doc.item_defaults) : null,
        fastPathDropped,
        stages,
      }
    }

    /** @returns a copy of an optional record with one key set (or removed when `value` is undefined); null when empty. */
    function patchRecord(record, key, value) {
      const next = Object.assign({}, isRecord(record) ? record : {})
      if (value === undefined) delete next[key]
      else next[key] = value
      return Object.keys(next).length > 0 ? next : null
    }

    /** @returns the stage dependencies as the Host will read them. */
    function draftDeps(stages) {
      return stages.map((stage, index) => (Array.isArray(stage.depends_on) ? stage.depends_on.map((dep) => str(dep)) : index === 0 ? [] : [str(stages[index - 1].id)]))
    }

    /** Live validation mirroring the Host's rules; the Host validates again on save. */
    function workflowDraftProblems(tr, draft) {
      const problems = []
      if (draft.mode !== 'edit' && (!WORKFLOW_NAME_RE.test(draft.name) || draft.name.length > 40)) problems.push(tr('wf.ed.err.name'))
      const stages = draft.stages
      if (stages.length > WORKFLOW_MAX_STAGES) problems.push(tr('wf.ed.err.count', { n: WORKFLOW_MAX_STAGES }))
      if (stages.length === 0 && draft.settings === null && draft.itemDefaults === null) problems.push(tr('wf.ed.err.empty'))
      const rounds = isRecord(draft.settings) ? draft.settings.maxReviewRounds : undefined
      if (rounds !== undefined && !(Number.isInteger(rounds) && rounds >= 1 && rounds <= 10)) problems.push(tr('wf.ed.err.rounds'))
      const ids = stages.map((stage) => str(stage.id))
      const seen = {}
      ids.forEach((id, index) => {
        if (!WORKFLOW_NAME_RE.test(id) || id.length > 16) problems.push(tr('wf.ed.err.id', { id }))
        else if (seen[id]) problems.push(tr('wf.ed.err.dup', { id }))
        seen[id] = true
        const role = str(stages[index].role)
        if (role !== '' && !WORKFLOW_NAME_RE.test(role)) problems.push(tr('wf.ed.err.role', { id }))
      })
      const deps = draftDeps(stages)
      deps.forEach((list, index) => {
        for (const dep of list) {
          if (dep === ids[index]) problems.push(tr('wf.ed.err.self', { id: ids[index] }))
          else if (!seen[dep]) problems.push(tr('wf.ed.err.dep', { id: ids[index], dep }))
        }
      })
      if (workflowOrder(ids, deps) === null) problems.push(tr('wf.ed.err.cycle'))
      return problems
    }

    /** @returns stage indexes in dependency order, or null on a cycle. */
    function workflowOrder(ids, deps) {
      const index = {}
      ids.forEach((id, position) => {
        index[id] = position
      })
      const mark = {}
      const out = []
      const visit = (position) => {
        if (mark[position] === 2) return true
        if (mark[position] === 1) return false
        mark[position] = 1
        for (const dep of deps[position]) if (Object.prototype.hasOwnProperty.call(index, dep) && !visit(index[dep])) return false
        mark[position] = 2
        out.push(position)
        return true
      }
      for (let position = 0; position < ids.length; position += 1) if (!visit(position)) return null
      return out
    }

    /** @returns the template body sent to the Host (editor-only keys removed). */
    function draftDocument(draft) {
      const doc = {}
      if (draft.description.trim() !== '') doc.description = draft.description.trim()
      if (draft.settings !== null) doc.settings = draft.settings
      if (draft.itemDefaults !== null) doc.item_defaults = draft.itemDefaults
      doc.stages = draft.stages.map((stage) => {
        const out = {}
        for (const key of Object.keys(stage)) if (key !== '_key' && stage[key] !== '' && stage[key] !== false) out[key] = stage[key]
        return out
      })
      return doc
    }

    function editorField(label, control, key) {
      return h('label', { key, className: 'atw-wf-field' }, label, control)
    }

    function textInput(value, onChange, extra) {
      const props = { className: 'atw-wf-input', type: 'text', value, onChange: (event) => onChange(event && event.target ? str(event.target.value) : '') }
      if (extra) for (const key of Object.keys(extra)) props[key] = extra[key]
      return h('input', props)
    }

    function selectInput(value, options, labelOf, onChange) {
      return h(
        'select',
        { className: 'atw-wf-input', value, onChange: (event) => onChange(event && event.target ? str(event.target.value) : value) },
        options.map((option) => h('option', { key: option, value: option }, labelOf(option))),
      )
    }

    function checkInput(checked, label, onChange, key) {
      return h(
        'label',
        { key, className: 'atw-wf-check' },
        h('input', { type: 'checkbox', checked, onChange: (event) => onChange(Boolean(event && event.target && event.target.checked)) }),
        label,
      )
    }

    function renderStageEditor(view, draft, stage, index) {
      const tr = view.tr
      const update = (patch) =>
        view.actions.updateWorkflowDraft((current) => ({
          ...current,
          stages: current.stages.map((entry) => {
            if (entry._key !== stage._key) return entry
            const next = { ...entry }
            for (const key of Object.keys(patch)) {
              if (patch[key] === undefined) delete next[key]
              else next[key] = patch[key]
            }
            return next
          }),
        }))
      const move = (delta) =>
        view.actions.updateWorkflowDraft((current) => {
          const stages = current.stages.slice()
          const from = stages.findIndex((entry) => entry._key === stage._key)
          const to = from + delta
          if (from < 0 || to < 0 || to >= stages.length) return current
          const moved = stages.splice(from, 1)[0]
          stages.splice(to, 0, moved)
          return { ...current, stages }
        })
      const remove = () => view.actions.updateWorkflowDraft((current) => ({ ...current, stages: current.stages.filter((entry) => entry._key !== stage._key) }))
      const custom = Array.isArray(stage.depends_on)
      const others = draft.stages.filter((entry) => entry._key !== stage._key).map((entry) => str(entry.id)).filter((id) => id !== '')
      const deps = custom ? stage.depends_on.map((dep) => str(dep)) : []
      return h(
        'div',
        { key: stage._key, className: 'atw-wf-stage-edit', 'data-stage-index': index },
        h(
          'div',
          { className: 'atw-wf-actions' },
          h('span', { className: 'atw-wf-sub' }, String(index + 1) + '. ' + (str(stage.title) || str(stage.id) || '—')),
          h('button', { key: 'up', className: 'atw-btn atw-btn--ghost', type: 'button', disabled: index === 0, onClick: () => move(-1) }, tr('wf.ed.up')),
          h('button', { key: 'down', className: 'atw-btn atw-btn--ghost', type: 'button', disabled: index === draft.stages.length - 1, onClick: () => move(1) }, tr('wf.ed.down')),
          h('button', { key: 'remove', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: remove }, tr('wf.ed.remove')),
        ),
        h(
          'div',
          { className: 'atw-wf-stage-grid' },
          editorField(tr('wf.ed.id'), textInput(str(stage.id), (value) => update({ id: value }), { maxLength: 16, 'data-field': 'id' }), 'id'),
          editorField(tr('wf.ed.stageTitle'), textInput(str(stage.title), (value) => update({ title: value }), { maxLength: 60, 'data-field': 'title' }), 'title'),
          editorField(tr('wf.ed.role'), textInput(str(stage.role), (value) => update({ role: value }), { maxLength: 40, placeholder: 'implementer', 'data-field': 'role' }), 'role'),
          editorField(tr('wf.ed.gate'), selectInput(str(stage.gate, 'peer-review'), WORKFLOW_GATES, (gate) => tr('wf.gate.' + gate), (value) => update({ gate: value })), 'gate'),
          editorField(tr('wf.ed.depth'), selectInput(str(stage.review_depth, 'auto'), WORKFLOW_DEPTHS, (depth) => depth, (value) => update({ review_depth: value === 'auto' ? undefined : value })), 'depth'),
        ),
        checkInput(stage.read_only === true, tr('wf.ed.readOnly'), (checked) => update({ read_only: checked ? true : undefined }), 'ro'),
        checkInput(custom, tr('wf.ed.customDeps'), (checked) => update({ depends_on: checked ? (index === 0 ? [] : [str(draft.stages[index - 1].id)]) : undefined }), 'custom'),
        custom
          ? h(
              'div',
              { key: 'deps', className: 'atw-wf-deps' },
              others.map((id) =>
                checkInput(deps.indexOf(id) !== -1, id, (checked) => update({ depends_on: checked ? deps.concat([id]) : deps.filter((dep) => dep !== id) }), 'dep-' + id),
              ),
            )
          : null,
        editorField(
          tr('wf.ed.instructions'),
          h('textarea', {
            className: 'atw-wf-input atw-wf-textarea',
            value: str(stage.instructions),
            maxLength: 1000,
            onChange: (event) => update({ instructions: event && event.target ? str(event.target.value) : '' }),
          }),
          'instructions',
        ),
      )
    }

    /** @returns the run settings and item defaults controls (a settings-only template is just these). */
    function renderSettingsEditor(view, draft) {
      const tr = view.tr
      const settings = isRecord(draft.settings) ? draft.settings : {}
      const defaults = isRecord(draft.itemDefaults) ? draft.itemDefaults : {}
      const setSetting = (key, value) => view.actions.updateWorkflowDraft((current) => ({ ...current, settings: patchRecord(current.settings, key, value) }))
      const setDefault = (key, value) => view.actions.updateWorkflowDraft((current) => ({ ...current, itemDefaults: patchRecord(current.itemDefaults, key, value) }))
      const inherit = tr('wf.ed.inherit')
      const choose = (value, options, onChange) => selectInput(str(value), [''].concat(options), (option) => (option === '' ? inherit : option), (next) => onChange(next === '' ? undefined : next))
      const flag = (key) => {
        const value = settings[key]
        return choose(value === true ? 'on' : value === false ? 'off' : '', ['on', 'off'], (next) => setSetting(key, next === undefined ? undefined : next === 'on'))
      }
      const rounds = settings.maxReviewRounds
      return h(
        'div',
        { key: 'settings', className: 'atw-wf-settings-edit' },
        h('div', { key: 'ssub', className: 'atw-wf-sub' }, tr('wf.ed.settings')),
        draft.fastPathDropped === true ? h('div', { key: 'fast', className: 'atw-muted' }, tr('wf.ed.fastPathDropped')) : null,
        h(
          'div',
          { key: 'sgrid', className: 'atw-wf-stage-grid' },
          editorField(
            tr('wf.ed.rounds'),
            textInput(rounds === undefined ? '' : String(rounds), (value) => setSetting('maxReviewRounds', value.trim() === '' ? undefined : Number(value.trim())), { maxLength: 2, placeholder: inherit, 'data-field': 'maxReviewRounds' }),
            'rounds',
          ),
          editorField(tr('wf.ed.defaultDepth'), choose(settings.defaultReviewDepth, WORKFLOW_DEPTHS, (value) => setSetting('defaultReviewDepth', value)), 'depth'),
          editorField(tr('wf.ed.bias'), choose(settings.thinkingDefaultBias, WORKFLOW_BIASES, (value) => setSetting('thinkingDefaultBias', value)), 'bias'),
          editorField(tr('wf.ed.strict'), flag('strictReviewRubric'), 'strict'),
          editorField(tr('wf.ed.parallel'), flag('parallelReviews'), 'parallel'),
        ),
        h('div', { key: 'dsub', className: 'atw-wf-sub' }, tr('wf.ed.itemDefaults')),
        h(
          'div',
          { key: 'dgrid', className: 'atw-wf-stage-grid' },
          editorField(tr('wf.ed.complexity'), choose(defaults.complexity, WORKFLOW_COMPLEXITIES, (value) => setDefault('complexity', value)), 'complexity'),
          editorField(tr('wf.ed.itemDepth'), choose(defaults.review_depth, WORKFLOW_DEPTHS, (value) => setDefault('review_depth', value)), 'itemDepth'),
        ),
      )
    }

    function renderWorkflowEditor(view) {
      const tr = view.tr
      const draft = view.workflowDraft
      const problems = workflowDraftProblems(tr, draft)
      const saving = view.workflowSaveState !== null && view.workflowSaveState.busy === true
      const title = draft.mode === 'edit' ? tr('wf.ed.titleEdit', { name: draft.name }) : draft.mode === 'copy' ? tr('wf.ed.titleCopy') : tr('wf.ed.titleNew')
      const out = [
        h('div', { key: 'head', className: 'atw-wf-card-head' }, title),
        h('div', { key: 'nocmd', className: 'atw-muted' }, tr('wf.ed.noCommands')),
      ]
      if (draft.mode !== 'edit') {
        out.push(editorField(tr('wf.ed.name'), textInput(draft.name, (value) => view.actions.updateWorkflowDraft((current) => ({ ...current, name: value })), { maxLength: 40, 'data-field': 'name' }), 'name'))
      }
      out.push(
        editorField(
          tr('wf.ed.description'),
          h('textarea', {
            className: 'atw-wf-input atw-wf-textarea',
            value: draft.description,
            maxLength: 400,
            onChange: (event) => view.actions.updateWorkflowDraft((current) => ({ ...current, description: event && event.target ? str(event.target.value) : '' })),
          }),
          'description',
        ),
      )
      out.push(renderSettingsEditor(view, draft))
      out.push(h('div', { key: 'stsub', className: 'atw-wf-sub' }, tr('wf.ed.stages', { n: WORKFLOW_MAX_STAGES })))
      draft.stages.forEach((stage, index) => out.push(renderStageEditor(view, draft, stage, index)))
      out.push(
        h(
          'div',
          { key: 'add', className: 'atw-wf-actions' },
          h(
            'button',
            {
              className: 'atw-btn atw-btn--ghost',
              type: 'button',
              disabled: draft.stages.length >= WORKFLOW_MAX_STAGES,
              onClick: () => view.actions.updateWorkflowDraft((current) => ({ ...current, stages: current.stages.concat([draftStage({ id: 'stage-' + (current.stages.length + 1), gate: 'peer-review' })]) })),
            },
            tr('wf.ed.addStage'),
          ),
        ),
      )
      if (problems.length > 0) {
        out.push(h('ul', { key: 'problems', className: 'atw-wf-problems' }, problems.map((problem, index) => h('li', { key: index }, problem))))
      } else if (draft.stages.length === 0) {
        out.push(h('div', { key: 'psub', className: 'atw-wf-sub' }, tr('wf.ed.preview')))
        out.push(h('div', { key: 'ponly', className: 'atw-muted atw-wf-settings-only' }, tr('wf.ed.settingsOnlyPreview')))
      } else {
        const ids = draft.stages.map((stage) => str(stage.id))
        const deps = draftDeps(draft.stages)
        const order = workflowOrder(ids, deps) || []
        const preview = order.map((position) => ({ id: ids[position], title: str(draft.stages[position].title, ids[position]), role: str(draft.stages[position].role, 'implementer'), gate: str(draft.stages[position].gate, 'peer-review'), dependsOn: deps[position], readOnly: draft.stages[position].read_only === true, counts: null }))
        out.push(h('div', { key: 'psub', className: 'atw-wf-sub' }, tr('wf.ed.preview')))
        out.push(renderPipeline(tr, preview, 'draft-pipe'))
      }
      const saveState = view.workflowSaveState
      if (saveState !== null && saveState.busy !== true) {
        const message = saveState.conflict === true ? tr('wf.ed.conflict') : tr('wf.ed.failed', { error: str(saveState.error) })
        out.push(h('div', { key: 'saveerr', className: 'atw-wf-save-error atw-muted' }, message))
        const errors = Array.isArray(saveState.errors) ? saveState.errors : []
        if (errors.length > 0) out.push(h('ul', { key: 'hosterrs', className: 'atw-wf-errors' }, errors.map((entry, index) => h('li', { key: index }, str(entry)))))
      }
      out.push(
        h(
          'div',
          { key: 'actions', className: 'atw-wf-actions' },
          h('button', { key: 'save', className: 'atw-btn atw-btn--primary', type: 'button', disabled: problems.length > 0 || saving, onClick: view.actions.saveWorkflowDraft }, saving ? tr('wf.ed.saving') : tr('wf.ed.save')),
          h('button', { key: 'cancel', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: view.actions.cancelWorkflowDraft }, tr('wf.ed.cancel')),
        ),
      )
      return h('div', { key: 'editor', className: 'atw-wf-editor' }, out)
    }

    /** @returns the edit/copy/delete controls for one catalogue entry. */
    function templateControls(view, template) {
      const tr = view.tr
      const name = str(template.name)
      const project = template.source === 'project' && typeof template.hash === 'string'
      const hasDoc = isRecord(template.document)
      if (view.workflowDeleteArm === name && project) {
        return h(
          'div',
          { key: 'ctl', className: 'atw-wf-actions' },
          h('span', { key: 'hint', className: 'atw-muted' }, tr('wf.ed.deleteHint', { path: str(template.path) })),
          h('button', { key: 'confirm', className: 'atw-btn atw-btn--danger', type: 'button', onClick: () => view.actions.deleteWorkflowTemplate(template) }, tr('wf.ed.deleteConfirm', { name })),
          h('button', { key: 'cancel', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: () => view.actions.armWorkflowDelete(null) }, tr('wf.ed.cancel')),
        )
      }
      return h(
        'div',
        { key: 'ctl', className: 'atw-wf-actions' },
        project && hasDoc ? h('button', { key: 'edit', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: () => view.actions.openWorkflowDraft('edit', template) }, tr('wf.ed.edit')) : null,
        hasDoc ? h('button', { key: 'copy', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: () => view.actions.openWorkflowDraft('copy', template) }, tr('wf.ed.copy')) : null,
        project ? h('button', { key: 'delete', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: () => view.actions.armWorkflowDelete(name) }, tr('wf.ed.delete')) : null,
      )
    }

    function renderWorkflowLibrary(view) {
      const tr = view.tr
      const lib = view.workflowLibrary
      const out = [
        h(
          'div',
          { key: 'head', className: 'atw-wf-card-head' },
          tr('wf.library'),
          h('button', { key: 'reload', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: view.actions.reloadWorkflowLibrary }, tr('wf.libraryReload')),
        ),
        h('div', { key: 'hint', className: 'atw-muted' }, tr('wf.libraryHint')),
      ]
      if (view.workflowLibraryError !== null) out.push(h('div', { key: 'err', className: 'atw-wf-error atw-muted' }, tr('wf.loadError', { error: view.workflowLibraryError })))
      if (lib === null) {
        if (view.workflowLibraryError === null) out.push(h('div', { key: 'loading', className: 'atw-muted' }, tr('wf.loading')))
        return h('div', { key: 'lib', className: 'atw-wf-lib' }, out)
      }
      if (lib.enabled !== true) out.push(h('div', { key: 'off', className: 'atw-wf-disabled atw-muted' }, tr('wf.disabled')))
      const editable = lib.editable === true
      if (editable && view.workflowDraft !== null) {
        out.push(renderWorkflowEditor(view))
        return h('div', { key: 'lib', className: 'atw-wf-lib' }, out)
      }
      if (editable) {
        out.push(
          h(
            'div',
            { key: 'new', className: 'atw-wf-actions' },
            h('button', { className: 'atw-btn', type: 'button', onClick: () => view.actions.openWorkflowDraft('create', null) }, tr('wf.ed.new')),
          ),
        )
        const saveState = view.workflowSaveState
        if (saveState !== null && saveState.busy !== true) out.push(h('div', { key: 'delerr', className: 'atw-wf-save-error atw-muted' }, saveState.conflict === true ? tr('wf.ed.conflict') : tr('wf.ed.failed', { error: str(saveState.error) })))
      } else {
        out.push(h('div', { key: 'ro', className: 'atw-wf-readonly atw-muted' }, tr('wf.ed.readOnlyNote')))
      }
      out.push(h('div', { key: 'tsub', className: 'atw-wf-sub' }, tr('wf.templates')))
      const templates = (Array.isArray(lib.templates) ? lib.templates : []).filter(isRecord)
      if (templates.length === 0) out.push(h('div', { key: 'none', className: 'atw-muted' }, tr('wf.noTemplates')))
      for (const template of templates) {
        const name = str(template.name)
        const valid = template.valid === true
        const errors = Array.isArray(template.errors) ? template.errors.map((entry) => str(entry)).filter((entry) => entry !== '') : []
        out.push(
          h(
            'div',
            { key: 'tpl-' + str(template.source) + '-' + name, className: 'atw-wf-card atw-wf-template', 'data-template': name },
            h(
              'div',
              { className: 'atw-wf-card-head' },
              name,
              badge(tr('wf.source.' + workflowSourceKey(template.source)), template.source === 'builtin' ? 'success' : 'idle', 'src'),
              valid ? null : badge(tr('wf.invalid'), 'error', 'invalid'),
              valid ? presetChips(tr, template) : null,
            ),
            str(template.description) !== '' ? h('div', { key: 'desc', className: 'atw-muted' }, str(template.description)) : null,
            !valid
              ? h('ul', { key: 'errs', className: 'atw-wf-errors' }, errors.map((entry, index) => h('li', { key: index }, entry)))
              : Array.isArray(template.stages) && template.stages.length === 0
                ? h('div', { key: 'only', className: 'atw-muted atw-wf-settings-only' }, tr('wf.settingsOnly'))
                : renderPipeline(tr, workflowStages(template.stages), 'pipe-' + name),
            editable ? templateControls(view, template) : null,
          ),
        )
      }
      const shadowed = Array.isArray(lib.shadowed) ? lib.shadowed.map((entry) => str(entry)).filter((entry) => entry !== '') : []
      if (shadowed.length > 0) out.push(h('div', { key: 'shadow', className: 'atw-muted' }, tr('wf.shadowed', { names: shadowed.join(', ') })))
      const shadowedBuiltin = Array.isArray(lib.shadowedBuiltin) ? lib.shadowedBuiltin.map((entry) => str(entry)).filter((entry) => entry !== '') : []
      if (shadowedBuiltin.length > 0) out.push(h('div', { key: 'shadowb', className: 'atw-muted' }, tr('wf.shadowedBuiltin', { names: shadowedBuiltin.join(', ') })))
      return h('div', { key: 'lib', className: 'atw-wf-lib' }, out)
    }

    /** @returns the workflow panel: always rendered, with the library behind a toggle. */
    function renderWorkflowPanel(view, run) {
      const tr = view.tr
      const raw = isRecord(run) && isRecord(run.workflow) ? run.workflow : null
      const body = raw === null ? [h('div', { key: 'none', className: 'atw-muted atw-wf-none' }, tr('wf.none'))] : renderRunWorkflow(view, raw)
      body.push(
        h(
          'div',
          { key: 'actions', className: 'atw-wf-actions' },
          h(
            'button',
            { className: 'atw-btn atw-btn--ghost' + (view.workflowLibraryOpen ? ' atw-btn--active' : ''), type: 'button', onClick: view.actions.toggleWorkflowLibrary },
            view.workflowLibraryOpen ? tr('wf.libraryClose') : tr('wf.libraryOpen'),
          ),
        ),
      )
      if (view.workflowLibraryOpen) body.push(renderWorkflowLibrary(view))
      return h(
        'section',
        { className: 'atw-panel atw-wf' },
        panelHead(tr('wf.title'), raw === null ? null : tr('wf.run', { name: str(raw.name), source: tr('wf.source.' + (raw.source === 'project' ? 'project' : 'config')) })),
        h('div', { className: 'atw-panel-body atw-wf-body' }, body),
      )
    }

    // ---------------------------------------------------------------------
    // Cross-run history (docs/44 B3, ADR-037): read-only, fetched on open
    // ---------------------------------------------------------------------

    /** Metrics the trend can plot: value getter, formatter, and whether lower is better. */
    const HISTORY_METRICS = [
      { key: 'wallMs', value: (entry) => finiteOrNull(entry.wallMs), format: formatDurationMs, lower: true },
      { key: 'tokens', value: (entry) => (isRecord(entry.tokens) ? finiteOrNull(entry.tokens.total) : null), format: histCount, lower: true },
      { key: 'reworkRounds', value: (entry) => finiteOrNull(entry.reworkRounds), format: histCount, lower: true },
      { key: 'firstPassApproveRate', value: (entry) => finiteOrNull(entry.firstPassApproveRate), format: histRatio, lower: false },
    ]

    function finiteOrNull(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : null
    }

    function histCount(value) {
      return value === null ? '-' : value >= 10000 ? String(Math.round(value / 100) / 10) + 'k' : String(Math.round(value))
    }

    function histRatio(value) {
      return value === null ? '-' : String(Math.round(value * 100)) + '%'
    }

    /** @returns the identity of one history line (same as the server's duplicate key). */
    function historyKey(entry) {
      return str(entry.source) + '|' + str(entry.label) + '|' + str(entry.runId)
    }

    function historyEntries(history) {
      const list = isRecord(history) && Array.isArray(history.entries) ? history.entries : []
      return list.filter((entry) => isRecord(entry) && str(entry.runId) !== '')
    }

    function historyDate(entry) {
      const at = Date.parse(str(entry.endedAt) || str(entry.startedAt))
      if (!Number.isFinite(at)) return '-'
      const d = new Date(at)
      const pad = (n) => (n < 10 ? '0' + String(n) : String(n))
      return String(d.getFullYear()) + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    }

    function historySourceBadge(tr, entry) {
      return entry.source === 'import' ? badge(tr('hist.source.import', { label: str(entry.label, '?') }), 'warn', 'src') : badge(tr('hist.source.live'), 'idle', 'src')
    }

    function historyOutcomeBadge(tr, entry) {
      const outcome = entry.outcome === 'finalized' || entry.outcome === 'aborted' ? entry.outcome : 'unfinished'
      return badge(tr('hist.outcome.' + outcome), outcome === 'finalized' ? 'success' : outcome === 'aborted' ? 'warn' : 'idle', 'outcome')
    }

    function historyTokensText(tr, entry) {
      const tokens = isRecord(entry.tokens) ? entry.tokens : {}
      const text = histCount(finiteOrNull(tokens.total))
      return tokens.complete === false ? text + ' (' + tr('hist.incomplete') + ')' : text
    }

    function renderHistoryTrend(view, shown) {
      const tr = view.tr
      const metric = HISTORY_METRICS.find((entry) => entry.key === view.historyMetric) || HISTORY_METRICS[0]
      const values = shown.map((entry) => metric.value(entry))
      const max = values.reduce((top, value) => (value !== null && value > top ? value : top), 0)
      const picks = view.historyPicks
      const bars = shown.map((entry, index) => {
        const value = values[index]
        const key = historyKey(entry)
        const picked = picks.indexOf(key) >= 0
        const cls =
          'atw-hist-bar' + (value === null ? ' atw-hist-bar--empty' : entry.source === 'import' ? ' atw-hist-bar--import' : '') + (picked ? ' atw-hist-bar--picked' : '')
        const height = value === null || max <= 0 ? null : String(Math.max(2, Math.round((value / max) * 100))) + '%'
        const title = historyDate(entry) + ' · ' + str(entry.runId) + ' · ' + tr('hist.metric.' + metric.key) + ': ' + (value === null ? tr('hist.noValue') : metric.format(value))
        return h(
          'button',
          { key: key, className: 'atw-hist-col', type: 'button', title: title, 'data-run': str(entry.runId), onClick: () => view.actions.toggleHistoryPick(key) },
          h('span', { className: cls, style: height === null ? undefined : { height: height } }),
        )
      })
      return h(
        'div',
        { key: 'trend' },
        h(
          'div',
          { key: 'metrics', className: 'atw-hist-metrics' },
          HISTORY_METRICS.map((entry) =>
            h(
              'button',
              {
                key: entry.key,
                className: 'atw-btn atw-btn--ghost' + (entry.key === metric.key ? ' atw-btn--active' : ''),
                type: 'button',
                'data-metric': entry.key,
                onClick: () => view.actions.setHistoryMetric(entry.key),
              },
              tr('hist.metric.' + entry.key),
            ),
          ),
        ),
        h('div', { key: 'cap', className: 'atw-muted' }, tr('hist.trend', { n: shown.length })),
        h('div', { key: 'chart', className: 'atw-hist-chart' }, bars),
      )
    }

    /** Rows of the two-run comparison: label, value getter, formatter, lower-is-better (null: no tone). */
    function historyCompareRows(tr) {
      const phase = (name) => ({
        label: tr('hist.metric.phase', { phase: tr('eff.phase.' + name) }),
        value: (entry) => (isRecord(entry.phases) ? finiteOrNull(entry.phases[name]) : null),
        format: formatDurationMs,
        lower: true,
      })
      return [
        { label: tr('hist.metric.wallMs'), value: (entry) => finiteOrNull(entry.wallMs), format: formatDurationMs, lower: true },
        { label: tr('hist.metric.criticalPathMs'), value: (entry) => finiteOrNull(entry.criticalPathMs), format: formatDurationMs, lower: true },
        phase('plan'),
        phase('wait'),
        phase('implement'),
        phase('review'),
        phase('rework'),
        phase('finalize'),
        { label: tr('hist.metric.tokens'), value: (entry) => (isRecord(entry.tokens) ? finiteOrNull(entry.tokens.total) : null), format: histCount, lower: true, tokens: true },
        { label: tr('hist.metric.modelCalls'), value: (entry) => (isRecord(entry.modelCalls) ? finiteOrNull(entry.modelCalls.total) : null), format: histCount, lower: true },
        { label: tr('hist.metric.leadCalls'), value: (entry) => (isRecord(entry.modelCalls) ? finiteOrNull(entry.modelCalls.lead) : null), format: histCount, lower: true },
        { label: tr('hist.metric.reworkRounds'), value: (entry) => finiteOrNull(entry.reworkRounds), format: histCount, lower: true },
        { label: tr('hist.metric.firstPassApproveRate'), value: (entry) => finiteOrNull(entry.firstPassApproveRate), format: histRatio, lower: false },
        { label: tr('hist.metric.stallNudges'), value: (entry) => finiteOrNull(entry.stallNudges), format: histCount, lower: true },
      ]
    }

    function renderHistoryCompare(view, a, b) {
      const tr = view.tr
      const cells = [
        h('span', { key: 'h0', className: 'atw-hist-compare-head' }, tr('hist.col.metric')),
        h('span', { key: 'h1', className: 'atw-hist-compare-head' }, historyDate(a)),
        h('span', { key: 'h2', className: 'atw-hist-compare-head' }, historyDate(b)),
        h('span', { key: 'h3', className: 'atw-hist-compare-head' }, tr('hist.col.delta')),
      ]
      // Incomplete token captures under-report (ADR-026): show them, never score them.
      const tokensComparable = !(isRecord(a.tokens) && a.tokens.complete === false) && !(isRecord(b.tokens) && b.tokens.complete === false)
      historyCompareRows(tr).forEach((row, index) => {
        const left = row.value(a)
        const right = row.value(b)
        let delta = '-'
        let tone = ''
        if (left !== null && right !== null && (row.tokens !== true || tokensComparable)) {
          const diff = right - left
          const pct = left !== 0 ? ' (' + (diff >= 0 ? '+' : '') + String(Math.round((diff / Math.abs(left)) * 100)) + '%)' : ''
          delta = (diff > 0 ? '+' : diff < 0 ? '−' : '±') + row.format(Math.abs(diff)) + pct
          if (diff !== 0) tone = (diff < 0) === row.lower ? ' atw-hist-better' : ' atw-hist-worse'
        }
        cells.push(
          h('span', { key: 'l' + index }, row.label),
          h('span', { key: 'a' + index }, row.tokens === true ? historyTokensText(tr, a) : row.format(left)),
          h('span', { key: 'b' + index }, row.tokens === true ? historyTokensText(tr, b) : row.format(right)),
          h('span', { key: 'd' + index, className: 'atw-hist-delta' + tone }, delta),
        )
      })
      const items = (entry) => (isRecord(entry.items) ? String(num(entry.items.approved, 0)) + '/' + String(num(entry.items.total, 0)) : '-')
      cells.push(h('span', { key: 'li' }, tr('hist.metric.items')), h('span', { key: 'ai' }, items(a)), h('span', { key: 'bi' }, items(b)), h('span', { key: 'di' }, '-'))
      return h(
        'div',
        { key: 'compare', className: 'atw-wf-card atw-hist-compare-card' },
        h(
          'div',
          { key: 'head', className: 'atw-wf-card-head' },
          tr('hist.compare', { a: str(a.runId), b: str(b.runId) }),
          h('button', { key: 'clear', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: view.actions.clearHistoryPicks }, tr('hist.compareClear')),
        ),
        tokensComparable ? null : h('div', { key: 'warn', className: 'atw-muted' }, tr('hist.incompleteHint')),
        h('div', { key: 'grid', className: 'atw-hist-compare' }, cells),
      )
    }

    function renderHistoryRow(view, entry) {
      const tr = view.tr
      const key = historyKey(entry)
      const picked = view.historyPicks.indexOf(key) >= 0
      const items = isRecord(entry.items) ? String(num(entry.items.approved, 0)) + '/' + String(num(entry.items.total, 0)) : '-'
      return h(
        'div',
        { key: key, className: 'atw-hist-row' + (picked ? ' atw-hist-row--picked' : ''), 'data-run': str(entry.runId) },
        h(
          'button',
          { key: 'pick', className: 'atw-btn atw-btn--ghost' + (picked ? ' atw-btn--active' : ''), type: 'button', 'aria-pressed': picked, onClick: () => view.actions.toggleHistoryPick(key) },
          picked ? tr('hist.picked') : tr('hist.pick'),
        ),
        h('span', { key: 'date', className: 'atw-hist-nums' }, historyDate(entry)),
        h('span', { key: 'badges' }, historyOutcomeBadge(tr, entry), historySourceBadge(tr, entry), historyGroupKey(entry) === HISTORY_AUTO_GROUP ? null : badge(historyGroupLabel(tr, historyGroupKey(entry)), 'idle', 'grp')),
        h('span', { key: 'goal', className: 'atw-hist-goal', title: str(entry.objective) }, str(entry.objective) || str(entry.runId)),
        h(
          'span',
          { key: 'nums', className: 'atw-hist-nums', title: isRecord(entry.tokens) && entry.tokens.complete === false ? tr('hist.incompleteHint') : undefined },
          formatDurationMs(finiteOrNull(entry.wallMs) ?? Number.NaN) + ' · ' + historyTokensText(tr, entry) + ' tok · ' + items,
        ),
      )
    }

    // ---- Grouping by template (docs/45 W5-b, ADR-044) ----

    /** @returns the group key of one run: its template, else its preset, else auto. */
    function historyGroupKey(entry) {
      const name = str(entry.workflow) || str(entry.preset)
      return name === '' ? HISTORY_AUTO_GROUP : 'tpl:' + name
    }

    function historyGroupLabel(tr, key) {
      return key === HISTORY_AUTO_GROUP ? tr('hist.group.auto') : key.slice(4)
    }

    /** @returns `{ groups: [{ key, entries }], hidden }`, most runs first, at most HISTORY_MAX_GROUPS. */
    function historyGroups(entries) {
      const byKey = {}
      const order = []
      for (const entry of entries) {
        const key = historyGroupKey(entry)
        if (!Object.prototype.hasOwnProperty.call(byKey, key)) {
          byKey[key] = []
          order.push(key)
        }
        byKey[key].push(entry)
      }
      const groups = order.map((key) => ({ key, entries: byKey[key] })).sort((a, b) => b.entries.length - a.entries.length || a.key.localeCompare(b.key))
      return { groups: groups.slice(0, HISTORY_MAX_GROUPS), hidden: Math.max(0, groups.length - HISTORY_MAX_GROUPS) }
    }

    function medianOf(values) {
      if (values.length === 0) return null
      const sorted = values.slice().sort((a, b) => a - b)
      const mid = Math.floor(sorted.length / 2)
      return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
    }

    /**
     * Summarize one group over its finalized runs: per metric median, min, max and sample count.
     * Token totals from incomplete captures are left out (ADR-026).
     */
    function historyGroupStats(entries) {
      const finalized = entries.filter((entry) => entry.outcome === 'finalized')
      const metrics = {}
      for (const metric of HISTORY_METRICS) {
        const pool = metric.key === 'tokens' ? finalized.filter((entry) => !(isRecord(entry.tokens) && entry.tokens.complete === false)) : finalized
        const values = pool.map((entry) => metric.value(entry)).filter((value) => value !== null)
        metrics[metric.key] = { median: medianOf(values), min: values.length > 0 ? Math.min.apply(null, values) : null, max: values.length > 0 ? Math.max.apply(null, values) : null, n: values.length }
      }
      return { runs: entries.length, finalized: finalized.length, metrics }
    }

    function historyStatText(metric, stat) {
      if (stat.median === null) return '-'
      return stat.n > 1 ? metric.format(stat.median) + ' (' + metric.format(stat.min) + '–' + metric.format(stat.max) + ')' : metric.format(stat.median)
    }

    function renderHistoryGroupChips(view, entries, grouping, active) {
      const tr = view.tr
      const chip = (key, label) =>
        h(
          'button',
          { key: key === null ? 'all' : key, className: 'atw-btn atw-btn--ghost' + (active === key ? ' atw-btn--active' : ''), type: 'button', 'data-group': key === null ? '' : key, onClick: () => view.actions.setHistoryGroup(key) },
          label,
        )
      return h(
        'div',
        { key: 'groups-chips' },
        h(
          'div',
          { key: 'chips', className: 'atw-hist-chips' },
          [chip(null, tr('hist.group.all', { n: entries.length }))].concat(grouping.groups.map((group) => chip(group.key, tr('hist.group.chip', { name: historyGroupLabel(tr, group.key), n: group.entries.length })))),
        ),
        grouping.hidden > 0 ? h('div', { key: 'hidden', className: 'atw-muted' }, tr('hist.group.hidden', { n: grouping.hidden, max: HISTORY_MAX_GROUPS })) : null,
      )
    }

    function renderHistoryGroupTable(view, grouping, stats) {
      const tr = view.tr
      const cells = [
        h('span', { key: 'h-name', className: 'atw-hist-compare-head' }, tr('hist.groupCol.name')),
        h('span', { key: 'h-runs', className: 'atw-hist-compare-head' }, tr('hist.groupCol.runs')),
      ]
      for (const metric of HISTORY_METRICS) cells.push(h('span', { key: 'h-' + metric.key, className: 'atw-hist-compare-head' }, tr('hist.metric.' + metric.key)))
      cells.push(h('span', { key: 'h-pick' }, ''))
      for (const group of grouping.groups) {
        const stat = stats[group.key]
        const picked = view.historyGroupPicks.indexOf(group.key) >= 0
        cells.push(
          h('span', { key: group.key + '-name', 'data-group': group.key }, historyGroupLabel(tr, group.key)),
          h('span', { key: group.key + '-runs' }, String(stat.finalized) + '/' + String(stat.runs)),
        )
        for (const metric of HISTORY_METRICS) cells.push(h('span', { key: group.key + '-' + metric.key }, historyStatText(metric, stat.metrics[metric.key])))
        cells.push(
          h(
            'button',
            { key: group.key + '-pick', className: 'atw-btn atw-btn--ghost' + (picked ? ' atw-btn--active' : ''), type: 'button', 'aria-pressed': picked, 'data-group-pick': group.key, onClick: () => view.actions.toggleHistoryGroupPick(group.key) },
            picked ? tr('hist.groupPicked') : tr('hist.groupPick'),
          ),
        )
      }
      return h(
        'div',
        { key: 'groups' },
        h('div', { key: 'gsub', className: 'atw-wf-sub' }, tr('hist.groups')),
        h('div', { key: 'grid', className: 'atw-hist-groups' }, cells),
      )
    }

    function renderHistoryGroupCompare(view, a, b, stats) {
      const tr = view.tr
      const left = stats[a]
      const right = stats[b]
      const cells = [
        h('span', { key: 'h0', className: 'atw-hist-compare-head' }, tr('hist.col.metric')),
        h('span', { key: 'h1', className: 'atw-hist-compare-head' }, historyGroupLabel(tr, a)),
        h('span', { key: 'h2', className: 'atw-hist-compare-head' }, historyGroupLabel(tr, b)),
        h('span', { key: 'h3', className: 'atw-hist-compare-head' }, tr('hist.col.delta')),
      ]
      HISTORY_METRICS.forEach((metric, index) => {
        const l = left.metrics[metric.key]
        const r = right.metrics[metric.key]
        let delta = '-'
        let tone = ''
        if (l.median !== null && r.median !== null) {
          const diff = r.median - l.median
          const pct = l.median !== 0 ? ' (' + (diff >= 0 ? '+' : '') + String(Math.round((diff / Math.abs(l.median)) * 100)) + '%)' : ''
          delta = (diff > 0 ? '+' : diff < 0 ? '−' : '±') + metric.format(Math.abs(diff)) + pct
          if (diff !== 0) tone = (diff < 0) === metric.lower ? ' atw-hist-better' : ' atw-hist-worse'
        }
        const side = (stat) => (metric.key === 'tokens' ? historyStatText(metric, stat) + ' · ' + tr('hist.groupTokensN', { n: stat.n }) : historyStatText(metric, stat))
        cells.push(
          h('span', { key: 'l' + index }, tr('hist.metric.' + metric.key)),
          h('span', { key: 'a' + index }, side(l)),
          h('span', { key: 'b' + index }, side(r)),
          h('span', { key: 'd' + index, className: 'atw-hist-delta' + tone }, delta),
        )
      })
      cells.push(
        h('span', { key: 'lr' }, tr('hist.groupCol.runs')),
        h('span', { key: 'ar' }, String(left.finalized) + '/' + String(left.runs)),
        h('span', { key: 'br' }, String(right.finalized) + '/' + String(right.runs)),
        h('span', { key: 'dr' }, '-'),
      )
      return h(
        'div',
        { key: 'group-compare', className: 'atw-wf-card atw-hist-compare-card atw-hist-group-compare' },
        h(
          'div',
          { key: 'head', className: 'atw-wf-card-head' },
          tr('hist.groupCompare', { a: historyGroupLabel(tr, a), b: historyGroupLabel(tr, b) }),
          h('button', { key: 'clear', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: view.actions.clearHistoryGroupPicks }, tr('hist.compareClear')),
        ),
        h('div', { key: 'grid', className: 'atw-hist-compare' }, cells),
      )
    }

    /** @returns the history panel: always rendered, its content behind a toggle. */
    function renderHistoryPanel(view) {
      const tr = view.tr
      const history = view.history
      const entries = historyEntries(history)
      const body = [
        h(
          'div',
          { key: 'actions', className: 'atw-wf-actions' },
          h(
            'button',
            { className: 'atw-btn atw-btn--ghost' + (view.historyOpen ? ' atw-btn--active' : ''), type: 'button', onClick: view.actions.toggleHistory },
            view.historyOpen ? tr('hist.close') : tr('hist.open'),
          ),
          view.historyOpen ? h('button', { key: 'reload', className: 'atw-btn atw-btn--ghost', type: 'button', onClick: view.actions.reloadHistory }, tr('hist.reload')) : null,
        ),
      ]
      if (view.historyOpen) {
        if (view.historyError !== null) body.push(h('div', { key: 'err', className: 'atw-muted' }, tr('hist.loadError', { error: view.historyError })))
        if (history === null) {
          if (view.historyError === null) body.push(h('div', { key: 'loading', className: 'atw-muted' }, tr('hist.loading')))
        } else {
          if (history.enabled !== true) body.push(h('div', { key: 'off', className: 'atw-muted atw-hist-disabled' }, tr('hist.disabled')))
          if (num(history.skipped, 0) > 0) body.push(h('div', { key: 'skipped', className: 'atw-muted' }, tr('hist.skipped', { n: num(history.skipped, 0) })))
          if (entries.length === 0) {
            body.push(h('div', { key: 'empty', className: 'atw-muted atw-hist-empty' }, tr('hist.empty')))
          } else {
            const grouping = historyGroups(entries)
            const known = grouping.groups.some((group) => group.key === view.historyGroup)
            const active = known ? view.historyGroup : null
            body.push(renderHistoryGroupChips(view, entries, grouping, active))
            if (grouping.groups.length >= 2) {
              const stats = {}
              for (const group of grouping.groups) stats[group.key] = historyGroupStats(group.entries)
              body.push(renderHistoryGroupTable(view, grouping, stats))
              const groupPicks = view.historyGroupPicks.filter((key) => Object.prototype.hasOwnProperty.call(stats, key))
              if (groupPicks.length === 2) body.push(renderHistoryGroupCompare(view, groupPicks[0], groupPicks[1], stats))
              else body.push(h('div', { key: 'gpickhint', className: 'atw-muted' }, tr('hist.groupPickHint')))
              body.push(h('div', { key: 'caveat', className: 'atw-muted atw-hist-caveat' }, tr('hist.groupCaveat')))
            }
            const filtered = active === null ? entries : entries.filter((entry) => historyGroupKey(entry) === active)
            const shown = filtered.slice(-HISTORY_SHOWN)
            body.push(renderHistoryTrend(view, shown))
            const picked = view.historyPicks.map((key) => entries.find((entry) => historyKey(entry) === key)).filter(Boolean)
            if (picked.length === 2) {
              // Older run first, so the change reads "before → after".
              const ordered = picked.slice().sort((left, right) => str(left.startedAt).localeCompare(str(right.startedAt)))
              body.push(renderHistoryCompare(view, ordered[0], ordered[1]))
            } else {
              body.push(h('div', { key: 'pickhint', className: 'atw-muted' }, tr('hist.pickHint')))
            }
            body.push(h('div', { key: 'lsub', className: 'atw-wf-sub' }, tr('hist.list')))
            body.push(h('div', { key: 'list', className: 'atw-hist-list' }, shown.slice().reverse().map((entry) => renderHistoryRow(view, entry))))
          }
        }
      }
      return h(
        'section',
        { className: 'atw-panel atw-hist' },
        panelHead(tr('hist.title'), history === null ? null : tr('hist.hint', { n: num(history.total, entries.length) })),
        h('div', { className: 'atw-panel-body atw-hist-body' }, body),
      )
    }

    function renderBoard(view, snapshot) {
      const tr = view.tr
      const team = normalizeTeam(snapshot)
      const diagnostics = normalizeDiagnostics(snapshot)
      const run = snapshot && typeof snapshot === 'object' && snapshot.run && typeof snapshot.run === 'object' ? snapshot.run : null
      const content = [renderHeader(view, run, team)]
      const offline = renderOfflineStrip(view)
      if (offline !== null) content.push(offline)
      if (run === null) {
        content.push(renderEmptyState(view, team, diagnostics))
        content.push(renderTopologyPanel(view, team, run))
        content.push(h('div', { key: 'wf', className: 'atw-wf-wrap' }, renderWorkflowPanel(view, null)))
        content.push(h('div', { key: 'hist', className: 'atw-hist-wrap' }, renderHistoryPanel(view)))
        if (view.memberName !== null) content.push(renderMemberDrawer(view, team, null))
        if (view.devkitOpen) content.push(renderDevkitDrawer(view, snapshot ? snapshot.devkit : null, []))
        const notes = renderDiagnostics(view, diagnostics)
        if (notes !== null) content.push(notes)
        return h('div', { className: 'atw-scroll' }, content)
      }
      const collaboration = normalizeCollaboration(run)
      const banner = renderPipelineBanner(view, run)
      if (banner !== null) content.push(banner)
      content.push(h('div', { className: 'atw-main' }, renderFlowPanel(view, run, team), renderTopologyPanel(view, team, run)))
      content.push(h('div', { className: 'atw-collab' }, renderChannelPanel(view, run), renderProposalsPanel(view, run)))
      content.push(h('div', { className: 'atw-eff-row-wrap' }, renderEfficiencyPanel(view, run)))
      content.push(h('div', { className: 'atw-wf-wrap' }, renderWorkflowPanel(view, run)))
      content.push(h('div', { className: 'atw-hist-wrap' }, renderHistoryPanel(view)))
      content.push(
        h('div', { className: 'atw-usage-wrap' }, renderUsagePanel(view, run), renderTimingsPanel(view, run), renderReliabilityPanel(view, run), renderRoutingPanel(view, run)),
      )
      content.push(h('div', { className: 'atw-events-row' }, renderEventsPanel(view, run)))
      content.push(h('div', { className: 'atw-lower' }, renderGatePanel(view, run), renderEscalationsPanel(view, run)))
      const notes = renderDiagnostics(view, diagnostics)
      if (notes !== null) content.push(notes)
      const items = normalizeRunItems(run)
      const selected = view.selectedItemId === null ? null : items.find((item) => item.id === view.selectedItemId) || null
      if (selected !== null) content.push(renderDrawer(view, selected, collaboration))
      if (view.memberName !== null) content.push(renderMemberDrawer(view, team, collaboration))
      if (view.devkitOpen) content.push(renderDevkitDrawer(view, snapshot ? snapshot.devkit : null, items))
      return h('div', { className: 'atw-scroll' }, content)
    }

    // ---------------------------------------------------------------------
    // Error boundary: catches a child crash so the slot never renders blank
    // ---------------------------------------------------------------------

    class BoardBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        if (typeof console !== 'undefined' && console !== null && typeof console.error === 'function') {
          console.error('[agent-team-workflow] board render failed', error)
        }
      }

      render() {
        return this.state.failed ? this.props.fallback : this.props.children
      }
    }

    // ---------------------------------------------------------------------
    // The view: polling store lives in component state (docs/09 §4)
    // ---------------------------------------------------------------------

    let markerSequence = 0

    function nextMarkerId() {
      markerSequence += 1
      return 'atw-flow-arrow-' + String(markerSequence)
    }

    /** Merge delta patches into a baseline snapshot without full re-serialization. */
    function mergeSnapshotDelta(base, delta) {
      if (!isRecord(base) || !isRecord(delta)) return base
      const next = { ...base, rev: typeof delta.rev === 'number' ? delta.rev : base.rev }
      if (isRecord(delta.run) && isRecord(base.run)) {
        const nextRun = { ...base.run, ...delta.run }
        if (Array.isArray(delta.changedItems) && Array.isArray(base.run.items)) {
          const itemsMap = new Map(base.run.items.map((it) => [it.id, it]))
          for (const item of delta.changedItems) itemsMap.set(item.id, item)
          nextRun.items = [...itemsMap.values()]
        }
        next.run = nextRun
      }
      return next
    }

    function DashboardView(props) {
      const source = props && typeof props === 'object' ? props : {}
      const sessionId = source.sessionId === null || source.sessionId === undefined ? '' : String(source.sessionId)
      const tr = makeTr(source.t)

      const [snapshot, setSnapshot] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [lastUpdated, setLastUpdated] = React.useState(0)
      const [paused, setPaused] = React.useState(false)
      const [selectedItemId, setSelectedItemId] = React.useState(null)
      const [filter, setFilter] = React.useState('all')
      const [channelFilter, setChannelFilter] = React.useState('all')
      const [expandedMessages, setExpandedMessages] = React.useState([])
      const [expandedTranscript, setExpandedTranscript] = React.useState([])
      const [memberName, setMemberName] = React.useState(null)
      const [memberView, setMemberView] = React.useState(null)
      const [memberError, setMemberError] = React.useState(null)
      const [memberLoading, setMemberLoading] = React.useState(false)
      const [memberMessage, setMemberMessage] = React.useState('')
      const [memberSendState, setMemberSendState] = React.useState(null)
      const [memberReload, setMemberReload] = React.useState(0)
      const [copiedPath, setCopiedPath] = React.useState(null)
      const [devkitOpen, setDevkitOpen] = React.useState(false)
      const [devkitTab, setDevkitTab] = React.useState('contracts')
      /** Workflow library (docs/44 W3): fetched on open and on reload, never polled. */
      const [workflowLibraryOpen, setWorkflowLibraryOpen] = React.useState(false)
      const [workflowLibrary, setWorkflowLibrary] = React.useState(null)
      const [workflowLibraryError, setWorkflowLibraryError] = React.useState(null)
      const [workflowLibraryReload, setWorkflowLibraryReload] = React.useState(0)
      /** Workflow editor (docs/44 W4): the open draft, the last save/delete outcome, the armed delete. */
      const [workflowDraft, setWorkflowDraft] = React.useState(null)
      const [workflowSaveState, setWorkflowSaveState] = React.useState(null)
      const [workflowDeleteArm, setWorkflowDeleteArm] = React.useState(null)
      /** Cross-run history (docs/44 B3): fetched on open and on reload, never polled. */
      const [historyOpen, setHistoryOpen] = React.useState(false)
      const [history, setHistory] = React.useState(null)
      const [historyError, setHistoryError] = React.useState(null)
      const [historyReload, setHistoryReload] = React.useState(0)
      const [historyMetric, setHistoryMetric] = React.useState('wallMs')
      const [historyPicks, setHistoryPicks] = React.useState([])
      const [historyGroup, setHistoryGroup] = React.useState(null)
      const [historyGroupPicks, setHistoryGroupPicks] = React.useState([])
      /** Guards against a second POST while one editor write is in flight. */
      const workflowWriteRef = React.useRef(false)
      /** Flow map zoom (CSS zoom keeps the scrollbars honest). */
      const [flowZoom, setFlowZoom] = React.useState(1)

      /** Newest snapshot, so event handlers never read a stale closure. */
      const snapshotRef = React.useRef(null)
      /** Current in-flight poll, so a refresh can supersede it. */
      const loadRef = React.useRef(null)
      /** Entity tag of the last snapshot, for If-None-Match/304 polling. */
      const etagRef = React.useRef('')
      /** Consecutive unchanged polls; drives the adaptive backoff. */
      const idleTicksRef = React.useRef(0)
      /** Earliest timestamp of the next automatic poll. */
      const nextPollAtRef = React.useRef(0)
      /** Base poll cadence (ms), overridable through run settings. */
      const basePollRef = React.useRef(POLL_MS)
      /** Marker-id seat: stable per mount, unique across mounted boards. */
      const markerRef = React.useRef(null)
      /** Page-local token samples for the efficiency sparkline (never persisted). */
      const tokenHistoryRef = React.useRef(null)
      if (tokenHistoryRef.current === null) tokenHistoryRef.current = { runId: null, source: null, points: [] }
      const copyTimerRef = React.useRef(null)
      /** Guards against a second POST while the first message is in flight. */
      const memberSendRef = React.useRef(null)
      /** ETag of the open member view, for If-None-Match/304 polling. */
      const memberEtagRef = React.useRef('')
      /** Board root, used to reach the conversation scrollport on mount. */
      const rootRef = React.useRef(null)
      /** Flow map scroll viewport + canvas, for fit-to-width and drag-pan. */
      const flowScrollRef = React.useRef(null)
      const flowStageRef = React.useRef(null)
      /** Drag-pan seat: null when not dragging. */
      const flowDragRef = React.useRef(null)
      /** Last run signature that already got an automatic fit. */
      const flowFitKeyRef = React.useRef('')
      if (markerRef.current === null) markerRef.current = nextMarkerId()

      // A View switch reuses the conversation scrollport, which keeps the chat
      // scroll offset; without this the board would mount scrolled out of view.
      React.useEffect(() => {
        const node = rootRef.current
        if (node === null || node === undefined || node.parentElement === null) return
        let cursor = node.parentElement
        while (cursor !== null && cursor !== undefined) {
          const style = typeof getComputedStyle === 'function' ? getComputedStyle(cursor) : null
          const overflowY = style === null || style === undefined ? '' : style.overflowY
          if ((overflowY === 'auto' || overflowY === 'scroll') && cursor.scrollHeight > cursor.clientHeight) {
            cursor.scrollTop = 0
            return
          }
          cursor = cursor.parentElement
        }
      }, [])

      // Fit the flow map to the panel the first time a run's item count is
      // seen; later user zoom stays untouched. Guards keep the mock-DOM tests
      // and SSR render safe.
      React.useEffect(() => {
        const run = snapshot !== null && snapshot !== undefined && isRecord(snapshot.run) ? snapshot.run : null
        if (run === null) return
        const items = Array.isArray(run.items) ? run.items : []
        const key = str(run.id) + ':' + String(items.length)
        if (key === flowFitKeyRef.current) return
        const scroll = flowScrollRef.current
        const canvas = flowStageRef.current
        if (!scroll || !canvas || typeof scroll.clientWidth !== 'number' || typeof canvas.offsetWidth !== 'number') return
        flowFitKeyRef.current = key
        const base = canvas.offsetWidth
        if (base <= 0 || scroll.clientWidth <= 0) return
        if (base <= scroll.clientWidth) return
        const fit = Math.max(0.4, Math.min(1, (scroll.clientWidth - 4) / base))
        if (fit < 0.995) setFlowZoom(Math.round(fit * 100) / 100)
      }, [snapshot])

      React.useEffect(() => {
        if (sessionId === '') return undefined
        let disposed = false
        let timer = null
        let controller = null

        const load = async (force) => {
          if (disposed) return
          if (!force && paused) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          if (!force && Date.now() < nextPollAtRef.current) return
          if (controller !== null) {
            try {
              controller.abort()
            } catch (ignored) {
              /* already settled */
            }
          }
          controller = new AbortController()
          const signal = controller.signal
          try {
            const previousRev = snapshotRef.current && typeof snapshotRef.current.rev === 'number' ? snapshotRef.current.rev : null
            const sinceParam = previousRev !== null ? '&since_rev=' + encodeURIComponent(previousRev) : ''
            const url = SNAPSHOT_PATH + '?session=' + encodeURIComponent(sessionId) + sinceParam
            const headers = { accept: 'application/json' }
            if (etagRef.current !== '') headers['if-none-match'] = etagRef.current
            const response = await fetch(url, {
              credentials: 'same-origin',
              headers,
              signal,
            })
            if (!response) throw new Error('snapshot unavailable')
            const status = response.status !== undefined ? response.status : 200
            // 304: the board did not change; keep the current snapshot and
            // back off instead of downloading the same JSON again.
            if (status === 304) {
              idleTicksRef.current += 1
              nextPollAtRef.current = Date.now() + pollDelay(idleTicksRef.current)
              return
            }
            if (response.ok !== true && status !== 200) {
              throw new Error('HTTP ' + String(status))
            }
            const data = await response.json()
            if (disposed) return
            if (!data || typeof data !== 'object' || data.ok !== true) {
              throw new Error(str(data && data.error, 'snapshot unavailable'))
            }
            const nextEtag = response.headers && typeof response.headers.get === 'function' ? response.headers.get('etag') : null
            if (typeof nextEtag === 'string' && nextEtag.length > 0) etagRef.current = nextEtag

            // Delta fast path: { ok: true, rev, unchanged: true }
            if (data.unchanged === true) {
              idleTicksRef.current += 1
              nextPollAtRef.current = Date.now() + pollDelay(idleTicksRef.current)
              return
            }

            // Delta patch merging if provided
            if (data.delta && isRecord(snapshotRef.current)) {
              const merged = mergeSnapshotDelta(snapshotRef.current, data.delta)
              snapshotRef.current = merged
              setSnapshot(merged)
              setError(null)
              setLastUpdated(Date.now())
              idleTicksRef.current = 0
              nextPollAtRef.current = Date.now() + pollDelay(idleTicksRef.current)
              return
            }

            const nextRev = typeof data.rev === 'number' ? data.rev : null
            if (previousRev !== null && nextRev !== null && previousRev === nextRev) {
              idleTicksRef.current += 1
            } else {
              idleTicksRef.current = 0
            }
            const settings = isRecord(data.run) && isRecord(data.run.settings) ? data.run.settings : null
            if (settings !== null && Number.isFinite(settings.boardPollMs) && settings.boardPollMs >= 500) {
              basePollRef.current = settings.boardPollMs
            }
            nextPollAtRef.current = Date.now() + pollDelay(idleTicksRef.current)
            snapshotRef.current = data
            setSnapshot(data)
            setError(null)
            setLastUpdated(Date.now())
          } catch (cause) {
            if (disposed) return
            if (cause && cause.name === 'AbortError') return
            nextPollAtRef.current = Date.now() + Math.max(basePollRef.current, 2000)
            setError({ message: messageOf(cause) })
          }
        }

        /** @returns adaptive poll delay: 1x base, 3s, then 5s when idle. */
        const pollDelay = (idleTicks) => {
          const base = basePollRef.current
          if (idleTicks >= 10) return Math.max(base, 5000)
          if (idleTicks >= 3) return Math.max(base, 3000)
          return base
        }

        loadRef.current = () => {
          nextPollAtRef.current = 0
          idleTicksRef.current = 0
          void load(true)
        }
        void load(false)
        timer = setInterval(() => {
          void load(false)
        }, POLL_MS)
        const onVisibilityChange = () => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void load(false)
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibilityChange)
        }
        return () => {
          disposed = true
          loadRef.current = null
          if (timer !== null) clearInterval(timer)
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibilityChange)
          }
          if (controller !== null) {
            try {
              controller.abort()
            } catch (ignored) {
              /* already settled */
            }
          }
          controller = null
        }
      }, [sessionId, paused])

      // The member view is not part of the snapshot, so it is fetched from the
      // member route and refreshed on every poll tick while the drawer is open.
      // It revalidates with If-None-Match; a 304 skips parsing and state writes,
      // and a hidden page or closed drawer makes no request at all.
      React.useEffect(() => {
        if (memberName === null || sessionId === '') return undefined
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return undefined
        let disposed = false
        setMemberLoading(true)
        const url = MEMBER_PATH + '?session=' + encodeURIComponent(sessionId) + '&name=' + encodeURIComponent(memberName)
        const headers = { accept: 'application/json' }
        if (memberEtagRef.current !== '') headers['if-none-match'] = memberEtagRef.current
        fetch(url, { credentials: 'same-origin', headers })
          .then((response) => {
            if (!response) throw new Error('member view unavailable')
            const status = response.status !== undefined ? response.status : 200
            if (status === 304) {
              if (!disposed) setMemberLoading(false)
              return null
            }
            if (response.ok !== true) {
              throw new Error('HTTP ' + String(status))
            }
            const etag = response.headers && typeof response.headers.get === 'function' ? response.headers.get('etag') : null
            if (typeof etag === 'string' && etag.length > 0) memberEtagRef.current = etag
            return response.json()
          })
          .then((data) => {
            if (disposed || data === null) return
            if (!data || typeof data !== 'object' || data.ok !== true || !isRecord(data.member)) {
              throw new Error(str(data && data.error, 'member view unavailable'))
            }
            setMemberView(normalizeMemberView(data.member))
            setMemberError(null)
            setMemberLoading(false)
          })
          .catch((cause) => {
            if (disposed) return
            if (cause && cause.name === 'AbortError') return
            setMemberError({ message: messageOf(cause) })
            setMemberLoading(false)
          })
        return () => {
          disposed = true
        }
      }, [memberName, sessionId, lastUpdated, memberReload])

      React.useEffect(() => {
        if (selectedItemId === null && memberName === null && !devkitOpen) return undefined
        const onKeyDown = (event) => {
          if (!event || event.key !== 'Escape') return
          setSelectedItemId(null)
          setMemberName(null)
          setMemberView(null)
          setMemberError(null)
          setMemberLoading(false)
          setMemberMessage('')
          setMemberSendState(null)
          setExpandedTranscript([])
          setDevkitOpen(false)
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('keydown', onKeyDown)
        }
        return () => {
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('keydown', onKeyDown)
          }
        }
      }, [selectedItemId, memberName, devkitOpen])

      React.useEffect(
        () => () => {
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current)
            copyTimerRef.current = null
          }
        },
        [],
      )

      React.useEffect(() => {
        if (!workflowLibraryOpen || sessionId === '') return undefined
        let disposed = false
        fetch(WORKFLOWS_PATH + '?session=' + encodeURIComponent(sessionId), { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then((response) => {
            if (!response) throw new Error('workflow library unavailable')
            if (response.ok !== true) throw new Error('HTTP ' + String(response.status !== undefined ? response.status : 0))
            return response.json()
          })
          .then((data) => {
            if (disposed) return
            if (!isRecord(data) || data.ok !== true) throw new Error(str(data && data.error, 'workflow library unavailable'))
            setWorkflowLibrary(data)
            setWorkflowLibraryError(null)
          })
          .catch((cause) => {
            if (!disposed) setWorkflowLibraryError(messageOf(cause))
          })
        return () => {
          disposed = true
        }
      }, [workflowLibraryOpen, workflowLibraryReload, sessionId])

      React.useEffect(() => {
        if (!historyOpen || sessionId === '') return undefined
        let disposed = false
        fetch(HISTORY_PATH + '?session=' + encodeURIComponent(sessionId), { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then((response) => {
            if (!response) throw new Error('run history unavailable')
            if (response.ok !== true) throw new Error('HTTP ' + String(response.status !== undefined ? response.status : 0))
            return response.json()
          })
          .then((data) => {
            if (disposed) return
            if (!isRecord(data) || data.ok !== true) throw new Error(str(data && data.error, 'run history unavailable'))
            setHistory(data)
            setHistoryError(null)
          })
          .catch((cause) => {
            if (!disposed) setHistoryError(messageOf(cause))
          })
        return () => {
          disposed = true
        }
      }, [historyOpen, historyReload, sessionId])

      /** POST one editor change; success closes the editor and reloads the catalogue. */
      const postWorkflowEdit = (payload) => {
        if (workflowWriteRef.current || sessionId === '') return
        workflowWriteRef.current = true
        setWorkflowSaveState({ busy: true })
        fetch(WORKFLOWS_PATH + '?session=' + encodeURIComponent(sessionId), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
          .then((response) => {
            if (!response) throw new Error('workflow editor unavailable')
            const status = response.status !== undefined ? response.status : 200
            return response.json().then(
              (data) => ({ status, ok: response.ok === true, data }),
              () => ({ status, ok: false, data: null }),
            )
          })
          .then((result) => {
            workflowWriteRef.current = false
            if (result.ok && isRecord(result.data) && result.data.ok === true) {
              setWorkflowSaveState(null)
              setWorkflowDraft(null)
              setWorkflowDeleteArm(null)
              setWorkflowLibraryReload((value) => value + 1)
              return
            }
            const data = isRecord(result.data) ? result.data : {}
            setWorkflowDeleteArm(null)
            setWorkflowSaveState({ busy: false, conflict: result.status === 409, error: str(data.error, 'HTTP ' + String(result.status)), errors: Array.isArray(data.errors) ? data.errors.slice(0, 12) : [] })
          })
          .catch((cause) => {
            workflowWriteRef.current = false
            setWorkflowSaveState({ busy: false, conflict: false, error: messageOf(cause), errors: [] })
          })
      }

      const actions = {
        openWorkflowDraft: (mode, entry) => {
          setWorkflowSaveState(null)
          setWorkflowDeleteArm(null)
          setWorkflowDraft(makeWorkflowDraft(mode, entry))
        },
        updateWorkflowDraft: (fn) => setWorkflowDraft((current) => (current === null ? null : fn(current))),
        cancelWorkflowDraft: () => {
          setWorkflowDraft(null)
          setWorkflowSaveState(null)
        },
        saveWorkflowDraft: () => {
          if (workflowDraft === null) return
          if (workflowDraftProblems(tr, workflowDraft).length > 0) return
          postWorkflowEdit({ action: 'save', name: workflowDraft.name, expectedHash: workflowDraft.hash, template: draftDocument(workflowDraft) })
        },
        armWorkflowDelete: (name) => {
          setWorkflowSaveState(null)
          setWorkflowDeleteArm(name)
        },
        deleteWorkflowTemplate: (template) => {
          if (!isRecord(template) || workflowDeleteArm !== str(template.name)) return
          postWorkflowEdit({ action: 'delete', name: str(template.name), expectedHash: template.hash })
        },
        toggleWorkflowLibrary: () => setWorkflowLibraryOpen((value) => !value),
        reloadWorkflowLibrary: () => setWorkflowLibraryReload((value) => value + 1),
        toggleHistory: () => setHistoryOpen((value) => !value),
        reloadHistory: () => setHistoryReload((value) => value + 1),
        setHistoryMetric: (key) => setHistoryMetric(key),
        // At most two picks; a third replaces the older one.
        toggleHistoryPick: (key) =>
          setHistoryPicks((picks) => (picks.indexOf(key) >= 0 ? picks.filter((entry) => entry !== key) : picks.concat([key]).slice(-2))),
        clearHistoryPicks: () => setHistoryPicks([]),
        // Clicking the active group again shows every run.
        setHistoryGroup: (key) => setHistoryGroup((current) => (key === null || current === key ? null : key)),
        toggleHistoryGroupPick: (key) =>
          setHistoryGroupPicks((picks) => (picks.indexOf(key) >= 0 ? picks.filter((entry) => entry !== key) : picks.concat([key]).slice(-2))),
        clearHistoryGroupPicks: () => setHistoryGroupPicks([]),
        refresh: () => {
          if (loadRef.current !== null) loadRef.current()
        },
        togglePaused: () => setPaused((value) => !value),
        toggleDevkit: () => setDevkitOpen((value) => !value),
        openDevkit: (tab) => {
          if (typeof tab === 'string') setDevkitTab(tab)
          setDevkitOpen(true)
          setSelectedItemId(null)
          setMemberName(null)
        },
        closeDevkit: () => setDevkitOpen(false),
        setDevkitTab: (tab) => setDevkitTab(tab),
        toggleItem: (id) => {
          setSelectedItemId((value) => (value === id ? null : id))
          setMemberName(null)
          setMemberView(null)
          setMemberError(null)
          setMemberLoading(false)
          setDevkitOpen(false)
        },
        openMember: (name) => {
          const value = str(name)
          if (value === '') return
          memberEtagRef.current = ''
          setSelectedItemId(null)
          setMemberName(value)
          setMemberView(null)
          setMemberError(null)
          setMemberLoading(true)
          setMemberMessage('')
          setMemberSendState(null)
          setExpandedTranscript([])
          setDevkitOpen(false)
        },
        closeMember: () => {
          memberEtagRef.current = ''
          setMemberName(null)
          setMemberView(null)
          setMemberError(null)
          setMemberLoading(false)
          setMemberMessage('')
          setMemberSendState(null)
          setExpandedTranscript([])
        },
        setMemberMessage: (value) => setMemberMessage(str(value)),
        sendMemberMessage: () => {
          const name = memberName
          const message = str(memberMessage).trim()
          if (name === null) return
          // Empty input never reaches the route: it answers 400 by contract.
          if (message === '') {
            setMemberSendState({ empty: true })
            return
          }
          if (memberSendRef.current !== null) return
          memberSendRef.current = true
          setMemberSendState('sending')
          const url = MEMBER_PATH + '?session=' + encodeURIComponent(sessionId)
          fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ name, message }),
          })
            .then((response) => {
              if (response && response.ok === true) return response.json()
              const status = response && response.status !== undefined ? String(response.status) : '?'
              if (response && typeof response.json === 'function') {
                return response.json().then(
                  (data) => {
                    throw new Error(str(data && data.error, 'HTTP ' + status))
                  },
                  () => {
                    throw new Error('HTTP ' + status)
                  },
                )
              }
              throw new Error('HTTP ' + status)
            })
            .then((data) => {
              if (!data || typeof data !== 'object' || data.ok !== true) {
                throw new Error(str(data && data.error, 'the message was not delivered'))
              }
              memberSendRef.current = null
              setMemberSendState('sent')
              setMemberMessage('')
              setMemberReload((value) => value + 1)
            })
            .catch((cause) => {
              memberSendRef.current = null
              if (cause && cause.name === 'AbortError') return
              setMemberSendState({ error: messageOf(cause) })
            })
        },
        closeItem: () => setSelectedItemId(null),
        setFlowZoom: (value) => {
          const next = typeof value === 'number' ? value : Number.parseFloat(String(value))
          if (!Number.isFinite(next)) return
          setFlowZoom(Math.max(0.4, Math.min(1.6, Math.round(next * 100) / 100)))
        },
        zoomFlowBy: (delta) => {
          setFlowZoom((value) => Math.max(0.4, Math.min(1.6, Math.round((value + delta) * 100) / 100)))
        },
        fitFlow: () => {
          const scroll = flowScrollRef.current
          const canvas = flowStageRef.current
          if (!scroll || !canvas || typeof scroll.clientWidth !== 'number' || typeof canvas.offsetWidth !== 'number') return
          const base = canvas.offsetWidth / (flowZoom || 1)
          if (base <= 0 || scroll.clientWidth <= 0) return
          setFlowZoom(Math.max(0.4, Math.min(1, Math.round(((scroll.clientWidth - 4) / base) * 100) / 100)))
        },
        resetFlowZoom: () => setFlowZoom(1),
        flowPointerDown: (event) => {
          const scroll = flowScrollRef.current
          if (!scroll || !event || event.button !== 0) return
          flowDragRef.current = {
            x: event.clientX,
            y: event.clientY,
            left: typeof scroll.scrollLeft === 'number' ? scroll.scrollLeft : 0,
            top: typeof scroll.scrollTop === 'number' ? scroll.scrollTop : 0,
          }
        },
        flowPointerMove: (event) => {
          const drag = flowDragRef.current
          const scroll = flowScrollRef.current
          if (!drag || !scroll || !event) return
          scroll.scrollLeft = drag.left - (event.clientX - drag.x)
          scroll.scrollTop = drag.top - (event.clientY - drag.y)
        },
        flowPointerUp: () => {
          flowDragRef.current = null
        },
        setFilter: (value) => setFilter(value),
        setChannelFilter: (value) => setChannelFilter(value),
        toggleMessage: (key) =>
          setExpandedMessages((value) => (value.indexOf(key) === -1 ? value.concat([key]) : value.filter((entry) => entry !== key))),
        toggleTranscript: (key) =>
          setExpandedTranscript((value) => (value.indexOf(key) === -1 ? value.concat([key]) : value.filter((entry) => entry !== key))),
        copy: (text, key) => {
          const value = str(text)
          if (value === '') return
          const markCopied = () => {
            setCopiedPath(key)
            if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
            copyTimerRef.current = window.setTimeout(() => {
              copyTimerRef.current = null
              setCopiedPath(null)
            }, 1500)
          }
          try {
            const clipboard = typeof navigator !== 'undefined' && navigator !== null ? navigator.clipboard : undefined
            if (!clipboard || typeof clipboard.writeText !== 'function') return
            const pending = clipboard.writeText(value)
            if (pending && typeof pending.then === 'function') pending.then(markCopied, () => undefined)
            else markCopied()
          } catch (ignored) {
            /* clipboard unavailable in this context */
          }
        },
      }

      const data = snapshot !== null ? snapshot : snapshotRef.current
      recordTokenSample(tokenHistoryRef.current, isRecord(data) ? data.run : null)
      const view = {
        tr,
        paused,
        filter,
        channelFilter,
        expandedMessages,
        expandedTranscript,
        memberName,
        memberView,
        memberError,
        memberLoading,
        memberMessage,
        memberSendState,
        selectedItemId,
        devkitOpen,
        devkitTab,
        workflowLibraryOpen,
        workflowLibrary,
        workflowLibraryError,
        workflowDraft,
        workflowSaveState,
        workflowDeleteArm,
        historyOpen,
        history,
        historyError,
        historyMetric,
        historyPicks,
        historyGroup,
        historyGroupPicks,
        copiedPath,
        lastUpdated,
        error,
        now: Date.now(),
        markerId: markerRef.current,
        topoMarkerId: markerRef.current + '-topo',
        tokenHistory: tokenHistoryRef.current.points,
        flowZoom,
        flowScrollRef,
        flowStageRef,
        actions,
      }

      let content
      try {
        content = sessionId === '' ? renderErrorCard(tr, tr('error.noSession')) : renderBoard(view, data)
      } catch (cause) {
        content = renderErrorCard(tr, messageOf(cause))
      }
      return h(
        'div',
        { className: 'atw-root', 'data-atw-board': 'v1', ref: rootRef },
        h('style', { key: 'atw-style', dangerouslySetInnerHTML: { __html: STYLES } }),
        h(BoardBoundary, { fallback: renderErrorCard(tr, tr('error.boundary')) }, content),
      )
    }

    // ---------------------------------------------------------------------
    // Registration (docs/09 §4): everything is unwound on plugin unload
    // ---------------------------------------------------------------------

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'agent-team-workflow: dictionaries')
      const t = ctx.locale.bind(NS)
      ctx.slots.inject('conversation.view', () =>
        ctx.slots.register(
          {
            name: 'conversation.view',
            id: 'agent-team-workflow',
            order: 30,
            locale: NS,
            label: () => t('view.label'),
            inject: (sessionId) => ({ sessionId }),
          },
          DashboardView,
        ),
      )
    }

    return { inject: ['slots', 'locale'], apply }
  },
})
