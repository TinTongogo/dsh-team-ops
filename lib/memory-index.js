/**
 * **BM25 词面索引**（角色记忆检索与装配的第一步；纯函数、无 IO）。
 *
 * 设计出处：`docs/design/role-memory-retrieval-and-learning-002.md` 的「二、检索层」。
 * 本文件只做三件事：分词、建内存索引、按查询打分。**不读盘、不写盘、不新增依赖**；
 * 索引是派生数据（可随时按当前记忆重建，不需要持久化）。
 *
 * 口径：
 *   · 分词 = `Intl.Segmenter('zh')` 词粒度 **+ 中文双字兜底** —— 词粒度准，双字兜底是因为
 *     同一串中文在查询里和正文里可能被切成不同词（`部署前` / `部署 前`）；两种粒度都收，
 *     召回优先，罕见词的区分交给 IDF。单个汉字词（`前` / `的` / `再`）在查询里参与打分
 *     只会靠虚词撞车：查询里只要还有别的词，打分**忽略单字词**；查询本身就是单个汉字时保留
 *     （`坑` 这种单字检索仍能命中）。
 *   · ASCII / ID / 路径 / 命令按分隔符拆：整段（`docs/design/x.md#L3`、`M-1a2b3c4d`、`task-13`）
 *     与各片段（`docs` / `design` / `x` / `md` / `l3`）都收，小写。
 *   · 字段权重：正文 1.0 / tags 0.7 / evidence 0.4 / kind 0.2；tf 按权重累加，文档长度 = 加权 tf 之和，
 *     于是长度归一对「靠 tags 刷分」的短条目也是公平的。
 *   · BM25：`k1=1.2`、`b=0.75`；`idf = ln(1 + (N - df + 0.5) / (df + 0.5))`。
 *   · 精确命中加成（词面之外）：查询里点名记忆 id / 证据路径 / 命令时给固定加成，保证
 *     「按 id 找回一条」不被长文正文的 BM25 分词稀释。
 */

/** BM25 的 k1（词频饱和速度）。 */
export const BM25_K1 = 1.2
/** BM25 的 b（文档长度归一的强度）。 */
export const BM25_B = 0.75
/** 字段权重（单源；改这里就同时改索引的 tf 与长度）。 */
export const BM25_FIELD_WEIGHTS = Object.freeze({ text: 1.0, tags: 0.7, evidence: 0.4, kind: 0.2 })
/** 精确命中加成（单源，可复核）：记忆 id / 证据路径 / 命令 / 整串正文。 */
export const BM25_EXACT_BONUS = Object.freeze({ id: 6.0, path: 1.5, command: 1.2, text: 0.6 })
/** 路径片段加成最多计入几段（防止一条长命令把分数堆爆）。 */
const EXACT_PATH_CAP = 2
/** 精确命中时最多认几个命令片段。 */
const EXACT_COMMAND_CAP = 2

/** 汉字范围（基本区 + 扩展 A + 兼容区；够覆盖记忆正文）。 */
const CJK_SOURCE = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff'
const CJK_RE = new RegExp(`[${CJK_SOURCE}]`)
const CJK_SPAN_RE = new RegExp(`[${CJK_SOURCE}]{2,}`, 'g')
/** 一个实例够用（无状态；每次 new 一次会让大库里的分词白付构造钱）。 */
const ZH_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' })

