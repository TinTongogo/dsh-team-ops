#!/usr/bin/env node
/**
 * 最小必读清单（`team/BASELINE.md` 的 `READING` 生成块）与真源的一致性检查。
 *
 * 判据（U-16 / F-06）：
 *   ① 生成块 == 现算（`checkReadingGuide`）；
 *   ② `team/rules/*.md` 每一份都在表里，且首段声明的 `B-xx` 都能在 BASELINE「规则 ID」段解析到；
 *   ③ 没有细则的 `B-xx`（当前 B-01 / B-08）在块里被显式标出，不是静默漏掉；
 *   ④ 块里只有路径 / B-xx / 节名 / 尺寸，不复述细则正文。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { checkReadingGuide, extractReadingBlock, parseBaselineRuleIds, readRuleDeclarations } from '../scripts/reading-guide.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('最小必读块与现场派生一致（跑 npm run docs 应退 0）', () => {
	const check = checkReadingGuide(ROOT)
	assert.deepEqual(check.findings, [], '源字段有问题：' + check.findings.join(' / '))
	assert.equal(check.ok, true, '生成块与现算不一致：跑 `npm run docs:write` 刷新')
})

test('6 份细则都在表里，且每份的 B-xx 声明都能在「规则 ID」段解析到', () => {
	const baseline = readFileSync(join(ROOT, 'team/BASELINE.md'), 'utf8')
	const block = extractReadingBlock(baseline)
	assert.ok(block !== null, 'BASELINE 里要有 READING 生成块')
	const ruleIds = parseBaselineRuleIds(baseline)
	assert.ok(ruleIds.size >= 10, '规则 ID 段要能解析出 B-01…B-10：' + ruleIds.size)
	const rules = readRuleDeclarations(ROOT)
	const files = readdirSync(join(ROOT, 'team/rules')).filter((name) => name.endsWith('.md'))
	assert.equal(rules.length, files.length, '细则文件数 = 现场 .md 文件数')
	assert.equal(rules.length, 6, '当前细则应为 6 份')
	for (const rule of rules) {
		assert.ok(rule.declared.length > 0, `${rule.file} 首段要声明「本文件展开契约层 B-xx…」`)
		for (const id of rule.declared) assert.ok(ruleIds.has(id), `${rule.file} 声明的 ${id} 在规则 ID 段里不存在`)
		assert.ok(block.includes(`\`${rule.file}\``), `块里要列出 ${rule.file}`)
	}
})

test('没有细则的 B-xx 在块里被显式标出（当前 B-01 / B-08）', () => {
	const baseline = readFileSync(join(ROOT, 'team/BASELINE.md'), 'utf8')
	const block = extractReadingBlock(baseline)
	const ruleIds = parseBaselineRuleIds(baseline)
	const declared = new Set(readRuleDeclarations(ROOT).flatMap((rule) => rule.declared))
	const withoutRules = [...ruleIds.keys()].filter((id) => !declared.has(id))
	assert.deepEqual(withoutRules.sort(), ['B-01', 'B-08'], '当前没有细则的应是 B-01 / B-08：' + withoutRules.join(','))
	for (const id of withoutRules) assert.ok(block.includes(id), '块里要显式标出没有细则的 ' + id)
	assert.match(block, /没有细则文件/, '要有一句说明这些 B-xx 的正文就在契约层')
})

test('块不复述细则正文：不含细则里的一级标题', () => {
	const baseline = readFileSync(join(ROOT, 'team/BASELINE.md'), 'utf8')
	const block = extractReadingBlock(baseline)
	for (const name of readdirSync(join(ROOT, 'team/rules')).filter((file) => file.endsWith('.md'))) {
		const text = readFileSync(join(ROOT, 'team/rules', name), 'utf8')
		for (const heading of text.match(/^## .+$/gm) ?? []) {
			assert.ok(!block.includes(heading.trim()), `块的正文不该复述细则小节：${name} 的「${heading.trim()}」`)
		}
	}
})
