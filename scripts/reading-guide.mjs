/**
 * **最小必读清单的生成与检查**（U-16 / F-06）。
 *
 * 生成什么：`team/BASELINE.md` 顶部的一个 `READING:BEGIN/END` 生成块（`### 阅读顺序（最小必读）`）。
 * 内容全部现算，**不手写数字、不复述正文**：
 *   · `ROLE.md`（本角色全文）与 `BASELINE.md`（全文）是必读，字节/行数从磁盘现取；
 *   · `team/rules/*.md` **0 份必读**，只在动作落在某个 `B-xx` 且契约那句不够时按需打开；
 *   · 表里「细则文件 → B-xx → 对应契约节」三项都来自两处已有真源：
 *       细则首段（前 8 行）的「本文件展开契约层 B-xx…」声明
 *       + BASELINE 的「规则 ID」代码块（B-xx ↔ 节名）；
 *   · 没有细则的 B-xx = 上面两组的差集（现算，当前是 B-01 / B-08）。
 *
 * 边界：只读 `team/rules` 与 `BASELINE.md`、只写 BASELINE 的生成块；不改任何条号与节标题。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** BASELINE 里阅读清单的生成块标记。 */
export const READING_MARKERS = {
	begin: '<!-- READING:BEGIN —— 本段由 `scripts/reading-guide.mjs` 生成，别手改；改阅读层级请改细则首段（前 8 行）与本文件「规则 ID」段，再跑 `npm run docs:write` -->',
	end: '<!-- READING:END -->',
}

const RULES_DIR = 'team/rules'

/** 解析 BASELINE 的「规则 ID」代码块：`B-xx 节名`（同一行可有多组，按 2+ 空格分组）。 */
export function parseBaselineRuleIds(baselineText) {
	const at = baselineText.indexOf('**规则 ID**')
	if (at === -1) return new Map()
	const fenceAt = baselineText.indexOf('```', at)
	const fenceEnd = fenceAt === -1 ? -1 : baselineText.indexOf('```', fenceAt + 3)
	if (fenceAt === -1 || fenceEnd === -1) return new Map()
	const ids = new Map()
	for (const line of baselineText.slice(fenceAt + 3, fenceEnd).split('\n')) {
		for (const chunk of line.split(/\s{2,}/)) {
			const matched = /^(B-\d{2})\s+(.+)$/.exec(chunk.trim())
			if (matched !== null) ids.set(matched[1], matched[2].trim())
		}
	}
	return ids
}

/** 解析一份细则首段（前 8 行）里声明的 `B-xx`。 */
export function declarationOf(ruleText) {
	const head = ruleText.split('\n').slice(0, 8).join('\n')
	const line = head.split('\n').find((row) => row.includes('本文件展开契约层'))
	if (line === undefined) return []
	return [...new Set(line.match(/B-\d{2}/g) ?? [])]
}

/** 读 `team/rules/*.md`：返回 `[{ name, file, path, bytes, declared }]`（按文件名排序）。 */
export function readRuleDeclarations(packageRoot) {
	const dir = join(packageRoot, RULES_DIR)
	return readdirSync(dir)
		.filter((name) => name.endsWith('.md'))
		.sort()
		.map((name) => {
			const path = join(dir, name)
			const text = readFileSync(path, 'utf8')
			return {
				name,
				file: `${RULES_DIR}/${name}`,
				path,
				bytes: statSync(path).size,
				declared: declarationOf(text),
			}
		})
}

/** 人类可读的 KB（一位小数；`36.9 KB` 这种）。 */
function kb(bytes) {
	return `${(bytes / 1024).toFixed(1)} KB`
}

/**
 * 渲染最小必读块（不含标记）。
 * @param input - `{ baselineBytes, baselineLines, rules, ruleIds }`。
 * @returns markdown 文本（含 `### 阅读顺序（最小必读）` 标题）。
 */
