/**
 * 项目记忆 / 角色经验 / 用户级记忆的存储层。
 *
 * 真源是 Markdown：一行一条，v2 字段 9 段
 *   `id · kind · at · confidence · tags · evidence · source · supersedes · text`
 * 最后一段整体是正文，所以正文里允许出现 ` · `。兼容读旧 11 段（仅 status=active）。
 * 索引 / 候选是派生；条目分与成熟度是纯规则派生。
 * **人评那一套已删**：历史 `.ops/memory/ratings.json` 只留文件，不接代码（复核 A2）。
 *
 * 这里只做「条目格式 / 路径 / 准入 / 读写 / 成熟度」；工具面、注入与自动提取分别在 memory-tool / memory-digest / memory-candidates。
 * 读失败与「没有记忆」严格分开：文件在而读不出来、某行解析失败，都如实回报，不降级成空表。
 */
import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { commitText, readTextSnapshot, transact, CasConflictError, LedgerReadError } from './ledger-store.js'
import { roleIdFindings } from './roster.js'
import { activeScoreOfAt } from './memory-score.js'

export const MEMORY_KINDS = ['fact', 'decision', 'pitfall', 'convention', 'workflow']
export const MEMORY_CONFIDENCES = ['high', 'medium', 'low']
/** v2：只有 active（内部仍带 status='active' 兼容旧调用方；序列化不写这一格）。 */
export const MEMORY_STATUSES = ['active']
/** v2 桶上限（每 scope/role/kind 只留 5 条；S3 可读 config.json 覆盖 perKindCap）。 */
export const PER_KIND_CAP_DEFAULT = 5
export const MEMORY_SCOPES = ['project', 'role', 'user']
export const MEMORY_ID_RE = /^M-[0-9a-f]{8}$/
/** 源标记：member:<lower-kebab>；用字符逐位判，避免再写一份 id 正则。 */
function isLowerKebab(text) {
	if (typeof text !== 'string' || text.length === 0) return false
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index)
		const lower = code >= 97 && code <= 122
		const digit = code >= 48 && code <= 57
		const dash = code === 45
		if (!lower && !digit && !dash) return false
		if (index === 0 && !lower) return false
		if (index > 0 && dash && text.charCodeAt(index - 1) === 45) return false
	}
	return text.charCodeAt(text.length - 1) !== 45
}
function isMemorySource(text) {
	if (text === 'human' || text === 'lead' || text === 'auto') return true
	return text.startsWith('member:') && isLowerKebab(text.slice(7))
}
// **词边界**：`sk-` 前面紧挨字母/数字/下划线/连字符时不算（否则
// `docs/team/checkpoints/task-38--8195031f.md` 里的 `sk-38--8195031f` 会被当成密钥 —— 现场踩过）。
export const SECRET_RE = /(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|-----BEGIN [A-Z ]+PRIVATE KEY-----)/
const TASK_ONLY_RE = /^task-\d+$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T[0-9:.+-]+Z?)?$/
const MEMORY_TITLE = '# 项目记忆'

/** 记忆根：工作区 `<ws>/.dsh/team-ops/memory`；用户级 `<DSH_HOME>/team-ops/memory`（默认 `~/.dsh`）。 */
export function memoryRootsOf(workspace, options = {}) {
	if (typeof workspace !== 'string' || workspace.trim() === '') throw new Error('memoryRootsOf 需要工作区绝对路径。')
	const dshHome = typeof options.dshHome === 'string' && options.dshHome.trim() !== ''
		? options.dshHome
		: typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
			? process.env.DSH_HOME
			: join(homedir(), '.dsh')
	return {
		project: join(workspace, '.dsh', 'team-ops', 'memory'),
		user: join(dshHome, 'team-ops', 'memory'),
	}
}

/** 记忆文件路径：project / role / user；role 必填且必须是安全 id。 */
export function memoryFilePath(roots, scope, role) {
	if (!MEMORY_SCOPES.includes(scope)) throw new Error(`scope 取值必须是 ${MEMORY_SCOPES.join(' / ')} 之一。`)
	const root = scope === 'user' ? roots.user : roots.project
	if (scope === 'role') {
		const findings = roleIdFindings(role)
		if (findings.length > 0) throw new Error(findings.join('；'))
		return join(root, 'roles', role + '.md')
	}
	return join(root, scope === 'user' ? 'user.md' : 'project.md')
}