/** 一条 ASCII 串：字母数字开头，允许 `. _ # / \ -` 连接（覆盖 id / 路径 / 命令参数）。 */
function asciiRunsOf(text) {
	return [...String(text).matchAll(/[a-z0-9]+(?:[._#/\\-][a-z0-9]+)*/g)].map((match) => match[0])
}

/** 单个汉字 token（打分时按查询上下文决定用不用；见文件头）。 */
function isSingleCjkToken(token) {
	return token.length === 1 && CJK_RE.test(token)
}

/** 见文件头：中文词 + 双字、ASCII 整段 + 片段，小写、去重、保持首次出现顺序。 */
export function tokenizeOf(text) {
	const raw = typeof text === 'string' ? text : ''
	if (raw.trim() === '') return []
	const out = []
	const seen = new Set()
	const add = (token) => {
		if (typeof token !== 'string') return
		const value = token.toLowerCase().trim()
		if (value === '' || seen.has(value)) return
		seen.add(value)
		out.push(value)
	}
	// ① ASCII / ID / 路径 / 命令：整段 + 按分隔符拆出的片段。
	for (const run of asciiRunsOf(raw.toLowerCase())) {
		add(run)
		for (const piece of run.split(/[._#/\\-]+/)) add(piece)
	}
	// ② 中文：Intl.Segmenter 词粒度。
	for (const segment of ZH_SEGMENTER.segment(raw)) {
		if (segment.isWordLike !== true) continue
		const word = segment.segment.toLowerCase()
		if (!CJK_RE.test(word)) continue // ASCII 已在 ① 收过，不重复收
		add(word)
	}
	// ③ 中文双字兜底（查询与正文的分词边界不一致时仍能命中）。
	for (const match of raw.matchAll(CJK_SPAN_RE)) {
		const span = match[0]
		for (let index = 0; index + 2 <= span.length; index += 1) add(span.slice(index, index + 2))
	}
	return out
}

/** 查询里的「精确短语」：记忆 id、证据路径、命令。只在打分时按需算，不进索引。 */
function exactPhrasesOf(queryLower) {
	const text = String(queryLower ?? '')
	const ids = [...text.matchAll(/m-[0-9a-f]{8}/g)].map((match) => match[0])
	const paths = asciiRunsOf(text).filter((run) => run.length >= 3 && (run.includes('/') || run.includes('\\') || run.includes('.md') || run.includes('#')))
	const commands = []
	for (const match of text.matchAll(/\b(?:npm|pnpm|npx|yarn|bun|deno|node|git|rg|grep|find|make|pytest|python3?|go|cargo|bash|sh)\s+(?:run\s+)?[a-z0-9:@._-]+/g)) commands.push(match[0].trim())
	return { ids, paths, commands }
}

/** 单条 doc 的精确命中加成（纯规则；命中原因用于 `reason`）。 */
function exactMatchOf(field, queryLower, phrases) {
	const hits = []
	let bonus = 0
	if (field !== null && typeof field === 'object') {
		const idLower = String(field.id ?? '').toLowerCase()
		if (idLower !== '' && queryLower.includes(idLower)) {
			bonus += BM25_EXACT_BONUS.id
			hits.push('id')
		}
		const evidenceText = String(field.evidence ?? '').toLowerCase()
		let pathHits = 0
		for (const phrase of phrases.paths) {
			if (pathHits >= EXACT_PATH_CAP) break
			if (evidenceText.includes(phrase)) {
				bonus += BM25_EXACT_BONUS.path
				pathHits += 1
				hits.push('path')
			}
		}
		let commandHits = 0
		for (const phrase of phrases.commands) {
			if (commandHits >= EXACT_COMMAND_CAP) break
			if (evidenceText.includes(phrase)) {
				bonus += BM25_EXACT_BONUS.command
				commandHits += 1
				hits.push('command')
			}
		}
		const textLower = String(field.text ?? '').toLowerCase()
		const needle = queryLower.trim()
		if (needle.length >= 2 && textLower.includes(needle)) {
			bonus += BM25_EXACT_BONUS.text
			hits.push('text')
		}
	}
	return { bonus, hits }
}

/** 索引一条 doc 的字段快照（精确匹配用；与 docs 下标一一对应）。 */
function fieldSnapshotOf(entry) {
	return {
		id: typeof entry?.id === 'string' ? entry.id : '',
		text: typeof entry?.text === 'string' ? entry.text.toLowerCase() : '',
		tags: Array.isArray(entry?.tags) ? entry.tags.map((tag) => String(tag ?? '').toLowerCase()) : [],
		evidence: typeof entry?.evidence === 'string' ? entry.evidence.toLowerCase() : '',
		kind: typeof entry?.kind === 'string' ? entry.kind.toLowerCase() : '',
	}
}

/**
 * 建索引：每条记忆一个 doc（`id / tf / len`），并统计 `df / avgdl / n`。
 * @param {Array<{id?:string,text?:string,tags?:string[],evidence?:string,kind?:string}>} entries
 * @returns {{docs:Array<{id:string,tf:Map<string,number>,len:number}>, df:Map<string,number>, avgdl:number, n:number, fields:Array<object>}}
 *   `fields[i]` 是第 i 条 doc 的小写字段快照（`searchOf` 的精确命中与 `reason` 用）。
 */
export function buildIndex(entries) {
	const list = Array.isArray(entries) ? entries : []
	const docs = []
	const fields = []
	const df = new Map()
	let totalLen = 0
	for (const entry of list) {
		if (entry === null || typeof entry !== 'object') continue
		const tf = new Map()
		const ingest = (value, weight) => {
			for (const token of tokenizeOf(value)) tf.set(token, (tf.get(token) ?? 0) + weight)
		}
		ingest(entry.text, BM25_FIELD_WEIGHTS.text)
		ingest(Array.isArray(entry.tags) ? entry.tags.join(' ') : entry.tags, BM25_FIELD_WEIGHTS.tags)
		ingest(entry.evidence, BM25_FIELD_WEIGHTS.evidence)
		ingest(entry.kind, BM25_FIELD_WEIGHTS.kind)
		let len = 0
		for (const value of tf.values()) len += value
		for (const token of tf.keys()) df.set(token, (df.get(token) ?? 0) + 1)
		docs.push({ id: typeof entry.id === 'string' ? entry.id : '', tf, len })
		fields.push(fieldSnapshotOf(entry))
		totalLen += len
	}
	const n = docs.length
	return { docs, df, avgdl: n === 0 ? 0 : totalLen / n, n, fields }
}

/** 命中原因：`bm25` + 精确命中项；只有精确命中时写 `bm25` 之外的部分。 */
function reasonOf(matched, exact) {
	const parts = []
	if (matched.length > 0) parts.push('bm25')
	for (const hit of exact.hits) if (!parts.includes(hit)) parts.push(hit)
	return parts.length === 0 ? 'none' : parts.join('+')
}

/**
 * 打分（不截断、保留 doc 下标）：`searchOf` 与调用方（inject 需要按视图归一）共用这一份。
 *
 * 为什么给下标而不是 id：同一次检索里可能跨 scope 有重名 id（理论上），按**入参下标**回指
 * 调用方的对象最稳。
 *
 * @param {ReturnType<typeof buildIndex>} index - `buildIndex` 的产物。
 * @param {Array<object>} entries - 与建索引时同序的条目（精确匹配用；索引自带快照，缺省也可）。
 * @param {string} query - 查询文本。
 * @param {{limit?:number}} [options] - `limit` 缺省 10（整数正数）。
 * @returns {Array<{index:number, id:string, score:number, reason:string}>} 按分数降序（同分 id 升序）。
 */
export function matchedDocsOf(index, entries, query, options = {}) {
	const docs = Array.isArray(index?.docs) ? index.docs : []
	const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 10
	const allTokens = tokenizeOf(query)
	if (docs.length === 0 || allTokens.length === 0) return []
	// 单字汉字只当"查询里没有别的词"时才参与打分，避免 `前` / `的` 这类虚词造成假命中。
	const tokens = allTokens.some((token) => !isSingleCjkToken(token)) ? allTokens.filter((token) => !isSingleCjkToken(token)) : allTokens
	if (tokens.length === 0) return []
	const fields = Array.isArray(index?.fields) ? index.fields : []
	const entryList = Array.isArray(entries) ? entries : []
	const queryLower = String(query ?? '').toLowerCase()
	const phrases = exactPhrasesOf(queryLower)
	const n = Number.isFinite(index?.n) && index.n > 0 ? index.n : docs.length
	const avgdl = Number.isFinite(index?.avgdl) && index.avgdl > 0 ? index.avgdl : 1
	const df = index?.df instanceof Map ? index.df : new Map()
	const scored = []
	for (let position = 0; position < docs.length; position += 1) {
		const doc = docs[position]
		if (doc === null || typeof doc !== 'object' || !(doc.tf instanceof Map) || !(doc.len > 0)) continue
		let bm25 = 0
		const matched = []
		for (const token of tokens) {
			const tf = doc.tf.get(token) ?? 0
			if (tf <= 0) continue
			const dfValue = df.get(token) ?? 0
			const idf = Math.log(1 + (n - dfValue + 0.5) / (dfValue + 0.5))
			bm25 += (idf * (tf * (BM25_K1 + 1))) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.len) / avgdl))
			matched.push(token)
		}
		// 精确命中优先用索引自带的字段快照；没有快照时回落到入参条目（两处最多算一次）。
		const field = fields[position] ?? (entryList[position] !== null && typeof entryList[position] === 'object' ? fieldSnapshotOf(entryList[position]) : null)
		const exact = exactMatchOf(field, queryLower, phrases)
		const score = bm25 + exact.bonus
		if (!(score > 0)) continue
		scored.push({ index: position, id: String(doc.id ?? ''), score, reason: reasonOf(matched, exact) })
	}
	scored.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0) || left.index - right.index)
	return scored.slice(0, limit)
}

/**
 * 检索：BM25 打分 + 精确命中加成，返回按分降序的 `{ id, score, reason }`。
 *
 * @param {ReturnType<typeof buildIndex>} index - `buildIndex(entries)` 的产物。
 * @param {Array<object>} entries - 与建索引时同序的条目（精确匹配用）。
 * @param {string} query - 查询文本；分词为空（纯标点 / 空串）⇒ `[]`（不把"没查询"当"全命中"）。
 * @param {{limit?:number}} [options] - 条数上限，缺省 10。
 * @returns {Array<{id:string, score:number, reason:string}>}
 */
export function searchOf(index, entries, query, options = {}) {
	return matchedDocsOf(index, entries, query, options).map(({ id, score, reason }) => ({ id, score, reason }))
}
