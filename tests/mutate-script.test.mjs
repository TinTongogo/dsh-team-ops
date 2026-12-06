#!/usr/bin/env node
/**
 * `scripts/mutate.mjs` 的四条子进程用例（U-21）。
 *
 * 全部在**临时目录**里跑（没有 `.git`），验证脚本不依赖 git、且任何出口都不把变异留在工作区：
 *   ① 有效变异（测试必红）⇒ exit 0、文件已还原（sha256 相同）；
 *   ② 无效变异（测试仍绿）⇒ exit 1、文件已还原；
 *   ③ `--find` 命中两次 ⇒ exit 2、文件一个字节没动；
 *   ④ 工作区外的 `--file` ⇒ exit 2、文件一个字节没动。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'mutate.mjs')
const sha256Of = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

/** 一个**没有 `.git`**、但有一份模块 + 一条会按值红/绿的测试的临时工作区。 */
function tempWorkspace() {
	const dir = mkdtempSync(join(tmpdir(), 'mutate-ws-'))
	writeFileSync(join(dir, 'mod.mjs'), 'export function value() {\n\treturn 1\n}\n')
	writeFileSync(
		join(dir, 'mod.test.mjs'),
		"import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { value } from './mod.mjs'\n\ntest('值是 1', () => {\n\tassert.equal(value(), 1)\n})\n",
	)
	return dir
}

/** 跑脚本（子进程；cwd = 临时工作区，证明不依赖本仓库与 .git）。 */
function runMutate(cwd, args) {
	return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', timeout: 60_000 })
}

test('① 有效变异（测试必红）⇒ exit 0，文件已按 sha256 还原，且不依赖 git', () => {
	const dir = tempWorkspace()
	const file = join(dir, 'mod.mjs')
	try {
		assert.equal(existsSync(join(dir, '.git')), false, '前提：临时目录没有 .git')
		const before = sha256Of(file)
		const result = runMutate(dir, ['--file', 'mod.mjs', '--find', 'return 1', '--replace', 'return 2', '--test', 'mod.test.mjs'])
		assert.equal(result.status, 0, `咬住应退 0：${result.stdout}${result.stderr}`)
		assert.match(result.stdout, /变异被测试咬住/)
		assert.equal(sha256Of(file), before, '退出前必须还原到原文件（sha256 相同）')
		assert.match(readFileSync(file, 'utf8'), /return 1/, '文件内容也要回到原样')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('② 无效变异（测试仍绿）⇒ exit 1，文件已还原', () => {
	const dir = tempWorkspace()
	const file = join(dir, 'mod.mjs')
	try {
		const before = sha256Of(file)
		const result = runMutate(dir, ['--file', 'mod.mjs', '--find', 'return 1', '--replace', 'return 1 // 注释级变异', '--test', 'mod.test.mjs'])
		assert.equal(result.status, 1, `未被咬住应退 1：${result.stdout}${result.stderr}`)
		assert.match(result.stderr, /变异未被测试咬住/)
		assert.equal(sha256Of(file), before, '即使没咬住也必须还原（sha256 相同）')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('③ --find 命中两次 ⇒ exit 2，文件一个字节没动', () => {
	const dir = tempWorkspace()
	const file = join(dir, 'dup.mjs')
	try {
		writeFileSync(file, 'const a = 1;\nconst b = 1;\nexport const v = a + b;\n')
		const before = sha256Of(file)
		const result = runMutate(dir, ['--file', 'dup.mjs', '--find', '= 1;', '--replace', '= 2;', '--test', 'mod.test.mjs'])
		assert.equal(result.status, 2, `find 不唯一应退 2：${result.stdout}${result.stderr}`)
		assert.match(result.stderr, /恰好命中 1 次/)
		assert.equal(sha256Of(file), before, '拒执行时一个字节都不许写')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('④ 工作区外的 --file ⇒ exit 2，文件一个字节没动', () => {
	const workspace = tempWorkspace()
	const outside = mkdtempSync(join(tmpdir(), 'mutate-out-'))
	const outsideFile = join(outside, 'target.mjs')
	try {
		writeFileSync(outsideFile, 'export const value = 7\n')
		const before = sha256Of(outsideFile)
		const result = runMutate(workspace, ['--file', outsideFile, '--find', '7', '--replace', '8', '--test', 'mod.test.mjs'])
		assert.equal(result.status, 2, `越界文件应退 2：${result.stdout}${result.stderr}`)
		assert.match(result.stderr, /只接受当前工作区内的文件/)
		assert.equal(sha256Of(outsideFile), before, '越界路径一个字节都不许动')
	} finally {
		rmSync(workspace, { recursive: true, force: true })
		rmSync(outside, { recursive: true, force: true })
	}
})

test('⑤ --test 指向不存在的文件 ⇒ exit 2，文件一个字节没动', () => {
	const dir = tempWorkspace()
	const file = join(dir, 'mod.mjs')
	try {
		const before = sha256Of(file)
		const result = runMutate(dir, ['--file', 'mod.mjs', '--find', 'return 1', '--replace', 'return 2', '--test', 'not-there.test.mjs'])
		assert.equal(result.status, 2, `测试文件不存在应退 2（不许把加载失败当咬住）：${result.stdout}${result.stderr}`)
		assert.match(result.stderr, /--test 必须指向一个\*\*存在的文件\*\*/)
		assert.equal(sha256Of(file), before, '拒执行时文件未动')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('⑥ --test 语法坏 ⇒ exit 2，文件已还原（不把 SyntaxError 当咬住）', () => {
	const dir = tempWorkspace()
	const file = join(dir, 'mod.mjs')
	try {
		writeFileSync(join(dir, 'bad.test.mjs'), 'const x = ;\n')
		const before = sha256Of(file)
		const result = runMutate(dir, ['--file', 'mod.mjs', '--find', 'return 1', '--replace', 'return 2', '--test', 'bad.test.mjs'])
		assert.equal(result.status, 2, `语法坏应退 2（加载失败不是断言失败）：${result.stdout}${result.stderr}`)
		assert.match(result.stderr, /测试没跑完|加载失败/)
		assert.equal(sha256Of(file), before, '退出前必须还原到原文件（sha256 相同）')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('⑦ --file 是工作区内软链、指向工作区外 ⇒ exit 2，外部文件未动', () => {
	const workspace = tempWorkspace()
	const outside = mkdtempSync(join(tmpdir(), 'mutate-link-out-'))
	const outsideFile = join(outside, 'target.mjs')
	try {
		writeFileSync(outsideFile, 'export const value = 9\n')
		symlinkSync(outsideFile, join(workspace, 'link.mjs'))
		const before = sha256Of(outsideFile)
		const result = runMutate(workspace, ['--file', 'link.mjs', '--find', 'value = 9', '--replace', 'value = 10', '--test', 'mod.test.mjs'])
		assert.equal(result.status, 2, `软链真实路径越界应退 2：${result.stdout}${result.stderr}`)
		assert.match(result.stderr, /只接受当前工作区内的文件/)
		assert.equal(sha256Of(outsideFile), before, '外部文件一个字节都不许动')
	} finally {
		rmSync(workspace, { recursive: true, force: true })
		rmSync(outside, { recursive: true, force: true })
	}
})
