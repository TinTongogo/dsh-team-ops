/**
 * **宿主能力矩阵**（U-19）：插件用到的每一个宿主服务登记一处 —— 谁在用、是不是硬前提、
 * 缺席时降级成什么、对用户的一句话后果。
 *
 * 为什么要有它：本插件没有 `inject` 全部服务（可选服务缺席时面板照常可用），于是"某宿主版本
 * 缺哪个服务、会坏哪一块"散在 20 多个文件的 `ctx.get('…')` 里。这张表不是运行时依赖
 * （代码才是真源），而是一份**可机检的登记处**：`tests/host-capabilities.test.mjs` 双向核对
 * 「源码里出现的服务 ↔ 矩阵里的条目」，漏登 / 虚登都会红。
 *
 * 探测纪律（{@link capabilityFindings}）：只 `ctx.get(name)`、逐项 try/catch、**绝不抛**；
 * 启动自检只在有缺失时打**一行**摘要（齐全时不刷屏）。
 *
 * 矩阵之外还有 **{@link HOST_TIERS} 三档宿主形状**（升级兼容 smoke 的判据）：每档只声明相对矩阵
 * 缺哪些服务，服务全集仍从矩阵派生；`scripts/conformance.mjs` 逐档跑 smoke，`scripts/doctor.mjs`
 * 用 `--tier` 出缺失项与修法。
 *
 * 边界：只读 `ctx.get`，不写文件、不改任何行为；矩阵的服务名与代码用法必须保持一致
 * （改用法要同批改这张表，测试会拦）。
 */

/**
 * 矩阵：`service` 宿主服务名；`required` 缺了插件核心是否不可用；`users` 谁在用；
 * `fallback` 缺席时降级到哪条路径；`consequence` 给用户的一句话。
 *
 * 当前规模：**21 项 = 必需 6（fs / webServer / tools / systemPrompt / subagents / agents）
 * + 可选 15**（改矩阵时同步这一行；`tests/host-capabilities.test.mjs` 双向核对数）。
 */
