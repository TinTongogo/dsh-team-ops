import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { importHostLlm } from '../lib/polish.js'

test('importHostLlm：普通解析失败时从 DSH_INSTALL_DIR 的 node_modules 解析宿主 LLM 包', async () => {
	const root = await mkdtemp(join(tmpdir(), 'dsh-polish-host-'))
	const pkg = join(root, 'node_modules', '@deepseek-ai', 'dsh-llm')
	await mkdir(pkg, { recursive: true })
	await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-llm', type: 'module', main: 'index.js' }))
	await writeFile(join(pkg, 'index.js'), 'export function createUserMessage() {}\nexport function BlockAssembler() {}\n')
	const previous = process.env.DSH_INSTALL_DIR
	process.env.DSH_INSTALL_DIR = root
	try {
		const mod = await importHostLlm()
		assert.equal(typeof mod.createUserMessage, 'function')
		assert.equal(typeof mod.BlockAssembler, 'function')
	} finally {
		if (previous === undefined) delete process.env.DSH_INSTALL_DIR
		else process.env.DSH_INSTALL_DIR = previous
		await rm(root, { recursive: true, force: true })
	}
})
