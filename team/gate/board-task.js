/**
 * **原生看板任务 handler**（U-13 S4：从 `team/gate/board.js` 再拆一层，单文件 ≤ 约 275 行）。
 *
 * 只做动作翻译、回执组装、改派门铃与收口检查；CAS 版本号、执行代、依赖门禁都在原生那一侧。
 * 注册面在 `board.js`（`team_status` / `board_task` 的 schema 与顺序），这里只有 handler。
 */
import { assignmentGuardOf } from '../../lib/assignment.js'
import { sessionTagOf, structuredExists, structuredPathOf } from '../../lib/checkpoint.js'
import { failureReason, optionalText, requireText, workspaceRootOf } from '../../lib/ledger-store.js'
import { readRoster } from '../../lib/roster.js'
import { TASK_PACKAGE_DESCRIPTION_MAX, readTaskPackage } from '../../lib/task-package.js'
import * as NL from '../native-layer.js'
import { COORDINATOR_ONLY_TASK_ACTIONS, coordinatorCheckOf } from './coordinator.js'
import { handoffReceiptOf, recordHandoff, teamRootOf } from './handoff-snapshot.js'

function nativeActionOf(action) {
	return action === 'update' ? 'edit' : action
}

/** 原生没有的那几个动作：写清"用它哪一档代替"，而不是含糊拒绝。 */
const NATIVE_TASK_REFUSALS = {
	submit: '原生任务板没有"交出待验收"这一档（只有 待办 / 进行中 / 已完成）：干完直接 `complete`；需要独立复核就另开一条任务派给复核的角色。',
	accept: '原生任务板没有"验收通过"这一档：复核结论写进回报或另开一条任务记录，任务本身用 `complete` 收口。',
	reject: '原生任务板没有"打回"这一档：把打回理由 `member_send` 给执行者（或 `edit` 任务描述），任务留 `in_progress`。',
	view: '原生任务板不需要另生成视图文件：面板那一档就是视图（端点 `/company-board/api/team-tasks`）。',
}

/**
 * 原生任务编号的形状（读自宿主：``TeamTaskId(`task-${state.nextTaskNumber}`)``）。
 * 拿它既能给调用方一句"正确形状是什么"，也能把"编号写错"与"任务真不存在"分开。
 */
const NATIVE_TASK_ID_RE = /^task-\d+$/

/**
 * 原生能表达的任务状态：**三档**（`pending` / `in_progress` / `completed`）。
 * 中文那三档是同一件事的另一种写法（工具面同时认）；`待验收` / `已打回` / `submitted` / `rejected`
 * 是**本产品文件看板**的制度档，原生没有对应物 —— 它们在这里会被明确拒绝，而不是安静地回 0 条。
 */
const NATIVE_STATUS_FILTERS = {
	pending: 'pending',
	in_progress: 'in_progress',
	completed: 'completed',
	待办: 'pending',
	进行中: 'in_progress',
	已完成: 'completed',
}

/**
 * 编号给错 / 任务读不到时补「下一步」：原生只说 `team task "X" not found`，照着错形状试的人会反复。
 * U-14：保留原错误事实（含原生原文），只追加可执行下一步（查哪里 + 什么形状）。
 */
function boardErrorOf(id, reason) {
	const text = reason ?? '原生任务板没有回原因'
	const next = '下一步：先用 `board_task action=query`（或 `team_task_list`）查现有编号与状态，再按原样传 `id`（形状 `task-<n>`）。'
	if (typeof id === 'string' && id !== '' && !NATIVE_TASK_ID_RE.test(id)) {
		return `${text} —— 原生任务编号的形状是 \`task-<n>\`（例如 task-7），不是 T-<序号>；\`id\` 请照 board_task action=query（或 team_task_list）读到的原样传。${next}`
	}
	return `${text} —— ${next}`
}

// ── 任务包 v1（报告 §4：块嵌在 description，单源仍在原生任务） ─────────────────
//
// 三条口径，全部落在这一处（解析与字段形状在 `lib/task-package.js`）：
//   · **写之前**校验：块有错 ⇒ 不落盘、回执给可读原因；**没有块** ⇒ 迁移期只告警，照写（旧任务兼容）；
//   · **读**（query / get）回执带 `package` 与 `packageMissing`，坏块把原因放 `packageWarnings`；
//   · **收口**（complete）不自动建复核卡：`review` 非 none 且板上找不到关联卡 ⇒ 回 `reviewRequired`。

