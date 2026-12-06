#!/usr/bin/env node
/**
 * 英文概览（`README.en.md`）与代码之间的对应关系 —— 同一事实两处，就得配一条机械检查。
 *
 * 为什么要有这一条：中文 README 是正文，英文那份是给评审读的精简页。它抄了两类会漂的事实：
 *   ① **工具清单**（16 个工具的名字与职责）—— 代码里加一个 / 改名一个，英文表不会报错，只会悄悄过期；
 *   ② **角色数**（"19 roles ship with the package"）—— 角色增删时同理。
 * ② 已经用「从 `lib/roster.js` 生成」解决（两份 README 的块都由一份现场枚举渲染）；① 无法生成，
 * 所以用下面的断言把「表 = 源码注册」钉住：多一个、少一个都红。
 *
 * 判据：
 *   ① `README.en.md` 的 `## Tools` 表第一列（反引号里的名字）= 源码里 `textTool({ name: '…' })` 注册的名字集合；
 *   ② 两份 README 的 `ROSTER` 生成块都与现场枚举一致（忘了跑 `npm run roster:write` 会红）。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { PACKAGED_ROLES_ROOT, checkRoster, extractRosterBlock, readRoster } from '../lib/roster.js'
import { extractToolIndexBlock, TOOL_PERMISSIONS } from '../scripts/tool-index.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const README_EN = join(ROOT, 'README.en.md')

/**
 * 源码里注册的工具名：`textTool({ name: '…' })`。
 * @returns {Set<string>} 工具名集合。
 */
