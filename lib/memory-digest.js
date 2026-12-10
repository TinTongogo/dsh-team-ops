/**
 * 常驻记忆段：**生产装配已不注册（HD-037），仅供只读消费者 / 测试**。
 *
 * 人的要求：团队常驻段不再写进系统提示 —— `team-ops:memory` 段已从装配里移除
 * （`team/runtime/identity.js` 只装策略段与身份段）。本模块与 `memoryDigestFor` /
 * `invalidateMemoryDigest` 保留给只读消费者与测试，计数口径与 `team_memory recall` 对齐。
 *
 * 同步读小文件、15 秒缓存、按 agent 的工作区与角色现算：这里不能 await ctx.fs；
 * 记忆文件很小，冷启动用 `node:fs` 同步读，命中缓存零 IO。
 *
 * 口径（ADR-002：按「指令 vs 数据」拆，条目移出系统提示）：
 *   · 段内只放**指令、约束与指针**：标题 + 一行记忆索引（只给计数）+ 人的硬约束 + 当前计划一步
 *     + 一行 `team_memory recall` 指针 + 结束哨兵。
 *   · **项目 / 角色 / 用户级条目的正文一律不进段**：它们是数据，不该占指令位；要看条目走
 *     `team_memory recall`，真源是 `.dsh/team-ops/memory/` 的 Markdown。
 *   · 计数口径与 recall 能取到的范围一致：项目只数人工来源（human/lead）；成员档本角色全数；
 *     lead 档用户级只数人工来源的 convention / workflow。v2 起不再有 `reviewed`。
 *   · `DIGEST_MAX` 是**防御上限**，不是内容目标：新段是 O(1) 结构，正常约 400 字符。超预算时
 *     先砍计划两行（计划可现读）、仍超才按行截断正文；**指针与哨兵永不参与截断**。
 *   · 坏行不影响整份：其余行照常，末尾给一行"有 N 行读不懂"。
 *   · 读失败 ≠ 没有记忆：段里写"读不到（原因）"，不冒充空。
 *   · 人的硬约束（HD）的选择与形状由 `lib/human-constraints.js` 派生（ADR-003：单源 + 装配期
 *     按「global + 本角色」；状态 / 排序 / 分桶预算 / 覆盖）—— 本文件只负责把它拼进段。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { budgetOf, constraintLinesFor } from './human-constraints.js'
import { memoryFilePath, memoryRootsOf, parseMemoryText } from './memory-store.js'
import { isActiveStatus, parsePlan } from './plan-store.js'

/** 防御上限（ADR-002 决策 6）：新段正常 ~400 字符，这个数只在 HD 异常长时兜底。 */
const DIGEST_MAX = 1400
const CACHE_TTL_MS = 15_000
/** 常驻段的标题：陈述实际内容（约束 / 计划 / 记忆指针），不做「数据」位阶声明。 */
const TITLE = '【团队常驻段｜约束、计划与记忆指针】'
/** 一行 recall 指针：两档逐字同文，且**永不参与截断**（拼在预算之外）。 */
const POINTER = '开工前用 team_memory recall 取经验；真源 .dsh/team-ops/memory/（常驻段不展开条目）'
/** 超预算时接在正文末尾的一句：告诉读者去哪看被截断的全文。 */
const OVER_BUDGET_MARK = '…（常驻段超预算，已截断；人的约束原文用 human_words（action=list））'
/** 插件自己那段结束的哨兵：宿主段不可控，至少让本段的边界可判。 */
const END_MARKER = '【常驻段结束】'
const cache = new Map()

function keyOf(workspace, role, isLead) {
	return `${workspace}\u0000${isLead ? 'lead' : 'role:' + role}`
}

/** 写路径主动失效（同进程内），外部手改最多等 TTL。 */
export function invalidateMemoryDigest(workspace) {
	const prefix = typeof workspace === 'string' ? workspace + '\u0000' : ''
	for (const key of [...cache.keys()]) {
		if (prefix === '' || key.startsWith(prefix)) cache.delete(key)
	}
}

function readSync(path) {
	if (!existsSync(path)) return { kind: 'absent', entries: [], errors: [] }
	try {
		const text = readFileSync(path, 'utf8')
		const parsed = parseMemoryText(text)
		return { kind: 'present', entries: parsed.entries, errors: parsed.errors }
	} catch (error) {
		return { kind: 'error', entries: [], errors: [], reason: error instanceof Error ? error.message : String(error) }
	}
}

function readHumanWordsSync(workspace) {
	const path = join(workspace, '.ops', 'human.json')
	if (!existsSync(path)) return { words: [], error: '' }
	try {
		const value = JSON.parse(readFileSync(path, 'utf8'))
		if (value === null || typeof value !== 'object' || !Array.isArray(value.words)) return { words: [], error: '人的话结构不是 {words:[]}' }
		return { words: value.words, error: '' }
	} catch (error) {
		return { words: [], error: error instanceof Error ? error.message : String(error) }
	}
}

function activePlanSync(workspace) {
	const dir = join(workspace, 'docs', 'team', 'plans')
	try {
		const names = readdirSync(dir).filter((name) => name.endsWith('.md')).sort()
		const active = []
		for (const name of names) {
			try {
				const plan = parsePlan(readFileSync(join(dir, name), 'utf8'))
				if (isActiveStatus(plan.status)) active.push(plan)
			} catch {
				// 坏计划不进段；计划工具会报具体错误。
			}
		}
		if (active.length > 1) return { error: `同时有 ${active.length} 份活跃计划：${active.map((plan) => plan.id).join(' / ')}` }
		return { plan: active[0] ?? null }
	} catch {
		return { plan: null }
	}
}