/**
 * register / 带 description 的 edit 的**写前**校验。
 * @param description - 即将写进原生任务的那段说明。
 * @returns `{ error, package, packageMissing, warnings }`；`error` 非 `null` 即**不写盘**。
 */
function packageForWriteOf(description) {
	if (description.length > TASK_PACKAGE_DESCRIPTION_MAX) {
		return { error: `description ${description.length} 字符，超过原生 16384 字符的上限：先删冗余再登记。`, package: null, packageMissing: true, warnings: [] }
	}
	const info = readTaskPackage(description)
	if (info.errors.length > 0) {
		return { error: `任务包校验未通过，**没有写盘**：${info.errors.join('；')}`, package: null, packageMissing: true, warnings: info.warnings }
	}
	// 无块的旧写法：迁移期**只告警不拒**（报告 §4.3 的兼容条款）。
	// **解析 / 校验的 warnings 也要带回成功回执**（未知字段、多块）：只在失败分支给等于把它们吞了。
	const warnings = [...info.warnings]
	if (info.packageMissing) {
		warnings.unshift('description 里没有任务包 v1 块（迁移期只告警、不拒）：补 `<!-- team-task:v1 {json} -->` 后，query / get / 面板协作读数才能精确判定。')
	}
	return { error: null, package: info.package, packageMissing: info.packageMissing, warnings }
}

/** 一条任务在**读回执**里的任务包那一份（`package` / `packageMissing` / 可读原因）。 */
function packageFieldsOf(description) {
	const info = readTaskPackage(description)
	return {
		package: info.package,
		packageMissing: info.packageMissing,
		...(info.warnings.length === 0 ? {} : { packageWarnings: info.warnings }),
	}
}

/**
 * 收口时的任务包检查：**只告警与提示，不拦收口**（v1 不自动建复核卡）。
 * @returns `{ warnings, reviewRequired }`：`reviewRequired` 为 `null` 表示不需要（或已有关联卡）。
 */
async function completionPackageOf(ctx, caller, id, info) {
	const warnings = []
	if (info.packageMissing) {
		const reason = info.errors.length > 0 ? `任务包不可用（${info.errors.join('；')}）` : '没有任务包 v1 块'
		warnings.push(`任务已完成，但${reason} —— evidence 无法机核；迁移期只告警，不拦收口。`)
		return { warnings, reviewRequired: null }
	}
	const review = typeof info.package.review === 'string' ? info.package.review.trim() : ''
	if (review === '' || review.toLowerCase() === 'none') return { warnings, reviewRequired: null }
	const listed = await NL.boardCall(ctx, caller, 'list', {})
	const tasks = listed.ok === true && Array.isArray(listed.value) ? listed.value : null
	if (tasks === null) {
		// **读不到 ≠ 没有**：不确定是否已有关联卡时照实说读不到，并给出建卡下一步。
		warnings.push(`复核那一格写了 ${review}，但这次读不到任务板，无法确认复核卡是否已建（读不到 ≠ 没有）：${listed.reason ?? '未知原因'}`)
		return { warnings, reviewRequired: reviewRequiredOf(review, id) }
	}
	if (reviewCardOf(tasks, id) !== null) return { warnings, reviewRequired: null }
	return { warnings, reviewRequired: reviewRequiredOf(review, id) }
}

/** `reviewRequired` 的回执形状：点名角色、任务号与**可照做的下一步**（v1 不自动建卡）。 */
function reviewRequiredOf(role, id) {
	return {
		role,
		task: id,
		next: `v1 不自动建卡：另开一条复核卡 —— \`board_task action=register subject="复核 ${id}" description="…（写明复核角色 ${role}、本期实现见 ${id}；subject / description 里带「复核」并点名 ${id}）…"\`。本任务之后就不再报 reviewRequired。`,
	}
}

