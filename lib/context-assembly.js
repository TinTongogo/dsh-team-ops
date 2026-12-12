/**
 * **上下文装配（设计 §三）：角色段之外的第二段「任务相关项目记忆」**。
 *
 * 设计出处：`docs/design/role-memory-retrieval-and-learning-002.md` 的「三、装配层」——
 * 常驻约束（已有）→ 角色记忆（`lib/role-memory-brief.js`）→ **任务相关项目记忆（本文件）** → 指针句。
 *
 * 口径：
 *   · 只读 `scope=project` 那份记忆文件（`.dsh/team-ops/memory/project.md`），只取 active；
 *   · 用 `retrieveMemory({provider:'bm25'})` 按任务文本取 top-K（缺省 8 条 / 800 字符）；
 *   · 行格式与角色段**同一份**（`memoryBriefLineOf`：`- [kind] 文本（M-xxxxxxxx；evidence）`，
 *     evidence 超 80 字符截断），摘要标题独立 `【项目记忆】`；
 *   · **去重**：与角色段已选条目按 id、或正文字符 bigram Dice ≥0.9 跳过（角色段优先；
 *     调用方传 `excludeIds`，`role` 用来读回角色段那几条的正文做相似度比对）；
 *   · 空 / 缺 / 读坏 ⇒ `text:''`（不注入、不挡建人）；读坏给 `error`，由调用方写进 warnings；
 *   · query 非空但**分词为空**（纯标点 / 排版符号 / 表情）⇒ 视同"没有任务相关查询"，不注入
 *     （不退到 `retrieveMemory` 的"无查询按文件顺序"兼容分支，也不记 assembly）。
 *
 * 预算常量是**单源**：`CONTEXT_ASSEMBLY_BUDGET = { role: 1200, project: 800 }`，供 `member-engine`
 * 拼 promptText 时用（角色段 / 项目段各自独立预算，超预算截断并标注）。
 */
import { memoryFilePath, memoryRootsOf, readMemoryFile } from './memory-store.js'
import { workspaceRootOf } from './ledger-store.js'
import { tokenizeOf } from './memory-index.js'
import { retrieveMemory } from './memory-retrieval.js'
import { ROLE_MEMORY_BRIEF_DUPLICATE_DICE, memoryBriefLineOf, nearDuplicateDiceOf } from './role-memory-brief.js'

/** 装配预算（字符；单源，可配）：角色段 1200 + 项目段 800。 */
export const CONTEXT_ASSEMBLY_BUDGET = Object.freeze({ role: 1200, project: 800 })
/** 各段条数上限（与预算配合；角色沿用 20，项目 8）。 */
export const CONTEXT_ASSEMBLY_MAX_ENTRIES = Object.freeze({ role: 20, project: 8 })
/** 项目段的标题（独立一段，不并进角色段）。 */
export const PROJECT_MEMORY_TITLE = '【项目记忆】'
/** 项目段截断时的指路句（全文走 recall scope=project）。 */
export const PROJECT_MEMORY_TRUNCATED_NOTE = '（摘要已截断；更长的用 team_memory recall scope=project 读）'
// 近重复阈值与 Dice 算法**不另写一份**：引角色段那一份（同一口径、同一算法，单源）。

/** 正整数归一（配置值非法时回落到缺省；不把 0 / 负数当"不限"）。 */
function positiveIntOf(value, fallback) {
	return Number.isInteger(value) && value > 0 ? value : fallback
}

/** 角色段已选条目的正文（读角色文件；读不到就只按 id 去重，不挡项目段）。 */
async function roleSelectedTextsOf(ctx, roots, exec, role, ids) {
	if (ids.size === 0 || typeof role !== 'string' || role.trim() === '') return []
	try {
		const file = await readMemoryFile(ctx, memoryFilePath(roots, 'role', role.trim()), exec)
		return file.entries.filter((entry) => ids.has(entry.id) && typeof entry.text === 'string').map((entry) => entry.text)
	} catch {
		return []
	}
}

/** 段内近重复合并（按传入优先级：检索结果已按分数降序，保留高分那条）。 */
function mergeNearDuplicatesOf(entries) {
	const kept = []
	for (const entry of entries) {
		if (kept.some((other) => nearDuplicateDiceOf(entry?.text, other?.text) >= ROLE_MEMORY_BRIEF_DUPLICATE_DICE)) continue
		kept.push(entry)
	}
	return kept
}

