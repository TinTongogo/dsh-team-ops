/**
 * 记忆自动提取（**直入**）+ 条目桶重排（候选队列已整体移除）。
 *
 * v2（HD-051）只保留 active：旧的候选直入 / 桶压缩 / `ingest.json` 审计路径已下线；
 * 自动提取在 S3 重做（五类 + 评分门槛 + 只写 active）。本文件在 S2 只提供读面用的
 * 逐条分数（`entryScoresForOf`）与旧调用方的同形空回执，不再写任何记忆或派生账。
 *
 * 五分量评分仍供直入门槛与条目桶排序/侧车共用；条目分数侧车在 `.ops/memory/scores.json`。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { commitLedger, readLedger, readTextSnapshot, transact } from './ledger-store.js'
import { appendMemoryEntry, deleteMemoryEntriesDirect, entryScoreOf, memoryFilePath, memoryRootsOf, memoryTextHash, normalizeMemoryText, readMemoryFile, validateMemoryEntry } from './memory-store.js'
import { invalidateMemoryDigest } from './memory-digest.js'
import { agentNameInfoOf } from './agent-name.js'
import { readRoster } from './roster.js'
import { roleOfName } from '../team/native-layer.js'
import { activeAdmissionOf, activeScoreOf, activeScoreOfAt } from './memory-score.js'
import { importHostLlm, polishRouteOf } from './polish.js'

/** 候选/条目评分与归属的共用常量（候选队列已移除；直入仍用同一套五分量）。 */
export const ROLE_SOURCE_CONFIDENCE = Object.freeze({ checkpoint: 100, source: 90, evidence: 60, fallback: 0 })
export const ROLE_SOURCES = Object.freeze(['checkpoint', 'source', 'evidence', 'fallback'])
export const CANDIDATE_ROLE_FALLBACK = 'project'
/** 逐条分数的五分量权重（合计 100）。 */
export const CANDIDATE_SCORE_WEIGHTS = Object.freeze({ Q: 40, F: 20, R: 20, C: 10, H: 10 })
/** 候选 Q 的 kind 分量（pitfall 100 / decision 90 / convention 80 / workflow 70 / fact 60）。 */
export const CANDIDATE_KIND_QUALITY = Object.freeze({ pitfall: 100, decision: 90, convention: 80, workflow: 70, fact: 60 })
/** 直入证据可认的 docs 路径（entryScoreOf 之外，decision 专用放行）。 */
const DOCS_MD_RE = /(?:^|[\s(])docs\/[^\s)]+\.md(?:#[^\s)]*)?(?=$|[\s)])/

/** R 的饱和点：`ln(1+n)/ln(1+5)` 在 n=5 时取满。 */
const RECURRENCE_SATURATION = 5
const SCORE_DAY_MS = 24 * 60 * 60 * 1000
/** 证据形态（路径 / #锚点 / 命令 / HD-xxx）：只判形态，不判文件是否存在。 */
const EVIDENCE_PATH_RE = /[\\/]/
const AUTO_EVIDENCE_RE = /(?:^|[\s(])(?:npm|pnpm|npx|yarn|bun|deno|node|git|rg|grep|find|make|pytest|python3?|go|cargo|bash|sh)\s|#|HD-\d{3}/
/** 绝对路径的三种形态：Unix `/…`、Windows 盘符 `C:\…`、UNC `\\server\share…`。 */
const WINDOWS_ABSOLUTE_RE = /^[A-Za-z]:[\\/]/
const UNC_ABSOLUTE_RE = /^\\\\[^\\]/

// ── 角色归属四档（设计 §二；直入口径） ─────────────────────────────────────────

/** 四舍五入到两位小数（分量明细用；避免浮点尾差让回执逐字不可复现）。 */
function round2(value) {
	return Math.round(value * 100) / 100
}

/** 角色 id 清单（工作区 + 用户 + 包内；与名册同一处枚举）。 */
function roleIdsOfWorkspace(workspace) {
	try {
		return readRoster([], { includeUser: true, workspace }).roles.map((role) => role.id)
	} catch {
		return []
	}
}

/** 人的话识别（HD 证据 / 人的否决·约束 / source=human）——直入去重与旁路门槛共用同一判据。 */
export function isHumanWordCandidate(row) {
	const evidence = normalizeMemoryText(row?.evidence)
	const text = String(row?.text ?? '')
	return /^HD-\d{3}$/.test(evidence) || /^人的(?:否决|约束)/.test(text) || row?.source === 'human'
}

/** 按来源档位取归属对象（置信度单源在 {@link ROLE_SOURCE_CONFIDENCE}）。 */
export function attributionOf(role, roleSource) {
	const source = ROLE_SOURCES.includes(roleSource) ? roleSource : 'fallback'
	return { role: typeof role === 'string' && role !== '' ? role : CANDIDATE_ROLE_FALLBACK, roleSource: source, roleConfidence: ROLE_SOURCE_CONFIDENCE[source] }
}

/**
 * 检查点写入者的角色归属（设计 §二第 1 档）：**写入时**取成员名末段 → `roleOfName`。
 *
 * root 本人（lead）⇒ project / 100；成员名读不出或反读不出角色 ⇒ 返回 null（由调用方降级，不猜）。
 * @param ctx - 宿主 ctx（`subagents.namesOf` 从这里取）。
 * @param agent - 写入者 agent。
 * @param writerRole - `teamRootOf` 判出的 `lead` / `teammate`。
 * @param options - `{ workspace, roleIds }`（roleIds 可注入，测试免读盘）。
 */
export function checkpointWriterAttributionOf(ctx, agent, writerRole, options = {}) {
	if (writerRole !== 'teammate') return attributionOf(CANDIDATE_ROLE_FALLBACK, 'checkpoint')
	const name = agentNameInfoOf(ctx, agent).name
	const last = name.split('/').filter((part) => part !== '').pop() ?? ''
	if (last === '') return null
	const roleIds = Array.isArray(options.roleIds) ? options.roleIds : roleIdsOfWorkspace(options.workspace)
	const role = roleOfName(last, roleIds)
	return role === '' ? null : attributionOf(role, 'checkpoint')
}

/**
 * 显式 source 档（设计 §二第 2 档）：人的话 `scope` → 角色；`global` → project。
 *
 * 多角色作用域（数组里多个角色）**歧义即失败**（返回 null，由调用方降级并计数）。
 * @param scope - `.ops/human.json` 里那一格（`global` / `role:<id>` / 数组）。
 */
export function sourceAttributionOf(scope) {
	const ids = []
	for (const value of Array.isArray(scope) ? scope : [scope]) {
		if (typeof value !== 'string') continue
		if (value.startsWith('role:') && value.slice(5) !== '' && !ids.includes(value.slice(5))) ids.push(value.slice(5))
	}
	if (ids.length > 1) return null
	return attributionOf(ids.length === 1 ? ids[0] : CANDIDATE_ROLE_FALLBACK, 'source')
}

/** 检查点文件最后一节的写入者（`## <ISO> · <lead|teammate>`）；读不到 / 形状不对给 null。 */
function lastCheckpointWriterOf(text) {
	const matches = [...String(text ?? '').matchAll(/^##\s+.+?\s+·\s+(lead|teammate)\s*$/gm)]
	return matches.length === 0 ? null : matches[matches.length - 1][1]
}

/** 会话短标签 → 成员名（设计 §二第 3 档）：先由 `sessionQuery` 找唯一会话，再由 `subagents.listDescendants` 找路径。 */
async function memberNameFromSessionTagOf(ctx, tag, cache) {
	if (tag === '') return ''
	const query = typeof ctx?.get === 'function' ? ctx.get('sessionQuery') : undefined
	if (cache.sessions === undefined) {
		let records = null
		if (query !== undefined && query !== null && typeof query.listSessions === 'function') {
			try {
				records = await query.listSessions()
			} catch {
				records = null
			}
		}
		cache.sessions = Array.isArray(records) ? records : null
	}
	if (cache.sessions === null) return ''
	const matched = cache.sessions.filter((record) => String(record?.header?.id ?? '').toLowerCase().startsWith(tag))
	if (matched.length !== 1) return '' // 无匹配 / 歧义都不猜
	const header = matched[0].header ?? {}
	const sessionId = typeof header.id === 'string' ? header.id : ''
	const rootId = typeof header.parentSession === 'string' && header.parentSession !== '' ? header.parentSession : ''
	if (rootId === '') return ''
	const subagents = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined
	if (subagents === undefined || subagents === null || typeof subagents.listDescendants !== 'function') return ''
	let entries = cache.descendants.get(rootId)
	if (entries === undefined) {
		try {
			entries = await subagents.listDescendants(rootId, cache.signal)
		} catch {
			entries = null
		}
		cache.descendants.set(rootId, entries)
	}
	if (!Array.isArray(entries)) return ''
	const entry = entries.find((row) => String(row?.id ?? '') === sessionId)
	// 会话表里可能有 `id` 与成员会话 id 不同形；只认 id 相等，不按名字猜。
	return typeof entry?.path === 'string' && entry.path !== '' ? entry.path : ''
}

/** 证据路径里会话短标签（`task-1--<8hex>.md`）。 */
function sessionTagOfEvidencePath(path) {
	const match = /--([0-9a-f]{8})(?:\.\d+)?\.md$/i.exec(String(path ?? ''))
	return match === null ? '' : match[1].toLowerCase()
}

/**
 * 证据路径反查档（设计 §二第 3 档）：检查点节头 / 会话短标签 → 成员名 → `roleOfName`。
 *
 * 只认 `docs/team/checkpoints/*.md`（别的路径不当证据反查面，避免顺手读到无关文件）。
 * 读不到、歧义、反读不出角色 ⇒ null（调用方落 project fallback）。
 */
export async function evidenceAttributionOf(ctx, workspace, evidence, options = {}) {
	const cache = options.cache ?? {}
	cache.checkpointHeaders ??= new Map()
	cache.descendants ??= new Map()
	cache.roleIds ??= Array.isArray(options.roleIds) ? options.roleIds : roleIdsOfWorkspace(workspace)
	const raw = normalizeMemoryText(evidence)
	const anchor = raw.split('#')[0].trim()
	if (anchor === '') return null
	let rel = anchor
	if (isAbsolute(anchor)) {
		rel = workspaceRelativeEvidence(workspace, anchor)
		if (rel === anchor) return null
	}
	const normalized = rel.split(sep).join('/')
	if (!normalized.startsWith('docs/team/checkpoints/') || !normalized.endsWith('.md')) return null
	const abs = join(workspace, ...normalized.split('/'))
	let writer = cache.checkpointHeaders.get(abs)
	if (writer === undefined) {
		try {
			const snapshot = await readTextSnapshot(ctx, abs, options.exec)
			writer = snapshot.kind === 'present' ? lastCheckpointWriterOf(snapshot.text) : null
		} catch {
			writer = null
		}
		cache.checkpointHeaders.set(abs, writer)
	}
	if (writer === 'lead') return attributionOf(CANDIDATE_ROLE_FALLBACK, 'evidence')
	if (writer !== 'teammate') return null
	const name = await memberNameFromSessionTagOf(ctx, sessionTagOfEvidencePath(normalized), cache)
	if (name === '') return null
	const role = roleOfName(name.split('/').filter((part) => part !== '').pop() ?? '', cache.roleIds)
	return role === '' ? null : attributionOf(role, 'evidence')
}

// ── 五分量逐条分数（直入门槛 + 条目桶排序/侧车共用） ─────────────────────────────

/** 证据的 E 分量：命令 / `#锚点` / HD-xxx = 100；仅路径 = 60；任意非空 = 20；空 = 0。 */
function candidateEvidenceScoreOf(evidence) {
	const value = normalizeMemoryText(evidence)
	if (value === '') return 0
	if (value.includes('#') || EVIDENCE_HD_RE.test(value) || EVIDENCE_COMMAND_RE.test(value)) return 100
	if (EVIDENCE_PATH_RE.test(value)) return 60
	return 20
}

/** 候选 Q 的质量分：`0.5E + 0.3K + 0.2L`（L 按正文字数分档）。 */
function candidateQualityScoreOf(candidate) {
	const text = normalizeMemoryText(candidate?.text)
	const evidence = normalizeMemoryText(candidate?.evidence)
	const chars = text.length
	const E = candidateEvidenceScoreOf(evidence)
	const K = CANDIDATE_KIND_QUALITY[String(candidate?.kind ?? '')] ?? 0
	const L = chars >= 40 && chars <= 200 ? 100 : chars >= 20 && chars < 40 ? 70 : chars > 200 && chars <= 400 ? 50 : 0
	return { Q: round2(0.5 * E + 0.3 * K + 0.2 * L), E, K, L }
}

/** F 分量：`100·2^(−ageDays/45)`；`at` 缺失 / 坏值 = 0 并记 missing。 */
function freshnessScoreOf(at, now) {
	const parsed = Date.parse(String(at ?? ''))
	if (!Number.isFinite(parsed)) return { F: 0, missing: true }
	const ageDays = Math.max(0, (now - parsed) / SCORE_DAY_MS)
	return { F: round2(100 * Math.pow(2, -ageDays / 45)), missing: false }
}

/** R 分量：`100·min(1, ln(1+n)/ln(1+5))`。 */
function reuseScoreOf(count) {
	const n = Number.isFinite(count) && count > 0 ? count : 0
	if (n === 0) return 0
	return round2(100 * Math.min(1, Math.log(1 + n) / Math.log(1 + RECURRENCE_SATURATION)))
}

/**
 * 候选的逐条分数（纯函数；同一 `now` 可复现）。
 * @param candidate - 候选行（kind/text/evidence/at/roleConfidence/bucketExempt…）。
 * @param options - `{ now, reuseCount }`：`now` 必填（毫秒）；`reuseCount` 由调用方按账本/记忆现算。
 * @returns `{ score, scoreAt, parts:{Q,F,R,C,H}, missing:string[] }`。
 */
export function candidateItemScoreOf(candidate, options = {}) {
	const now = Number.isFinite(options.now) ? options.now : Date.now()
	const missing = []
	const evidence = normalizeMemoryText(candidate?.evidence)
	if (evidence === '') missing.push('evidence')
	const quality = candidateQualityScoreOf(candidate)
	const freshness = freshnessScoreOf(candidate?.at, now)
	if (freshness.missing) missing.push('at')
	const roleConfidence = Number.isInteger(candidate?.roleConfidence) ? candidate.roleConfidence : 0
	if (!Number.isInteger(candidate?.roleConfidence)) missing.push('role')
	const parts = {
		Q: quality.Q,
		F: freshness.F,
		R: reuseScoreOf(options.reuseCount),
		C: roleConfidence,
		H: isHumanWordCandidate(candidate) ? 100 : 0,
	}
	const score = Math.round(Math.max(0, Math.min(100,
		(CANDIDATE_SCORE_WEIGHTS.Q * parts.Q + CANDIDATE_SCORE_WEIGHTS.F * parts.F + CANDIDATE_SCORE_WEIGHTS.R * parts.R + CANDIDATE_SCORE_WEIGHTS.C * parts.C + CANDIDATE_SCORE_WEIGHTS.H * parts.H) / 100,
	)))
	return { score, scoreAt: new Date(now).toISOString(), parts, missing }
}

/** 条目的 C 分量（source：member:* 100 / lead 90 / auto 60 / 其他 0；与 maturityOf 的 C 口径一致）。 */
function entryRelevanceScoreOf(entry, role) {
	const source = String(entry?.source ?? '')
	// 真实写入形态是 `member:<成员名>`（例如 member:qa-1），不是角色 id —— 按「成员只写自己角色」的
	// 规则，角色记忆文件里的 member:* 一律 100；不再拿后缀与 role id 做严格相等（那会恒 0，复核阻断 2）。
	if (source.startsWith('member:')) return 100
	if (source === 'lead') return 90
	if (source === 'auto') return 60
	return 0
}

/**
 * 记忆条目的逐条分数（与候选同一套五分量；`Q` 复用 `entryScoreOf`，条目分不另造）。
 * @param entry - 记忆条目。
 * @param options - `{ now, role, reuseCount }`；`reuseCount` 由调用方按同锚点/同文本/同 hash 现算。
 * @returns `{ score, scoreAt, parts:{Q,F,R,C,H}, missing:string[] }`。
 */
export function entryItemScoreOf(entry, options = {}) {
	const now = Number.isFinite(options.now) ? options.now : Date.now()
	const missing = []
	if (String(entry?.evidence ?? '') === '') missing.push('evidence')
	const freshness = freshnessScoreOf(entry?.at, now)
	if (freshness.missing) missing.push('at')
	const parts = {
		Q: round2(entryScoreOf(entry, now).score),
		F: freshness.F,
		R: reuseScoreOf(options.reuseCount),
		C: entryRelevanceScoreOf(entry, String(options.role ?? '')),
		H: Number(entry?.reviewed) === 1 || entry?.source === 'human' || entry?.source === 'lead' ? 100 : 0,
	}
	const score = Math.round(Math.max(0, Math.min(100,
		(CANDIDATE_SCORE_WEIGHTS.Q * parts.Q + CANDIDATE_SCORE_WEIGHTS.F * parts.F + CANDIDATE_SCORE_WEIGHTS.R * parts.R + CANDIDATE_SCORE_WEIGHTS.C * parts.C + CANDIDATE_SCORE_WEIGHTS.H * parts.H) / 100,
	)))
	return { score, scoreAt: new Date(now).toISOString(), parts, missing }
}

// ── R（复用）的单一口径：入队 / 回填 / 压缩共用同一函数（复核同面观察 ②） ─────

/** 一条记录的内容 hash（有现成 hash 用现成的；否则按 kind|text 现算）。 */
function reuseHashOf(item) {
	if (typeof item?.hash === 'string' && item.hash !== '') return item.hash
	return memoryTextHash(String(item?.kind ?? '') + '|' + normalizeMemoryText(item?.text))
}

/**
 * R 的 n 分量（**唯一实现**；两类对象的定义见设计 §三）：
 *   · 候选：同 hash 的已解决行数 + 同文本 active 条数；
 *   · 条目：同证据锚点的其他 active 条数（同文本也算）+ 同 hash 候选行数。
 *
 * 若入队/压缩各自算一套（本桶 vs project+role 全 kind），同一对象会得两个分；统一到这一处。
 * @param item - 候选行或记忆条目。
 * @param options - `{ rows, activeEntries, type:'candidate'|'entry' }`。
 * @returns {number} n（非负整数）。
 */
export function reuseCountOf(item, options = {}) {
	const rows = Array.isArray(options.rows) ? options.rows : []
	const activeEntries = Array.isArray(options.activeEntries) ? options.activeEntries : []
	const type = options.type === 'entry' ? 'entry' : 'candidate'
	const text = normalizeMemoryText(item?.text)
	const anchor = String(item?.evidence ?? '').split('#')[0]
	const hash = reuseHashOf(item)
	if (type === 'candidate') {
		let n = 0
		for (const row of rows) if (row?.status !== 'pending' && reuseHashOf(row) === hash) n += 1
		for (const entry of activeEntries) if (entry?.status === 'active' && normalizeMemoryText(entry.text) === text) n += 1
		return n
	}
	let n = 0
	for (const entry of activeEntries) {
		if (entry?.status !== 'active' || entry.id === item?.id) continue
		const otherAnchor = String(entry.evidence ?? '').split('#')[0]
		if (anchor !== '' && otherAnchor === anchor) { n += 1; continue }
		if (text !== '' && normalizeMemoryText(entry.text) === text) n += 1
	}
	n += rows.filter((row) => reuseHashOf(row) === hash).length
	return n
}

/** 读 project + 目标角色的 active 条目（R 的统一输入；读不到按空表，不挡分数计算）。 */
async function activeEntriesContextOf(ctx, workspace, role, options = {}) {
	const roots = memoryRootsOf(workspace, options.dshHome === undefined ? {} : { dshHome: options.dshHome })
	const entries = []
	for (const [scope, targetRole] of [['project', ''], role !== undefined && role !== '' && role !== 'project' ? ['role', role] : null].filter(Boolean)) {
		try {
			const file = await readMemoryFile(ctx, memoryFilePath(roots, scope, targetRole), options.exec)
			for (const entry of file.entries) if (entry.status === 'active') entries.push(entry)
		} catch {
			// 读不到按空表。
		}
	}
	return entries
}

/**
 * 证据是否是可核的形态：`HD-xxx` / 命令 / 路径 / `#锚点`（锚点前面要有路径或文件名）/ 带扩展名的文件名。
 *
 * 为什么不能只查「非空」：`decision` + 证据 `"foo"` 在旧门槛下正好 41 分、能被放行（复核 C1），
 * 而文档写的是证据要能被复核者点开。这里只做形态判定 —— 路径存不存在不归它管。
 * `foo#decisions` 也不算：锚点挂在裸词上照样点不开（检查点抽取会给证据补 `#锚点`，
 * 所以真正的检查点路径必须自己带 `/` 或扩展名）。
 * @param {string} value - 候选证据。
 * @returns {boolean} 形态是否认。
 */
export function workspaceRelativeEvidence(workspace, evidence) {
	const value = normalizeMemoryText(evidence)
	if (value === '' || !isAbsolute(value)) return value
	const root = typeof workspace === 'string' ? workspace : ''
	if (root === '' || !isAbsolute(root)) return value
	const rel = relative(root, value)
	if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return value
	return rel.split(sep).join('/')
}

/** 绝对路径形态（不是绝对路径 ⇒ 空串）。 */
function absoluteKindOf(value) {
	if (value.startsWith('/')) return 'unix'
	if (WINDOWS_ABSOLUTE_RE.test(value)) return 'windows'
	if (UNC_ABSOLUTE_RE.test(value)) return 'unc'
	return ''
}

/**
 * 证据可移植性判定（复核 L2）：**工作区外绝对路径拒绝**，工作区内绝对路径转相对，其余原样。
 *
 * 为什么拒：工作区外路径写进项目记忆后，换机器 / 换目录都点不开，也不该把别人机器的目录
 * 泄漏进共享记忆。这里只管「能不能移植」，路径存在性不归它管。
 * @param {string} workspace - 工作区绝对路径。
 * @param {string} evidence - 候选证据（可带 `#锚点`）。
 * @returns {{ ok:true, evidence:string } | { ok:false, reason:string }} 判定结果。
 */
export function portableEvidenceOf(workspace, evidence) {
	const value = normalizeMemoryText(evidence)
	if (value === '') return { ok: true, evidence: '' }
	const kind = absoluteKindOf(value)
	if (kind === '') return { ok: true, evidence: value } // 相对路径 / 命令 / HD-xxx：原样通过
	const relativePath = workspaceRelativeEvidence(workspace, value)
	if (relativePath !== value) return { ok: true, evidence: relativePath }
	const label = kind === 'unix' ? 'Unix 绝对路径' : kind === 'windows' ? 'Windows 盘符路径' : 'UNC 路径'
	return { ok: false, reason: `证据在工作区外（${label}），无法相对化/移植：${value}` }
}

/** 候选文件路径；派生、可删、不跨进程合并。 */
function normalizeCandidate(input) {
	const text = normalizeMemoryText(input.text)
	const roleSource = ROLE_SOURCES.includes(input.roleSource) ? input.roleSource : 'fallback'
	return {
		id: input.id,
		kind: input.kind,
		text,
		evidence: normalizeMemoryText(input.evidence),
		source: typeof input.source === 'string' && input.source !== '' ? input.source : 'auto',
		at: input.at ?? new Date().toISOString(),
		status: input.status ?? 'pending',
		hash: input.hash ?? memoryTextHash(input.kind + '|' + text),
		role: typeof input.role === 'string' && input.role !== '' ? input.role : CANDIDATE_ROLE_FALLBACK,
		roleSource,
		roleConfidence: Number.isInteger(input.roleConfidence) ? input.roleConfidence : ROLE_SOURCE_CONFIDENCE[roleSource],
		bucketExempt: input.bucketExempt === true,
		...(input.score === undefined ? {} : { score: input.score }),
		...(input.scoreAt === undefined ? {} : { scoreAt: input.scoreAt }),
		...(input.scoreParts === undefined ? {} : { scoreParts: input.scoreParts }),
		...(input.promotedId === undefined ? {} : { promotedId: input.promotedId }),
		...(input.reason === undefined ? {} : { reason: input.reason }),
	}
}

/** 读候选账：absent ⇒ 空账；坏 JSON / 非数组一律抛读失败，不降级成空。 */
/** 读条目分数侧车（派生；读不到/坏了给空表，不挡读面）。 */
async function readScoresSidecarOf(ctx, workspace, exec) {
	const scores = new Map()
	try {
		const ledger = await readLedger(ctx, scoresPathOf(workspace), exec)
		const value = ledger.value?.scores
		if (value === null || typeof value !== 'object' || Array.isArray(value)) return scores
		for (const [id, row] of Object.entries(value)) if (row !== null && typeof row === 'object') scores.set(id, row)
	} catch {
		// 派生账：读不到按空表。
	}
	return scores
}

/**
 * 读面用的条目分数：优先侧车（`scores.json`），缺失则同一公式现算（设计 §六.5：entries 附 score/scoreAt/parts）。
 * @returns `Map<id, {score, scoreAt, parts}>`
 */
export async function entryScoresForOf(ctx, workspace, entries, options = {}) {
	const sidecar = await readScoresSidecarOf(ctx, workspace, options.exec)
	const now = Number.isFinite(options.now) ? options.now : Date.now()
	const role = typeof options.role === 'string' ? options.role : ''
	// 没有侧车时现算：R 走同一个 reuseCountOf（读面与桶排序同一口径）。
	const activeEntries = await activeEntriesContextOf(ctx, workspace, role, options)
	const out = new Map()
	for (const entry of Array.isArray(entries) ? entries : []) {
		const saved = sidecar.get(entry.id)
		if (saved !== undefined && Number.isFinite(saved.score)) {
			// 旧侧车（无 `parts`）命中时现算分量，别让读面返回 `null`（读面与压缩面同口径，复核 observation）。
			const parts = saved.parts ?? entryItemScoreOf(entry, { now, role, reuseCount: reuseCountOf(entry, { rows: [], activeEntries, type: 'entry' }) }).parts ?? null
			out.set(entry.id, { score: saved.score, scoreAt: typeof saved.scoreAt === 'string' ? saved.scoreAt : null, parts })
			continue
		}
		const scored = entryItemScoreOf(entry, { now, role, reuseCount: reuseCountOf(entry, { rows: [], activeEntries, type: 'entry' }) })
		out.set(entry.id, { score: scored.score, scoreAt: scored.scoreAt, parts: scored.parts })
	}
	return out
}

// ── 桶压缩（实现卡 B / 设计 §四）：硬上限 5、按同一 now 的分数重排、落选可逆 ───────

/** 桶溢出的候选拒绝理由（落盘可查；不删行）。 */
export const BUCKET_COMPRESS_REASON = 'compress:bucket-overflow'
/** 条目分数派生账（不入主记忆行；丢了可重算）。 */
export function scoresPathOf(workspace) {
	return join(workspace, '.ops', 'memory', 'scores.json')
}

/** 归档时间：审计里的 `candidateEvents` 里 `decision:'compress'` 的最大 `at`（毫秒；没有给 null）。 */
function lastCompressAtOf(audit) {
	let last = null
	for (const run of Array.isArray(audit?.runs) ? audit.runs : []) {
		for (const event of Array.isArray(run?.candidateEvents) ? run.candidateEvents : []) {
			if (event?.decision !== 'compress') continue
			const at = Date.parse(String(event.at ?? ''))
			if (Number.isFinite(at) && (last === null || at > last)) last = at
		}
	}
	return last
}

/** 同分排序：分数降序 → reviewed=1 优先 → 新者优先 → id 升序（导出供自检/变异用例直接核）。 */
export function compareBucketItems(left, right) {
	if (left.score !== right.score) return right.score - left.score
	const leftReviewed = left.type === 'entry' && Number(left.entry.reviewed) === 1 ? 1 : 0
	const rightReviewed = right.type === 'entry' && Number(right.entry.reviewed) === 1 ? 1 : 0
	if (leftReviewed !== rightReviewed) return rightReviewed - leftReviewed
	const leftAt = Date.parse(String(left.at ?? ''))
	const rightAt = Date.parse(String(right.at ?? ''))
	const leftTime = Number.isFinite(leftAt) ? leftAt : Number.NEGATIVE_INFINITY
	const rightTime = Number.isFinite(rightAt) ? rightAt : Number.NEGATIVE_INFINITY
	if (leftTime !== rightTime) return rightTime - leftTime
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/** 读角色记忆文件（同一次压缩里按角色缓存；读不到给空 entries）。 */
function roleFileReaderOf(ctx, workspace, options) {
	const roots = memoryRootsOf(workspace, options.dshHome === undefined ? {} : { dshHome: options.dshHome })
	const cache = new Map()
	return async (role) => {
		if (cache.has(role)) return cache.get(role)
		let entries = []
		try {
			entries = (await readMemoryFile(ctx, memoryFilePath(roots, 'role', role), options.exec)).entries
		} catch {
			entries = []
		}
		const value = { entries }
		cache.set(role, value)
		return value
	}
}

/** 侧车合并写：`{id:{score,scoreAt,role,kind}}`；失败只 warning，不回滚主状态。 */
async function mergeEntryScoresOf(ctx, workspace, updates, exec) {
	if (updates.length === 0) return { written: false }
	const path = scoresPathOf(workspace)
	await mkdir(dirname(path), { recursive: true })
	let wrote = false
	try {
		await transact(ctx, path, exec, async () => {
			const snapshot = await readTextSnapshot(ctx, path, exec)
			let value = { version: 1, seq: 0, scores: {} }
			if (snapshot.kind === 'present') {
				let parsed
				try {
					parsed = JSON.parse(snapshot.text)
				} catch {
					return null // 坏侧车不覆盖：调用方 warning，主状态不受影响。
				}
				if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) value = { version: 1, seq: Number(parsed.seq ?? 0), scores: parsed.scores !== null && typeof parsed.scores === 'object' && !Array.isArray(parsed.scores) ? parsed.scores : {} }
			}
			const scores = { ...value.scores }
			for (const item of updates) scores[item.id] = { score: item.score, scoreAt: item.scoreAt, role: item.role, kind: item.kind, ...(item.parts === undefined ? {} : { parts: item.parts }) }
			const next = { version: 1, seq: Number(value.seq ?? 0) + 1, scores }
			await commitLedger(ctx, path, snapshot.kind === 'absent' ? { kind: 'absent', path } : { kind: 'present', path, text: snapshot.text }, next, exec)
			wrote = true
			return next
		})
	} catch (error) {
		return { written: false, error: error instanceof Error ? error.message : String(error) }
	}
	return { written: wrote }
}

/** 桶目标（角色×kind）：项目桶不设 5 上限，这里不产 project 目标。 */
/** 桶压缩计划是否已写审计（同日同 lose 集幂等）。 */
function planAlreadyAudited(audit, planId) {
	return (Array.isArray(audit?.runs) ? audit.runs : []).some((run) => run?.planId === planId)
}

/** 角色记忆里的 active kind 清单（桶重排按 (role,kind) 逐个算）。 */
async function activeKindsOfRole(ctx, roots, role, exec) {
	try {
		const file = await readMemoryFile(ctx, memoryFilePath(roots, 'role', role), exec)
		return [...new Set(file.entries.filter((entry) => entry.status === 'active').map((entry) => String(entry.kind ?? '')).filter((kind) => kind !== ''))]
	} catch {
		return []
	}
}

/** 磁盘上的角色记忆文件清单（sweep 用；读不到给空表）。 */
async function roleIdsOnDiskOf(ctx, roots) {
	try {
		return (await readdir(join(roots.project, 'roles'))).filter((name) => name.endsWith('.md')).map((name) => name.slice(0, -3)).filter((name) => name !== '')
	} catch {
		return []
	}
}

/**
 * （v2 已移除）记忆条目桶重排：S3 会按 active-only 重新实现（超出桶上限即永久删除）。
 *
 * 候选队列已移除：桶池 = 该 (role,kind) 的 **active 条目**，不含任何候选。
 * 事件路径与 sweep（全部角色桶）共用这一执行体（v2 已不再调用）。
 * @param {{role?:string, kind?:string, sweep?:boolean, dryRun?:boolean, reason?:string, force?:boolean, config?:object, now?:number, exec?:object, dshHome?:string}} options
 */

/**
 * S2（v2）把「自动提取」整条旧直入/桶压缩路径下掉：这里只留**占位回执**，S3 再接五类提取。
 * 返回值保持旧调用方读的字段形状（added / promoted / pending / warnings），不写任何文件。
 */
export async function recordCheckpointCandidates() {
	return { ok: true, action: 'checkpoint-candidates', added: 0, promoted: 0, pending: 0, skipped: [], warnings: ['自动提取将在 S3 接入（v2 不再走旧直入/审计路径）。'] }
}

/**
 * **人的话 → 记忆**（T2；HD-051 / S3）：`constraint → convention`、`veto → decision`，
 * `source=human`、证据 = `HD-xxx`，**绕过分数门槛**（人的判断优先）；只写 active，不排队。
 *
 * 去重：同 scope 里已有 evidence 等于这个 HD 编号的条目 ⇒ 不重复写（按 HD 编号去重）。
 * 审计同样写 `.ops/memory/extract.json`（触发=human-word；写失败只 warning，不回滚人的话）。
 * @returns `{ok, action, added, promoted, pending, written, skipped, evicted, degraded, warnings}`
 */
export async function recordHumanWordCandidate(ctx, workspace, word = {}, options = {}) {
	const now = Number.isFinite(options.now) ? options.now : Date.now()
	const exec = options.exec
	const warnings = []
	const skipped = []
	const written = []
	const evicted = []
	const wordId = typeof word?.id === 'string' ? word.id.trim() : ''
	const wordKind = typeof word?.kind === 'string' ? word.kind : ''
	const text = flatOneLineOf(word?.text, TASK_TEXT_MAX)
	if (wordId === '' || !HUMAN_WORD_ID_RE.test(wordId)) {
		return { ok: true, action: 'human-word-candidate', added: 0, promoted: 0, pending: 0, written: [], skipped: [{ reason: '人的话缺 HD 编号（证据要能核）' }], evicted: [], degraded: null, warnings }
	}
	if (wordKind !== 'constraint' && wordKind !== 'veto') {
		return { ok: true, action: 'human-word-candidate', added: 0, promoted: 0, pending: 0, written: [], skipped: [{ reason: `只提取 constraint / veto（收到 ${wordKind || '未知'}）` }], evicted: [], degraded: null, warnings }
	}
	if (text.length < TASK_TEXT_MIN) {
		return { ok: true, action: 'human-word-candidate', added: 0, promoted: 0, pending: 0, written: [], skipped: [{ reason: `正文少于 ${TASK_TEXT_MIN} 字` }], evicted: [], degraded: null, warnings }
	}
	const configRead = await readMemoryConfigOf(ctx, workspace, exec)
	warnings.push(...configRead.warnings)
	const attribution = sourceAttributionOf(word?.scope)
	const scope = attribution !== null && attribution.role !== 'project' ? 'role' : 'project'
	const role = scope === 'role' ? attribution.role : ''
	let entry
	try {
		entry = validateMemoryEntry({
			kind: wordKind === 'constraint' ? 'convention' : 'decision',
			text,
			evidence: wordId,
			confidence: 'high',
			tags: ['human-word', wordKind],
			source: 'human',
			supersedes: [],
			at: new Date(now).toISOString(),
		})
	} catch (error) {
		skipped.push({ reason: error instanceof Error ? error.message : String(error) })
		return { ok: true, action: 'human-word-candidate', added: 0, promoted: 0, pending: 0, written, skipped, evicted, degraded: null, warnings }
	}
	// 人工权威：绕过分数门槛（G3 只 warning），低分也保留。
	const admission = activeAdmissionOf(entry, { now, minScore: configRead.config.activeScoreMin })
	warnings.push(...(admission.warnings ?? []))
	// 按 HD 编号去重（同 scope 已有同证据的条目 ⇒ 不再写第二条）。
	try {
		const roots = memoryRootsOf(workspace, options.dshHome === undefined ? {} : { dshHome: options.dshHome })
		const file = await readMemoryFile(ctx, memoryFilePath(roots, scope, role), exec)
		if (file.entries.some((item) => item.evidence === wordId)) {
			skipped.push({ reason: `duplicate（${wordId} 已有一条记忆）` })
			return { ok: true, action: 'human-word-candidate', added: 0, promoted: 0, pending: 0, written, skipped, evicted, degraded: null, warnings }
		}
	} catch (error) {
		warnings.push(`按 HD 编号查重失败（${error instanceof Error ? error.message : String(error)}）；本次照写。`)
	}
	try {
		const result = await appendMemoryEntry(ctx, workspace, entry, {
			scope,
			role,
			exec,
			dshHome: options.dshHome,
			now,
			perKindCap: configRead.config.perKindCap,
			scoreOf: activeScoreOfAt,
		})
		written.push({ id: result.entry.id, scope, role, kind: result.entry.kind, score: admission.score })
		for (const id of result.evicted ?? []) evicted.push(id)
	} catch (error) {
		skipped.push({ reason: `写入失败：${error instanceof Error ? error.message : String(error)}` })
	}
	const auditRun = {
		at: new Date(now).toISOString(),
		trigger: 'human-word',
		calls: 0,
		written: written.map((item) => ({ id: item.id, scope: item.scope, role: item.role, kind: item.kind, score: item.score })),
		skipped: skipped.map((item) => ({ reason: item.reason })),
		evicted,
		degraded: null,
	}
	const reading = await readExtractLedgerOf(ctx, workspace, exec)
	const audit = await appendExtractRunOf(ctx, workspace, auditRun, reading.value.calls, exec)
	warnings.push(...audit.warnings)
	return { ok: true, action: 'human-word-candidate', added: written.length, promoted: 0, pending: 0, written, skipped, evicted, degraded: null, warnings }
}

// ── v2 五类自动提取（S3 / HD-051）─────────────────────────────────────────────
//
// 入口只有一个：`recordCheckpointActive`（检查点写入后调用）。它把 summary / facts / decisions
// + artifacts 里 ≤2 份文档的摘录蒸馏成五类候选，过 §五 评分与可靠性门槛后**直落 active**；
// 没有候选队列、没有 pending / review / retire。无 LLM（或超时/坏 JSON）走规则版。
//
// 硬边界：不读原始会话日志；不新增工具/端点；写失败只 warning（检查点已保存，不回滚）。

/** 可选配置：`.ops/memory/config.json`（§二.3；未知键 / 非法值只 warning 并忽略）。 */
export const MEMORY_CONFIG_DEFAULTS = Object.freeze({
	activeScoreMin: 60,
	perKindCap: 5,
	extract: Object.freeze({ maxDocs: 2, docBytes: 4096, inputBytes: 12288, maxTokens: 1200, timeoutMs: 20000, callsPer24h: 60, maxItems: 8 }),
})
/** 提取审计 / 预算账（派生；只记 id 与计数，不记正文）。 */
export const EXTRACT_LEDGER_PATH = '.ops/memory/extract.json'
const EXTRACT_RUNS_KEPT = 200
const EXTRACT_DAY_MS = 24 * 60 * 60 * 1000
const MEMORY_KIND_VALUES = Object.freeze(['fact', 'decision', 'pitfall', 'convention', 'workflow'])
const MEMORY_CONFIDENCE_VALUES = Object.freeze(['high', 'medium', 'low'])
const HUMAN_WORD_ID_RE = /^HD-\d{3}$/
const TASK_TEXT_MIN = 12
const TASK_TEXT_MAX = 400
const LLM_ITEM_TEXT_MAX = 200
const DOC_LINE_KIND_RULES = [
	{ kind: 'workflow', re: /先.{0,40}再|步骤|顺序|流程/ },
	{ kind: 'convention', re: /统一|一律|只许|约定|禁止|不得|必须|注意/ },
	{ kind: 'fact', re: /接口|行为|路径|容量|阈值|版本/ },
]

/** 压成一行（去控制字符、折叠空白；不改 Markdown 以外的语义）。 */
function flatOneLineOf(value, max = TASK_TEXT_MAX) {
	const text = String(value ?? '')
		.replace(/[\u0000-\u001f\u007f]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
	return text.length > max ? text.slice(0, max) : text
}

/** 配置文件路径（工作区级；用户级不参与提取配置）。 */
export function memoryConfigPathOf(workspace) {
	return join(workspace, '.ops', 'memory', 'config.json')
}

/**
 * 读 v2 配置：文件不在 ⇒ 全默认；坏 JSON / 未知键 / 非法值只 warning 回落。
 * @returns `{ok:true, config, warnings}`（永不抛）。
 */
export async function readMemoryConfigOf(ctx, workspace, exec) {
	const config = {
		activeScoreMin: MEMORY_CONFIG_DEFAULTS.activeScoreMin,
		perKindCap: MEMORY_CONFIG_DEFAULTS.perKindCap,
		extract: { ...MEMORY_CONFIG_DEFAULTS.extract },
	}
	const warnings = []
	let snapshot
	try {
		snapshot = await readTextSnapshot(ctx, memoryConfigPathOf(workspace), exec)
	} catch (error) {
		return { ok: true, config, warnings: [`记忆配置读不到（${error instanceof Error ? error.message : String(error)}）；按默认值。`] }
	}
	if (snapshot.kind !== 'present') return { ok: true, config, warnings }
	let value
	try {
		value = JSON.parse(snapshot.text)
	} catch (error) {
		return { ok: true, config, warnings: [`记忆配置 JSON 读不懂（${error instanceof Error ? error.message : String(error)}）；按默认值。`] }
	}
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: true, config, warnings: ['记忆配置顶层不是对象；按默认值。'] }
	const intIn = (raw, min, max, fallback, label) => {
		if (raw === undefined) return fallback
		if (!Number.isInteger(raw) || raw < min || raw > max) {
			warnings.push(`记忆配置 ${label} 非法（${JSON.stringify(raw)}）；用默认 ${fallback}。`)
			return fallback
		}
		return raw
	}
	config.activeScoreMin = intIn(value.activeScoreMin, 0, 100, config.activeScoreMin, 'activeScoreMin')
	config.perKindCap = intIn(value.perKindCap, 1, 50, config.perKindCap, 'perKindCap')
	const extractIn = value.extract
	if (extractIn !== undefined) {
		if (extractIn === null || typeof extractIn !== 'object' || Array.isArray(extractIn)) {
			warnings.push('记忆配置 extract 必须是对象；按默认值。')
		} else {
			for (const key of Object.keys(MEMORY_CONFIG_DEFAULTS.extract)) {
				config.extract[key] = intIn(extractIn[key], 1, key === 'docBytes' || key === 'inputBytes' ? 65536 : 10000, config.extract[key], 'extract.' + key)
			}
		}
	}
	const known = new Set(['activeScoreMin', 'perKindCap', 'extract'])
	for (const key of Object.keys(value)) if (!known.has(key)) warnings.push(`记忆配置有未知键 ${key}（v2 忽略）。`)
	return { ok: true, config, warnings }
}

/** 读提取审计（坏文件按空表 + warning；永不抛）。 */
export async function readExtractLedgerOf(ctx, workspace, exec) {
	const path = join(workspace, EXTRACT_LEDGER_PATH)
	let snapshot
	try {
		snapshot = await readTextSnapshot(ctx, path, exec)
	} catch (error) {
		return { path, value: { version: 1, calls: [], runs: [] }, warnings: [`提取审计读不到（${error instanceof Error ? error.message : String(error)}）。`] }
	}
	if (snapshot.kind !== 'present') return { path, value: { version: 1, calls: [], runs: [] }, warnings: [] }
	try {
		const parsed = JSON.parse(snapshot.text)
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('顶层不是对象')
		return {
			path,
			value: {
				version: 1,
				calls: Array.isArray(parsed.calls) ? parsed.calls.filter((call) => typeof call?.at === 'string' && Number.isFinite(Date.parse(call.at))) : [],
				runs: Array.isArray(parsed.runs) ? parsed.runs : [],
			},
			warnings: [],
		}
	} catch (error) {
		return { path, value: { version: 1, calls: [], runs: [] }, warnings: [`提取审计 JSON 读不懂（${error instanceof Error ? error.message : String(error)}）；按空表。`] }
	}
}

/** 24h 内已用的模型调用次数（滚动窗口）。 */
export function extractCallsWithinOf(calls, now) {
	return (Array.isArray(calls) ? calls : []).filter((call) => {
		const at = Date.parse(String(call?.at ?? ''))
		return Number.isFinite(at) && at <= now && now - at < EXTRACT_DAY_MS
	}).length
}

/** 写回提取审计（只增、保留最近 200 次；失败只 warning）。 */
async function appendExtractRunOf(ctx, workspace, run, calls, exec) {
	const reading = await readExtractLedgerOf(ctx, workspace, exec)
	const keptCalls = [...(Array.isArray(calls) ? calls : reading.value.calls)].slice(-EXTRACT_RUNS_KEPT)
	const next = { version: 1, calls: keptCalls, runs: [...reading.value.runs, run].slice(-EXTRACT_RUNS_KEPT) }
	try {
		await transact(ctx, reading.path, exec, async () => {
			// mkdir 放在 transact 内：事务入口先过 `.ops` 软链越界守卫（SEC-06 同一口径），
			// 不能让「先建目录」有机会落在工作区外。commitText 只写文件、不建父目录。
			await mkdir(dirname(reading.path), { recursive: true })
			const snapshot = await readTextSnapshot(ctx, reading.path, exec)
			const text = `${JSON.stringify(next, null, 2)}\n`
			await commitTextOf(ctx, reading.path, snapshot, text, exec)
			return next
		})
		return { written: true, warnings: reading.warnings }
	} catch (error) {
		return { written: false, warnings: [...reading.warnings, `提取审计写入失败（${error instanceof Error ? error.message : String(error)}）。`] }
	}
}

/** `commitText` 的薄封装（与 store 同一条写盘纪律：只经 ledger-store 的同一事务队列）。 */
async function commitTextOf(ctx, path, snapshot, text, exec) {
	const mod = await import('./ledger-store.js')
	return mod.commitText(ctx, path, snapshot.kind === 'absent' ? { kind: 'absent', path } : { kind: 'present', path, text: snapshot.text }, text, exec)
}

/** 文档摘录：只取与检查点相关的行（≤`docBytes`，最多 `maxLines` 条）。 */
async function docExcerptsOf(ctx, workspace, artifacts, config, exec) {
	const docs = (Array.isArray(artifacts) ? artifacts : [])
		.filter((path) => typeof path === 'string' && /(?:^|\/)docs\/.+\.md$/i.test(path.trim()))
		.map((path) => path.trim().replace(/^\.\//, ''))
		.slice(0, config.maxDocs)
	const excerpts = []
	const warnings = []
	for (const path of docs) {
		let snapshot
		try {
			snapshot = await readTextSnapshot(ctx, join(workspace, path), exec)
		} catch (error) {
			warnings.push(`引用文档 ${path} 读不到（${error instanceof Error ? error.message : String(error)}）。`)
			continue
		}
		if (snapshot.kind !== 'present') {
			warnings.push(`引用文档 ${path} 不存在，跳过。`)
			continue
		}
		const text = snapshot.text.slice(0, config.docBytes)
		const lines = text.split(/\r?\n/)
		const picked = []
		for (let index = 0; index < lines.length && picked.length < 3; index += 1) {
			const flat = flatOneLineOf(lines[index], TASK_TEXT_MAX)
			if (flat.length < TASK_TEXT_MIN || flat.startsWith('#') || flat.startsWith('|') || flat.startsWith('```')) continue
			const rule = DOC_LINE_KIND_RULES.find((entry) => entry.re.test(flat))
			if (rule === undefined) continue
			picked.push({ kind: rule.kind, text: flat, evidence: `${path}#L${index + 1}`, confidence: 'medium', tags: ['doc'] })
		}
		if (picked.length === 0) warnings.push(`引用文档 ${path} 没有可提取的陈述（跳过）。`)
		excerpts.push(...picked)
	}
	return { excerpts, warnings }
}

/** 规则版五类提取（无 LLM 时的降级路径；§四.2 的映射表）。 */
export function ruleCandidatesOf(input, docItems = []) {
	const candidates = []
	const checkpointPath = typeof input?.checkpointPath === 'string' && input.checkpointPath !== '' ? input.checkpointPath : ''
	const evidenceOf = (section) => (checkpointPath === '' ? '' : `${checkpointPath}#${section}`)
	const pushItem = (kind, text, evidence, tags = []) => {
		const flat = flatOneLineOf(text, TASK_TEXT_MAX)
		if (flat.length < TASK_TEXT_MIN) return
		candidates.push({ kind, text: flat, evidence, confidence: 'medium', tags })
	}
	const summary = flatOneLineOf(input?.summary, TASK_TEXT_MAX)
	if (summary !== '') {
		const kind = /先.{0,40}再|步骤|顺序|流程/.test(summary) ? 'workflow' : 'decision'
		pushItem(kind, summary, evidenceOf('summary'), [kind])
	}
	for (const fact of Array.isArray(input?.facts) ? input.facts : []) {
		const text = flatOneLineOf(fact, TASK_TEXT_MAX)
		if (text === '') continue
		const kind = /坑|踩|别|必须|否则|注意|失败/.test(text) ? 'pitfall' : /统一|一律|只许|约定/.test(text) ? 'convention' : 'fact'
		pushItem(kind, text, evidenceOf('facts'), [kind])
	}
	for (const decision of Array.isArray(input?.decisions) ? input.decisions : []) {
		const text = flatOneLineOf(decision, TASK_TEXT_MAX)
		if (text === '') continue
		const kind = /统一|一律|只许|约定/.test(text) ? 'convention' : /坑|踩|失败/.test(text) ? 'pitfall' : 'decision'
		pushItem(kind, text, evidenceOf('decisions'), [kind])
	}
	for (const doc of docItems) pushItem(doc.kind, doc.text, doc.evidence, doc.tags ?? ['doc'])
	// 同批按全文去重（hash 同 ⇒ 只留第一条）。
	const seen = new Set()
	return candidates.filter((item) => {
		const hash = memoryTextHash(normalizeMemoryText(item.text))
		if (seen.has(hash)) return false
		seen.add(hash)
		return true
	})
}

/** 一份候选的 G1/G2 校验（不落盘；返回可读原因）。 */
function candidateEntryOf(raw, options) {
	try {
		const entry = validateMemoryEntry({
			kind: raw.kind,
			text: raw.text,
			evidence: raw.evidence,
			confidence: raw.confidence,
			tags: raw.tags,
			source: 'auto',
			supersedes: [],
			at: new Date(options.now).toISOString(),
		})
		if (entry.text.length < TASK_TEXT_MIN) return { ok: false, reason: `text 少于 ${TASK_TEXT_MIN} 字` }
		return { ok: true, entry }
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) }
	}
}

const LLM_SYSTEM_PROMPT = [
	'你是团队记忆提取器。只输出 JSON 对象，形如 {"items":[{...}]}，不要解释、不要代码围栏。',
	'每条字段：kind（fact/decision/pitfall/convention/workflow）、text（12–200 字、压成一行）、confidence（high/medium/low）、tags（≤6 个、每个 ≤24 字）、role（角色 id 或 project）、evidence（必须能在输入里找到：命令 / 路径#锚点 / HD-xxx / docs/…md）。',
	'只提取有长期价值的结论：稳定事实、有约束力的决定、可复现的坑、可重复的规矩、可复用的步骤。',
	'不要提取：任务进度/验收状态、一次读数、未完成待办、过程叙述、已被输入里更新的结论推翻的旧结论。',
	'items 最多 8 条；没有可提取的就输出 {"items":[]}。',
].join('\n')

/** 宿主 LLM 一次调用（不重试；超时 20s；失败由调用方降级）。 */
async function llmItemsOf(ctx, { sourceText, sessionId, config, options }) {
	const llm = options.llmService !== undefined ? options.llmService : typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
	if (llm === null || llm === undefined || typeof llm.prepareCall !== 'function') return { ok: false, degraded: 'no-llm', warnings: ['没有可用模型：本次按规则版提取。'] }
	const route = options.route !== undefined ? options.route : await polishRouteOf(ctx, sessionId)
	if (route === null || route === undefined) return { ok: false, degraded: 'no-route', warnings: ['取不到可用的模型路由：本次按规则版提取。'] }
	const mod = options.importLlm !== undefined ? await options.importLlm() : await importHostLlm()
	const createUserMessage = mod?.createUserMessage
	const BlockAssembler = mod?.BlockAssembler
	if (typeof createUserMessage !== 'function' || typeof BlockAssembler !== 'function') return { ok: false, degraded: 'llm-shape', warnings: ['宿主 LLM 模块形状不对：本次按规则版提取。'] }
	const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(config.timeoutMs) : undefined
	let raw = ''
	let upstreamFailure = null
	try {
		const call = await llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: config.maxTokens, temperature: 0 }, signal)
		const messages = [createUserMessage({ content: [{ type: 'text', text: sourceText }], source: { kind: 'dsh-team-ops-memory-extract' } })]
		const assembler = new BlockAssembler()
		for await (const chunk of call.stream({ ...call.config, messages, system: LLM_SYSTEM_PROMPT, sessionId, purpose: 'team-ops-memory-extract', signal })) {
			if (chunk !== null && typeof chunk === 'object' && chunk.type === 'finish' && chunk.reason !== null && typeof chunk.reason === 'object' && chunk.reason.kind === 'error') upstreamFailure = chunk.reason.failure
			assembler.push(chunk)
		}
		const blocks = typeof assembler.blocks === 'function' ? assembler.blocks() : []
		raw = blocks.filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('').trim()
	} catch (error) {
		const timedOut = error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR'
		return { ok: false, degraded: timedOut ? 'timeout' : 'call-failed', warnings: [`模型提取失败（${error instanceof Error ? error.message : String(error)}），本次按规则版提取。`] }
	}
	if (raw === '') {
		const detail = upstreamFailure?.message ?? upstreamFailure?.code ?? '空响应'
		return { ok: false, degraded: 'empty', warnings: [`模型提取失败（${detail}），本次按规则版提取。`] }
	}
	// 容忍代码围栏 / 前后说明：取第一个 `{` 到最后一个 `}`。
	const start = raw.indexOf('{')
	const end = raw.lastIndexOf('}')
	if (start === -1 || end === -1 || end <= start) return { ok: false, degraded: 'bad-json', warnings: ['模型输出不是 JSON，本次按规则版提取。'] }
	let parsed
	try {
		parsed = JSON.parse(raw.slice(start, end + 1))
	} catch (error) {
		return { ok: false, degraded: 'bad-json', warnings: [`模型输出 JSON 读不懂（${error instanceof Error ? error.message : String(error)}），本次按规则版提取。`] }
	}
	if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return { ok: false, degraded: 'schema', warnings: ['模型输出缺少 items 数组，本次按规则版提取。'] }
	return { ok: true, items: parsed.items.slice(0, config.maxItems), degraded: null, warnings: [], route }
}

/** LLM 条目校验（逐条丢弃坏项；role 必须在角色枚举或 project）。 */
function llmCandidateOf(item, roleIds) {
	if (item === null || typeof item !== 'object' || Array.isArray(item)) return { ok: false, reason: '不是对象' }
	if (!MEMORY_KIND_VALUES.includes(item.kind)) return { ok: false, reason: `kind 非法（${JSON.stringify(item.kind)}）` }
	const text = flatOneLineOf(item.text, LLM_ITEM_TEXT_MAX)
	if (text.length < TASK_TEXT_MIN) return { ok: false, reason: 'text 少于 12 字' }
	if (!MEMORY_CONFIDENCE_VALUES.includes(item.confidence)) return { ok: false, reason: `confidence 非法（${JSON.stringify(item.confidence)}）` }
	const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : ''
	if (evidence === '') return { ok: false, reason: '缺 evidence' }
	const role = typeof item.role === 'string' && item.role.trim() !== '' ? item.role.trim() : 'project'
	if (role !== 'project' && !roleIds.includes(role)) return { ok: false, reason: `role ${role} 不在当前角色枚举` }
	const tags = Array.isArray(item.tags) ? item.tags.filter((tag) => typeof tag === 'string' && tag.trim() !== '').slice(0, 6).map((tag) => flatOneLineOf(tag, 24)) : []
	return { ok: true, item: { kind: item.kind, text, evidence, confidence: item.confidence, tags, role } }
}

/**
 * **检查点自动提取入口**（唯一）：五类候选 → G1–G5 → `activeAdmissionOf` → 直落 active
 * → 同桶淘汰 → 提取审计。没有 LLM 或 LLM 失败时自动走规则版。
 *
 * @param {object} ctx - 宿主 ctx（`llm` / `sessionProjections` 可选）。
 * @param {string} workspace - 工作区绝对路径。
 * @param {object} input - `{ summary, facts, decisions, artifacts, role, checkpointPath, sessionId, trigger }`。
 * @param {object} options - `{ exec, now, dshHome, route, llmService, importLlm }`（后三个为测试钩子）。
 * @returns `{ok, written:[{id,scope,role,kind,score}], skipped:[{reason}], evicted:[id], degraded, warnings, audit}`
 *   永不抛；写失败只 warning（检查点已保存）。
 */
export async function recordCheckpointActive(ctx, workspace, input = {}, options = {}) {
	const now = Number.isFinite(options.now) ? options.now : Date.now()
	const exec = options.exec
	const configRead = await readMemoryConfigOf(ctx, workspace, exec)
	const config = configRead.config
	const warnings = [...configRead.warnings]
	const skipped = []
	const written = []
	const evicted = []
	let degraded = null
	const roleIds = roleIdsOfWorkspace(workspace)
	const fallbackRole = typeof input.role === 'string' && input.role !== '' ? input.role : 'project'
	// 文档摘录（≤2 份 × ≤4KB；只取与检查点相关的陈述行）。
	const docs = await docExcerptsOf(ctx, workspace, input.artifacts, config.extract, exec)
	warnings.push(...docs.warnings)
	// 源文本（LLM 输入）：检查点结论 + 文档摘录；总长 ≤ inputBytes（12KB）。
	const sourceText = [
		`任务：${flatOneLineOf(input.task, 80)}`,
		`摘要：${flatOneLineOf(input.summary, 600)}`,
		...(Array.isArray(input.facts) ? input.facts : []).map((fact) => `事实：${flatOneLineOf(fact, 300)}`),
		...(Array.isArray(input.decisions) ? input.decisions : []).map((decision) => `决定：${flatOneLineOf(decision, 300)}`),
		...docs.excerpts.map((item) => `文档（${item.evidence}）：${item.text}`),
	].join('\n').slice(0, config.extract.inputBytes)
	// LLM（可选）：预算内才试；失败/超时/坏 JSON 一律降级到规则版。
	let llmItems = null
	let llmCalled = false
	let llmRoute = null
	const extractReading = await readExtractLedgerOf(ctx, workspace, exec)
	warnings.push(...extractReading.warnings)
	if (extractCallsWithinOf(extractReading.value.calls, now) < config.extract.callsPer24h) {
		llmCalled = true
		const llmTry = await llmItemsOf(ctx, { sourceText, sessionId: input.sessionId, config: config.extract, options })
		if (llmTry.ok === true) {
			llmRoute = llmTry.route ?? null
			llmItems = []
			for (const item of llmTry.items) {
				const checked = llmCandidateOf(item, roleIds)
				if (checked.ok === true) llmItems.push(checked.item)
				else skipped.push({ reason: `llm: ${checked.reason}` })
			}
			extractReading.value.calls.push({ at: new Date(now).toISOString(), bytes: Buffer.byteLength(sourceText, 'utf8') })
		} else {
			degraded = llmTry.degraded
			warnings.push(...llmTry.warnings)
			extractReading.value.calls.push({ at: new Date(now).toISOString(), bytes: Buffer.byteLength(sourceText, 'utf8') })
		}
	} else {
		degraded = 'budget'
		warnings.push('模型提取 24h 预算已用完：本次按规则版提取。')
	}
	const candidates = llmItems !== null ? llmItems : ruleCandidatesOf({ ...input, checkpointPath: input.checkpointPath }, docs.excerpts)
	if (candidates.length === 0 && skipped.length === 0) skipped.push({ reason: 'no-candidates' })
	// 文档候选在规则版里固定 project；LLM 条目带自己的 role。
	const rulesFromDocs = new Set(docs.excerpts.map((item) => item.evidence))
	for (const candidate of candidates) {
		const scope = candidate.role !== undefined ? (candidate.role === 'project' ? 'project' : 'role') : rulesFromDocs.has(candidate.evidence) ? 'project' : fallbackRole === 'project' ? 'project' : 'role'
		const role = scope === 'role' ? (candidate.role !== undefined && candidate.role !== 'project' ? candidate.role : fallbackRole) : ''
		if (scope === 'role' && !roleIds.includes(role)) {
			skipped.push({ reason: `role ${role} 不在当前角色枚举` })
			continue
		}
		const checked = candidateEntryOf(candidate, { now })
		if (checked.ok !== true) {
			skipped.push({ reason: checked.reason })
			continue
		}
		const admission = activeAdmissionOf(checked.entry, { now, minScore: config.activeScoreMin })
		if (admission.ok !== true) {
			skipped.push({ reason: `${admission.reasons.join('；')}`, score: admission.score })
			continue
		}
		// G4 重复：同 scope 文本 hash 唯一；新条分更高就替换（永久删除旧行），否则跳过。
		let replaced = []
		try {
			const file = await readMemoryFile(ctx, memoryFilePath(memoryRootsOf(workspace, options.dshHome === undefined ? {} : { dshHome: options.dshHome }), scope, scope === 'role' ? role : ''), exec)
			const hash = memoryTextHash(normalizeMemoryText(checked.entry.text))
			const hit = file.entries.find((item) => memoryTextHash(normalizeMemoryText(item.text)) === hash)
			if (hit !== undefined) {
				const oldScore = activeScoreOf(hit, { now }).score
				if (admission.score <= oldScore) {
					skipped.push({ reason: 'duplicate（已有同文条目，且分不更低）', score: admission.score })
					continue
				}
				const removed = await deleteMemoryEntriesDirect(ctx, workspace, { scope, role: scope === 'role' ? role : '', ids: [hit.id], exec, dshHome: options.dshHome })
				replaced = removed.deleted ?? []
			}
		} catch (error) {
			warnings.push(`查重失败（${error instanceof Error ? error.message : String(error)}）；本次照写。`)
		}
		try {
			const result = await appendMemoryEntry(ctx, workspace, checked.entry, {
				scope,
				role: scope === 'role' ? role : '',
				exec,
				dshHome: options.dshHome,
				now,
				perKindCap: config.perKindCap,
				scoreOf: activeScoreOfAt,
			})
			written.push({ id: result.entry.id, scope, role: scope === 'role' ? role : '', kind: result.entry.kind, score: admission.score })
			for (const id of result.evicted ?? []) evicted.push(id)
			if ((result.evictedWarnings ?? []).length > 0) warnings.push(...result.evictedWarnings)
			if (replaced.length > 0) warnings.push(`同文旧条已永久删除：${replaced.join('、')}`)
		} catch (error) {
			skipped.push({ reason: `写入失败：${error instanceof Error ? error.message : String(error)}`, score: admission.score })
		}
	}
	const auditRun = {
		at: new Date(now).toISOString(),
		trigger: typeof input.trigger === 'string' ? input.trigger : 'checkpoint',
		route: llmRoute,
		calls: llmCalled ? 1 : 0,
		written: written.map((item) => ({ id: item.id, scope: item.scope, role: item.role, kind: item.kind, score: item.score })),
		skipped: skipped.map((item) => ({ reason: item.reason, ...(item.score === undefined ? {} : { score: item.score }) })),
		evicted,
		degraded,
	}
	const audit = await appendExtractRunOf(ctx, workspace, auditRun, extractReading.value.calls, exec)
	warnings.push(...audit.warnings)
	return { ok: true, written, skipped, evicted, degraded, warnings, audit: { path: audit.path ?? '', run: auditRun } }
}