/**
 * 板上是否已有**关联这条任务的复核卡**。
 * 判据（写在这里，v1 的唯一口径）：另一条任务的 subject / description 里**点名了本任务号**，
 * 且带「复核 / 审查 / review」字样 —— 复核卡本来就是这么写的，不再另立关联字段（那会是第二本账）。
 */
function reviewCardOf(tasks, id) {
	const token = new RegExp(`(^|[^A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_-]|$)`)
	for (const task of tasks) {
		if (task === null || typeof task !== 'object' || task.id === id) continue
		const text = `${task.subject ?? ''}\n${task.description ?? ''}`
		if (!token.test(text)) continue
		if (/复核|审查|review/i.test(text)) return task
	}
	return null
}


/** `board_task`：把动作转给原生任务板。 */
export async function nativeBoardTask(ctx, exec, args) {
	const caller = exec?.agent
	const action = String(args.action ?? '')
	// **按动作分档**：登记与裁决只有协调者能做；执行者的日常（认领 / 释放 / 收口 / 读）不设门。
	if (COORDINATOR_ONLY_TASK_ACTIONS.has(action)) {
		const identity = coordinatorCheckOf(ctx, caller, {
			tool: `board_task action=${action}`,
			why: '登记与裁决（建条 / 转派 / 删条 / 设依赖 / 改字段 / 重开）是协调者的事，不归执行者',
		})
		if (identity.ok !== true) return { ok: false, error: identity.reason }
	}
	if (Object.hasOwn(NATIVE_TASK_REFUSALS, action)) return { ok: false, error: NATIVE_TASK_REFUSALS[action] }
	if (action === 'register') {
		const subject = requireText(args.subject ?? args.description, 'subject')
		const description = optionalText(args.description, 'description') ?? subject
		// **写之前校验任务包**：块有错就一个字节都不落（回执带原因）；无块只告警（迁移期兼容）。
		const checked = packageForWriteOf(description)
		if (checked.error !== null) return { ok: false, error: checked.error, packageMissing: true }
		const called = await NL.boardCall(ctx, caller, 'create', {
			subject,
			description,
			blockedBy: Array.isArray(args.blocked_by_tasks) ? args.blocked_by_tasks : [],
			writeScopes: Array.isArray(args.write_scopes) ? args.write_scopes : [],
		})
		if (called.ok !== true) return { ok: false, error: called.reason }
		// **每次成功改动之后顺手写交接快照**（复用既有账本管道）：新会话要能接得上这本账。
		const handoff = handoffReceiptOf(await recordHandoff(ctx, exec))
		const registerWarnings = [...checked.warnings, ...(handoff.warnings ?? [])]
		return {
			ok: true,
			task: called.value,
			source: 'DSH 原生 Agent Teams 任务板',
			package: checked.package,
			packageMissing: checked.packageMissing,
			...(handoff.handoff === undefined ? {} : { handoff: handoff.handoff }),
			...(registerWarnings.length === 0 ? {} : { warnings: registerWarnings }),
		}
	}
	if (action === 'query') {
		const called = await NL.boardCall(ctx, caller, 'list', {})
		if (called.ok !== true) return { ok: false, error: called.reason }
		let rows = Array.isArray(called.value) ? called.value : []
		const wantStatus = optionalText(args.filter_status, 'filter_status')
		if (wantStatus !== undefined) {
			// **枚举外取值给一句可读说明**，而不是回一份没过滤的表或一个 0 条（"0 条"会被读成"没有待办"）。
			const native = NATIVE_STATUS_FILTERS[wantStatus]
			if (native === undefined) {
				return {
					ok: false,
					error: `filter_status 只认 ${Object.keys(NATIVE_STATUS_FILTERS).join(' / ')}（收到 ${JSON.stringify(wantStatus)}）。原生任务只有三档（pending / in_progress / completed）；「待验收」「已打回」是本产品文件看板的制度档，原生没有对应物，所以按它们过滤在这里没有意义。`,
				}
			}
			rows = rows.filter((row) => row?.status === native)
		}
		const wantOwner = optionalText(args.filter_owner, 'filter_owner')
		// 原生任务视图里负责人那一格叫 `ownerName`（不是 `owner`）—— 照着它筛，否则永远筛出空表。
		if (wantOwner !== undefined) rows = rows.filter((row) => (row?.ownerName ?? '') === wantOwner)
		// 「可认领」用**原生算好的那一格**（`ready` = 待办且依赖全部已完成），本文件不再自己推一遍。
		if (args.ready === true) rows = rows.filter((row) => row?.ready === true)
		// 每行带上解析后的任务包（只读派生，原生行原样保留）：缺块 / 坏块的旧任务照列，不隐藏。
		return { ok: true, count: rows.length, rows: rows.map((row) => ({ ...row, ...packageFieldsOf(row?.description) })), source: 'DSH 原生 Agent Teams 任务板' }
	}
	if (action === 'get') {
		const id = requireText(args.id, 'id')
		const called = await NL.boardCall(ctx, caller, 'get', { id })
		if (called.ok !== true) return { ok: false, error: boardErrorOf(id, called.reason) }
		return { ok: true, task: called.value, ...packageFieldsOf(called.value?.description) }
	}
	const id = requireText(args.id, 'id')
	// **收口先读一眼任务包**（原生 update 只回更新后的行，但读一次才能拿到写前的 description）：
	// 读不到不拦收口（原生 update 自己会报错），只是这次不给包相关的检查结论。
	let completingPackage = null
	// 读不到任务包时**给一条可读告警**（不是静默跳过检查）：否则"复核 / evidence 检查这次没做"看不出来。
	let completingPackageUnreadable = null
	// 收口前的那一行也留一份：学习 pass 要 task 的 description / subject / ownerName，
	// 原生 update 只回更新后的行，若它少带这几格就用收口前读到的补（不猜，只补读到的）。
	let completingTask = null
	if (action === 'complete') {
		const before = await NL.boardCall(ctx, caller, 'get', { id })
		if (before.ok === true && before.value !== null && typeof before.value === 'object') {
			completingTask = before.value
			completingPackage = readTaskPackage(before.value.description)
		} else completingPackageUnreadable = before.ok === true ? '原生没有返回任务行' : String(before.reason ?? '原生没给原因')
	}
	// **edit / update 带 description 时写前校验**：块有错一个字节都不落（无块旧写法只告警，照写）。
	let packageWrite = null
	if ((action === 'edit' || action === 'update') && typeof args.description === 'string') {
		packageWrite = packageForWriteOf(args.description)
		if (packageWrite.error !== null) return { ok: false, error: packageWrite.error, packageMissing: true }
	}
	const fields = { taskId: id, action: nativeActionOf(action) }
	if (args.expected_revision !== undefined) fields.expectedRevision = args.expected_revision
	if (args.assignee !== undefined) fields.owner = args.assignee
	if (args.owner !== undefined) fields.owner = args.owner
	if (args.subject !== undefined) fields.subject = args.subject
	if (args.description !== undefined) fields.description = args.description
	if (args.write_scopes !== undefined) fields.writeScopes = args.write_scopes
	if (args.blocked_by_tasks !== undefined) fields.blockedBy = args.blocked_by_tasks
	// **改归属前先读一眼旧归属**：通知只在"真的换了人"时发（改派给同一个人 = 无操作，不发）。
	// 读失败**不挡改动**（读不到就是"不知道旧归属"⇒ 按"要发"处理，宁可多发一条也别让门铃哑掉）。
	let previousOwner = null
	let previousOwnerKnown = false
	let guard = null
	if (fields.owner !== undefined) {
		const before = await NL.boardCall(ctx, caller, 'get', { id })
		if (before.ok === true && before.value !== null && typeof before.value === 'object') {
			previousOwner = typeof before.value.ownerName === 'string' ? before.value.ownerName : ''
			previousOwnerKnown = true
		}
		// **派发前的校验与冲突检测**：重复分配 / 他人误派 / 已完成 / 缺 CAS 一律阻止；其余给风险提示。
		const listed = await NL.boardCall(ctx, caller, 'list', {})
		const allTasks = listed.ok === true && Array.isArray(listed.value) ? listed.value : []
		const teammates = await NL.listTeammates(ctx, caller)
		const members = teammates.ok === true && Array.isArray(teammates.rows)
			? teammates.rows.map((row) => String(row?.name ?? '')).filter((name) => name !== '')
			: null
		guard = assignmentGuardOf({
			task: before.ok === true ? before.value : null,
			targetOwner: fields.owner,
			expectedRevision: args.expected_revision,
			handover: args.handover === true,
			allTasks,
			members,
			id,
		})
		if (guard.ok !== true) {
			return { ok: false, error: guard.conflict.message, conflict: guard.conflict, risks: guard.risks }
		}
	}
	const called = await NL.boardCall(ctx, caller, 'update', fields)
	if (called.ok !== true) return { ok: false, error: boardErrorOf(id, called.reason) }
	// **改派不等于叫它开工**（治根，见 `reassignNoticeOf`）：真换了归属 ⇒ 顺手投递一条最小通知。
	const reassign = await reassignNoticeOf(ctx, exec, caller, { action, id, task: called.value, previousOwner, previousOwnerKnown })
	// 同上：认领 / 收口 / 转派 / 设依赖……**每一次成功改动**都刷新快照（快照是派生物，失败只警告）。
	const handoff = await recordHandoff(ctx, exec)
	// **收口时看一眼检查点**（人的设计：检查点缺失要可见，不阻断）。
	// 原生 `team_task_update` 收口不经过这里 —— 那一路由事件监听在快照里标记（见 `session-watch`）。
	// 检查点按**团队根会话**隔离（原生任务编号只在会话内唯一）：成员收口时也要落到 Lead 那一份。
	// **解析只此一处**（`teamRootOf`）：与 `team_checkpoint` 的落点同一函数 —— 两套解析分叉过，
	// 成员写了检查点仍被判「没有检查点」（verification-003 §六 #13）。
	const root = teamRootOf(ctx, caller)
	const rootSessionId = root?.sessionId ?? ''
	const checkpoint = action === 'complete' ? await checkpointStateOf(workspaceRootOf(exec), rootSessionId, id) : null
	// **收口的任务包检查**：只告警 + 提示另开复核卡，不自动建卡、不拦收口（报告 §4.3）。
	const completion = action === 'complete' && completingPackage !== null ? await completionPackageOf(ctx, caller, id, completingPackage) : null
	const warnings = []
	if (handoff.ok !== true) warnings.push(`交接快照没写成功（不影响这次看板改动）：${handoff.reason}`)
	if (packageWrite !== null) warnings.push(...packageWrite.warnings)
	if (completingPackageUnreadable !== null) {
		warnings.push(`任务已完成，但收口前**读不到**任务包（原因：${completingPackageUnreadable}）—— 复核 / evidence 检查这次未做；读不到 ≠ 没有，重启或重试后再核。`)
	}
	if (completion !== null) warnings.push(...completion.warnings)
	if (checkpoint !== null && checkpoint.present === null) warnings.push(`任务已完成，但**读不到**检查点（原因：${checkpoint.reason ?? '未知'}）—— 这不等于没有；先确认工作区，再补一份更稳。`)
	else if (checkpoint !== null && checkpoint.present !== true) warnings.push(`任务已完成，但没有检查点：先写一个（team_checkpoint action=write task=${id} …）再收口更好交接。`)
	// **收口后的学习 pass**（设计 §四）：只把结果放进回执 `learning` 一格；超时 / 失败只告警，
	// **不改变 ok / 状态 / 其余回执字段**（学习是增量的，角色记忆写不进去不该让收口变成失败）。
	const learning = action === 'complete' && called.ok === true ? await learningPassOf(ctx, exec, caller, { id, task: mergedTaskOf(completingTask, called.value), checkpoint }) : null
	return {
		ok: true,
		task: called.value,
		...(packageWrite === null ? {} : { package: packageWrite.package, packageMissing: packageWrite.packageMissing }),
		...(action !== 'complete' || completingPackage === null ? {} : { package: completingPackage.package, packageMissing: completingPackage.packageMissing }),
		...(completion === null || completion.reviewRequired === null ? {} : { reviewRequired: completion.reviewRequired }),
		...(guard === null ? {} : { assignment: guard.assignment, risks: guard.risks }),
		...(reassign === null ? {} : { notified: reassign.notified, ...(reassign.note === undefined ? {} : { notifyNote: reassign.note }) }),
		...(handoff.ok === true ? { handoff: { file: handoff.file, at: handoff.at, counts: handoff.counts } } : {}),
		...(checkpoint === null ? {} : { checkpoint }),
		...(learning === null ? {} : { learning }),
		...(warnings.length === 0 ? {} : { warnings }),
	}
}

