/**
 * **记忆检索的派生层**：使用/召回反馈账（`U` 分量的输入；ADR-004 决策 5.6）+ 冲突提示 + 召回读数。
 *
 * 三条边界：
 *   1. **只追加的派生账，写失败不挡检索**：路径项目 / 角色 scope 写 `<workspace>/.ops/memory/usage.json`；
 *      用户 scope 写 `<user 记忆根>/usage.json`。真源永远是 Markdown 记忆文件，这里只记「哪次检索回了哪些 id」。
 *   2. **`events` 仍是 inject 选中账**（`memory-score.js` 的 U 分量只读它，口径不动）；新流 `retrievals`
 *      （inject/recall 每次检索）、`feedback`（显式「采用」反馈）与 `assembly`（角色记忆摘要实际注入了
 *      哪些条目）是**可选的加数组**，账本版本仍为 1：老文件缺这些键按空数组读，写回时补齐；
 *      不迁移、不改老事件形状。
 *   3. **冲突提示是纯函数**：同 scope/同 kind/同主题 + 极性相反 ⇒ 只返回提示与合并建议，**绝不写盘、绝不自动删**。
 *
 * 读侧容错：文件不在 = 0 条（正常）；文件在但读不懂/读失败 = warning + 0 条，
 * **不覆盖**坏文件（写前发现读不懂就不写，由调用方把 warning 交给上层）。
 */
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { commitText, failureReason, readTextSnapshot, transact } from './ledger-store.js'
import { MEMORY_ID_RE } from './memory-store.js'

/** 账本版本与各流事件上限（ADR-004 决策 4.5 / 5.6）。 */
export const USAGE_LEDGER_VERSION = 1
export const USAGE_MAX_EVENTS = 2000
/** `retrievals` / `feedback` / `assembly` 各自的上限（与 `events` 同量级；超出丢最旧）。 */
export const USAGE_RETRIEVAL_MAX = 2000
export const USAGE_FEEDBACK_MAX = 2000
export const USAGE_ASSEMBLY_MAX = 2000
/** 检索动作（retrieval 流的取值域）。 */
export const RETRIEVAL_ACTIONS = Object.freeze(['inject', 'recall'])
/** 一次冲突回执最多回多少对（其余只给 truncated 计数）。 */
export const CONFLICT_LIMIT = 20

/** 否定极性标记：只收不会在「特别 / 区别 / 别的」误命中的写法。 */
const NEGATION_RE = /禁止|不得|不要|避免|无需|不能|不可|不应|不该|严禁|切勿|别把|别用|别再|别让|别在|别写|别提|别加|never|avoid|don't|do not|must not|should not/i

/** 使用账本路径：用户 scope 单独一份；项目 / 角色共用工作区一份。 */
export function usagePathFor(workspace, roots, scope) {
	if (scope === 'user') return join(roots.user, 'usage.json')
	return join(workspace, '.ops', 'memory', 'usage.json')
}

/** query 的稳定短哈希（sha1 前 12 位；事件里不落 query 原文）。 */
export function usageQueryHash(query) {
	return createHash('sha1').update(String(query ?? '')).digest('hex').slice(0, 12)
}

/** 空账本（四条流各自独立；`events` 仍是 U 分量的唯一输入）。 */
export function emptyUsageLedger() {
	return { version: USAGE_LEDGER_VERSION, seq: 0, events: [], retrievals: [], feedback: [], assembly: [] }
}

function isValidEvent(event) {
	if (event === null || typeof event !== 'object' || Array.isArray(event)) return false
	if (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))) return false
	if (typeof event.scope !== 'string') return false
	if (typeof event.queryHash !== 'string') return false
	if (!Number.isInteger(event.budget)) return false
	if (!Array.isArray(event.ids)) return false
	return true
}

