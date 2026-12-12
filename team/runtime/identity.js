/**
 * **成员身份解析机 + 两段 systemPrompt**（U-13 S5：从 `team/team-runtime.js` 抽出）。
 *
 * 为什么是工厂：名册名解析与 spawn 兜底缓存都是**每 `apply` 一份的进程内状态**
 * （`warnedNameAgents` / `spawnedIdentities`）—— 放在模块级会在两次装载之间串味。
 * 策略段、身份段都按**装配时**的 `context.agent` 现判，不按 created 时注册。
 *
 * 记忆摘要段（`team-ops:memory`）已按人的要求从系统提示移除：`lib/memory-digest.js` 的
 * `memoryDigestFor` 保留给只读消费者与测试，生产装配不再调用它。
 *
 * 依赖：`lib/role-persona.js`（策略/身份正文）、`lib/agent-name.js`（成员名）、
 * `team/native-layer.js`（角色反读）。
 */
import { agentNameInfoOf } from '../../lib/agent-name.js'
import { LEAD_TARGET, roleFileCandidateOf, rolePersonaOf, roleRecordFor, teamPolicyTextFor } from '../../lib/role-persona.js'
import * as NL from '../native-layer.js'

/**
 * 身份段渲染失败时的可读文案（纯文本，人的要求）：整体不抛（ADR-001 决策 6），把错误翻成一句话。
 * 单独导出是为了自检能直接核这段文案没有 Markdown 记号。
 * @param error - 渲染期抛出的任意值。
 * @returns 给成员读的失败文案。
 */
export function identityFailureTextOf(error) {
	return '这一轮身份段渲染失败（' + (error instanceof Error ? error.message : String(error)) + '），所以读不到身份。把这一条写进回报，交给协调者（member_send target "' + LEAD_TARGET + '"）。'
}

/**
 * 建一份**本次 apply 专用**的身份运行机。
 * @param ctx - 宿主上下文（读 `agentTeams` / `agents`、装 section）。
 * @param options - `{ roles }`：本片装载时的角色 id 快照。
 * @returns `{ memberIdentityOf, pendingIdentityTextOf, rememberMemberIdentity, installSections }`。
 */