/** 收口回执里的任务行：以原生 update 的返回为准，缺的 `subject / description / ownerName` 用收口前读到的那一行补。 */
function mergedTaskOf(prior, updated) {
	const row = updated !== null && typeof updated === 'object' ? updated : {}
	const before = prior !== null && typeof prior === 'object' ? prior : {}
	const pick = (key) => (typeof row[key] === 'string' && row[key] !== '' ? row[key] : before[key])
	return {
		...before,
		...row,
		subject: pick('subject'),
		description: pick('description'),
		ownerName: pick('ownerName'),
	}
}

/** 任务 owner 的成员名 → 角色 id（取名约定与薄层同一处；读不到给空串，**不猜**）。 */
function roleOfTaskOwnerOf(ownerName, workspace) {
	const name = typeof ownerName === 'string' ? ownerName.trim() : ''
	if (name === '') return ''
	try {
		const roleIds = readRoster([], { includeUser: true, workspace }).roles.map((role) => role.id)
		return NL.roleOfName(name, roleIds)
	} catch {
		return ''
	}
}

/**
 * 收口后的学习 pass（设计 `role-memory-retrieval-and-learning-002.md` §四）。
 *
 * 三条纪律：
 *   · **超时**：整个 pass 最多 `lib/role-learning.js` 的 `LEARNING_PASS_TIMEOUT_MS`（2s），超了放弃；
 *   · **失败只告警**：模块加载 / pass 抛错 / 超时都只落在回执的 `learning.warnings`，收口照旧成功；
 *   · **读不到不猜**：owner 读不出角色 ⇒ `role-learning` 直接 skipped；关联复核 / QA 卡读不到 ⇒ 当没有。
 * @returns 压缩后的 `learning` 回执（成功 / 失败同一形状；调用方原样放进回执）。
 */
