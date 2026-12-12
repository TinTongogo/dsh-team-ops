/**
 * **任务包 v1**：`description` 里内嵌 `<!-- team-task:v1 {json} -->` 块的解析与校验。
 *
 * 为什么是内嵌块（报告 §4 的结论）：原生任务板的 `description` 就是唯一账 —— 另立 `.ops/tasks/`
 * 这类 sidecar 会重演"两本账"，而宿主目前没有自定义任务字段。所以任务包**长在同一段文字里**，
 * 带上版本标记即可解析、校验与回放，同时不动宿主的任务字段。
 *
 * 三层，按需取：
 *   · `parseTaskPackage` —— 只做语法：找块、限 2KB、`JSON.parse`；
 *   · `validateTaskPackage` —— 只做字段形状：必填 4 项 + 推荐项；
 *   · `readTaskPackage` —— 两者合起来（`packageMissing` 的唯一判据，回执与度量都用它）。
 *
 * **写法约定（多块口径，task-21）**：一节任务说明里只放一个真块，且**真块放 description 末尾**。
 * 正文里引用块写法（示例）不会被当成真块；确实出现多个块时取**最后一个可解析的**并给 warning。
 *
 * 边界：纯函数，不碰文件系统、不读宿主；坏块只回可读原因、**从不抛** —— 任务不丢。
 */
import { SECRET_RE } from './memory-store.js'
import { roleIdFindings } from './roster.js'

/** 版本由标记承载：块里的 JSON 不再重复写一个 `version` 字段。 */
export const TASK_PACKAGE_MARKER = 'team-task:v1'
/** 块上限 2KB（只算标记与 `-->` 之间的 JSON 正文）：超了拒写，回执说清超了多少。 */
export const TASK_PACKAGE_MAX_BYTES = 2048
/** 宿主对单条任务 `description` 的上限（超过原生会拒，这里提前给可读原因）。 */
export const TASK_PACKAGE_DESCRIPTION_MAX = 16384
/** 优先级取值（排序与派活用；不写就报缺格）。 */
export const TASK_PACKAGE_PRIORITIES = ['P0', 'P1', 'P2', 'P3']
/** 产物形态取值（`none` 表示这条任务不落产物）。 */
export const TASK_PACKAGE_FORMS = ['code', 'doc', 'design', 'decision', 'test', 'data', 'report', 'none']
/** v1 认识的字段（推荐项也在内；块里多出来的字段只告警、不拦）。 */
export const TASK_PACKAGE_FIELDS = ['priority', 'acceptance', 'artifact', 'evidence', 'review', 'origin', 'due', 'needs']

/**
 * **原生已经拥有的字段**：不许再写进块（同一事实两处写 = 两本账）。
 * `blockedBy` / `writeScopes` 用原生参数字段，不在这里重复。
 */
const NATIVE_OWNED_FIELDS = ['id', 'subject', 'status', 'owner', 'blockedBy', 'writeScopes', 'revision']
const COMMENT_OPEN = '<!--'
const COMMENT_CLOSE = '-->'
/** 只写这些不算 evidence（就是要挡住"静默通过"）。 */
const EMPTY_EVIDENCE = new Set(['已完成', '完成', 'done'])
/** 日期形状：**严格日历**再校验一遍（`2026-02-31` 会被 `Date.parse` 滚动进位成 3 月，不能当有效日期）。 */
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/
/**
 * 严格日历校验：反解出年月日再由 `Date.UTC` 回比。
 * 为什么不能用 `Date.parse` / `new Date(due + 'T00:00:00Z')`：坏日期会被 JS 滚动进位
 * （`2026-02-29` → 3 月 1 日、`2026-04-31` → 5 月 1 日），于是"不存在"被当成"合法"。
 */
