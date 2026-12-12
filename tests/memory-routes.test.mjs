#!/usr/bin/env node
/**
 * 记忆面板 HTTP 面 v2（HD-051 S2）：只列 active；唯一写动作是 `delete`（永久删除）；
 * 退役 / 复核端点返回 410，不再产生 retired / archived 状态。
 */
import './isolate.mjs'
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resetIsolatedHome } from './isolate.mjs'

import { createMemoryRoutes } from '../lib/memory-routes.js'
import { memoryFilePath, memoryRootsOf, serializeMemory, validateMemoryEntry } from '../lib/memory-store.js'

beforeEach(resetIsolatedHome)

function makeFs() {
	const pathOf = (target) => (typeof target === 'string' ? target : target?.path)
	return {
		async resolve(path) {
			return { path, displayPath: path }
		},
		async stat(target) {
			try {
				const info = statSync(pathOf(target))
				return { type: info.isDirectory() ? 'directory' : 'file', size: info.size }
			} catch (error) {
				if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
				throw error
			}
		},
		async readText(target) {
			return readFileSync(pathOf(target), 'utf8')
		},
		async writeText(target, data) {
			mkdirSync(dirname(pathOf(target)), { recursive: true })
			writeFileSync(pathOf(target), data)
		},
		processPath(target) {
			return pathOf(target)
		},
	}
}

function makeRes() {
	const captured = { status: 0, body: '' }
	return {
		captured,
		res: {
			writeHead(status) {
				captured.status = status
			},
			end(body) {
				captured.body = body
			},
		},
	}
}

function reqOf(method, url, body) {
	const payload = body === undefined ? '' : JSON.stringify(body)
	return {
		method,
		url,
		on(event, handler) {
			if (event === 'data') handler(Buffer.from(payload))
			if (event === 'end') handler()
			return this
		},
	}
}

function env({ lead = true } = {}) {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-memroutes-v2-'))
	mkdirSync(join(workspace, '.ops'), { recursive: true })
	const roots = memoryRootsOf(workspace)
	const path = memoryFilePath(roots, 'project')
	mkdirSync(dirname(path), { recursive: true })
	const entries = [
		validateMemoryEntry({ id: 'M-00000001', kind: 'decision', at: '2026-12-06T00:00:00.000Z', confidence: 'high', tags: ['v2'], evidence: 'docs/design/memory-active-only-001.md#二', source: 'lead', text: 'v2 只保留 active' }),
	]
	writeFileSync(path, serializeMemory(entries, '项目记忆'))
	const leadAgent = { id: 'sess-1', name: 'lead' }
	const ctx = {
		fs: makeFs(),
		logger: { warn() {} },
		get: (name) => {
			if (name === 'agentTeams') return { listMembers: () => [{ id: 'sess-1', name: 'lead', role: 'lead', status: 'running' }] }
			if (name === 'agents') return { get: (id) => (id === 'sess-1' ? leadAgent : undefined), list: () => [leadAgent] }
			return undefined
		},
	}
	const routes = createMemoryRoutes({ openWorkspaceOf: async () => ({ root: workspace }) })
	const call = async (handler, method, sub, body) => {
		const { res, captured } = makeRes()
		const separator = sub.includes('?') ? '&' : '?'
		await routes[handler](ctx, reqOf(method, `/company-board/api/memory${sub}${separator}session=sess-1`, body), res)
		return { status: captured.status, payload: captured.body === '' ? null : JSON.parse(captured.body) }
	}
	return { workspace, roots, path, ctx, routes, call, lead }
}

test('status：只报 active；payload 无 retired / pendingReview / archive', async () => {
	const { call } = env()
	const out = await call('handleStatus', 'GET', '/status?workspace=x')
	assert.equal(out.status, 200, JSON.stringify(out.payload))
	assert.equal(out.payload.project.count, 1)
	assert.equal(out.payload.entries.active, 1)
	assert.equal(out.payload.entries.retired, undefined)
	assert.equal(out.payload.project.retired, undefined)
	assert.equal(out.payload.project.pendingReview, undefined)
	assert.ok(!JSON.stringify(out.payload).includes('archive'))
})

test('entries：只认 active；status=retired 给可读 400（v2 没有那档）', async () => {
	const { call } = env()
	const active = await call('handleEntries', 'GET', '/entries?scope=project&status=active')
	assert.equal(active.status, 200, JSON.stringify(active.payload))
	assert.equal(active.payload.count, 1)
	assert.equal(active.payload.counts.active, 1)
	assert.equal(active.payload.counts.retired, undefined)
	const retired = await call('handleEntries', 'GET', '/entries?scope=project&status=retired')
	assert.equal(retired.status, 400)
	assert.match(retired.payload.error, /只认 active/)
})

test('delete：协调者永久删除；再删 not-found 不写盘', async () => {
	const { call, path } = env()
	const deleted = await call('handleDelete', 'POST', '/delete', { scope: 'project', ids: ['M-00000001'] })
	assert.equal(deleted.status, 200, JSON.stringify(deleted.payload))
	assert.deepEqual(deleted.payload.deleted, ['M-00000001'])
	assert.ok(!readFileSync(path, 'utf8').includes('M-00000001'))
	const after = readFileSync(path, 'utf8')
	const again = await call('handleDelete', 'POST', '/delete', { scope: 'project', ids: ['M-00000001'] })
	assert.equal(again.payload.deleted.length, 0)
	assert.equal(again.payload.skipped[0].reason, 'not-found')
	assert.equal(readFileSync(path, 'utf8'), after)
})

test('delete：成员被拒（协调者门）；空 ids 400', async () => {
	const { call, ctx } = env()
	const empty = await call('handleDelete', 'POST', '/delete', { scope: 'project', ids: [] })
	assert.equal(empty.status, 400)
	assert.match(empty.payload.error, /1–500|至少/)
	// 让 coordinatorCheckOf 判成成员：给 leadAgent 挂父会话。
	const leadAgent = ctx.get('agents').get('sess-1')
	leadAgent.session = { header: { id: 'sess-1', parentSession: 'sess-root' } }
	const denied = await call('handleDelete', 'POST', '/delete', { scope: 'project', ids: ['M-00000001'] })
	assert.equal(denied.status, 403, JSON.stringify(denied.payload))
	assert.match(denied.payload.error, /协调者/)
})