async function learningPassOf(ctx, exec, caller, { id, task, checkpoint }) {
	const workspace = workspaceRootOf(exec)
	const ownerName = typeof task?.ownerName === 'string' ? task.ownerName : ''
	// 角色解析是同步读名册（快）；先算出来，超时回执里也能说清是谁。耗时大头（board list）在下面被 deadline 罩住。
	const role = roleOfTaskOwnerOf(ownerName, workspace)
	let module
	try {
		module = await import('../../lib/role-learning.js')
	} catch (error) {
		return { ok: false, warnings: [`学习 pass 模块加载失败（${failureReason(error)}）：收口不受影响。`] }
	}
	const timeoutMs = Number.isFinite(module.LEARNING_PASS_TIMEOUT_MS) ? module.LEARNING_PASS_TIMEOUT_MS : 2000
	// **整段（含前置 board list 读取）共用一个 deadline**：超时后回执立即返回，后台那一次拿同一个
	// deadline 检查 —— 过了点**不再写任何角色记忆 / 候选文件**（不是"先写一半"）。
	const deadline = Date.now() + timeoutMs
	const runPass = async () => {
		// 关联任务（复核 / QA 卡）：只有角色确实读到时才去读板 —— 读不到当没有，不当成"没有复核"。
		let relatedTasks = null
		if (role !== '') {
			try {
				const listed = await NL.boardCall(ctx, caller, 'list', {})
				// 原生 `listTasks` 一般是同步的，`boardCall` 因此没有 await 它；有的宿主如果回 Promise，
				// 这里要把它也 await 掉 —— 否则这次「前置读取」就绕过了 2s 的 deadline（评审建议 5）。
				const value = listed.ok === true ? listed.value : null
				const rows = value !== null && typeof value?.then === 'function' ? await value : value
				relatedTasks = Array.isArray(rows) ? rows : null
			} catch {
				relatedTasks = null
			}
		}
		const input = {
			taskId: id,
			subject: typeof task?.subject === 'string' ? task.subject : '',
			description: typeof task?.description === 'string' ? task.description : '',
			...(ownerName === '' ? {} : { ownerName }),
			...(checkpoint === null ? {} : { checkpoint }),
			...(relatedTasks === null ? {} : { relatedTasks }),
		}
		return await module.learnFromCompletion(ctx, exec, input, { role, deadline })
	}
	const timedOut = Symbol('timed-out')
	let timer
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => resolve(timedOut), timeoutMs)
	})
	// 后台那一次失败也只吞进回执（竞速输掉后没人 await，不能留 unhandled rejection）。
	const pass = runPass().catch((error) => ({ ok: false, role, warnings: [`学习 pass 失败（${failureReason(error)}）：收口不受影响。`] }))
	try {
		const result = await Promise.race([pass, timeout])
		if (result === timedOut) {
			return {
				ok: false,
				role,
				timedOut: true,
				warnings: [`学习 pass 超过 ${timeoutMs}ms 未完成：已放弃等待（含前置 board list 读取）；超时后不再写角色记忆（收口不受影响）。`],
			}
		}
		return module.learningReceiptOf(result)
	} finally {
		clearTimeout(timer)
	}
}