function isCalendarDateOf(text) {
	const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
	if (matched === null) return false
	const year = Number.parseInt(matched[1], 10)
	const month = Number.parseInt(matched[2], 10)
	const day = Number.parseInt(matched[3], 10)
	const date = new Date(Date.UTC(year, month - 1, day))
	return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** 一段坏块的可读原因：同一句话既进 `errors`（写之前拦）也进 `warnings`（读到坏块时看得见）。 */
function broken(reason, bytes = 0) {
	return { present: true, parsed: false, package: null, bytes, errors: [reason], warnings: [reason] }
}

/**
 * 解析**一个**标记位置：认块的三条形状判据（标记前是 `<!--`、后面有 `-->`、中间能解析成 JSON 对象）。
 * 拆出来是为了"跳过坏块继续找"—— 说明里先举一个坏例子时，不能让后面的真块被压掉。
 * @returns `{ ok:true, value, bytes, closeAt }` 或 `{ ok:false, reason, bytes }`。
 */
function parseCandidateAt(text, markerAt) {
	const openAt = text.lastIndexOf(COMMENT_OPEN, markerAt)
	const wrapped = openAt !== -1 && text.slice(openAt + COMMENT_OPEN.length, markerAt).trim() === ''
	if (!wrapped) return { ok: false, reason: '任务包标记 `team-task:v1` 不在 `<!-- ... -->` 注释块里：形状应为 `<!-- team-task:v1 {json} -->`（这段没有被当成任务包）', bytes: 0 }
	const closeAt = text.indexOf(COMMENT_CLOSE, markerAt + TASK_PACKAGE_MARKER.length)
	if (closeAt === -1) return { ok: false, reason: '任务包块没有闭合的 `-->`：这段按缺失计（任务不丢），补齐后再 edit', bytes: 0 }
	const body = text.slice(markerAt + TASK_PACKAGE_MARKER.length, closeAt).trim()
	const bytes = Buffer.byteLength(body, 'utf8')
	if (body === '') return { ok: false, reason: '任务包块是空的：`<!-- team-task:v1 {json} -->` 中间要放 JSON 对象', bytes }
	if (bytes > TASK_PACKAGE_MAX_BYTES) {
		return { ok: false, reason: `任务包 JSON ${bytes} 字节，超过 2KB 上限（${TASK_PACKAGE_MAX_BYTES} 字节）：拆掉冗余，只留字段`, bytes }
	}
	let value
	try {
		value = JSON.parse(body)
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { ok: false, reason: `任务包 JSON 解析失败：${message}（原文仍留在 description 里、任务不丢；改好后用 edit 补块）`, bytes }
	}
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		const shape = Array.isArray(value) ? '数组' : value === null ? 'null' : typeof value
		return { ok: false, reason: `任务包 JSON 必须是对象（\`{...}\`），收到的是${shape}`, bytes }
	}
	return { ok: true, value, bytes, closeAt }
}

/**
 * 解析 `<!-- team-task:v1 {json} -->` 块（单行 / 多行都认；JSON 里的嵌套对象走 `JSON.parse`）。
 *
 * 认块的三条形状判据：标记前是 `<!--`（只隔空白）、后面有 `-->`、中间是能解析的 JSON 对象。
 * 任一不满足只是**这段包不可用**（`parsed: false` + 可读原因），原文照样留在 description 里。
 *
 * **多块口径（task-21）：取最后一个可解析块**。卡面惯例是**真块放 description 末尾** ——
 * 正文里引用的示例块（哪怕恰好是合法 JSON）不该压掉真块；坏块跳过，继续往前/往后找。
 * 多于一个块时给 warning（不静默）；全是坏块时回**文档顺序第一个**坏块的原因（行为与 v1.1 一致）。
 * @param description - 原生任务的 description（任何值都接受，非字符串按空串处理）。
 * @returns `{ present, parsed, package, bytes, errors, warnings }`。
 */
export function parseTaskPackage(description) {
	const text = typeof description === 'string' ? description : ''
	const base = { present: false, parsed: false, package: null, bytes: 0, errors: [], warnings: [] }
	// 先收集**所有**标记位置，再逐个解析：这样才拿得到"最后一个可解析的"。
	const positions = []
	let cursor = 0
	while (true) {
		const markerAt = text.indexOf(TASK_PACKAGE_MARKER, cursor)
		if (markerAt === -1) break
		positions.push(markerAt)
		cursor = markerAt + TASK_PACKAGE_MARKER.length
	}
	if (positions.length === 0) return base
	const candidates = positions.map((markerAt) => parseCandidateAt(text, markerAt))
	// **从后往前**取第一个（= 文档里最后一个）能解析的块；正文里的示例块不压真块。
	let chosenIndex = -1
	for (let index = candidates.length - 1; index >= 0; index -= 1) {
		if (candidates[index].ok === true) {
			chosenIndex = index
			break
		}
	}
	if (chosenIndex === -1) {
		// 全是坏块：回**文档顺序第一个**原因（与 v1.1 的行为一致，不静默改口）。
		return broken(candidates[0].reason, candidates[0].bytes)
	}
	const warnings = []
	if (candidates.length > 1) {
		const parseable = candidates.filter((candidate) => candidate.ok === true).length
		warnings.push(
			parseable > 1
				? 'description 里有多个可解析的任务包块：只认最后一个（真块放 description 末尾），其余按普通文字忽略'
				: 'description 里有多个任务包块标记：只认最后一个可解析的（真块放 description 末尾），其余按普通文字忽略',
		)
	}
	return { present: true, parsed: true, package: candidates[chosenIndex].value, bytes: candidates[chosenIndex].bytes, errors: [], warnings }
}