function isValidRetrieval(event) {
	if (event === null || typeof event !== 'object' || Array.isArray(event)) return false
	if (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))) return false
	if (!RETRIEVAL_ACTIONS.includes(event.action)) return false
	if (typeof event.scope !== 'string') return false
	if (typeof event.queryHash !== 'string') return false
	if (!Array.isArray(event.ids)) return false
	return true
}

function isValidFeedback(event) {
	if (event === null || typeof event !== 'object' || Array.isArray(event)) return false
	if (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))) return false
	if (typeof event.scope !== 'string') return false
	if (!Array.isArray(event.ids)) return false
	return true
}

/** 装配事件：角色记忆摘要实际注入的条目（`scope=role` + `role` 必填，与检索/反馈分流）。 */
function isValidAssembly(event) {
	if (event === null || typeof event !== 'object' || Array.isArray(event)) return false
	if (event.action !== 'assembly') return false
	if (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))) return false
	if (typeof event.scope !== 'string') return false
	if (typeof event.role !== 'string') return false
	if (typeof event.queryHash !== 'string') return false
	if (!Array.isArray(event.ids)) return false
	return true
}

/** 只留合法记忆 id 去重。 */
function memoryIdsOf(value) {
	return [...new Set((Array.isArray(value) ? value : []).filter((id) => typeof id === 'string' && MEMORY_ID_RE.test(id)))]
}

/** 归一事件：ids 去重、只留合法记忆 id；其余字段按形状落盘。 */
function normalizeEvent(event) {
	return {
		at: event.at,
		scope: event.scope,
		queryHash: event.queryHash,
		budget: event.budget,
		ids: memoryIdsOf(event.ids),
	}
}

/** 归一检索事件：`returned`/`empty` 由 ids 现算（不信任调用方手填）。 */
function normalizeRetrieval(event) {
	const ids = memoryIdsOf(event.ids)
	return {
		at: event.at,
		action: event.action,
		scope: event.scope,
		queryHash: event.queryHash,
		ids,
		// 命中数 / 空结果由 ids 派生：同一份事实只写一处。
		returned: ids.length,
		total: Number.isInteger(event.total) && event.total >= 0 ? event.total : ids.length,
		empty: ids.length === 0,
	}
}

/** 归一装配事件：id 去重；只记 id 与查询短哈希，不落 query / 记忆正文。 */
function normalizeAssembly(event) {
	return {
		at: event.at,
		action: 'assembly',
		scope: event.scope,
		role: event.role,
		queryHash: typeof event.queryHash === 'string' ? event.queryHash : '',
		ids: memoryIdsOf(event.ids),
	}
}

/** 归一采用反馈：id 去重；来源只记标签，不落 query 原文。 */
function normalizeFeedback(event) {
	return {
		at: event.at,
		scope: event.scope,
		queryHash: typeof event.queryHash === 'string' ? event.queryHash : '',
		ids: memoryIdsOf(event.ids),
		caller: typeof event.caller === 'string' && event.caller !== '' ? event.caller : 'unknown',
		source: typeof event.source === 'string' ? event.source : '',
	}
}

/**
 * 读账本（容错）：返回 `{kind, path, text, ledger, events, retrievals, feedback, assembly, warnings}`。
 * `kind='error'` 时各流都为空、`warnings` 说明原因；调用方**不得**用它覆盖原文件。
 */
