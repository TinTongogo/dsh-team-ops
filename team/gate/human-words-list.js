/**
 * **人的话 · 列表**（U-13 S2 的续拆：单文件 ≤ 约 275 行，handler 按工具分文件）。
 *
 * `human_words`（action=list）的读侧：作用域可见性（lead 全量 / 成员 global + 本角色）与 Markdown 表渲染。
 * 内容判定在 `lib/human-constraints.js`（`filterWordsForView` / `parseScopeFilter` / `scopesOf`）。
 */
import { filterWordsForView, parseScopeFilter, scopesOf } from '../../lib/human-constraints.js'
import { collectionOf, foreignWriterWarnings, ledgerPath, optionalText, readLedger, requireEnum, workspaceRootOf } from '../../lib/ledger-store.js'
import { legacyLayoutHintOf } from '../../lib/ops-files.js'
import { readRoster } from '../../lib/roster.js'
import { agentNameInfoOf } from '../../lib/agent-name.js'
import * as NL from '../native-layer.js'
import { coordinatorCheckOf } from './coordinator.js'
import { HUMAN_KIND_LABEL, HUMAN_KINDS, LEDGER_FILE } from './state.js'

/** Markdown 表里的状态标签（工具输出用；不是面板）。 */
const HUMAN_STATUS_LABEL = { active: '生效', superseded: '已被取代', revoked: '已撤销', expired: '已过期' }

/**
 * 调用者的角色（成员视角用）：成员名 → 角色 id，来源与 ADR-001 同一口径
 * （`agentNameInfoOf` 读宿主名册 + `NL.roleOfName` 按 `<角色>-<序号>` 反读 + `readRoster` 现场名册）。
 * 读不出就返回空串，由调用方决定降级（成员只读 global）——**不猜角色**。
 */
function callerRoleOf(ctx, exec) {
	const workspace = workspaceRootOf(exec)
	const info = agentNameInfoOf(ctx, exec?.agent)
	if (info.name === '') return { role: '', name: '', error: info.error || '成员名读不出' }
	const roleIds = readRoster([], { includeUser: true, workspace }).roles.map((role) => role.id)
	const role = NL.roleOfName(info.name, roleIds)
	return { role, name: info.name, error: role === '' ? `成员名 "${info.name}" 反读不出角色` : '' }
}

/** 渲染「人的话」Markdown 表；单元格里的竖线转义，避免表格错列。 */
function renderHumanTable(words) {
	const header = '| 编号 | 类别 | 作用域 | 状态 | 人说的话 | 理由 | 记录人 | 记录时间 |'
	const divider = '| --- | --- | --- | --- | --- | --- | --- | --- |'
	const cell = (value) => String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
	const rows = words.map(
		(word) =>
			`| ${cell(word.id)} | ${cell(HUMAN_KIND_LABEL[word.kind] ?? word.kind)} | ${cell(scopesOf(word).scopes.join(' / '))} | ${cell(HUMAN_STATUS_LABEL[word.status] ?? word.status)} | ${cell(word.text)} | ${cell(word.reason)} | ${cell(word.by)} | ${cell(word.at)} |`,
	)
	const body = rows.length === 0 ? ['| — | — | （本筛选下没有记录） | — | — | — |'] : rows
	return [header, divider, ...body].join('\n')
}

/**
 * 列出人说过的话；按类筛选是可选的；只读，不入队。
 *
 * 「读不到」分两档，且**两档不许互相顶替**：
 *   · 文件不在（结构化「未找到」）⇒ 按空文件回答，并在告警里写明这是**按需建立**的正常状态；
 *   · 文件在但读不成 / JSON 坏 / `words` 不是数组 ⇒ 引擎按既有口径抛读取失败，工具回
 *     `{ok:false}`。**不降级成空文件** —— 那会把「读不到」说成「人没说过」。
 * `kind` 给了空串等同于不给（未筛选）；给了枚举外的取值当场拒收，不静默收下 ——
 * 静默收下的后果是筛出来的集合悄悄少了一批，而调用方以为筛过了。
 */