/** 敏感信息命中的统一文案（**不回显原值**：回执落盘后可能被复制，原值一旦回显就等于又泄露一次）。 */
function secretFindingOf(field) {
	return `检测到疑似密钥/私钥（${field}）：拒绝写入任务包；回执不回显原值，请删掉凭据后再登记。`
}

/**
 * 校验任务包的字段形状（报告 §4.2 是字段的唯一口径）。
 *
 * 必填 4 项：`priority` / `acceptance` / `artifact{form,paths}` / `evidence`；
 * 推荐项：`review`（角色 id 或 `none`）/ `origin` / `due` / `needs`。原生字段写进块算**错**
 * （同一事实两处写会分叉），v1 之外的字段只告警。
 * **v1.1**：`acceptance` / `evidence` / `origin` / `needs` 过与记忆写入同一份 `SECRET_RE`；
 * 命中即拒写（`ok:false`），文案只点字段、不回显原值。
 * @param value - `parseTaskPackage` 解出来的 JSON 值。
 * @returns `{ ok, errors, warnings }`：`ok` 为 false 时调用方**不许写盘**。
 */
export function validateTaskPackage(value) {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return { ok: false, errors: ['任务包必须是一个 JSON 对象'], warnings: [] }
	}
	const errors = []
	const warnings = []
	for (const key of Object.keys(value)) {
		if (NATIVE_OWNED_FIELDS.includes(key)) errors.push(`任务包不许写原生字段 ${key}（原生字段由原生拥有，不重复写进块）`)
		else if (!TASK_PACKAGE_FIELDS.includes(key)) warnings.push(`任务包里有 v1 没有的字段 ${key}（已忽略）`)
	}
	if (value.priority === undefined) errors.push(`缺必填 priority（${TASK_PACKAGE_PRIORITIES.join(' / ')}）`)
	else if (typeof value.priority !== 'string' || !TASK_PACKAGE_PRIORITIES.includes(value.priority)) {
		errors.push(`priority 只认 ${TASK_PACKAGE_PRIORITIES.join(' / ')}（收到 ${JSON.stringify(value.priority)}）`)
	}
	const acceptance = value.acceptance
	if (acceptance === undefined) errors.push('缺必填 acceptance（1–5 条可独立核验的字符串）')
	else if (!Array.isArray(acceptance)) errors.push('acceptance 必须是字符串数组（1–5 条）')
	else if (acceptance.length < 1 || acceptance.length > 5) errors.push(`acceptance 要 1–5 条（收到 ${acceptance.length} 条）`)
	else {
		acceptance.forEach((item, index) => {
			if (typeof item !== 'string' || item.trim() === '') errors.push(`acceptance[${index}] 必须是非空字符串`)
		})
		// v1.1 安全口径：自由文本字段过与记忆写入同一份 `SECRET_RE`（命中拒写，文案不回显原值）。
		if (acceptance.some((item) => typeof item === 'string' && SECRET_RE.test(item))) errors.push(secretFindingOf('acceptance'))
	}
	const artifact = value.artifact
	if (artifact === undefined) errors.push('缺必填 artifact（`{ form, paths }`）')
	else if (artifact === null || typeof artifact !== 'object' || Array.isArray(artifact)) errors.push('artifact 必须是对象 `{ form, paths }`')
	else {
		if (artifact.form === undefined) errors.push(`artifact.form 必填（${TASK_PACKAGE_FORMS.join(' / ')}）`)
		else if (typeof artifact.form !== 'string' || !TASK_PACKAGE_FORMS.includes(artifact.form)) {
			errors.push(`artifact.form 只认 ${TASK_PACKAGE_FORMS.join(' / ')}（收到 ${JSON.stringify(artifact.form)}）`)
		}
		if (artifact.paths === undefined) errors.push('artifact.paths 必填（工作区相对路径数组；form 为 none 时可为空）')
		else if (!Array.isArray(artifact.paths)) errors.push('artifact.paths 必须是工作区相对路径数组')
		else if (artifact.form !== 'none' && artifact.paths.length === 0) errors.push('artifact.form 不是 none 时 artifact.paths 不能为空（产物要有落点）')
		else {
			artifact.paths.forEach((item, index) => {
				if (typeof item !== 'string') errors.push(`artifact.paths[${index}] 必须是字符串`)
				else errors.push(...pathFindingsOf(item, index))
			})
		}
	}
	const evidence = value.evidence
	if (evidence === undefined) errors.push('缺必填 evidence（命令 + 退出码 / `路径#节` / URL；不能只写"已完成"）')
	else if (typeof evidence !== 'string' || evidence.trim() === '') errors.push('evidence 必须是非空字符串（收口时用它核验收）')
	else if (EMPTY_EVIDENCE.has(evidence.trim().toLowerCase())) errors.push('evidence 不能只写"已完成"：要给命令 + 退出码、`路径#节` 或 URL')
	if (typeof evidence === 'string' && SECRET_RE.test(evidence)) errors.push(secretFindingOf('evidence'))
	const review = value.review
	if (review !== undefined) {
		if (typeof review !== 'string' || review.trim() === '') errors.push('review 必须是角色 id 或 none（写了就要求独立复核）')
		else if (review.trim().toLowerCase() !== 'none') {
			const findings = roleIdFindings(review.trim())
			if (findings.length > 0) errors.push(`review 必须是角色 id 或 none：${findings.join('；')}`)
		}
	}
	if (value.origin !== undefined && (typeof value.origin !== 'string' || value.origin.trim() === '')) {
		errors.push('origin 必须是非空字符串（HD-xxx / 任务号 / URL / 人指令摘要）')
	}
	if (typeof value.origin === 'string' && SECRET_RE.test(value.origin)) errors.push(secretFindingOf('origin'))
	if (value.due !== undefined) {
		if (typeof value.due !== 'string' || !DATE_SHAPE.test(value.due)) errors.push(`due 必须是 YYYY-MM-DD（收到 ${JSON.stringify(value.due)}）`)
		else if (!isCalendarDateOf(value.due)) errors.push(`due 不是有效日历日期（不存在的那一天不许用）：${value.due}`)
	}
	const needs = value.needs
	if (needs !== undefined) {
		if (!Array.isArray(needs)) errors.push('needs 必须是字符串数组（非任务前置；任务依赖仍用原生 blocked_by_tasks）')
		else {
			needs.forEach((item, index) => {
				if (typeof item !== 'string' || item.trim() === '') errors.push(`needs[${index}] 必须是非空字符串`)
			})
			if (needs.some((item) => typeof item === 'string' && SECRET_RE.test(item))) errors.push(secretFindingOf('needs'))
		}
	}
	return { ok: errors.length === 0, errors, warnings }
}

