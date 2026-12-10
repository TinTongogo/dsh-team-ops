/**
 * `team_memory` 工具（v2 / HD-051）：write / recall / status / delete
 * + tree（只读森林）/ inject（按需注入）/ link（改树）/ feedback。
 *
 * **只有 active**：没有退役 / 复核 / 归档 / 回收站 / 恢复 / 压缩调度动作；删除即永久删除
 * （主文件行 + 树 + scores / usage / extract 的 id 引用一并清，不写任何副本）。
 *
 * 权限的唯一正文仍是 `coordinatorCheckOf`（由运行时注入，不在本文件另写一套）：
 *   · 成员：只能写 `scope=role` 且角色必须是自己（名字按 `<角色>-<序号>` 反读）；不能写 project/user；
 *     不能退役 / 复核；`source` 固定 `member:<name>`，`reviewed` 从 0 起。
 *   · 协调器：可写 project/role/user；项目/用户级写 reviewed=1；可退役；可复核（reviewed 0→1）。
 *   · tree / inject 的读范围与 recall 完全同一套（成员 = 项目 + 本角色；用户级只有协调者）。
 *
 * 未知动作给可读拒绝，不静默当成功。
 *
 * P1 读模型：tree / inject 只读节点文件与 `trees/*.tree.md`，**不写节点、不写边**；
 * inject 唯一写盘面是 `.ops/memory/usage.json`（派生账，失败只 warning）。
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { MEMORY_ID_RE, appendMemoryEntry, deleteMemoryEntriesDirect, maturityOf, memoryErrorRowsOf, memoryFilePath, memoryRootsOf, projectMaturityOf, readMemoryFile, validateMemoryEntry } from './memory-store.js'
import { invalidateMemoryDigest } from './memory-digest.js'
import { failureReason, readTextSnapshot, workspaceRootOf } from './ledger-store.js'
import { agentNameInfoOf } from './agent-name.js'
import { appendTreeEdges, forestOf, readTreeFile, resolveTreeScope, scopeLabelOf, treePathFor } from './memory-tree.js'
import { NODE_SCORE_KEEP_DEFAULT, activeAdmissionOf, activeScoreOfAt, nodeScoreOf } from './memory-score.js'
import { appendFeedbackEvent, appendRetrievalEvent, appendUsageEvent, conflictHintsOf, memoryConflictsOf, readUsageLedger, retrievalMetricsOf, usagePathFor, usageQueryHash } from './memory-usage.js'
import { readMemoryConfigOf } from './memory-candidates.js'
import { budgetOf, constraintLinesFor } from './human-constraints.js'
import { linkMemory } from './memory-tidy.js'
import { buildIndex, matchedDocsOf, tokenizeOf } from './memory-index.js'
import { retrieveMemory } from './memory-retrieval.js'

/** 动作清单（单源导出：schema 的 action 枚举从它派生，不许手抄第二份）。 */
export const MEMORY_ACTIONS = Object.freeze(['write', 'recall', 'status', 'delete', 'tree', 'inject', 'link', 'feedback'])
const ACTIONS = MEMORY_ACTIONS
/** 只在 tree / inject 上有意义的 scope：其余动作给可读拒绝，不把它当写动作吃进去。 */
const TREE_ACTIONS = new Set(['tree', 'inject'])
const TREE_SCOPE_VALUES = ['auto', 'project', 'role', 'user', 'all']

function roleIdsOf(deps) {
	const value = typeof deps.roleIds === 'function' ? deps.roleIds() : deps.roleIds
	return Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id !== '') : []
}

function isLeadCaller(ctx, exec, deps) {
	const check = typeof deps.coordinatorCheckOf === 'function' ? deps.coordinatorCheckOf(ctx, exec?.agent, { tool: 'team_memory', why: '写项目/用户级记忆、退役与复核是协调者的事' }) : { ok: false, reason: '缺少协调者判定。' }
	return check
}

function callerInfo(ctx, exec) {
	return agentNameInfoOf(ctx, exec?.agent)
}

function scopeArg(args, isLead) {
	return args.scope === undefined || args.scope === null || args.scope === '' ? (isLead ? 'project' : 'role') : String(args.scope)
}

function roleArg(ctx, args, exec, isLead, deps) {
	const info = callerInfo(ctx, exec)
	const own = isLead ? '' : (typeof deps.roleOfName === 'function' ? deps.roleOfName(info.name, roleIdsOf(deps)) : '')
	return { own, requested: typeof args.role === 'string' ? args.role.trim() : '', nameError: info.error }
}

async function readOrFail(ctx, path, exec) {
	const file = await readMemoryFile(ctx, path, exec)
	if (file.errors.length > 0) {
		throw new Error(`记忆文件有 ${file.errors.length} 行解析失败（${path}）；先修复再读，不把坏行当空表。`)
	}
	return file
}

function activeEntries(entries) {
	return entries.filter((entry) => entry.status === 'active')
}

/**
 * recall 的候选池：v2 只有 active（全部条目就是 active）。
 */
function recallPoolOf(entries) {
	return Array.isArray(entries) ? entries : []
}

/**
 * recall 的**过滤语义**（换成 BM25 后保持不变）：`kinds` / `tags` 是硬过滤，scope 由读范围决定；
 * 文本相关度不再在这里用 `includes` 猜 —— 交给 `retrieveMemory` 的 BM25 打分。
 */
function facetsFilterOf(entries, args) {
	const kinds = Array.isArray(args.kinds) ? args.kinds.filter((kind) => typeof kind === 'string') : []
	const tags = Array.isArray(args.tags) ? args.tags.filter((tag) => typeof tag === 'string') : []
	return recallPoolOf(entries).filter((entry) => {
		if (kinds.length > 0 && !kinds.includes(entry.kind)) return false
		if (tags.length > 0 && !tags.some((tag) => (entry.tags ?? []).includes(tag))) return false
		return true
	})
}

/** 0 结果的下一步（U-06）：给可照做的收窄方式，不把「命中 0」说成「没有这条记忆」。 */
const RECALL_EMPTY_HINT = '没有命中：换一个更短的关键词、去掉 kinds / tags 过滤，或只用一个词再试。'

// ── tree / inject（P1 读模型）──────────────────────────────────────────────

/** scope 的缺省：tree / inject 用 `auto`；其余动作保持原口径（成员 role / 协调者 project）。 */
function scopeOf(args, isLead, action) {
	if (TREE_ACTIONS.has(action)) {
		const raw = args?.scope
		return raw === undefined || raw === null || raw === '' ? 'auto' : String(raw)
	}
	return scopeArg(args, isLead)
}

function treeNodeKeyOf(data, view) {
	return data.scope + '\u0000' + data.role + '\u0000' + view.id
}

