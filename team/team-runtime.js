/**
 * 一人公司团队 —— **运行时层**：把 DSH 内置「智能体团队」(Agent Teams) 的机制搬进本产品的文件。
 *
 * 与 `company-gate.js`（制度层）的分工：本文件只管**谁在跑、怎么被叫起来、活怎么从板上到人手上**，
 * 所有文件读写都经 `runtimeBridge` 走那一份事务层（同一模块单例 ⇒ 同一文件只有一个写队列）。
 *
 * 对齐清单（内置 Agent Teams → 本插件，**语义对齐、名字自持**；全插件注册面共 13 个工具，本层 8 个）：
 *   spawn_teammate        → member_spawn       具名、可续聊的成员；本产品多一个 `role`（现场枚举的角色之一）
 *   send_message          → member_send        持久邮箱 + 立即投递（运行中在最近步边界 steer，空闲即唤醒）
 *   wait_agent            → （直接用宿主 `wait_agent`，插件不再包）
 *   team_task_*           → board_task         共享任务板（三态 + CAS 版本号 + 依赖门禁，见 company-gate.js）
 *   本产品独有的几个        → member_defaults / role_admin / team_status / human_words / define / check_artifact
 *
 * **本文件没有实现这三件**（别照旧注释去找）：`member_interrupt`（打断人）、成员空闲自动续领、
 * 冷恢复 —— 它们当年建立在本插件自建的邮箱 / 名册 / 文件看板之上，那半边已经删掉；成员的排队、
 * 唤醒与恢复由宿主原生那一层负责。
 *
 * 为什么名字不一样：内置那九个工具注册在**每个 agent 自己的作用域**（它的 `tryMembership` 把每个
 * 普通会话都判成 Lead），而作用域解析里「自己的层永远赢」；预设层的重名工具会被静默遮蔽，
 * 于是重名只会得到一个"看起来装了、其实没生效"的插件。所以本插件的工具自持一名，
 * 但**形状与语义逐条对齐**；名册本身只在原生 `list_agents` 里读（本插件不再注册名册工具）。
 *
 * 三条纪律（与内置同一条）：
 *   1. **生人与转派活只有协调者能做**（`member_spawn`；转派走 `board_task action=reassign`）——
 *      成员之间可以互相发消息、可以抢活，但不能凭空造人。
 *   2. **名字不重用**：成员名按 `<角色 id>-<序号>` 现算，已用过的号不再给下一位。
 *   3. **进程内保证**：重试 + 去重，never 跨进程 exactly-once；多进程同时操作同一团队不受支持。
 *
 * 装载形状由 `cordis.patch.yml` 那唯一的宿主行决定：`lib/board-view.host.js` 在服务就绪后
 * 自己 apply 制度层与本层（见 `mountTeamEngines`），不新增指向本包的 loader entry。
 */


import { runtimeBridge as B } from './company-gate.js'
import { isTeammateOf } from '../lib/coordinator-gate.js'
import { NO_REMOVAL_NOTE, POLICY_CHAR_BUDGET, POLICY_RULES, TOOL_MAPPING, baselinePath, baselineVersionOf, pluginVersionOf, positioningOfRole, roleDefinitionOf, roleFileCandidateOf, rolePersonaOf, roleRecordFor, teamPolicyText, teamPolicyTextFor } from '../lib/role-persona.js'

// 角色 persona / 基线 / 团队策略段仍是引擎对外的正文，这里 re-export 保留导出面。
export { NO_REMOVAL_NOTE, POLICY_CHAR_BUDGET, POLICY_RULES, TOOL_MAPPING, baselinePath, baselineVersionOf, positioningOfRole, roleDefinitionOf, roleFileCandidateOf, rolePersonaOf, roleRecordFor, teamPolicyText, teamPolicyTextFor }
import { ROLE_ORIGIN_FACET_LABEL, createRole, customizeRole, disabledRolesOf, editRole, emptyRolesLedger, emptyRosterLedger, hiddenRolesOf, removeRole, restoreRole, roleCatalog, roleDefinitionTextOf, roleRecords, roleRecordsFor, roleRootRecords, roleRosterLine, rolesViewOf, rosterLedgerOf, setRoleEnabled, userRolesRoot } from '../lib/role-store.js'