export async function readUsageLedger(ctx, absPath, exec) {
	try {
		const snapshot = await readTextSnapshot(ctx, absPath, exec)
		if (snapshot.kind === 'absent') {
			return { kind: 'absent', path: absPath, text: '', ledger: emptyUsageLedger(), events: [], retrievals: [], feedback: [], assembly: [], warnings: [] }
		}
		let value
		try {
			value = JSON.parse(snapshot.text)
		} catch (error) {
			return { kind: 'error', path: absPath, text: snapshot.text, ledger: emptyUsageLedger(), events: [], retrievals: [], feedback: [], assembly: [], warnings: [{ code: 'usageRead', path: absPath, line: null, reason: `使用账本 JSON 读不懂（${failureReason(error)}）；本次按 0 条读。` }] }
		}
		if (value === null || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.events)) {
			return { kind: 'error', path: absPath, text: snapshot.text, ledger: emptyUsageLedger(), events: [], retrievals: [], feedback: [], assembly: [], warnings: [{ code: 'usageRead', path: absPath, line: null, reason: '使用账本顶层不是 `{version,seq,events:[]}`；本次按 0 条读。' }] }
		}
		const warnings = []
		const events = value.events.filter(isValidEvent).map(normalizeEvent)
		const rawRetrievals = Array.isArray(value.retrievals) ? value.retrievals : []
		const retrievals = rawRetrievals.filter(isValidRetrieval).map(normalizeRetrieval)
		const rawFeedback = Array.isArray(value.feedback) ? value.feedback : []
		const feedback = rawFeedback.filter(isValidFeedback).map(normalizeFeedback)
		const rawAssembly = Array.isArray(value.assembly) ? value.assembly : []
		const assembly = rawAssembly.filter(isValidAssembly).map(normalizeAssembly)
		const dropped = value.events.length - events.length
		if (dropped > 0) warnings.push({ code: 'usageRead', path: absPath, line: null, reason: `使用账本有 ${dropped} 条事件形状不对，已忽略（不覆盖原文件）。` })
		const droppedRetrievals = rawRetrievals.length - retrievals.length
		if (droppedRetrievals > 0) warnings.push({ code: 'usageRead', path: absPath, line: null, reason: `使用账本有 ${droppedRetrievals} 条检索记录形状不对，已忽略（不覆盖原文件）。` })
		const droppedFeedback = rawFeedback.length - feedback.length
		if (droppedFeedback > 0) warnings.push({ code: 'usageRead', path: absPath, line: null, reason: `使用账本有 ${droppedFeedback} 条反馈记录形状不对，已忽略（不覆盖原文件）。` })
		const droppedAssembly = rawAssembly.length - assembly.length
		if (droppedAssembly > 0) warnings.push({ code: 'usageRead', path: absPath, line: null, reason: `使用账本有 ${droppedAssembly} 条装配记录形状不对，已忽略（不覆盖原文件）。` })
		const seq = Number.isInteger(value.seq) ? value.seq : 0
		return {
			kind: 'present',
			path: absPath,
			text: snapshot.text,
			ledger: { version: USAGE_LEDGER_VERSION, seq, events, retrievals, feedback, assembly },
			events,
			retrievals,
			feedback,
			assembly,
			warnings,
		}
	} catch (error) {
		return { kind: 'error', path: absPath, text: '', ledger: emptyUsageLedger(), events: [], retrievals: [], feedback: [], warnings: [{ code: 'usageRead', path: absPath, line: null, reason: `使用账本读取失败（${failureReason(error)}）；本次按 0 条读。` }] }
	}
}

/** 四条流各自的校验 / 归一 / 上限（写路径共用一份，避免每条流各写一遍事务代码）。 */
const STREAMS = {
	events: { validate: isValidEvent, normalize: normalizeEvent, cap: USAGE_MAX_EVENTS, invalid: '事件形状不对（at/scope/queryHash/budget/ids）。' },
	retrievals: { validate: isValidRetrieval, normalize: normalizeRetrieval, cap: USAGE_RETRIEVAL_MAX, invalid: '检索记录形状不对（at/action/scope/queryHash/ids）。' },
	feedback: { validate: isValidFeedback, normalize: normalizeFeedback, cap: USAGE_FEEDBACK_MAX, invalid: '反馈记录形状不对（at/scope/ids）。' },
	assembly: { validate: isValidAssembly, normalize: normalizeAssembly, cap: USAGE_ASSEMBLY_MAX, invalid: '装配记录形状不对（at/action/scope/role/queryHash/ids）。' },
}