/** 默认不返回全量正文：给截断预览（80 字符 + …），正文要看走 recall。 */
function previewOf(text) {
	const raw = String(text ?? '')
	return raw.length > 80 ? raw.slice(0, 80) + '…' : raw
}

/**
 * inject / tree 的相关度：BM25 归一化（0–1，本次查询内的最高分 = 1）。
 * 打分口径在 `lib/memory-index.js`（词面 + 字段权重 + id/路径/命令精确命中），
 * 本函数只负责「把一次查询的所有候选按最高分归一」，不再手写 token×字段权重。
 * @param {Array<{key:string, view:object}>} items - 本次可见的全部节点。
 * @param {string} query - 查询文本。
 * @returns {Map<string, number>} 节点 key → 归一相关度（未命中 = 0）。
 */
function relevanceMapOf(items, query) {
	const map = new Map()
	if (items.length === 0) return map
	const index = buildIndex(items.map((item) => item.view))
	const matches = matchedDocsOf(index, items.map((item) => item.view), query, { limit: items.length })
	let maxScore = 0
	for (const match of matches) maxScore = Math.max(maxScore, match.score)
	if (maxScore <= 0) return map
	for (const match of matches) {
		const item = items[match.index]
		if (item === undefined) continue
		map.set(item.key, match.score / maxScore)
	}
	return map
}

/** 活跃后继反向索引（`supersedes` 指向的旧节点 → 取代它的活跃节点 id）。 */
function successorsMapOf(entries) {
	const map = new Map()
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (entry?.status !== 'active') continue
		for (const target of Array.isArray(entry.supersedes) ? entry.supersedes : []) {
			if (!map.has(target)) map.set(target, [])
			map.get(target).push(entry.id)
		}
	}
	return map
}

/**
 * 读一个可读 scope 的节点文件 + 边账本并派生森林。
 * 节点文件读失败**不降级成空表**（由 readMemoryFile 抛出，与 recall 同口径）；
 * 边账本读失败转成可见 warning，按「全部节点为根」继续（读路径绝不写边）。
 */
async function readScopeData(ctx, roots, item, exec, sinks) {
	const errors = sinks.errors
	const warnings = sinks.warnings
	const nodePath = memoryFilePath(roots, item.scope, item.role)
	const file = await readMemoryFile(ctx, nodePath, exec)
	// 坏行（节点文件 / 树文件）与语义 warning 分开：前者进 errors（{path,line,reason}），
	// 后者进 warnings（带 code：E-CYCLE / E-DEPTH / danglingEdge / R-dangling）。
	for (const row of memoryErrorRowsOf(file)) errors.push(row)
	const treePath = treePathFor(roots, item.scope, item.role)
	let treeFile = { kind: 'absent', path: treePath, edges: [], effectiveEdges: [], relations: [], warnings: [] }
	try {
		treeFile = await readTreeFile(ctx, treePath, exec)
	} catch (error) {
		warnings.push({ code: 'treeRead', path: treePath, line: null, reason: `树账本读取失败（${failureReason(error)}）；本次按「全部节点为根」处理。` })
	}
	for (const warning of treeFile.warnings) errors.push(warning)
	const forest = forestOf(file.entries, treeFile.effectiveEdges, { path: treePath, relations: treeFile.relations })
	for (const warning of forest.warnings) warnings.push(warning)
	return { scope: item.scope, role: item.role, nodePath, file, treePath, treeFile, forest }
}

/** 读使用账本（同一账本只读一次；project / role 共用工作区那份）。 */
function usageReaderOf(ctx, workspace, roots, exec, warnings) {
	const cache = new Map()
	return async (scope) => {
		const key = scope === 'user' ? 'user' : 'project'
		if (!cache.has(key)) {
			const read = await readUsageLedger(ctx, usagePathFor(workspace, roots, key), exec)
			cache.set(key, read)
			for (const warning of read.warnings) warnings.push(warning)
		}
		return cache.get(key).events
	}
}

function treeRowOf(data, view, scored) {
	return {
		id: view.id,
		kind: view.kind,
		scope: data.scope,
		role: data.role,
		parent: view.parent,
		children: view.children.slice(),
		depth: view.depth,
		orphan: view.orphan,
		orphanReason: view.orphanReason,
		cycle: view.cycle,
		related: view.related.slice(),
		score: scored.score,
		parts: scored.parts,
		uses: scored.uses,
		source: view.source,
		confidence: view.confidence,
		at: view.at,
		preview: previewOf(view.text),
		textLength: String(view.text ?? '').length,
		evidence: view.evidence,
	}
}

function isTreeVisible(view) {
	return view !== null && typeof view === 'object'
}

/**
 * `action=tree`：只读森林。默认不返回全量正文（只给 `preview`），按深度 / 条数收窄。
 * @returns 回执；参数非法 / 越权时给可读 error，不抛。
 */
async function treeAction(ctx, exec, args, deps, env) {
	const { workspace, roots, isLead, own, requested, lead } = env
	const scope = scopeOf(args, isLead, 'tree')
	const resolved = resolveTreeScope({ scope, isLead, own, requested, leadReason: lead.reason })
	if (!resolved.ok) return { ok: false, error: resolved.error }
	const depth = args.depth === undefined ? 2 : args.depth
	if (!Number.isInteger(depth) || depth < 1 || depth > 4) return { ok: false, error: 'depth 取值必须是 1–4 的整数。' }
	const limitRaw = args.limit === undefined ? 50 : args.limit
	if (!Number.isInteger(limitRaw) || limitRaw < 1) return { ok: false, error: 'limit 必须是正整数（最大 200）。' }
	const limit = Math.min(limitRaw, 200)
	const focus = typeof args.node === 'string' ? args.node.trim() : ''
	const now = typeof deps.now === 'function' ? deps.now() : Date.now()
	const errors = []
	const warnings = []
	const scopeData = []
	for (const item of resolved.scopes) scopeData.push(await readScopeData(ctx, roots, item, exec, { errors, warnings }))
	const usageOf = usageReaderOf(ctx, workspace, roots, exec, warnings)
	const scoredByKey = new Map()
	for (const data of scopeData) {
		const usage = await usageOf(data.scope)
		const successors = successorsMapOf(data.file.entries)
		for (const view of data.forest.order) {
			scoredByKey.set(treeNodeKeyOf(data, view), nodeScoreOf(view, { now, usage, tree: view, successors: successors.get(view.id) ?? [], conflicts: [] }))
		}
	}
	let focusData = null
	let focusView = null
	if (focus !== '') {
		for (const data of scopeData) {
			const view = data.forest.byId.get(focus)
			if (view !== undefined) {
				focusData = data
				focusView = view
				break
			}
		}
		if (focusView === null) return { ok: false, error: `记忆 ${focus} 不在可读范围或不存在。` }
	}
	const picked = []
	if (focusView !== null) {
		const queue = [{ view: focusView, level: 0 }]
		while (queue.length > 0) {
			const { view, level } = queue.shift()
			if (!isTreeVisible(view)) continue
			picked.push({ data: focusData, view, level })
			if (level + 1 >= depth) continue
			for (const childId of view.children) {
				const child = focusData.forest.byId.get(childId)
				if (child !== undefined) queue.push({ view: child, level: level + 1 })
			}
		}
	} else {
		for (const data of scopeData) {
			for (const view of data.forest.order) {
				if (view.depth > depth - 1) continue
				if (!isTreeVisible(view)) continue
				picked.push({ data, view })
			}
		}
	}
	const total = picked.length
	const nodes = picked.slice(0, limit).map(({ data, view, level }) => {
		const row = treeRowOf(data, view, scoredByKey.get(treeNodeKeyOf(data, view)))
		// 指定 node 时深度以该节点为 0（子树视图），而不是整棵树的绝对深度；该节点返回全量正文。
		if (level !== undefined) row.depth = level
		if (focus !== '' && view.id === focus) row.text = view.text
		return row
	})
	let rootsCount = 0
	let orphans = 0
	for (const data of scopeData) {
		rootsCount += data.forest.stats.roots
		orphans += data.forest.stats.orphans
	}
	return {
		ok: true,
		action: 'tree',
		scope,
		role: isLead ? requested : own,
		node: focus,
		depth,
		limit,
		count: nodes.length,
		total,
		truncated: nodes.length < total,
		roots: rootsCount,
		orphans,
		nodes,
		errors,
		warnings,
	}
}

