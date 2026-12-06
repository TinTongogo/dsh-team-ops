/**
 * **中文 README 的工具索引**（U-16 / F-10）：13 行，全部从**注册面**派生，不手写第二份正文。
 *
 * 列：工具名 / 何时用（描述第一句）/ 权限（固定词表）/ 边界（描述里的「边界：」第一句）。
 * 行序 = 注册顺序（gate 5 → runtime 8），因此改描述不改注册面 ⇔ 文档要刷新；
 * 检查入口是 `node scripts/docs.mjs`（`npm run docs`）。
 *
 * 边界：本模块不改工具面；描述里没有「边界：」的工具会在检查时点名（不许静默给 `—`）。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** README 里工具索引的生成块标记。 */
export const TOOL_INDEX_MARKERS = {
	begin: '<!-- TOOLS:BEGIN —— 本段由 `scripts/tool-index.mjs` 生成，别手改；改工具描述请改注册面再跑 `npm run docs:write` -->',
	end: '<!-- TOOLS:END -->',
}

/** 权限列的 5 值枚举（判定按优先级，先命中先生效）。 */
export const TOOL_PERMISSIONS = ['按 action 分（见描述）', '协调器专用', '都可用（成员只能写自己的）', '都可用（只读）', '都可用']

/** 描述里的 Markdown 装饰去掉（`**边界**：` 这类先 normalize 再抽）。 */
function plain(text) {
	return String(text ?? '')
		.replace(/\*\*/g, '')
		.replace(/`/g, '')
		.replace(/\s+/g, ' ')
		.trim()
}

/** 第一段（空行分隔）里的第一句（到 `。` / `？` / `！`；没有就整段）。 */
function firstSentence(text) {
	const paragraph = String(text ?? '').split(/\n\s*\n/)[0] ?? ''
	const sentence = /^[^。？!！]*[。？!！]/.exec(paragraph)
	return (sentence === null ? paragraph : sentence[0]).trim()
}

/** 截到 `max` 字符（超出加 `…`）。 */
function clip(text, max) {
	return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 权限列：固定词表按优先级（注册面没有逐工具的角色字段，只能从描述里已写明的门抽）。 */
export function permissionOf(description) {
	const text = plain(description)
	// 合并工具（human_words / role_admin）的权限按 action 分：描述里带这句就不再整格写「协调器专用」。
	if (text.includes('权限按 action 分')) return '按 action 分（见描述）'
	if (/只有协调者能调|只有协调器能写|只有协调器能调/.test(text)) return '协调器专用'
	if (text.includes('成员只能写自己的角色记忆')) return '都可用（成员只能写自己的）'
	if (text.includes('成员视角只读')) return '都可用（只读）'
	if (text.includes('只读')) return '都可用（只读）'
	return '都可用'
}

/** 边界列：描述里「边界：」之后的第一句（到 `。` / `；`）；没有就是 `null`（检查要红）。 */
export function boundaryOf(description) {
	const text = plain(description)
	const at = text.indexOf('边界：')
	if (at === -1) return null
	const rest = text.slice(at + '边界：'.length)
	const stop = /^[^。；]*[。；]/.exec(rest)
	const sentence = (stop === null ? rest : stop[0]).replace(/[。；]$/, '').trim()
	return sentence === '' ? null : clip(sentence, 72)
}

/** 一格表格单元：转义 `|`（否则列会错位）。 */
function cell(value) {
	return String(value).replace(/\|/g, '\\|')
}

/**
 * 渲染工具索引块（不含 README 的 `###` 标题与标记）。
 * @param tools - 注册顺序的工具对象数组（来自 {@link mountTools}）。
 * @returns markdown 文本。
 */
export function renderToolIndex(tools) {
	const rows = tools.map((tool) => {
		const boundary = boundaryOf(tool.description)
		return `| \`${tool.name}\` | ${cell(clip(plain(firstSentence(tool.description)), 72))} | ${permissionOf(tool.description)} | ${cell(boundary ?? '—')} |`
	})
	return [
		`共 **${tools.length}** 个工具（行序 = 注册顺序；摘要由注册面派生，别手改）：`,
		'',
		'| 工具 | 何时用（做什么） | 权限 | 边界（不做什么 / 写盘面） |',
		'| --- | --- | --- | --- |',
		...rows,
	].join('\n')
}

/** 取 README 里的工具索引块内容；没有标记返回 null。 */
export function extractToolIndexBlock(text) {
	const begin = text.indexOf(TOOL_INDEX_MARKERS.begin)
	const end = text.indexOf(TOOL_INDEX_MARKERS.end)
	if (begin === -1 || end === -1 || end < begin) return null
	return text.slice(begin + TOOL_INDEX_MARKERS.begin.length, end).trim()
}

/**
 * 检查 README 的工具索引块。
 * @param packageRoot - 包根。
 * @param tools - 注册顺序的工具对象。
 * @returns `{ label, path, ok, expected, current, findings }`。
 */
export function checkToolIndex(packageRoot, tools) {
	const file = join(packageRoot, 'README.md')
	let current = null
	try {
		current = extractToolIndexBlock(readFileSync(file, 'utf8'))
	} catch {
		current = null
	}
	const expected = renderToolIndex(tools).trim()
	const findings = []
	for (const tool of tools) {
		if (boundaryOf(tool.description) === null) {
			findings.push(`工具 ${tool.name}：描述里没有「边界：」句 —— 工具索引的边界列会变成「—」（请把边界写回描述）`)
		}
	}
	return { label: 'README 工具索引', path: file, ok: current === expected, expected, current, findings }
}

/** 把工具索引块写回 README（整块替换）；写入失败不静默。 */
export function writeToolIndex(packageRoot, tools) {
	const file = join(packageRoot, 'README.md')
	const text = readFileSync(file, 'utf8')
	const begin = text.indexOf(TOOL_INDEX_MARKERS.begin)
	const end = text.indexOf(TOOL_INDEX_MARKERS.end)
	if (begin === -1 || end === -1 || end < begin) {
		return { ok: false, path: file, reason: 'README 里找不到 TOOLS 生成块标记（先手工加上 BEGIN/END 两行）' }
	}
	const next = `${text.slice(0, begin + TOOL_INDEX_MARKERS.begin.length)}\n${renderToolIndex(tools)}\n${text.slice(end)}`
	if (next === text) return { ok: true, path: file, changed: false }
	writeFileSync(file, next)
	return { ok: true, path: file, changed: true }
}