/** 某条任务的检查点现状（按团队根会话；形状错了当没有；读不到不编）。 */
async function checkpointStateOf(workspace, sessionId, task) {
	try {
		const present = await structuredExists(workspace, sessionId, task)
		return { task, session: sessionTagOf(sessionId), present, path: structuredPathOf(workspace, sessionId, task) }
	} catch (error) {
		// **读不到 ≠ 没有**：present 用 null 区分，回执文案不许把读不到说成没有。
		return { task, present: null, path: '', reason: failureReason(error) }
	}
}

/**
 * **改派之后按一次门铃**（task-48，治根）：`reassign` 只改账，**不会唤醒承接人** ——
 * 宿主那侧是刻意这么定的（它自己的系统提示：`Task readiness never starts an owner`；唯一唤醒路径是消息），
 * 而工具面允许了一个"几乎总是错"的状态（协调器两轮都是"改了派却没人动"）⇒ 定性与修法都在这一处。
 *
 * 三条口径：
 *   · **只在归属真的变化时发**（改派给同一个人 = 无操作，不发）；
 *   · **投递失败不许让改派失败**：改派已经落账，回执里如实写"通知没发出去（原因）"；
 *   · 回执带 `notified`（成员名 / 失败原因），让协调器一眼知道"门铃按过没有"。
 * @returns `null`（这条动作不带 owner）或 `{ notified, note? }`。
 */