// 角色枚举与写盘仍是引擎对外正文，这里 re-export 保留导出面。
export { ROLE_ORIGIN_FACET_LABEL, createRole, customizeRole, disabledRolesOf, editRole, emptyRolesLedger, emptyRosterLedger, hiddenRolesOf, removeRole, restoreRole, roleCatalog, roleDefinitionTextOf, roleRecords, roleRecordsFor, roleRootRecords, roleRosterLine, rolesViewOf, rosterLedgerOf, setRoleEnabled, userRolesRoot }
import { commaListOf, dutyOfSkillText, parseFrontMatter, patchRoleText, roleTextOf, titleOfSkillText, whenOfSkillDescription, withoutFrontMatter } from '../lib/role-text.js'

// 角色定义文本的构造/解析仍是引擎对外正文，这里 re-export 保留导出面。
export { commaListOf, dutyOfSkillText, parseFrontMatter, patchRoleText, roleTextOf, titleOfSkillText, whenOfSkillDescription, withoutFrontMatter }
import { AVATAR_FILE_NAMES, AVATAR_ICON_FALLBACK, AVATAR_TONES, ROLE_AVATAR_ICONS, ROLE_CATEGORY_BY_TONE, avatarFileIn, avatarOf, avatarToneOf } from '../lib/role-avatar.js'

// 头像/色调/分类回落仍是引擎对外的正文，这里 re-export 保留原有导出面。
export { AVATAR_FILE_NAMES, AVATAR_ICON_FALLBACK, AVATAR_TONES, ROLE_AVATAR_ICONS, ROLE_CATEGORY_BY_TONE, avatarFileIn, avatarOf, avatarToneOf }

import { registerMemberTools } from './runtime/members.js'
import { registerRoleTools } from './runtime/roles.js'
import { registerCollabTools } from './runtime/collab-tools.js'
import { registerDefineTools } from './runtime/define-tools.js'
import { registerPlanTool } from './runtime/plan.js'
import { registerMemoryTool } from './runtime/memory.js'
import { createIdentityRuntime } from './runtime/identity.js'
import { DEFAULT_MEMBER_FORK_PROVIDER, DEFAULT_MEMBER_PROVIDER, DEFAULT_ROSTER_EXCLUDED, defaultRosterOf, defaultRosterView, nextMemberNameFor, pruneSkillFromRoles, setMemberDisabled } from '../lib/member-engine.js'

// 默认清单与成员工具仍是引擎对外的正文，这里 re-export 保留导出面。
export { DEFAULT_ROSTER_EXCLUDED, defaultRosterOf, defaultRosterView, nextMemberNameFor, pruneSkillFromRoles, setMemberDisabled }

/** 幂等闸：**同一个运行时只挂一次**（`WeakMap`；值随子 fiber 经 `ctx.effect` 释放，见 `apply` 顶部）。 */
const teamRuntimeMounted = new WeakMap()

export const inject = ['fs', 'tools', 'systemPrompt', 'subagents', 'agents']

export { memoryToolDepsFor } from './runtime/memory.js'


// ── 工具装配 + 钩子安装 ──────────────────────────────────────────────────────

/** 插件配置的解析结果（缺省值写在一处）。 */
function resolveConfig(config) {
	return {
		memberProvider: typeof config.memberProvider === 'string' && config.memberProvider !== '' ? config.memberProvider : DEFAULT_MEMBER_PROVIDER,
		memberForkProvider: typeof config.memberForkProvider === 'string' && config.memberForkProvider !== '' ? config.memberForkProvider : DEFAULT_MEMBER_FORK_PROVIDER,
		executionPrompt: typeof config.executionPrompt === 'string' ? config.executionPrompt : '',
		skillsRoot: typeof config.skillsRoot === 'string' && config.skillsRoot !== '' ? config.skillsRoot : undefined,
	}
}

/**
 * 装配：成员面 / 任务面 / 制度那几个工具 + 一段团队策略。
 *
 * 与内置一样，**工具对每个团队成员可见**（协调者与成员同一套 schema）。为什么不做成"只给协调者
 * 注册"：成员得能互相发消息、能抢活、能等变化；把工具面按身份劈开，会让成员在需要协作时连话都说不出。
 * **门按工具分档**（判据的唯一正文是 `company-gate.js` 的 `coordinatorCheckOf`）：生人本来就由原生挡着
 * （`spawnTeammate` 对成员身份回 `only the Team Lead can create teammates`）；另外几条行政/写盘面的
 * 工具（`role_admin` 的 enable / disable / `board_task` 的登记与裁决那几档 / `human_words` 的 record /
 * `define`）在各自的 handler 里就地判调用者身份 —— 成员身份拿到的是**可读拒绝**，不是静默放行。
 */