/** 约束段上限（ADR-004 决策 5.1：includeConstraints 默认 true，≤300 字符）。 */
const CONSTRAINTS_MAX_CHARS = 300
/** 极端超长（header + veto 行本身 >300）时的回执提示；这是唯一允许显式超 300 的分支。 */
const CONSTRAINTS_OVER_BUDGET_HINT = '…（约束超过 300 字符预算，human_words（action=list）看全量；veto 行已完整保留）'

function constraintLineKindOf(line) {
	if (line.startsWith('人的硬约束')) return 'header'
	if (line.startsWith('- [HD-')) return line.includes('] 否决') ? 'veto' : 'constraint'
	if (line.startsWith('- 角色作用域：')) return 'roleSummary'
	if (line.includes('条未列出')) return 'omitted'
	return 'other'
}

/**
 * 约束段装预算（修订 1 / ADR 5.7）：每行要么完整保留、要么整行不出现。
 *
 * 丢弃顺序：① 未列出计数行 → ② lead 的角色摘要行 → ③ 非 veto 约束行从后往前。
 * veto 行与 header **钉住**（任何情况下不丢、不截）；若只剩 header + veto 仍 >budget，
 * 保留完整 veto 行并显式置 `budgetExceeded:true`（这是唯一允许超 300 的分支）。
 *
 * @param {string[]} lines - `constraintLinesFor` 已选好的行。
 * @param {number} [budget] - 字符预算（缺省 300）。
 * @returns {{included:boolean,budget:number,chars:number,budgetExceeded:boolean,omitted:number,lines:string[],hint?:string}|null}
 */
export function fitConstraints(lines, budget = CONSTRAINTS_MAX_CHARS) {
	const all = Array.isArray(lines) ? lines.filter((line) => typeof line === 'string' && line !== '') : []
	if (all.length === 0) return null
	const kept = all.slice()
	let omitted = 0
	const total = () => kept.join('\n').length
	while (total() > budget) {
		let index = kept.findIndex((line) => constraintLineKindOf(line) === 'omitted')
		if (index < 0) index = kept.findIndex((line) => constraintLineKindOf(line) === 'roleSummary')
		if (index < 0) {
			index = -1
			for (let cursor = kept.length - 1; cursor >= 0; cursor -= 1) {
				if (constraintLineKindOf(kept[cursor]) === 'constraint') {
					index = cursor
					break
				}
			}
		}
		if (index < 0) break
		kept.splice(index, 1)
		omitted += 1
	}
	const chars = kept.join('\n').length
	const budgetExceeded = chars > budget
	return {
		included: true,
		budget,
		chars,
		budgetExceeded,
		omitted,
		lines: kept,
		...(budgetExceeded ? { hint: CONSTRAINTS_OVER_BUDGET_HINT } : {}),
	}
}

/** 「本 agent 可见的人的话」（复用 ADR-003 的 `constraintLinesFor`；没可见约束 ⇒ 整段省略）。 */
async function constraintsForInject(ctx, workspace, { isLead, own, now, exec, warnings }) {
	const path = join(workspace, '.ops', 'human.json')
	let words = []
	try {
		const snapshot = await readTextSnapshot(ctx, path, exec)
		if (snapshot.kind === 'present') {
			try {
				const value = JSON.parse(snapshot.text)
				if (value !== null && typeof value === 'object' && Array.isArray(value.words)) words = value.words
				else warnings.push({ code: 'humanWords', path, line: null, reason: '人的话结构不是 {words:[]}；本次不附带人的约束。' })
			} catch (error) {
				warnings.push({ code: 'humanWords', path, line: null, reason: `人的话读不懂（${failureReason(error)}）；本次不附带人的约束。` })
			}
		}
	} catch (error) {
		warnings.push({ code: 'humanWords', path, line: null, reason: `人的话读取失败（${failureReason(error)}）；本次不附带人的约束。` })
	}
	const view = constraintLinesFor(words, { role: isLead ? '' : own, isLead, now, budget: budgetOf() })
	for (const note of view.notes) warnings.push({ code: 'humanConstraints', path, line: null, reason: note })
	return fitConstraints(view.lines, CONSTRAINTS_MAX_CHARS)
}

/**
 * 树位置归一（修订 1，ADR 5.2 第 6 步）：有子=1、叶有父=0.5、根叶=0.6、孤儿=0。
 * 与 P 分量的树位置同源但值不同（P 是分，treeNorm 是排序权重）。
 */
function treeNormOf(view) {
	if (view?.orphan === true) return 0
	if (Array.isArray(view?.children) && view.children.length > 0) return 1
	if (view?.parent !== null && view?.parent !== undefined) return 0.5
	return 0.6
}

/** 渲染一条注入行（放不下整条就返回 null；绝不截成半句）。 */
function renderBlockOf(candidate, available) {
	const view = candidate.view
	const label = `- [${view.id}|${view.kind}|${candidate.score}|${scopeLabelOf(candidate.data.scope, candidate.data.role)}]`
	const head = candidate.reason === 'parent' ? label + ' [父] ' : label + ' '
	const line = head + String(view.text ?? '')
	const evidence = String(view.evidence ?? '')
	if (evidence !== '') {
		const withEvidence = line + '\n  证据：' + evidence
		if (withEvidence.length <= available) return withEvidence
		const hint = '（证据见 recall id=' + view.id + '）'
		if ((line + hint).length <= available) return line + hint
	}
	return line.length <= available ? line : null
}