async function reassignNoticeOf(ctx, exec, caller, { action, id, task, previousOwner, previousOwnerKnown }) {
	if (action !== 'reassign' && action !== 'edit' && action !== 'update') return null
	const row = task !== null && typeof task === 'object' ? task : null
	const newOwner = row === null ? '' : typeof row.ownerName === 'string' ? row.ownerName : ''
	if (newOwner === '') return null
	if (previousOwnerKnown && previousOwner === newOwner) {
		return { notified: { target: newOwner, ok: true, sent: false }, note: `归属没变（还是 ${newOwner}）—— 没发通知。` }
	}
	const subject = row !== null && typeof row.subject === 'string' ? row.subject : ''
	const content =
		`看板把 \`${id}\` 改派给你（${subject}）：明细见卡上 \`description\`；做完 \`complete\` 回报协调器。`
	const sent = await NL.sendToTeammate(ctx, caller, { target: newOwner, content, signal: exec?.signal })
	if (sent.ok === true) return { notified: { target: newOwner, ok: true, sent: true } }
	return {
		notified: { target: newOwner, ok: false, sent: false, reason: sent.reason },
		note: `改派已落账，但**通知没发出去**（${sent.reason}）—— 要它动请另发 \`member_send\`。`,
	}
}

/** `team_status`：两行 —— 分栏计数用**原生那一档的名字**，卡住的单列一行。 */
