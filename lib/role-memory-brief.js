/**
 * **角色记忆摘要**（B：角色层记忆随角色持久化，下次使用该角色时自动生效；
 * 检索层 1→2：摘要改为**按任务文本检索**该角色 top-K，再按预算装配）。
 *
 * 角色记忆已按角色落盘（`.dsh/team-ops/memory/roles/<role>.md`，`scope=role` 写入）；本模块只做
 * 「读该角色自己的 active 条目 → 按派活文本取相关条目 → 压成一小段可随派活提示词带走的摘要」。
 * 判据与存储格式都在 `lib/memory-store.js`（本文件不另写一份解析），
 * 全文仍由 `team_memory recall scope=role` 读。
 *
 * 最小装配规则（`docs/design/role-memory-retrieval-and-learning-002.md` 的「三、装配层」）：
 *   · 行格式 `- [kind标签] 文本（M-xxxxxxxx；evidence）`（id 可回查、证据可核；evidence 过长截到
 *     80 字符内），`ids` 与行一一对应；
 *   · 同 `supersedes` 链只留活跃（被活跃条目点名的旧条目不进摘要）；
 *   · 近重复合并：同角色内正文相似度（字符 bigram Dice）≥0.9 的条目只留**分数最高**的一条；
 *   · 检索路径上做 MMR（λ=0.7）挑不重复的条目，且**同 kind 最多占一半条目**；
 *     MMR 同分 / 近似时 pitfall、decision 优先（kind 加成，不压过明显更高的相关度）；
 *   · 预算内截断，截断时标「摘要已截断…」并指路 recall。
 *
 * 边界：
 *   · **只读、只取本角色**那一份文件；不混入项目 / 用户级或别的角色；
 *   · 空文件 / 文件不在 ⇒ `text: ''`（不注入、不挡建人）；文件在但**读坏**（坏行 / 读失败）⇒ 同样不注入，
 *     由 `error` 交给调用方写进 spawn 回执的 warnings（不抛、不挡建人）；
 *   · 回执带 `ids`（这次**实际注入**的条目 id，按注入顺序；供调用方记装配反馈，不参与文案）；
 *   · 上限缺省 20 条 / 1600 字符（含标题行；可由调用方用 `maxEntries` / `budgetChars` 覆盖）；
 *   · 无查询、或查询一个词都没命中（如派活文本只是寒暄）⇒ 回退文件顺序（兼容旧行为），
 *     不因为检索不到就让成员拿着空摘要开工；回退路径同样做近重复合并（保留文件里最先出现的那条，
 *     因为那里没有可比较的检索分）。
 */
import { memoryFilePath, memoryRootsOf, readMemoryFile } from './memory-store.js'
import { workspaceRootOf } from './ledger-store.js'
import { buildIndex, matchedDocsOf, tokenizeOf } from './memory-index.js'

export const ROLE_MEMORY_BRIEF_MAX_ENTRIES = 20
export const ROLE_MEMORY_BRIEF_MAX_CHARS = 1600
/** MMR 的 λ（相关性权重；0.7 = 七成相关、三成去重）。 */
export const ROLE_MEMORY_BRIEF_MMR_LAMBDA = 0.7
/** 证据指针最长字符数（超出截到 ≤80 + …；设计 §三要求带 evidence 指针）。 */
export const ROLE_MEMORY_BRIEF_EVIDENCE_MAX = 80
/** 近重复判定阈值（字符 bigram Dice；同角色内 ≥0.9 视为同一句话的不同写法）。 */
export const ROLE_MEMORY_BRIEF_DUPLICATE_DICE = 0.9
/**
 * MMR 选择时的 kind 加成：pitfall / decision 在同分或近似时优先于 fact / workflow / convention。
 * 值刻意小（0.02）：只翻转"近似同分"，不压过明显更高的相关度。
 */
export const ROLE_MEMORY_BRIEF_KIND_BONUS = Object.freeze({ pitfall: 0.02, decision: 0.02 })

/** 类别标签（与记忆 kind 同一套五类；读不出的 kind 按「记录」）。 */
const KIND_LABEL = { fact: '事实', decision: '决定', pitfall: '坑', convention: '约定', workflow: '流程' }