function planLines(plan) {
	if (plan === null) return []
	const index = plan.steps.findIndex((step) => !step.done)
	const step = index < 0 ? null : plan.steps[index]
	return [
		`计划 ${plan.id} · ${plan.status}${step === null ? ' · 全部步骤已完成' : ' · 第 ' + (index + 1) + '/' + plan.steps.length + ' 步「' + step.title + '」'}`,
		...(step === null ? [] : [`下一步验收：${step.acceptance}`]),
	]
}

/**
 * 只数数，不排序、不输出正文（ADR-002：条目是数据，段里只给计数）。
 * `includeUnreviewed` / `kinds` 两个口径与 `team_memory recall` 能取到的范围对齐：
 * 成员档本角色条目全算（自己踩的坑当场记、当场能查）；项目与 lead 的用户级只算人工来源（human/lead）。
 */
function countOf(entries, { includeUnreviewed = false, kinds = null } = {}) {
	let count = 0
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (entry?.status !== 'active') continue
		// v2：人工权威按来源判（human / lead），不再看 `reviewed`（该字段已不落盘）。
		if (!includeUnreviewed && entry.source !== 'human' && entry.source !== 'lead') continue
		if (kinds !== null && !kinds.includes(entry.kind)) continue
		count += 1
	}
	return count
}

function build(workspace, role, isLead) {
	const roots = memoryRootsOf(workspace)
	const project = readSync(memoryFilePath(roots, 'project'))
	const roleFile = isLead || role === '' ? { kind: 'absent', entries: [], errors: [] } : readSync(memoryFilePath(roots, 'role', role))
	const user = isLead ? readSync(memoryFilePath(roots, 'user')) : { kind: 'absent', entries: [], errors: [] }
	const projectCount = countOf(project.entries)
	const roleCount = isLead || role === '' ? 0 : countOf(roleFile.entries, { includeUnreviewed: true })
	const userCount = isLead ? countOf(user.entries, { kinds: ['convention', 'workflow'] }) : 0
	const human = readHumanWordsSync(workspace)
	const budgetInfo = budgetOf()
	const humanView = constraintLinesFor(human.words, { role, isLead, now: Date.now(), budget: budgetInfo })
	const humanLines = humanView.lines
	const activePlan = activePlanSync(workspace)
	const planText = planLines(activePlan.plan ?? null)
	const failures = []
	for (const [label, file] of [['项目', project], ['角色', roleFile], ['用户', user]]) {
		if (file.kind === 'error') failures.push(`${label}记忆读不到（${file.reason}）`)
		if (file.kind === 'present' && file.errors.length > 0) failures.push(`${label}记忆有 ${file.errors.length} 行读不懂，见文件`)
	}
	if (activePlan.error !== undefined) failures.push(activePlan.error)
	if (human.error !== '') failures.push('人的话读不到（' + human.error + '）')
	// 预算配置 / 坏 scope / 坏 expires_at 的提示与失败行同一落点（不静默、也不冒充空表）。
	for (const note of humanView.notes) failures.push(note)
	// 空段语义不变：没有任何一档计数、也没有 HD / 计划 / 失败行 ⇒ 不注册空段。
	if (projectCount + roleCount + userCount === 0 && humanLines.length === 0 && planText.length === 0 && failures.length === 0) return ''
	// 两档差异只剩索引行第二格（ADR-002 决策 2）：成员看本角色计数，lead 看用户级计数。
	const indexLine = isLead
		? `项目 ${basename(workspace)} · 项目记忆 ${projectCount} 条 · 用户级 ${userCount} 条`
		: `项目 ${basename(workspace)} · 项目记忆 ${projectCount} 条 · 本角色 ${roleCount} 条`
	let bodyLines = [TITLE, indexLine, ...humanLines, ...planText, ...failures]
	const footer = POINTER + '\n' + END_MARKER
	// 预算只作用于 body：footer 事后拼，指针与哨兵因此**天生不会被截断**（ADR-002 决策 6）。
	const budget = DIGEST_MAX - footer.length - 1
	let body = bodyLines.join('\n')
	if (body.length > budget && planText.length > 0) {
		// 先砍计划两行（先「下一步验收」再计划行）：计划可由 plan 工具现读，丢它不丢信息；
		// HD 是人的判断，排在计划之前、这一轮不动。
		bodyLines = bodyLines.filter((line) => !planText.includes(line))
		body = bodyLines.join('\n')
	}
	if (body.length > budget) {
		// 仍超才按行截断正文：从尾部丢（失败行 → 较旧的那条 HD），并明写去哪看真相。
		const room = budget - OVER_BUDGET_MARK.length - 1
		while (bodyLines.length > 0 && bodyLines.join('\n').length > room) bodyLines = bodyLines.slice(0, -1)
		body = bodyLines.join('\n') + (bodyLines.length > 0 ? '\n' : '') + OVER_BUDGET_MARK
	}
	return body + '\n' + footer
}

/**
 * 取常驻段文本；空字符串表示没有可展示的记忆（不注册空段）。
 * @param workspace - 工作区绝对路径。
 * @param options - `{ role, isLead }`。
 */
export function memoryDigestFor(workspace, options = {}) {
	if (typeof workspace !== 'string' || workspace === '') return ''
	const role = typeof options.role === 'string' ? options.role : ''
	const isLead = options.isLead === true
	const key = keyOf(workspace, role, isLead)
	const cached = cache.get(key)
	if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.text
	const text = build(workspace, role, isLead)
	cache.set(key, { at: Date.now(), text })
	if (cache.size > 200) {
		const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 50)
		for (const [oldKey] of oldest) cache.delete(oldKey)
	}
	return text
}