export const HOST_CAPABILITIES = [
	{
		service: 'fs',
		required: true,
		users: ['lib/board-view.host.js', 'lib/ledger-store.js'],
		fallback: '无（文件端点与状态读写都靠它）',
		consequence: '宿主没有文件服务：面板文件端点与全部状态读写不可用。',
	},
	{
		service: 'webServer',
		required: true,
		users: ['lib/board-view.host.js'],
		fallback: '无（没有它这一行不注册任何 HTTP 端点）',
		consequence: '宿主没有 web server：面板与 /company-board/api 全部端点不挂载。',
	},
	{
		service: 'tools',
		required: true,
		users: ['lib/board-view.host.js', 'team/runtime/identity.js'],
		fallback: '无（团队工具注册不了，宿主会直接装不上团队能力）',
		consequence: '宿主没有工具注册表：13 个团队工具一个都不会出现。',
	},
	{
		service: 'systemPrompt',
		required: true,
		users: ['lib/board-view.host.js', 'team/runtime/identity.js'],
		fallback: '无（策略 / 身份 / 记忆段注入不了）',
		consequence: '宿主没有系统提示段服务：团队策略、成员身份与记忆段都不注入。',
	},
	{
		service: 'subagents',
		required: true,
		users: ['lib/board-view.host.js', 'lib/agent-name.js', 'team/member-backend.js'],
		fallback: '成员名再试单数 `subagent`；成员后端可退到 `agentTeams`（旧宿主）',
		consequence: '宿主没有 subagents：成员名读不到、成员后端可能整层缺席（团队工具仍注册，但派不了人）。',
	},
	{
		service: 'agents',
		required: true,
		users: ['lib/board-view.host.js', 'lib/member-context-routes.js', 'lib/polish.js', 'lib/session-watch.js', 'lib/skill-scope.js', 'lib/team-routes.js', 'lib/workspace-io.js', 'team/member-backend.js', 'team/team-runtime.js'],
		fallback: '会话清单退到 `sessions` / 当前工作区；成员后端退到 `agentTeams`',
		consequence: '宿主没有 agents 服务：活会话读数、成员后端与面板状态都降级（团队工具可能装不上）。',
	},
	{
		service: 'agentTeams',
		required: false,
		users: ['lib/collab.js', 'lib/coordinator-gate.js', 'lib/session-watch.js', 'lib/status-routes.js', 'lib/team-routes.js', 'team/gate/checkpoint-tool.js', 'team/gate/handoff-snapshot.js', 'team/member-backend.js', 'team/native-layer.js', 'team/runtime/identity.js', 'team/team-runtime.js'],
		fallback: '成员后端退到 `subagents`；看板 / 状态 / 检查点 / 交接快照走"没有 Agent Teams"的可读拒绝',
		consequence: '这个部署没有 Agent Teams：看板、原生名册与成员面读数不可用（成员后端若还有 subagents 仍可叫人）。',
	},
	{
		service: 'connection',
		required: false,
		users: ['lib/board-view.host.js'],
		fallback: '回落到本机同源判定（`isLoopbackSameOrigin`）；无凭据服务时写面 fail-closed 403',
		consequence: '没有宿主登录凭据服务：HTTP 面只按本机同源放行读请求，写请求一律 403。',
	},
	{
		service: 'sandboxPolicy',
		required: false,
		users: ['lib/gate-write.js', 'lib/ledger-store.js'],
		fallback: '不显式传策略，由后端用自己的默认策略裁定',
		consequence: '没有沙箱策略服务：写盘不再显式携带宿主策略，边界交给后端默认值。',
	},
	{
		service: 'skills',
		required: false,
		users: ['lib/member-engine.js', 'lib/role-skill-tools.js', 'lib/skill-routes.js', 'lib/team-routes.js'],
		fallback: '三档：① `define`（kind=role）只在**声明了 `skills`** 时核对，缺服务 ⇒ **拒绝**并给修法；② `define`（kind=skill）**不核对技能名**，缺服务也照写，只在回执里说「这一次没读到」；③ `member_spawn` 只**警告**、照常派活（包内角色的 skills 不该因本机缺插件派不出人）；面板技能列表读不到时如实说读不到',
		consequence: '没有技能注册表：带 skills 的 define（kind=role）会被拒；define（kind=skill）照写（回执说没读到）；member_spawn 只警告仍派人；面板技能块读数不可用。',
	},
	{
		service: 'goals',
		required: false,
		users: ['lib/plan-tool.js'],
		fallback: '`project_plan start` 回 `mode: "manual"`（不假装自动续行）',
		consequence: '没有 goals 服务：计划的 start 退化为手动模式，不会自动续行。',
	},
	{
		service: 'llm',
		required: false,
		users: ['lib/polish.js'],
		fallback: '润色 / 提示词增强回可读错误（不静默成功）',
		consequence: '没有 llm 服务：输入框「润色」与提示词增强不可用，其余团队功能不受影响。',
	},
	{
		service: 'sessionController',
		required: false,
		users: ['lib/open-routes.js'],
		fallback: '退到平台命令（open / xdg-open / explorer）→ 再退 Electron shell',
		consequence: '没有 sessionController：打开目录改用平台命令 / Electron，失败时回执给三级原因。',
	},
	{
		service: 'sessions',
		required: false,
		users: ['lib/polish.js', 'lib/workspace-io.js'],
		fallback: '工作区推断退到 agents 清单 / 请求参数 / 进程当前目录；润色退到 Agent 当前模型',
		consequence: '没有 sessions 服务：面板工作区与会话读数靠推断（会带来源标注），润色模型选择少一档。',
	},
	{
		service: 'sessionProjections',
		required: false,
		users: ['lib/member-context-routes.js', 'lib/polish.js'],
		fallback: '润色跳过"会话选择的模型"，退到 Agent 当前模型 / 上次请求 / 账号默认',
		consequence: '没有 sessionProjections：润色用模型时少一档"会话刚选的模型"。',
	},
	{
		service: 'tokenMeter',
		required: false,
		users: ['lib/member-context-routes.js'],
		fallback: '没有估计器 ⇒ 成员上下文占用/构成回 `state: "no-service"`（面板按 L2 / P9 显示"没有占用读数"）',
		consequence: '没有 token-meter 服务：成员上下文占用与构成读不到（面板显示无服务/无占用），其它成员信息照常。',
	},
	{
		service: 'sessionQuery',
		required: false,
		users: ['lib/member-context-routes.js'],
		fallback: '没有会话观察/查询服务 ⇒ 已结束成员的表头与细类读不到，回落 `absent`/P19；活的成员仍按投影读',
		consequence: '没有 session-query 服务：成员上下文细类与已结束成员读数不可用（回落为"没有上下文"），不阻塞其它功能。',
	},
	{
		service: 'sessionProjectionCache',
		required: false,
		users: ['lib/member-context-routes.js'],
		fallback: '没有持久投影缓存 ⇒ 已结束成员的占用回 `state: "absent"`（P19 回落），不猜 0、不冷读日志',
		consequence: '没有 session-projection-cache 服务：已结束成员的上下文卡片回落为"没有可用缓存"（不猜数），活的成员不受影响。',
	},
	{
		service: 'agentDefaultModel',
		required: false,
		users: ['lib/polish.js'],
		fallback: '润色最后退到"取不到模型"的可读错误',
		consequence: '没有 agentDefaultModel：润色在没有任何记录时取不到账号默认模型，会回可读错误。',
	},
	{
		service: 'workspaceRegistry',
		required: false,
		users: ['lib/workspace-io.js'],
		fallback: '工作区只认请求参数 / 会话 cwd / 单一工作区回落',
		consequence: '没有 workspaceRegistry：面板工作区靠请求与会话推断，多工作区时可能给不出唯一答案。',
	},
	{
		service: 'subagent',
		required: false,
		users: ['lib/agent-name.js'],
		fallback: '成员名只从 `subagents.namesOf` 取；取不到就是空名（身份段给"待定"，不猜）',
		consequence: '没有单数 subagent 服务：成员名只能从复数 subagents 取，取不到时身份待定。',
	},
]