/** 排序口径（ADR-004 决策 5.2 第 5 步）：rank ↓ → scope 优先级（role > project > user）→ score ↓ → id ↑。 */
const TREE_SCOPE_PRIORITY = Object.freeze({ role: 2, project: 1, user: 0 })

/**
 * **auto 节点的准入门槛**：`relevance` 已归一到「本次查询最高分 = 1」（见 `relevanceMapOf`），
 * 所以这里的 0.5 是**相对 top 的一半**，不是旧 `relevanceOf`（绝对覆盖度 0..1）的 0.5 ——
 * 换成 BM25 归一后同一个字面量语义变了，这里显式命名并按下式判定，避免再被当成绝对阈值改。
 */
export const AUTO_NODE_MIN_TOP_RATIO = 0.5

function compareInjectCandidates(left, right) {
	return (
		right.rank - left.rank ||
		(TREE_SCOPE_PRIORITY[right.data.scope] ?? 0) - (TREE_SCOPE_PRIORITY[left.data.scope] ?? 0) ||
		right.score - left.score ||
		(left.view.id < right.view.id ? -1 : left.view.id > right.view.id ? 1 : 0) ||
		(left.data.role < right.data.role ? -1 : left.data.role > right.data.role ? 1 : 0)
	)
}

/**
 * `action=inject`：按需注入（ADR-004 决策 5）。只读树与节点；唯一写盘面是 usage 账本。
 */
async function injectAction(ctx, exec, args, deps, env) {
	const { workspace, roots, isLead, own, requested, lead } = env
	const scope = scopeOf(args, isLead, 'inject')
	const resolved = resolveTreeScope({ scope, isLead, own, requested, leadReason: lead.reason })
	if (!resolved.ok) return { ok: false, error: resolved.error }
	const query = typeof args.query === 'string' ? args.query.trim() : ''
	if (query === '') return { ok: false, error: 'inject 需要 query（任务描述 / 关键词）。' }
	const budget = args.budget === undefined ? 1200 : args.budget
	if (!Number.isInteger(budget) || budget < 200 || budget > 3000) return { ok: false, error: 'budget 取值必须是 200–3000 的整数。' }
	const limit = args.limit === undefined ? 8 : args.limit
	if (!Number.isInteger(limit) || limit < 1 || limit > 20) return { ok: false, error: 'limit 取值必须是 1–20 的整数。' }
	const includeConstraints = args.includeConstraints !== false
	const now = typeof deps.now === 'function' ? deps.now() : Date.now()
	const errors = []
	const warnings = []
	const scopeData = []
	for (const item of resolved.scopes) scopeData.push(await readScopeData(ctx, roots, item, exec, { errors, warnings }))
	const usageOf = usageReaderOf(ctx, workspace, roots, exec, warnings)
	// **相关度换 BM25**（检索层 1）：先把本次可见的全部节点建成一次索引、按查询归一，
	// 再回到原来的树邻域 / 预算 / 条数装配里用（回执形状与排序公式不变）。
	const indexedViews = []
	for (const data of scopeData) {
		for (const view of data.forest.order) {
			if (!isTreeVisible(view)) continue
			indexedViews.push({ key: treeNodeKeyOf(data, view), view })
		}
	}
	const relevanceByKey = relevanceMapOf(indexedViews, query)
	let lowRelevance = 0
	let autoFiltered = 0
	const candidates = []
	const scoredByKey = new Map()
	const scoreOf = (data, view, usage, successors) => {
		const key = treeNodeKeyOf(data, view)
		if (!scoredByKey.has(key)) {
			scoredByKey.set(key, nodeScoreOf(view, { now, usage, tree: view, successors: successors.get(view.id) ?? [], conflicts: [] }))
		}
		return scoredByKey.get(key)
	}
	for (const data of scopeData) {
		const usage = await usageOf(data.scope)
		const successors = successorsMapOf(data.file.entries)
		for (const view of data.forest.order) {
			if (!isTreeVisible(view)) continue
			// 保留 3 位小数：rank 由回执里同一个 `relevance` 可逐字复算（回执自洽，便于复核）。
			const rel = Math.round((relevanceByKey.get(treeNodeKeyOf(data, view)) ?? 0) * 1000) / 1000
			if (rel <= 0) {
				lowRelevance += 1
				continue
			}
			// 自动节点（source=auto，含自动提取 / 自动提升）：相关度须 ≥ 本次最高分的 AUTO_NODE_MIN_TOP_RATIO 才进候选，rank −0.05。
			const isAutoNode = view.source === 'auto'
			if (isAutoNode && rel < AUTO_NODE_MIN_TOP_RATIO) {
				autoFiltered += 1
				continue
			}
			const scored = scoreOf(data, view, usage, successors)
			const treeNorm = treeNormOf(view)
			candidates.push({
				key: treeNodeKeyOf(data, view),
				data,
				view,
				rel,
				score: scored.score,
				parts: scored.parts,
				rank: 0.5 * rel + 0.3 * scored.score / 100 + 0.2 * treeNorm - (isAutoNode ? 0.05 : 0),
				treeNorm,
				reason: 'query+score',
				auto: isAutoNode,
			})
		}
	}
	candidates.sort(compareInjectCandidates)
	// 邻域：每个入选节点最多补 1 个父节点（父是汇总节点或 score≥keepScore），每轮新增 ≤2 条；
	// 父节点即使 rel=0 也可进入，但必须排在其命中节点之后。
	const ordered = []
	const emitted = new Set()
	let neighborCount = 0
	for (const candidate of candidates) {
		if (emitted.has(candidate.key)) continue
		ordered.push(candidate)
		emitted.add(candidate.key)
		if (neighborCount >= 2) continue
		const parentId = candidate.view.parent
		if (parentId === null || parentId === undefined) continue
		const parentView = candidate.data.forest.byId.get(parentId)
		if (parentView === undefined || !isTreeVisible(parentView)) continue
		const parentKey = treeNodeKeyOf(candidate.data, parentView)
		if (emitted.has(parentKey)) continue
		const usage = await usageOf(candidate.data.scope)
		const parentScored = scoreOf(candidate.data, parentView, usage, successorsMapOf(candidate.data.file.entries))
		const isSummary = parentView.children.length > 0
		if (!isSummary && parentScored.score < NODE_SCORE_KEEP_DEFAULT) continue
		ordered.push({
			key: parentKey,
			data: candidate.data,
			view: parentView,
			rel: Math.round((relevanceByKey.get(parentKey) ?? 0) * 1000) / 1000,
			score: parentScored.score,
			parts: parentScored.parts,
			rank: 0,
			treeNorm: treeNormOf(parentView),
			reason: 'parent',
			ownerKey: candidate.key,
		})
		emitted.add(parentKey)
		neighborCount += 1
	}
	// 贪心装预算：单条放不下就跳过（不截半句）；父节点必须排在其子之后且子已入选。
	const blocks = []
	const items = []
	let budgetUsed = 0
	let omittedBudget = 0
	let omittedLimit = 0
	for (const candidate of ordered) {
		if (items.length >= limit) {
			omittedLimit += 1
			continue
		}
		if (candidate.ownerKey !== undefined && !items.some((item) => item.key === candidate.ownerKey)) {
			omittedBudget += 1
			continue
		}
		const separator = blocks.length === 0 ? '' : '\n'
		const block = renderBlockOf(candidate, budget - budgetUsed - separator.length)
		if (block === null) {
			omittedBudget += 1
			continue
		}
		blocks.push(block)
		budgetUsed += separator.length + block.length
		const view = candidate.view
		items.push({
			key: candidate.key,
			id: view.id,
			kind: view.kind,
			scope: candidate.data.scope,
			role: candidate.data.role,
			source: view.source,
				score: candidate.score,
			parts: candidate.parts,
			relevance: Math.round(candidate.rel * 1000) / 1000,
			rank: Math.round(candidate.rank * 1000) / 1000,
			text: view.text,
			evidence: view.evidence,
			auto: candidate.view.source === 'auto',
			reason: candidate.reason,
		})
	}
	const rendered = blocks.join('\n')
	const constraints = includeConstraints ? await constraintsForInject(ctx, workspace, { isLead, own, now, exec, warnings }) : null
	// 使用账本：只有 inject 记；写失败只 warning，不影响本次注入。
	// `deps.recordUsage === false` 是**库层内部开关**（工具 schema 不暴露），供确定性测试固定同一份 usage 快照。
	const ids = items.map((item) => item.id)
	const recordTargets = []
	const hasUser = resolved.scopes.some((item) => item.scope === 'user')
	const hasNonUser = resolved.scopes.some((item) => item.scope !== 'user')
	if (hasUser) recordTargets.push({ scope: 'user', ids: items.filter((item) => item.scope === 'user').map((item) => item.id) })
	if (hasNonUser || !hasUser) recordTargets.push({ scope: 'project', ids })
	for (const target of deps.recordUsage === false ? [] : recordTargets) {
		const targetPath = usagePathFor(workspace, roots, target.scope)
		const recorded = await appendUsageEvent(ctx, targetPath, {
			at: new Date(now).toISOString(),
			scope,
			queryHash: usageQueryHash(query),
			budget,
			ids: target.ids,
		}, { exec })
		if (!recorded.written) warnings.push({ code: 'usageWrite', path: recorded.path, line: null, reason: recorded.warning })
		// **检索反馈**（task-5）：命中/空结果的分母；与 `events`（U 分量）分开写，不回灌节点分。
		const retrieval = await appendRetrievalEvent(ctx, targetPath, {
			at: new Date(now).toISOString(),
			action: 'inject',
			scope,
			queryHash: usageQueryHash(query),
			ids: target.ids,
			total: candidates.length,
		}, { exec })
		if (!retrieval.written) warnings.push({ code: 'usageWrite', path: retrieval.path, line: null, reason: retrieval.warning })
	}
	let treeRoots = 0
	let treeOrphans = 0
	for (const data of scopeData) {
		treeRoots += data.forest.stats.roots
		treeOrphans += data.forest.stats.orphans
	}
	const scopeConflicts = memoryConflictsOf(scopeData.map((data) => ({ scope: data.scope, role: data.role, entries: data.file.entries })))
	const conflictHints = conflictHintsOf(scopeConflicts, ids)
	const result = {
		ok: true,
		action: 'inject',
		query,
		scope,
		role: isLead ? requested : own,
		budget,
		budgetUsed,
		count: items.length,
		limit,
		items: items.map(({ key, ...rest }) => rest),
		rendered,
		omitted: { budget: omittedBudget, limit: omittedLimit, lowRelevance, auto: autoFiltered },
		// tree.errors/warnings 与顶层同源（ADR-004 5.3）。
		tree: { roots: treeRoots, orphans: treeOrphans, errors, warnings },
		errors,
		warnings,
	}
	if (constraints !== null) result.constraints = constraints
	// 冲突只回「与本次注入条目有关的」那几对；全库冲突留给 status，不塞进检索回执。
	if (conflictHints.length > 0) result.conflictHints = conflictHints
	return result
}

