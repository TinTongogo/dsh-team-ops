/**
 * **角色过滤后的多 scope 记忆检索**（检索层 1；`lib/memory-index.js` 的 BM25 之上做融合分）。
 *
 * 设计出处：`docs/design/role-memory-retrieval-and-learning-002.md` 的「二、检索层」。
 *
 * 边界：
 *   · **权限过滤在调用方**：`scopes` 由调用方按 `team_memory recall / inject` 的既有读范围裁好，
 *     本模块不跨 scope / 跨角色取数（`qa` 的查询永远看不到 `reviewer` 的条，因为那条根本不在 scopes 里）。
 *   · 只支持 `provider='bm25'`；`hybrid` 是预留位（未来向量层只换后端，不动调用方），
 *     现在传别的值会**显式报错**，不静默降级成"看起来检索过了"。
 *   · `now` 由调用方注入（毫秒）；不传才回落到 `Date.now()`（回放 / 测试一律显式传）。
 */

import { buildIndex, matchedDocsOf, tokenizeOf } from './memory-index.js'
import { activeScoreOf } from './memory-score.js'

/** 融合权重（单源，合计 1.00）：BM25 归一 0.70 / 条目分 0.10 / 新鲜度 0.10 / 置信度 0.05 / kind 先验 0.05。 */
export const RETRIEVAL_WEIGHTS = Object.freeze({ bm25: 0.7, entryScore: 0.1, recency: 0.1, confidence: 0.05, kindPrior: 0.05 })
/** 目前实现的检索后端（`hybrid` 留给后续接入；未知值显式报错）。 */
export const RETRIEVAL_PROVIDERS = Object.freeze(['bm25'])
/** 置信度归一（0–1）。 */
export const CONFIDENCE_PRIOR = Object.freeze({ high: 1, medium: 0.6, low: 0.2 })
/** kind 先验归一（0–1）：坑 > 决定 > 约定 > 流程 > 事实（检索时"踩过的坑"最值得先看）。 */
export const KIND_PRIOR = Object.freeze({ pitfall: 1, decision: 0.8, convention: 0.6, workflow: 0.5, fact: 0.4 })

const DAY_MS = 24 * 60 * 60 * 1000
/** 新鲜度分档（与 `activeScoreOf` 的分档同源，只是归一成 0–1）。 */
const RECENCY_STEPS = Object.freeze([
	{ maxDays: 7, value: 1 },
	{ maxDays: 30, value: 0.8 },
	{ maxDays: 90, value: 0.5 },
	{ maxDays: 180, value: 0.25 },
])
/** 时间戳读不出时的中性分（不奖励也不惩罚，避免坏 `at` 直接沉底）。 */
const RECENCY_UNKNOWN = 0.3

/** 新鲜度分（0–1）：越新越高；`at` 读不出给中性分。 */
export function recencyOf(entry, now) {
	const at = Date.parse(String(entry?.at ?? ''))
	if (!Number.isFinite(at) || !Number.isFinite(now)) return RECENCY_UNKNOWN
	const ageDays = Math.max(0, (now - at) / DAY_MS)
	for (const step of RECENCY_STEPS) if (ageDays <= step.maxDays) return step.value
	return 0.1
}

/** kind 先验（0–1；未知 kind 给中性 0.3，不猜成事实）。 */
export function kindPriorOf(kind) {
	return KIND_PRIOR[String(kind ?? '')] ?? 0.3
}

/** 置信度归一（0–1；未知值 0.3）。 */
export function confidenceOf(confidence) {
	return CONFIDENCE_PRIOR[String(confidence ?? '')] ?? 0.3
}

function round4(value) {
	return Math.round(value * 10000) / 10000
}

/**
 * 检索（融合分）：`0.70·BM25归一 + 0.10·entryScore + 0.10·recency + 0.05·confidence + 0.05·kindPrior`。
 *
 * 只有**词面命中**（BM25 > 0 或精确命中加成 > 0）的条目参加排序：查询非空却一个词都没命中时
 * 返回 `[]`，不靠 entryScore / 新鲜度把无关条目"抬"进结果（那会把 0 命中伪装成有检索结果）。
 * 查询为空（或纯标点分词为空）⇒ 按传入顺序原样返回（`recall` 无查询时的文件顺序兼容口径）。
 *
 * @param {{scopes?:Array<{scope?:string,role?:string,entries?:Array<object>}>,query?:string,now?:number,limit?:number,provider?:string}} [options]
 * @returns {Array<{entry:object,score:number,parts:{bm25:number,entryScore:number,recency:number,confidence:number,kindPrior:number}}>}
 *   按融合分降序（同分 id 升序、再按传入顺序），最多 `limit` 条。
 */
export function retrieveMemory(options = {}) {
	const provider = options.provider === undefined || options.provider === null || options.provider === '' ? 'bm25' : String(options.provider)
	if (!RETRIEVAL_PROVIDERS.includes(provider)) {
		throw new Error(`不支持的检索 provider：${provider}（目前只实现 bm25；hybrid 留给后续接入，不静默降级）。`)
	}
	const now = Number.isFinite(options.now) ? options.now : Date.now()
	const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 10
	const scopes = Array.isArray(options.scopes) ? options.scopes : []
	const pool = []
	for (const scope of scopes) {
		if (scope === null || typeof scope !== 'object') continue
		const entries = Array.isArray(scope.entries) ? scope.entries : []
		for (const entry of entries) {
			if (entry === null || typeof entry !== 'object') continue
			pool.push(entry)
		}
	}
	if (pool.length === 0) return []
	const tokens = tokenizeOf(options.query)
	// 无查询（或纯标点）：保持调用方给的顺序（recall 的旧口径），不打分。
	if (tokens.length === 0) {
		return pool.slice(0, limit).map((entry) => ({ entry, score: 0, parts: { bm25: 0, entryScore: 0, recency: 0, confidence: 0, kindPrior: 0 } }))
	}
	const index = buildIndex(pool)
	const matches = matchedDocsOf(index, pool, options.query, { limit: pool.length })
	let maxBm25 = 0
	for (const match of matches) maxBm25 = Math.max(maxBm25, match.score)
	if (maxBm25 <= 0) return []
	const fused = []
	for (const match of matches) {
		const entry = pool[match.index]
		if (entry === undefined) continue
		const bm25 = match.score / maxBm25
		const entryScore = activeScoreOf(entry, { now }).score / 100
		const recency = recencyOf(entry, now)
		const confidence = confidenceOf(entry.confidence)
		const kindPrior = kindPriorOf(entry.kind)
		const score = round4(
			RETRIEVAL_WEIGHTS.bm25 * bm25 +
				RETRIEVAL_WEIGHTS.entryScore * entryScore +
				RETRIEVAL_WEIGHTS.recency * recency +
				RETRIEVAL_WEIGHTS.confidence * confidence +
				RETRIEVAL_WEIGHTS.kindPrior * kindPrior,
		)
		fused.push({
			entry,
			score,
			parts: {
				bm25: round4(bm25),
				entryScore: round4(entryScore),
				recency: round4(recency),
				confidence: round4(confidence),
				kindPrior: round4(kindPrior),
			},
			order: match.index,
			id: String(entry.id ?? ''),
		})
	}
	fused.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0) || left.order - right.order)
	return fused.slice(0, limit).map(({ entry, score, parts }) => ({ entry, score, parts }))
}