/** 矩阵按服务名索引（探测与测试用）。 */
export const CAPABILITY_BY_SERVICE = new Map(HOST_CAPABILITIES.map((entry) => [entry.service, entry]))

/**
 * **三档宿主形状**（升级兼容 smoke 的判据）：每一档只声明"相对完整矩阵**缺哪些服务**"，
 * 服务全集从 {@link HOST_CAPABILITIES} 派生 —— 不把 21 项抄三遍（抄的那份迟早与矩阵分叉）。
 *
 * 这三档回答的是「**这一档宿主的服务面长什么样**」，不是"版本号 → 服务"的映射（版本到档位
 * 需要活宿主读数，doctor 只按版本推断形状并如实说读不到可选服务）。`scripts/conformance.mjs`
 * 逐档跑 smoke，`scripts/doctor.mjs --tier` 用它出缺失项与修法。
 *
 * 字段：`id` 档位标识；`label` 给人看的一句话；`missing` 相对矩阵缺的服务名；
 * `agentTeamsMembers` 该档的 `agentTeams` 有没有成员方法（0.2.2 只有任务方法）；
 * `expect` 该档 smoke 的期望（`boardAvailable` / `memberBackend`）。
 */
export const HOST_TIERS = [
	{
		id: 'legacy-no-agent-teams',
		label: '旧宿主 / Agent Teams 未启用：没有 `agentTeams`',
		missing: ['agentTeams'],
		agentTeamsMembers: false,
		expect: { boardAvailable: false, memberBackend: 'subagent' },
	},
	{
		id: 'host-0.2.2',
		label: '新宿主 0.2.2：`agentTeams` 只剩任务方法，成员面在 `subagents`',
		missing: [],
		agentTeamsMembers: false,
		expect: { boardAvailable: true, memberBackend: 'subagent' },
	},
	{
		id: 'optional-gaps',
		label: '新宿主缺 `skills` / `goals` / `llm`',
		missing: ['skills', 'goals', 'llm'],
		agentTeamsMembers: false,
		expect: { boardAvailable: true, memberBackend: 'subagent' },
	},
]

/** 档位按 id 索引（doctor 的 `--tier` 校验用：拼错当场给 null，不猜一个最近的档）。 */
export const HOST_TIER_BY_ID = new Map(HOST_TIERS.map((tier) => [tier.id, tier]))

/**
 * 按 id 取档位。
 * @param id - 档位标识（`HOST_TIERS` 的 `id`）。
 * @returns 档位对象；不认识就是 `null`（调用方要如实说"没有这一档"）。
 */
export function tierOf(id) {
	return HOST_TIER_BY_ID.get(id) ?? null
}

/**
 * 这一档**取得到**的服务名集合（全矩阵 − `missing`）。
 * @param tier - 档位对象或档位 id；不认识的 id 回 `null`。
 * @returns `Set<string>` 或 `null`。
 */
export function presentServicesOfTier(tier) {
	const shape = typeof tier === 'string' ? tierOf(tier) : tier
	if (shape === null || shape === undefined) return null
	const missing = new Set(shape.missing ?? [])
	return new Set(HOST_CAPABILITIES.map((entry) => entry.service).filter((service) => !missing.has(service)))
}