/**
 * 追加一条派生记录（四条流共用的事务写法）。写失败只返回 warning，不抛。
 * @param {object} ctx - 宿主 ctx。
 * @param {string} absPath - 账本路径（`usagePathFor`）。
 * @param {'events'|'retrievals'|'feedback'|'assembly'} stream - 目标流。
 * @param {object} event - 记录。
 * @param {{exec?:object}} [options] - 执行体。
 * @returns {Promise<{written:boolean, path:string, seq?:number, count?:number, warning?:string}>}
 */
async function appendLedgerEntry(ctx, absPath, stream, event, options = {}) {
	const spec = STREAMS[stream]
	try {
		if (!spec.validate(event)) throw new Error(spec.invalid)
		return await transact(ctx, absPath, options.exec, async () => {
			// **mkdir 放在 transact 内**（SEC-06 同一口径）：事务入口先过 `.ops/` 软链越界守卫，
			// 不能让「先建目录」有机会落在工作区外。
			await mkdir(dirname(absPath), { recursive: true })
			const current = await readUsageLedger(ctx, absPath, options.exec)
			if (current.kind === 'error') {
				// 读不懂就不覆盖：派生账丢失只影响读数，静默重写会把别人的历史抹掉。
				return { written: false, path: absPath, warning: current.warnings.map((item) => item.reason).join('；') }
			}
			const next = {
				version: USAGE_LEDGER_VERSION,
				seq: current.ledger.seq + 1,
				// **写回时保留另外两条流**：只改目标流，别的流一个字节都不动。
				events: stream === 'events' ? current.events.concat(spec.normalize(event)).slice(-spec.cap) : current.events,
				retrievals: stream === 'retrievals' ? current.retrievals.concat(spec.normalize(event)).slice(-spec.cap) : current.retrievals,
				feedback: stream === 'feedback' ? current.feedback.concat(spec.normalize(event)).slice(-spec.cap) : current.feedback,
				assembly: stream === 'assembly' ? current.assembly.concat(spec.normalize(event)).slice(-spec.cap) : current.assembly,
			}
			const text = `${JSON.stringify(next, null, 2)}\n`
			await commitText(ctx, absPath, current.kind === 'absent' ? { kind: 'absent', path: absPath } : { kind: 'present', path: absPath, text: current.text }, text, options.exec)
			return { written: true, path: absPath, seq: next.seq, count: next[stream].length }
		})
	} catch (error) {
		return { written: false, path: absPath, warning: `使用账本写入失败（${absPath}）：${failureReason(error)}；本次检索不受影响。` }
	}
}

/**
 * 追加一条使用事件（**inject 专用**，U 分量输入）。写失败只返回 warning，不抛。
 * @param {object} ctx - 宿主 ctx。
 * @param {string} absPath - 账本路径（`usagePathFor`）。
 * @param {{at:string,scope:string,queryHash:string,budget:number,ids:string[]}} event - 事件。
 * @param {{exec?:object}} [options] - 执行体。
 */
export async function appendUsageEvent(ctx, absPath, event, options = {}) {
	return appendLedgerEntry(ctx, absPath, 'events', event, options)
}

/**
 * 追加一条**检索记录**（`inject` / `recall` 都写；命中率 / 空结果的分母）。只影响读数，不影响 U 分量。
 * @param {{at:string,action:'inject'|'recall',scope:string,queryHash:string,ids:string[],total?:number}} event
 */
export async function appendRetrievalEvent(ctx, absPath, event, options = {}) {
	return appendLedgerEntry(ctx, absPath, 'retrievals', event, options)
}

/**
 * 追加一条**采用反馈**（`action=feedback`）：调用方显式声明哪些检索到的条目真被用了。
 * **不写记忆正文**，只记 id / 来源标签 / 可选的 queryHash。
 * @param {{at:string,scope:string,ids:string[],queryHash?:string,caller?:string,source?:string}} event
 */