export function renderReadingGuide({ baselineBytes, baselineLines, rules, ruleIds }) {
	const withRules = rules.filter((rule) => rule.declared.length > 0)
	const declaredSet = new Set(withRules.flatMap((rule) => rule.declared))
	const withoutRules = [...ruleIds.keys()].filter((id) => !declaredSet.has(id))
	const sortedRules = [...withRules].sort((a, b) => (a.declared[0] ?? '').localeCompare(b.declared[0] ?? ''))
	const tableRows = sortedRules.map((rule) => {
		const ids = rule.declared.join(' / ')
		const sections = rule.declared.map((id) => ruleIds.get(id) ?? id).join(' / ')
		return `| \`${rule.file}\` | ${ids} | ${sections} |`
	})
	return [
		'### 阅读顺序（最小必读）',
		'',
		'1. **`team/roles/<id>/ROLE.md`（全文）** —— 四段：视角 / 检查表 / 落点 / 边界；路径在系统提示的「团队身份」段。',
		`2. **本文件（全文，${baselineBytes.toLocaleString('en-US')} B / ${baselineLines} 行）** —— 契约层，判据以它为准；节名与 \`B-xx\` 见上「规则 ID」段。`,
		`3. **细则不是必读**：只有当你正在做的动作落在下表那个 \`B-xx\`、而契约那一句不够时，才打开对应那一份（合计约 ${kb(rules.reduce((sum, rule) => sum + rule.bytes, 0))}）：`,
		'',
		'| 细则文件 | 展开的 B-xx | 什么时候打开（对应契约节） |',
		'| --- | --- | --- |',
		...tableRows,
		'',
		withoutRules.length === 0
			? '（每个 `B-xx` 都有细则文件。）'
			: `（${withoutRules.map((id) => `${id} ${ruleIds.get(id) ?? ''}`.trim()).join(' / ')} 没有细则文件：契约层本身即正文。）`,
	].join('\n')
}

/** 取 BASELINE 里的阅读清单块；没有标记返回 null。 */
export function extractReadingBlock(text) {
	const begin = text.indexOf(READING_MARKERS.begin)
	const end = text.indexOf(READING_MARKERS.end)
	if (begin === -1 || end === -1 || end < begin) return null
	return text.slice(begin + READING_MARKERS.begin.length, end).trim()
}

/**
 * 生成块里的「本文件多少 B / 多少行」是**文件自己的尺寸**，而写回生成块又会改变尺寸 ——
 * 这里迭代到不动点（通常 2 轮），`--check` 与 `--write` 用同一个不动点，于是写后检查不会自相矛盾。
 * @returns `{ block, baseline }`：`block` 是该尺寸下应有的块内容，`baseline` 是写回后的完整文件。
 */
function fixedPointOf(packageRoot, baselineText) {
	const begin = baselineText.indexOf(READING_MARKERS.begin)
	const end = baselineText.indexOf(READING_MARKERS.end)
	if (begin === -1 || end === -1 || end < begin) return { block: null, baseline: baselineText }
	const before = baselineText.slice(0, begin + READING_MARKERS.begin.length)
	const after = baselineText.slice(end)
	let baseline = baselineText
	let block = ''
	for (let round = 0; round < 5; round += 1) {
		block = renderReadingGuide({
			baselineBytes: Buffer.byteLength(baseline, 'utf8'),
			baselineLines: baseline.split('\n').length - 1,
			rules: readRuleDeclarations(packageRoot),
			ruleIds: parseBaselineRuleIds(baseline),
		}).trim()
		const next = `${before}\n${block}\n${after}`
		if (next === baseline) break
		baseline = next
	}
	return { block, baseline }
}

/**
 * 检查最小必读块。
 * @param packageRoot - 包根。
 * @returns `{ label, path, ok, expected, current, findings }`。
 */
export function checkReadingGuide(packageRoot) {
	const file = join(packageRoot, 'team/BASELINE.md')
	const baseline = readFileSync(file, 'utf8')
	const ruleIds = parseBaselineRuleIds(baseline)
	const rules = readRuleDeclarations(packageRoot)
	const findings = []
	// ① 每份细则都必须声明 B-xx，且声明的 B-xx 必须能在「规则 ID」段解析到。
	for (const rule of rules) {
		if (rule.declared.length === 0) findings.push(`细则 ${rule.file}：首段（前 8 行）没有「本文件展开契约层 B-xx…」声明`)
		for (const id of rule.declared) {
			if (!ruleIds.has(id)) findings.push(`细则 ${rule.file}：声明的 ${id} 在 BASELINE「规则 ID」段里找不到（级联断链）`)
		}
	}
	const { block: expected } = fixedPointOf(packageRoot, baseline)
	const current = extractReadingBlock(baseline)
	return { label: 'BASELINE 最小必读清单', path: file, ok: current === expected, expected, current, findings }
}

/** 把最小必读块写回 BASELINE（整块替换，含尺寸不动点）；没有标记就报错。 */
export function writeReadingGuide(packageRoot) {
	const file = join(packageRoot, 'team/BASELINE.md')
	const baseline = readFileSync(file, 'utf8')
	const { baseline: next } = fixedPointOf(packageRoot, baseline)
	if (extractReadingBlock(next) === null) {
		return { ok: false, path: file, reason: 'BASELINE 里找不到 READING 生成块标记（先手工加上 BEGIN/END 两行）' }
	}
	if (next === baseline) return { ok: true, path: file, changed: false }
	writeFileSync(file, next)
	return { ok: true, path: file, changed: true }
}