/**
 * 读**任务相关的项目记忆摘要**（设计 §三的第二段）。
 *
 * @param ctx - 宿主 ctx（`readMemoryFile` 经 `ctx.fs` 读盘）。
 * @param exec - 调用方（取工作区根）。
 * @param {{query?:string, budgetChars?:number, maxEntries?:number, role?:string, excludeIds?:string[]}} [options]
 *   `query` = 派活文本；`role`/`excludeIds` = 角色段已选条目（角色段优先去重）。
 * @returns `{ text, count, total, truncated, error, path, ids }`：`text === ''` 表示不注入；
 *   `error !== null` 表示读坏（调用方写 warnings，**不挡建人**）；`ids` 是实际注入的项目条目 id。
 */
export async function projectMemoryBriefOf(ctx, exec, options = {}) {
	const empty = { text: '', count: 0, total: 0, truncated: false, error: null, path: '', ids: [] }
	const budgetChars = positiveIntOf(options.budgetChars, CONTEXT_ASSEMBLY_BUDGET.project)
	const maxEntries = positiveIntOf(options.maxEntries, CONTEXT_ASSEMBLY_MAX_ENTRIES.project)
	const query = typeof options.query === 'string' ? options.query.trim() : ''
	// 项目段只注入「任务相关」的条目：没有查询就不猜（与角色段的无查询回退不同，角色段是兼容旧行为）。
	if (query === '') return empty
	const excludeIds = new Set((Array.isArray(options.excludeIds) ? options.excludeIds : []).filter((id) => typeof id === 'string' && id !== ''))
	// **分词为空也算"没有查询"**：query 是纯标点 / 表情 / 空白时，`retrieveMemory` 会走"无查询 ⇒ 按
	// 文件顺序返回"的兼容分支，项目段会变成前 8 条无关记忆 —— 这里必须先拦住（不注入、不记 assembly）。
	if (tokenizeOf(query).length === 0) return empty
	let path = ''
	try {
		const roots = memoryRootsOf(workspaceRootOf(exec))
		path = memoryFilePath(roots, 'project')
		const file = await readMemoryFile(ctx, path, exec)
		if (file.kind !== 'present') return { ...empty, path }
		// **读坏不注入**：坏行交给调用方说，不把"看起来全"的半份注入。
		if (file.errors.length > 0) {
			return { ...empty, path, error: `项目记忆文件有 ${file.errors.length} 行读不懂（${path}），本次不注入摘要` }
		}
		const entries = file.entries.filter((entry) => entry !== null && typeof entry === 'object' && entry.status === 'active')
		if (entries.length === 0) return { ...empty, path }
		const ranked = retrieveMemory({ scopes: [{ scope: 'project', role: '', entries }], query, now: Date.now(), limit: maxEntries, provider: 'bm25' }).map((item) => item.entry)
		if (ranked.length === 0) return { ...empty, path }
		// 与角色段去重（角色段优先）：id 直接跳过；正文相似度 ≥0.9 也跳过。
		const roleTexts = await roleSelectedTextsOf(ctx, roots, exec, options.role, excludeIds)
		const deduped = []
		for (const entry of ranked) {
			if (excludeIds.has(entry.id)) continue
			if (roleTexts.some((text) => nearDuplicateDiceOf(entry?.text, text) >= ROLE_MEMORY_BRIEF_DUPLICATE_DICE)) continue
			deduped.push(entry)
		}
		const picked = mergeNearDuplicatesOf(deduped)
		if (picked.length === 0) return { ...empty, path, total: ranked.length }
		const rows = picked
			.map((entry) => ({ id: typeof entry?.id === 'string' ? entry.id : '', line: memoryBriefLineOf(entry) }))
			.filter((row) => row.line !== '')
		if (rows.length === 0) return { ...empty, path }
		const kept = []
		let chars = PROJECT_MEMORY_TITLE.length
		for (const row of rows) {
			const cost = row.line.length + 1 // 换行
			if (chars + cost > budgetChars) break
			kept.push(row)
			chars += cost
		}
		const truncated = kept.length < rows.length
		const parts = [PROJECT_MEMORY_TITLE, ...kept.map((row) => row.line)]
		if (truncated) parts.push(PROJECT_MEMORY_TRUNCATED_NOTE)
		let text = parts.join('\n')
		// 截断提示本身也要算进预算：超了就继续按顺序退条目（极端长文本时才会走到）。
		while (text.length > budgetChars && kept.length > 0) {
			kept.pop()
			text = [PROJECT_MEMORY_TITLE, ...kept.map((row) => row.line), PROJECT_MEMORY_TRUNCATED_NOTE].join('\n')
		}
		const ids = kept.map((row) => row.id).filter((id) => id !== '')
		return { text, count: kept.length, total: rows.length, truncated: truncated || text.length < parts.join('\n').length, error: null, path, ids }
	} catch (error) {
		return { ...empty, path, error: `项目记忆读不到：${error instanceof Error ? error.message : String(error)}` }
	}
}