/** 截断时那句指路（全文仍靠 recall）。 */
export const ROLE_MEMORY_BRIEF_TRUNCATED_NOTE = '（摘要已截断；更长的用 team_memory recall scope=role 读）'

/** 证据指针（设计 §三：`（M-xxxxxxxx；evidence）`）：过长截到 ≤80 字符 + …。 */
function evidencePointerOf(entry) {
	const raw = typeof entry?.evidence === 'string' ? entry.evidence.trim() : ''
	if (raw === '') return ''
	return raw.length > ROLE_MEMORY_BRIEF_EVIDENCE_MAX ? raw.slice(0, ROLE_MEMORY_BRIEF_EVIDENCE_MAX) + '…' : raw
}

/** 一条记忆的摘要行：`- [<类别>] <text>（<id>；<evidence>）`；空正文不出行。 */
export function memoryBriefLineOf(entry) {
	const text = typeof entry?.text === 'string' ? entry.text.trim() : ''
	if (text === '') return ''
	const label = KIND_LABEL[entry?.kind] ?? '记录'
	const pointer = [typeof entry?.id === 'string' && entry.id !== '' ? entry.id : '', evidencePointerOf(entry)].filter((part) => part !== '').join('；')
	return pointer === '' ? `- [${label}] ${text}` : `- [${label}] ${text}（${pointer}）`
}

/** 字符 bigram 集合（近重复判定用；单字符文本收自身）。 */
function charBigramsOf(value) {
	const chars = [...String(value ?? '')]
	const grams = new Set()
	if (chars.length === 1) grams.add(chars[0])
	for (let index = 0; index + 1 < chars.length; index += 1) grams.add(chars[index] + chars[index + 1])
	return grams
}

/** 两个 bigram 集合的 Dice（0–1）；空集 ⇒ 0（不把"都没有字"当相同）。 */
function bigramDiceOfSets(left, right) {
	if (left.size === 0 || right.size === 0) return 0
	let shared = 0
	for (const gram of left) if (right.has(gram)) shared += 1
	return (2 * shared) / (left.size + right.size)
}

/** 字符 bigram Dice（0–1）：同角色内 ≥0.9 视为近重复（与检索的 token Jaccard 分开算）。 */
export function nearDuplicateDiceOf(leftText, rightText) {
	return bigramDiceOfSets(charBigramsOf(leftText), charBigramsOf(rightText))
}

