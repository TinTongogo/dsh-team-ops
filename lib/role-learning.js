/**
 * **任务收口 → 角色记忆学习**（设计 `docs/design/role-memory-retrieval-and-learning-002.md` §四）。
 *
 * 4a：一条任务 `complete` 成功后，把「可复用经验」按规则蒸馏成角色记忆（只写 `scope=role`，
 * `source=auto`，`evidence` 带 task id）。**技能 / 角色定义只生成候选，不自动改**：
 * 4b 的产出落在 `docs/team/role-candidates/<role>.md`，晋升仍由协调者手动 `define` + 独立复核。
 *
 * 三条口径（全部可单测，纯规则、不依赖 LLM）：
 *   · **蒸馏**：复核打回 / 建议 → `pitfall`；重复约定 / 人的纠正 → `convention`；
 *     稳定步骤 → `workflow`；事实结论 → `fact`；
 *   · **验证**：证据必填（命令 / `路径#行` / `HD-xxx`，且带 task id）；过 `validateMemoryEntry`
 *     与既有准入（`activeAdmissionOf`，含 auto 的强证据要求）；同角色同 kind 文本相似度 ≥0.9 视为重复跳过；
 *   · **写入**：只写 `scope=role`；每角色每 kind 上限沿用 `appendMemoryEntry` 的既有淘汰机制
 *     （`perKindCap` + `activeScoreOfAt`）；失败只进 `warnings`，**不抛**。
 *
 * 边界：不读原始会话日志；不新增工具 / 端点；不改记忆文件格式；不写 ROLE.md / SKILL.md；
 * 失败不挡收口（调用方 `team/gate/board-task.js` 只把结果放进回执的 `learning` 一格）。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { failureReason, readTextSnapshot, workspaceRootOf } from './ledger-store.js'
import { portableEvidenceOf, readMemoryConfigOf } from './memory-candidates.js'
import { activeAdmissionOf, activeScoreOfAt, evidenceKindOf } from './memory-score.js'
import { appendMemoryEntry, memoryFilePath, memoryRootsOf, memoryTextHash, normalizeMemoryText, readMemoryFile, validateMemoryEntry } from './memory-store.js'
import { roleIdFindings } from './roster.js'
import { readTaskPackage } from './task-package.js'

/** 学习 pass 的硬超时（调用方 `team/gate/board-task.js` 用它 Promise.race；超时只告警）。 */
export const LEARNING_PASS_TIMEOUT_MS = 2000
/** 单次收口最多蒸馏几条（防一次把桶冲爆；被截掉的在回执里看得见）。 */
export const LEARNING_MAX_CANDIDATES = 8
/** 同角色同 kind 判「重复」的文本相似度阈值（设计 §四.流程 2）。 */
export const LEARNING_SIMILARITY_THRESHOLD = 0.9
/** 候选正文最短 / 最长（与记忆条目的 validateMemoryEntry 上限对齐）。 */
export const LEARNING_TEXT_MIN = 12
export const LEARNING_TEXT_MAX = 400
/** 记忆 evidence 字段上限（`validateMemoryEntry` 同数）。 */
export const LEARNING_EVIDENCE_MAX = 300
/** 4b 候选文件的落点（工作区相对）。只写这一个目录，不改已有 docs。 */
export const ROLE_CANDIDATES_DIR = 'docs/team/role-candidates'
/** 4b 幂等标记前缀（同一角色同一模式只追加一次）。 */
const ROLE_CANDIDATE_MARKER = 'role-candidate:v1'
/** 本次只蒸馏这四类（`decision` 不在学习闭环的规则表里；已有的 decision 记忆不碰）。 */
const LEARNING_KINDS = new Set(['fact', 'pitfall', 'convention', 'workflow'])
const TASK_ID_RE = /^task-\d+$/

// ── 文本与相似度 ─────────────────────────────────────────────────────────────