export async function listHumanWords(ctx, exec, args) {
	const requested = optionalText(args.kind, 'kind')
	const kind = requested === undefined || requested === '' ? undefined : requireEnum(requested, HUMAN_KINDS, 'kind')
	const requestedStatus = optionalText(args.status, 'status')
	const status = requestedStatus === undefined || requestedStatus === '' ? 'all' : requireEnum(requestedStatus, ['all', 'active', 'superseded', 'revoked', 'expired'], 'status')
	// 修订 1：scope 接受单值或数组；形状判定的唯一正文在 `parseScopeFilter`（gate 不另写一份）。
	const rawScope = args.scope
	const wantedScope = parseScopeFilter(rawScope)
	if (wantedScope.invalid) throw new Error('scope 只认 all / global / role:<角色 id>，或它们的非空数组（数组不许含 all）。')
	const scopeInputWasArray = Array.isArray(rawScope)
	// **lead 全量；成员只有 global + 本角色**（ADR-003 决策 6）。判档沿用协调者门那一条唯一判据。
	const isLead = coordinatorCheckOf(ctx, exec?.agent, { tool: 'human_words action=list', why: '读全量' }).ok === true
	const warnings = []
	let role = ''
	if (!isLead) {
		const caller = callerRoleOf(ctx, exec)
		role = caller.role
		if (role === '') warnings.push(`角色反读不出（${caller.error}）：成员视角只返回 global 那部分 —— 不把「读不出角色」当成「没有角色约束」。`)
		// 成员：请求里每个元素都必须是 global 或本角色；含别的角色 ⇒ 拒收并列出违例值。
		const violations = wantedScope.values.filter((value) => value !== 'global' && value !== 'role:' + role)
		if (violations.length > 0) {
			return { ok: false, error: `成员只能读 global + 本角色（role:${role === '' ? '（读不出）' : role}）：不能读 ${violations.join(' / ')}。要看别的角色作用域请回给协调者。` }
		}
	}
	const workspace = workspaceRootOf(exec)
	// **读路径不迁移旧布局**（U-23a / SEC-06）：只给一句提示，`.ops/` 与旧文件都不动。
	const legacyHint = legacyLayoutHintOf(workspace)
	if (legacyHint !== null) warnings.push(legacyHint)
	const absPath = ledgerPath(workspace, LEDGER_FILE.human)
	const snapshot = await readLedger(ctx, absPath, exec)
	const warningsForeign = foreignWriterWarnings(snapshot.kind === 'absent' ? null : snapshot.value)
	if (snapshot.kind === 'absent') {
		warnings.push(`人的话记录尚未建立：${absPath}；当前按空文件回答 —— 这份文件按需建立，没记过任何一条时它本来就不存在（这不等于「读不到」）。`)
	}
	const words = snapshot.kind === 'absent' ? [] : collectionOf(snapshot.value, absPath, 'words')
	const view = filterWordsForView(words, { role, isLead, kind, scope: wantedScope.filter === 'all' ? 'all' : wantedScope.values, status, now: Date.now() })
	// 回执里的 scope 写**解析后的可见范围**：成员传 all 时如实给 global + role:<id>；
	// 过滤值按调用方形状回显（数组保持数组，数组元素已去重）。
	const resolvedScope =
		wantedScope.filter === 'all'
			? isLead
				? 'all'
				: role === ''
					? 'global'
					: 'global + role:' + role
			: scopeInputWasArray
				? wantedScope.values
				: wantedScope.values[0]
	return {
		file: absPath,
		total: words.length,
		matched: view.rows.length,
		kind: kind ?? 'all',
		scope: resolvedScope,
		status,
		role: isLead ? 'all' : role,
		counts: view.counts,
		words: view.rows,
		markdown: renderHumanTable(view.rows),
		warnings: [...warnings, ...warningsForeign, ...view.notes],
	}
}