// ── status 的只读树汇总（ADR-004 决策 4.2 / 7.1；读动作不产生写入）──────────

/** 单 scope 的只读树汇总（供 status 聚合；不写任何文件）。 */
async function treeStatsForScope(ctx, workspace, roots, item, file, now, exec, sinks) {
	const path = treePathFor(roots, item.scope, item.role)
	let treeFile = { kind: 'absent', path, effectiveEdges: [], relations: [], warnings: [] }
	try {
		treeFile = await readTreeFile(ctx, path, exec)
	} catch (error) {
		sinks.warnings.push({ code: 'treeRead', path, line: null, reason: `树账本读取失败（${failureReason(error)}）；按「全部节点为根」处理。` })
	}
	for (const row of memoryErrorRowsOf(file)) sinks.errors.push(row)
	for (const warning of treeFile.warnings) sinks.errors.push(warning)
	const forest = forestOf(file.entries, treeFile.effectiveEdges, { path, relations: treeFile.relations })
	for (const warning of forest.warnings) sinks.warnings.push(warning)
	return { stats: forest.stats }
}


/**
 * `write` / `promote` 的可选 parent（ADR 7.1：只作用于**本次新建的节点**；改父走 `link`）。
 * 节点已落盘、边写失败 ⇒ 不回滚节点：回执 `parentApplied:false` + warning，节点按根保留。
 * @returns `{parent, parentApplied, edge?, warning?} | null`（未给 parent ⇒ null）
 */