export async function appendFeedbackEvent(ctx, absPath, event, options = {}) {
	return appendLedgerEntry(ctx, absPath, 'feedback', event, options)
}

/**
 * 追加一条**装配事件**（`action:'assembly'`）：角色记忆摘要这次实际注入了哪几条。
 *
 * 与 `appendRetrievalEvent` 的差别只有一条：**账本不存在就不创建**（读路径不建 `.ops` 的既有口径）
 * —— 先探一次，absent ⇒ `{written:false, skipped:'absent'}`，调用方按"还没开始记账"处理，不算失败；
 * 账本存在才追加；账本读坏只回 warning，不覆盖原文件。
 *
 * @param {{at:string,action:'assembly',scope:string,role:string,queryHash:string,ids:string[]}} event
 * @returns {Promise<{written:boolean, path:string, skipped?:'absent', seq?:number, count?:number, warning?:string}>}
 */
export async function appendAssemblyEvent(ctx, absPath, event, options = {}) {
	const probe = await readUsageLedger(ctx, absPath, options.exec)
	if (probe.kind === 'absent') return { written: false, skipped: 'absent', path: absPath }
	if (probe.kind === 'error') return { written: false, path: absPath, warning: probe.warnings.map((item) => item.reason).join('；') }
	return appendLedgerEntry(ctx, absPath, 'assembly', event, options)
}

/** 一位小数（百分比用；避免浮点尾差让回执不可复现）。 */
function round1(value) {
	return Math.round(value * 10) / 10
}

/**
 * **召回读数**（纯函数）：命中率 / 空结果率 / 被采用率。
 * 口径：分母是 `retrievals`；「被采用率」= 反馈里出现且**确实被检索回过**的 id 数 ÷ 检索回过的 id 数
 * （去重后算；只反馈没检索过的 id 不计入分子，避免"没看过也说用过"）。
 * @param {{retrievals?:Array<object>, feedback?:Array<object>}} input
 * @returns `{window, retrievals:{total,empty,emptyRate,hitRate}, feedback:{total}, returned, adopted, adoptionRate}`
 *   没有检索记录时 `hitRate/emptyRate` 为 `null`；没有检索回过的 id 时 `adoptionRate` 为 `null`（不写 0%）。
 */
export function retrievalMetricsOf(input = {}) {
	const retrievals = (Array.isArray(input.retrievals) ? input.retrievals : []).filter(isValidRetrieval).map(normalizeRetrieval)
	const feedback = (Array.isArray(input.feedback) ? input.feedback : []).filter(isValidFeedback).map(normalizeFeedback)
	const total = retrievals.length
	const empty = retrievals.filter((event) => event.empty === true).length
	const returned = new Set()
	for (const event of retrievals) for (const id of event.ids) returned.add(id)
	const adopted = new Set()
	for (const event of feedback) for (const id of event.ids) adopted.add(id)
	let adoptedReturned = 0
	for (const id of adopted) if (returned.has(id)) adoptedReturned += 1
	return {
		window: 'ledger',
		retrievals: {
			total,
			empty,
			emptyRate: total === 0 ? null : round1((empty / total) * 100),
			hitRate: total === 0 ? null : round1(((total - empty) / total) * 100),
		},
		feedback: { total: feedback.length },
		returned: returned.size,
		adopted: adopted.size,
		adoptionRate: returned.size === 0 ? null : round1((adoptedReturned / returned.size) * 100),
	}
}

/** 极性：正文里出现否定标记 ⇒ `neg`，否则 `pos`。 */
function polarityOf(entry) {
	return NEGATION_RE.test(`${entry?.text ?? ''} ${entry?.evidence ?? ''}`) ? 'neg' : 'pos'
}