/** 正整数归一（配置值非法时回落到缺省；不把 0 / 负数当"不限"）。 */
function positiveIntOf(value, fallback) {
	return Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * 装配候选：active + 同 `supersedes` 链只留活跃（被活跃条目点名的旧条目去掉）。
 * @param {Array<object>} entries - 文件里的条目。
 * @returns {Array<object>} 可进摘要的条目（保持文件顺序）。
 */
export function briefCandidatesOf(entries) {
	const active = (Array.isArray(entries) ? entries : []).filter((entry) => entry !== null && typeof entry === 'object' && entry.status === 'active')
	const superseded = new Set()
	for (const entry of active) {
		for (const id of Array.isArray(entry.supersedes) ? entry.supersedes : []) superseded.add(id)
	}
	return active.filter((entry) => !superseded.has(entry.id))
}

/** 一条条目的词集合（MMR 的相似度用；与检索同一套分词，不另写口径）。 */
function tokenSetOf(entry) {
	return new Set(tokenizeOf([entry?.text, Array.isArray(entry?.tags) ? entry.tags.join(' ') : '', entry?.evidence, entry?.kind].join(' ')))
}

/** Jaccard 相似度（0–1；两边都空 ⇒ 0，不把"都没有词"当相同）。 */
function similarityOf(left, right) {
	if (left.size === 0 || right.size === 0) return 0
	let shared = 0
	for (const token of left) if (right.has(token)) shared += 1
	return shared / (left.size + right.size - shared)
}

/**
 * 近重复合并：同角色内正文字符 bigram Dice ≥0.9 的条目只留**最先出现的那条**。
 * 调用方保证传入顺序 = 保留优先级（检索路径按分数降序、回退路径按文件顺序）。
 * @param {Array<object>} list - 候选条目。
 * @returns {Array<object>} 去近重复后的条目（保持输入顺序）。
 */
function mergeNearDuplicatesOf(list) {
	const kept = []
	const keptBigrams = []
	for (const entry of Array.isArray(list) ? list : []) {
		const grams = charBigramsOf(entry?.text)
		const duplicate = keptBigrams.some((other) => bigramDiceOfSets(grams, other) >= ROLE_MEMORY_BRIEF_DUPLICATE_DICE)
		if (duplicate) continue
		kept.push(entry)
		keptBigrams.push(grams)
	}
	return kept
}

/**
 * 选出要装配的条目（纯函数，便于单测）：查询非空且命中 ⇒ 近重复合并 → MMR（+ kind 优先）+ 同 kind 上限；
 * 否则回退文件顺序（兼容；同样做近重复合并，保留文件里最先出现的那条）。
 *
 * @param {Array<object>} entries - `briefCandidatesOf` 的产物。
 * @param {string} query - 派活文本。
 * @param {{maxEntries?:number}} [options] - 条数上限（缺省 20）。
 * @returns {{entries:Array<object>, ranked:boolean}} `ranked=false` 表示走的是文件顺序回退。
 */
export function selectBriefEntriesOf(entries, query, options = {}) {
	const list = Array.isArray(entries) ? entries : []
	const maxEntries = positiveIntOf(options.maxEntries, ROLE_MEMORY_BRIEF_MAX_ENTRIES)
	const queryText = typeof query === 'string' ? query.trim() : ''
	// 回退路径返回**全量**（由调用方按 maxEntries / 预算截断并正确标 truncated）：
	// 在这里先 slice 会让「超过 20 条」永远标不出截断。
	if (list.length === 0 || queryText === '') return { entries: mergeNearDuplicatesOf(list), ranked: false }
	const index = buildIndex(list)
	const matches = matchedDocsOf(index, list, queryText, { limit: list.length })
	if (matches.length === 0) return { entries: mergeNearDuplicatesOf(list), ranked: false }
	// **近重复合并（按分数）**：matches 已按分数降序，先留高分那条，低分的近重复不进 MMR 池。
	const deduped = []
	const dedupedBigrams = []
	for (const match of matches) {
		const entry = list[match.index]
		const grams = charBigramsOf(entry?.text)
		const duplicate = dedupedBigrams.some((other) => bigramDiceOfSets(grams, other) >= ROLE_MEMORY_BRIEF_DUPLICATE_DICE)
		if (duplicate) continue
		deduped.push(match)
		dedupedBigrams.push(grams)
	}
	const topScore = deduped[0]?.score ?? 0
	const relevanceByIndex = new Map()
	for (const match of deduped) relevanceByIndex.set(match.index, topScore > 0 ? match.score / topScore : 0)
	// 多样性：同 kind 最多占一半条目（向下取整至少 1 条，避免只有一种 kind 时一条都留不下）。
	const kindCap = Math.max(1, Math.floor(maxEntries / 2))
	const tokens = list.map(tokenSetOf)
	const selected = []
	const selectedIndexes = []
	const kindCounts = new Map()
	const pool = new Set(deduped.map((match) => match.index))
	while (selected.length < maxEntries && pool.size > 0) {
		let bestIndex = -1
		let bestScore = Number.NEGATIVE_INFINITY
		for (const index of pool) {
			const kind = String(list[index]?.kind ?? '')
			if ((kindCounts.get(kind) ?? 0) >= kindCap) continue
			let maxSimilarity = 0
			for (const chosen of selectedIndexes) maxSimilarity = Math.max(maxSimilarity, similarityOf(tokens[index], tokens[chosen]))
			const kindBonus = ROLE_MEMORY_BRIEF_KIND_BONUS[kind] ?? 0
			const mmr = ROLE_MEMORY_BRIEF_MMR_LAMBDA * (relevanceByIndex.get(index) ?? 0) - (1 - ROLE_MEMORY_BRIEF_MMR_LAMBDA) * maxSimilarity + kindBonus
			const better = mmr > bestScore + 1e-12 || (Math.abs(mmr - bestScore) <= 1e-12 && (bestIndex < 0 || String(list[index]?.id ?? '') < String(list[bestIndex]?.id ?? '')))
			if (better) {
				bestIndex = index
				bestScore = mmr
			}
		}
		if (bestIndex < 0) break
		selected.push(list[bestIndex])
		selectedIndexes.push(bestIndex)
		pool.delete(bestIndex)
		const kind = String(list[bestIndex]?.kind ?? '')
		kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1)
	}
	return { entries: selected, ranked: true }
}