/** 压成一行（去控制字符、折叠空白；不改语义）。 */
function flatOneLineOf(value, max = LEARNING_TEXT_MAX) {
	const text = String(value ?? '')
		.replace(/[\u0000-\u001f\u007f]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
	return text.length > max ? text.slice(0, max) : text
}

/** 字符 bigram 多重集（中文按字切；相似度不追求语言学正确，只求确定、可复算）。 */
function bigramsOf(text) {
	const chars = [...normalizeMemoryText(text).toLowerCase().replace(/\s+/g, '')]
	const grams = new Map()
	if (chars.length < 2) {
		if (chars.length === 1) grams.set(chars[0], 1)
		return grams
	}
	for (let index = 0; index + 1 < chars.length; index += 1) {
		const gram = chars[index] + chars[index + 1]
		grams.set(gram, (grams.get(gram) ?? 0) + 1)
	}
	return grams
}

/**
 * 两段文本的相似度（0–1；字符 bigram 的 Dice 系数）。
 *
 * 用途只有一个：同角色同 kind 判重（≥{@link LEARNING_SIMILARITY_THRESHOLD} 视为重复）。
 * 完全同文 ⇒ 1；只差标点 / 空格 / 大小写 ⇒ 接近 1；语义相近但措辞不同则不保证（规则层不指望它）。
 */
export function textSimilarityOf(left, right) {
	const a = bigramsOf(left)
	const b = bigramsOf(right)
	if (a.size === 0 || b.size === 0) return 0
	let leftTotal = 0
	let rightTotal = 0
	let shared = 0
	for (const count of a.values()) leftTotal += count
	for (const [gram, count] of b) {
		rightTotal += count
		const inLeft = a.get(gram)
		if (inLeft !== undefined) shared += Math.min(inLeft, count)
	}
	return (2 * shared) / (leftTotal + rightTotal)
}

// ── 证据：命令 / 路径#行 / HD（必须带 task id） ──────────────────────────────

const INLINE_EVIDENCE_RES = [
	/((?:npm|pnpm|npx|yarn|bun|deno|node|git|rg|grep|find|make|pytest|python3?|go|cargo|bash|sh)\s+[^\n，。；;（(]{1,160})/,
	/((?:[\w.-]+\/)+[\w.-]+\.(?:js|mjs|cjs|md|json|css|html|ts|tsx|jsx|py|go|rs|yml|yaml|toml)#[A-Za-z0-9_.:-]+)/,
	/(HD-\d{3})/,
]

/** 文本里能当证据的片段（按出现顺序去重；没有给空数组）。 */
export function inlineEvidenceOf(text) {
	const value = String(text ?? '')
	const out = []
	for (const re of INLINE_EVIDENCE_RES) {
		const matched = re.exec(value)
		if (matched !== null && typeof matched[1] === 'string' && matched[1].trim() !== '' && !out.includes(matched[1].trim())) out.push(matched[1].trim())
	}
	return out
}

/**
 * 把一段原始证据归一成**能落记忆、且带 task id** 的 evidence（不合格给 null）。
 *
 * 规则（与 `activeAdmissionOf` 的 auto 门槛同源：只认命令 / `#锚点` / `HD-xxx`）：
 *   · 命令：`npm test 退出码 0` ⇒ `npm test 退出码 0（task-3）`（仍是 command）；
 *   · 锚点：`lib/x.js#L10` ⇒ `lib/x.js#L10（task-3）`（仍是 anchor）；
 *   · HD：`HD-051` ⇒ `HD-051#task-3`（锚点形态，既有分工里 `#` 就是「点得开的分节」）；
 *   · 其余（纯描述、无 `#` 的 docs 路径、工作区外绝对路径）⇒ null（不写，不编）。
 * @param raw - 原始证据片段。
 * @param taskId - 任务号（`task-<n>`）。
 * @param workspace - 工作区根（绝对路径转相对；可空）。
 * @returns 归一后的 evidence 或 null。
 */
export function learningEvidenceOf(raw, taskId, workspace = '') {
	const portable = portableEvidenceOf(workspace, raw)
	if (portable.ok !== true) return null
	let normalized = normalizeMemoryText(portable.evidence)
	if (normalized === '') return null
	const id = typeof taskId === 'string' ? taskId.trim() : ''
	const kind = evidenceKindOf(normalized)
	if (kind === 'command' || kind === 'anchor') {
		if (id !== '' && !normalized.includes(id)) normalized = `${normalized}（${id}）`
	} else if (kind === 'hd') {
		if (id !== '') normalized = `${normalized}#${id}`
	} else {
		return null
	}
	if (normalized.length > LEARNING_EVIDENCE_MAX) normalized = normalized.slice(0, LEARNING_EVIDENCE_MAX)
	return ['command', 'anchor', 'hd'].includes(evidenceKindOf(normalized)) ? normalized : null
}

// ── 检查点 / 复核 / QA 的读取 ────────────────────────────────────────────────

/** 结构化检查点的小节（`### 事实` / `### 决定` / `### 下一步` …）。 */
export function checkpointSectionsOf(text) {
	const sections = { facts: [], decisions: [], next: [], summary: '' }
	const names = new Map([
		['事实', 'facts'], ['facts', 'facts'],
		['决定', 'decisions'], ['决策', 'decisions'], ['decisions', 'decisions'],
		['下一步', 'next'], ['next', 'next'],
		['摘要', 'summary'], ['summary', 'summary'],
	])
	let current = null
	for (const line of String(text ?? '').split(/\r?\n/)) {
		const trimmed = line.trim()
		const heading = /^#{2,6}\s*(.+)$/.exec(trimmed)
		if (heading !== null) {
			current = names.get(heading[1].trim().toLowerCase()) ?? null
			continue
		}
		const summaryLine = /^[-*]\s*摘要[:：]\s*(.+)$/.exec(trimmed)
		if (summaryLine !== null) {
			sections.summary = `${sections.summary} ${summaryLine[1]}`.trim()
			continue
		}
		const bullet = /^[-*]\s+(.+)$/.exec(trimmed)
		if (bullet === null || current === null) continue
		if (bullet[1] === '（无）' || bullet[1] === '无') continue
		if (current === 'summary') sections.summary = `${sections.summary} ${bullet[1]}`.trim()
		else sections[current].push(bullet[1])
	}
	return sections
}

const PITFALL_HINT_RE = /打回|退回|不通过|阻断|返工|踩[过]?坑|坑|失败|错误|缺陷|回归|bug|regress|reject|failed|报错|必须改|要改|应改/i
const CONVENTION_HINT_RE = /约定|以后|一律|统一|只许|禁止|不得|不要|必须|应该|总是|始终|always|never|must|should/i
const REVIEW_HEADING_RE = /复核|评审|审查|review|打回|退回/i
const QA_HEADING_RE = /qa|验收|测试结果|验收记录/i
const CONCLUSION_HINT_RE = /打回|退回|不通过|建议|约定|必须|不得|禁止|统一|以后|验收/i

/** 一行是不是「复核 / QA」小节的标题（Markdown 标题 / 粗体 / `标签：` 三种写法）。 */
function noteHeadingOf(line) {
	const text = String(line ?? '').trim()
	if (text === '') return null
	let title = ''
	let rest = ''
	const md = /^#{1,6}\s+(.+)$/.exec(text)
	if (md !== null) title = md[1].trim()
	else {
		const bold = /^\*\*(.+?)\*\*\s*[:：]?\s*(.*)$/.exec(text)
		if (bold !== null) {
			title = bold[1].trim()
			rest = (bold[2] ?? '').trim()
		} else {
			const label = /^([^:：]{1,12})[:：]\s*(.*)$/.exec(text)
			if (label !== null) {
				title = label[1].trim()
				rest = (label[2] ?? '').trim()
			}
		}
	}
	if (title === '') return null
	const kind = REVIEW_HEADING_RE.test(title) ? 'review' : QA_HEADING_RE.test(title) ? 'qa' : null
	return { kind, title, rest }
}

/** 从一段描述里抽「复核意见 / QA 验收」小节（读不到给空表，不猜）。 */
export function noteSectionsOf(text) {
	const out = { review: [], qa: [] }
	const body = String(text ?? '').replace(/<!--[\s\S]*?-->/g, '')
	let current = null
	for (const line of body.split(/\r?\n/)) {
		const info = noteHeadingOf(line)
		if (info !== null) {
			current = info.kind
			if (info.kind !== null) {
				if (info.rest !== '') out[info.kind].push(flatOneLineOf(info.rest))
				// `**复核意见：打回**` 这种把结论写在标题里的写法：标题本身也算一条记录。
				if (CONCLUSION_HINT_RE.test(info.title)) out[info.kind].push(flatOneLineOf(info.title))
			}
			continue
		}
		if (current === null) continue
		const bullet = /^\s*(?:[-*]|\d+[.、)])\s+(.+)$/.exec(line) ?? /^\s*(.+)$/.exec(line)
		const content = flatOneLineOf(bullet?.[1] ?? '')
		if (content === '' || content === '（无）' || content === '无') continue
		out[current].push(content)
	}
	return out
}

/** 关联任务里点名了本任务、且带复核 / QA 结论的那些行（读不到就是空表）。 */
function relatedNotesOf(relatedTasks, taskId) {
	const review = []
	const qa = []
	if (!Array.isArray(relatedTasks) || taskId === '') return { review, qa }
	const token = new RegExp(`(^|[^A-Za-z0-9_-])${taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_-]|$)`)
	for (const row of relatedTasks) {
		if (row === null || typeof row !== 'object' || row.id === taskId) continue
		const text = `${row.subject ?? ''}\n${row.description ?? ''}`
		if (!token.test(text)) continue
		const notes = noteSectionsOf(text)
		review.push(...notes.review)
		qa.push(...notes.qa)
		const subject = flatOneLineOf(row.subject)
		if (subject !== '' && /打回|退回|不通过|建议|复核结论|验收结论/i.test(subject)) review.push(subject)
	}
	return { review, qa }
}

/** 显式证据归一（只压一行，**不套正文最短 12 字**：`npm test` / `HD-051` 都是合法证据）。 */
function evidenceInputsOf(value) {
	if (value === undefined || value === null) return []
	const raw = Array.isArray(value) ? value : [value]
	return raw.map((item) => flatOneLineOf(item, 200)).filter((text) => text !== '')
}

/** 一组文本行归一（去空 / 去「（无）」/ 压一行）。 */
function noteLinesOf(value) {
	if (value === undefined || value === null) return []
	const raw = Array.isArray(value) ? value : String(value).split(/\r?\n/)
	const out = []
	for (const item of raw) {
		const text = flatOneLineOf(item)
		if (text.length < LEARNING_TEXT_MIN || text === '（无）' || text === '无') continue
		out.push(text)
	}
	return out
}

/** 复核 / QA 一行 → 记忆 kind（复核默认 pitfall：打回与建议都是「下次别这样」）。 */
function noteKindOf(line, source) {
	if (PITFALL_HINT_RE.test(line)) return 'pitfall'
	if (CONVENTION_HINT_RE.test(line)) return 'convention'
	if (source === 'review') return 'pitfall'
	return null
}

/** 检查点 / 描述里的一行 → 记忆 kind（fallback 是「没命中特征时按什么类」）。 */
function lineKindOf(line, fallback) {
	if (PITFALL_HINT_RE.test(line)) return 'pitfall'
	if (CONVENTION_HINT_RE.test(line)) return 'convention'
	return fallback
}

// ── 蒸馏（纯规则，无 IO） ────────────────────────────────────────────────────

function candidateCollectorOf() {
	const list = []
	const push = (kind, rawText, evidenceHint = null) => {
		if (!LEARNING_KINDS.has(kind)) return
		const text = flatOneLineOf(rawText)
		if (text.length < LEARNING_TEXT_MIN) return
		const hash = memoryTextHash(text)
		for (const item of list) {
			if (item.hash === hash) return
			if (item.kind === kind && textSimilarityOf(item.text, text) >= LEARNING_SIMILARITY_THRESHOLD) return
		}
		list.push({ kind, text, evidenceHint: typeof evidenceHint === 'string' && evidenceHint !== '' ? evidenceHint : null, hash })
	}
	return { list, push }
}

/** 编号步骤（只认「步骤 / 流程 / 做法 / 操作 / 复现」标题下的那几行；别的编号列表不当流程）。 */
function numberedStepsOf(text) {
	const steps = []
	let inSteps = false
	for (const line of String(text ?? '').split(/\r?\n/)) {
		const trimmed = line.trim()
		const heading = /^#{1,6}\s+(.+)$/.exec(trimmed) ?? /^\*\*(.+?)\*\*\s*[:：]?$/.exec(trimmed)
		if (heading !== null) {
			inSteps = /步骤|流程|做法|操作|复现/.test(heading[1])
			continue
		}
		if (!inSteps) continue
		const numbered = /^\d+[.、)]\s+(.+)$/.exec(trimmed)
		if (numbered !== null) steps.push(flatOneLineOf(numbered[1], 160))
	}
	return steps
}

/** 把 2–5 条步骤拼成一条 workflow 正文（≤400 字；超了就少拼几步）。 */
function workflowTextOf(subject, steps) {
	const picked = steps.filter((step) => step !== '').slice(0, 5)
	if (picked.length < 2) return ''
	const head = subject === '' ? '稳定步骤：' : `完成「${flatOneLineOf(subject, 60)}」的稳定步骤：`
	let text = head
	for (let index = 0; index < picked.length; index += 1) {
		const next = `${text}${index === 0 ? '' : '；'}${index + 1}) ${picked[index]}`
		if (next.length > LEARNING_TEXT_MAX) break
		text = next
	}
	return text.includes('2)') ? text : ''
}

/**
 * 规则蒸馏（纯函数；IO 只有 `readTaskPackage` 的纯解析，不读盘）。
 *
 * @param input - `{taskId, subject, description, checkpoint?, reviewNotes?, qaNotes?, relatedTasks?, evidence?}`
 *   `checkpoint` 可给 `{text?, path?}`（内容由调用方读好；纯函数不碰磁盘）。
 * @param options - `{workspace}`（只用于把绝对检查点路径换成工作区相对路径）。
 * @returns `{candidates, evidencePool, warnings}`：candidates 已批内去重、截到上限。
 */
export function distillLearningCandidatesOf(input = {}, options = {}) {
	const warnings = []
	const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
	const subject = flatOneLineOf(input.subject, 120)
	const description = typeof input.description === 'string' ? input.description : ''
	const workspace = typeof options.workspace === 'string' ? options.workspace : ''
	const collector = candidateCollectorOf()
	// ── 检查点路径（evidence 锚点用；绝对转相对） ──
	let checkpointRel = ''
	const checkpoint = input.checkpoint !== null && typeof input.checkpoint === 'object' ? input.checkpoint : null
	if (checkpoint !== null && typeof checkpoint.path === 'string' && checkpoint.path !== '') {
		const portable = portableEvidenceOf(workspace, checkpoint.path)
		if (portable.ok === true) checkpointRel = String(portable.evidence).split('#')[0]
		else warnings.push(`检查点路径不能移植（${portable.reason}）：本次不拿它当证据。`)
	}
	const sectionEvidence = (section) => (checkpointRel === '' ? null : `${checkpointRel}#${section}`)
	// ── 证据池：显式证据 → 任务包 evidence → 描述里的命令 / 路径#行 ──
	const evidencePool = []
	const addPool = (raw) => {
		const evidence = learningEvidenceOf(raw, taskId, workspace)
		if (evidence !== null && !evidencePool.includes(evidence)) evidencePool.push(evidence)
	}
	for (const raw of evidenceInputsOf(input.evidence)) addPool(raw)
	const taskPackage = description === '' ? null : readTaskPackage(description)
	if (typeof taskPackage?.package?.evidence === 'string') addPool(taskPackage.package.evidence)
	for (const raw of inlineEvidenceOf(description)) addPool(raw)
	// ── 复核 / QA 记录（显式 → 本任务描述 → 关联任务；读到多少用多少） ──
	const descriptionNotes = description === '' ? { review: [], qa: [] } : noteSectionsOf(description)
	const relatedNotes = relatedNotesOf(input.relatedTasks, taskId)
	const reviewLines = [
		...noteLinesOf(input.reviewNotes),
		...descriptionNotes.review.map((line) => flatOneLineOf(line)),
		...relatedNotes.review.map((line) => flatOneLineOf(line)),
	]
	const qaLines = [
		...noteLinesOf(input.qaNotes),
		...descriptionNotes.qa.map((line) => flatOneLineOf(line)),
		...relatedNotes.qa.map((line) => flatOneLineOf(line)),
	]
	const seenNotes = []
	const pushNote = (kind, rawLine) => {
		const text = flatOneLineOf(rawLine)
		if (text === '') return
		// 同一段记录常出现「标题 + 小节首行」两份（或标题里带结论、正文里又说一遍）：包含关系只留短的那条。
		if (seenNotes.some((existing) => existing.includes(text) || text.includes(existing))) return
		seenNotes.push(text)
		collector.push(kind, text, inlineEvidenceOf(text)[0] ?? null)
	}
	for (const [source, lines] of [['review', reviewLines], ['qa', qaLines]]) {
		for (const line of lines) {
			const kind = noteKindOf(line, source)
			if (kind === null) continue
			pushNote(kind, line)
		}
	}
	// ── 检查点：事实 → fact（带约定 / 坑特征时改类）；决定 → convention / fact；下一步 ≥2 条 → workflow ──
	const checkpointText = checkpoint !== null && typeof checkpoint.text === 'string' ? checkpoint.text : ''
	if (checkpointText !== '') {
		const sections = checkpointSectionsOf(checkpointText)
		for (const line of sections.facts) collector.push(lineKindOf(line, 'fact'), line, sectionEvidence('facts'))
		for (const line of sections.decisions) collector.push(lineKindOf(line, 'fact'), line, sectionEvidence('decisions'))
		const workflow = workflowTextOf(subject, sections.next)
		if (workflow !== '') collector.push('workflow', workflow, sectionEvidence('next'))
	}
	// ── 任务描述：约定 / 事实结论标签；「步骤」标题下的编号列表 → workflow ──
	const labelRules = [
		{ re: /(?:^|[\n。；;])\s*(?:约定|统一约定)[:：]\s*([^\n]{12,200})/g, kind: 'convention' },
		{ re: /(?:^|[\n。；;])\s*(?:结论|已确认|事实结论|事实)[:：]\s*([^\n]{12,200})/g, kind: 'fact' },
	]
	for (const rule of labelRules) {
		for (const matched of description.matchAll(rule.re)) {
			collector.push(rule.kind, matched[1], inlineEvidenceOf(matched[1])[0] ?? null)
		}
	}
	const descriptionSteps = numberedStepsOf(description)
	const descriptionWorkflow = workflowTextOf(subject, descriptionSteps)
	if (descriptionWorkflow !== '') collector.push('workflow', descriptionWorkflow, inlineEvidenceOf(description)[0] ?? null)
	return { candidates: collector.list.slice(0, LEARNING_MAX_CANDIDATES), evidencePool, warnings }
}

// ── 去重（**跨 kind**：检查点自动提取与学习 pass 的分类规则本来就不一致） ──────────

/**
 * 在既有 active 条目里找「同文 / 相似度 ≥ 阈值」的第一条 —— **不按 kind 过滤**。
 *
 * 为什么必须跨 kind：同一份检查点会走两条路 —— `team_checkpoint` 写入时 `recordCheckpointActive`
 * 先自动提取（decisions → `decision`），收口后学习 pass 又蒸馏同一条（decisions → `fact` 等）。
 * 两套分类规则不同（`lib/memory-candidates.js` vs 本文件的 pitfall/convention 正则），只按同 kind
 * 判重会漏掉这种「文本/证据相同、kind 不同」的重复行，永久多占每 kind 名额并推高 4b 计数。
 * 判重只服务 `source=auto` 的自动候选；人工 / 协调者写入不受影响（它们本来就不会被这里写）。
 */
function duplicateEntryOf(entries, text) {
	const hash = memoryTextHash(text)
	for (const entry of entries) {
		if (entry === null || typeof entry !== 'object') continue
		if (memoryTextHash(entry.text) === hash) return { entry, similarity: 1 }
		const similarity = textSimilarityOf(text, entry.text)
		if (similarity >= LEARNING_SIMILARITY_THRESHOLD) return { entry, similarity }
	}
	return null
}

// ── 4b：能力候选（只写 docs/team/role-candidates/，不调用 define） ─────────────

/** 一条角色记忆里能读出来的 task 标签（写成 `task-<n>`；没有给空串）。 */
function taskTagOf(entry) {
	const tags = Array.isArray(entry?.tags) ? entry.tags : []
	return tags.find((tag) => /^task-\d+$/.test(tag)) ?? ''
}

/**
 * 4b 计数的「一条证据算哪个任务」：任务 tag → evidence 里的 task id → evidence 串本身。
 *
 * 为什么不能只数同 kind 条数：同一份检查点自动提取出来的多条（summary / decisions）都带同一个
 * task id，按条数会被当成「模式出现 ≥2 次」而生成候选；要求跨任务/跨证据才叫「重复出现的模式」。
 */
function patternKeyOf(entry) {
	const tag = taskTagOf(entry)
	if (tag !== '') return tag
	// 注意后缀边界不能把 `-` 算进去：检查点文件名是 `task-1--<tag>.md`（`task-1` 后面紧跟 `-`）。
	const fromEvidence = /(?:^|[^A-Za-z0-9])(task-\d+)(?=[^A-Za-z0-9]|$)/.exec(String(entry?.evidence ?? ''))
	if (fromEvidence !== null) return fromEvidence[1]
	return `ev:${String(entry?.evidence ?? entry?.id ?? '')}`
}

/** 一组条目的「不同任务/证据」个数。 */
function patternCountOf(entries) {
	const keys = new Set()
	for (const entry of entries) keys.add(patternKeyOf(entry))
	return keys.size
}

/** 建议的 define 参数（**只是建议**；四段没齐，define 会拒，缺的由复核者补齐）。 */
function suggestedDefineOf(role, kind, entries) {
	const texts = entries.slice(0, 5).map((entry) => flatOneLineOf(entry.text).replace(/`/g, ''))
	if (kind === 'pitfall') {
		return { tool: 'define', kind: 'role', mode: 'update', id: role, scope: 'workspace', boundaries: texts.map((text) => `不要：${text}`) }
	}
	return { tool: 'define', kind: 'role', mode: 'update', id: role, scope: 'workspace', checklist: texts.map((text) => (kind === 'workflow' ? `按步骤：${text}` : text)) }
}

/** 能力候选文件的一段（marker 放标题下面，幂等判据就是它）。 */
function roleCandidateBlockOf(role, kind, entries) {
	const key = `${role}:${kind}`
	const lines = [
		`## 能力候选 · ${kind}（累计 ${entries.length} 条 active 记忆）`,
		`<!-- ${ROLE_CANDIDATE_MARKER} key=${key} -->`,
		'',
		`- 角色：\`${role}\``,
		`- 模式：同角色同 kind（\`${kind}\`）已累计 **${entries.length}** 条 active 角色记忆，来自 **${patternCountOf(entries)}** 个不同任务/证据 —— 出现 ≥2 次，按设计 §四 4b 生成候选。`,
		'- 证据：',
	]
	for (const entry of entries) {
		const tag = taskTagOf(entry)
		lines.push(`  - \`${String(entry.id ?? '?')}\`（${kind}${tag === '' ? '' : `，${tag}`}；${flatOneLineOf(entry.evidence, 120).replace(/`/g, '')}）`)
	}
	lines.push(
		'- 建议 define 参数（**仅建议；本文件不调用 `define`**，晋升由协调者手动执行并走独立复核）：',
		'```json',
		JSON.stringify(suggestedDefineOf(role, kind, entries), null, 2),
		'```',
		'- 补齐：`define` 还要求 `positioning` / `deliverables` 等段 —— 由复核者按角色现状补齐后再执行。',
		'',
	)
	return lines.join('\n')
}

const ROLE_CANDIDATES_HEADER =
	'<!-- role-candidates:v1 · 由 lib/role-learning.js 在任务收口后按需追加；只写本目录，不改 ROLE.md / SKILL.md。 -->'

/**
 * 4b：同角色同 kind 累计 ≥2 条 active 条目、且来自 ≥2 个不同任务/证据 ⇒ 追加一段「能力候选」。
 * 幂等：同一个 `role:kind` marker 只写一次。失败只 warning（不抛、不挡收口、不自动 define）。
 * @returns `{file, generated, skipped, warnings}`
 */
async function writeRoleCandidatesOf(workspace, role, entries) {
	const warnings = []
	const generated = []
	const skipped = []
	const byKind = new Map()
	for (const entry of entries) {
		if (entry === null || typeof entry !== 'object' || !LEARNING_KINDS.has(entry.kind)) continue
		if (!byKind.has(entry.kind)) byKind.set(entry.kind, [])
		byKind.get(entry.kind).push(entry)
	}
	// ≥2 条 **且** 至少来自 2 个不同任务/证据（同 task 自动提取的多条不算「模式重复」）。
	const patterns = [...byKind.entries()].filter(([, list]) => list.length >= 2 && patternCountOf(list) >= 2).sort(([left], [right]) => left.localeCompare(right))
	const file = join(workspace, ROLE_CANDIDATES_DIR, `${role}.md`)
	if (patterns.length === 0) return { file, generated, skipped, warnings }
	let existing = ''
	try {
		existing = await readFile(file, 'utf8')
	} catch (error) {
		if (error !== null && typeof error === 'object' && error.code === 'ENOENT') existing = ''
		else {
			warnings.push(`能力候选文件读不到（${failureReason(error)}）：本次不写（不影响角色记忆）。`)
			return { file, generated, skipped, warnings }
		}
	}
	const blocks = []
	for (const [kind, list] of patterns) {
		const key = `${role}:${kind}`
		if (existing.includes(`${ROLE_CANDIDATE_MARKER} key=${key}`)) {
			skipped.push(key)
			continue
		}
		blocks.push(roleCandidateBlockOf(role, kind, list))
		generated.push(key)
	}
	if (blocks.length === 0) return { file, generated, skipped, warnings }
	const addition = (existing === '' ? `${ROLE_CANDIDATES_HEADER}\n\n# 角色能力候选 · ${role}\n\n` : existing.endsWith('\n\n') ? '' : '\n') + blocks.join('\n')
	try {
		await mkdir(dirname(file), { recursive: true })
		await appendFile(file, addition, 'utf8')
	} catch (error) {
		warnings.push(`能力候选写入失败（${failureReason(error)}）：4b 候选本次没落盘（不影响角色记忆）。`)
		return { file, generated: [], skipped, warnings }
	}
	return { file, generated, skipped, warnings }
}

// ── 入口：一次收口的学习 pass ────────────────────────────────────────────────

/** 角色 id 归一（显式传入优先；读不到给空串，由调用方说原因）。 */
function roleIdOf(value) {
	return typeof value === 'string' ? value.trim() : ''
}

/**
 * 把收口上下文里的检查点读成 `{text, path}`（读不到给 warning，不抛）。
 * `checkpoint` 形状：`{present?, path?, text?, reason?}`（`board_task complete` 给的就是
 * `checkpointStateOf` 的回执；测试可直接给 `text`）。
 */
async function checkpointInputOf(ctx, exec, checkpoint, warnings) {
	if (checkpoint === undefined || checkpoint === null) return null
	if (typeof checkpoint === 'string') return { text: checkpoint, path: '' }
	if (typeof checkpoint !== 'object') return null
	const path = typeof checkpoint.path === 'string' ? checkpoint.path : ''
	if (typeof checkpoint.text === 'string' && checkpoint.text !== '') return { text: checkpoint.text, path }
	if (path === '' || checkpoint.present === false) return { text: '', path }
	try {
		const snapshot = await readTextSnapshot(ctx, path, exec)
		if (snapshot.kind !== 'present') return { text: '', path }
		return { text: snapshot.text, path }
	} catch (error) {
		warnings.push(`检查点读不到（${failureReason(error)}）：本次学习不读检查点内容（不猜）。`)
		return { text: '', path }
	}
}

/**
 * 一次学习 pass：蒸馏 → 验证（证据 / validateMemoryEntry / 准入 / 跨 kind 相似度去重）→ 写角色记忆 → 4b 候选。
 *
 * **永不抛**：失败进 `warnings`，返回 `ok:false`；调用方拿它只当告警。
 * **可中止**：调用方给 `options.deadline`（毫秒时间戳）时，过了这个点**不再写任何文件**
 * （收口那侧 2s 超时后回执已返回，后台这一次也不能再写角色记忆）。
 * @param ctx - 宿主 ctx（`fs` 读写走它）。
 * @param exec - 调用方（取工作区根）。
 * @param input - `{taskId, subject, description, checkpoint?, reviewNotes?, qaNotes?, relatedTasks?, evidence?, role?}`
 * @param options - `{role, now, dshHome, deadline}`：`role` 是已解析好的角色 id（**显式传入优先**；
 *   读不到给空串 ⇒ skipped 并说明原因，不猜）；`deadline` 是毫秒时间戳（可空，超时后不再写）。
 * @returns `{ok, role, candidates, written, skipped, warnings, roleCandidates, counts, timedOut}`
 */
export async function learnFromCompletion(ctx, exec, input = {}, options = {}) {
	const now = Number.isFinite(options.now) ? options.now : Date.now()
	const deadline = Number.isFinite(options.deadline) ? options.deadline : Number.POSITIVE_INFINITY
	const expired = () => Date.now() > deadline
	const warnings = []
	const skipped = []
	const candidates = []
	const written = []
	const timedOutWarning = `学习 pass 超过 ${LEARNING_PASS_TIMEOUT_MS}ms 未完成：超时后不再写角色记忆（收口不受影响）。`
	let role = roleIdOf(options.role !== undefined ? options.role : input.role)
	let timedOut = false
	const receipt = (ok) => ({ ok, role, candidates, written, skipped, warnings, roleCandidates: null, counts: { candidates: candidates.length, written: written.length, skipped: skipped.length }, timedOut })
	try {
		const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
		if (expired()) {
			timedOut = true
			warnings.push(timedOutWarning)
			skipped.push({ reason: '超时：学习 pass 已过 deadline，本次不写角色记忆。' })
			return receipt(false)
		}
		if (!TASK_ID_RE.test(taskId)) {
			skipped.push({ reason: `taskId 形状不对（要 task-<n>，收到 ${JSON.stringify(input.taskId ?? '')}）：本次不学习。` })
			return receipt(true)
		}
		// 角色读不到 ⇒ skipped（这是「不猜」的硬线；不写任何文件）。
		if (role === '') {
			const owner = typeof input.ownerName === 'string' && input.ownerName !== '' ? input.ownerName : '（空）'
			skipped.push({ reason: `角色读不到：任务 owner ${owner} 读不出角色 id（成员名须形如 <role>-<n>，或调用方显式给 role）；不猜，本次不写角色记忆。` })
			return receipt(true)
		}
		const roleFindings = roleIdFindings(role)
		if (roleFindings.length > 0) {
			skipped.push({ reason: `角色 id 不合法：${roleFindings.join('；')}` })
			return receipt(true)
		}
		const workspace = workspaceRootOf(exec)
		const dshHome = typeof options.dshHome === 'string' && options.dshHome !== '' ? options.dshHome : undefined
		// 检查点内容（读不到只 warning，不猜）。
		const checkpoint = await checkpointInputOf(ctx, exec, input.checkpoint, warnings)
		// 配置（准入分 / 每 kind 上限沿用既有那一份；读坏只 warning 回落默认）。
		const configRead = await readMemoryConfigOf(ctx, workspace, exec)
		warnings.push(...configRead.warnings)
		const config = configRead.config
		// 角色记忆文件（写之前读：坏行不带着病文件继续写，与 appendMemoryEntry 同一口径）。
		const roots = memoryRootsOf(workspace, dshHome === undefined ? {} : { dshHome })
		const filePath = memoryFilePath(roots, 'role', role)
		let file
		try {
			file = await readMemoryFile(ctx, filePath, exec)
		} catch (error) {
			warnings.push(`角色记忆读不到（${failureReason(error)}）：本次不写（收口不受影响）。`)
			return receipt(false)
		}
		if (file.errors.length > 0) {
			warnings.push(`角色记忆文件有 ${file.errors.length} 行读不懂（${filePath}）：本次不写，先修复再学（不带着病文件继续写）。`)
			return receipt(true)
		}
		// 蒸馏（纯规则）。
		const distilled = distillLearningCandidatesOf({ ...input, checkpoint }, { workspace })
		warnings.push(...distilled.warnings)
		candidates.push(...distilled.candidates)
		const established = file.entries.slice()
		const evicted = new Set()
		for (const candidate of candidates) {
			// 超时后**不再写**（回执已返回，后台这一次也不许继续落盘）。
			if (expired()) {
				timedOut = true
				warnings.push(timedOutWarning)
				skipped.push({ kind: candidate.kind, text: candidate.text, reason: '超时：本条及后续不再写。' })
				break
			}
			let evidence = learningEvidenceOf(candidate.evidenceHint, taskId, workspace)
			if (evidence === null) evidence = distilled.evidencePool.length > 0 ? distilled.evidencePool[0] : null
			if (evidence === null) {
				skipped.push({ kind: candidate.kind, text: candidate.text, reason: '缺证据（要命令 / 路径#行 / HD-xxx，且带 task id）：不写。' })
				continue
			}
			let entry
			try {
				entry = validateMemoryEntry({
					kind: candidate.kind,
					text: candidate.text,
					evidence,
					confidence: 'medium',
					tags: [...new Set([candidate.kind, 'auto-learning', taskId])],
					source: 'auto',
					at: new Date(now).toISOString(),
				})
			} catch (error) {
				skipped.push({ kind: candidate.kind, text: candidate.text, reason: `validateMemoryEntry 拒绝：${failureReason(error)}` })
				continue
			}
			const admission = activeAdmissionOf(entry, { now, minScore: config.activeScoreMin })
			if (admission.ok !== true) {
				skipped.push({ kind: candidate.kind, text: candidate.text, reason: `准入没过：${admission.reasons.join('；')}`, score: admission.score })
				continue
			}
			const duplicated = duplicateEntryOf(established, entry.text)
			if (duplicated !== null) {
				skipped.push({
					kind: candidate.kind,
					text: candidate.text,
					reason: `duplicate：与既有 ${duplicated.entry.id}（kind=${duplicated.entry.kind}）文本相似度 ${duplicated.similarity.toFixed(2)} ≥ ${LEARNING_SIMILARITY_THRESHOLD}（跨 kind 判重；同 task id + 文本 hash 幂等）。`,
				})
				continue
			}
			try {
				const result = await appendMemoryEntry(ctx, workspace, entry, {
					scope: 'role',
					role,
					exec,
					...(dshHome === undefined ? {} : { dshHome }),
					now,
					perKindCap: config.perKindCap,
					scoreOf: activeScoreOfAt,
				})
				written.push({ id: result.entry.id, kind: result.entry.kind, role, text: entry.text, evidence: entry.evidence, tags: entry.tags })
				established.push(result.entry)
				for (const id of result.evicted ?? []) evicted.add(id)
				if ((result.evictedWarnings ?? []).length > 0) warnings.push(...result.evictedWarnings)
			} catch (error) {
				skipped.push({ kind: candidate.kind, text: candidate.text, reason: `写入失败：${failureReason(error)}` })
			}
		}
		// 4b：按**写后**的 active 集合看模式（同 kind ≥2 条且跨 ≥2 个任务/证据 ⇒ 候选；幂等 marker）。
		// 超时后同样不写候选文件。
		const activeEntries = established.filter((entry) => !evicted.has(entry?.id))
		let roleCandidates = null
		if (expired()) {
			timedOut = true
			warnings.push(timedOutWarning)
		} else {
			try {
				roleCandidates = await writeRoleCandidatesOf(workspace, role, activeEntries)
				warnings.push(...roleCandidates.warnings)
			} catch (error) {
				warnings.push(`4b 能力候选没跑完（${failureReason(error)}）：不影响角色记忆。`)
			}
		}
		if (candidates.length === 0 && skipped.length === 0) skipped.push({ reason: '无可蒸馏的可复用经验（复核 / 检查点 / 步骤都没给出候选）。' })
		if (timedOut) return { ok: false, role, candidates, written, skipped, warnings, roleCandidates, counts: { candidates: candidates.length, written: written.length, skipped: skipped.length }, timedOut }
		return { ok: true, role, candidates, written, skipped, warnings, roleCandidates, counts: { candidates: candidates.length, written: written.length, skipped: skipped.length }, timedOut }
	} catch (error) {
		warnings.push(`学习 pass 失败（${failureReason(error)}）：收口不受影响，本次不写角色记忆。`)
		return receipt(false)
	}
}

/**
 * 学习 pass 的**回执压缩**（`board_task complete` 回执里的 `learning` 一格；不塞大段正文）。
 * @param pass - {@link learnFromCompletion} 的返回。
 */
export function learningReceiptOf(pass) {
	if (pass === null || typeof pass !== 'object') return { ok: false, warnings: ['学习 pass 没有返回结果。'] }
	if (pass.ok !== true) return { ok: false, role: pass.role ?? '', ...(pass.timedOut === true ? { timedOut: true } : {}), warnings: Array.isArray(pass.warnings) ? pass.warnings : [] }
	return {
		ok: true,
		role: pass.role ?? '',
		candidates: Array.isArray(pass.candidates) ? pass.candidates.length : 0,
		written: Array.isArray(pass.written) ? pass.written.map((item) => ({ id: item.id, kind: item.kind })) : [],
		skipped: Array.isArray(pass.skipped)
			? pass.skipped.map((item) => ({ ...(item.kind === undefined ? {} : { kind: item.kind }), reason: String(item.reason ?? '') }))
			: [],
		...(pass.roleCandidates === null || pass.roleCandidates === undefined ? {} : { roleCandidates: { file: pass.roleCandidates.file ?? '', generated: pass.roleCandidates.generated ?? [] } }),
		...(Array.isArray(pass.warnings) && pass.warnings.length > 0 ? { warnings: pass.warnings } : {}),
	}
}