async function attachParentEdge(ctx, workspace, roots, scope, role, childId, parentArg, exec, now, source) {
	if (parentArg === undefined) return null
	const parent = parentArg === '-' || parentArg === null ? null : String(parentArg).trim()
	if (parent === null) return { parent: '-', parentApplied: true, edge: null }
	const path = memoryFilePath(roots, scope, role)
	const file = await readMemoryFile(ctx, path, exec)
	const nodes = new Map(file.entries.map((entry) => [entry.id, entry]))
	const parentNode = nodes.get(parent)
	if (parentNode === undefined || parentNode.status !== 'active') {
		return { parent, parentApplied: false, warning: `父节点 ${parent} 不存在或不是 active；节点 ${childId} 按根保留（可用 link 重试）。` }
	}
	try {
		const appended = await appendTreeEdges(ctx, treePathFor(roots, scope, role), [{ child: childId, parent, rel: 'part-of', at: new Date(now).toISOString(), source }], { exec, nodes })
		return { parent, parentApplied: appended.appended > 0 || appended.skipped > 0, edge: { child: childId, parent }, ...(appended.skipped > 0 ? { warning: `节点 ${childId} 已挂在 ${parent} 下（幂等）。` } : {}) }
	} catch (error) {
		return { parent, parentApplied: false, warning: `树边写入失败（${failureReason(error)}）；节点 ${childId} 按根保留（可用 link 重试）。` }
	}
}

/**
 * `write` 的可选 related（阻断 1）：与 link 同一套校验（同 scope、存在、去重），
 * 在节点已落盘后追加 R 行；失败只 warning、不回滚节点（与 parent 同语义）。
 * @returns `{related:Array<{left,right}>, warnings:Array<object>}|null`（未给 related ⇒ null）
 */
async function attachRelatedEdges(ctx, workspace, roots, scope, role, childId, relatedArg, exec, now, source) {
	if (!Array.isArray(relatedArg) || relatedArg.length === 0) return null
	const related = [...new Set(relatedArg.map((id) => String(id).trim()).filter((id) => id !== ''))]
	const path = memoryFilePath(roots, scope, role)
	const file = await readMemoryFile(ctx, path, exec)
	const nodes = new Map(file.entries.map((entry) => [entry.id, entry]))
	const warnings = []
	const rows = []
	for (const right of related) {
		if (right === childId) continue
		if (!nodes.has(right)) {
			warnings.push({ code: 'relatedEdge', path: treePathFor(roots, scope, role), line: null, reason: `related 节点 ${right} 不在 ${scope} scope；已跳过（节点已写入，可用 link 重试）。` })
			continue
		}
		rows.push({ left: childId, right })
	}
	if (rows.length === 0) return { related: [], warnings }
	try {
		const appended = await appendTreeEdges(ctx, treePathFor(roots, scope, role), [], {
			exec,
			relations: rows.map((row) => ({ left: row.left, right: row.right, at: new Date(now).toISOString(), source })),
		})
		if (appended.relations === 0) return { related: [], warnings: [...warnings, { code: 'relatedEdge', path: treePathFor(roots, scope, role), line: null, reason: 'related 边已存在（幂等跳过）。' }] }
		return { related: rows, warnings }
	} catch (error) {
		return { related: [], warnings: [...warnings, { code: 'relatedEdge', path: treePathFor(roots, scope, role), line: null, reason: `related 边写入失败（${failureReason(error)}）；节点已写入，可按 link 重试。` }] }
	}
}

/**
 * @param ctx - 宿主 ctx（只在 coordinatorCheckOf / fs 里用）。
 * @param exec - 工具执行体（agent 是调用者）。
 * @param args - 工具参数。
 * @param deps - `{ coordinatorCheckOf, roleOfName, roleIds }`；运行时注入，测试可替身。
 */