/**
 * 一条路径的落点判据：**工作区相对**、不许绝对路径、不许 `..` 越界。
 * @param raw - `artifact.paths` 里的一项。
 * @param index - 下标（只为把原因说得可定位）。
 * @returns 空数组即合法。
 */
function pathFindingsOf(raw, index) {
	const path = raw.trim()
	const label = `artifact.paths[${index}]`
	if (path === '') return [`${label} 是空串（落点要具体到文件或目录）`]
	if (path.startsWith('/') || path.startsWith('~') || /^[A-Za-z]:[\\/]/.test(path)) {
		return [`${label} 必须是工作区相对路径，收到绝对路径 ${JSON.stringify(raw)}`]
	}
	const segments = path.split(/[\\/]+/)
	if (segments.includes('..')) return [`${label} 含 ..（会越出工作区）：${JSON.stringify(raw)}`]
	return []
}

/**
 * 读一条任务的**完整任务包结论**：没块、坏 JSON、形状不合，都算 `packageMissing: true`
 * （任务本身不丢、不拒；`errors` / `warnings` 给可读原因）。
 * 这是回执与面板协作读数的**同一处判据** —— 两边各推一遍就会各说各话。
 * @param description - 原生任务的 description。
 * @returns `{ present, parsed, ok, package, packageMissing, bytes, errors, warnings }`。
 */
export function readTaskPackage(description) {
	const parsed = parseTaskPackage(description)
	if (parsed.parsed !== true) {
		return { present: parsed.present, parsed: false, ok: false, package: null, packageMissing: true, bytes: parsed.bytes, errors: parsed.errors, warnings: parsed.warnings }
	}
	const checked = validateTaskPackage(parsed.package)
	const errors = [...parsed.errors, ...checked.errors]
	const warnings = [...parsed.warnings, ...checked.warnings]
	return {
		present: true,
		parsed: true,
		ok: errors.length === 0,
		package: parsed.package,
		packageMissing: errors.length > 0,
		bytes: parsed.bytes,
		errors,
		warnings,
	}
}
