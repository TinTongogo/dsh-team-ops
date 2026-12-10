#!/usr/bin/env node
/**
 * 决策包口径（U-16 / F-11，协调器拍板 **B：不进文件**）的机检。
 *
 * B 的判据只有三条（设计 §5.4）：
 *   ① 规则里**不再承诺** `docs/team/decisions/` 这个落点（历史 `docs/team/reports/` 不动 —— 那是当时的证据）；
 *   ② 四块模板**保留**（对话里仍然逐字给）；
 *   ③ B 的新落点句在规则里：定了记 `HD-xxx`（人的话账本）+ 看板条目引用。
 *
 * 扫的面只有 `team/**` 与 `README.md`（按卡面），**不扫** `docs/team/reports/` 与历史任务记录。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 递归收 `team/**` 下的 Markdown 与 README.md（不碰 docs/）。 */
function sources() {
	const files = [join(ROOT, 'README.md')]
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith('.')) continue
			const full = join(dir, entry.name)
			if (entry.isDirectory()) {
				walk(full)
				continue
			}
			if (entry.name.endsWith('.md')) files.push(full)
		}
	}
	walk(join(ROOT, 'team'))
	return files
}

test('规则与 README 不再承诺 docs/team/decisions/ 落点（F-11 方案 B）', () => {
	const offenders = []
	for (const file of sources()) {
		const text = readFileSync(file, 'utf8')
		for (const [index, line] of text.split('\n').entries()) {
			if (line.includes('docs/team/decisions')) offenders.push(`${file.slice(ROOT.length + 1)}:${index + 1}`)
		}
	}
	assert.deepEqual(offenders, [], '这些地方还承诺着 docs/team/decisions（B 案已删该落点）：' + offenders.join('、'))
	// B 案明确不建这个目录；真出现就是两套口径。
	assert.equal(existsSync(join(ROOT, 'docs/team/decisions')), false, 'B 案不建 docs/team/decisions/')
})

test('决策包四块模板仍在（对话里仍然逐字给）', () => {
	const text = readFileSync(join(ROOT, 'team/rules/问人与决策.md'), 'utf8')
	for (const heading of ['## 要定什么', '## 选项', '## 做错能回退吗', '## 定了之后']) {
		assert.ok(text.includes(heading), '模板的四块标题不许删：' + heading)
	}
	assert.match(text, /≤20 行/, '模板仍要写明一屏 ≤20 行')
})

test('B 的新落点句在规则里：记 HD-xxx + 看板条目引用', () => {
	const ask = readFileSync(join(ROOT, 'team/rules/问人与决策.md'), 'utf8')
	assert.match(ask, /human_words/, '要写明用 human_words（action=record）记')
	assert.match(ask, /HD-xxx/, '要写清落成 HD-xxx')
	assert.match(ask, /决策包本身不进文件/, '要写清决策包本身不进文件')
	assert.match(ask, /看板条目引用/, '定了之后要看板条目引用')
	const baseline = readFileSync(join(ROOT, 'team/BASELINE.md'), 'utf8')
	assert.match(baseline, /定了之后记 `HD-xxx`/, '契约层要给同一口径（HD-xxx）')
	assert.match(baseline, /看板条目引用/, '契约层要写看板引用')
	const board = readFileSync(join(ROOT, 'team/rules/看板与派活.md'), 'utf8')
	const row = board.split('\n').find((line) => line.includes('| 决策包 |'))
	assert.ok(row !== undefined, '落点总表里要有决策包那一行')
	assert.match(row, /HD-xxx/, '落点总表要指向 HD-xxx：' + row)
	assert.match(row, /看板条目/, '落点总表要指向看板条目：' + row)
})