export async function teamMemory(ctx, exec, args, deps = {}) {
	const action = String(args?.action ?? '')
	if (!ACTIONS.includes(action)) {
		return { ok: false, error: `action 取值必须是 ${ACTIONS.join(' / ')} 之一。` }
	}
	const workspace = workspaceRootOf(exec)
	// `deps.dshHome` 与写路径（appendMemoryEntry）用同一份根：否则测试/嵌入形态里
	// 写用户级落在替身根、读用户级却去真实 `~/.dsh`（读到的不是自己刚写的）。
	const roots = memoryRootsOf(workspace, deps.dshHome === undefined ? {} : { dshHome: deps.dshHome })
	const lead = isLeadCaller(ctx, exec, deps)
	const isLead = lead.ok === true
	const scope = scopeOf(args, isLead, action)
	const { own, requested, nameError } = roleArg(ctx, args, exec, isLead, deps)

	if (action === 'tree' || action === 'inject') {
		if (!TREE_SCOPE_VALUES.includes(scope)) return { ok: false, error: `scope 取值必须是 ${TREE_SCOPE_VALUES.join(' / ')} 之一。` }
		const env = { workspace, roots, isLead, own, requested, lead }
		return action === 'tree' ? treeAction(ctx, exec, args, deps, env) : injectAction(ctx, exec, args, deps, env)
	}
	if (action === 'link') {
		if (!isLead) return { ok: false, error: lead.reason || '改树只有协调者能做。' }
		if (!['project', 'role', 'user'].includes(scope)) return { ok: false, error: 'scope 取值必须是 project / role / user 之一。' }
		const roleTarget = scope === 'role' ? requested : ''
		if (scope === 'role' && roleTarget === '') return { ok: false, error: 'scope=role 时必须给 role。' }
		return linkMemory(ctx, workspace, { ...args, scope, role: roleTarget }, { roots, exec, now: typeof deps.now === 'function' ? deps.now() : undefined, dshHome: deps.dshHome })
	}
	if (scope === 'auto' || scope === 'all') return { ok: false, error: 'scope=auto / all 只用于 tree / inject。' }
	if (action === 'write') {
		if (!isLead && (scope === 'project' || scope === 'user')) {
			return { ok: false, error: lead.reason || '成员只能写自己的角色记忆。' }
		}
		const targetRole = scope === 'role' ? (isLead ? requested : own) : ''
		if (scope === 'role') {
			if (targetRole === '') return { ok: false, error: isLead ? 'scope=role 时必须给 role。' : '成员名读不出角色：' + (nameError === '' ? '先按 <角色>-<序号> 命名，或回给协调者代记。' : nameError + '（先按 <角色>-<序号> 命名，或回给协调者代记）') }
			if (!isLead && requested !== '' && requested !== own) return { ok: false, error: `成员只能写自己的角色记忆（${own}），不能写 ${requested}。` }
		}
		if (scope === 'user' && !isLead) return { ok: false, error: lead.reason || '用户级记忆只有协调者能写。' }
		const entry = validateMemoryEntry({
			kind: args.kind,
			text: args.text,
			evidence: args.evidence,
			confidence: args.confidence,
			tags: args.tags,
			supersedes: args.supersedes,
			source: isLead ? 'lead' : 'member:' + callerInfo(ctx, exec).name,
			at: new Date(typeof deps.now === 'function' ? deps.now() : Date.now()).toISOString(),
		})
		// **v2 评分过滤**（HD-051 / §五.2）：自动提取与 member 写入必须过分数 + 可靠性门槛；
		// human / lead 人工写入绕过分数门槛（G3 降为 warning，低分不丢）。不过 ⇒ 不落盘。
		const configRead = await readMemoryConfigOf(ctx, workspace, exec)
		const gate = activeAdmissionOf(entry, { now: typeof deps.now === 'function' ? deps.now() : Date.now(), minScore: configRead.config.activeScoreMin })
		if (gate.ok !== true) {
			return { ok: false, error: `记忆未落盘：${gate.reasons.join('；')}（补强证据 / 提高置信度后重写；v2 不建候选）。`, score: gate.score, parts: gate.parts }
		}
		const written = await appendMemoryEntry(ctx, workspace, entry, {
			scope,
			role: targetRole,
			exec,
			dshHome: deps.dshHome,
			now: typeof deps.now === 'function' ? deps.now() : Date.now(),
			perKindCap: configRead.config.perKindCap,
			scoreOf: activeScoreOfAt,
		})
		invalidateMemoryDigest(workspace)
		const nowWrite = typeof deps.now === 'function' ? deps.now() : Date.now()
		const edgeSource = isLead ? 'lead' : 'member:' + callerInfo(ctx, exec).name
		const parentEdge = await attachParentEdge(ctx, workspace, roots, scope, targetRole, written.entry.id, args.parent, exec, nowWrite, edgeSource)
		const relatedEdge = await attachRelatedEdges(ctx, workspace, roots, scope, targetRole, written.entry.id, args.related, exec, nowWrite, edgeSource)
		const writeWarnings = [
			...(parentEdge?.warning === undefined ? [] : [{ code: 'parentEdge', path: treePathFor(roots, scope, targetRole), line: null, reason: parentEdge.warning }]),
			...(relatedEdge?.warnings ?? []),
		]
		const gateWarnings = [...(configRead.warnings ?? []), ...(gate.warnings ?? [])]
		return { ok: true, action, scope, role: targetRole, id: written.entry.id, file: written.path, score: gate.score, parts: gate.parts, ...(gateWarnings.length === 0 ? {} : { warnings: gateWarnings }), ...(parentEdge === null ? {} : { parent: parentEdge.parent, parentApplied: parentEdge.parentApplied, ...(parentEdge.edge === null ? {} : { edge: parentEdge.edge }) }), ...(relatedEdge === null ? {} : { related: relatedEdge.related }), ...(writeWarnings.length === 0 ? {} : { warnings: [...gateWarnings, ...writeWarnings] }), ...(written.evicted === undefined ? {} : { evicted: written.evicted }), ...(written.superseded === undefined ? {} : { superseded: written.superseded }) }
	}

	if (action === 'delete') {
		if (!isLead) return { ok: false, error: lead.reason || '删除记忆只有协调者能做。' }
		if (!['project', 'role', 'user'].includes(scope)) return { ok: false, error: 'scope 取值必须是 project / role / user 之一。' }
		if (scope === 'role' && requested === '') return { ok: false, error: 'scope=role 删除时必给 role。' }
		const raw = Array.isArray(args?.ids) ? args.ids : typeof args?.id === 'string' ? [args.id] : []
		if (raw.length === 0) return { ok: false, error: 'delete 需要 ids（1–500 条记忆 id，形如 M-xxxxxxxx）。' }
		const deleted = await deleteMemoryEntriesDirect(ctx, workspace, { scope, role: requested, ids: raw, exec, dshHome: deps.dshHome })
		invalidateMemoryDigest(workspace)
		return { ok: true, action: 'delete', scope, role: requested, ...deleted }
	}

	if (action === 'recall') {
		// 保留 scope 归属：冲突提示只在同一 scope 内比较，不能把项目条目与角色条目混成一对。
		const recallScopes = []
		const project = await readOrFail(ctx, memoryFilePath(roots, 'project'), exec)
		recallScopes.push({ scope: 'project', role: '', entries: project.entries })
		if (isLead) {
			const role = requested
			if (role !== '') recallScopes.push({ scope: 'role', role, entries: (await readOrFail(ctx, memoryFilePath(roots, 'role', role), exec)).entries })
		} else {
			if (requested !== '' && requested !== own) return { ok: false, error: `成员只能读自己的角色记忆（${own}），不能读 ${requested}。` }
			recallScopes.push({ scope: 'role', role: own, entries: (await readOrFail(ctx, memoryFilePath(roots, 'role', own), exec)).entries })
		}
		if (scope === 'user') {
			if (!isLead) return { ok: false, error: lead.reason || '成员不能读用户级记忆。' }
			recallScopes.push({ scope: 'user', role: '', entries: (await readOrFail(ctx, memoryFilePath(roots, 'user'), exec)).entries })
		}
		const files = recallScopes.flatMap((item) => item.entries)
		const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 50) : 10
		const usageNow = typeof deps.now === 'function' ? deps.now() : Date.now()
		// **打分换成检索层 1**：kind/tags 仍是硬过滤（`facetsFilterOf`），相关度交给 BM25 融合分；
		// 查询为空（或纯标点）时保持原文件顺序（`retrieveMemory` 的无查询分支）。
		const queryText = typeof args.query === 'string' ? args.query.trim() : ''
		const candidates = facetsFilterOf(files, args)
		const rows = queryText !== '' && tokenizeOf(queryText).length === 0
			? []
			: retrieveMemory({ scopes: [{ scope: 'project', role: '', entries: candidates }], query: queryText, now: usageNow, limit, provider: 'bm25' }).map((item) => item.entry)
		// **检索反馈**（task-5）：记「这次查了什么、回了哪些 id」；只写派生账，不写记忆正文。
		// `recall` 不进 U 分量（「看过 ≠ 用过」，ADR-004）：retrieval 流与 events 流分开存。
		const warnings = []
		if (deps.recordUsage !== false) {
			const target = scope === 'user' ? 'user' : 'project'
			const targetPath = usagePathFor(workspace, roots, target)
			// **读路径不为派生账新建 `.ops`**（旧布局迁移只在写路径）：账本已存在才追加检索记录；
			// 首次 inject（既有行为，会建账）之后 recall 才开始记账。
			const probe = await readUsageLedger(ctx, targetPath, exec)
			if (probe.kind === 'absent') {
				// 没有账本 = 还没有任何检索历史：这次不记（也不建目录）。
			} else if (probe.kind === 'error') {
				warnings.push(...probe.warnings)
			} else {
				const recorded = await appendRetrievalEvent(ctx, targetPath, {
				at: new Date(usageNow).toISOString(),
				action: 'recall',
				scope,
				queryHash: usageQueryHash(args.query),
				ids: rows.map((row) => row.id),
				total: recallPoolOf(files).length,
			}, { exec })
				if (!recorded.written) warnings.push({ code: 'usageWrite', path: recorded.path, line: null, reason: recorded.warning })
			}
		}
		// **冲突提示**（只提示）：同 scope 内、与本次返回条目有关的对子；不改任何条目。
		const conflictHints = conflictHintsOf(memoryConflictsOf(recallScopes), rows.map((row) => row.id))
		return {
			ok: true,
			action,
			count: rows.length,
			total: recallPoolOf(files).length,
			entries: rows,
			retrieval: { action: 'recall', returned: rows.length, empty: rows.length === 0 },
			...(conflictHints.length === 0 ? {} : { conflictHints }),
			...(warnings.length === 0 ? {} : { warnings }),
			...(rows.length === 0 ? { hint: RECALL_EMPTY_HINT } : {}),
		}
	}

	if (action === 'feedback') {
		// **采用反馈**（task-5）：显式声明哪些检索到的条目真被用了。只写派生账，不写记忆正文。
		const rawIds = Array.isArray(args.ids) ? args.ids : typeof args.id === 'string' ? [args.id] : []
		const ids = [...new Set(rawIds.filter((id) => typeof id === 'string' && MEMORY_ID_RE.test(id)))]
		if (ids.length === 0) return { ok: false, error: 'feedback 需要 ids（形如 M-xxxxxxxx 的记忆 id）。' }
		if (ids.length > 50) return { ok: false, error: 'feedback 一次最多 50 条。' }
		if (scope === 'user' && !isLead) return { ok: false, error: lead.reason || '成员不能写用户级账本。' }
		const usageNow = typeof deps.now === 'function' ? deps.now() : Date.now()
		const target = scope === 'user' ? 'user' : 'project'
		const info = callerInfo(ctx, exec)
		const recorded = await appendFeedbackEvent(ctx, usagePathFor(workspace, roots, target), {
			at: new Date(usageNow).toISOString(),
			scope,
			...(typeof args.query === 'string' && args.query.trim() !== '' ? { queryHash: usageQueryHash(args.query) } : {}),
			ids,
			caller: isLead ? 'lead' : 'member',
			source: typeof info.name === 'string' ? info.name : '',
		}, { exec })
		if (!recorded.written) return { ok: false, error: recorded.warning }
		// 回执带更新后的读数（同一套口径；读失败只是这一行少给，不影响已经落账的反馈）。
		const usage = { retrievals: [], feedback: [] }
		for (const ledgerScope of isLead ? ['project', 'user'] : ['project']) {
			const reading = await readUsageLedger(ctx, usagePathFor(workspace, roots, ledgerScope), exec)
			usage.retrievals.push(...(reading.retrievals ?? []))
			usage.feedback.push(...(reading.feedback ?? []))
		}
		return { ok: true, action: 'feedback', recorded: { ids, scope, path: recorded.path }, retrieval: retrievalMetricsOf(usage) }
	}

	// status（v2：只报 active；不报退役 / 归档 / 待复核）
	const statusNow = typeof deps.now === 'function' ? deps.now() : Date.now()
	const treeErrors = []
	const treeWarnings = []
	const treeSinks = { errors: treeErrors, warnings: treeWarnings }
	const project = await readMemoryFile(ctx, memoryFilePath(roots, 'project'), exec)
	const statusScopes = [{ scope: 'project', role: '', entries: project.entries }]
	const projectTree = await treeStatsForScope(ctx, workspace, roots, { scope: 'project', role: '' }, project, statusNow, exec, treeSinks)
	const roles = []
	const visibleRoles = isLead ? roleIdsOf(deps) : (own === '' ? [] : [own])
	let entriesActive = project.entries.length
	let treeRoots = projectTree.stats.roots
	let treeActive = projectTree.stats.active
	let treeMaxDepth = projectTree.stats.maxDepth
	let treeOrphans = projectTree.stats.orphans
	for (const role of visibleRoles) {
		const file = await readMemoryFile(ctx, memoryFilePath(roots, 'role', role), exec)
		statusScopes.push({ scope: 'role', role, entries: file.entries })
		const roleTree = await treeStatsForScope(ctx, workspace, roots, { scope: 'role', role }, file, statusNow, exec, treeSinks)
		treeRoots += roleTree.stats.roots
		treeActive += roleTree.stats.active
		treeMaxDepth = Math.max(treeMaxDepth, roleTree.stats.maxDepth)
		treeOrphans += roleTree.stats.orphans
		entriesActive += file.entries.length
		const errors = memoryErrorRowsOf(file)
		if (file.entries.length === 0 && errors.length === 0) continue
		roles.push({ role, path: file.path, ...maturityOf(file.entries), errors })
	}
	const user = isLead ? await readMemoryFile(ctx, memoryFilePath(roots, 'user'), exec) : { kind: 'absent', entries: [], errors: [], path: '' }
	if (isLead) statusScopes.push({ scope: 'user', role: '', entries: user.entries })
	if (isLead) {
		entriesActive += user.entries.length
		const userTree = await treeStatsForScope(ctx, workspace, roots, { scope: 'user', role: '' }, user, statusNow, exec, treeSinks)
		treeRoots += userTree.stats.roots
		treeActive += userTree.stats.active
		treeMaxDepth = Math.max(treeMaxDepth, userTree.stats.maxDepth)
		treeOrphans += userTree.stats.orphans
	}
	const tree = {
		roots: treeRoots,
		active: treeActive,
		maxDepth: treeMaxDepth,
		orphans: treeOrphans,
		errors: treeErrors,
		warnings: treeWarnings,
	}
	// **检索反馈读数**（task-5）：项目 / 角色共用工作区那份账；用户级账只有协调者读。
	const usageWarnings = []
	const usage = { retrievals: [], feedback: [] }
	for (const ledgerScope of isLead ? ['project', 'user'] : ['project']) {
		const reading = await readUsageLedger(ctx, usagePathFor(workspace, roots, ledgerScope), exec)
		usageWarnings.push(...(reading.warnings ?? []))
		usage.retrievals.push(...(reading.retrievals ?? []))
		usage.feedback.push(...(reading.feedback ?? []))
	}
	const retrieval = { ...retrievalMetricsOf(usage), ...(usageWarnings.length === 0 ? {} : { warnings: usageWarnings }) }
	const conflicts = memoryConflictsOf(statusScopes)
	return {
		ok: true,
		action,
		workspace,
		project: {
			path: project.path,
			count: project.entries.length,
			...projectMaturityOf(project.entries),
			errors: memoryErrorRowsOf(project),
		},
		roles,
		user: { path: user.path, count: user.entries.length, errors: memoryErrorRowsOf(user) },
		entries: { active: entriesActive },
		tree,
		retrieval,
		conflicts,
	}
}