/**
 * 给定"取得到的服务名集合"，按矩阵顺序判缺失 —— 与真实探针 {@link capabilityFindings} 同一份矩阵、
 * 同一个形状（`{ ...entry, status: 'missing', detail: '', line }`），只是输入从活 ctx 换成档位服务集。
 * @param present - 服务名集合（`Set` / 数组 / 任意 Iterable）。
 * @returns 缺失项数组；齐全时为空数组。
 */
export function capabilityFindingsOf(present) {
	const services = present instanceof Set ? present : new Set(present ?? [])
	const findings = []
	for (const entry of HOST_CAPABILITIES) {
		if (services.has(entry.service)) continue
		const line =
			`缺 ${entry.service}（${entry.required ? '必需' : '可选'}）：${entry.consequence}` +
			`现状降级：${entry.fallback}`
		findings.push({ ...entry, status: 'missing', detail: '', line })
	}
	return findings
}

/**
 * 探测宿主能力：只 `ctx.get(name)`，逐项 try/catch，**永不抛**。
 * @param ctx - 宿主 ctx（没有 `get` 时全部视为缺失）。
 * @returns 缺失项数组：`{ service, required, fallback, consequence, status, detail, line }`；
 *          `status` 为 `'missing'`（取不到）或 `'threw'`（探测抛错）；齐全时为空数组。
 */
export function capabilityFindings(ctx) {
	const findings = []
	for (const entry of HOST_CAPABILITIES) {
		let value
		let status = 'missing'
		let detail = ''
		try {
			value = typeof ctx?.get === 'function' ? ctx.get(entry.service) : undefined
		} catch (error) {
			value = undefined
			status = 'threw'
			detail = error instanceof Error ? error.message : String(error)
		}
		if (value !== undefined && value !== null) continue
		const line =
			`缺 ${entry.service}（${entry.required ? '必需' : '可选'}）：${entry.consequence}` +
			`现状降级：${entry.fallback}` +
			(status === 'threw' ? `（探测抛错：${detail}）` : '')
		findings.push({ ...entry, status, detail, line })
	}
	return findings
}

/**
 * 一行摘要（齐全时 `null`）：启动自检只打这一行，不刷屏。
 * @param findings - {@link capabilityFindings} 的结果。
 * @returns 一行文本或 `null`。
 */
export function capabilitySummaryLine(findings) {
	if (!Array.isArray(findings) || findings.length === 0) return null
	const required = findings.filter((entry) => entry.required)
	const shown = findings.slice(0, 3).map((entry) => `${entry.service}（${entry.consequence}）`)
	const more = findings.length > shown.length ? `；另有 ${findings.length - shown.length} 项` : ''
	return (
		`宿主能力缺 ${findings.length} 项（必需 ${required.length}）：${shown.join('；')}${more}。` +
		(required.length > 0 ? '必需项缺席时团队核心功能不可用；' : '') +
		'修法见 lib/host-capabilities.js 每项的 consequence / fallback（升级或补装对应宿主插件后重启）。'
	)
}

/**
 * 启动自检入口：探测 + 一行摘要。**不抛、不改行为**；齐全时零输出。
 *
 * 由宿主行在**团队能力挂载成功之后**调用（那时 `tools` / `systemPrompt` / `subagents` / `agents`
 * 必然已在，不会把"还没就绪"误报成缺失）。也可由自检 / 测试直接调。
 * @param ctx - 宿主 ctx。
 * @returns findings（便于调用方/测试取读数）。
 */
export function reportCapabilityFindings(ctx) {
	let findings = []
	try {
		findings = capabilityFindings(ctx)
		const line = capabilitySummaryLine(findings)
		if (line === null) return findings
		try {
			ctx?.logger?.warn?.(`[dsh-team-ops] ${line}`)
		} catch {
			try {
				process.stderr.write(`[dsh-team-ops] ${line}\n`)
			} catch {
				/* 写不了 stderr 就放弃 */
			}
		}
	} catch (error) {
		// 诊断本身绝不打断启动；连探测都炸了只留一行可读说明。
		try {
			ctx?.logger?.warn?.('[dsh-team-ops] 宿主能力自检失败：' + (error instanceof Error ? error.message : String(error)))
		} catch {
			/* 同一条纪律：不抛 */
		}
	}
	return findings
}
