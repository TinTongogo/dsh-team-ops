/**
 * **产物校验工具**（U-13 S3：handler + 注册块从门面入口抽出）。
 *
 * 三项检查：编号唯一（同目录 Markdown 的声明才算重复）、故事追溯、模板要素齐全。
 * 只读工作区内产物，不写 / 删 / 移；规则表在 `state.js`（`ARTIFACT_RULES`）。
 */
import { dirname as dirNameOf, join as joinPath } from 'node:path'

import { artifactPath, failureReason, readTextSnapshot, requireEnum, requireText, resolveTarget, workspaceRootOf } from '../../lib/ledger-store.js'
import { ARTIFACT_RULES, READ_BOUNDARY, UNIQUENESS_SCAN_MAX } from './state.js'
import { textTool } from './tool-shape.js'

// ── 产物校验 ─────────────────────────────────────────────────────────────────

/** 用规则里的正则收集文本中出现的编号（去重）。 */
function idsIn(text, pattern) {
	const matched = text.match(pattern)
	if (matched === null) return []
	return [...new Set(matched)]
}

/**
 * 该行是否在「声明」编号：Markdown 标题行，或带「编号／ID」标注的行。
 * 表格行与正文里的编号只是引用（索引、关联、清单总览都会列别人的编号），不算声明。
 */
function isDeclarationLine(line) {
	return /^#{1,6}\s/.test(line) || /(编号|ID|Id)\s*[:：]/.test(line)
}

/** 该文件声明过哪些编号，按出现顺序去重。 */
function declaredIds(text, pattern) {
	const declared = []
	for (const line of text.split(/\r?\n/)) {
		if (!isDeclarationLine(line)) continue
		for (const id of idsIn(line, pattern)) if (!declared.includes(id)) declared.push(id)
	}
	return declared
}

/** 编号唯一性：扫描同目录的 Markdown，检出以声明形式重复的编号；引用不算重复。 */
async function uniquenessFindings(ctx, ownAbsPath, ids, kind, pattern) {
	const violations = []
	const warnings = []
	const directory = dirNameOf(ownAbsPath)
	let entries
	try {
		entries = await ctx.fs.listDir(await resolveTarget(ctx, directory, undefined), undefined)
	} catch (error) {
		warnings.push(`编号唯一性未校验：无法列出同目录（原因：${failureReason(error)}），本项结论为「未校验」。`)
		return { violations, warnings }
	}
	const siblings = entries.filter((entry) => entry?.type === 'file' && /\.md$/i.test(entry.name))
	if (siblings.length > UNIQUENESS_SCAN_MAX) {
		warnings.push(`同目录有 ${siblings.length} 个 Markdown 文件，本次只扫描前 ${UNIQUENESS_SCAN_MAX} 个，编号唯一性未全量校验。`)
	}
	for (const sibling of siblings.slice(0, UNIQUENESS_SCAN_MAX)) {
		const path = joinPath(directory, sibling.name)
		if (path === ownAbsPath) continue
		let text
		try {
			const snapshot = await readTextSnapshot(ctx, path, undefined)
			if (snapshot.kind !== 'present') continue
			text = snapshot.text
		} catch (error) {
			warnings.push(`编号唯一性未全量校验：${path} 读取失败（原因：${failureReason(error)}）。`)
			continue
		}
		const siblingDeclared = declaredIds(text, pattern)
		for (const id of ids) {
			if (siblingDeclared.includes(id)) {
				violations.push(`编号 ${id} 在同目录的 ${sibling.name} 里也以标题或「编号：」标注声明，违反编号唯一（对照范围：同目录 Markdown 的编号声明，未被读到的文件见 warnings）。`)
			}
		}
	}
	if (kind === 'generic' && ids.length > 1) {
		warnings.push(`通用产物里出现多个编号 ${ids.join(' / ')}，请确认哪个是本产物的编号。`)
	}
	return { violations, warnings }
}

/** 校验一个产物文件：编号唯一、故事追溯、模板要素齐全。 */
async function checkArtifact(ctx, exec, args) {
	const kind = requireEnum(args.kind, Object.keys(ARTIFACT_RULES), 'kind', 'generic')
	const requested = requireText(args.path, 'path')
	const workspace = workspaceRootOf(exec)
	const absPath = artifactPath(workspace, requested)
	const rule = ARTIFACT_RULES[kind]
	const snapshot = await readTextSnapshot(ctx, absPath, exec)
	if (snapshot.kind === 'absent') throw new Error(`产物未找到：${absPath}（kind=${kind}）。`)
	const text = snapshot.text
	const violations = []
	const warnings = []

	const mentions = idsIn(text, rule.idPattern)
	const declared = declaredIds(text, rule.idPattern)
	const ids = declared.length > 0 ? declared : mentions
	if (mentions.length === 0) violations.push(`模板要素：未找到符合 ${rule.idSpec} 的编号。`)
	if (declared.length === 0 && mentions.length > 0) {
		warnings.push('未发现标题或「编号：」标注形式的编号声明；编号唯一性按正文里首次出现的编号，对照同目录文件声明过的编号。')
	}

	for (const element of rule.elements) {
		if (!element.test(text)) violations.push(`模板要素：缺少「${element.key}」。`)
	}

	const traceOk = rule.trace.test(text)
	if (!traceOk) {
		const message = `故事追溯：缺少 ${rule.trace.spec}。`
		if (rule.trace.warnOnly) warnings.push(message)
		else violations.push(message)
	}

	const unique = await uniquenessFindings(ctx, absPath, ids, kind, rule.idPattern)
	violations.push(...unique.violations)
	warnings.push(...unique.warnings)

	return { path: absPath, kind, id: ids.length > 0 ? ids[0] : null, ids, violations, warnings }
}

/** 登记 `check_artifact`（不幂等：只由门面的 `apply` 调一次）。 */
export function registerArtifactTool(ctx) {
	ctx.tools.register(
		textTool({
			name: 'check_artifact',
			description: [
				'校验一个产物文件是否合规，返回 violations（阻断）与 warnings（提示）。',
				'三项检查：① 编号唯一 —— 编号符合 kind 规格，且不在同目录其他 Markdown 里以标题或「编号：」标注重复声明；② 故事追溯；③ 模板要素齐全。',
				'逐 kind：story 要 US-<模块>-<序号>、用户故事、验收标准、优先级与来源；testcase 要 TC-<模块>-<故事号>-<序号>、前置条件、步骤、预期结果与 US- 编号；adr 要 ADR-<序号>、背景、决策、后果、状态、关联编号；generic 要编号与标题，追溯缺失只告警。',
				'读不到的同目录文件记入 warnings 标「未校验」，不当作合规。',
				READ_BOUNDARY,
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: '工作区相对或绝对。' },
					kind: { type: 'string', enum: Object.keys(ARTIFACT_RULES), default: 'generic', description: 'story / testcase / adr / generic。' },
				},
				required: ['path'],
				additionalProperties: false,
			},
			run: (args, exec) => checkArtifact(ctx, exec, args),
		}),
	)
}
