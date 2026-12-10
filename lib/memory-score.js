/**
 * 节点打分（ADR-004 决策 3）：**只服务压缩决策与 inject 的 30% 排序权重**，不冒充真值。
 *
 * 与面板 / 成熟度用的 `entryScoreOf`（`lib/memory-store.js`）完全分离：老的没动，新的独立。
 *
 * 公式：`score = clamp(0,100, E + C + R + F + U + X + P)`，权重集中在 `NODE_SCORE_WEIGHTS`。
 *   · `now` **必须由调用方注入**（毫秒）：函数内部不读 `Date.now()`，回放 / 测试才能逐字复现；
 *   · 返回 `parts` 明细（每个分量多少分），分数不落盘；
 *   · K1–K7 硬保留判定是独立导出函数（`hardKeepReasonsOf`），先于分数；任一命中即不自动归档。
 *
 * 分数不是对错：老而真的条目可能低分（F 衰减），所以有硬保留规则；`source ∈ {human, lead}`
 * 永远优先于分数（v2 起 H 分量按来源算，不再有 `reviewed`）。
 */

/** 权重单源（合计 100）。 */
export const NODE_SCORE_WEIGHTS = Object.freeze({ E: 25, C: 15, R: 10, F: 10, U: 15, X: 15, P: 10 })
/** 硬保留 K4 的缺省门槛（与 ADR 的 `keepScore` 一致；P2 可由配置覆盖）。 */
export const NODE_SCORE_KEEP_DEFAULT = 60
/** U 分量的统计窗口（天）：最近 180 天内被 inject 选中的次数。 */
export const USAGE_WINDOW_DAYS = 180
/** 使用次数的饱和点：`ln(1+uses)/ln(21)` 在 uses=20 时取满。 */
const USAGE_SATURATION = 20
/** 分量规则表（可复核）。 */
export const NODE_SCORE_RULES = Object.freeze({
	evidence: { strong: 25, pathOnly: 15, any: 5 },
	confidence: { high: 15, medium: 9, low: 3 },
	source: 10,
	freshness: { d30: 10, d90: 7, d180: 3 },
	successor: 15,
	tree: { children2: 10, child1: 7, leafWithParent: 4, rootLeaf: 5, orphan: 0 },
})