function registeredTools() {
	const names = new Set()
	for (const dir of ['team', 'lib']) {
		// **递归**：U-13 之后工具注册面按工具族下沉到 `team/gate/`、`team/runtime/`，
		// 平铺收集会漏掉子目录（漏掉就是"表里多出"的假红/假绿）。
		for (const file of readdirSync(join(ROOT, dir), { recursive: true })) {
			if (typeof file !== 'string' || !file.endsWith('.js')) continue
			const source = readFileSync(join(ROOT, dir, file), 'utf8')
			for (const matched of source.matchAll(/textTool\(\{\s*\n?\s*name: '([a-z_]+)'/g)) names.add(matched[1])
		}
	}
	return names
}

/**
 * `README.en.md` 的 `## Tools` 表里第一列的工具名。
 * @returns {Set<string>} 文档里写出来的工具名。
 */
function documentedTools() {
	const lines = readFileSync(README_EN, 'utf8').split('\n')
	const start = lines.findIndex((line) => /^##\s+Tools\b/.test(line))
	assert.notEqual(start, -1, 'README.en.md 里找不到 `## Tools` 一节')
	const names = new Set()
	for (const line of lines.slice(start + 1)) {
		if (/^##\s/.test(line)) break
		const cell = /^\|\s*`([a-z_]+)`\s*\|/.exec(line)
		if (cell !== null) names.add(cell[1])
	}
	return names
}

test('英文工具表与源码注册的工具一一对应（多一个 / 少一个都红）', () => {
	const registered = [...registeredTools()].sort()
	const documented = [...documentedTools()].sort()
	assert.ok(registered.length >= 13, '扫到的已注册工具太少，检查可能失效：' + registered.length)
	const missing = registered.filter((name) => !documented.includes(name))
	const extra = documented.filter((name) => !registered.includes(name))
	assert.deepEqual(
		{ missing, extra },
		{ missing: [], extra: [] },
		'英文工具表与代码对不上 —— 表里缺：' + missing.join(' / ') + '；表里多出：' + extra.join(' / '),
	)
})

test('两份 README 的角色生成块都与现场枚举一致（角色增删后要跑 npm run roster:write）', () => {
	const drifted = checkRoster().filter((target) => !target.ok)
	assert.deepEqual(
		drifted.map((target) => target.label),
		[],
		'这些生成块与现场不一致：' + drifted.map((target) => target.label).join(' / '),
	)
})

test('中文 README 角色索引：19 行三列、id 升序、与现场枚举/运行时枚举一致（S1 / F-09）', async () => {
	const text = readFileSync(join(ROOT, 'README.md'), 'utf8')
	const block = extractRosterBlock(text)
	assert.ok(block !== null, 'README.md 里要有 ROSTER 生成块')
	assert.match(block, /\| 角色 \| 一句话定位（对什么负责） \| 何时找它 \|/, '三列表头要在：' + block.slice(0, 200))
	const rows = block.split('\n').filter((line) => /^\|\s*`[^`]+`\s*\|/.test(line))
	const roster = readRoster([], { includeUser: false })
	assert.equal(rows.length, roster.roles.length, `中文角色表要恰好 ${roster.roles.length} 行：` + rows.length)
	const ids = []
	for (const row of rows) {
		// 反引号里的 id 是第一格；行内竖线按「未转义」切（单元格里的 `|` 已由生成器转义）。
		const cells = row.replace(/^\|/, '').replace(/\|\s*$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim())
		assert.equal(cells.length, 3, '每行三格：' + row)
		const idMatch = /^`([^`]+)`$/.exec(cells[0])
		assert.ok(idMatch !== null, '第一格是反引号包住的角色 id：' + cells[0])
		ids.push(idMatch[1])
		for (const [index, cell] of cells.entries()) {
			assert.ok(cell !== '' && cell !== '—', `第 ${index + 1} 格不许为空（缺字段要先报红再由角色 owner 补）：` + row)
		}
		assert.ok(cells[1].length <= 121, '定位 ≤120 字符（含截断省略号）：' + cells[1])
		assert.ok(cells[2].length <= 81, '何时找它 ≤80 字符（含截断省略号）：' + cells[2])
	}
	const expectedIds = roster.roles.map((role) => role.id)
	assert.deepEqual(ids, expectedIds, '表里的 id 与现场枚举（包内）逐条、按升序相等')
	// 与运行时枚举对齐（显式包内根，不掺本机用户根）：文档枚举必须是运行时枚举的子集。
	const { roleCatalog } = await import('../lib/role-store.js')
	const runtimeIds = roleCatalog(PACKAGED_ROLES_ROOT)
	for (const id of ids) assert.ok(runtimeIds.includes(id), `运行时枚举里必须有角色 ${id}：` + runtimeIds.join(','))
})

test('中文 README 工具索引：18 行、顺序=注册顺序、与注册面/英文表名字集合相等（S2 / F-10）', async () => {
	const { mountTools } = await import('../scripts/mounted-tools.mjs')
	const { tools } = mountTools()
	const text = readFileSync(join(ROOT, 'README.md'), 'utf8')
	const block = extractToolIndexBlock(text)
	assert.ok(block !== null, 'README.md 里要有 TOOLS 生成块')
	const rows = block.split('\n').filter((line) => /^\|\s*`[a-z_]+`\s*\|/.test(line))
	assert.equal(rows.length, tools.length, `中文工具表要恰好 ${tools.length} 行：` + rows.length)
	const names = []
	for (const row of rows) {
		const cells = row.replace(/^\|/, '').replace(/\|\s*$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim())
		assert.equal(cells.length, 4, '每行四格：' + row)
		const nameMatch = /^`([a-z_]+)`$/.exec(cells[0])
		assert.ok(nameMatch !== null, '第一格是反引号包住的工具名：' + cells[0])
		names.push(nameMatch[1])
		for (const [index, cell] of cells.entries()) {
			assert.ok(cell !== '' && cell !== '—', `第 ${index + 1} 格不许为空：` + row)
		}
		assert.ok(TOOL_PERMISSIONS.includes(cells[2]), '权限必须是固定词表之一：' + cells[2])
	}
	assert.deepEqual(names, tools.map((tool) => tool.name), '行序必须等于注册顺序（gate 6 → runtime 12）')
	const expected = new Set(tools.map((tool) => tool.name))
	assert.deepEqual([...documentedTools()].sort(), [...expected].sort(), '英文手写工具表与注册面的名字集合必须相等')
})