/** 两条里「较旧 / 较低优先」的那一条（只用于给合并建议排序，不写盘）。 */
function olderOf(a, b) {
	const aAt = Date.parse(String(a?.at ?? ''))
	const bAt = Date.parse(String(b?.at ?? ''))
	const aReviewed = Number(a?.reviewed) === 1
	const bReviewed = Number(b?.reviewed) === 1
	if (aReviewed !== bReviewed) return aReviewed ? b : a
	if (Number.isFinite(aAt) && Number.isFinite(bAt) && aAt !== bAt) return aAt < bAt ? a : b
	return String(a?.id ?? '') < String(b?.id ?? '') ? a : b
}

/** 合并建议：三条可执行路径，全部要求人/协调者显式动作（本函数只提示）。 */
function conflictSuggestionOf(a, b) {
	const drop = olderOf(a, b)
	return `建议：确认后者成立就用 action=write supersedes:["${drop.id}"] 写新结论，或 action=delete 永久删除 ${drop.id}；确认两条不矛盾就改 tag 把主题分开。`
}

/**
 * **冲突提示**（纯函数，只读）：同 scope（含 role）+ 同 kind + 同主题 + 极性相反 ⇒ 可能有矛盾；
 * 另报「supersedes 指向的条目仍 active」这一档未收敛取代。
 *
 * 不写盘、不自动删、不改任何条目的 status —— 回执只给 `hint` 与合并建议。
 * @param {Array<{scope:string, role?:string, entries:Array<object>}>} scopes - 已读到的各 scope 条目。
 * @returns `{count, items, truncated, warnings}`；items 按 scope/role/kind/id 升序，最多 `CONFLICT_LIMIT` 对。
 */
export function memoryConflictsOf(scopes) {
	const items = []
	const warnings = []
	for (const item of Array.isArray(scopes) ? scopes : []) {
		const scope = typeof item?.scope === 'string' ? item.scope : 'project'
		const role = typeof item?.role === 'string' ? item.role : ''
		const entries = (Array.isArray(item?.entries) ? item.entries : [])
			.filter((entry) => entry !== null && typeof entry === 'object' && entry.status === 'active' && MEMORY_ID_RE.test(String(entry.id ?? '')))
			.sort((left, right) => (String(left.id) < String(right.id) ? -1 : String(left.id) > String(right.id) ? 1 : 0))
		for (let index = 0; index < entries.length; index += 1) {
			const a = entries[index]
			for (let other = index + 1; other < entries.length; other += 1) {
				const b = entries[other]
				const supersedesAB = Array.isArray(a.supersedes) && a.supersedes.includes(b.id)
				const supersedesBA = Array.isArray(b.supersedes) && b.supersedes.includes(a.id)
				if (supersedesAB || supersedesBA) {
					items.push({
						type: 'supersede',
						a: a.id,
						b: b.id,
						scope,
						role,
						kind: String(a.kind ?? ''),
						reason: '取代关系未收敛：一边的 supersedes 指向另一边，但两条都还是 active（tidy 的 S0 会处理，未跑前需人看一眼）。',
						severity: 'hint',
						suggestion: conflictSuggestionOf(a, b),
					})
					continue
				}
				if (String(a.kind ?? '') !== String(b.kind ?? '')) continue
				const tagsA = new Set(Array.isArray(a.tags) ? a.tags.map(String) : [])
				const sharedTags = (Array.isArray(b.tags) ? b.tags.map(String) : []).filter((tag) => tagsA.has(tag))
				// 主题词只取**正文**：evidence 常是 `npm test` / 路径这类通用词，混进来会把不相干的条目配成一对。
				const sameTopic = sharedTags.length > 0
				if (!sameTopic) continue
				const polarityA = polarityOf(a)
				const polarityB = polarityOf(b)
				if (polarityA === polarityB) continue
				items.push({
					type: 'polarity',
					a: a.id,
					b: b.id,
					scope,
					role,
					kind: String(a.kind ?? ''),
					topic: sharedTags.slice(0, 5),
					polarity: { a: polarityA, b: polarityB },
					reason: '同 scope、同 kind、同主题，但一边带否定、一边不带：可能有矛盾（确定性启发式，不是语义理解）。',
					severity: 'hint',
					suggestion: conflictSuggestionOf(a, b),
				})
			}
		}
	}
	items.sort(
		(left, right) =>
			String(left.scope).localeCompare(String(right.scope)) ||
			String(left.role).localeCompare(String(right.role)) ||
			String(left.a).localeCompare(String(right.a)) ||
			String(left.b).localeCompare(String(right.b)) ||
			String(left.type).localeCompare(String(right.type)),
	)
	const limited = items.slice(0, CONFLICT_LIMIT)
	return { count: items.length, items: limited, truncated: Math.max(0, items.length - limited.length), warnings }
}