export function apply(ctx, config = {}) {
	// **一进程只挂一次**（幂等）：两个半边现在由插件那条宿主行装载（`lib/board-view.host.js`），
	// 而用户预设根里那份**旧副本**可能还声明着它们 ⇒ 重挂会让同一批工具名注册两遍。
	// 第二次调用直接返回（并说明是谁赢了：先挂的那个）。
	// 幂等键取 `ctx.root`：同一运行时里**所有子 ctx 共用一个 root**，于是"宿主行挂一次 +
	// 用户预设根里那份旧副本又挂一次"这条路也会被挡住（工具名不会注册两遍）。
	// 值是本次挂载的标记：**随子 fiber 释放**（`ctx.effect`）。宿主行用 `ctx.inject(deps, child => apply(child))`
	// 装载，依赖变化时 cordis 会卸载并重跑回调（`cordis/src/registry.ts:169-176`）——
	// 旧闸不释放，重连之后这一层就再也挂不回来。
	let key = null
	try {
		key = ctx?.root ?? ctx
	} catch {
		key = null // ctx 不是对象（测试里的极端假件）⇒ 照挂，不做幂等
	}
	if (key !== null && key !== undefined) {
		if (teamRuntimeMounted.has(key)) {
			ctx.logger?.info?.('team-ops 运行时：这个运行时里已经挂过一次，跳过（幂等）。')
			return
		}
		const token = {}
		teamRuntimeMounted.set(key, token)
		try {
			if (typeof ctx.effect === 'function') {
				ctx.effect(() => () => {
					// 只释放**自己那一份**：新的挂载可能已经改过闸，旧 disposer 不许把新闸删掉。
					if (teamRuntimeMounted.get(key) === token) teamRuntimeMounted.delete(key)
				}, 'team-ops: 运行时幂等闸')
			}
		} catch {
			// 注册不了释放回调 ⇒ 退化成进程级闸（旧行为），不影响本次挂载。
		}
	}

	const resolved = resolveConfig(config)
	// **装载时建立首份交接快照**（没有那份文件才写）：快照原先是"看板改动之后才写"，
	// 于是只开过会话、只问过事的工作区**永远没有这个文件**（现场：人新开一个工作区，那里什么都没有）。
	// 钩在 `agent/created` 上：每个会话的主 agent 一出来就把这个工作区认下来；装载时已经在跑的也扫一遍。
	// **已存在就绝不动它**（判定与写入都在 `B.ensureHandoffSnapshot` 里那条事务队列内）。
	const ensureHandoff = (agent) => {
		if (agent === undefined || agent === null) return
		Promise.resolve(B.ensureHandoffSnapshot(ctx, { agent })).catch(() => undefined)
	}
	/**
	 * **成员侧原生写工具的收窄**（架构评审 e；宿主支持的最弱机制）：
	 * 成员拿到的原生 `team_task_*` 只保留查询（`team_task_list` / `team_task_get`），
	 * 写一律走 `board_task`（那条路有任务包写前校验与收口学习）。
	 * 身份判据**只有一处**：`lib/coordinator-gate.js` 的 `isTeammateOf`（① tryMembership
	 * ② 0.2.2 的 `isEnabled` ③ 父会话）。**不能只看 `tryMembership`**：0.2.2-rc.5 的
	 * `TeamService` 没有这个方法，只看它会让真宿主上成员从不被收窄（B1）。
	 * `ctx.tools.restrict` 只能落在 **agent 自己的 scoped ctx** 上（`dsh-tools/src/index.ts:162-183`），
	 * 且**工具名未知会抛** —— 退化路只 warn 一次，然后交给身份文本的策略约束
	 * （日志收窄、尝试不收窄：下一位成员仍会重试）。
	 * **协调者不动**（它用原生不是越权，只是少校验；本轮只收成员侧）。
	 * @param agent - `agent/created` 给的 agent，或装载时已在册的 agent。
	 */
	let restrictWarned = false
	const warnRestrictOnce = (reason) => {
		if (restrictWarned) return
		restrictWarned = true
		ctx.logger?.warn?.('team-ops 运行时：成员侧的原生写工具没收窄（' + reason + '），退化到策略约束；成员该走的写入口仍是 board_task。')
	}
	const restrictMemberNativeWrites = (agent) => {
		if (agent === undefined || agent === null) return
		let isTeammate = false
		try {
			isTeammate = isTeammateOf(ctx, agent)
		} catch {
			isTeammate = false
		}
		if (isTeammate !== true) return
		let scoped
		try {
			scoped = agent?.ctx?.tools
		} catch {
			scoped = undefined
		}
		if (scoped === undefined || scoped === null || typeof scoped.restrict !== 'function') {
			warnRestrictOnce('这个 agent 拿不到 scoped ctx 的 tools.restrict')
			return
		}
		try {
			scoped.restrict({ deny: ['team_task_create', 'team_task_update'] })
		} catch (error) {
			// **只收窄日志，不收窄后续尝试**：未知工具名是宿主版本的事，换一位成员可能仍失败；
			// 但不因一次失败就永久放弃后面所有成员（每位 agent 都会再试一次）。
			warnRestrictOnce('restrict 被宿主拒了：' + (error instanceof Error ? error.message : String(error)))
		}
	}
	try {
		if (typeof ctx.on === 'function') {
			ctx.on('agent/created', ({ agent }) => {
				restrictMemberNativeWrites(agent)
				ensureHandoff(agent)
			})
		}
		// **装载时已经在跑的 agent 也收窄一次**（`agent/created` 只覆盖之后出现的）。
		const live = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
		const listed = live !== undefined && live !== null && typeof live.list === 'function' ? live.list() : []
		for (const agent of Array.isArray(listed) ? listed : []) {
			restrictMemberNativeWrites(agent)
			ensureHandoff(agent)
		}
	} catch {
		// 钩子挂不上不该影响装载（拿不到 agent 列表的嵌入形态就是这一支）——快照退化成"看板改动后才有"，
		// 成员侧原生写收窄也退化到策略约束。
		ctx.logger?.warn?.('team-ops 运行时：agent/created 钩子没挂上，交接快照将只在看板改动后写，成员侧原生写工具也退化为策略约束。')
	}
	const roles = roleCatalog(resolved.skillsRoot)
	// **默认队友清单**（现场枚举，只给定位）：`member_defaults` 与面板读的是同一份。
	// 注入段里**没有**「可叫的队友」清单（U-07 起删），所以这里不需要为提示词留一份装载快照；
	// 工具那两条路（`member_defaults` / `member_spawn` 的角色校验）用 `rosterSource` **每次现枚举**
	// —— 面板上刚加的角色因此马上叫得动。`roles` 快照只给身份段做「成员名 → 角色」反读用。
	const rosterSource = { catalog: () => roleCatalog(resolved.skillsRoot), roster: () => defaultRosterOf(resolved.skillsRoot) }

	const identityRuntime = createIdentityRuntime(ctx, { roles })
	identityRuntime.installSections()
	registerMemberTools(ctx, { rosterSource, resolved, rememberMemberIdentity: identityRuntime.rememberMemberIdentity })




	registerRoleTools(ctx)





	registerCollabTools(ctx)


	registerDefineTools(ctx)


	// `member_wait` 已退役：宿主 `wait_agent` 覆盖同一能力，插件不再包一层。


	// **旧的调度钩子已经摘掉**：成员与任务都在 DSH 原生 Agent Teams 里（排队、唤醒、冷恢复由宿主负责）。
	// 这些钩子当年是为「本插件自建的名册 / 邮箱 / 任务板」服务的，留着只会在每次状态边白白读盘。
	// 这一层现在只做两件事：注册工具（成员面 / 任务面 / 制度）与往系统提示里放策略段。


	// **没有"冷恢复 / 自动续领"这两条**：它们当年建立在本插件自建的名册 / 邮箱 / 文件看板之上，
	// 而那半边已经删了（成员与任务都在 DSH 原生 Agent Teams 里，排队、唤醒、冷恢复由宿主负责）。
	// 这条路径原先调用了一个**全仓没有定义的函数**（调用处还在 try/catch 里，失败只进 logger），
	// 而启动日志照样宣告"冷恢复 开" —— 一个默认开启、日志说开着、实际从未生效的功能比没有它更贵，
	// 所以整条栈连同那句日志一起删掉：日志只说这一层真做了的事。
	registerPlanTool(ctx)

	registerMemoryTool(ctx, { skillsRoot: resolved.skillsRoot })

	ctx.logger?.info?.(
		`team-ops 运行时已装载（v${pluginVersionOf()}）：角色名册 ${roles.length} 个（${roleRosterLine(roles)}）；成员提供方 ${resolved.memberProvider}。`
	)
}