export function createIdentityRuntime(ctx, { roles }) {
/**
 * spawn 兜底身份缓存的条数上限（ADR-001 决策 2：只在名册尚未登记该 agent 的空窗期用）。
 * 淘汰是 FIFO；淘汰本身不影响正确性 —— 那一轮退回「身份待定」，不会给出错身份。
 */
const SPAWNED_IDENTITY_MAX = 200

	/**
	 * 成员身份判定：策略段与身份段共用一处。
	 *
	 * 宿主 0.2.2 里成员就是 subagent：`agent/created` 时 `subagents.namesOf` 可能只给 session id
	 * （path 还没落定），到**装配时**才拿得到 `qa-1` 这样的名字。所以两份注入都不按 created 时注册，
	 * 而是注册成**全局 section**，`text` 在每次装配时用 `context.agent` 现判 —— 与宿主原生
	 * `team:policy` 的写法同形（`dsh-system-prompt` 的 `section.text` 会收到装配上下文）。
	 * 普通子代理（parentSession 有、名字反读不出角色）不注入团队策略与身份段。
	 */
	// **名字解析警告每 agent 只打一次**：策略段与身份段在同一次装配里各调一次 `memberIdentityOf`，
	// 名字落定前会连刷好几句同样的警告（低-2）。重复的警告不增加信息，只把日志刷满。
	const warnedNameAgents = new WeakSet()
	// **空窗兜底**（ADR-001 决策 2）：spawn 时宿主返回的 childId → 出生身份 `{ name, role }`。
	// 只在名册（`subagents.namesOf`）尚未登记该 agent 的那一小段窗口里用；名册一有名字就以名册为准。
	// 进程内、按会话；上限 200 条防无界增长（FIFO 淘汰；淘汰后那一轮退回"身份待定"，不会给出错身份）。
	const spawnedIdentities = new Map()
	const rememberMemberIdentity = (identity) => {
		const childId = typeof identity?.childId === 'string' ? identity.childId : ''
		const name = typeof identity?.name === 'string' ? identity.name : ''
		const role = typeof identity?.role === 'string' ? identity.role : ''
		if (childId === '' || name === '' || role === '') return
		spawnedIdentities.delete(childId)
		spawnedIdentities.set(childId, { name, role })
		if (spawnedIdentities.size > SPAWNED_IDENTITY_MAX) {
			const oldest = spawnedIdentities.keys().next().value
			if (oldest !== undefined) spawnedIdentities.delete(oldest)
		}
	}
	const memberIdentityOf = (agent) => {
		const teams = typeof ctx.get === 'function' ? ctx.get('agentTeams') : undefined
		let membership
		try {
			membership = teams?.tryMembership?.(agent)
		} catch {
			membership = undefined
		}
		/** 成员名的唯一正文是宿主的 `subagents.namesOf`（ADR-001 决策 2）；空窗期才看 spawn 兜底缓存。 */
		const resolve = () => {
			const nameInfo = agentNameInfoOf(ctx, agent)
			if (nameInfo.name !== '') return { name: nameInfo.name, role: NL.roleOfName(nameInfo.name, roles), source: 'roster', error: '' }
			const cached = spawnedIdentities.get(typeof agent?.id === 'string' ? agent.id : '')
			if (cached !== undefined) return { name: cached.name, role: cached.role, source: 'cache', error: '' }
			if (nameInfo.error !== '') {
				const trackable = agent !== null && typeof agent === 'object'
				if (!trackable || !warnedNameAgents.has(agent)) {
					if (trackable) warnedNameAgents.add(agent)
					ctx.logger?.warn?.('team-ops 运行时：成员名解析失败（' + nameInfo.error + '）')
				}
			}
			return { name: '', role: '', source: 'none', error: nameInfo.error }
		}
		const none = { isMember: false, isSubagent: false, pending: false, name: '', role: '', source: 'none', error: '' }
		/**
		 * **名可读、但反读不出角色**时的那一步（复核低-1/低-2 的修法）：只有这一种情况才查 spawn 兜底缓存。
		 *
		 * 两个真实来源：① `roles` 是 apply 时快照 —— **apply 之后新增的角色**（`define`（kind=role） / `npm run role:new`）
		 * 反查不到；② 窗口期名册给的是**非角色形名**（如 session id）。命中 ⇒ 是本插件建出来的成员：
		 * **名字以名册为准**、角色用出生时那一格；未命中 ⇒ 普通子代理（空串，**不许**给待定块误伤）。
		 * @returns 成员身份或 `null`（未命中）。
		 */
		const memberFromSpawnCache = (agent, who) => {
			const cached = spawnedIdentities.get(typeof agent?.id === 'string' ? agent.id : '')
			if (cached === undefined) return null
			return { isMember: true, isSubagent: true, pending: false, name: who.name, role: cached.role, source: 'cache-role', error: '' }
		}
		if (membership !== null && typeof membership === 'object' && membership.role === 'teammate') {
			// **宿主说它是队员** ⇒ 判档语义与原实现一致（isMember 恒真）；读不到名字/角色时输出"身份待定"块。
			// 名可读、角色缺（运行时新增的角色）时同样先查 spawn 兜底 —— 否则队员会被判"待定"，等于不知道自己是谁。
			const who = resolve()
			if (who.name !== '' && who.role === '') {
				const cached = memberFromSpawnCache(agent, who)
				if (cached !== null) return { ...cached, isSubagent: false }
			}
			return { isMember: true, isSubagent: false, pending: who.name === '' || who.role === '', ...who }
		}
		if (membership !== null && membership !== undefined) return none
		const parentId = agent?.session?.header?.parentSession
		if (typeof parentId !== 'string' || parentId === '') return none
		const who = resolve()
		// **名字读不出 ⇒ 团队语境里判不了**，给显式的「身份待定」块（ADR-001 决策 3）。
		if (who.name === '') return { isMember: false, isSubagent: true, pending: true, ...who }
		if (who.role !== '') return { isMember: true, isSubagent: true, pending: false, ...who }
		// **名可读、角色反读不出**：先查 spawn 兜底（见 `memberFromSpawnCache`）；未命中 = 普通子代理（空串）。
		const fromCache = memberFromSpawnCache(agent, who)
		if (fromCache !== null) return fromCache
		return { isMember: false, isSubagent: true, pending: false, ...who }
	}
	/** 「身份待定」块（ADR-001 决策 3）：写清缺什么、怎么恢复；确定性纯文本（不写时间戳/计数、无 Markdown）。 */
	const pendingIdentityTextOf = (identity) => {
		const missing = identity.name === '' ? '成员名（宿主 subagents.namesOf 在装配这一刻还没有值，进程内的 spawn 兜底缓存里也没有它）' : '角色 id（成员名读得出，但反读不出角色）'
		return [
			`这个 agent 的团队身份待定。它在团队语境里（${identity.isMember ? '宿主说它是团队成员' : '有父会话'}），但这一轮读不到${identity.name === '' ? '成员名' : '角色'}，所以角色 id、ROLE.md 路径、专属技能行这一轮都给不出。`,
			`缺的是${missing}。${identity.error === '' ? '' : `原因是${identity.error}。`}`,
			`至于怎么恢复，等下一次装配，宿主在成员第一次活跃之后才把名字落定，下一轮通常就有了；下一轮仍为空（或重启后仍为空）就报告协调者（member_send target "${LEAD_TARGET}"），这是宿主 namesOf 的能力缺口，不要靠猜名字补（猜出来的身份比没有更危险）。`,
		].join('\n\n')
	}
	/** 全局策略段：与宿主原生 `team:policy` 同形 —— 一份 section，按装配时传进来的 agent 定文本。 */
	const policyTextForAgent = (agent) => {
		if (agent === undefined || agent === null) return ''
		const identity = memberIdentityOf(agent)
		if (identity.isMember) return teamPolicyTextFor('member')
		// 非团队成员的子代理不注入团队策略（原生 `team:policy` 对未启用的 agent 返回空）。
		if (identity.isSubagent) return ''
		return teamPolicyTextFor('lead')
	}
	/**
	 * **身份段**（ADR-001 决策 1）：每次装配按 `context.agent` 现算；不写进任何消息。
	 * 协调者 / 非成员子代理 / 无 agent 的诊断装配 = 空串；成员 = 身份块；团队语境里读不出名字 = 待定块。
	 * **整体不抛**（ADR-001 决策 6）：读盘失败转成可读文本。
	 */
	const identityTextForAgent = (agent) => {
		if (agent === undefined || agent === null) return ''
		try {
			const identity = memberIdentityOf(agent)
			if (identity.pending) return pendingIdentityTextOf(identity)
			if (!identity.isMember) return ''
			const workspace = agent.session?.header?.cwd
			const workdir = typeof workspace === 'string' && workspace !== '' ? workspace : undefined
			const role = typeof identity.role === 'string' ? identity.role : ''
			const record = roleRecordFor(role, workdir)
			// 记录读不到时只给候选路径 + 「读不到」（`rolePersonaOf` 的 `null` 分支），不抛、不编正文。
			return rolePersonaOf(record, { name: identity.name, roleId: role, roleFile: roleFileCandidateOf(role, workdir) })
		} catch (error) {
			return identityFailureTextOf(error)
		}
	}

	/** 装两段 systemPrompt（策略 / 身份）；顺序与 order 都在这里，装配顺序不变。 */
	const installSections = () => {
	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: 'company:policy',
				order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY'),
				text: (context) => policyTextForAgent(context?.agent),
			}),
		'team-ops.policy()',
	)
	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: 'team-ops:identity',
				// 紧挨 `company:policy`（ADR-001 决策 1）：身份排在策略前面会让成员先读到"你是谁"再读纪律，
				// 但策略段的第一句正是用来钉读者的 —— 先钉读者、再给身份，读起来不会反过来。
				order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY') + 1,
				interpolate: false,
				text: (context) => identityTextForAgent(context?.agent),
			}),
		'team-ops.identity()',
	)

	}
	return { memberIdentityOf, pendingIdentityTextOf, rememberMemberIdentity, installSections }
}