/**
 * 从冲突集合里挑出**与给定 id 有关**的对（`recall` / `inject` 回执的 `conflictHints` 用）。
 * @param {{items?:Array<object>}} conflicts - `memoryConflictsOf` 的回执。
 * @param {Iterable<string>} ids - 本次返回/注入的条目 id。
 */
export function conflictHintsOf(conflicts, ids) {
	const wanted = new Set([...ids].filter((id) => typeof id === 'string'))
	return (Array.isArray(conflicts?.items) ? conflicts.items : []).filter((item) => wanted.has(item.a) || wanted.has(item.b))
}

/**
 * **删除记忆后摘掉它的 id 引用**（v2 永久删除；派生账不再指向已不存在的条目）。
 *
 * 四条流都按 `ids[]` 过滤：events / retrievals / feedback / assembly；retrievals 的 `returned` / `empty`
 * 按过滤后的 ids 重算（保持"命中数由 ids 派生"的既有口径）。没有变化就**不写盘**。
 * @param {object} ctx - 宿主 ctx。
 * @param {string} absPath - 账本路径。
 * @param {Set<string>|string[]} ids - 待摘 id。
 * @param {{exec?:object}} [options] - 执行体。
 * @returns {Promise<{changed:boolean, path:string, warning?:string}>}
 */
export async function removeUsageIds(ctx, absPath, ids, options = {}) {
	const wanted = new Set((ids instanceof Set ? [...ids] : Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id !== ''))
	if (wanted.size === 0) return { changed: false, path: absPath }
	try {
		return await transact(ctx, absPath, options.exec, async () => {
			const current = await readUsageLedger(ctx, absPath, options.exec)
			if (current.kind === 'absent') return { changed: false, path: absPath }
			if (current.kind === 'error') return { changed: false, path: absPath, warning: current.warnings.map((item) => item.reason).join('；') }
			const strip = (list) => list.map((event) => {
				const nextIds = event.ids.filter((id) => !wanted.has(id))
				return { ...event, ids: nextIds, ...(Object.hasOwn(event, 'returned') ? { returned: nextIds.length } : {}), ...(Object.hasOwn(event, 'empty') ? { empty: nextIds.length === 0 } : {}) }
			})
			const events = strip(current.events)
			const retrievals = strip(current.retrievals)
			const feedback = strip(current.feedback)
			const assembly = strip(current.assembly)
			const changed = JSON.stringify([events, retrievals, feedback, assembly]) !== JSON.stringify([current.events, current.retrievals, current.feedback, current.assembly])
			if (!changed) return { changed: false, path: absPath }
			const next = { version: USAGE_LEDGER_VERSION, seq: current.ledger.seq + 1, events, retrievals, feedback, assembly }
			const text = `${JSON.stringify(next, null, 2)}\n`
			await commitText(ctx, absPath, current.kind === 'present' ? { kind: 'present', path: absPath, text: current.text } : { kind: 'absent', path: absPath }, text, options.exec)
			return { changed: true, path: absPath }
		})
	} catch (error) {
		return { changed: false, path: absPath, warning: `使用账本摘 id 失败（${failureReason(error)}）；该 id 可能仍留在 usage.json。` }
	}
}