/**
 * 读一个角色的记忆摘要（按任务文本检索）。
 *
 * @param ctx - 宿主 ctx（`readMemoryFile` 经 `ctx.fs` 读盘）。
 * @param exec - 调用方（取工作区根）。
 * @param role - 角色 id。
 * @param {{query?:string, budgetChars?:number, maxEntries?:number}} [options]
 *   `query` = 派活文本（`member_spawn` 的 prompt）；`budgetChars` / `maxEntries` 覆盖缺省上限。
 * @returns `{ text, count, total, truncated, error, path, ids }`：`text === ''` 表示不注入；
 *   `error !== null` 表示读坏（调用方写 warnings，**不挡建人**）；`ids` 是实际注入的条目 id
 *   （按注入顺序；`text === ''` 时为空数组）。HD-055 的六个既有键形状不变，`ids` 是**新增键**。
 */
export async function roleMemoryBriefOf(ctx, exec, role, options = {}) {
	const empty = { text: '', count: 0, total: 0, truncated: false, error: null, path: '', ids: [] }
	const wanted = typeof role === 'string' ? role.trim() : ''
	if (wanted === '') return empty
	const budgetChars = positiveIntOf(options.budgetChars, ROLE_MEMORY_BRIEF_MAX_CHARS)
	const maxEntries = positiveIntOf(options.maxEntries, ROLE_MEMORY_BRIEF_MAX_ENTRIES)
	const query = typeof options.query === 'string' ? options.query.trim() : ''
	let path = ''
	try {
		const roots = memoryRootsOf(workspaceRootOf(exec))
		path = memoryFilePath(roots, 'role', wanted)
		const file = await readMemoryFile(ctx, path, exec)
		if (file.kind !== 'present') return { ...empty, path }
		// **读坏不注入**：坏行交给调用方说，不在摘要里混进"看起来全"的半份。
		if (file.errors.length > 0) {
			return { ...empty, path, error: `角色记忆文件有 ${file.errors.length} 行读不懂（${path}），本次不注入摘要` }
		}
		const candidates = briefCandidatesOf(file.entries)
		const picked = selectBriefEntriesOf(candidates, query, { maxEntries })
		const rows = picked.entries
			.map((entry) => ({ id: typeof entry?.id === 'string' ? entry.id : '', line: memoryBriefLineOf(entry) }))
			.filter((row) => row.line !== '')
		if (rows.length === 0) return { ...empty, path }
		const header = `【角色记忆 · ${wanted}】`
		const kept = []
		let chars = header.length
		for (const row of rows) {
			if (kept.length >= maxEntries) break
			const cost = row.line.length + 1 // 换行
			if (chars + cost > budgetChars) break
			kept.push(row)
			chars += cost
		}
		const truncated = kept.length < rows.length
		const parts = [header, ...kept.map((row) => row.line)]
		if (truncated) parts.push(ROLE_MEMORY_BRIEF_TRUNCATED_NOTE)
		let text = parts.join('\n')
		// 截断提示本身也要算进预算：超了就继续按顺序退条目（极端长文本时才会走到）。
		while (text.length > budgetChars && kept.length > 0) {
			kept.pop()
			text = [header, ...kept.map((row) => row.line), ROLE_MEMORY_BRIEF_TRUNCATED_NOTE].join('\n')
		}
		const ids = kept.map((row) => row.id).filter((id) => id !== '')
		return { text, count: kept.length, total: rows.length, truncated: truncated || text.length < parts.join('\n').length, error: null, path, ids }
	} catch (error) {
		return { ...empty, path, error: `角色记忆读不到：${error instanceof Error ? error.message : String(error)}` }
	}
}