/** 文本规范化：换行/控制字符压成空格；连续空白压一格；去掉首尾。 */
export function normalizeMemoryText(value) {
	return String(value ?? '').replace(/[\u0000-\u001f\u007f\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/** 生成条目 id：M- + 8 hex（随机；写入时查重）。 */
export function newMemoryId(random = randomBytes) {
	return 'M-' + random(4).toString('hex')
}

/** 取条目正文的稳定哈希（自动提取去重用；不落账）。 */
export function memoryTextHash(text) {
	return createHash('sha256').update(normalizeMemoryText(text)).digest('hex').slice(0, 16)
}

function fail(message) {
	throw new Error(message)
}

/** 行格式的字段分隔符（`parseMemoryLine` 按它切前十段）。 */
const FIELD_SEPARATOR = ' · '

/**
 * 字段里出现 ` · ` 就会把整行切错位，甚至让整份文件拒绝后续写入（复核 B3）。
 * 正文是最后一段，允许出现；前面的固定字段一律不许。
 */
function assertNoFieldSeparator(value, field) {
	if (String(value).includes(FIELD_SEPARATOR)) fail(`${field} 不能包含字段分隔符 " · "（会写坏记忆行格式）。`)
}

function requireString(value, field, max) {
	if (typeof value !== 'string') fail(`${field} 必须是字符串。`)
	const text = normalizeMemoryText(value)
	if (text === '') fail(`${field} 必填。`)
	if (max !== undefined && text.length > max) fail(`${field} 最多 ${max} 字符。`)
	return text
}

function tagsOf(value) {
	const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
	const tags = [...new Set(list.map((item) => normalizeMemoryText(item)).filter((item) => item !== ''))]
	if (tags.length > 6) fail('tags 最多 6 个。')
	for (const tag of tags) {
		if (tag.length > 24) fail('每个 tag 最多 24 字符。')
		assertNoFieldSeparator(tag, 'tag')
	}
	return tags
}

function supersedesOf(value) {
	const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
	const ids = [...new Set(list.map((item) => normalizeMemoryText(item)).filter((item) => item !== '' && item !== '-'))]
	for (const id of ids) if (!MEMORY_ID_RE.test(id)) fail(`supersedes 里的 ${id} 不是合法记忆 id。`)
	return ids
}

/** 写入前的准入：字段形状、文本长度、秘密扫描、裸 task 证据。 */
export function validateMemoryEntry(input = {}, options = {}) {
	const kind = input.kind
	if (!MEMORY_KINDS.includes(kind)) fail(`kind 取值必须是 ${MEMORY_KINDS.join(' / ')} 之一。`)
	const at = input.at === undefined ? new Date().toISOString() : requireString(input.at, 'at', 40)
	if (!DATE_RE.test(at) || Number.isNaN(Date.parse(at))) fail('at 必须是 ISO 日期/时刻。')
	const confidence = input.confidence === undefined ? 'medium' : input.confidence
	if (!MEMORY_CONFIDENCES.includes(confidence)) fail(`confidence 取值必须是 ${MEMORY_CONFIDENCES.join(' / ')} 之一。`)
	const source = input.source === undefined ? 'lead' : requireString(input.source, 'source', 80)
	assertNoFieldSeparator(source, 'source')
	if (!isMemorySource(source)) fail('source 必须是 human / lead / auto / member:<name>。')
	const evidence = requireString(input.evidence, 'evidence', 300)
	if (TASK_ONLY_RE.test(evidence)) fail('evidence 不能只写裸 task-<n>；要写路径#行、检查点名或命令。')
	assertNoFieldSeparator(evidence, 'evidence')
	const text = requireString(input.text, 'text', 400)
	if (SECRET_RE.test(evidence + ' ' + text)) fail('检测到疑似密钥/私钥，拒绝写入记忆。')
	const id = input.id === undefined ? newMemoryId(options.random) : requireString(input.id, 'id', 12)
	if (!MEMORY_ID_RE.test(id)) fail('id 必须是 M- 加 8 位小写 hex。')
	// v2：`status` / `reviewed` 不再落盘；内部保留 active + 由 source 推导的 reviewed，
	// 兼容旧读方（digest 的「项目/用户只数已复核」按 human/lead 视为已复核）。
	const reviewed = input.reviewed === 0 || input.reviewed === 1 ? input.reviewed : source === 'human' || source === 'lead' ? 1 : 0
	return {
		id,
		kind,
		at,
		confidence,
		tags: tagsOf(input.tags),
		evidence,
		source,
		status: 'active',
		reviewed,
		supersedes: supersedesOf(input.supersedes),
		text,
	}
}

/** 用户级准入：比项目级更严；decision 不收，证据不得是工作区路径。 */
export function assertUserMemoryAdmission(entry, options = {}) {
	if (entry.kind === 'decision') fail('用户级记忆不收 decision（决定几乎总是项目相关）；请记到项目记忆。')
	if (entry.kind === 'fact' && !/^(?:HD-\d{3}|user-note|https?:\/\/|v?\d+\.\d+(?:\.\d+)?)/.test(entry.evidence)) {
		fail('用户级 fact 的证据只认 HD-xxx / user-note / 公共文档 URL / 版本号；请把项目内事实记到项目记忆。')
	}
	const workspace = typeof options.workspace === 'string' ? options.workspace.trim() : ''
	const corpus = entry.evidence + ' ' + entry.text
	if (workspace !== '' && corpus.includes(workspace)) fail('用户级记忆不能带工作区路径；请改记到项目记忆。')
	if (/(?:^|\s)(?:\/|~\/|\.dsh\/|docs\/team\/|client-src\/|lib\/|tests\/)/.test(corpus) || corpus.includes('package.json')) {
		fail('用户级记忆不能带项目内路径 / 项目专用命令；请改记到项目记忆。')
	}
	if (TASK_ONLY_RE.test(entry.evidence)) fail('用户级证据不能是裸 task-<n>。')
	return entry
}

/** 旧 11 段格式里出现过的 status 取值（只用于**识别旧格式**；非 active 仍报 legacy-inactive）。 */
const LEGACY_STATUSES = new Set(['active', 'retired', 'stale', 'archived'])
/** 旧 11 段的 `reviewed` 列：只可能是 0 / 1（它的存在就是旧格式签名的一半）。 */
const LEGACY_REVIEWED_RE = /^[01]$/

/**
 * 单行解析（v2 9 段；兼容旧 11 段）。
 *
 * **v2 的正文（最后一段）允许含字段分隔符 ` · `**（`validateMemoryEntry` 的既有约定）⇒ 不能按段数
 * 一票判别：`parts.length >= 9` 即按「前 8 段固定 + 其余 join(' · ') 为 text」解析。
 * 旧 11 段只在**有明确签名**时按旧格式：`parts[7]` 是旧 status 取值且 `parts[8]` 是 `0`/`1`
 * （v2 行的第 8 段是 `supersedes`，只可能是 `-` 或 `M-xxxxxxxx`，不会撞上）。
 * 旧 11 段只有 `status=active` 能读入（映射后内部仍是 active）；`status!=active` 的旧行报
 * `legacy-inactive` 坏行，交 S6 迁移清理。序列化只写 9 段。
 */
export function parseMemoryLine(line) {
	let raw = String(line ?? '').trim()
	if (raw === '' || raw.startsWith('#') || raw.startsWith('<!--')) return { ok: false, skip: true }
	raw = raw.startsWith('- ') ? raw.slice(2).trim() : raw
	const parts = raw.split(' · ')
	let input
	// 旧 11 段只在**签名齐全**时按旧格式；坏 status 会落到 v2 分支被 validate 拒收，不静默读。
	const isLegacy = parts.length >= 11 && LEGACY_STATUSES.has(parts[7]) && LEGACY_REVIEWED_RE.test(parts[8])
	if (isLegacy) {
		const [id, kind, at, confidence, tags, evidence, source, status, reviewedRaw, supersedes, ...rest] = parts
		if (status !== 'active') {
			return { ok: false, error: `legacy-inactive：旧行 status=${JSON.stringify(status)}，v2 只保留 active（由 S6 迁移清理，不读入）。` }
		}
		if (!LEGACY_REVIEWED_RE.test(reviewedRaw)) return { ok: false, error: '旧行 reviewed 不是 0 / 1。' }
		input = {
			id,
			kind,
			at,
			confidence,
			tags: tags === '-' ? [] : tags,
			evidence,
			source,
			supersedes: supersedes === '-' ? [] : supersedes,
			text: rest.join(' · '),
		}
	} else if (parts.length >= 9) {
		// v2：正文是**剩余全部段**的 join —— 正文里的 ` · ` 不会再让整行读不回来。
		const [id, kind, at, confidence, tags, evidence, source, supersedes, ...rest] = parts
		input = {
			id,
			kind,
			at,
			confidence,
			tags: tags === '-' ? [] : tags,
			evidence,
			source,
			supersedes: supersedes === '-' ? [] : supersedes,
			text: rest.join(' · '),
		}
	} else {
		return {
			ok: false,
			error: `字段不足：v2 至少要 9 段（id · kind · at · confidence · tags · evidence · source · supersedes · text）；旧 11 段只在有明确签名（旧 status + 0/1）时识别。`,
		}
	}
	try {
		return { ok: true, entry: validateMemoryEntry(input) }
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) }
	}
}

/** 单行格式化（v2：9 段，不写 status / reviewed）。 */
export function formatMemoryEntry(entry) {
	const normalized = validateMemoryEntry(entry)
	return [
		normalized.id,
		normalized.kind,
		normalized.at,
		normalized.confidence,
		normalized.tags.length === 0 ? '-' : normalized.tags.join(','),
		normalized.evidence,
		normalized.source,
		normalized.supersedes.length === 0 ? '-' : normalized.supersedes.join(','),
		normalized.text,
	].join(' · ')
}

/** 整份文件解析：坏行逐条列出，不把坏行混进 entries。 */
export function parseMemoryText(text) {
	const entries = []
	const errors = []
	const lines = String(text ?? '').split(/\r?\n/)
	for (let index = 0; index < lines.length; index += 1) {
		const parsed = parseMemoryLine(lines[index])
		if (parsed.skip === true) continue
		if (parsed.ok === true) entries.push(parsed.entry)
		else errors.push({ line: index + 1, error: parsed.error })
	}
	return { entries, errors }
}

/** 写出整份文件（保留标题与一行格式说明；条目按传入顺序）。 */
export function serializeMemory(entries, title = MEMORY_TITLE) {
	const cleanTitle = String(title ?? '').replace(/^(?:#+\s*)+/, '')
	const head = [`# ${cleanTitle}`, '<!-- memory:v2 · 写入走 team_memory 工具；一行一条；只有 active（不写 status / reviewed） -->', '']
	return head.concat(entries.map((entry) => '- ' + formatMemoryEntry(entry))).join('\n') + '\n'
}

/**
 * 读记忆文件：absent 与读失败分开。
 * @returns `{ kind: 'absent'|'present', path, text, entries, errors }`
 */
export async function readMemoryFile(ctx, absPath, exec) {
	const snapshot = await readTextSnapshot(ctx, absPath, exec)
	if (snapshot.kind === 'absent') return { kind: 'absent', path: absPath, text: '', entries: [], errors: [] }
	const parsed = parseMemoryText(snapshot.text)
	return { kind: 'present', path: absPath, text: snapshot.text, entries: parsed.entries, errors: parsed.errors }
}

/**
 * 坏行的统一形状：`{ path, line, reason }`（复核 D2）。
 *
 * 面板 `/memory/status` 与 `team_memory status` 必须给同一份：解析器内部的字段叫 `error`，
 * 对外统一成 `reason`，`path` 补上文件位置（一个响应里可能有好几个文件）。
 * @param {{path?:string, errors?:Array<{line?:number, error?:string}|string>}} file - `readMemoryFile` 的回执。
 * @returns {Array<{path:string, line:number|null, reason:string}>} 坏行清单（没有坏行 ⇒ 空数组）。
 */
export function memoryErrorRowsOf(file) {
	return (Array.isArray(file?.errors) ? file.errors : []).map((row) => ({
		path: typeof file?.path === 'string' ? file.path : '',
		line: Number.isInteger(row?.line) ? row.line : null,
		reason: typeof row?.error === 'string' ? row.error : String(row ?? ''),
	}))
}

/**
 * 追加一条记忆：同文件串行、读改写、CAS 递交；已有坏行或 id 重复即拒绝（不带着病文件继续写）。
 * @param entry - 未校验的条目；scope/role 只用于定位，不写进正文。
 */
export async function appendMemoryEntry(ctx, workspace, entry, options = {}) {
	const roots = memoryRootsOf(workspace, options)
	const scope = options.scope === undefined ? 'project' : options.scope
	const path = memoryFilePath(roots, scope, options.role)
	const normalized = validateMemoryEntry(entry, { random: options.random })
	if (scope === 'user') assertUserMemoryAdmission(normalized, { workspace })
	// `commitText` 只写文件、不建父目录；记忆目录（project/roles）第一次写时不存在。
	await mkdir(dirname(path), { recursive: true })
	const written = await transact(ctx, path, options.exec, async () => {
		const current = await readMemoryFile(ctx, path, options.exec)
		if (current.errors.length > 0) {
			throw new LedgerReadError(`记忆文件有 ${current.errors.length} 行解析失败（${path}），先修复再写；本次未改动。`)
		}
		if (current.entries.some((item) => item.id === normalized.id)) fail(`记忆 id ${normalized.id} 已存在。`)
		const text = serializeMemory(current.entries.concat(normalized), scope === 'user' ? '用户记忆' : '项目记忆')
		await commitText(ctx, path, current.kind === 'absent' ? { kind: 'absent', path } : { kind: 'present', path, text: current.text }, text, options.exec)
		return { ok: true, path, entry: normalized, count: current.entries.length + 1 }
	})
	// 桶上限（V4/V9）：同一 scope/role/kind 超过上限时，按分淘汰最低的非 human 条目（永久删除）。
	// 分与排序：score 降序 → at 降序 → id 升序；human 来源**永不因低分淘汰**（V10）。
	// **透传**（v2/S3）：调用方可给 `options.perKindCap` 与 `options.scoreOf(item, nowMs)`；
	// 缺省仍是 `PER_KIND_CAP_DEFAULT`；默认评分改用 v2 五分量 `activeScoreOfAt`（准入/淘汰单源）。
	try {
		const after = await readMemoryFile(ctx, path, options.exec)
		const bucket = after.entries.filter((item) => item.kind === normalized.kind)
		const cap = Number.isInteger(options.perKindCap) && options.perKindCap > 0 ? options.perKindCap : PER_KIND_CAP_DEFAULT
		const scoreOf = typeof options.scoreOf === 'function' ? options.scoreOf : (item, nowMs) => activeScoreOfAt(item, nowMs)
		if (bucket.length > cap) {
			const now = Number.isFinite(options.now) ? options.now : Date.now()
			const ranked = bucket
				.map((item) => ({ id: item.id, score: scoreOf(item, now), at: Date.parse(String(item.at ?? '')) || 0, human: item.source === 'human' }))
				.sort((left, right) => right.score - left.score || right.at - left.at || left.id.localeCompare(right.id))
			const victims = ranked.slice(cap).filter((item) => !item.human).map((item) => item.id)
			if (victims.length > 0) {
				const evicted = await deleteMemoryEntriesDirect(ctx, workspace, { scope, role: options.role, ids: victims, exec: options.exec, dshHome: options.dshHome })
				written.evicted = evicted.deleted
				if ((evicted.warnings ?? []).length > 0) written.evictedWarnings = evicted.warnings
			}
		}
	} catch (error) {
		written.evictedWarnings = [`桶上限淘汰没跑完：${reasonTextOf(error)}`]
	}
	// `supersedes` 写入即生效：被点名的旧条目**当场永久删除**（主文件 + 树 + 派生账；不留旧状态）。
	const supersededIds = normalized.supersedes.filter((id) => id !== normalized.id)
	if (supersededIds.length > 0) {
		try {
			const purged = await deleteMemoryEntriesDirect(ctx, workspace, { scope, role: options.role, ids: supersededIds, exec: options.exec, dshHome: options.dshHome })
			written.superseded = purged.deleted
			written.supersedeSkipped = purged.skipped
			if ((purged.warnings ?? []).length > 0) written.supersedeWarnings = purged.warnings
		} catch (error) {
			written.supersedeWarnings = [`supersedes 的旧条目没删干净：${reasonTextOf(error)}`]
		}
	}
	return written
}

// ── 永久删除（v2：不可恢复；不写回收站 / 归档 / 快照）─────────────────────────

/** 抛出物压成一行可读原因（写盘失败进 warnings 用）。 */
function reasonTextOf(error) {
	return error instanceof Error ? error.message : String(error)
}

/**
 * 待删 id 归一：去重、单次 1–500 条（超限整单拒绝）；形状不合格的进 `bad`，
 * 由调用方记成 `skipped: [{id, reason:'bad-id'}]`（不因为夹了一个坏 id 就把整批拒掉）。
 */
function deleteIdsOf(value) {
	if (!Array.isArray(value)) fail('ids 必须是数组。')
	const seen = new Set()
	const unique = []
	for (const item of value) {
		const id = typeof item === 'string' ? item.trim() : String(item ?? '')
		if (seen.has(id)) continue
		seen.add(id)
		unique.push(id)
	}
	if (unique.length === 0) fail('ids 至少要有 1 条。')
	if (unique.length > 500) fail('单次最多删除 500 条记忆。')
	const ids = []
	const bad = []
	for (const id of unique) (MEMORY_ID_RE.test(id) ? ids : bad).push(id)
	return { ids, bad }
}

/** 记忆文件按行过滤：目标 id 的行移除，其余行一字不动。 */
function filterMemoryLines(text, idSet) {
	const kept = []
	const removed = []
	for (const line of String(text ?? '').split(/\r?\n/)) {
		const parsed = parseMemoryLine(line)
		if (parsed.ok === true && idSet.has(parsed.entry.id)) removed.push(line)
		else kept.push(line)
	}
	return { text: kept.join('\n'), removed }
}

/** 一条树行引用的记忆 id（E 边两端 / R 关系两端）；非内容行或认不出形状 ⇒ null。 */
function treeLineIdsOf(line) {
	let raw = String(line ?? '').trim()
	if (raw === '' || raw.startsWith('#') || raw.startsWith('<!--')) return null
	if (raw.startsWith('- ')) raw = raw.slice(2).trim()
	const parts = raw.split(' · ')
	if (parts.length === 6) {
		if (parts[0] !== 'E' && parts[0] !== 'R') return null
		return [parts[1], parts[2]]
	}
	if (parts.length === 5) {
		const head = /^(E|R)\s+(\S+)$/.exec(parts[0])
		return head === null ? null : [head[2], parts[1]]
	}
	return null
}

/** 树文件按行过滤：引用被删 id 的边 / 关系行移除，其余行（含坏行、头注释）原样。 */
function filterTreeLines(text, idSet) {
	const kept = []
	const removed = []
	for (const line of String(text ?? '').split(/\r?\n/)) {
		const referenced = treeLineIdsOf(line)
		if (referenced !== null && referenced.some((id) => idSet.has(id))) removed.push(line)
		else kept.push(line)
	}
	return { text: kept.join('\n'), removed }
}

/**
 * 递归摘掉 JSON 里的目标 id：
 *   · 对象键等于目标 id ⇒ 整键删除（scores.json 的 `scores[id]`）；
 *   · 数组元素是目标 id 字符串 ⇒ 丢弃（usage 的 `ids[]`，另外由 usage 自己的函数处理）；
 *   · `{id: <target>}` 这种带 id 字段的对象 ⇒ 丢弃（extract 审计）。
 * @returns `{value, changed}`。
 */
function stripJsonIdsOf(value, idSet) {
	let changed = false
	const walk = (node) => {
		if (Array.isArray(node)) {
			const kept = []
			for (const item of node) {
				if (typeof item === 'string' && idSet.has(item)) {
					changed = true
					continue
				}
				if (item !== null && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string' && idSet.has(item.id)) {
					changed = true
					continue
				}
				kept.push(walk(item))
			}
			return kept
		}
		if (node !== null && typeof node === 'object') {
			const next = {}
			for (const [key, item] of Object.entries(node)) {
				if (idSet.has(key)) {
					changed = true
					continue
				}
				next[key] = walk(item)
			}
			return next
		}
		return node
	}
	const valueOut = walk(value)
	return { value: valueOut, changed }
}

/**
 * 批量**永久删除**记忆条目（v2：不可恢复；不写回收站 / 归档 / 任何副本）。
 *
 * 顺序：主文件 → 树（节点/边/关系行）→ `.ops/memory/scores.json` → `.ops/memory/usage.json`
 * → `.ops/memory/extract.json`（存在才清）。主文件写失败 ⇒ 整单抛错（一个字节都没删）；
 * 派生账 / 树写失败 ⇒ 只 warning + `partial:true`，不假装整批成功。
 * 同一 id 再删 ⇒ `skipped: not-found`，**不写盘**（幂等重放）。
 * @param options - `{ scope, role, ids, exec }`；`ids` 去重后 1–500 条。
 * @returns `{ ok, deleted, skipped, warnings, partial? }`。
 */
export async function deleteMemoryEntriesDirect(ctx, workspace, options = {}) {
	const roots = memoryRootsOf(workspace, options)
	const scope = options.scope === undefined ? 'project' : options.scope
	const role = typeof options.role === 'string' ? options.role.trim() : ''
	const mainPath = memoryFilePath(roots, scope, role)
	const { ids: wantedIds, bad } = deleteIdsOf(options.ids)
	const skipped = bad.map((id) => ({ id, reason: 'bad-id' }))
	const main = await readMemoryFile(ctx, mainPath, options.exec)
	if (main.errors.length > 0) {
		throw new LedgerReadError(`记忆文件有 ${main.errors.length} 行解析失败（${mainPath}），先修复再删除；本次未改动。`)
	}
	const wanted = new Set(wantedIds)
	const targetMainIds = new Set(main.entries.filter((entry) => wanted.has(entry.id)).map((entry) => entry.id))
	for (const id of wantedIds) if (!targetMainIds.has(id)) skipped.push({ id, reason: 'not-found' })
	// 全 skip：不写盘（幂等重放走这里）。
	if (targetMainIds.size === 0) return { ok: true, deleted: [], skipped, warnings: [] }

	const warnings = []
	const filtered = filterMemoryLines(main.text, targetMainIds)
	// ① 主文件：失败就整单抛错（先删真源，避免"副本删了主文件还在"）。
	await commitText(ctx, mainPath, { kind: 'present', path: mainPath, text: main.text }, filtered.text, options.exec)

	// ② 树：只清当前 scope/role 的树文件里引用目标 id 的边/关系行。
	try {
		const { treePathFor } = await import('./memory-tree.js')
		const treePath = treePathFor(roots, scope, role)
		const snapshot = await readTextSnapshot(ctx, treePath, options.exec)
		if (snapshot.kind === 'present') {
			const treeFiltered = filterTreeLines(snapshot.text, targetMainIds)
			if (treeFiltered.removed.length > 0) await commitText(ctx, treePath, { kind: 'present', path: treePath, text: snapshot.text }, treeFiltered.text, options.exec)
		}
	} catch (error) {
		warnings.push(`树文件清理失败（${reasonTextOf(error)}）；该条目的边 / 关系仍在树里。`)
	}

	// ③ 分数侧车（派生；丢了可重算）。
	try {
		const scoresPath = join(workspace, '.ops', 'memory', 'scores.json')
		const snapshot = await readTextSnapshot(ctx, scoresPath, options.exec)
		if (snapshot.kind === 'present') {
			const parsed = JSON.parse(snapshot.text)
			const stripped = stripJsonIdsOf(parsed, targetMainIds)
			if (stripped.changed) {
				const next = { ...stripped.value, version: Number.isInteger(stripped.value?.version) ? stripped.value.version : 1, seq: Number.isInteger(stripped.value?.seq) ? stripped.value.seq + 1 : 1 }
				await commitText(ctx, scoresPath, { kind: 'present', path: scoresPath, text: snapshot.text }, `${JSON.stringify(next, null, 2)}\n`, options.exec)
			}
		}
	} catch (error) {
		warnings.push(`分数侧车清理失败（${reasonTextOf(error)}）；该 id 可能仍留在 scores.json。`)
	}

	// ④ 使用账本（派生）：三条流里的 ids 摘掉；账本不存在就不建。
	try {
		const { removeUsageIds, usagePathFor } = await import('./memory-usage.js')
		const result = await removeUsageIds(ctx, usagePathFor(workspace, roots, scope), targetMainIds, { exec: options.exec })
		if (result.changed !== true && result.warning !== undefined) warnings.push(result.warning)
	} catch (error) {
		warnings.push(`使用账本清理失败（${reasonTextOf(error)}）；该 id 可能仍留在 usage.json。`)
	}

	// ⑤ 提取审计（S3 才会写；存在就清）。
	try {
		const extractPath = join(workspace, '.ops', 'memory', 'extract.json')
		const snapshot = await readTextSnapshot(ctx, extractPath, options.exec)
		if (snapshot.kind === 'present') {
			const parsed = JSON.parse(snapshot.text)
			const stripped = stripJsonIdsOf(parsed, targetMainIds)
			if (stripped.changed) await commitText(ctx, extractPath, { kind: 'present', path: extractPath, text: snapshot.text }, `${JSON.stringify(stripped.value, null, 2)}\n`, options.exec)
		}
	} catch (error) {
		warnings.push(`提取审计清理失败（${reasonTextOf(error)}）；该 id 可能仍留在 extract.json。`)
	}

	const result = { ok: true, deleted: [...targetMainIds], skipped, warnings }
	if (warnings.length > 0) result.partial = true
	return result
}

/** 条目系统评分的规则表（0–100；不使用人评）。 */
export const ENTRY_SCORE_RULES = {
	evidence: { anchorOrCommand: 30, pathOnly: 20, any: 10 },
	confidence: { high: 20, medium: 12, low: 4 },
	reviewed: 20,
	kind: { pitfall: 15, decision: 14, convention: 12, workflow: 10, fact: 8 },
	tags: { many: 10, some: 5 },
	freshness: { fresh: 5, aging: 3 },
}
const DAY_MS = 24 * 60 * 60 * 1000
const ENTRY_SCORE_CLEANUP = 40
const ENTRY_CLEANUP_AGE_DAYS = 30

function ageDaysOf(entry, now = Date.now()) {
	const at = Date.parse(String(entry?.at ?? ''))
	return Number.isFinite(at) ? Math.max(0, (now - at) / DAY_MS) : 0
}

/**
 * 单条记忆的系统分（0–100；纯规则，不使用人评）。
 *
 * 规则（固定、可复核）：
 *   · 证据 30 / 20 / 10：命令或 `#锚点` / 仅路径 / 任意非空；
 *   · 置信度 20 / 12 / 4：high / medium / low；
 *   · 已复核 20；
 *   · kind 15 / 14 / 12 / 10 / 8：pitfall / decision / convention / workflow / fact；
 *   · tags ≥3 得 10，1–2 个得 5；
 *   · 新鲜度：≤30 天 5，≤90 天 3，更旧 0；
 * @param {object} entry - 记忆条目。
 * @param {number} [now] - 判定时刻（毫秒）；缺省 `Date.now()`。调用方要回放/与 `cleanupOf` 同步时必须显式传同一个值。
 * @returns {{ score:number, baseScore:number, ageDays:number }} 分数。
 */
export function entryScoreOf(entry, now = Date.now()) {
	const evidence = String(entry?.evidence ?? '')
	let evidenceScore = 0
	if (/[#]|npm |node |git |pnpm |HD-\d{3}/.test(evidence)) evidenceScore = ENTRY_SCORE_RULES.evidence.anchorOrCommand
	else if (/[\\/]/.test(evidence)) evidenceScore = ENTRY_SCORE_RULES.evidence.pathOnly
	else if (evidence.trim() !== '') evidenceScore = ENTRY_SCORE_RULES.evidence.any
	const confidence = String(entry?.confidence ?? 'medium')
	const kind = String(entry?.kind ?? '')
	const tags = Array.isArray(entry?.tags) ? entry.tags.filter((tag) => String(tag ?? '') !== '') : []
	const ageDays = ageDaysOf(entry, now)
	const freshness = ageDays <= 30 ? ENTRY_SCORE_RULES.freshness.fresh : ageDays <= 90 ? ENTRY_SCORE_RULES.freshness.aging : 0
	const baseScore = Math.max(0, Math.min(100,
		evidenceScore +
		(ENTRY_SCORE_RULES.confidence[confidence] ?? 0) +
		(Number(entry?.reviewed) === 1 ? ENTRY_SCORE_RULES.reviewed : 0) +
		(ENTRY_SCORE_RULES.kind[kind] ?? 0) +
		(tags.length >= 3 ? ENTRY_SCORE_RULES.tags.many : tags.length > 0 ? ENTRY_SCORE_RULES.tags.some : 0) +
		freshness,
	))
	return { score: baseScore, baseScore, ageDays: Math.round(ageDays) }
}

/**
 * 长期低分条目：active、自动分 < 40、且已存在 ≥30 天；只做派生标记，不自动退役。
 * @param {object} entry - 记忆条目。
 * @param {number} now - 判定时刻（毫秒）。
 * @returns {{ cleanup:boolean, reason:string }} 标记。
 */
export function cleanupOf(entry, now = Date.now()) {
	const ageDays = ageDaysOf(entry, now)
	// **同一个 now 贯穿判定与分数**：新鲜度必须与年龄用同一个时钟（复核 B2：原先分数用 Date.now()，
	// 传固定 now 回放时「可清理」与分数不同步）。
	const score = entryScoreOf(entry, now).score
	if (score < ENTRY_SCORE_CLEANUP && ageDays >= ENTRY_CLEANUP_AGE_DAYS) {
		return { cleanup: true, reason: `自动分 ${score} < ${ENTRY_SCORE_CLEANUP} 且已存在 ${Math.floor(ageDays)} 天` }
	}
	return { cleanup: false, reason: '' }
}

const LEVELS = [
	{ min: 80, level: 'M4', label: '可传授' },
	{ min: 60, level: 'M3', label: '已验证' },
	{ min: 40, level: 'M2', label: '可复用' },
	{ min: 20, level: 'M1', label: '有记录' },
	{ min: 0, level: 'M0', label: '未成形' },
]

/** 五维权重（设计 §三：Q40/F20/R20/C10/H10；与候选、桶内条目共用同一套口径）。 */
export const MATURITY_WEIGHTS = Object.freeze({ quality: 0.4, freshness: 0.2, reuse: 0.2, relevance: 0.1, human: 0.1 })
/** 新鲜度半衰期（天）：设计 §三 `F=100·2^(−ageDays/45)`。 */
export const MATURITY_FRESHNESS_HALF_LIFE_DAYS = 45
/** 复用饱和点：设计 §三角色级 `ln(1+n)/ln(1+20)`，n=20 个不同证据锚点时取满。 */
export const MATURITY_RECURRENCE_SATURATION = 20

/** 条目来源 → 相关度（设计 §三 C：member:<本角色> 100 / lead 90 / auto 60 / 其他 0）。 */
function relevanceScoreOf(source) {
	const value = String(source ?? '').trim()
	if (value.startsWith('member:')) return 100
	if (value === 'lead') return 90
	if (value === 'auto') return 60
	return 0
}

/** 证据锚点（取 `#` 之前；与候选侧 `String(evidence).split('#')[0]` 同一口径）。 */
function evidenceAnchorOf(entry) {
	const evidence = String(entry?.evidence ?? '').trim()
	if (evidence === '') return ''
	const anchor = evidence.split('#')[0].trim()
	return anchor === '' ? evidence : anchor
}

/**
 * 单条条目的新鲜度（0–100）：`100·2^(−ageDays/45)`；`at` 缺失/不可解析返回 `null`（由调用方记缺失、按 0 计）。
 * @param {object} entry - 记忆条目。
 * @param {number} now - 判定时刻（毫秒）。
 * @returns {number|null} 新鲜度。
 */
function entryFreshnessOf(entry, now) {
	const at = Date.parse(String(entry?.at ?? ''))
	if (!Number.isFinite(at)) return null
	const ageDays = Math.max(0, (now - at) / DAY_MS)
	return 100 * Math.pow(2, -ageDays / MATURITY_FRESHNESS_HALF_LIFE_DAYS)
}

/**
 * 角色成熟度（派生，不落盘），五维（设计 §三/§五，替换原「覆盖/质量/验证/新鲜」四维）：
 *   · 质量 Q = 活跃条目 `entryScoreOf` 均值；
 *   · 新鲜 F = 活跃条目 `100·2^(−ageDays/45)` 均值（`at` 缺 → 该条按 0，整维全缺记 `missing`）；
 *   · 复用 R = `100·min(1, ln(1+n)/ln(21))`，n = 活跃条目不同证据锚点数；
 *   · 相关 C = 活跃条目来源置信度均值（member: 100 / lead 90 / auto 60 / 其他 0）；
 *   · 人工 H = `100 × 活跃条目中 reviewed=1 或 source∈{human,lead} 的比例`。
 * 综合分 = `round(0.4Q+0.2F+0.2R+0.1C+0.1H)`；缺失值按 0 计并在 `missing` 里点名（≥2 个缺失不评级）。
 *
 * 等级门（数值不变、M4 加门）：M4≥80 **且** H≥50 **且** active≥8；M3≥60；M2≥40；M1≥20；M0<20。
 * 样本：active<3 不评级；3–4 条可评级但封顶 M3，标签带「（样本偏少）」。
 * 传入 `now` 可回放（缺省 `Date.now()`）；`projectMaturityOf` 保持原四维口径不动。
 * @param {Array<object>} entries - 角色条目（v2 只有 active）。
 * @param {number} [now] - 判定时刻（毫秒）；缺省 `Date.now()`。
 * @returns {object} `{ score, level, label, sample, activeCount, avgEntryScore, avgRating, ratingsCount, quality, freshness, reuse, relevance, human, missing }`。
 */
export function maturityOf(entries, now = Date.now()) {
	const active = Array.isArray(entries) ? entries : []
	const activeCount = active.length
	const entryScores = active.map((entry) => entryScoreOf(entry, now).score)
	const avgEntryScore = activeCount === 0 ? 0 : entryScores.reduce((sum, score) => sum + score, 0) / activeCount
	const quality = avgEntryScore
	const freshnessOfEntry = active.map((entry) => entryFreshnessOf(entry, now))
	const freshness = activeCount === 0 ? 0 : freshnessOfEntry.reduce((sum, value) => sum + (value ?? 0), 0) / activeCount
	const anchors = new Set(active.map(evidenceAnchorOf).filter((anchor) => anchor !== ''))
	const reuse = anchors.size === 0
		? 0
		: 100 * Math.min(1, Math.log(1 + anchors.size) / Math.log(1 + MATURITY_RECURRENCE_SATURATION))
	const relevance = activeCount === 0 ? 0 : active.reduce((sum, entry) => sum + relevanceScoreOf(entry?.source), 0) / activeCount
	const humanCount = active.filter((entry) => entry?.source === 'human' || entry?.source === 'lead').length
	const human = activeCount === 0 ? 0 : (humanCount / activeCount) * 100
	// 分量缺失只认「整维拿不到输入」：全部活跃条目都没有 `at`（F）或没有 source（C）。
	// 单条缺按 0 计（设计 §三「缺失值=0」），不把整维判缺。
	const missing = []
	if (activeCount > 0) {
		if (freshnessOfEntry.every((value) => value === null)) missing.push('freshness')
		if (active.every((entry) => String(entry?.source ?? '').trim() === '')) missing.push('relevance')
	}
	const score = Math.round(
		quality * MATURITY_WEIGHTS.quality +
		freshness * MATURITY_WEIGHTS.freshness +
		reuse * MATURITY_WEIGHTS.reuse +
		relevance * MATURITY_WEIGHTS.relevance +
		human * MATURITY_WEIGHTS.human,
	)
	const sample = activeCount >= 3
	const base = {
		score,
		activeCount,
		avgEntryScore: Math.round(avgEntryScore),
		avgRating: Math.round((avgEntryScore / 20) * 10) / 10,
		ratingsCount: activeCount,
		quality: Math.round(quality),
		freshness: Math.round(freshness),
		reuse: Math.round(reuse),
		relevance: Math.round(relevance),
		human: Math.round(human),
		missing,
		sample,
	}
	if (!sample) return { ...base, level: null, label: '样本不足', reason: `样本不足，暂不评级（活跃条目 ${activeCount} 条，少于 3 条）。` }
	if (missing.length >= 2) return { ...base, level: null, label: '分量缺失', reason: `缺 ${missing.length} 个分量（${missing.join('、')}），暂不评级。` }
	let matched = LEVELS.find((item) => score >= item.min)
	// M4 的三道门：分数 ≥80 之外，human ≥50、active ≥8 缺一不可；差门就退回 M3。
	if (matched.level === 'M4' && !(human >= 50 && activeCount >= 8)) matched = LEVELS.find((item) => item.level === 'M3')
	// 3–4 条样本可评级但封顶 M3（同分同门也不给 M4）。
	if (activeCount <= 4 && matched.level === 'M4') matched = LEVELS.find((item) => item.level === 'M3')
	const label = activeCount <= 4 ? `${matched.label}（样本偏少）` : matched.label
	return { ...base, level: matched.level, label }
}

/** 团队均值统计的五维顺序（与 `maturityOf` 输出同名）。 */
const TEAM_MEAN_DIMS = ['quality', 'freshness', 'reuse', 'relevance', 'human']

/**
 * 团队五维均值（纯函数，派生不落盘；设计 `memory-role-radar-color-001.md` §二）。
 *
 * 口径（人已批准）：
 *   · 只统计**本块会展示的角色**（`(count ?? activeCount) > 0`），`count = 0` 的包内/未上场角色不进均值；
 *   · 且必须**可评级**：`sample === true` 且 `level` 非空（样本不足 / 分量缺失的角色没有等级）；
 *   · 五维缺失或非数按 0 计（与 `maturityOf` 单条缺失=0 同口径）；
 *   · 按维算术平均后四舍五入；可评级角色 < 2 时返回 `null`（前端据此不画团队系列）。
 * @param {Array<object>} roles - `/memory/status` 的角色行（`maturityOf` 的输出 + `count`）。
 * @returns {{quality:number, freshness:number, reuse:number, relevance:number, human:number}|null} 五维均值。
 */
export function teamMeanDimsOf(roles) {
	const eligible = (Array.isArray(roles) ? roles : []).filter((role) => {
		const count = role?.count ?? role?.activeCount ?? 0
		if (!(Number(count) > 0)) return false
		if (role?.sample !== true) return false
		return typeof role?.level === 'string' && role.level.trim() !== ''
	})
	if (eligible.length < 2) return null
	const mean = {}
	for (const key of TEAM_MEAN_DIMS) {
		const sum = eligible.reduce((total, role) => {
			const value = role?.[key]
			return total + (typeof value === 'number' && Number.isFinite(value) ? value : 0)
		}, 0)
		mean[key] = Math.round(sum / eligible.length)
	}
	return mean
}

/**
 * 项目成熟度（派生，不落盘）：项目分 = 条目自动分均值 50% + 覆盖 20% + 验证 20% + 新鲜 10%。
 *
 * 条目自动分见 `entryScoreOf`（纯系统规则）；样本门槛：active 条目 ≥3。
 * @param {Array<object>} entries - 项目条目。
 * @returns {object} `{ score, level, label, sample, activeCount, avgEntryScore, cleanupCount, ... }`。
 */
export function projectMaturityOf(entries) {
	const active = Array.isArray(entries) ? entries : []
	const all = active
	const scored = active.map((entry) => entryScoreOf(entry))
	const avgEntryScore = active.length === 0 ? 0 : scored.reduce((sum, item) => sum + item.score, 0) / active.length
	const kinds = new Set(active.map((entry) => entry.kind)).size
	const tags = new Set(active.flatMap((entry) => (Array.isArray(entry.tags) ? entry.tags : []))).size
	const coverage = 40 * Math.min(1, kinds / 5) + 30 * Math.min(1, tags / 8) + 30 * Math.min(1, active.length / 20)
	const reviewedRatio = active.length === 0 ? 0 : active.filter((entry) => entry.source === 'human' || entry.source === 'lead').length / active.length
	const validation = reviewedRatio * 60 + Math.min(1, active.length / 6) * 40
	const freshness = 100
	const score = Math.round(avgEntryScore * 0.5 + coverage * 0.2 + validation * 0.2 + freshness * 0.1)
	const sample = active.length >= 3
	const cleanupCount = active.filter((entry) => cleanupOf(entry).cleanup).length
	const base = {
		score,
		activeCount: active.length,
		avgEntryScore: Math.round(avgEntryScore),
		cleanupCount,
		coverage: Math.round(coverage),
		validation: Math.round(validation),
		freshness: Math.round(freshness),
		sample,
	}
	if (!sample) return { ...base, level: null, label: '样本不足', reason: '样本不足，暂不评级（活跃项目条目 < 3 条）。' }
	const matched = LEVELS.find((item) => score >= item.min)
	return { ...base, level: matched.level, label: matched.label }
}

export function isAbsoluteMemoryPath(value) {
	return typeof value === 'string' && isAbsolute(value)
}
