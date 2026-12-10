import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentNameInfoOf, agentNameOf } from '../lib/agent-name.js'

test('agentNameOf：宿主 Agent 没有 name 时用 subagents.namesOf 的 self；不猜', () => {
	const agent = { id: 'agent-1' }
	assert.equal(agentNameOf({ get: (name) => (name === 'subagents' ? { namesOf: () => ({ self: 'reviewer-1', path: 'reviewer-1' }) } : undefined) }, agent), 'reviewer-1')
	assert.equal(agentNameOf({ get: () => undefined }, agent), '')
	assert.equal(agentNameOf({ subagents: { namesOf: () => ({ self: 'backend-engineer-1' }) } }, agent), 'backend-engineer-1', 'ctx.subagents 属性回退')
	assert.equal(agentNameOf({ get: () => ({ namesOf: () => ({ self: '' }) }) }, agent), '')
	assert.equal(agentNameOf({ get: () => ({ namesOf: () => ({ path: 'reviewer-1' }) }) }, agent), 'reviewer-1')
})

test('agentNameInfoOf：Cordis 直接取服务属性抛 without inject 时不能把异常冒出去', () => {
	const agent = { id: 'agent-1' }
	const ctx = {
		get: (name) => (name === 'subagents' ? { namesOf: () => ({ self: 'qa-1' }) } : undefined),
	}
	Object.defineProperty(ctx, 'subagent', { get() { throw new Error('cannot get property "subagent" without inject') } })
	assert.equal(agentNameOf(ctx, agent), 'qa-1')
	const broken = { get: () => undefined }
	Object.defineProperty(broken, 'subagent', { get() { throw new Error('cannot get property "subagent" without inject') } })
	assert.deepEqual(agentNameInfoOf(broken, agent), { name: '', error: '宿主没有 subagents / subagent 服务' })
})