/** 强证据：命令 / `#锚点` / `HD-xxx`（与现有 entryScoreOf 的识别口径一致，不另写一套）。 */
const STRONG_EVIDENCE_RE = /[#]|npm |node |git |pnpm |HD-\d{3}/
const DAY_MS = 24 * 60 * 60 * 1000

/** 四舍五入到两位小数（parts 明细用；避免浮点尾差让回执逐字不可复现）。 */
function round2(value) {
	return Math.round(value * 100) / 100
}

function ageDaysOf(entry, now) {
	const at = Date.parse(String(entry?.at ?? ''))
	return Number.isFinite(at) ? Math.max(0, (now - at) / DAY_MS) : 0
}

/**
 * 最近 `windowDays` 天内某节点被 inject 选中的次数（派生账本；无记录 = 0）。
 * @param {Array<{at?:string,ids?:string[]}>} events - `.ops/memory/usage.json` 的 events。
 * @param {string} id - 节点 id。
 * @param {number} now - 毫秒。
 */
export function usageUsesOf(events, id, now, windowDays = USAGE_WINDOW_DAYS) {
	if (!Array.isArray(events) || typeof id !== 'string' || id === '') return 0
	const since = now - windowDays * DAY_MS
	let uses = 0
	for (const event of events) {
		if (event === null || typeof event !== 'object') continue
		const at = typeof event.at === 'string' ? Date.parse(event.at) : Number.NaN
		if (!Number.isFinite(at) || at < since || at > now) continue
		if (Array.isArray(event.ids) && event.ids.includes(id)) uses += 1
	}
	return uses
}

/**
 * 节点分（纯函数）。
 *
 * @param {object} node - 记忆条目（`id/kind/at/confidence/tags/evidence/reviewed/source/supersedes/status/text`）。
 * @param {{now:number, usage?:Array<object>, tree?:object, successors?:string[], conflicts?:string[], keepScore?:number}} ctx
 *   `now` 必填（毫秒）；`usage` 是事件数组；`tree` 是森林派生视图（`children` / `activeChildren` /
 *   `parent` / `orphan`）；`successors` 是**活跃后继**的 id 数组；`conflicts` 是未决冲突 id 数组。
 * @returns {{score:number, parts:{E:number,C:number,R:number,F:number,U:number,X:number,P:number}, uses:number, ageDays:number, manual:boolean}}
 */
export function nodeScoreOf(node, scoreCtx = {}) {
	const now = scoreCtx?.now
	if (!Number.isFinite(now)) {
		throw new Error('nodeScoreOf 需要 scoreCtx.now（毫秒时间戳）：函数不读 Date.now()，回放/测试必须显式注入。')
	}
	const evidence = String(node?.evidence ?? '')
	let E = 0
	if (evidence.trim() !== '') {
		if (STRONG_EVIDENCE_RE.test(evidence)) E = NODE_SCORE_RULES.evidence.strong
		else if (/[\\/]/.test(evidence)) E = NODE_SCORE_RULES.evidence.pathOnly
		else E = NODE_SCORE_RULES.evidence.any
	}
	const confidence = String(node?.confidence ?? '')
	const C = NODE_SCORE_RULES.confidence[confidence] ?? 0
	// v2（HD-051）：原 `reviewed=1` 分量改为**来源**分量（human/lead 视为人工权威，同一口径）。
	const sourceClass = sourceClassOf(node?.source)
	const R = sourceClass === 'human' || sourceClass === 'lead' ? NODE_SCORE_RULES.source : 0
	const ageDays = ageDaysOf(node, now)
	const F = ageDays <= 30 ? NODE_SCORE_RULES.freshness.d30 : ageDays <= 90 ? NODE_SCORE_RULES.freshness.d90 : ageDays <= 180 ? NODE_SCORE_RULES.freshness.d180 : 0
	const uses = usageUsesOf(scoreCtx.usage, node?.id, now, scoreCtx.usageWindowDays ?? USAGE_WINDOW_DAYS)
	const U = uses === 0 ? 0 : round2(NODE_SCORE_WEIGHTS.U * Math.min(1, Math.log(1 + uses) / Math.log(1 + USAGE_SATURATION)))
	const successors = Array.isArray(scoreCtx.successors) ? scoreCtx.successors.filter((id) => typeof id === 'string') : []
	const conflicts = Array.isArray(scoreCtx.conflicts) ? scoreCtx.conflicts.filter((id) => typeof id === 'string') : []
	const X = successors.length === 0 && conflicts.length === 0 ? NODE_SCORE_RULES.successor : 0
	const tree = scoreCtx?.tree !== null && typeof scoreCtx?.tree === 'object' ? scoreCtx.tree : {}
	const children = Array.isArray(tree.children) ? tree.children : []
	const activeChildren = Number.isInteger(tree.activeChildren) ? tree.activeChildren : children.length
	// 修订 1：0 子且有父（叶）= 4；0 子且是根（根叶）= 5；孤儿 = 0。
	let P = 0
	if (tree.orphan === true) P = NODE_SCORE_RULES.tree.orphan
	else if (activeChildren >= 2) P = NODE_SCORE_RULES.tree.children2
	else if (activeChildren === 1) P = NODE_SCORE_RULES.tree.child1
	else if (tree.parent !== null && tree.parent !== undefined) P = NODE_SCORE_RULES.tree.leafWithParent
	else P = NODE_SCORE_RULES.tree.rootLeaf
	const parts = { E, C, R, F, U, X, P }
	const total = E + C + R + F + U + X + P
	return {
		score: Math.round(Math.max(0, Math.min(100, total))),
		parts,
		uses,
		ageDays: Number.isFinite(ageDays) ? Math.round(ageDays) : 0,
		manual: conflicts.length > 0,
	}
}

/** K1–K7 的规则说明（单源；回执/测试读这一份，不手抄）。 */
export const HARD_KEEP_RULES = Object.freeze({
	K1: 'source ∈ {human, lead}：人的判断与协调者结论优先（v2 起不再有 reviewed；K2 保留为同源的兼容别名）',
	K2: 'source ∈ {human, lead}（与 K1 同源；保留规则码以兼容旧回执）',
	K3: '有任一活跃子节点：父节点是子树入口，先折叠/保留',
	K4: 'score ≥ keepScore（缺省 60）：高分节点保留',
	K5: '无活跃后继（取代链头）：被取代的旧结论可归档，链头不行',
	K6: '存在未决冲突：必须人工裁决，不自动隐藏',
	K7: 'kind=decision 且 confidence=high：压缩收益低、误伤成本高',
})

/**
 * K1–K7 硬保留判定（先于分数；返回命中的规则码，空数组 = 未被保护）。
 *
 * @param {object} node - 记忆条目。
 * @param {{now:number, usage?:Array<object>, tree?:object, successors?:string[], conflicts?:string[], score?:number, keepScore?:number}} ctx
 *   `score` 可省：缺省用同一个 `now` 现算（K4 与返回的分数因此同源）。
 * @returns {string[]} 例如 `['K1','K5']`；顺序固定 K1→K7。
 */
export function hardKeepReasonsOf(node, scoreCtx = {}) {
	const reasons = []
	if (sourceClassOf(node?.source) === 'human' || sourceClassOf(node?.source) === 'lead') reasons.push('K1')
	const source = String(node?.source ?? '')
	if (source === 'human' || source === 'lead') reasons.push('K2')
	const tree = scoreCtx?.tree !== null && typeof scoreCtx?.tree === 'object' ? scoreCtx.tree : {}
	const children = Array.isArray(tree.children) ? tree.children : []
	const activeChildren = Number.isInteger(tree.activeChildren) ? tree.activeChildren : children.length
	if (activeChildren > 0) reasons.push('K3')
	const score = Number.isFinite(scoreCtx?.score) ? scoreCtx.score : nodeScoreOf(node, { ...scoreCtx, tree }).score
	const keepScore = Number.isFinite(scoreCtx?.keepScore) ? scoreCtx.keepScore : NODE_SCORE_KEEP_DEFAULT
	if (score >= keepScore) reasons.push('K4')
	const successors = Array.isArray(scoreCtx?.successors) ? scoreCtx.successors.filter((id) => typeof id === 'string') : []
	if (successors.length === 0) reasons.push('K5')
	const conflicts = Array.isArray(scoreCtx?.conflicts) ? scoreCtx.conflicts.filter((id) => typeof id === 'string') : []
	if (conflicts.length > 0) reasons.push('K6')
	if (node?.kind === 'decision' && node?.confidence === 'high') reasons.push('K7')
	return reasons
}

/** 节点是否可进入自动归档候选（K1–K7 全不命中 + ADR 的其余条件由 P2 的 tidy 判定）。 */
export function isHardKept(node, scoreCtx = {}) {
	return hardKeepReasonsOf(node, scoreCtx).length > 0
}

// ── v2 记忆评分（active-only；HD-051）────────────────────────────────────────
//
// `activeScoreOf` 是**准入与同桶排序**的唯一评分（v2 只有 active，没有复核/归档）。
// 与上面的 `nodeScoreOf` 分开：后者服务 inject 的排序权重（树/U/X/P 分量），这一支服务
// 「这条该不该落盘、桶满时删谁」。`entryScoreOf` 属旧面板口径，S4 会下线，不在这里复用。

/** v2 评分权重（合计 100）：E 证据 35 / C 置信 20 / S 来源 20 / K 类型 15 / F 新鲜 10；标签只作检索/冲突，不参与准入分。 */
export const ACTIVE_SCORE_WEIGHTS = Object.freeze({ E: 35, C: 20, S: 20, K: 15, F: 10 })
/** 准入分数门槛缺省值（配置 `activeScoreMin` 可覆盖）。 */
export const ACTIVE_SCORE_MIN_DEFAULT = 60
/** v2 各分量的取值表（单源；测试与回执读这一份）。 */
export const ACTIVE_SCORE_RULES = Object.freeze({
	evidence: { command: 35, anchor: 35, hd: 35, docs: 25, pathOnly: 15, none: 0 },
	confidence: { high: 20, medium: 12, low: 4 },
	source: { human: 20, lead: 16, member: 12, auto: 8, unknown: 0 },
	kind: { pitfall: 15, decision: 14, convention: 12, workflow: 10, fact: 8 },
	freshness: { d30: 10, d90: 6, d180: 3, older: 0 },
})

const ACTIVE_HD_EVIDENCE_RE = /^HD-\d{3}$/
const ACTIVE_COMMAND_EVIDENCE_RE = /^(?:npm|pnpm|npx|yarn|bun|deno|node|git|rg|grep|find|make|pytest|python3?|go|cargo|bash|sh)\s+\S/
const ACTIVE_DOCS_EVIDENCE_RE = /(?:^|[\s(])docs\/[^\s)]+\.md(?:#[^\s)]*)?(?=$|[\s)])/
const ACTIVE_PATH_EVIDENCE_RE = /[\\/]/
const ACTIVE_DAY_MS = 24 * 60 * 60 * 1000

/** 来源归一：`human` / `lead` / `member:<name>` / `auto`；其它拼写按 unknown（0 分，不猜）。 */
export function sourceClassOf(source) {
	const text = typeof source === 'string' ? source.trim() : ''
	if (text === 'human' || text === 'lead' || text === 'auto') return text
	if (text.startsWith('member:') && text.length > 'member:'.length) return 'member'
	return 'unknown'
}

/**
 * 证据形态（G3 的可核判据）。
 * @returns `'command' | 'anchor' | 'hd' | 'docs' | 'pathOnly' | 'none'`
 */
export function evidenceKindOf(evidence) {
	const text = typeof evidence === 'string' ? evidence.trim() : ''
	if (text === '') return 'none'
	if (ACTIVE_HD_EVIDENCE_RE.test(text)) return 'hd'
	if (ACTIVE_COMMAND_EVIDENCE_RE.test(text)) return 'command'
	if (text.includes('#')) return 'anchor'
	if (ACTIVE_DOCS_EVIDENCE_RE.test(text)) return 'docs'
	if (ACTIVE_PATH_EVIDENCE_RE.test(text)) return 'pathOnly'
	return 'none'
}

/** 证据是否算「强」（G3：命令 / `#锚点` / `HD-xxx` / `docs/….md`；仅普通路径不算）。 */
export function isStrongEvidenceOf(evidence) {
	const kind = evidenceKindOf(evidence)
	return kind !== 'pathOnly' && kind !== 'none'
}

/**
 * v2 条目分（纯函数；`now` 由调用方注入，保证同一快照可复算）。
 * @param {object} entry - 记忆条目（`evidence/confidence/source/kind/at/tags`）。
 * @param {{now:number}} options - `now` 毫秒时间戳（必填）。
 * @returns `{score, parts:{E,C,S,K,F,T}, ageDays, evidenceKind, sourceClass}`
 */
export function activeScoreOf(entry, options = {}) {
	const now = options.now
	if (!Number.isFinite(now)) throw new Error('activeScoreOf 需要 options.now（毫秒时间戳）：函数不读 Date.now()，回放/测试必须显式注入。')
	const evidenceKind = evidenceKindOf(entry?.evidence)
	const E = ACTIVE_SCORE_RULES.evidence[evidenceKind] ?? 0
	const C = ACTIVE_SCORE_RULES.confidence[String(entry?.confidence ?? '')] ?? 0
	const sourceClass = sourceClassOf(entry?.source)
	const S = ACTIVE_SCORE_RULES.source[sourceClass] ?? 0
	const K = ACTIVE_SCORE_RULES.kind[String(entry?.kind ?? '')] ?? 0
	const at = Date.parse(String(entry?.at ?? ''))
	const ageDays = Number.isFinite(at) ? Math.max(0, (now - at) / ACTIVE_DAY_MS) : 0
	const F = ageDays <= 30 ? ACTIVE_SCORE_RULES.freshness.d30 : ageDays <= 90 ? ACTIVE_SCORE_RULES.freshness.d90 : ageDays <= 180 ? ACTIVE_SCORE_RULES.freshness.d180 : ACTIVE_SCORE_RULES.freshness.older
	const parts = { E, C, S, K, F }
	return {
		score: Math.round(Math.max(0, Math.min(100, E + C + S + K + F))),
		parts,
		ageDays: Math.round(ageDays),
		evidenceKind,
		sourceClass,
	}
}

/** 桶排序用的评分函数（给 `appendMemoryEntry({ scoreOf })` 透传；不闭包 now，按调用方给的毫秒算）。 */
export function activeScoreOfAt(item, nowMs) {
	return activeScoreOf(item, { now: nowMs }).score
}

/**
 * **准入判定**（§五.2）：分数门槛 + 可靠性（G3 强证据 / 非 low / auto 必须有命令·锚点·HD）。
 *
 * human / lead 人工写入**绕过分数门槛**：G3 降为 warning，低分不因门槛丢弃；
 * 自动提取与 member 写入必须全过（不过 ⇒ 不落盘）。
 * @param {object} entry - 已过 G1/G2 的条目（`validateMemoryEntry` 的产物）。
 * @param {{now:number, minScore?:number}} options
 * @returns `{ok, score, parts, evidenceKind, manual, reasons, warnings}`；`reasons` 非空即不落盘。
 */
export function activeAdmissionOf(entry, options = {}) {
	const minScore = Number.isFinite(options.minScore) ? options.minScore : ACTIVE_SCORE_MIN_DEFAULT
	const scored = activeScoreOf(entry, { now: options.now })
	const manual = scored.sourceClass === 'human' || scored.sourceClass === 'lead'
	const reasons = []
	const warnings = []
	const strong = isStrongEvidenceOf(entry?.evidence)
	if (!strong) {
		if (manual) warnings.push('证据不够强（G3 只警告：人工来源照写，建议补命令 / #锚点 / HD / docs 路径）。')
		else reasons.push('证据不够强（需命令 / #锚点 / HD-xxx / docs/….md）')
	}
	if (String(entry?.confidence ?? '') === 'low' && !manual) reasons.push('confidence=low 且来源不是 human/lead')
	if (scored.sourceClass === 'auto' && !['command', 'anchor', 'hd'].includes(scored.evidenceKind)) {
		reasons.push('auto 提取必须有命令 / #锚点 / HD 证据')
	}
	if (!manual && scored.score < minScore) reasons.push(`score ${scored.score} < ${minScore}`)
	return { ok: reasons.length === 0, score: scored.score, parts: scored.parts, evidenceKind: scored.evidenceKind, manual, reasons, warnings }
}

/**
 * 同桶排序（§五.3）：`score desc → at desc（新的先留）→ id asc`；确定性（同一组输入 + 同一 now 同一结果）。
 * @param {{id:string, score:number, at:number|string}} left
 * @param {{id:string, score:number, at:number|string}} right
 */
export function compareBucketItems(left, right) {
	if (left.score !== right.score) return right.score - left.score
	const leftAt = typeof left.at === 'number' ? left.at : Date.parse(String(left.at ?? ''))
	const rightAt = typeof right.at === 'number' ? right.at : Date.parse(String(right.at ?? ''))
	const leftTime = Number.isFinite(leftAt) ? leftAt : Number.NEGATIVE_INFINITY
	const rightTime = Number.isFinite(rightAt) ? rightAt : Number.NEGATIVE_INFINITY
	if (leftTime !== rightTime) return rightTime - leftTime
	return String(left.id) < String(right.id) ? -1 : String(left.id) > String(right.id) ? 1 : 0
}
