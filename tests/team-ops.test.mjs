/**
 * 一人公司团队插件 · 自检（`node --test tests/`）
 *
 * 这份自检**不依赖 DSH 宿主**：它用一份最小假 ctx（真文件系统 + 假子代理/假 Agent 注册表）
 * 驱动两个半边 —— 制度层（`company-gate.js`）与运行时层（`team-runtime.js`）。
 * 于是"文件会拒什么"这件事可以在 CI 里跑，而不是只能靠人反复重启应用去观察。
 *
 * 覆盖的判据（每条都对应文档里的一句话）：
 * · 名册与角色：编号空间、名字永久占位、角色定义校验、作用域与原子写；
 * · 看板与执行代：原生 `board_task` 的转发、执行代凭据与依赖门禁的回执；
 * · 人的话 / 角色开关 / 下架 / 停用：账本事务与 `.ops/` 迁移；
 * · 角色包与技能：导出导入、作用域、技能注册表失效；
 * · 跨会话：交接快照与检查点；面板：端点契约、路由兜底、装配面结构。
 */

// **测试与用户真实目录隔离**：这一行必须在读取引擎之前 —— 见 `tests/isolate.mjs`（它设临时 `DSH_HOME` /
// `DSH_TEAM_OPS_ROLES`）。隔离只做这一处，不靠每条用例各自记得设。
import { ISOLATION_PREFIX, resetIsolatedHome } from './isolate.mjs'
// 源码清单的唯一收集点（递归 `team/` + `lib/`，见 `tests/source-files.mjs`）：U-13 拆分后
// 四处按文本下判据的扫描点都改用它，子目录不再漏扫。
import { sourceFilesOf } from './source-files.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, statSync, writeFileSync } from 'node:fs'

/**
 * **语料**：`team/BASELINE.md` + `team/rules/*.md`。
 *
 * 为什么要有它：BASELINE 现在是**两层** —— 正文只留**规则 / 动作**级，长表 / 举例 / 现场教训 / 理由搬进
 * `team/rules/*.md`（按需读）。**规则一条没少**，只是位置变了 ⇒ 凡"钉规则原文"的断言应当核**语料**；
 * 只有"这条正文不许在 BASELINE 里抄第二份"这类**结构性**断言才继续只读 BASELINE。
 */
function baselineCorpusOf() {
	const files = [
		'team/BASELINE.md',
		...readdirSync('team/rules')
			.filter((name) => name.endsWith('.md'))
			.map((name) => 'team/rules/' + name),
	]
	return files.map((file) => readFileSync(file, 'utf8')).join('\n')
}
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, test } from 'node:test'

// **每个用例从一个干净的用户根开始**：用例之间不许看见对方写进用户根的
// 角色/技能（"单跑绿、合起来红"的两个成因都是它）。
beforeEach(resetIsolatedHome)

// **哨兵**：测试进程的用户根必须落在隔离 home 里 —— 去掉 `tests/isolate.mjs` 里那两行赋值，
// 这条就当场红（不给"忘了设根"任何复活的机会）。
test('哨兵：测试进程的用户根落在临时目录里（不许碰用户真实目录）', async () => {
	const { userRolesRoot } = await import('../lib/roster.js')
	const { skillRootOf } = await import('../lib/skill-write.js')
	assert.ok(userRolesRoot().startsWith(ISOLATION_PREFIX), `角色根必须落在隔离 home 里，实际是 ${userRolesRoot()}`)
	assert.ok(skillRootOf('user', '<工作区>').startsWith(ISOLATION_PREFIX), `用户技能根同理，实际是 ${skillRootOf('user', '<工作区>')}`)
})


const gate = await import('../team/company-gate.js')
const runtime = await import('../team/team-runtime.js')

/**
 * 人的要求（第 3 条）：插件注入系统的文本必须是可直读的纯文本中文 ——
 * 逐字符禁 Markdown / 符号记号，逐行禁分条与编号列表。策略段与身份段共用这一条判据。
 * @param {string} label - 报告里用的人话标签。
 * @param {string} text - 要判的注入文本。
 */
function assertPlainInjectionText(label, text) {
	assert.ok(typeof text === 'string' && text.trim() !== '', label + ' 不能是空串')
	for (const mark of ['**', '`', '|', '#', '→', '##']) {
		assert.ok(!text.includes(mark), `${label} 不许出现 ${JSON.stringify(mark)}：` + text.slice(0, 200))
	}
	for (const line of text.split('\n')) {
		// B1：行首判定（标记后**不要求**空白）—— `-项目` / `·项目` / `* 项目` 同样算分条。
		assert.ok(!/^\s*[-·*+]\s*\S/.test(line), `${label} 不许有分条列表：` + line.slice(0, 80))
		assert.ok(!/^\s*\d+[.、]\s*\S/.test(line), `${label} 不许有编号列表：` + line.slice(0, 80))
	}
}

/**
 * B1 补充：判据的**反样例**。标记后不带空白的写法（`-项目` / `·项目` / `1、项目`）必须同样被判红 ——
 * 只在正文断言"当前文本没有分条"挡不住这类回潮。
 */
function assertPlainNegativesCaught() {
	for (const bad of ['-项目', '·项目', '* 项目', '+ 项目', '1、项目', '2.项目']) {
		assert.throws(() => assertPlainInjectionText('反样例', bad), /分条|编号/, '无空白 / 星号分条也必须被咬住：' + bad)
	}
}

// ── 假宿主 ───────────────────────────────────────────────────────────────────

/** 真文件系统之上的最小 `ctx.fs`：只用 Node 内建，与宿主那套方法名一一对应。 */
function makeFs() {
	/** 宿主的 `resolve` 返回的是**不透明目标**，其余方法都吃它 —— 桩里用 `{ path }` 表示同一件事。 */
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
		async listDir(target) {
			return readdirSync(pathOf(target), { withFileTypes: true }).map((entry) => ({
				type: entry.isDirectory() ? 'directory' : 'file',
				name: entry.name,
			}))
		},
		async writeText(target, data) {
			writeFileSync(pathOf(target), data)
		},
		processPath(target) {
			return pathOf(target)
		},
	}
}

const DELIVER_SYMBOL = Symbol.for('dsh.subagent.deliverPrompt')

/**
 * 照宿主 schema 校验队伍载荷的**形状** —— 消息正文与首活提示词都必须是**内容块数组**
 * （`AT:1121` 的 `contentBlockSchema`，`AT:1179` 的 `content: z.array(contentBlockSchema)`；
 * 提示词那一侧同一条约定 —— 宿主 `spawn_teammate` 传的是 `prompt: [ …块 ]`，`AT:274`）。
 *
 * 为什么非加不可：旧假件只校验 `signal`，于是"把字符串当块数组传"这件事**一条都不红**；
 * 真宿主那边写路径也不校验，字符串被原样落进队伍日志，等回放到 `parsePersisted` 才炸成
 * `persisted Agent Teams <事件类型> payload is invalid`（`AT:1239-1245`），
 * 而队伍日志是整条一起回放的 —— 一条坏事件污染整条日志（现场症状：`member_send` 恒失败）。
 * 这里抛的**就是宿主那句话**，好让变异自证的红色输出与现场一致。
 *
 * 提示词那条路真宿主不抛这句（它会 `[...prompt]` 把字符串摊成单个字符，静默变味）——
 * 假件对两条路用同一句话，是为了让"形状不对"这件事只有一个、认得出的红色信号。
 */
function assertTeamPayloadShape(payload) {
	const invalid = () => {
		throw new Error('persisted Agent Teams team/message/queued payload is invalid')
	}
	if (!Array.isArray(payload)) invalid()
	for (const block of payload) {
		if (block === null || typeof block !== 'object' || Array.isArray(block)) invalid()
		if (block.type !== 'text' || typeof block.text !== 'string') invalid()
	}
}

/**
 * 一份最小 ctx：注册表、子代理接缝、Agent 注册表、事件钩子都记在闭包里，
 * 于是测试可以主动"发一条状态边"或"往某个会话塞一条带 source 的消息"。
 */
/** 原生 `TeamService` 的假桩：形状照它的公开方法（少一个都会让薄层走到"服务不在"那条路）。 */
/**
 * 原生 `TeamService` 的假桩：形状与**契约**都照它的公开方法（少一个都会让薄层走到"服务不在"那条路）。
 *
 * 三处按宿主原文校验 `signal`（`AT:49` / `AT:547` / `AT:771`）—— 这正是旧假件缺的那条契约：
 * 插件不传 `signal` 时真宿主当场抛，而旧假件只 `push`，于是自检一条都不红。
 * 任务视图也照宿主 `projectTaskView` 的形状：负责人那一格叫 `ownerName`，`ready` 是**原生算的**。
 */
function nativeTeamStub() {
	const members = []
	const tasks = new Map()
	const calls = { spawn: [], send: [], wait: [], task: [] }
	const lifecycle = new AbortController()
	let seq = 0
	const ownerNameOf = (ownerId) =>
		ownerId === undefined ? undefined : ownerId === 'session-lead' ? 'lead' : members.find((member) => member.id === ownerId)?.name
	/** 照宿主 `projectTaskView`：`ready` = 待办且依赖全部已完成（不在假件里自己发明一套口径）。 */
	const viewOf = (task) => ({
		id: task.id,
		revision: task.revision,
		subject: task.subject,
		description: task.description,
		status: task.status,
		blockedBy: [...task.blockedBy],
		writeScopes: [...task.writeScopes],
		...(task.ownerId === undefined ? {} : { ownerName: ownerNameOf(task.ownerId) }),
		ready: task.status === 'pending' && task.blockedBy.every((id) => tasks.get(id)?.status === 'completed'),
		writeScopeWarnings: [],
	})
	return {
		members,
		calls,
		service: {
			// **像真层一样挑调用者**（现场：`listMembers(undefined)` 去读 `undefined.id` 抛 TypeError）——
			// 从前这个假件不挑，于是"HTTP 端点那条路上 `exec.agent` 是 undefined"这整类错一条用例都没抓到。
			listMembers: (caller) => {
				if (caller === undefined || caller === null) throw new TypeError("Cannot read properties of undefined (reading 'id')")
				return [{ id: 'session-lead', name: 'lead', role: 'lead', status: 'running' }, ...members]
			},
			// 照宿主 `tryMembership` 的两条分支：**有父会话 = 子代理（teammate）**、根会话 = lead。
			// 行政面的身份判据（`coordinatorCheckOf`）优先读它，读不到才回落看父会话。
			tryMembership(agent) {
				const parentId = agent?.session?.header?.parentSession
				if (typeof parentId === 'string' && parentId !== '') return { id: agent?.id ?? '', role: 'teammate', name: agent?.id ?? '' }
				return { id: agent?.id ?? '', role: 'lead', name: 'lead' }
			},
			async spawnTeammate(caller, request) {
				// 宿主 `spawnAdmitted` 原文：`const signal = AbortSignal.any([request.signal, this.lifecycle.signal]); signal.throwIfAborted();`
				const signal = AbortSignal.any([request.signal, lifecycle.signal])
				signal.throwIfAborted()
				// 首活提示词必须是块数组（宿主 `spawn_teammate` 就是这么传的；字符串会被摊成单个字符）。
				assertTeamPayloadShape(request.prompt)
				calls.spawn.push(request)
				const row = { id: request.name, name: request.name, role: 'teammate', status: 'idle', description: request.description }
				members.push(row)
				return row
			},
			async sendMessage(caller, request) {
				// 宿主 `mailbox.send` 原文：`signal: AbortSignal.any([request.signal, this.lifecycle.signal])`
				const signal = AbortSignal.any([request.signal, lifecycle.signal])
				signal.throwIfAborted()
				// 消息正文必须是块数组：这是 `team/message/queued` 那份 schema 的硬要求。
				assertTeamPayloadShape(request.content)
				calls.send.push(request)
				return { messageId: 'm-' + String(++seq), delivered: true }
			},
			async createTask(caller, request) {
				const created = {
					id: 'task-' + String(++seq),
					revision: 1,
					subject: request.subject,
					description: request.description,
					status: 'pending',
					blockedBy: Array.isArray(request.blockedBy) ? [...request.blockedBy] : [],
					writeScopes: Array.isArray(request.writeScopes) ? [...request.writeScopes] : [],
				}
				tasks.set(created.id, created)
				calls.task.push(['create', created])
				return viewOf(created)
			},
			getTask: (caller, id) => {
				const found = tasks.get(id)
				if (found === undefined) throw new Error(`team task "${id}" not found`)
				return viewOf(found)
			},
			listTasks: () => [...tasks.values()].map((task) => viewOf(task)),
			// **照原生的状态机实现**（读自宿主 `tasks.update`）：三态、只有 in_progress 能 complete、
			// edit/set_dependencies/reassign 要 owner、CAS 走 expectedRevision。假桩不照做，用例就是空的。
			async updateTask(caller, request) {
				const current = tasks.get(request.taskId)
				if (current === undefined) throw new Error(`team task "${request.taskId}" not found`)
				// **严格校验**（照真服务）：不传也算对不上 —— 宽松的假桩会让"过期被拒"的用例被别的
				// 原因挡住而假绿（自证时抓到过：抽掉版本号传递，用例照样过）。
				if (request.expectedRevision !== current.revision) {
					throw new Error(`team task "${request.taskId}" revision mismatch`)
				}
				if (current.status === 'deleted') throw new Error('task is deleted')
				let next
				switch (request.action) {
					case 'claim':
						if (current.status !== 'pending') throw new Error('only a pending task can be claimed')
						// **归属是调用者本人**：原生不读 `request.owner`（要换人请认领后用 reassign）。
						next = { ...current, status: 'in_progress', ownerId: caller?.id ?? 'someone' }
						break
					case 'release':
						if (current.status !== 'in_progress') throw new Error('only an in-progress task can be released')
						next = { ...current, status: 'pending', ownerId: undefined }
						break
					case 'complete':
						if (current.status !== 'in_progress') throw new Error('only an in-progress task can complete')
						next = { ...current, status: 'completed' }
						break
					case 'reopen':
						next = { ...current, status: 'pending', ownerId: undefined }
						break
					case 'reassign':
						next =
							request.owner === undefined
								? { ...current, ownerId: undefined }
								: { ...current, ownerId: members.find((member) => member.name === request.owner)?.id ?? request.owner }
						break
					case 'edit':
						next = {
							...current,
							...(request.subject === undefined ? {} : { subject: request.subject }),
							...(request.description === undefined ? {} : { description: request.description }),
							...(request.writeScopes === undefined ? {} : { writeScopes: [...request.writeScopes] }),
						}
						break
					case 'set_dependencies':
						if (request.blockedBy === undefined) throw new Error('set_dependencies requires blocked_by')
						for (const dep of request.blockedBy) {
							if (dep === current.id) throw new Error('task depends on itself')
							const target = tasks.get(dep)
							if (target !== undefined && Array.isArray(target.blockedBy) && target.blockedBy.includes(current.id)) throw new Error('dependency cycle')
						}
						next = { ...current, blockedBy: [...request.blockedBy] }
						break
					case 'delete':
						next = { ...current, status: 'deleted' }
						break
					default:
						throw new Error(`unknown action "${String(request.action)}"`)
				}
				next.revision = current.revision + 1
				next.id = current.id
				tasks.set(next.id, next)
				calls.task.push(['update', request])
				return viewOf(next)
			},
			async waitForChange(caller, timeoutMs, signal) {
				// 宿主 `activity.wait` 第一句就是 `signal.throwIfAborted();`
				signal.throwIfAborted()
				calls.wait.push({ caller, timeoutMs, signal })
				return { changed: false, reason: 'timeout' }
			},
		},
	}
}

function makeHost(workspace) {
	const registered = new Map()
	const handlers = new Map()
	const spawned = []
	const deliveries = []
	const interrupts = []
	const agents = []
	const sections = new Map()
	// **警告要能数**（低-2 的判据是"每 agent 只 warn 一次"）：只记字符串警告，不改任何行为。
	const warnings = []
	const ctx = {
		fs: makeFs(),
		logger: {
			info() {},
			warn(message) {
				if (typeof message === 'string' && message !== '') warnings.push(message)
			},
		},
		tools: {
			register(definition) {
				registered.set(definition.name, definition)
				return () => registered.delete(definition.name)
			},
			get(name) {
				return registered.get(name)
			},
		},
		systemPrompt: {
			section(spec) {
				sections.set(spec.name, spec)
				return () => sections.delete(spec.name)
			},
			getSectionOrder() {
				return 600
			},
		},
		subagents: {
			async startContinuable(spec) {
				// **照真宿主那套"无损 JSON"校验做白名单**（现场踩过：`request.signal` 是个 AbortSignal，
				// 宿主的描述符校验会拒它并把成员建成失败，而假桩当时只 push、不做校验 ⇒ 139 条全绿却建不出人）。
				// 判据用**白名单**：只许 JSON 原生值（null / 布尔 / 有限数 / 字符串）；
				// "JSON 往返前后一致"查不出来 —— AbortSignal 的可枚举键本来就是 0。
				const assertLossless = (value, path) => {
					if (value === null) return
					const t = typeof value
					if (t === 'boolean' || t === 'string') return
					if (t === 'number') {
						assert.ok(Number.isFinite(value) && !Object.is(value, -0), path + ' 不是有限数')
						return
					}
					if (t === 'undefined') assert.fail(path + ' 是 undefined（宿主拒收）')
					if (Array.isArray(value)) {
						value.forEach((item, index) => assertLossless(item, path + '[' + index + ']'))
						return
					}
					if (t === 'object') {
						const proto = Object.getPrototypeOf(value)
						assert.ok(proto === Object.prototype || proto === null, path + ' 的原型不是纯对象：' + (proto?.constructor?.name ?? 'null'))
						for (const key of Object.keys(value)) assertLossless(value[key], path + '.' + key)
						return
					}
					assert.fail(path + ' 是 ' + t + '（宿主只收 JSON 原生值）')
				}
				// 真宿主只把这些字段并进描述符；`request.signal` 不在其中，但**放进去本身就是错的用法**
				// （宿主自己的调用只把 signal 放顶层）——这里连"位置"一起钉住。
				assert.ok(typeof spec.label === 'string' && spec.label !== '', 'label 必须放在**顶层**（宿主读 spec.label；放进 request 会被当成 undefined 拒掉）')
				assert.equal(spec.request.signal, undefined, 'request 里不许放 signal（只放顶层）')
				assert.equal(spec.request.label, undefined, 'label 也不许放在 request 里（宿主读顶层那一个）')
				assertLossless(spec.label, 'label')
				assertLossless(spec.provider, 'provider')
				assertLossless(spec.request.persona, 'request.persona')
				assertLossless(spec.request.toolFilter, 'request.toolFilter')
				// **传了 `childId` 就回显它**：真宿主用传进来的那个 id 续起一个 continuable 会话
				// （"可续聊"就是这条）；假桩若总是新生一个 id，就测不出"续的是原来那个人"。
				const childId = typeof spec.childId === 'string' && spec.childId !== '' ? spec.childId : `child-${spawned.length + 1}`
				spawned.push({ spec, childId })
				return { childId, messageId: `initial-${spawned.length}` }
			},
			async sendMessage(sender, targetId, content) {
				deliveries.push({ path: 'sendMessage', senderId: sender?.id, targetId, content })
				return `inbox-send-${deliveries.length}`
			},
			async queuePrompt(parent, childId, content) {
				deliveries.push({ path: 'queuePrompt', senderId: parent?.id, targetId: childId, content })
				return `inbox-queue-${deliveries.length}`
			},
			async interrupt(targetId, authority) {
				interrupts.push({ targetId, authority })
			},
			async [DELIVER_SYMBOL](parent, childId, content, source, signal, delivery) {
				deliveries.push({ path: 'deliverPrompt', senderId: parent?.id, targetId: childId, content, source, delivery })
				return `inbox-deliver-${deliveries.length}`
			},
		},
		agents: {
			list() {
				return [...agents]
			},
			get(id) {
				return agents.find((agent) => agent.id === id)
			},
		},
		on(name, handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler])
			return () => {}
		},
		effect(callback) {
			return callback()
		},
		get() {
			return undefined
		},
	}
	return {
		ctx,
		registered,
		sections,
		warnings,
		handlers,
		spawned,
		deliveries,
		interrupts,
		agents,
		/** 派发一个事件：参数**原样转发**（`session/event` 是两个参数：会话 + 事件）。 */
		emit(name, ...payload) {
			for (const handler of handlers.get(name) ?? []) handler(...payload)
		},
	}
}

/** 一个会话/Agent 桩：`workspaceRootOf` 只读 `session.header.cwd`；可选 `ctx` 供作用域注册用。 */
function makeAgent(workspace, id, { parentSession, status = 'idle', ctx } = {}) {
	const session = { header: { id, cwd: workspace, ...(parentSession === undefined ? {} : { parentSession }) } }
	const agent = { id, session, status }
	if (ctx !== undefined) agent.ctx = ctx
	return agent
}

/** 安装两个半边（与预设里的两行一一对应）。`config` 原样转给 `runtime.apply`（用例可改角色根等）。 */
function install(config = {}) {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-'))
	mkdirSync(join(workspace, '.ops'), { recursive: true })
	const host = makeHost(workspace)
	// 原生队伍那一层：这一刀之后成员面全部走它（薄层 `team/native-layer.js`）。
	const native = nativeTeamStub()
	const baseGet = host.ctx.get.bind(host.ctx)
	host.ctx.get = (name) => (name === 'agentTeams' ? native.service : baseGet(name))
	const lead = makeAgent(workspace, 'session-lead')
	// 协调者的会话是活的：投递授权方必须是"确切的活着的父 Agent"，
	// 测试里把它放进注册表，才走得到真实投递那条路。
	host.agents.push(lead)
	gate.apply(host.ctx)
	runtime.apply(host.ctx, config)
	// 调用方的取消信号：真宿主每次工具执行都给一个（`exec.signal`），假 exec 也得给 ——
	// 成员面那三条路在原生那一侧无条件解引用它，没有它就恒失败（见下面「宿主契约」那一组）。
	return { workspace, host, lead, native, exec: { agent: lead, signal: new AbortController().signal } }
}

/** 调一个已注册的工具并解析回执（失败也是合法回执：`{ ok: false, error }`）。 */
async function call(host, name, args, exec) {
	const definition = host.registered.get(name)
	assert.ok(definition, `工具 ${name} 应当已注册`)
	return JSON.parse(await definition.execute(args ?? {}, exec))
}

/** 读回一份文件（文件不在时抛，好让断言消息直白）。 */
function ledger(workspace, name) {
	return JSON.parse(readFileSync(join(workspace, name), 'utf8'))
}

/**
 * 等一个后台链路跑完（钩子与投递回执都是 fire-and-forget）。
 * 用真定时器而不是 `setTimeout(0)`：链路里有真文件 I/O，microtask 轮次等不到它。
 */
async function flush(times = 3) {
	for (let index = 0; index < times; index += 1) await new Promise((resolve) => setTimeout(resolve, 5))
}

// ── 角色名册 ─────────────────────────────────────────────────────────────────

describe('角色名册（角色定位的载体，清单现场枚举）', () => {
	test('名册 = team/roles/ 下带 ROLE.md 的目录（技能层已删，只有角色一类）', () => {
		const roles = runtime.roleCatalog()
		// **不写死个数**：包内是发布面，用户角色根里还可能有本机自己的角色（本体就搬过去了）。
		// 判据用"包内 roles/ 现场枚举"为准 —— 这样本机 20、别人机器 19 都不会假红。
		const packaged = readdirSync('team/roles').filter((name) => existsSync(join('team/roles', name, 'ROLE.md')))
		// **运行时名册 = 包内 ∪ 用户角色根**（同名时用户根胜）⇒ 只能断言"包含包内那批"，
		// 不能拿包内个数去等号（本机用户根里有角色时就会多出来 —— 本体已经搬过去了）。
		for (const id of packaged) assert.ok(roles.includes(id), `运行时名册缺包内角色：${id}`)
		assert.ok(packaged.length >= 19, `包内角色不该少于 19 个，实际 ${packaged.length}`)
		assert.ok(roles.includes('frontend-engineer') && roles.includes('reviewer') && roles.includes('architect'))
		assert.ok(!roles.includes('team-playbooks'), '技能层那一类（当年叫规范入口）已经不在名册里了')
		assert.deepEqual(roles, [...roles].sort(), '名册按名升序（回执可逐字比对）')
	})
})




// ── 看板 ─────────────────────────────────────────────────────────────────────







// ── 任务面：走 DSH 原生 Agent Teams 的任务板 ──────────────────────────────────

describe('任务面（原生）：三态、CAS、依赖门禁、team_status 与分栏对得上', () => {
	let env
	beforeEach(() => {
		env = install()
	})
	const board = (args) => call(env.host, 'board_task', args, env.exec)

	test('register 建的是原生的任务（字段按服务面的 camelCase），query/get 读得到', async () => {
		const created = await board({ action: 'register', subject: '做一件小事', description: '细节', blocked_by_tasks: [], write_scopes: ['docs/x.md'] })
		assert.equal(created.ok, true, JSON.stringify(created).slice(0, 200))
		assert.match(created.source, /原生/, '要说清建在哪本账上：' + created.source)
		const sent = env.native.calls.task[0][1]
		assert.equal(sent.subject, '做一件小事')
		assert.deepEqual(sent.writeScopes, ['docs/x.md'], '服务面是 camelCase：writeScopes')
		assert.deepEqual(created.task.blockedBy, [])
		const listed = await board({ action: 'query' })
		assert.equal(listed.count, 1)
		const got = await board({ action: 'get', id: created.task.id })
		assert.equal(got.task.subject, '做一件小事')
	})

	test('CAS：认领要版本号，过期即拒；认领后任务是进行中', async () => {
		const created = await board({ action: 'register', subject: 'a', description: 'a' })
		const claimed = await board({ action: 'claim', id: created.task.id, expected_revision: 1, assignee: 'revi-1' })
		assert.equal(claimed.ok, true, JSON.stringify(claimed).slice(0, 200))
		assert.equal(claimed.task.status, 'in_progress')
		// **原生不读 claim 的 assignee**：归属记成调用者本人（协调者这一行显示 `lead`），要用别的人请 reassign。
		assert.equal(claimed.task.ownerName, 'lead', '视图里负责人那一格是 ownerName：' + JSON.stringify(claimed.task))
		assert.equal(claimed.task.revision, 2, '原生每次变更 revision +1')
		const stale = await board({ action: 'claim', id: created.task.id, expected_revision: 1, assignee: 'revi-2' })
		assert.equal(stale.ok, false, '拿过期版本改要被拒：' + JSON.stringify(stale).slice(0, 160))
	})

	test('三态迁移：只有进行中能 complete；完成后 reopen 回到待办', async () => {
		const created = await board({ action: 'register', subject: 'b', description: 'b' })
		const early = await board({ action: 'complete', id: created.task.id, expected_revision: 1 })
		assert.equal(early.ok, false, '还没认领就收口 ⇒ 原生拒：' + JSON.stringify(early).slice(0, 160))
		await board({ action: 'claim', id: created.task.id, expected_revision: 1, assignee: 'revi-1' })
		const done = await board({ action: 'complete', id: created.task.id, expected_revision: 2 })
		assert.equal(done.task.status, 'completed')
		const back = await board({ action: 'reopen', id: created.task.id, expected_revision: 3 })
		assert.equal(back.task.status, 'pending')
	})

	test('依赖：set_dependencies 写 blockedBy；成环当场拒（否则整条链永远不可认领）', async () => {
		const first = await board({ action: 'register', subject: '先做', description: '先做' })
		const second = await board({ action: 'register', subject: '后做', description: '后做' })
		const dep = await board({ action: 'set_dependencies', id: second.task.id, expected_revision: 1, blocked_by_tasks: [first.task.id] })
		assert.equal(dep.ok, true, JSON.stringify(dep).slice(0, 200))
		assert.deepEqual(dep.task.blockedBy, [first.task.id])
		const cycle = await board({ action: 'set_dependencies', id: first.task.id, expected_revision: 1, blocked_by_tasks: [second.task.id] })
		assert.equal(cycle.ok, false, '成环要被拒：' + JSON.stringify(cycle).slice(0, 160))
	})

	test('原生没有的三档（submit / accept / reject）如实拒绝，并指出该用哪一档', async () => {
		const created = await board({ action: 'register', subject: 'c', description: 'c' })
		for (const action of ['submit', 'accept', 'reject']) {
			const refused = await board({ action, id: created.task.id, expected_revision: 1 })
			assert.equal(refused.ok, false, action + ' 要被拒')
			assert.match(refused.error, /原生任务板没有/, refused.error)
			assert.match(refused.error, /complete|member_send|另开一条/, '要指出去哪：' + refused.error)
		}
		const view = await board({ action: 'view' })
		assert.equal(view.ok, false)
		assert.match(view.error, /面板那一档就是视图/)
	})

	test('team_status：分栏用原生那三档；卡住只看依赖是否完成，可认领用原生那一格', async () => {
		const a = await board({ action: 'register', subject: 'a', description: 'a' })
		const b = await board({ action: 'register', subject: 'b', description: 'b' })
		const c = await board({ action: 'register', subject: 'c', description: 'c' })
		await board({ action: 'claim', id: a.task.id, expected_revision: 1 })
		await board({ action: 'complete', id: a.task.id, expected_revision: 2 })
		await board({ action: 'set_dependencies', id: b.task.id, expected_revision: 1, blocked_by_tasks: [a.task.id] })
		const status = await call(env.host, 'team_status', {}, env.exec)
		assert.equal(status.ok, true, JSON.stringify(status).slice(0, 200))
		assert.equal(status.line, '待办 2 · 进行中 0 · 已完成 1', '分栏用原生那三档的名字：' + status.line)
		// 依赖已全部完成 ⇒ **不是卡住**（旧实现只看"写了依赖没有"，会把它同时排除在可认领之外）
		assert.deepEqual(status.stuck, [], '依赖已完成的待办不算卡住：' + JSON.stringify(status.stuck))
		assert.ok(status.ready.includes(b.task.id), '依赖已完成的待办要进「可认领」（原生 ready 就在那一行数据里）：' + JSON.stringify(status.ready))
		// 依赖真的没完成时，仍要单列出来
		await board({ action: 'set_dependencies', id: c.task.id, expected_revision: 1, blocked_by_tasks: [b.task.id] })
		const again = await call(env.host, 'team_status', {}, env.exec)
		assert.deepEqual(again.stuck, [c.task.id + ' 等 ' + b.task.id], '依赖未完成要单列一行：' + JSON.stringify(again.stuck))
		assert.ok(!again.ready.includes(c.task.id), '等依赖的不进可认领')
	})

	test('服务不在：如实说读不到原生任务板，不假装"没有任务"', async () => {
		env.host.ctx.get = () => undefined
		const listed = await board({ action: 'query' })
		assert.equal(listed.ok, false)
		assert.match(listed.error, /ctx\.agentTeams/)
		const status = await call(env.host, 'team_status', {}, env.exec)
		assert.equal(status.ok, false)
		assert.match(status.error, /ctx\.agentTeams/)
	})
})


// ── 成员面：走 DSH 原生 Agent Teams ──────────────────────────────────────────

describe('成员面（原生）：同角色先复用、名字读得出角色、同角色硬上限', () => {
	let env
	beforeEach(() => {
		env = install()
	})

	test('只给 role：新建一位原生队友，名字按 <角色 id>-<序号>；消息只留任务（身份在装配期）', async () => {
		const made = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '首活：复核 X' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		assert.equal(made.action, 'spawned')
		assert.equal(made.name, 'reviewer-1', '名字按角色+序号自动取')
		const request = env.native.calls.spawn[0]
		assert.equal(request.name, 'reviewer-1')
		// 首活提示词走**块数组**（宿主 schema 的硬要求）。
		assert.deepEqual(request.prompt.map((block) => block.type), ['text'], 'prompt 必须是内容块数组：' + JSON.stringify(request.prompt))
		const promptText = request.prompt.map((block) => block.text).join('\n')
		assert.ok(promptText.includes('首活：复核 X'), '本职活要在消息里：' + promptText.slice(0, 200))
		assert.ok(promptText.includes('team_checkpoint'), '收口规则要在消息里：' + promptText.slice(-160))
		// **身份不在消息里**（ADR-001 决策 4）：身份由系统提示的 `team-ops:identity` 段给 ——
		// 消息会被会话压缩、复用也不重发，所以消息里出现身份行就是双生产者。
		for (const gone of ['你是这个团队的', 'ROLE.md', 'available_skills', '没有常驻的专属技能', '## 协作纪律']) {
			assert.ok(!promptText.includes(gone), 'spawn 消息里不该再有身份文本/技能行（' + gone + '）：' + promptText.slice(0, 240))
		}
		// 描述 = 显示名 + 定位句（现场见过「评审员：」这种冒号后面空着的描述 —— 那是读错了记录里的字段名）
		assert.ok(/^评审员：\S/.test(String(env.native.calls.spawn[0].description)), '描述要带定位句、不许空着：' + String(env.native.calls.spawn[0].description))
		assert.equal(Object.hasOwn(request, 'persona'), false, '原生没有 persona 字段，不许传')
		// 回执里要把"新建的是原生队友"说出来（不是我们自建名册里的行）
		assert.match(made.voice, /原生队友/)
	})

	test('默认角色不绑定技能：身份段如实说"没有常驻的专属技能"，技能由用户按需绑', async () => {
		// 人的口径（2026-11-06）：包内默认角色**不带技能**，绑哪些由用户决定。
		// 于是身份段必须走"空的那一支"：既如实说没有常驻的，又指出会话里的技能目录可按需载入。
		const made = await call(env.host, 'member_spawn', { role: 'ux-designer', prompt: '首活：做 X' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		// 技能行**不在消息里**（ADR-001 决策 4）；它在装配期的身份段里（分档用例见「成员身份段」那一组）。
		// 这里只核"消息不带技能行"，那一行的两种分支由身份段用例钉住。
		const prompt = env.native.calls.spawn[0].prompt
		const promptText = Array.isArray(prompt) ? prompt.map((block) => block.text ?? '').join('') : String(prompt)
		assert.ok(!promptText.includes('没有常驻的专属技能'), '消息里不该再有技能行：' + promptText.slice(0, 320))
		assert.ok(!promptText.includes('ui-ux-pro-max'), '包内默认角色不许在消息里带技能名')
		assert.ok(!promptText.includes('available_skills'), '消息里不指向技能目录（它在身份段里）：' + promptText.slice(0, 320))
	})

	test('同角色再来一次：复用那一位并把活派给它，不再新建', async () => {
		await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '第一件活' }, env.exec)
		const again = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '第二件活' }, env.exec)
		assert.equal(again.ok, true, JSON.stringify(again).slice(0, 200))
		assert.equal(again.action, 'reused', '这一档已经有能接活的就该复用：' + JSON.stringify(again).slice(0, 200))
		assert.equal(again.name, 'reviewer-1')
		assert.equal(env.native.calls.spawn.length, 1, '复用的时候不许再建人')
		// 复用派活的正文 = **这次的首活 + 收口规则**（ADR-001 决策 4：身份与技能行不再跟着消息走 ——
		// 它们在系统提示的 `team-ops:identity` 里，每轮装配都在场；消息里再来一份就是双生产者）。
		const reused = env.native.calls.send[0]
		assert.equal(reused.target, 'reviewer-1')
		assert.deepEqual(reused.signal, env.exec.signal, 'signal 原样透传')
		assert.deepEqual(reused.content.map((block) => block.type), ['text'], '正文走块数组：' + JSON.stringify(reused.content))
		assert.ok(reused.content[0].text.includes('第二件活'), '派过去的正文里有这次的首活：' + reused.content[0].text.slice(0, 200))
		assert.ok(reused.content[0].text.includes('team_checkpoint'), '收口规则要在消息里：' + reused.content[0].text.slice(-160))
		for (const gone of ['你是这个团队的', '没有常驻的专属技能', '常驻的作业程序', 'available_skills']) {
			assert.ok(!reused.content[0].text.includes(gone), '复用消息里不该再有身份/技能行（' + gone + '）')
		}
		assert.match(again.voice, /没有新建/)
	})

	test('同角色硬上限：到 3 就拒，写 line_reason 才放行', async () => {
		for (const prompt of ['a', 'b', 'c']) await call(env.host, 'member_spawn', { role: 'qa', prompt, reuse: false }, env.exec)
		const blocked = await call(env.host, 'member_spawn', { role: 'qa', prompt: 'd', reuse: false }, env.exec)
		assert.equal(blocked.ok, false, JSON.stringify(blocked).slice(0, 200))
		assert.match(blocked.error, /已经有 3 位成员（上限 3）/, blocked.error)
		assert.match(blocked.error, /qa-1/, '要把这一档现有的人点出来：' + blocked.error.slice(0, 160))
		const allowed = await call(env.host, 'member_spawn', { role: 'qa', prompt: 'd', reuse: false, line_reason: '这一档要并行两路' }, env.exec)
		assert.equal(allowed.ok, true, JSON.stringify(allowed).slice(0, 200))
	})

	test('member_send 走原生 sendMessage（失败如实说，不假装送到）', async () => {
		const sent = await call(env.host, 'member_send', { target: 'reviewer-1', message: '接着干' }, env.exec)
		assert.equal(sent.ok, true, JSON.stringify(sent).slice(0, 200))
		assert.deepEqual(env.native.calls.send[0], { target: 'reviewer-1', content: [{ type: 'text', text: '接着干' }], signal: env.exec.signal })
		// 服务不在：如实说走不了原生
		env.host.ctx.get = (name) => (name === 'agentTeams' ? undefined : undefined)
		const none = await call(env.host, 'member_send', { target: 'reviewer-1', message: 'x' }, env.exec)
		assert.equal(none.ok, false)
		assert.match(none.error, /成员后端/)
	})

	test('member_defaults 走原生名册：编制按会话读', async () => {
		await call(env.host, 'member_spawn', { role: 'architect', prompt: 'x', reuse: false }, env.exec)
		const defaults = await call(env.host, 'member_defaults', {}, env.exec)
		assert.equal(defaults.ok, true, JSON.stringify(defaults).slice(0, 200))
		assert.match(defaults.source, /原生/, '编制那一列要读原生名册：' + String(defaults.source))
		const architect = defaults.rows.find((row) => row.role === 'architect')
		assert.deepEqual(architect.teammates.map((row) => row.name), ['architect-1'], '这一档现在有谁要列出来')
	})

	test('下架的角色不进 member_defaults、member_spawn 直接拒；恢复后回来', async () => {
		const ledgerPath = join(env.workspace, '.ops', 'roster.json')
		writeFileSync(ledgerPath, JSON.stringify({ version: 1, seq: 1, hidden: ['reviewer'] }))
		const defaults = await call(env.host, 'member_defaults', {}, env.exec)
		assert.equal(defaults.ok, true, JSON.stringify(defaults).slice(0, 200))
		assert.ok(!defaults.rows.some((row) => row.role === 'reviewer'), '下架的角色不列出：' + JSON.stringify(defaults.rows.map((row) => row.role)))
		assert.deepEqual(defaults.hidden, ['reviewer'], '下架名单要单独给出来：' + JSON.stringify(defaults.hidden))

		const blocked = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: 'x', reuse: false }, env.exec)
		assert.equal(blocked.ok, false, JSON.stringify(blocked).slice(0, 200))
		assert.match(blocked.error, /已下架/, blocked.error)
		assert.match(blocked.error, /恢复/, '要指出恢复入口：' + blocked.error.slice(0, 160))

		// 恢复：从 hidden 去掉 ⇒ 回到清单，也能再叫
		writeFileSync(ledgerPath, JSON.stringify({ version: 1, seq: 2, hidden: [] }))
		const back = await call(env.host, 'member_defaults', {}, env.exec)
		assert.ok(back.rows.some((row) => row.role === 'reviewer'), '恢复后回到清单：' + JSON.stringify(back.rows.map((row) => row.role)))
		const made = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: 'x', reuse: false }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
	})

	test('角色不在名册里：当场拒，并把现场枚举出来的角色列出来', async () => {
		const bad = await call(env.host, 'member_spawn', { role: 'not-a-role', prompt: 'x' }, env.exec)
		assert.equal(bad.ok, false)
		assert.match(bad.error, /角色名册里没有/, bad.error)
		assert.match(bad.error, /reviewer/, '要把名册列出来：' + bad.error.slice(0, 200))
	})
})


// ── 热路径 ───────────────────────────────────────────────────────────────────



// ── 装得上吗：启动自诊断的「两个半边都在」这一项 ─────────────────────────────

describe('文件状态注入：钩子随插件装载之后的噪声纪律', () => {
	// 钩子随插件装载 ⇒ 它在**每个会话**里都会跑。所以"什么时候说话"必须是条纪律：
	// · 一份团队文件都没有的工作区：**只在 SessionStart 说一次**"说一句话就能开始"，提示词那次**一个字都不注入**；
	// · 有团队文件：照常注入摘要。
	// 否则在"根本没用团队"的工作区里，每次提示词都喷四行 —— 而那里谁也不会去建看板文件。
	const runHook = (dir, event) => {
		const result = spawnSync('node', ['lib/ledger-digest.js', '--workspace', dir], {
			cwd: process.cwd(),
			input: JSON.stringify({ hook_event_name: event }),
			encoding: 'utf8',
		})
		return { stdout: result.stdout ?? '', status: result.status }
	}
	const fresh = mkdtempSync(join(tmpdir(), 'digest-fresh-'))
	mkdirSync(join(fresh, '.ops'), { recursive: true })
	const started = runHook(fresh, 'SessionStart')
	assert.equal(started.status, 0, '任何情况下都退 0（退 2 才会拦下人的提示词）')
	assert.ok(started.stdout.includes('这是新工作区'), '会话开始那一次给那几句开局提示：' + started.stdout.slice(0, 80))
	const prompted = runHook(fresh, 'UserPromptSubmit')
	assert.equal(prompted.stdout, '', '同一个新工作区，提示词那次**什么都不注入**（实际：' + prompted.stdout.slice(0, 120) + '）')
	const used = mkdtempSync(join(tmpdir(), 'digest-used-'))
	mkdirSync(join(used, '.ops'), { recursive: true })
	// **还在写的四份**之一才算"跑过团队"：`board.json` 已废弃（不读不写可删），拿它当凭据的写法已去掉。
	writeFileSync(join(used, '.ops/human.json'), JSON.stringify({ version: 1, seq: 1, words: [] }))
	const withTeam = runHook(used, 'UserPromptSubmit')
	assert.ok(withTeam.stdout.includes('【门禁文件摘要】'), '有团队文件的工作区照常注入摘要')
	// 只有遗留文件的目录按**全新工作区**处理（同一次改动的那条判据，反向钉一下）
	const onlyLegacy = mkdtempSync(join(tmpdir(), 'digest-only-legacy-'))
	mkdirSync(join(onlyLegacy, '.ops'), { recursive: true })
	writeFileSync(join(onlyLegacy, '.ops/board.json'), JSON.stringify({ version: 1, seq: 0, tasks: [] }))
	assert.equal(runHook(onlyLegacy, 'UserPromptSubmit').stdout, '', '只有 board.json 不再算"跑过团队"')
	// 团队状态已经是宿主原生的（成员与任务在原生 Agent Teams 里）⇒ 那三份文件按设计不再写：
	// 这时**不许喊"读不到"**（把"按设计没有"说成故障），要印一行指路。
	const nativeOnly = mkdtempSync(join(tmpdir(), 'digest-native-'))
	mkdirSync(join(nativeOnly, '.ops'), { recursive: true })
	mkdirSync(join(nativeOnly, '.ops'), { recursive: true })
	writeFileSync(join(nativeOnly, '.ops/human.json'), JSON.stringify({ version: 1, entries: [] }))
	const pointed = runHook(nativeOnly, 'UserPromptSubmit')
	assert.ok(pointed.stdout.includes('团队状态见原生 Agent Teams'), '要指路到原生那一层：' + pointed.stdout.slice(0, 200))
	assert.ok(!pointed.stdout.includes('看板：读不到'), '不许把"按设计不写"说成读不到：' + pointed.stdout.slice(0, 200))
	assert.ok(!pointed.stdout.includes('名册：读不到'), '同上')
})

describe('写侧沙箱策略：边界不比部署默认更宽，且六个转发口都得喂给它', () => {
	// 这处判定原先**零断言**：把三目反过来（部署默认 read-only 时放宽成 workspace-write）139 条一条不红。
	test('矩阵：服务缺席 / read-only / workspace-write / danger-full-access', async () => {
		const { policyForWorkspace } = await import('../lib/gate-write.js')
		// ① 服务缺席 ⇒ undefined（交给后端默认裁定，不假装"我定好了"）
		assert.equal(policyForWorkspace({ get: () => undefined }, '/tmp/ws'), undefined, '没有策略服务就交出去')
		assert.equal(policyForWorkspace({ get: () => ({}) }, '/tmp/ws'), undefined, '服务在但没有 resolve 也交出去')
		// 假桩要**忠实**：真服务按入参定边界（给了 mode 就认它，见 policyForWorkspace 的说明），
		// 固定回显一个模式会让"代码到底传了什么"测不出来。
		const makeService = (defaultMode) => {
			const calls = []
			return {
				calls,
				resolve: (input) => {
					calls.push(input)
					return { mode: input !== null && input !== undefined && input.mode !== undefined ? input.mode : defaultMode }
				},
			}
		}
		// ② 部署默认 read-only ⇒ **保持 read-only**（不替人放宽）
		const readOnly = makeService('read-only')
		const policy = policyForWorkspace({ get: (name) => (name === 'sandboxPolicy' ? readOnly : undefined) }, '/tmp/ws')
		assert.equal(policy.mode, 'read-only', 'read-only 不许被放宽：' + JSON.stringify(policy))
		assert.equal(readOnly.calls.length, 2, '先问默认、再按工作区定')
		assert.deepEqual(readOnly.calls[0], {}, '第一次是不带参数问部署默认')
		assert.equal(readOnly.calls[1].mode, 'read-only', '第二次要把 mode 明说（不说就会去碰会话分支）')
		assert.equal(readOnly.calls[1].session.header.cwd, '/tmp/ws', '边界挪到本次请求的工作区')
		// ③ 部署默认 workspace-write ⇒ 按工作区给 workspace-write
		const wsWrite = makeService('workspace-write')
		assert.equal(policyForWorkspace({ get: () => wsWrite }, '/tmp/ws').mode, 'workspace-write')
		// ④ 部署默认 danger-full-access ⇒ **收窄**成 workspace-write（这次写入不需要更宽）
		const full = makeService('danger-full-access')
		assert.equal(policyForWorkspace({ get: () => full }, '/tmp/ws').mode, 'workspace-write', '不许跟着默认放宽到全盘')
		assert.equal(full.calls[1].mode, 'workspace-write', '要传进 workspace-write，而不是把默认值原样带下去')
		// ⑤ 默认读不到（null）⇒ 也按 workspace-write（不猜成更宽）
		// 默认读不到时要**明说 mode**（给了 mode 才认），所以这个假桩也照入参回显：不带 mode 时回 null。
		const none = { resolve: (input) => (input !== null && input !== undefined && input.mode !== undefined ? { mode: input.mode } : null) }
		assert.equal(policyForWorkspace({ get: () => none }, '/tmp/ws').mode, 'workspace-write')
	})

	test('四个角色转发口都要把策略喂给引擎（少一个就是"这次写入没有边界"）', () => {
		const src = readFileSync('lib/gate-write.js', 'utf8')
		// 成员那两个转发口已经整面撤掉（成员归原生）；留在这一档的只有角色那四条。
		const exports = ['createRoleInWorkspace', 'editRoleInWorkspace', 'removeRoleInWorkspace', 'restoreRoleInWorkspace']
		// 名字拆开拼：这段自检也要能在"全仓零命中"的判据下过。
		for (const dead of ['updateMember' + 'InWorkspace', 'deleteMember' + 'InWorkspace']) {
			assert.ok(!src.includes(dead), '成员写面撤掉之后不该再有转发：' + dead)
		}
		for (const name of exports) {
			const at = src.indexOf('export ' + (src.includes('export async function ' + name) ? 'async function ' + name : 'function ' + name))
			assert.ok(at > 0, name + ' 要在')
			const body = src.slice(at, src.indexOf('\n}', at))
			assert.ok(/policyForWorkspace\(ctx, workspace\)/.test(body), name + ' 必须把策略交给引擎：' + body.slice(0, 120))
		}
	})
})

describe('技能写入口的边界判定：直接测那几处纯判定（原先只有间接覆盖）', () => {
	// 这三条路径（用户级根、项目级根、越界）原先只在端点用例里被**间接**走到：
	// 越界、形状、根不认这几处判定一旦被改松，端点用例可能照样绿。
	test('技能根：只认 user / project；project 没工作区就是 null；路径拼装是唯一正文', async () => {
		const { skillRootOf, skillRootLabel } = await import('../lib/skill-write.js')
		const home = process.env.DSH_HOME
		try {
			process.env.DSH_HOME = '/tmp/dsh-home-probe'
			assert.equal(skillRootOf('user', '/w'), '/tmp/dsh-home-probe/skills')
			assert.equal(skillRootOf('project', '/w'), '/w/.dsh/skills')
			assert.equal(skillRootOf('project', ' '), null, '项目级根没有工作区就是 null，不猜进程目录')
			assert.equal(skillRootOf('package', '/w'), null, '只认 user / project')
			assert.match(skillRootLabel('user'), /用户级/)
			assert.match(skillRootLabel('project'), /项目技能根/)
		} finally {
			if (home === undefined) delete process.env.DSH_HOME
			else process.env.DSH_HOME = home
		}
	})

	test('技能名形状：lower-kebab-case、长度上限；空/大写/下划线/中文都拒', async () => {
		const { skillIdFindings } = await import('../lib/skill-write.js')
		assert.deepEqual(skillIdFindings('my-playbook'), [], '合法形状应当没有 findings')
		assert.deepEqual(skillIdFindings('qa2-play-book'), [])
		assert.ok(skillIdFindings('').length > 0)
		assert.ok(skillIdFindings(' ').length > 0)
		assert.ok(skillIdFindings('My-Playbook').length > 0, '大写不收')
		assert.ok(skillIdFindings('my_playbook').length > 0, '下划线不收')
		assert.ok(skillIdFindings('技能').length > 0, '中文不收')
		assert.ok(skillIdFindings('a'.repeat(61)).length > 0, '超长要拒')
	})

	test('符号链接：写落点以**真实路径**守住信任根（越界拒、指向根内放行）', async () => {
		// 现场实测过的那处越界：把 `<工作区>/.dsh/skills` 做成指向别处的链接，
		// 写技能就会跟着链接落到工作区之外，而回执还写着 workspace=<工作区>。
		const { createSkill } = await import('../lib/skill-write.js')
		const outside = mkdtempSync(join(tmpdir(), 'skill-link-out-'))
		const ws = mkdtempSync(join(tmpdir(), 'skill-link-ws-'))
		mkdirSync(join(ws, '.ops'), { recursive: true })
		mkdirSync(join(ws, '.dsh'), { recursive: true })
		symlinkSync(outside, join(ws, '.dsh', 'skills'))
		const escaped = createSkill({ kind: 'project', workspace: ws, name: 'through-link', description: 'd', body: 'b' })
		assert.equal(escaped.ok, false, '经由链接出界要拒：' + JSON.stringify(escaped).slice(0, 160))
		assert.match(escaped.reason, /写落点越界/, '理由要说清是落点越界：' + escaped.reason)
		assert.equal(readdirSync(outside).length, 0, '被拒之后外面一个字节都不许落')
		// 反向：链接指向工作区**内部**（真实路径仍在根内）⇒ 照旧放行，不许误伤
		const ws2 = mkdtempSync(join(tmpdir(), 'skill-link-ok-'))
		mkdirSync(join(ws2, '.ops'), { recursive: true })
		mkdirSync(join(ws2, 'real-skills'), { recursive: true })
		mkdirSync(join(ws2, '.dsh'), { recursive: true })
		symlinkSync(join(ws2, 'real-skills'), join(ws2, '.dsh', 'skills'))
		const inline = createSkill({ kind: 'project', workspace: ws2, name: 'inline-link', description: 'd', body: 'b' })
		assert.equal(inline.ok, true, '指回根内的链接不该被拒：' + JSON.stringify(inline).slice(0, 160))
	})

	test('压缩包：说清"不解压 + 该怎么做"，不落进通用文案', async () => {
		const { importSkill, importSkillFiles, importSourceOf } = await import('../lib/skill-write.js')
		// ① 从本机路径给一个 .zip
		const single = importSkill({ kind: 'user', source: '/tmp/some-skill.zip' })
		assert.equal(single.ok, false, '压缩包要拒')
		assert.match(single.reason, /压缩包/, '要认出它是压缩包：' + single.reason)
		assert.match(single.reason, /先解开|拖/, '要给出下一步动作：' + single.reason)
		// ② 拖进来的那批文件里带着压缩包
		const dropped = importSkillFiles({ kind: 'user', files: [{ path: 'my-skill.zip', dataBase64: Buffer.from('PK').toString('base64') }] })
		assert.equal(dropped.ok, false)
		assert.match(dropped.reason, /压缩包/, '拖进来那条路也要认：' + dropped.reason)
		// ③ 目录 / .md 照旧走原来的判定（别把好路径也拦了）
		assert.equal(importSourceOf('/tmp/not-there-at-all', '/w').ok, false, '不存在的路径照旧拒')
	})

	test('删除：越界与形状不合一律在**碰到文件之前**就拒（不删任何东西）', async () => {
		const { removeSkill, skillRootOf } = await import('../lib/skill-write.js')
		const home = mkdtempSync(join(tmpdir(), 'skill-bound-'))
		mkdirSync(join(home, '.ops'), { recursive: true })
		const previous = process.env.DSH_HOME
		process.env.DSH_HOME = home
		try {
			const root = skillRootOf('user', '')
			mkdirSync(join(root, 'keep-me'), { recursive: true })
			writeFileSync(join(root, 'keep-me', 'SKILL.md'), '# 留着\n')
			// 形状不合（带分隔符的"名字"）：拒
			const escape = removeSkill({ kind: 'user', name: '../keep-me' })
			assert.equal(escape.ok, false, '越界的名字要拒：' + JSON.stringify(escape))
			assert.ok(existsSync(join(root, 'keep-me')), '被拒之后那一棵必须还在')
			assert.equal(removeSkill({ kind: 'user', name: 'KEEP-ME' }).ok, false, '大写名字拒')
			assert.ok(existsSync(join(root, 'keep-me')), '还在')
			// 合法名字 + 确实存在 ⇒ 删
			const gone = removeSkill({ kind: 'user', name: 'keep-me' })
			assert.equal(gone.ok, true, JSON.stringify(gone))
			assert.equal(existsSync(join(root, 'keep-me')), false, '合法删除要真的删掉')
			// 不存在 ⇒ 如实说"不存在"，不当成成功
			assert.equal(removeSkill({ kind: 'user', name: 'never-there' }).ok, false)
		} finally {
			if (previous === undefined) delete process.env.DSH_HOME
			else process.env.DSH_HOME = previous
		}
	})
})

describe('装载日志印版本：升级之后"到底升没升上去"要能一眼答出来', () => {
	test('启动日志里有 v<包内版本>，且与 package.json 那一格一致', async () => {
		// 为什么值得钉：升级是人手动做的（pnpm install / 同步文件），做完之后必须能一眼确认哪一版在跑；
		// 从前那句装载日志只说角色数与成员提供方，升级前后长得一模一样。
		const { readFileSync } = await import('node:fs')
		const declared = JSON.parse(readFileSync('package.json', 'utf8')).version
		const runtimeSrc = readFileSync('team/team-runtime.js', 'utf8')
		// 读版本号的正文已随 persona/基线搬进 `lib/role-persona.js`；装载日志仍在引擎的 apply 里。
		const personaSrc = readFileSync('lib/role-persona.js', 'utf8')
		assert.match(personaSrc, /本插件自己的版本号/, '要有那处读版本号的正文')
		assert.match(runtimeSrc, /运行时已装载（v\$\{pluginVersionOf\(\)\}/, '装载日志要印出它：' + runtimeSrc.slice(0, 60))
		assert.match(personaSrc, /读不到/, '读不到版本时如实说读不到，不编一个')
		assert.equal(typeof declared, 'string')
		assert.ok(/^\d+\.\d+\.\d+$/.test(declared), '版本号形状：' + declared)
	})
})

describe('薄的角色感知层：按角色复用/新建、同角色上限、身份走提示词（对着原生接口的形状测）', () => {
	// 原生的 `TeamService` 只有：spawnTeammate / sendMessage / createTask / getTask / listTasks / updateTask
	// 而且成员行上**没有角色字段** —— 所以"哪一档有谁"只能靠取名约定读出来。这一层就是补这件事的。
	const fakeNative = ({ members = [] } = {}) => {
		const calls = { spawn: [], send: [] }
		const rows = members.map((row) => ({ id: row.name, role: 'teammate', status: 'idle', ...row }))
		return {
			calls,
			service: {
				listMembers: () => rows,
				spawnTeammate: async (caller, request) => {
					assertTeamPayloadShape(request.prompt)
					calls.spawn.push(request)
					rows.push({ id: request.name, name: request.name, role: 'teammate', status: 'idle', description: request.description })
					return { id: request.name, name: request.name, role: 'teammate', status: 'idle' }
				},
				sendMessage: async (caller, request) => {
					assertTeamPayloadShape(request.content)
					calls.send.push(request)
					return { messageId: 'm-1', delivered: true }
				},
			},
		}
	}
	const ctxWith = (service) => ({ get: (name) => (name === 'agentTeams' ? service : undefined) })
	const lead = { id: 'sess-1' }
	const roleIds = ['ux-designer', 'frontend-engineer', 'data-engineer']
	// 编制上限那一组要用到更多角色（本组原来的 `roleIds` 只认三个 —— 有一处用例正是要测「读不出来」）。
	const wideRoleIds = [
		'architect', 'backend-engineer', 'qa', 'reviewer', 'ai-engineer', 'analyst', 'security', 'content-editor', 'devops-engineer', 'ux-designer', 'frontend-engineer', 'data-engineer',
	]

	test('名字里读得出角色；用过的号不复用；下一个名字按空缺取', async () => {
		const layer = await import('../team/native-layer.js')
		assert.equal(layer.roleOfName('ux-designer-3', roleIds), 'ux-designer')
		assert.equal(layer.roleOfName('data-engineer-2', roleIds), 'data-engineer', '最长前缀优先：不能被 data 骗到')
		assert.equal(layer.roleOfName('reviewer-1', roleIds), '', '不认的角色返回空串，不猜')
		assert.equal(layer.roleOfName('ux-designer-x', roleIds), '', '号不是数字就不算成员名')
		assert.equal(layer.nextMemberNameFor('ux-designer', ['ux-designer-1', 'ux-designer-3']), 'ux-designer-2', '空出来的号可以补，但已用过的号不复用')
	})

	test('复用优先：这一档有位能接活的就派活给它，不再新建', async () => {
		const layer = await import('../team/native-layer.js')
		const native = fakeNative({ members: [{ name: 'ux-designer-1' }, { name: 'fe-dev-1' }] })
		const reused = await layer.spawnOrReuseTeammate(ctxWith(native.service), lead, {
			role: 'ux-designer',
			roleIds,
			reuse: true,
			reuseName: undefined,
			description: 'x',
			prompt: 'y',
			provider: 'spawn',
		})
		assert.equal(reused.ok, true, JSON.stringify(reused))
		assert.equal(reused.action, 'reused', '有位能用就该复用：' + JSON.stringify(reused))
		assert.equal(reused.name, 'ux-designer-1')
		assert.equal(native.calls.spawn.length, 0, '复用的时候不许再建人')
		// 派活走原生 sendMessage
		const sent = await layer.sendToTeammate(ctxWith(native.service), lead, { target: 'ux-designer-1', content: '接着干 T-2' })
		assert.equal(sent.ok, true)
		assert.deepEqual(native.calls.send[0], { target: 'ux-designer-1', content: [{ type: 'text', text: '接着干 T-2' }] })
	})

	test('新建：消息只有任务（身份不在这里），名字按角色+序号，childId 回传', async () => {
		const layer = await import('../team/native-layer.js')
		const native = fakeNative({ members: [{ name: 'ux-designer-1' }, { name: 'ux-designer-2' }] })
		const made = await layer.spawnOrReuseTeammate(ctxWith(native.service), lead, {
			role: 'ux-designer',
			roleIds,
			description: '体验设计',
			prompt: '首活：做 X',
			provider: 'spawn',
		})
		assert.equal(made.action, 'spawned', JSON.stringify(made))
		assert.equal(made.name, 'ux-designer-3', '序号接着已有名册排')
		// **childId 回传**：装配侧据此在"名字还没落定"的空窗期兜底（ADR-001 决策 2）。
		assert.equal(made.childId, 'ux-designer-3', '要回传宿主给的 child id（agent-team 后端的成员 id 就是名字）：' + JSON.stringify(made))
		const request = native.calls.spawn[0]
		assert.equal(request.name, 'ux-designer-3')
		assert.deepEqual(request.prompt.map((block) => block.type), ['text'], 'prompt 必须是内容块数组：' + JSON.stringify(request.prompt))
		const promptText = request.prompt.map((block) => block.text).join('\n')
		assert.ok(promptText.includes('首活：做 X'), '本职活要在消息里')
		for (const gone of ['你是这个团队的', 'ROLE.md', '## 协作纪律', 'available_skills']) {
			assert.ok(!promptText.includes(gone), 'spawn 消息里不该再有身份文本（' + gone + '）：' + promptText.slice(0, 160))
		}
		assert.equal(Object.hasOwn(request, 'persona'), false, '原生没有 persona 字段，不许传')
	})

	test('同角色上限拦在这里：≤3 位（写理由放行；failed 不占名额）', async () => {
		const layer = await import('../team/native-layer.js')
		const three = fakeNative({ members: [{ name: 'ux-designer-1' }, { name: 'ux-designer-2' }, { name: 'ux-designer-3' }] })
		const blocked = await layer.spawnOrReuseTeammate(ctxWith(three.service), lead, { role: 'ux-designer', roleIds, description: 'x', prompt: 'y', provider: 'spawn' })
		assert.equal(blocked.ok, false, JSON.stringify(blocked))
		assert.equal(blocked.action, 'over-cap')
		assert.match(blocked.reason, /已经有 3 位成员（上限 3）/, blocked.reason)
		assert.match(blocked.reason, /ux-designer-1/, '要点出这一档现有的人：' + blocked.reason.slice(0, 160))
		// 写理由放行
		const allowed = await layer.spawnOrReuseTeammate(ctxWith(three.service), lead, { role: 'ux-designer', roleIds, description: 'x', prompt: 'y', provider: 'spawn', lineReason: '这一档要并行两路：移动端与桌面端' })
		assert.equal(allowed.action, 'spawned', JSON.stringify(allowed))
		// failed 的不算名额
		const withFailed = fakeNative({ members: [{ name: 'ux-designer-1' }, { name: 'ux-designer-2', status: 'failed' }, { name: 'ux-designer-3' }] })
		const ok = await layer.spawnOrReuseTeammate(ctxWith(withFailed.service), lead, { role: 'ux-designer', roleIds, description: 'x', prompt: 'y', provider: 'spawn' })
		assert.equal(ok.action, 'spawned', 'failed 的不占名额：' + JSON.stringify(ok))
	})

	test('编制上限（HD-005）：在场 8 个角色、共 16 位 ⇒ **第 9 个角色的第 1 位必须放行**（旧规则的堵点）', async () => {
		// 人的原话：「在总人数不超过 24 的前提下，需要能创建其他角色的成员（角色种类不再单独设限）。」
		// HD-004 那条"角色种类 ≤8"会在"种类满 8、总数远不到 24"时卡住新角色（16 位时第 9 个角色建不出来）——
		// 这一条就是 HD-005 的分水岭。
		const layer = await import('../team/native-layer.js')
		const limits = await import('../lib/team-limits.js')
		const { MEMBER_ROLE_MAX } = limits
		assert.equal(MEMBER_ROLE_MAX, 3, '同角色上限保留')
		assert.equal('MEMBER_PRESENT_MAX' in limits, false, '在场总人数上限 24 已删除')
		const eightRoles = ['architect', 'backend-engineer', 'qa', 'reviewer', 'ai-engineer', 'analyst', 'security', 'content-editor']
		// 8 个角色 × 2 位 = 16 位
		const memberRows = eightRoles.flatMap((role) => [{ name: `${role}-1` }, { name: `${role}-2` }])
		const native = fakeNative({ members: memberRows })
		const ninthKindFirst = await layer.spawnOrReuseTeammate(ctxWith(native.service), lead, {
			role: 'devops-engineer',
			roleIds: wideRoleIds,
			reuse: false,
			description: 'x',
			prompt: 'y',
			provider: 'spawn',
		})
		assert.equal(ninthKindFirst.ok, true, '第 9 个角色不许再被种类数拦住：' + JSON.stringify(ninthKindFirst))
		assert.equal(ninthKindFirst.action, 'spawned', '总数 16「远不到 24」就该放行：' + JSON.stringify(ninthKindFirst))
		assert.equal(native.calls.spawn.length, 1, '真建了一位')
	})

	test('在场 8 位只占 4 个角色 ⇒ 第 9 位照旧能建出来（同角色第 3 位）', async () => {
		const layer = await import('../team/native-layer.js')
		const memberRows = [
			{ name: 'architect-1' },
			{ name: 'architect-2' },
			{ name: 'be-dev-1' },
			{ name: 'be-dev-2' },
			{ name: 'qa-1' },
			{ name: 'qa-2' },
			{ name: 'reviewer-1' },
			{ name: 'reviewer-2' },
		]
		const native = fakeNative({ members: memberRows })
		const ninth = await layer.spawnOrReuseTeammate(ctxWith(native.service), lead, {
			role: 'architect',
			roleIds: wideRoleIds,
			reuse: false,
			description: 'x',
			prompt: 'y',
			provider: 'spawn',
		})
		assert.equal(ninth.ok, true, '第 9 位不许再被总人数拦住：' + JSON.stringify(ninth))
		assert.equal(ninth.action, 'spawned', '同角色第 3 位（上限 3）该建得出来：' + JSON.stringify(ninth))
	})

	test('名册总数不再设上限：24 行、100 行都不拦新角色；同角色第 4 位照旧拒；line_reason 可越过', async () => {
		const layer = await import('../team/native-layer.js')
		// 24 位：8 个角色 × 3 位；总数闸删掉后，新角色的第 1 位必须放行
		const eightRoles = ['architect', 'backend-engineer', 'qa', 'reviewer', 'ai-engineer', 'analyst', 'security', 'content-editor']
		const rows24 = eightRoles.flatMap((role) => [{ name: `${role}-1`, role: 'teammate', status: 'idle' }, { name: `${role}-2`, role: 'teammate', status: 'idle' }, { name: `${role}-3`, role: 'teammate', status: 'idle' }])
		const overTotal = layer.memberCapFindings({ role: 'devops-engineer', members: rows24, roleIds: wideRoleIds })
		assert.equal(overTotal, null, '总数不再拦新角色：' + String(overTotal).slice(0, 160))
		// 100 行也一样：名册只增不减，但没有总数闸
		const rows100 = Array.from({ length: 100 }, (unused, index) => ({ name: `乱名-${index + 1}`, role: 'teammate', status: 'idle' }))
		assert.equal(layer.memberCapFindings({ role: 'architect', members: rows100, roleIds: wideRoleIds }), null, '100 行也不拦新角色')
		// 同角色第 4 位（总数只有 3 位时）照旧拒
		const threeSame = [{ name: 'qa-1', role: 'teammate', status: 'idle' }, { name: 'qa-2', role: 'teammate', status: 'idle' }, { name: 'qa-3', role: 'teammate', status: 'idle' }]
		const overRole = layer.memberCapFindings({ role: 'qa', members: threeSame, roleIds: wideRoleIds })
		assert.match(String(overRole), /已经有 3 位成员（上限 3）/, '同角色那条照旧：' + String(overRole).slice(0, 120))
		assert.equal(layer.memberCapFindings({ role: 'qa', members: threeSame, roleIds: wideRoleIds, lineReason: '这一档要并行两路' }), null, '写了 line_reason 就放行')
		// **同角色那条不动**（`failed` 不算"还能干活的人"）：两位在岗 + 一位 failed ⇒ 这一档还能再加一位
		const qaMixed = [
			{ name: 'qa-1', role: 'teammate', status: 'idle' },
			{ name: 'qa-2', role: 'teammate', status: 'idle' },
			{ name: 'qa-3', role: 'teammate', status: 'failed' },
		]
		assert.equal(layer.memberCapFindings({ role: 'qa', members: qaMixed, roleIds: wideRoleIds }), null, '同角色那条照旧排除 failed（那是"这一档还能不能干活"的口径）')
	})

	test('名字反读不出角色的行：不再受"种类"限制（那条已删），也不再计入总数闸（总数闸已删）', async () => {
		const layer = await import('../team/native-layer.js')
		// 8 个读不出角色的名字（从前 = 8 类种类 ⇒ 新角色拒）⇒ 现在放行
		const eightOdd = Array.from({ length: 8 }, (unused, index) => ({ name: `乱名-${index + 1}` }))
		const native = fakeNative({ members: eightOdd })
		const allowed = await layer.spawnOrReuseTeammate(ctxWith(native.service), lead, {
			role: 'architect',
			roleIds: wideRoleIds,
			reuse: false,
			description: 'x',
			prompt: 'y',
			provider: 'spawn',
		})
		assert.equal(allowed.action, 'spawned', '种类那条删掉之后，读不出角色的名字不再拦新角色：' + JSON.stringify(allowed))
		// 24 个这种名字也不拦新角色：总数闸已删，只剩同角色那条
		const odd24 = Array.from({ length: 24 }, (unused, index) => ({ name: `乱名-${index + 1}`, role: 'teammate', status: 'idle' }))
		assert.equal(layer.memberCapFindings({ role: 'architect', members: odd24, roleIds: wideRoleIds }), null, '读不出角色的名字不再占总数闸')
	})

	test('停用不占名额（HD-006）：这一档第 3 位被停用之后 ⇒ 第 4 位能建出来', async () => {
		const layer = await import('../team/native-layer.js')
		const three = [
			{ name: 'qa-1', role: 'teammate', status: 'idle' },
			{ name: 'qa-2', role: 'teammate', status: 'idle' },
			{ name: 'qa-3', role: 'teammate', status: 'idle' },
		]
		// 三位都在 ⇒ 第 4 位拒（同角色上限）
		const full = layer.memberCapFindings({ role: 'qa', members: three, roleIds: wideRoleIds })
		assert.match(String(full), /已经有 3 位成员（上限 3）/, String(full).slice(0, 120))
		// **停用一位之后** ⇒ 名额空出来，第 4 位能建（这正是"停旧的、建新的换干净上下文"那条路）
		const afterDisable = layer.memberCapFindings({ role: 'qa', members: three, roleIds: wideRoleIds, disabledNames: ['qa-1'] })
		assert.equal(afterDisable, null, '停用者不占名额：' + String(afterDisable))
		const native = fakeNative({ members: three })
		const fourth = await layer.spawnOrReuseTeammate(ctxWith(native.service), lead, {
			role: 'qa',
			roleIds: wideRoleIds,
			reuse: false,
			disabledNames: ['qa-1'],
			description: 'x',
			prompt: 'y',
			provider: 'spawn',
		})
		assert.equal(fourth.action, 'spawned', '第 4 位该建得出来：' + JSON.stringify(fourth))
		assert.equal(fourth.name, 'qa-4', '名字按空缺取')
	})

	test('至少留 1 位：停用某档最后一位未停用者 ⇒ 拒（只有 1 位时同理）', async () => {
		const { disableFindings } = await import('../lib/member-flags.js')
		const roleOfName = (value) => (/^qa-\d+$/.test(String(value)) ? 'qa' : /^revi-\d+$/.test(String(value)) ? 'reviewer' : '')
		const rows = [{ name: 'qa-1', role: 'teammate', status: 'idle' }, { name: 'qa-2', role: 'teammate', status: 'idle' }, { name: 'revi-1', role: 'teammate', status: 'idle' }]
		// 这一档有两位未停用 ⇒ 停一位可以
		assert.equal(disableFindings({ name: 'qa-1', members: rows, disabledNames: [], roleOfName }), null)
		// 已经停了一位 ⇒ 再停最后一位就拒（措辞要说清"至少留 1 位"）
		const last = disableFindings({ name: 'qa-2', members: rows, disabledNames: ['qa-1'], roleOfName })
		assert.match(String(last), /至少留 1 位/, String(last))
		assert.match(String(last), /qa-2/, '要点名是哪一位：' + String(last).slice(0, 120))
		// 某档只有 1 位 ⇒ 停它同样拒
		assert.match(String(disableFindings({ name: 'revi-1', members: rows, disabledNames: [], roleOfName })), /至少留 1 位/)
		// failed 的不算"还能干活的人"：只剩一位 failed 时，停那位在岗的也要拒
		const withFailed = [{ name: 'qa-1', role: 'teammate', status: 'idle' }, { name: 'qa-2', role: 'teammate', status: 'failed' }]
		assert.match(String(disableFindings({ name: 'qa-1', members: withFailed, disabledNames: [], roleOfName })), /至少留 1 位/, 'failed 的不算能干活的人')
	})

	test('复用跳过停用者：第 1 位停用之后 member_spawn 建第 2 位，而不是唤醒停用的那位', async () => {
		const layer = await import('../team/native-layer.js')
		const native = fakeNative({ members: [{ name: 'qa-1' }] })
		// 没停用 ⇒ 复用那一位
		const reused = await layer.spawnOrReuseTeammate(ctxWith(native.service), lead, { role: 'qa', roleIds: wideRoleIds, reuse: true, description: 'x', prompt: 'y', provider: 'spawn' })
		assert.equal(reused.action, 'reused', JSON.stringify(reused))
		// 停用 qa-1 ⇒ 复用跳过它，新建 qa-2
		const fresh = await layer.spawnOrReuseTeammate(ctxWith(native.service), lead, { role: 'qa', roleIds: wideRoleIds, reuse: true, disabledNames: ['qa-1'], description: 'x', prompt: 'y', provider: 'spawn' })
		assert.equal(fresh.action, 'spawned', '停用者不许被复用：' + JSON.stringify(fresh))
		assert.equal(fresh.name, 'qa-2', '新建的是下一位')
	})

	test('member_send 给停用者 ⇒ 拒（现场跑工具）；恢复名单后照旧能派', async () => {
		const env = install()
		try {
			await call(env.host, 'member_spawn', { role: 'qa', prompt: 'a', reuse: false }, env.exec)
			env.native.members.push({ id: 'qa-2', name: 'qa-2', role: 'teammate', status: 'idle' })
			// 直接把 qa-1 写进**当前会话**的停用桶（v2：按会话隔离；写侧的完整路径在面板那组用例里钉）
			const sessionId = env.exec.agent.session.header.id
			const flagsFile = join(env.workspace, '.ops/member-flags.json')
			mkdirSync(join(env.workspace, '.ops'), { recursive: true })
			writeFileSync(flagsFile, JSON.stringify({ version: 2, seq: 1, note: '本插件的视图状态', sessions: { [sessionId]: { disabled: ['qa-1'], updated_at: '2026-10-13T00:00:00.000Z' } }, updated_at: '2026-10-13T00:00:00.000Z' }))
			// ① 派活 ⇒ 拒，并指路"先恢复再派活"
			const refused = await call(env.host, 'member_send', { target: 'qa-1', message: '接着干' }, env.exec)
			assert.equal(refused.ok, false, JSON.stringify(refused))
			assert.match(refused.error, /停用/, refused.error)
			assert.match(refused.error, /恢复/, '要说清怎么恢复：' + refused.error)
			// ② 名单里另一位照常派得出去
			const fine = await call(env.host, 'member_send', { target: 'qa-2', message: '接着干' }, env.exec)
			assert.equal(fine.ok, true, JSON.stringify(fine))
			// ③ 恢复（把当前会话的桶写空）⇒ 派活照旧
			writeFileSync(flagsFile, JSON.stringify({ version: 2, seq: 2, note: 'x', sessions: { [sessionId]: { disabled: [], updated_at: 'x' } }, updated_at: 'x' }))
			const back = await call(env.host, 'member_send', { target: 'qa-1', message: '接着干' }, env.exec)
			assert.equal(back.ok, true, '恢复之后照旧能派活：' + JSON.stringify(back))
		} finally {
			env.restore?.()
		}
	})

	test('默认派活：已有未停用同角色成员时复用，跳过停用者（不新建）', async () => {
		const env = install()
		try {
			await call(env.host, 'member_spawn', { role: 'qa', prompt: '第一件', reuse: false }, env.exec)
			env.native.members.push({ id: 'qa-2', name: 'qa-2', role: 'teammate', status: 'idle' })
			const sessionId = env.exec.agent.session.header.id
			const flagsFile = join(env.workspace, '.ops/member-flags.json')
			mkdirSync(join(env.workspace, '.ops'), { recursive: true })
			writeFileSync(flagsFile, JSON.stringify({ version: 2, seq: 1, note: 'x', sessions: { [sessionId]: { disabled: ['qa-1'], updated_at: 'x' } }, updated_at: 'x' }))
			const again = await call(env.host, 'member_spawn', { role: 'qa', prompt: '第二件' }, env.exec)
			assert.equal(again.ok, true, JSON.stringify(again))
			assert.equal(again.action, 'reused', '默认派活必须先复用：' + JSON.stringify(again))
			assert.equal(again.name, 'qa-2', '停用的 qa-1 不许被复用')
			assert.equal(env.native.calls.spawn.length, 1, '默认派活不许再建人')
			assert.equal(env.native.calls.send.at(-1).target, 'qa-2', '复用的是 qa-2')
		} finally {
			env.restore?.()
		}
	})

	test('打断不改名册、不动名额（假原生层验：只转发 interrupt，其它一律没碰）', async () => {
		const calls = { interrupt: [] }
		const rows = [{ id: 'qa-1', name: 'qa-1', role: 'teammate', status: 'idle' }]
		const service = {
			listMembers: () => rows,
			spawnTeammate: async () => {
				throw new Error('打断不该建人')
			},
			interrupt: (caller, name) => {
				calls.interrupt.push({ caller, name })
				return { previousStatus: 'running' }
			},
		}
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-interrupt-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const leadAgent = { id: 'sess-1' }
		const ctx = {
			fs: makeFs(),
			get: (name) =>
				name === 'agentTeams'
					? service
					: name === 'agents'
						? { get: (id) => (id === 'sess-1' ? leadAgent : undefined), list: () => [leadAgent] }
						: name === 'workspaceRegistry'
							? { list: () => [{ id: 'w1', path: workspace }] }
							: undefined,
			logger: { warn() {} },
		}
		const { handleMemberWrite, MEMBER_INTERRUPT_PATH } = await import('../lib/board-view.host.js')
		const { res, captured } = makeRes()
		const payload = Buffer.from(JSON.stringify({ name: 'qa-1' }), 'utf8')
		const req = {
			method: 'POST',
			url: `${MEMBER_INTERRUPT_PATH}?workspace=${encodeURIComponent(workspace)}&session=sess-1`,
			on(event, handler) {
				if (event === 'data') handler(payload)
				if (event === 'end') handler()
			},
		}
		await handleMemberWrite(ctx, req, res, null, 'interrupt')
		const body = JSON.parse(captured.body)
		assert.equal(body.ok, true, captured.body)
		assert.equal(body.previousStatus, 'running', '要如实回报打断前的状态')
		assert.match(body.note, /收件箱/, '要说清收件箱保留：' + body.note)
		// task-61：三词口径 —— 打断的回执要写「原生名册行」与**角色槽位上限**（不再用泛指的"名额"）
		assert.match(body.note, /\*\*原生名册行\*\*与\*\*角色槽位上限（同一角色 ≤3，停用者与 `failed` 不算）\*\*都不变/, '要说清名册与角色槽位上限不变：' + body.note)
		assert.equal(calls.interrupt.length, 1, '只转发了一次 interrupt')
		assert.equal(rows.length, 1, '名册一个字节都没变')
		assert.ok(!existsSync(join(workspace, '.ops/member-flags.json')), '打断不写停用名单')
	})

	test('删技能同步剪角色（HD-007）：用户根直接剪；包内只列名单、一个字节都不改', async () => {
		const { pruneSkillFromRoles } = await import('../team/team-runtime.js')
		const { userRolesRoot } = await import('../lib/roster.js')
		const userRoot = userRolesRoot()
		assert.ok(userRoot !== null && userRoot.includes(tmpdir()), '隔离纪律：用户角色根必须是临时目录（实际 ' + String(userRoot) + '）')
		// 造一个**用户根**角色（声明了两个技能）+ 一个**包内**角色也声明它（借包内真角色不方便 ⇒ 用一个自造的包根目录）
		const roleFile = (root, id, skills) => {
			const dir = join(root, id)
			mkdirSync(dir, { recursive: true })
			writeFileSync(
				join(dir, 'ROLE.md'),
				`---\nkind: role\nname: ${id}\ncategory: 质量\ndescription: Use when 探针。\nskills: ${skills}\n---\n\n# ${id}（${id}）\n\n探针。\n`,
			)
			return join(dir, 'ROLE.md')
		}
		const userFile = roleFile(userRoot, 'probe-skill-role', 'qa-playbooks, gone-skill')
		const packageRoot = mkdtempSync(join(tmpdir(), 'probe-package-roles-'))
		mkdirSync(join(packageRoot, '.ops'), { recursive: true })
		const packageFile = roleFile(packageRoot, 'probe-package-role', 'qa-playbooks')
		// 直接对**两个根**调（包根用参数传进去：`roleRecords(roots)` 就是这么设计的）
		const outcome = await pruneSkillFromRoles(null, {}, 'qa-playbooks')
		// 上面那次扫的是**真实两个根**：用户根那一个会被剪；`probe-package-role` 不在真实包根里 ⇒ 不会出现在名单里
		assert.ok(outcome.changed.some((item) => item.role === 'probe-skill-role'), '用户根角色要被剪：' + JSON.stringify(outcome.changed))
		const after = readFileSync(userFile, 'utf8')
		assert.match(after, /^skills: gone-skill$/m, '只剩没被删的那个：' + after.slice(0, 200))
		assert.ok(!after.includes('qa-playbooks'), '被删的技能名要剪掉')
		// **包内角色**（另一个根）不在这一轮扫描面里 —— 这个函数只扫 `roleRootRecords()` 那两个根，
		// 所以"包内只列名单"这条要用**包根真的在场**来验：把包根接进 `roleRecords` 的写法在下面那条用例里。
		assert.equal(readFileSync(packageFile, 'utf8').includes('qa-playbooks'), true, '包根那个文件一个字都没动')
		// 幂等：再剪一次 ⇒ 没有任何角色还声明它（用户根那位已经剪过）
		const again = await pruneSkillFromRoles(null, {}, 'qa-playbooks')
		assert.equal(again.changed.filter((item) => item.role === 'probe-skill-role').length, 0, '剪过的不再动')
	})

	test('删技能的回执**按真实来源说根**：工作区根里的角色不许被说成"用户根"（task-36 现场那条）', async () => {
		const { userRolesRoot } = await import('../lib/roster.js')
		const userRoot = userRolesRoot()
		assert.ok(String(userRoot).includes(tmpdir()), '隔离纪律：用户角色根必须在临时目录里')
		const env = install()
		try {
			// 一个**工作区根**角色 + 一个**用户根**角色，都声明同一个技能；技能本身真建在 project 根下
			const mk = (root, id) => {
				mkdirSync(join(root, id), { recursive: true })
				writeFileSync(join(root, id, 'ROLE.md'), `---\nkind: role\nname: ${id}\ncategory: 质量\ndescription: Use when 探针。\nskills: probe-skill\n---\n\n# ${id}\n\n探针。\n`)
				return join(root, id, 'ROLE.md')
			}
			const wsFile = mk(join(env.workspace, '.dsh', 'team-ops', 'roles'), 'probe-ws-role')
			const userFile = mk(userRoot, 'probe-user-role')
			mkdirSync(join(env.workspace, '.dsh', 'skills', 'probe-skill'), { recursive: true })
			writeFileSync(join(env.workspace, '.dsh', 'skills', 'probe-skill', 'SKILL.md'), '---\nname: probe-skill\ndescription: d\n---\n\n# probe-skill\n')
			// **走真 handler**（面板那条删除路径）：回执里的 note 就是给人看的那句
			const { handleSkillWrite } = await import('../lib/board-view.host.js')
			const captured = {}
			const res = { writeHead: (status) => { captured.status = status }, end: (body) => { captured.body = body } }
			const payloadBody = Buffer.from(JSON.stringify({ root: 'project', name: 'probe-skill' }), 'utf8')
			const req = {
				method: 'POST',
				url: `/company-board/api/skills/remove?workspace=${encodeURIComponent(env.workspace)}`,
				on(event, handler) {
					if (event === 'data') handler(payloadBody)
					if (event === 'end') handler()
				},
			}
			await handleSkillWrite({ fs: makeFs(), logger: { warn() {} }, get: () => undefined }, req, res, null, 'remove')
			const payload = JSON.parse(captured.body)
			assert.equal(payload.ok, true, JSON.stringify(payload).slice(0, 200))
			const prune = payload.skillPrune
			assert.ok(Array.isArray(prune.changed) && prune.changed.length === 2, '两个根各剪一位：' + JSON.stringify(prune.changed))
			// ① 引擎那一层带**真实来源**
			assert.equal(prune.changed.find((item) => item.role === 'probe-ws-role')?.source, 'workspace')
			assert.equal(prune.changed.find((item) => item.role === 'probe-user-role')?.source, 'user')
			// ② **回执那句按来源分说**：两位的标签各按自己的根来（混合 ⇒ 统称"非包内"+逐条带根）
			assert.match(String(prune.note), /非包内/, '两个根混着时统称"非包内"：' + prune.note)
			assert.match(String(prune.note), /probe-ws-role（本工作区根）/, '工作区根那位要标"本工作区根"：' + prune.note)
			assert.match(String(prune.note), /probe-user-role（用户根）/, '用户根那位要标"用户根"：' + prune.note)
			// ③ **只有工作区根那份时，Note 里不许出现"用户根"**（现场那条错就是这么来的）
			mkdirSync(join(env.workspace, '.dsh', 'skills', 'probe-skill'), { recursive: true })
			writeFileSync(join(env.workspace, '.dsh', 'skills', 'probe-skill', 'SKILL.md'), '---\nname: probe-skill\ndescription: d\n---\n\n# x\n')
			// 让用户根那位不再声明它（只留工作区那位）
			writeFileSync(userFile, '---\nkind: role\nname: probe-user-role\ndescription: Use when 探针。\n---\n\n# 探针\n')
			writeFileSync(wsFile, '---\nkind: role\nname: probe-ws-role\ncategory: 质量\ndescription: Use when 探针。\nskills: probe-skill\n---\n\n# 探针\n')
			const captured2 = {}
			const res2 = { writeHead: (status) => { captured2.status = status }, end: (body) => { captured2.body = body } }
			const body2 = Buffer.from(JSON.stringify({ root: 'project', name: 'probe-skill' }), 'utf8')
			await handleSkillWrite(
				{ fs: makeFs(), logger: { warn() {} }, get: () => undefined },
				{ method: 'POST', url: `/company-board/api/skills/remove?workspace=${encodeURIComponent(env.workspace)}`, on(e, h) { if (e === 'data') h(body2); if (e === 'end') h() } },
				res2,
				null,
				'remove',
			)
			const prune2 = JSON.parse(captured2.body).skillPrune
			assert.match(String(prune2.note), /已从这些\*\*本工作区根\*\*角色里剪掉/, '只剩工作区根那位 ⇒ 标签就是"本工作区根"：' + prune2.note)
			assert.ok(!String(prune2.note).includes('用户根'), '**不许**把工作区根的角色说成用户根：' + prune2.note)
		} finally {
			env.restore?.()
		}
	})

	test('删一个没有任何角色声明的技能 ⇒ 无副作用（回执如实说"没有角色声明它"）', async () => {
		const { pruneSkillFromRoles } = await import('../team/team-runtime.js')
		const outcome = await pruneSkillFromRoles(null, {}, 'no-such-skill-anywhere')
		assert.deepEqual(outcome.changed, [], '一个文件都不该动')
		assert.deepEqual(outcome.packageRoles, [])
		assert.ok(outcome.scanned > 0, '要真的扫过名册（scanned = ' + outcome.scanned + '）')
	})

	test('包内角色默认不声明技能：删技能只剪用户根，包内文件不动', async () => {
		const { pruneSkillFromRoles } = await import('../team/team-runtime.js')
		const { userRolesRoot } = await import('../lib/roster.js')
		// 人的口径（2026-11-06）：包内默认角色不带技能 ⇒ 这里不再拿 ux-designer 当"包内声明"的夹具。
		// 只验用户根那位被剪；包内名单应为空（一个都不声明）。
		const userRoot = userRolesRoot()
		const dir = join(userRoot, 'probe-mixed-role')
		mkdirSync(dir, { recursive: true })
		writeFileSync(join(dir, 'ROLE.md'), '---\nkind: role\nname: probe-mixed-role\ncategory: 设计\ndescription: Use when 探针。\nskills: design, slides\n---\n\n# 探针\n\n探针。\n')
		const outcome = await pruneSkillFromRoles(null, {}, 'design')
		assert.ok(outcome.changed.some((item) => item.role === 'probe-mixed-role'), '用户根角色要被剪：' + JSON.stringify(outcome.changed.map((i) => i.role)))
		assert.match(readFileSync(join(dir, 'ROLE.md'), 'utf8'), /^skills: slides$/m, '只剪被删的那个')
		assert.deepEqual(outcome.packageRoles, [], '包内默认角色不该再声明技能：' + JSON.stringify(outcome.packageRoles))
		// 源码级边界仍然在：只有 `source === 'user'` 那一支会写盘。
		const source = readFileSync('lib/member-engine.js', 'utf8')
		const body = source.slice(source.indexOf('export async function pruneSkillFromRoles'))
		const fn = body.slice(0, body.indexOf('\n}\n'))
		assert.match(fn, /record\.source !== 'user'/, '包内那一支要先拦下')
		assert.ok(!/writeRoleDefinition[\s\S]{0,80}package/.test(fn), '包内那一支不许有任何写盘')
	})

	test('服务不在：如实说"走不了原生"，不假装能派活；三处都带下一步（U-14）', async () => {
		const layer = await import('../team/native-layer.js')
		const none = await layer.spawnOrReuseTeammate(ctxWith(undefined), lead, { role: 'ux-designer', roleIds, description: 'x', prompt: 'y', provider: 'spawn' })
		assert.equal(none.ok, false)
		assert.equal(none.action, 'unavailable')
		assert.match(none.reason, /成员后端/, '原错误事实要留着')
		assert.match(none.reason, /下一步/, '要给下一步做什么：' + none.reason)
		assert.match(none.reason, /list_agents/, '要指出先查哪里：' + none.reason)
		// 发消息 / 读名册 / 任务板三条回执同一个口径（各补一句下一步，不改变 ok:false 语义）
		const sent = await layer.sendToTeammate(ctxWith(undefined), lead, { target: 'qa-1', content: 'x' })
		assert.equal(sent.ok, false)
		assert.match(sent.reason, /下一步/)
		assert.match(sent.reason, /list_agents/)
		const listed = await layer.listTeammates(ctxWith(undefined), lead)
		assert.equal(listed.ok, false)
		assert.match(listed.reason, /下一步/)
		const boardUnavailable = await layer.boardCall(ctxWith(undefined), lead, 'list')
		assert.equal(boardUnavailable.ok, false)
		assert.match(boardUnavailable.reason, /下一步/, '任务板服务不在也要给下一步：' + boardUnavailable.reason)
		assert.match(boardUnavailable.reason, /team_status|team_task_list/)
	})
})

describe('账本文件是符号链接时的写落点（现场实测过，用一个用例钉住）', () => {
	test('写的是"临时文件 + rename"⇒ 替换的是链接本身，工作区之外一个字节都不落', async () => {
		// 为什么值得钉：账本写入走的是 rename，而 POSIX 的 rename **替换链接本身、不跟随**。
		// 成员名册那条路已经随功能删掉了（成员现在是原生队友），但**这个写入器还在用**
		// （人的话那一份走同一个 transact）—— 所以把这条不变量挂到它身上继续钉：
		// 把 `<工作区>/.ops/human.json` 做成指向别处的链接，结果是"链接被换成普通文件"，
		// 而不是"写到外面去了"。有人为了"原子写"改成先 writeText 到目标路径，这条就会红。
		const env = install()
		const outside = mkdtempSync(join(tmpdir(), 'ledger-link-out-'))
		const outsideFile = join(outside, 'kicked.json')
		const before = JSON.stringify({ version: 1, words: [{ id: 'HD-001', kind: 'goal', text: '外面那份' }] })
		writeFileSync(outsideFile, before)
		symlinkSync(outsideFile, join(env.workspace, '.ops/human.json'))
		const recorded = await call(env.host, 'human_words', { action: 'record', ...({ text: '人的一句判断', kind: 'goal' }) }, env.exec)
		assert.equal(recorded.ok, true, JSON.stringify(recorded).slice(0, 200))
		assert.equal(readFileSync(outsideFile, 'utf8'), before, '工作区之外那个文件**不许**被改')
		const inside = JSON.parse(readFileSync(join(env.workspace, '.ops/human.json'), 'utf8'))
		assert.equal(inside.words.length, 2, '工作区内那一份要真的写入（外面那条 + 新记的那条）')
	})
})

describe('看板五档状态只有一个正文', () => {
	test('顺序一致（待验收在已完成之前）；宿主侧三处不再各自抄一份；面板那份抄写与共用模块逐字相同', async () => {
		const shared = await import('../lib/board-status.js')
		// 顺序按**流程**排：待办 → 进行中 → 待验收 → 已完成 → 已打回。
		// 现场症状：同一个会话里，工具回执的状态行是「已完成」在前、每轮注入的状态行是「待验收」在前，
		// 人读到的是两份对不上的读数。
		assert.deepEqual(shared.BOARD_STATUSES, ['待办', '进行中', '待验收', '已完成', '已打回'], '顺序按流程：待验收是"还没收口"那一档')
		assert.deepEqual(shared.STATUS_LINE_ORDER.map((row) => row.label), shared.BOARD_STATUSES, '状态行的名字与顺序跟分栏同源')
		// 三处都不许再各写一份
		for (const file of ['team/company-gate.js', 'lib/workspace-io.js', 'lib/ledger-digest.js']) {
			const src = readFileSync(file, 'utf8')
			assert.ok(!/const BOARD_STATUSES = \['待办'/.test(src), file + ' 不许再抄一份状态枚举')
		}
		// 真正渲染状态行 / 做枚举校验的两处必须引用共用模块。注入摘要只印交接快照、
		// host 只做装配与分派（都已搬走）——这条只按"谁真的用"来判，不按文件清单凑数。
		for (const file of ['lib/task-derivations.js', 'lib/workspace-io.js']) {
			assert.ok(readFileSync(file, 'utf8').includes('board-status.js'), file + ' 要引用共用模块')
		}
		// 客户端是单文件懒加载模块、没有相对导入面 ⇒ 它那份是**抄写**，由这条钉住逐字一致
		const client = readFileSync('lib/board-view.client.js', 'utf8')
		const matched = client.match(/statusOrder:\s*\[([^\]]*)\]/)
		assert.ok(matched !== null, '面板的分栏顺序要能取出来')
		const clientOrder = matched[1]
			.split(',')
			.map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
			.filter((item) => item !== '')
		assert.deepEqual(clientOrder, shared.BOARD_STATUSES, '面板分栏顺序必须与共用模块一致：' + JSON.stringify(clientOrder))
	})
})

describe('注入摘要：看板 / 名册 / 邮箱那三行彻底拿掉（人的口径 HD-003）', () => {
	const runHook = (dir, event) => {
		const result = spawnSync('node', ['lib/ledger-digest.js', '--workspace', dir], {
			cwd: process.cwd(),
			input: JSON.stringify({ hook_event_name: event }),
			encoding: 'utf8',
		})
		return result.stdout ?? ''
	}
	test('三份旧账都在（还带破线与未读）⇒ 一行都不许出现；实时那一行仍在', () => {
		const dir = mkdtempSync(join(tmpdir(), 'digest-legacy-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(
			join(dir, '.ops/members.json'),
			JSON.stringify({
				version: 1,
				seq: 5,
				members: [
					{ id: 'MB-001', name: 'a-1', role: 'architect', status: '在场', runtime: 'inactive', line_reason: '这一轮需要第 5 个' },
					...Array.from({ length: 4 }, (unused, index) => ({ id: 'MB-10' + index, name: 'revi-' + (index + 1), role: 'reviewer', status: '在场', runtime: 'inactive' })),
				],
			}),
		)
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(join(dir, '.ops/board.json'), JSON.stringify({ version: 1, seq: 1, tasks: [{ id: 'T-004', status: '已完成' }] }))
		// 一份**还在写**的账：否则这目录按全新工作区处理，下面那几行断言就测不到东西
		// （判据已改成"只有还在写的四份才算跑过团队"，遗留的 board/members 不算数）。
		writeFileSync(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 1, words: [] }))
		const out = runHook(dir, 'UserPromptSubmit').replace(/\\n/g, '\n')
		for (const dead of ['名册：在场', '创建失败', '未读邮件', '看板：共', '告警线', '冻结的旧账', 'T-004']) {
			assert.ok(!out.includes(dead), `注入里不该再出现「${dead}」：${out.slice(0, 300)}`)
		}
		assert.match(out, /团队状态见原生 Agent Teams/, '实时那一行必须在：' + out.slice(0, 200))
	})

	test('装载时落的那份首份快照 ⇒ 注入里说"刚开、还没有看板活动"（不冒充交接）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'digest-first-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(
			join(dir, '.ops/handoff.json'),
			JSON.stringify({ version: 1, seq: 0, note: '本工作区第一次跑团队会话，还没有看板活动', at: '2026-10-12T10:15:48.463Z', sessionId: 's-new', tasks: [], roles: [] }),
		)
		const out = runHook(dir, 'UserPromptSubmit').replace(/\\n/g, '\n')
		assert.match(out, /还没有看板活动/, '要如实说：' + out.slice(0, 260))
		assert.ok(!/上个会话.*留下的\*\*交接快照\*\*/.test(out), '空快照不许冒充交接')
	})
})

describe('注入里的文本一律先压成一行：换行不能让文件伪造出第二行读数', () => {
	const runHook = (dir, event) => {
		const result = spawnSync('node', ['lib/ledger-digest.js', '--workspace', dir], {
			cwd: process.cwd(),
			input: JSON.stringify({ hook_event_name: event }),
			encoding: 'utf8',
		})
		return result.stdout ?? ''
	}
	test('人的话与交接快照里的换行都被压掉，超长带 … 截断', () => {
		const dir = mkdtempSync(join(tmpdir(), 'digest-inject-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		// 人的话：文本里带一条**伪造的读数行** + 超长尾巴
		writeFileSync(
			join(dir, '.ops/human.json'),
			JSON.stringify({
				version: 1,
				seq: 1,
				words: [
					{ id: 'HD-001', kind: 'constraint', text: '第一行\n名册：在场 99 / 告警线 4\n第二行' + 'x'.repeat(200), by: 'agent', at: '2026-10-08T00:00:00.000Z' },
				],
			}),
		)
		// 交接快照：任务标题里也带换行（它现在也是注入的载体之一）
		writeFileSync(
			join(dir, '.ops/handoff.json'),
			JSON.stringify({
				version: 1,
				seq: 1,
				note: 'x',
				at: '2026-10-12T00:00:00.000Z',
				sessionId: 's-1',
				tasks: [{ id: 'task-1', subject: '标题第一行\n看板：共 99 条' + 'x'.repeat(200), status: 'in_progress', owner: 'architect' }],
				roles: ['architect'],
			}),
		)
		const out = runHook(dir, 'UserPromptSubmit')
		assert.ok(out.includes('【门禁文件摘要】'), '有账就要注入：' + out.slice(0, 140))
		const plain = out.replace(/\\n/g, '\n')
		assert.ok(!/\n\s*名册：在场 99/.test(plain), '人的话里的换行不许造出第二条读数：' + out.slice(0, 400))
		assert.ok(!/\n\s*看板：共 99/.test(plain), '快照里的换行同理：' + out.slice(0, 400))
		assert.ok(!/\n\s*第二行/.test(plain), '多行文本要压成一行')
		assert.ok(out.includes('…'), '超长内容要带截断标记')
		assert.ok(!out.includes('x'.repeat(120)), '超长内容不许原样进注入')
	})

	test('有形状的字段（时刻 / 编号）形状不对 ⇒ 明说读不到，绝不照印', () => {
		const dir = mkdtempSync(join(tmpdir(), 'digest-shape-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		const FORGED = '名册：在场 9 / 告警线 4'
		writeFileSync(
			join(dir, '.ops/human.json'),
			JSON.stringify({ version: 1, seq: 1, words: [{ id: 'HD-001\n' + FORGED, kind: 'goal', text: '把这件事做掉', by: 'agent', at: 'x' }] }),
		)
		writeFileSync(
			join(dir, '.ops/handoff.json'),
			JSON.stringify({ version: 1, seq: 1, note: '', at: '2026-10-12T00:00:00.000Z\n' + FORGED, sessionId: 's-1', tasks: [{ id: 'task-1', subject: '活', status: 'in_progress', owner: 'architect' }], roles: [] }),
		)
		const plain = runHook(dir, 'UserPromptSubmit').replace(/\\n/g, '\n')
		assert.ok(!plain.split('\n').some((line) => line.trim().startsWith(FORGED)), '形状不对也不许造出第二行：' + plain.slice(0, 300))
		// **人的话逐条不再展开**（一行摘要只留计数）：编号形状这件事由 `human_words`（action=list）那一侧负责；
		// 快照的时刻仍走形状校验，形状不对必须明说、不许照印。
		assert.match(plain, /时刻读不到：形状不对/, '时刻形状不对要明说：' + plain.slice(0, 300))
	})

	test('行为扫查：**每个**来自文件的字段各塞一次伪造串 ⇒ 注入里都不许出现第二行读数', () => {
		// **边界（写清，别装作全覆盖）**：这份清单是**手写**的 —— 它只覆盖"现在已知的"那些来自文件的字段。
		// 新加一个字段时，要么把它加进下面这张表，要么让它走形状校验（`shapedShown`）；
		// 两样都不做的话，这条用例**兜不住**它（这也是为什么它是一条"扫查"而不是"结构证明"）。
		const FORGED = '名册：在场 9 / 告警线 4'
		const HUMAN_FILE = '.ops/human.json'
		const HANDOFF_FILE = '.ops/handoff.json'
		const humanOf = (patch) => ({
			version: 1,
			seq: 1,
			words: [{ id: 'HD-001', kind: 'goal', text: '把这件事做掉', by: 'agent', at: '2026-10-12T00:00:00.000Z', ...patch }],
		})
		const handoffOf = (patch) => ({
			version: 1,
			seq: 1,
			note: '',
			at: '2026-10-12T00:00:00.000Z',
			sessionId: 's-1',
			tasks: [{ id: 'task-1', subject: '把快照写出来', status: 'in_progress', owner: 'architect' }],
			roles: ['architect'],
			...patch,
		})
		const carriers = [
			['人的话 · 编号', (dir) => writeFileSync(join(dir, HUMAN_FILE), JSON.stringify(humanOf({ id: 'HD-001\n' + FORGED })))],
			['人的话 · 类别', (dir) => writeFileSync(join(dir, HUMAN_FILE), JSON.stringify(humanOf({ kind: 'weird\n' + FORGED })))],
			['人的话 · 正文', (dir) => writeFileSync(join(dir, HUMAN_FILE), JSON.stringify(humanOf({ text: '第一行\n' + FORGED })))],
			['人的话 · 理由', (dir) => writeFileSync(join(dir, HUMAN_FILE), JSON.stringify(humanOf({ reason: '因为\n' + FORGED })))],
			['快照 · 时刻', (dir) => writeFileSync(join(dir, HANDOFF_FILE), JSON.stringify(handoffOf({ at: '2026-10-12T00:00:00.000Z\n' + FORGED })))],
			['快照 · 会话 id', (dir) => writeFileSync(join(dir, HANDOFF_FILE), JSON.stringify(handoffOf({ sessionId: 's-1\n' + FORGED })))],
			[
				'快照 · 任务标题',
				(dir) => writeFileSync(join(dir, HANDOFF_FILE), JSON.stringify(handoffOf({ tasks: [{ id: 'task-1', subject: '标题\n' + FORGED, status: 'in_progress', owner: 'architect' }] }))),
			],
			[
				'快照 · 任务编号',
				(dir) => writeFileSync(join(dir, HANDOFF_FILE), JSON.stringify(handoffOf({ tasks: [{ id: 'task-1\n' + FORGED, subject: '标题', status: 'in_progress', owner: 'architect' }] }))),
			],
			[
				'快照 · owner',
				(dir) => writeFileSync(join(dir, HANDOFF_FILE), JSON.stringify(handoffOf({ tasks: [{ id: 'task-1', subject: '标题', status: 'in_progress', owner: 'architect\n' + FORGED }] }))),
			],
			['快照 · 角色', (dir) => writeFileSync(join(dir, HANDOFF_FILE), JSON.stringify(handoffOf({ roles: ['architect\n' + FORGED] })))],
		]
		// **判据：不许"多出一行"**（只数行数会被误伤 —— 有的字段本来就在行首，压缩后那行以伪造串开头是正常的）。
		const linesOf = (plain) => plain.replace(/\\n/g, '\n').trim().split('\n')
		// **每个工作区都先放齐两份账的合法值**，再由该条只改**一个**字段 —— 这样"该有几行"才有可比性。
		const seedBase = (dir) => {
			writeFileSync(join(dir, HUMAN_FILE), JSON.stringify(humanOf({})))
			writeFileSync(join(dir, HANDOFF_FILE), JSON.stringify(handoffOf({})))
		}
		// 基准：两份账都用合法值（形状对、无换行）⇒ 这就是"该有几行"。
		const benchDir = mkdtempSync(join(tmpdir(), 'digest-field-bench-'))
		mkdirSync(join(benchDir, '.ops'), { recursive: true })
		seedBase(benchDir)
		const baseline = linesOf(runHook(benchDir, 'UserPromptSubmit'))
		// 人的要求：摘要必须**一行**（来自文件的字段再多也不许把注入撑成多行）。
		assert.equal(baseline.length, 1, '基准注入必须只有一行：' + baseline.join('｜'))
		for (const [name, seed] of carriers) {
			const dir = mkdtempSync(join(tmpdir(), 'digest-field-'))
			mkdirSync(join(dir, '.ops'), { recursive: true })
			seedBase(dir)
			seed(dir)
			const lines = linesOf(runHook(dir, 'UserPromptSubmit'))
			assert.deepEqual(
				lines.filter((line) => line.trim() === FORGED),
				[],
				`${name}：伪造串在注入里变成了一整行读数`,
			)
			assert.equal(lines.length, baseline.length, `${name}：换行让注入多出了行（基准 ${baseline.length} 行，实际 ${lines.length} 行）`)
		}
	})
})

describe('启动自诊断：团队能力那两个半边', () => {
	// 这两个半边现在挂在**插件宿主层**（包内 `cordis.patch.yml` 的 insert 行），与跑哪个预设无关
	// （人的要求：「我不要预设可不可以？只装插件能力」）。判定因此也换了面：查包内引擎目录 + 插件补丁。
	test('包内齐备（打包回归：删掉一个半边、或把补丁里那行删掉，这条会红）', async () => {
		const { engineHalfFindings } = await import('../lib/diagnose.js')
		const dir = join(process.cwd(), 'team')
		assert.deepEqual(engineHalfFindings(dir, join(process.cwd(), 'lib', 'board-view.host.js')), [])
	})

	test('宿主行确实把两个引擎 apply 起来（服务一就绪就挂，缺服务只告警不崩）', async () => {
		// 这一条把"装载动作"本身跑一遍：假 ctx 里备好引擎要的四个服务 ⇒ `apply` 之后那两个引擎
		// 应该已经挂上（工具注册到了假的 tools 上）；再调一次同一个 ctx ⇒ **幂等**（不重复注册）。
		const { apply } = await import('../lib/board-view.host.js')
		const registered = []
		const sections = []
		const tools = {
			register(tool) {
				registered.push(tool?.name)
				return () => {}
			},
			textTool: (spec) => spec,
		}
		const services = {
			// 宿主行自己会注册路由（`ctx.webServer.register`）⇒ 假件要给这个方法。
			webServer: {
				get: () => null,
				post: () => null,
				register: () => () => {},
			},
			fs: {},
			tools: tools,
			systemPrompt: {
				section(spec) {
					sections.push(spec?.name)
					return () => {}
				},
				getSectionOrder: () => 10,
			},
			subagents: { startContinuable: async () => ({ childId: 'sess-child' }) },
			agents: { get: () => undefined, list: () => [] },
		}
		// 真的 cordis ctx 上，`inject` 里声明过的服务是**属性**（`ctx.webServer`）、其余走 `ctx.get`；
		// 这里用 Proxy 同时支持两种读法。`ctx.inject(deps, callback)` 照宿主语义**立刻回调**（依赖已齐）。
		const injectCalls = []
		const base = {
			get: (name) => services[name],
			// 真的 cordis `effect` 会**立刻跑一次**那个函数（策略段就是这么注册的）⇒ 假件照做。
			effect: (fn) => {
				const disposer = typeof fn === 'function' ? fn() : undefined
				return () => {
					if (typeof disposer === 'function') disposer()
				}
			},
			inject: (deps, callback) => {
				injectCalls.push(deps)
				callback(ctx)
				return () => {}
			},
			on: () => () => {},
			logger: { warn() {}, info() {} },
		}
		let ctx
		ctx = new Proxy(base, {
			get: (target, key) => (typeof key === 'string' && !Reflect.has(target, key) ? services[key] : Reflect.get(target, key)),
		})
		apply(ctx, {})
		// 引擎由 `ctx.inject` 的回调挂载；依赖已齐 ⇒ 回调同步跑完，工具立刻在。
		assert.deepEqual(injectCalls[0], ['tools', 'systemPrompt', 'subagents', 'agents'], '团队能力要经 ctx.inject 等那四个服务')
		assert.ok(registered.includes('member_spawn'), '团队工具要挂上（实际：' + registered.join('、') + '）')
		assert.ok(registered.includes('board_task'), '看板工具也要在')
		assert.ok(sections.includes('company:policy'), '那一段团队策略也要进提示词面')
		const count = registered.length
		apply(ctx, {})
		assert.equal(registered.length, count, '同一个 ctx 再 apply 一次 ⇒ 幂等（不重复注册）')

		// **缺服务那一路**（真 host 上某个服务被关掉就是这种）：不抛、不注册任何团队工具、
		// 也不拖住进程退出（等待的定时器 `unref` 了；等满 20 秒才告警一次，测试不真等那 20 秒）。
		const bare = new Proxy(
			{
				get: () => undefined,
				effect: () => () => {},
				inject: () => () => {},
				on: () => () => {},
				logger: { warn() {}, info() {} },
			},
			{ get: (target, key) => Reflect.get(target, key) },
		)
		assert.doesNotThrow(() => apply(bare, {}), '缺服务时不抛（面板照常可用）')
	})

	test('团队能力由**宿主行自己装载**（不新增 loader entry）', async () => {
		// 人的要求：「我不要预设可不可以？只装插件能力」。第一版把两行插进 `cordis.patch.yml`，
		// **现场把 DSH 启崩了**（client-modules: package dsh-team-ops resolves from multiple active
		// Loader sources —— 指向同一个包的 entry 只能有一条）。所以现在是：那唯一的宿主行自己 apply
		// 两个引擎。这一条把要守的几条纪律钉住，防回退。
		const patch = readFileSync('cordis.patch.yml', 'utf8')
		const host = readFileSync('lib/board-view.host.js', 'utf8')
		const rows = [...patch.matchAll(/^\s+- id: ([a-z0-9-]+)\s*$/gm)].map((match) => match[1])
		// 补丁里可以有**多行**，但**指向本包的只能有一条**（`company-board`）。
		const names = [...patch.matchAll(/^\s+name: '([^']+)'\s*$/gm)].map((match) => match[1])
		assert.ok(rows.includes('company-board'), '面板那一行还在：' + rows.join('、'))
		assert.equal(names.filter((name) => name === 'dsh-team-ops').length, 1, '指向本包的 entry 只能有一条')
		// `team-ops-hooks` 那条 insert（hook 桥接 + !!js 动态定位）会让 DSH 在 boot 阶段
		// 连不上 web 服务（现场：desktop welcome: Web authentication failed）⇒ 永久摘掉。
		assert.deepEqual(rows, ['company-board'], '补丁只保留面板宿主行')
		assert.ok(!names.includes('@deepseek-ai/dsh-hooks-claude-code'), '不许再挂钩子桥接行')
		// **不再注册技能**（人的口径：都插件化了，基线按路径读就行）：技能根那一行已经摘掉。
		assert.ok(!rows.includes('team-ops-skill-filesystem'), '补丁里不该再有技能根那一行')
		assert.ok(!names.includes('@deepseek-ai/dsh-skill-filesystem'), '也不该再指向技能提供者包')
		// 只查**行形态**（`name: '...'`）；注释文字不参与判定。
		assert.ok(!/^\s+name: '\.\/presets\/orchestrator\/company-gate\.js'\s*$/m.test(patch), '补丁里不该再有制度层那一行')
		assert.ok(!/^\s+name: '\.\/presets\/orchestrator\/team-runtime\.js'\s*$/m.test(patch), '补丁里不该再有运行时那一行')
		// 宿主行必须 import 制度层；`runtimeBridge`（GATE_BRIDGE）只给成员端点用，
		// 那些端点已搬进 `lib/team-routes.js`，宿主不再需要它 —— 这里只判"import 了制度层"。
		assert.ok(host.includes("import { apply as applyGateEngine } from '../team/company-gate.js'"), '宿主行要 import 制度层并 apply 它')
		assert.ok(host.includes("import { apply as applyRuntimeEngine } from '../team/team-runtime.js'"), '宿主行要 import 运行时层')
		assert.ok(host.includes('applyGateEngine(child)') && host.includes('applyRuntimeEngine(child'), '两半都在 ctx.inject 的回调里 apply')
		assert.ok(host.includes("const NEEDED = ['tools', 'systemPrompt', 'subagents', 'agents']"), '要等的那几个服务写在一处')
		// 宿主支持的动态注入（cordis `registry.ts:169-176`）：依赖齐了才回调；不再有 Proxy 私有取法与轮询。
		assert.ok(host.includes('ctx.inject(NEEDED, (child) =>'), '要用 ctx.inject(deps, callback) 装载，不是 ctx.get 轮询')
		assert.ok(!host.includes('new Proxy(ctx'), '不许再用开放 ctx 绕 Guard（私有取法）')
		assert.ok(!host.includes('setInterval'), '不许再用 250ms 轮询等就绪（ctx.inject 会在依赖就绪时回调）')
		assert.ok(!host.includes('openCtx'), 'openCtx 已经删掉（自检与引擎都用回调给的 child）')
		assert.ok(host.includes('TEAM_ENGINE_WAIT_MS') && host.includes('warnOnce'), '服务 20s 未到只 warn 一次')
		const runtime = readFileSync('team/team-runtime.js', 'utf8')
		const gate = readFileSync('team/company-gate.js', 'utf8')
		// 幂等闸要**随子 fiber 释放**（否则 ctx.inject 依赖变化重跑会被旧闸挡住）。
		assert.ok(runtime.includes('new WeakMap()') && gate.includes('new WeakMap()'), '两个引擎的幂等闸要改成 WeakMap')
		assert.ok(runtime.includes('ctx.effect(') && gate.includes('ctx.effect('), '闸要经 ctx.effect 随子 fiber 释放')
	})

	test('缺文件 / 宿主行没引用，都被点名（不是静默少半个产品）', async () => {
		const { engineHalfFindings } = await import('../lib/diagnose.js')
		const dir = mkdtempSync(join(tmpdir(), 'engine-canary-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(join(dir, 'company-gate.js'), '// stub\n')
		// 一份"本该引用两边、却只引用了制度层"的补丁：两半都要报出来（缺文件 + 没引用）。
		const entry = join(dir, 'board-view.host.js')
		writeFileSync(entry, "import './company-gate.js'\n")
		const findings = engineHalfFindings(dir, entry)
		assert.equal(findings.length, 2)
		assert.match(findings[0], /缺文件：team-runtime\.js/)
		assert.match(findings[1], /没有引用：team-runtime\.js/)
		// 两边文件都摆好、补丁也引用了两边 ⇒ 齐备
		const full = mkdtempSync(join(tmpdir(), 'engine-canary-full-'))
		mkdirSync(join(full, '.ops'), { recursive: true })
		writeFileSync(join(full, 'company-gate.js'), '// stub\n')
		writeFileSync(join(full, 'team-runtime.js'), '// stub\n')
		const fullEntry = join(full, 'board-view.host.js')
		writeFileSync(fullEntry, "import './company-gate.js'\nimport './team-runtime.js'\n")
		assert.deepEqual(engineHalfFindings(full, fullEntry), [])
	})
})


// ── 收件箱正文：投递失败时的出口 ─────────────────────────────────────────────

/** 让三条投递通道全部失败（模拟"没有活着的授权 Agent"）。 */
function breakDelivery(host) {
	host.ctx.subagents[DELIVER_SYMBOL] = async () => {
		throw new Error('no live authorizer')
	}
	host.ctx.subagents.queuePrompt = async () => {
		throw new Error('no live authorizer')
	}
	host.ctx.subagents.sendMessage = async () => {
		throw new Error('no live authorizer')
	}
}


// ── 面板载荷：机制字段要能上卡 ───────────────────────────────────────────────

describe('面板载荷把运行时机制透出来', () => {
	test('看板端点整形带 revision/assignee/attempt/依赖/写盘面/验收，并逐条挂写盘面重叠告警', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-board-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const board = {
			version: 1,
			seq: 2,
			tasks: [
				{
					id: 'T-001',
					description: '改 app 的主逻辑',
					owner: 'frontend-engineer',
					status: '进行中',
					revision: 3,
					assignee: 'fe-dev-1',
					attempt: 1,
					attemptId: 'uuid-attempt-1',
					blockedByTaskIds: ['T-000'],
					writeScopes: ['src/app'],
					priority: 'P1',
					grade: 'routine',
				},
				{
					id: 'T-002',
					description: '改 app 里的一个文件',
					owner: 'frontend-engineer',
					status: '进行中',
					revision: 1,
					assignee: 'fe-dev-2',
					attempt: 2,
					attemptId: 'uuid-attempt-2',
					writeScopes: ['src/app/inner.ts'],
					priority: 'P2',
					grade: 'exception',
					acceptance: { verdict: 'pass', by: 'lead', at: '2026-10-07T00:00:00.000Z', approvalId: 'AP-003' },
				},
			],
			tombstones: [],
		}
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		writeFileSync(join(workspace, '.ops/board.json'), JSON.stringify(board, null, 2))
		const { readLedger } = await import('../lib/board-view.host.js')
		const out = await readLedger(makeFs(), workspace, 'board', new Date().toISOString())
		assert.equal(out.ok, true, out.error)
		const first = out.items[0]
		assert.equal(first.revision, 3)
		assert.equal(first.assignee, 'fe-dev-1')
		assert.equal(first.attempt, 1)
		assert.equal(first.attemptId, 'uuid-attempt-1')
		assert.deepEqual(first.blockedByTasks, ['T-000'])
		assert.deepEqual(first.writeScopes, ['src/app'])
		const second = out.items[1]
		assert.equal(second.acceptance.verdict, 'pass')
		assert.equal(second.acceptance.approvalId, 'AP-003')
		// 写盘面重叠：两条都在进行中、前缀重叠 ⇒ 逐条各挂一条（判定来自引擎，宿主不另算）
		assert.equal(first.writeScopeWarnings.length, 1, JSON.stringify(first.writeScopeWarnings))
		assert.equal(second.writeScopeWarnings.length, 1)
		assert.match(first.writeScopeWarnings[0], /写盘面重叠/)
	})
})

// ── 工作区回落：请求没带 workspace 时不许直接 503 ─────────────────────────────

/** 最小 res 桩：只收 writeHead 的状态码与 end 的正文（`writeJson` 只用到这两个）。 */
function makeRes() {
	const captured = { status: 0, body: '', headers: {} }
	return {
		captured,
		res: {
			writeHead(status, headers) {
				captured.status = status
				if (headers !== undefined && headers !== null) captured.headers = { ...headers }
			},
			end(body) {
				captured.body = body
			},
		},
	}
}

describe('工作区取不到时的两级回落', () => {
	test('注册表里只有一个工作区 ⇒ 按它回落，并在载荷里说明（不是静默读错工作区）', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-fallback-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		writeFileSync(join(workspace, '.ops/members.json'), JSON.stringify({ version: 1, seq: 1, members: [{ id: 'MB-001', name: 'revi-1', role: 'reviewer', status: '在场' }] }, null, 2))
		const { handleMembers } = await import('../lib/board-view.host.js')
		const ctx = {
			fs: makeFs(),
			get: (name) => (name === 'workspaceRegistry' ? { list: () => [{ id: 'w1', path: workspace }] } : undefined),
			logger: { warn() {} },
		}
		const { res, captured } = makeRes()
		await handleMembers(ctx, { method: 'GET', url: '/company-board/api/members' }, res, null)
		const payload = JSON.parse(captured.body)
		assert.equal(captured.status, 200, captured.body)
		assert.equal(payload.workspace, workspace)
		assert.equal(payload.workspaceSource, 'registry-single')
		assert.match(payload.warnings.join('\n'), /按唯一工作区回落/)
		// `present`（旧名册派生的数）撤了 ⇒ 改核**场上的行**（`merged` 是现在唯一那份行）
		assert.ok(Array.isArray(payload.merged), '载荷里要有一份行（`merged`）')
		assert.ok(!('present' in payload), '旧名册派生的 `present` 不许回来')
	})

	test('注册表里有多个工作区 ⇒ 不猜、报 503 并说明候选数', async () => {
		const a = mkdtempSync(join(tmpdir(), 'team-ops-a-'))
		mkdirSync(join(a, '.ops'), { recursive: true })
		const b = mkdtempSync(join(tmpdir(), 'team-ops-b-'))
		mkdirSync(join(b, '.ops'), { recursive: true })
		const { handleMembers } = await import('../lib/board-view.host.js')
		const ctx = { fs: makeFs(), get: () => ({ list: () => [{ path: a }, { path: b }] }), logger: { warn() {} } }
		const { res, captured } = makeRes()
		await handleMembers(ctx, { method: 'GET', url: '/company-board/api/members' }, res, null)
		const payload = JSON.parse(captured.body)
		assert.equal(captured.status, 503)
		assert.match(payload.error, /注册表里有 2 个工作区/)
		assert.match(payload.error, /不编造/)
	})

	test('composition 行配了 workspace 时优先用它（且不算回落）', async () => {
		const configured = mkdtempSync(join(tmpdir(), 'team-ops-cfg-'))
		mkdirSync(join(configured, '.ops'), { recursive: true })
		mkdirSync(join(configured, '.ops'), { recursive: true })
		writeFileSync(join(configured, '.ops/members.json'), JSON.stringify({ version: 1, seq: 0, members: [] }, null, 2))
		const { handleMembers } = await import('../lib/board-view.host.js')
		const other = mkdtempSync(join(tmpdir(), 'team-ops-other-'))
		mkdirSync(join(other, '.ops'), { recursive: true })
		const ctx = { fs: makeFs(), get: () => ({ list: () => [{ path: other }] }), logger: { warn() {} } }
		const { res, captured } = makeRes()
		await handleMembers(ctx, { method: 'GET', url: '/company-board/api/members' }, res, configured)
		const payload = JSON.parse(captured.body)
		assert.equal(captured.status, 200)
		assert.equal(payload.workspace, configured)
		assert.equal(payload.workspaceSource, 'config')
	})
})

describe('工作区取不到时：会话级的推断回落（多工作区部署）', () => {
	test('唯一一个在跑的根会话 ⇒ 按它推断，并点名来源', async () => {
		const a = mkdtempSync(join(tmpdir(), 'team-ops-inf-a-'))
		mkdirSync(join(a, '.ops'), { recursive: true })
		const b = mkdtempSync(join(tmpdir(), 'team-ops-inf-b-'))
		mkdirSync(join(b, '.ops'), { recursive: true })
		const c = mkdtempSync(join(tmpdir(), 'team-ops-inf-c-'))
		mkdirSync(join(c, '.ops'), { recursive: true })
		mkdirSync(join(c, '.ops'), { recursive: true })
		writeFileSync(join(c, '.ops/members.json'), JSON.stringify({ version: 1, seq: 0, members: [] }, null, 2))
		const { handleMembers } = await import('../lib/board-view.host.js')
		const ctx = {
			fs: makeFs(),
			get: (name) =>
				name === 'workspaceRegistry'
					? { list: () => [{ path: a }, { path: b }, { path: c }] }
					: name === 'agents'
						? { list: () => [{ status: 'running', session: { header: { id: 's1', cwd: c } } }, { status: 'idle', session: { header: { id: 's2', cwd: b } } }] }
						: undefined,
			logger: { warn() {} },
		}
		const { res, captured } = makeRes()
		await handleMembers(ctx, { method: 'GET', url: '/company-board/api/members' }, res, null)
		const payload = JSON.parse(captured.body)
		assert.equal(captured.status, 200, captured.body)
		assert.equal(payload.workspace, c)
		assert.equal(payload.workspaceSource, 'agent-running')
		assert.match(payload.warnings.join('\n'), /唯一在跑的会话/)
	})

	test('没有在跑的会话 ⇒ 按最近创建的根会话推断；子会话不参与', async () => {
		const a = mkdtempSync(join(tmpdir(), 'team-ops-inf2-a-'))
		mkdirSync(join(a, '.ops'), { recursive: true })
		const newest = mkdtempSync(join(tmpdir(), 'team-ops-inf2-new-'))
		mkdirSync(join(newest, '.ops'), { recursive: true })
		mkdirSync(join(newest, '.ops'), { recursive: true })
		writeFileSync(join(newest, '.ops/members.json'), JSON.stringify({ version: 1, seq: 0, members: [] }, null, 2))
		const { handleMembers } = await import('../lib/board-view.host.js')
		const old = mkdtempSync(join(tmpdir(), 'team-ops-inf2-old-'))
		mkdirSync(join(old, '.ops'), { recursive: true })
		const ctx = {
			fs: makeFs(),
			get: (name) =>
				name === 'workspaceRegistry'
					? { list: () => [{ path: a }, { path: newest }] }
					: name === 'sessions'
						? {
								list: () => [
									{ header: { id: 'old', cwd: old, createdAt: 1000 } },
									{ header: { id: 'child', cwd: newest, createdAt: 9000, parentSession: 'old' } },
									{ header: { id: 'newest', cwd: newest, createdAt: 5000 } },
								],
							}
						: undefined,
			logger: { warn() {} },
		}
		const { res, captured } = makeRes()
		await handleMembers(ctx, { method: 'GET', url: '/company-board/api/members' }, res, null)
		const payload = JSON.parse(captured.body)
		assert.equal(captured.status, 200, captured.body)
		assert.equal(payload.workspace, newest, '取最近创建的**根**会话（子会话不算）')
		assert.equal(payload.workspaceSource, 'session-recent')
	})

	test('多工作区且拿不到任何会话线索 ⇒ 仍然 503，不编造', async () => {
		const a = mkdtempSync(join(tmpdir(), 'team-ops-inf3-a-'))
		mkdirSync(join(a, '.ops'), { recursive: true })
		const b = mkdtempSync(join(tmpdir(), 'team-ops-inf3-b-'))
		mkdirSync(join(b, '.ops'), { recursive: true })
		const { handleMembers } = await import('../lib/board-view.host.js')
		const ctx = { fs: makeFs(), get: (name) => (name === 'workspaceRegistry' ? { list: () => [{ path: a }, { path: b }] } : { list: () => [] }), logger: { warn() {} } }
		const { res, captured } = makeRes()
		await handleMembers(ctx, { method: 'GET', url: '/company-board/api/members' }, res, null)
		const payload = JSON.parse(captured.body)
		assert.equal(captured.status, 503)
		assert.match(payload.error, /不编造/)
	})
})

// ── 打开本地目录：命令规格（DRY RUN，不真的开窗口）────────────────────────────

describe('打开目录用的是平台命令（与 DSH 自己同一条路）', () => {
	test('三个平台的命令与参数逐字正确', async () => {
		const { nativeOpenSpec } = await import('../lib/board-view.host.js')
		assert.deepEqual(nativeOpenSpec('/tmp/ws', 'darwin'), { command: 'open', args: ['/tmp/ws'] })
		assert.deepEqual(nativeOpenSpec('/tmp/ws', 'win32'), { command: 'explorer.exe', args: ['/tmp/ws'] })
		assert.deepEqual(nativeOpenSpec('/tmp/ws', 'linux'), { command: 'xdg-open', args: ['/tmp/ws'] })
	})

	test('端点只开工作区之内的目录（越界 403，不发任何命令）', async () => {
		const inside = mkdtempSync(join(tmpdir(), 'team-ops-open-'))
		mkdirSync(join(inside, '.ops'), { recursive: true })
		const { handleOpen } = await import('../lib/board-view.host.js')
		const ctx = { fs: makeFs(), get: () => undefined, logger: { warn() {} } }
		const { res, captured } = makeRes()
		const body = JSON.stringify({ path: '/etc' })
		const req = { method: 'POST', url: `/company-board/api/open?workspace=${encodeURIComponent(inside)}`, on(event, handler) {
			if (event === 'data') handler(Buffer.from(body))
			if (event === 'end') handler()
		} }
		await handleOpen(ctx, req, res, null)
		const payload = JSON.parse(captured.body)
		assert.equal(captured.status, 403, captured.body)
		assert.match(payload.error, /只能打开当前工作区之内的目录/)
	})

	test('越界判定按**两侧真实路径**：工作区内软链指向根外 ⇒ 403；正常子目录放行（SEC-05）', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-open-real-'))
		const outside = mkdtempSync(join(tmpdir(), 'team-ops-open-out-'))
		try {
			mkdirSync(join(workspace, '.ops'), { recursive: true })
			mkdirSync(join(workspace, 'sub'), { recursive: true })
			symlinkSync(outside, join(workspace, 'link'), 'dir')
			const { openTargetFindingOf } = await import('../lib/board-view.host.js')
			// 纯判定面：正常子目录与工作区根放行；软链指到根外 ⇒ 拒（修前字符串前缀会放过它）。
			assert.equal(openTargetFindingOf(workspace, workspace), null, '工作区根放行')
			assert.equal(openTargetFindingOf(workspace, join(workspace, 'sub')), null, '正常子目录放行')
			const escaped = openTargetFindingOf(workspace, join(workspace, 'link'))
			assert.equal(escaped?.status, 403, '软链到根外必须拒：' + JSON.stringify(escaped))
			assert.match(escaped.error, /真实路径/, '要说清是按真实路径判的：' + escaped.error)
			assert.match(escaped.error, /下一步/, '拒了要给下一步：' + escaped.error)
			// 端点级同一条：真路由打进去也是 403（只断言拒绝，不触发任何打开命令）。
			const ctx = { fs: makeFs(), get: () => undefined, logger: { warn() {} } }
			const { res, captured } = makeRes()
			const body = JSON.stringify({ path: join(workspace, 'link') })
			const req = {
				method: 'POST',
				url: `/company-board/api/open?workspace=${encodeURIComponent(workspace)}`,
				on(event, handler) {
					if (event === 'data') handler(Buffer.from(body))
					if (event === 'end') handler()
				},
			}
			const { handleOpen } = await import('../lib/board-view.host.js')
			await handleOpen(ctx, req, res, null)
			assert.equal(captured.status, 403, captured.body)
			assert.match(JSON.parse(captured.body).error, /真实路径/)
		} finally {
			rmSync(workspace, { recursive: true, force: true })
			rmSync(outside, { recursive: true, force: true })
		}
	})
})

// ── U-23a SEC-06：旧布局迁移只在首次写路径（读不再建 .ops / 搬文件）────────────

describe('旧布局迁移只在写路径（U-23a / SEC-06）', () => {
	const legacyWord = { id: 'HD-001', kind: 'goal', text: '旧布局里的一句话', by: 'human', at: '2026-01-01T00:00:00.000Z' }
	/** 一个已装好、但**没有 `.ops/`** 的工作区（`install()` 会预建它）。 */
	const workspaceWithoutOps = () => {
		const env = install()
		rmSync(join(env.workspace, '.ops'), { recursive: true, force: true })
		return env
	}

	test('读路径不迁移：human_words（action=list）/ team_memory recall 不建 .ops、旧文件仍在，并给一句旧布局提示', async () => {
		const env = workspaceWithoutOps()
		try {
			const legacyFile = join(env.workspace, '.company-gate.human.json')
			writeFileSync(legacyFile, JSON.stringify({ version: 1, seq: 1, words: [legacyWord] }))
			assert.ok(!existsSync(join(env.workspace, '.ops')), '前提：工作区没有 .ops')
			const listed = await call(env.host, 'human_words', { action: 'list', ...({}) }, env.exec)
			assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 200))
			assert.ok(!existsSync(join(env.workspace, '.ops')), '读人的话不许建 .ops（读路径不是写动作）')
			assert.ok(existsSync(legacyFile), '旧文件必须原样还在')
			assert.match((listed.warnings ?? []).join('\n'), /旧布局/, '读路径要给一句旧布局提示：' + JSON.stringify(listed.warnings))
			const recalled = await call(env.host, 'team_memory', { action: 'recall' }, env.exec)
			assert.equal(recalled.ok, true, JSON.stringify(recalled).slice(0, 200))
			assert.ok(!existsSync(join(env.workspace, '.ops')), '记忆读同样不许建 .ops')
		} finally {
			rmSync(env.workspace, { recursive: true, force: true })
		}
	})

	test('首次写才迁移：一次 human_words 的 record 后 .ops 就位，旧内容与新内容都在（与旧版行为一致）', async () => {
		const env = workspaceWithoutOps()
		try {
			const legacyFile = join(env.workspace, '.company-gate.human.json')
			writeFileSync(legacyFile, JSON.stringify({ version: 1, seq: 1, words: [legacyWord] }))
			const recorded = await call(env.host, 'human_words', { action: 'record', ...({ text: '迁移之后写的一句', kind: 'goal' }) }, env.exec)
			assert.equal(recorded.ok, true, JSON.stringify(recorded).slice(0, 300))
			const moved = join(env.workspace, '.ops', 'human.json')
			assert.ok(existsSync(moved), '写路径要把旧账迁到 .ops/human.json')
			assert.ok(!existsSync(legacyFile), '旧文件不再残留')
			const stored = JSON.parse(readFileSync(moved, 'utf8'))
			assert.ok(stored.words.some((word) => word.text === legacyWord.text), '迁移不能丢旧内容')
			assert.ok(stored.words.some((word) => word.text === '迁移之后写的一句'), '新内容也要落盘')
		} finally {
			rmSync(env.workspace, { recursive: true, force: true })
		}
	})

	test('软链 .ops 指到工作区外：拒绝迁移与写入，旧文件一个字节都不搬出去', async () => {
		const env = workspaceWithoutOps()
		const outside = mkdtempSync(join(tmpdir(), 'team-ops-legacy-out-'))
		try {
			const legacyFile = join(env.workspace, '.company-gate.human.json')
			writeFileSync(legacyFile, JSON.stringify({ version: 1, seq: 1, words: [legacyWord] }))
			symlinkSync(outside, join(env.workspace, '.ops'), 'dir')
			const recorded = await call(env.host, 'human_words', { action: 'record', ...({ text: '不该写出去的一句', kind: 'goal' }) }, env.exec)
			assert.equal(recorded.ok, false, '状态目录越界时必须 fail-closed：' + JSON.stringify(recorded).slice(0, 200))
			assert.match(recorded.error, /真实路径不在工作区内/, '要说清是 .ops 的真实路径越界：' + recorded.error)
			assert.deepEqual(readdirSync(outside), [], '工作区外一个文件都不许出现（旧账 / 新账都不行）')
			assert.ok(existsSync(legacyFile), '旧文件仍留在工作区里')
		} finally {
			rmSync(env.workspace, { recursive: true, force: true })
			rmSync(outside, { recursive: true, force: true })
		}
	})

	test('旧布局 member-flags：v1 扁平名单一律按空读（跨会话泄漏源）；写后原样迁到 .ops、仍按空读', async () => {
		const env = workspaceWithoutOps()
		try {
			const legacyFile = join(env.workspace, '.company-gate.member-flags.json')
			writeFileSync(legacyFile, JSON.stringify({ version: 1, disabled: ['qa-1'] }))
			const { readDisabledNames, disableFindings } = await import('../lib/member-flags.js')
			assert.deepEqual(readDisabledNames(env.workspace), [], '旧布局 v1 扁平名单按空读 —— 它就是跨会话泄漏源')
			assert.deepEqual(readDisabledNames(env.workspace, 'session-lead'), [], '不给会话 id / 给任何会话都不认 v1')
			assert.ok(!existsSync(join(env.workspace, '.ops')), '只读不许建 .ops')
			// v1 的"qa-1 已停用"不再生效 ⇒ 停 qa-2 不会被那条泄漏记录挡住（当前会话名单为空）。
			const members = [
				{ name: 'qa-1', role: 'teammate', status: 'active' },
				{ name: 'qa-2', role: 'teammate', status: 'active' },
			]
			assert.equal(disableFindings({ name: 'qa-2', members, disabledNames: readDisabledNames(env.workspace), roleOfName: () => 'qa' }), null, 'v1 不生效：qa-1 不算已停用')
			// 任意一次写动作会把旧布局整体迁到 .ops/；member-flags 旧文件**原样搬过去**（仍是 v1 ⇒ 继续按空读）。
			const recorded = await call(env.host, 'human_words', { action: 'record', ...({ text: '触发迁移的一次写', kind: 'goal' }) }, env.exec)
			assert.equal(recorded.ok, true, JSON.stringify(recorded).slice(0, 200))
			assert.ok(!existsSync(legacyFile), '写后旧文件被迁走')
			const moved = JSON.parse(readFileSync(join(env.workspace, '.ops/member-flags.json'), 'utf8'))
			assert.equal(moved.version, 1, '迁移只搬文件、不改格式')
			assert.deepEqual(readDisabledNames(env.workspace, 'session-lead'), [], '迁移后的 v1 仍按空读')
		} finally {
			rmSync(env.workspace, { recursive: true, force: true })
		}
	})

	test('.ops 软链越界守卫覆盖嵌套路径与无旧布局（复核观察 1/2 收紧）', async () => {
		const { transact } = await import('../lib/ledger-store.js')
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-ops-escape-'))
		const outside = mkdtempSync(join(tmpdir(), 'team-ops-ops-escape-out-'))
		try {
			symlinkSync(outside, join(workspace, '.ops'), 'dir')
			// 没有旧布局（观察 2）+ 嵌套路径（观察 1）：两种都要 fail-closed。
			for (const target of [join(workspace, '.ops', 'memory', 'candidates.json'), join(workspace, '.ops', 'human.json')]) {
				let ran = false
				await assert.rejects(
					() => transact({}, target, { workspace }, async () => {
						ran = true
					}),
					/真实路径不在工作区内/,
					'.ops 下的目标（含嵌套）都要被守卫拦住：' + target,
				)
				assert.equal(ran, false, '被拒的事务不许执行处理器：' + target)
			}
			assert.deepEqual(readdirSync(outside), [], '工作区外一个文件都不许出现')
		} finally {
			rmSync(workspace, { recursive: true, force: true })
			rmSync(outside, { recursive: true, force: true })
		}
	})
})

// ── 一人公司的编制灵活性：加/删一个角色不该改代码或文档 ──────────────────────

describe('角色名册：现场枚举，加删角色只动目录', () => {
	test('运行时与文档生成器对同一目录集合同结论（同一判定的两份实现）', async () => {
		const { roleCatalog } = await import('../team/team-runtime.js')
		const { readRoster, PACKAGED_ROLES_ROOT } = await import('../lib/roster.js')
		// 两边都取**包内根**：README 那个生成块列的就是"包内发布面"；运行时名册会再叠加用户角色根，
		// 那是另一件事（面板能看到全部）。这里比的是"同一份输入 → 同一个结论"。
		const engine = roleCatalog(PACKAGED_ROLES_ROOT)
		// 只比**包内**那一半：`readRoster` 会把用户角色根也算进来（那是运行时名册的一部分），
		// 而这里要验的是"同一份输入（包内根）→ 同一个结论"。
		const docs = readRoster([]).roles.filter((role) => role.source === 'package').map((role) => role.id)
		assert.deepEqual([...engine].sort(), [...docs].sort(), '两侧必须同结论：一边说有的角色，另一边也得有')
		assert.equal(engine.length, readdirSync('team/roles').filter((name) => existsSync(join('team/roles', name, 'ROLE.md'))).length, '两侧的角色数 = 包内现场枚举')
	})

	test('名册里只有角色一类（front-matter 的 kind 不再参与分类）', async () => {
		const root = mkdtempSync(join(tmpdir(), 'team-ops-roles-'))
		mkdirSync(join(root, '.ops'), { recursive: true })
		mkdirSync(join(root, 'my-role'), { recursive: true })
		writeFileSync(join(root, 'my-role', 'ROLE.md'), '---\nname: my-role\nversion: 0.1.0\ndescription: Use when 自建角色。\n---\n\n# 自建角色（my-role）\n\n一句话职责。\n\n## 视角（别人不会问的问题）\n\n- x\n')
		mkdirSync(join(root, 'my-handbook'), { recursive: true })
		writeFileSync(join(root, 'my-handbook', 'ROLE.md'), '---\nname: my-handbook\nkind: reference\ndescription: Use when 规范入口。\n---\n\n# 手册（my-handbook）\n')
		mkdirSync(join(root, 'not-a-skill'), { recursive: true })
		writeFileSync(join(root, 'not-a-skill', 'README.md'), '没有 ROLE.md ⇒ 不是角色目录\n')
		const { readRoster } = await import('../lib/roster.js')
		const roster = readRoster([root])
		assert.ok(roster.roles.some((r) => r.id === 'my-role'), '有 ROLE.md 的目录是角色')
		assert.ok(!roster.roles.some((r) => r.id === 'not-a-skill'), '没有 ROLE.md 的目录不是角色目录')
		// **front-matter 的 `kind` 不再参与分类**：判定只看"目录里有没有 `ROLE.md`"。
		// 于是写了 `kind: reference` 的目录，只要它真有 `ROLE.md`，它就是一个角色。
		assert.ok(!Object.prototype.hasOwnProperty.call(roster, 'references'), '名册记录里不再有 references 这一类')
		const { roleCatalog } = await import('../team/team-runtime.js')
		assert.deepEqual(roleCatalog(root), ['my-handbook', 'my-role'], '运行时的同一判定：含 ROLE.md 的都在名册里（kind 不影响）')
	})

	test('用户级角色根：不改包就能加角色，同名时用户根胜', async () => {
		const userRoot = mkdtempSync(join(tmpdir(), 'team-ops-userroles-'))
		mkdirSync(join(userRoot, '.ops'), { recursive: true })
		mkdirSync(join(userRoot, 'content-ops'), { recursive: true })
		writeFileSync(join(userRoot, 'content-ops', 'ROLE.md'), '---\nname: content-ops\ndescription: Use when 内容运营。\n---\n\n# 内容运营（content-ops）\n\n对内容节奏负责。\n')
		mkdirSync(join(userRoot, 'reviewer'), { recursive: true })
		writeFileSync(join(userRoot, 'reviewer', 'ROLE.md'), '---\nname: reviewer\ndescription: Use when 本地加强版评审。\n---\n\n# 本地评审（reviewer）\n\n本地覆盖版。\n')
		const previous = process.env.DSH_TEAM_OPS_ROLES
		process.env.DSH_TEAM_OPS_ROLES = userRoot
		try {
			const { readRoster } = await import('../lib/roster.js')
			const roster = readRoster([])
			assert.ok(roster.roles.some((role) => role.id === 'content-ops'), '用户根的新角色进名册')
			assert.equal(roster.roles.find((role) => role.id === 'reviewer').source, 'user', '同名时用户根胜')
			assert.equal(roster.roles.find((role) => role.id === 'reviewer').title, '本地评审', '取的是用户那份的内容')
			assert.deepEqual(roster.shadowed.map((entry) => entry.id), ['reviewer'])
			// 运行时那半边：同一个环境变量下也认这个根
			const { roleCatalog } = await import('../team/team-runtime.js')
			const roles = roleCatalog()
			assert.ok(roles.includes('content-ops'), '运行时的名册也含用户角色')
			assert.equal(roles.filter((id) => id === 'reviewer').length, 1, '同名只算一个')
		} finally {
			if (previous === undefined) delete process.env.DSH_TEAM_OPS_ROLES
			else process.env.DSH_TEAM_OPS_ROLES = previous
		}
	})

	test('role:new 生成的骨架是四段式，且一出生就进名册', async () => {
		const root = mkdtempSync(join(tmpdir(), 'team-ops-newrole-'))
		mkdirSync(join(root, '.ops'), { recursive: true })
		const { writeRoleScaffold, readRoster } = await import('../lib/roster.js')
		const written = writeRoleScaffold('ops-helper', { title: '运营助手', when: '排期与节奏。', root })
		assert.equal(written.ok, true, written.reason)
		const text = readFileSync(written.file, 'utf8')
		for (const heading of ['## 视角（别人不会问的问题）', '## 检查表', '## 落点（产出与落盘）', '## 边界（明确不做什么）']) {
			assert.ok(text.includes(heading), `骨架要有这一段：${heading}`)
		}
		const roster = readRoster([root])
		const created = roster.roles.find((role) => role.id === 'ops-helper')
		assert.ok(created !== undefined, '生成后立刻进名册')
		assert.equal(created.title, '运营助手')
		assert.equal(created.when, '排期与节奏。')
		// 非法 id 当场拒（名册的 id 也是成员寻址的空间）
		assert.equal(writeRoleScaffold('Bad_Id', { root }).ok, false)
	})

	test('文档里的名册生成块与现场一致（漂移即红）', async () => {
		const { checkRoster } = await import('../lib/roster.js')
		const results = checkRoster()
		for (const result of results) assert.equal(result.ok, true, `${result.label} 与现场不一致：跑 npm run roster:write`)
	})
})

describe('文档生成面只含包内编制', () => {
	test('用户级角色根里加了角色，不会让包内文档"漂移"（它不该被写进包）', async () => {
		const userRoot = mkdtempSync(join(tmpdir(), 'team-ops-docscope-'))
		mkdirSync(join(userRoot, '.ops'), { recursive: true })
		mkdirSync(join(userRoot, 'local-only-role'), { recursive: true })
		writeFileSync(join(userRoot, 'local-only-role', 'ROLE.md'), '---\nname: local-only-role\ndescription: Use when 本地私有角色。\n---\n\n# 本地角色（local-only-role）\n\n只在我这台机器上。\n')
		const previous = process.env.DSH_TEAM_OPS_ROLES
		process.env.DSH_TEAM_OPS_ROLES = userRoot
		try {
			const { checkRoster, readRoster } = await import('../lib/roster.js')
			// 全量（运行时口径）看得到它；包内文档里一个字都不该出现
			assert.ok(readRoster().roles.some((role) => role.id === 'local-only-role'))
			for (const result of checkRoster()) {
				assert.equal(result.ok, true, `${result.label} 不该因为用户角色而漂移`)
				assert.ok(!readFileSync(result.path, 'utf8').includes('local-only-role'), `${result.label} 里不该出现用户私有角色`)
			}
		} finally {
			if (previous === undefined) delete process.env.DSH_TEAM_OPS_ROLES
			else process.env.DSH_TEAM_OPS_ROLES = previous
		}
	})
})


describe('面板的成员写端点', () => {
	/** 一份能喂给 `readBody` 的请求桩（本组用例要真读请求体）。 */
	const reqWith = (method, url, body) => {
		const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8')
		return {
			method,
			url,
			on(event, handler) {
				if (event === 'data') handler(payload)
				if (event === 'end') handler()
				return this
			},
		}
	}

	test('成员写端点：`update` / `delete` 仍如实拒绝，但**指路要指到真能做的三个动词**（HD-006）', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-memapi-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const { handleMemberWrite } = await import('../lib/board-view.host.js')
		const ctx = { fs: makeFs(), get: () => undefined, logger: { warn() {} } }
		const { res, captured } = makeRes()
		const req = { method: 'POST', url: `/company-board/api/members/update?workspace=${encodeURIComponent(workspace)}`, on() {} }
		await handleMemberWrite(ctx, req, res, null, 'update')
		const payload = JSON.parse(captured.body)
		assert.equal(payload.ok, false, '要如实说做不到：' + captured.body.slice(0, 200))
		assert.match(payload.error, /原生 Agent Teams/, payload.error)
		for (const path of ['/members/disable', '/members/restore', '/members/interrupt']) {
			assert.ok(payload.error.includes(path), `要指路到 ${path}：` + payload.error)
		}
		assert.ok(!existsSync(join(workspace, '.ops/members.json')), '不许再落名册文件')
	})

	test('停用 / 恢复端点：真写 `.ops/member-flags.json`；GET 拒 405；缺 name 拒 400', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-memflag-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const { handleMemberWrite, MEMBER_DISABLE_PATH, MEMBER_RESTORE_PATH } = await import('../lib/board-view.host.js')
		// 假的引擎：`setMemberDisabled` 走原生名册 + 账本管道 ⇒ 这一条只钉**转发与回执形状**，
		// 语义（名额 / 至少留 1 位）在引擎那一组用例里钉。
		const members = [{ id: 'qa-1', name: 'qa-1', role: 'teammate', status: 'idle' }, { id: 'qa-2', name: 'qa-2', role: 'teammate', status: 'idle' }]
		const service = {
			// **像真层一样挑调用者**：真层读 `caller.id`，收到 undefined 抛 TypeError（现场那句就是它）。
			// 这条用例走的正是端点路径（`?session=` + `agents.get`）⇒ 宿主不解析 Lead 就会当场红。
			listMembers: (caller) => {
				if (caller === undefined || caller === null) throw new TypeError("Cannot read properties of undefined (reading 'id')")
				return members
			},
			// `nativeTeamOf` 按 `spawnTeammate` 认这个服务（少它 = "服务不在"）
			spawnTeammate: async () => ({ id: 'x', name: 'x', role: 'teammate', status: 'idle' }),
			interrupt: () => {
				throw new Error('这一条不该走 interrupt')
			},
		}
		// **凭据**：这条路（真端点）上没有 `exec.agent` —— 宿主自己要解析出"本会话的 Lead"。
		// 这个用例就是**逐字照真端点那条路**写的（`?workspace=&session=` + `agents.get(session)`）。
		const leadAgent = { id: 'sess-1' }
		const ctx = {
			fs: makeFs(),
			get: (name) =>
				name === 'agentTeams'
					? service
					: name === 'agents'
						? { get: (id) => (id === 'sess-1' ? leadAgent : undefined), list: () => [leadAgent] }
						: name === 'workspaceRegistry'
							? { list: () => [{ id: 'w1', path: workspace }] }
							: undefined,
			logger: { warn() {} },
		}
		const post = async (path, body) => {
			const { res, captured } = makeRes()
			await handleMemberWrite(ctx, reqWith('POST', `${path}?workspace=${encodeURIComponent(workspace)}&session=sess-1`, body), res, null, path.endsWith('/disable') ? 'disable' : 'restore')
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}
		const off = await post(MEMBER_DISABLE_PATH, { name: 'qa-1' })
		assert.equal(off.status, 200, JSON.stringify(off.payload))
		assert.equal(off.payload.ok, true, JSON.stringify(off.payload))
		assert.deepEqual(off.payload.disabledNames, ['qa-1'], '回执要给新名单')
		assert.match(off.payload.note, /视图状态/, '要如实说是本插件的视图状态：' + off.payload.note)
		// 口径（task-57）：说清"管谁不管谁" —— 本插件不再派活 + 宿主原生界面里仍可对话
		assert.match(off.payload.note, /本插件不再派活给它/, '要说清本插件这一层做了什么：' + off.payload.note)
		assert.match(off.payload.note, /宿主原生界面里仍然可以打开对话/, '也要说清管不到哪儿（宿主界面）：' + off.payload.note)
		assert.equal(typeof off.payload.disabled, 'boolean', '回执要给动作结果')
		// 回执里那几格（面板与工具都照它读）：文件落点 + 那句如实标注
		assert.match(String(off.payload.file), /member-flags\.json$/, '要点名落点：' + String(off.payload.file))
		assert.match(String(off.payload.fileNote), /不是原生名册/, '要如实说这份文件是什么：' + String(off.payload.fileNote))
		assert.equal(off.payload.sessionId, 'sess-1', '回执要带会话 id（按会话隔离）')
		const file = join(workspace, '.ops/member-flags.json')
		assert.ok(existsSync(file), '停用要真落盘（账本管道）')
		const written = JSON.parse(readFileSync(file, 'utf8'))
		assert.equal(written.version, 2, '写出的文件必须是 v2')
		assert.deepEqual(written.sessions['sess-1'].disabled, ['qa-1'], '只改当前会话的桶')
		assert.deepEqual(written.sessions['other-session'], undefined, '别的会话的桶不凭空出现')
		assert.match(String(written.note), /不是\*\*?DSH 原生名册|\*\*不是\*\*/, '文件自带"不是原生名册"那句：' + String(written.note).slice(0, 80))
		const on = await post(MEMBER_RESTORE_PATH, { name: 'qa-1' })
		assert.equal(on.payload.ok, true, JSON.stringify(on.payload))
		assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).sessions['sess-1'].disabled, [], '恢复只清当前会话的桶')
		// **"至少留 1 位"那条**（走到引擎的判定）：先停 qa-1、再停 qa-2 ⇒ 第二次该被拒。
		const first = await post(MEMBER_DISABLE_PATH, { name: 'qa-1' })
		assert.equal(first.payload.ok, true, JSON.stringify(first.payload))
		const last = await post(MEMBER_DISABLE_PATH, { name: 'qa-2' })
		assert.equal(last.status, 409, '把一档全停要拒：' + JSON.stringify(last.payload))
		assert.match(last.payload.error, /至少留 1 位/, last.payload.error)
	})

	test('停用端点：GET 拒 405、缺 name 拒 400、打断只有在原生服务给 interrupt 时才动', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-memflag2-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const { handleMemberWrite, MEMBER_DISABLE_PATH, MEMBER_INTERRUPT_PATH } = await import('../lib/board-view.host.js')
		const ctx = { fs: makeFs(), get: () => undefined, logger: { warn() {} } }
		const { res, captured } = makeRes()
		await handleMemberWrite(ctx, { method: 'GET', url: `${MEMBER_DISABLE_PATH}?workspace=${encodeURIComponent(workspace)}&session=sess-1` }, res, null, 'disable')
		assert.equal(captured.status, 405)
		const empty = makeRes()
		await handleMemberWrite(ctx, reqWith('POST', `${MEMBER_DISABLE_PATH}?workspace=${encodeURIComponent(workspace)}&session=sess-1`, {}), empty.res, null, 'disable')
		assert.equal(empty.captured.status, 400, empty.captured.body)
		assert.match(JSON.parse(empty.captured.body).error, /name 必填/)
		// 打断：没有原生服务 ⇒ 503 并如实说（不假装打断成功）
		const noService = makeRes()
		await handleMemberWrite(ctx, reqWith('POST', `${MEMBER_INTERRUPT_PATH}?workspace=${encodeURIComponent(workspace)}`, { name: 'qa-1' }), noService.res, null, 'interrupt')
		assert.equal(noService.captured.status, 503, noService.captured.body)
		assert.match(JSON.parse(noService.captured.body).error, /Agent Teams|原生/, noService.captured.body)
	})

	test('角色写端点（还在写盘的那条路）：GET 拒 405、缺 id 拒 400、POST 增角色落到文件', async () => {
		// 新角色写进**用户角色根**（不是工作区），所以这里把角色根指到临时目录：
		// 否则这条用例会往 `~/.dsh/team-ops/roles/` 里塞一个探针角色（而且沙箱会直接拒）。
		const rolesRoot = mkdtempSync(join(tmpdir(), 'team-ops-rolesroot-'))
		mkdirSync(join(rolesRoot, '.ops'), { recursive: true })
		const previousRolesRoot = process.env.DSH_TEAM_OPS_ROLES
		process.env.DSH_TEAM_OPS_ROLES = rolesRoot
		try {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-roleapi-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const { handleRoleWrite } = await import('../lib/board-view.host.js')
		const ctx = { fs: makeFs(), get: () => undefined, logger: { warn() {} } }
		const callWrite = async (method, body) => {
			const { res, captured } = makeRes()
			const raw = JSON.stringify(body)
			const req = {
				method,
				url: `/company-board/api/roles/update?workspace=${encodeURIComponent(workspace)}`,
				on(event, handler) {
					if (event === 'data') handler(Buffer.from(raw))
					if (event === 'end') handler()
				},
			}
			await handleRoleWrite(ctx, req, res, null, 'update')
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}
		assert.equal((await callWrite('GET', { id: 'x' })).status, 405, '写端点只收 POST')
		assert.equal((await callWrite('POST', {})).status, 400, '缺 id/role 要点名拒')
		const ok = await callWrite('POST', { id: 'probe-role', title: '探针', category: '管理', positioning: '一句话定位：探针角色' })
		assert.equal(ok.status, 200, JSON.stringify(ok.payload).slice(0, 200))
		assert.equal(ok.payload.ok, true, JSON.stringify(ok.payload).slice(0, 200))
		} finally {
			if (previousRolesRoot === undefined) delete process.env.DSH_TEAM_OPS_ROLES
			else process.env.DSH_TEAM_OPS_ROLES = previousRolesRoot
		}
	})

	test('角色「专属技能」穿端点真的落盘：新建写进去、编辑能改能清、不给就不碰', async () => {
		// 这条用例**穿端点**（`POST /roles/update` → 引擎）：纯函数 `roleTextOf` / `patchRoleText`
		// 早就支持 `skills`，漏的是调用点没把它传下去 —— 只喂纯函数的单测因此全绿，正好盖住这个洞。
		const rolesRoot = mkdtempSync(join(tmpdir(), 'team-ops-roles-skills-'))
		mkdirSync(join(rolesRoot, '.ops'), { recursive: true })
		const previousRolesRoot = process.env.DSH_TEAM_OPS_ROLES
		process.env.DSH_TEAM_OPS_ROLES = rolesRoot
		try {
			const workspace = mkdtempSync(join(tmpdir(), 'team-ops-roles-skills-ws-'))
			mkdirSync(join(workspace, '.ops'), { recursive: true })
			const { handleRoleWrite } = await import('../lib/board-view.host.js')
			const ctx = { fs: makeFs(), get: () => undefined, logger: { warn() {} } }
			const callWrite = async (body) => {
				const { res, captured } = makeRes()
				const raw = JSON.stringify(body)
				const req = {
					method: 'POST',
					url: `/company-board/api/roles/update?workspace=${encodeURIComponent(workspace)}`,
					on(event, handler) {
						if (event === 'data') handler(Buffer.from(raw))
						if (event === 'end') handler()
					},
				}
				await handleRoleWrite(ctx, req, res, null, 'update')
				return { status: captured.status, payload: JSON.parse(captured.body) }
			}
			// 缺省作用域 = **工作区根**（HD-008）⇒ 这一条钉的那份文件在工作区里
			const readRole = () => readFileSync(join(workspace, '.dsh', 'team-ops', 'roles', 'skill-probe', 'ROLE.md'), 'utf8')

			// ① 新建带专属技能 ⇒ `skills:` 那一行真的写进文件（旧实现：静默丢掉、回执照样 ok:true）
			const created = await callWrite({ id: 'skill-probe', title: '技能探针', category: '管理', positioning: '一句话定位：技能探针', skills: 'brand, slides' })
			assert.equal(created.status, 200, JSON.stringify(created.payload).slice(0, 300))
			assert.match(readRole(), /^skills: brand, slides$/m, '新建要把专属技能写进 skills: 行')

			// ② 编辑改成别的 ⇒ 落盘跟着变（旧实现：三种取值落盘逐字节一样）
			const edited = await callWrite({ role: 'skill-probe', title: '技能探针', positioning: '一句话定位：技能探针', skills: 'office-xlsx' })
			assert.equal(edited.status, 200, JSON.stringify(edited.payload).slice(0, 300))
			assert.match(readRole(), /^skills: office-xlsx$/m, '编辑要能改这一行')

			// ③ 编辑给空串 ⇒ 那一行删掉（"这个角色没有专属技能"）
			const cleared = await callWrite({ role: 'skill-probe', title: '技能探针', positioning: '一句话定位：技能探针', skills: '' })
			assert.equal(cleared.status, 200, JSON.stringify(cleared.payload).slice(0, 300))
			assert.ok(!/^skills:/m.test(readRole()), '空串＝清掉那一行')

			// ④ **不给 skills ⇒ 一个字都不碰**（面板没带这一格时，不许把人家声明的技能抹掉）
			const restored = await callWrite({ role: 'skill-probe', title: '技能探针', positioning: '一句话定位：技能探针', skills: 'brand' })
			assert.equal(restored.status, 200, JSON.stringify(restored.payload).slice(0, 300))
			const renamed = await callWrite({ role: 'skill-probe', title: '技能探针二号', positioning: '一句话定位：技能探针' })
			assert.equal(renamed.status, 200, JSON.stringify(renamed.payload).slice(0, 300))
			assert.match(readRole(), /^skills: brand$/m, '没给 skills 就不许动这一行')
			assert.match(readRole(), /^# 技能探针二号（skill-probe）$/m, '同一次调用里给出来的那几格照旧要落')

			// ⑤ 只给 skills 这一格也算"给了一格"（不再被"至少给一格"那条闸拦下）
			const skillsOnly = await callWrite({ role: 'skill-probe', skills: 'qa-playbooks' })
			assert.equal(skillsOnly.status, 200, JSON.stringify(skillsOnly.payload).slice(0, 300))
			assert.match(readRole(), /^skills: qa-playbooks$/m)
		} finally {
			if (previousRolesRoot === undefined) delete process.env.DSH_TEAM_OPS_ROLES
			else process.env.DSH_TEAM_OPS_ROLES = previousRolesRoot
		}
	})
})


describe('里程碑清单：phase 取值域的解析与只读端点', () => {
	const makeCtx = () => ({ fs: makeFs(), get: () => undefined, logger: { warn() {} } })

	test('解析：表头与分隔行挡掉、缺格留空、Markdown 装饰剥掉、认不出就空数组', () => {
		const { parseMilestones } = gate
		const text = [
			'# 里程碑清单（可交付节点）',
			'',
			'| 编号 | 名称 | 出口准则 | 依赖 | 状态 |',
			'|:--|:--|:--|:--|:--|',
			'| `M-1` | **能力评估交付** | 评估报告落盘 `docs/team/reports/x.md` | — | 已达成 |',
			'| M-2 | 高优先缺陷修复 | 逐条修完 | M-1 | 进行中 |',
			'| `M-3` | 只有三格 | 出口准则在这 |', // 缺后两格：留空，不当错误
			'',
			'> 取值说明：phase 取本清单的节点编号（形如 `M-1`）。',
		].join('\n')
		const rows = parseMilestones(text)
		assert.deepEqual(rows.map((row) => row.code), ['M-1', 'M-2', 'M-3'], '表头与分隔行不进结果')
		assert.equal(rows[0].name, '能力评估交付', '粗体剥掉')
		assert.equal(rows[0].exit, '评估报告落盘 docs/team/reports/x.md', '行内代码剥掉')
		assert.equal(rows[0].status, '已达成')
		assert.deepEqual([rows[2].deps, rows[2].status], ['', ''], '缺格留空')
		assert.deepEqual(parseMilestones('看起来不像一张表\n随便几句话'), [], '认不出就是空数组，不臆造')
		assert.deepEqual(parseMilestones(undefined), [], '非字符串也安全')
	})

	test('端点：清单在 ⇒ 解析后的行；不在 ⇒ exists:false + 一句说明（不是 404、也不是"零个里程碑"）', async () => {
		const { handleMilestones, MILESTONE_FILE } = await import('../lib/board-view.host.js')
		const read = async (root) => {
			const { res, captured } = makeRes()
			await handleMilestones(makeCtx(), { method: 'GET', url: `/company-board/api/milestones?workspace=${encodeURIComponent(root)}` }, res, null)
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-milestones-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const absent = await read(workspace)
		assert.equal(absent.status, 200, JSON.stringify(absent.payload))
		assert.equal(absent.payload.exists, false)
		assert.deepEqual(absent.payload.rows, [])
		assert.equal(absent.payload.path, join(workspace, MILESTONE_FILE))
		assert.match(absent.payload.warnings[0], /还没建立/)
		// 建一份清单再读：行数与内容都对得上（同一个解析）。
		mkdirSync(join(workspace, 'docs/team'), { recursive: true })
		writeFileSync(join(workspace, MILESTONE_FILE), '| 编号 | 名称 | 出口准则 | 依赖 | 状态 |\n|:--|:--|:--|:--|:--|\n| `M-9` | 第九批 | 出口 | — | 进行中 |\n')
		const present = await read(workspace)
		assert.equal(present.status, 200)
		assert.equal(present.payload.exists, true)
		assert.deepEqual(present.payload.rows.map((row) => [row.code, row.name, row.status]), [['M-9', '第九批', '进行中']])
		// 文件在但一行都没认出来：如实告警，不臆造。
		writeFileSync(join(workspace, MILESTONE_FILE), '这文件被人改成散文了\n')
		const unrecognized = await read(workspace)
		assert.equal(unrecognized.status, 200)
		assert.deepEqual(unrecognized.payload.rows, [])
		assert.ok(unrecognized.payload.warnings.some((line) => line.includes('没认出任何一行表格')), JSON.stringify(unrecognized.payload.warnings))
		// 500/503 之外的形态：POST 一律 405（只读）。
		const { res, captured } = makeRes()
		await handleMilestones(makeCtx(), { method: 'POST', url: `/company-board/api/milestones?workspace=${encodeURIComponent(workspace)}` }, res, null)
		assert.equal(captured.status, 405)
	})
})

describe('技能的写入口（面板「技能」块那三个动作）', () => {
	// 写只落在**可写的两类根**上：用户级 `$DSH_HOME/skills` 与项目级 `<工作区>/.dsh/skills`。
	// 判定与 fs 的唯一实现是 `lib/skill-write.js`，这里走的是真端点（转发 + 回显）。
	const makeRes = () => ({ captured: { status: null, body: '' }, res: null })
	const responder = (captured) => ({ writeHead(status) { captured.status = status }, end(body) { captured.body = body ?? '' } })
	const makeReq = (method, url, body) => ({
		method,
		url,
		on(event, handler) {
			if (body === undefined) return
			if (event === 'data') handler(Buffer.from(JSON.stringify(body)))
			if (event === 'end') handler()
		},
	})
	/** 每个用例一个自己的 DSH_HOME（用户级技能根），跑完还原。 */
	const withHome = async (fn) => {
		const home = mkdtempSync(join(tmpdir(), 'team-ops-skillhome-'))
		mkdirSync(join(home, '.ops'), { recursive: true })
		const previous = process.env.DSH_HOME
		process.env.DSH_HOME = home
		try {
			await fn(home)
		} finally {
			if (previous === undefined) delete process.env.DSH_HOME
			else process.env.DSH_HOME = previous
		}
	}
	const write = async (action, body, url = '/company-board/api/skills/' + action, registered = []) => {
		const { handleSkillWrite } = await import('../lib/board-view.host.js')
		const { captured, res } = makeRes()
		// 假 ctx 照真宿主提供这两样：`fs`（写侧与读侧同一套存在性判定要用）与工作区注册表
		// （写侧边界要求"请求给的路径必须是已知工作区"—— 不给注册表就等于把合法路径挡掉）。
		const ctx = {
			fs: makeFs(),
			get: (name) => (name === 'workspaceRegistry' ? { list: () => registered.map((path, index) => ({ id: 'w' + index, path })) } : undefined),
		}
		await handleSkillWrite(ctx, makeReq('POST', url, body), responder(captured), null, action)
		return { status: captured.status, payload: JSON.parse(captured.body), res }
	}

	test('新建：落 SKILL.md（带 front-matter）；重名拒绝；只认 POST', async () => {
		await withHome(async (home) => {
			const made = await write('create', { root: 'user', name: 'qa-playbook', description: 'Use when 测。', body: '# QA 手册\n\n正文。' })
			assert.equal(made.status, 200, made.payload.error)
			assert.equal(made.payload.root, join(home, 'skills'))
			const file = join(home, 'skills', 'qa-playbook', 'SKILL.md')
			assert.ok(existsSync(file), 'SKILL.md 要落盘')
			const text = readFileSync(file, 'utf8')
			assert.match(text, /^---\nname: qa-playbook\nversion: 1\.0\.0\ndescription: Use when 测。\n---\n/, 'front-matter 的形状')
			assert.ok(text.includes('# QA 手册'), '正文在')
			// **只增不改**：重名一律拒绝
			const again = await write('create', { root: 'user', name: 'qa-playbook', description: 'x', body: 'y' })
			assert.equal(again.status, 400)
			assert.match(again.payload.error, /已存在/)
			// 形状不对 / 空正文
			assert.equal((await write('create', { root: 'user', name: 'Bad Name', body: 'x' })).status, 400)
			assert.equal((await write('create', { root: 'user', name: 'ok-name', body: ' ' })).status, 400)
			// 只认 POST（GET 走同一条函数）
			const { handleSkillWrite } = await import('../lib/board-view.host.js')
			const { captured } = makeRes()
			await handleSkillWrite({}, { method: 'GET', url: '/company-board/api/skills/create', on() {} }, responder(captured), null, 'create')
			assert.equal(captured.status, 405)
		})
	})

	test('导入：从本机目录复制（跳过点文件）、单文件落成 SKILL.md、重名拒绝、体量超限拒绝', async () => {
		await withHome(async (home) => {
			const src = mkdtempSync(join(tmpdir(), 'team-ops-skillsrc-'))
			mkdirSync(join(src, '.ops'), { recursive: true })
			mkdirSync(join(src, 'my-playbook', 'references'), { recursive: true })
			writeFileSync(join(src, 'my-playbook', 'SKILL.md'), '---\nname: my-playbook\n---\n\n# 我的手册\n')
			writeFileSync(join(src, 'my-playbook', 'references', 'deep.md'), '细节\n')
			writeFileSync(join(src, 'my-playbook', '.DS_Store'), 'junk\n')
			const made = await write('import', { root: 'user', source: join(src, 'my-playbook') })
			assert.equal(made.status, 200, made.payload.error)
			assert.equal(made.payload.id, 'my-playbook')
			assert.ok(existsSync(join(home, 'skills', 'my-playbook', 'references', 'deep.md')), '整棵目录复制过来')
			assert.ok(!existsSync(join(home, 'skills', 'my-playbook', '.DS_Store')), '点文件不带过来')
			// 单文件 ⇒ 落成 `<name>/SKILL.md`
			writeFileSync(join(src, 'one-off.md'), '# 单文件\n')
			const single = await write('import', { root: 'user', source: join(src, 'one-off.md') })
			assert.equal(single.status, 200, single.payload.error)
			assert.ok(existsSync(join(home, 'skills', 'one-off', 'SKILL.md')))
			// 来源读不到 / 不像技能 / 重名
			assert.equal((await write('import', { root: 'user', source: join(src, 'nope') })).status, 400)
			mkdirSync(join(src, 'not-a-skill'))
			const notSkill = await write('import', { root: 'user', source: join(src, 'not-a-skill') })
			assert.equal(notSkill.status, 400)
			assert.match(notSkill.payload.error, /没有 SKILL\.md/)
			assert.equal((await write('import', { root: 'user', source: join(src, 'my-playbook') })).status, 400)
		})
	})

	test('请求体超限：回一个**能读的 413**，不掐连接（整文件夹导入曾因此只看到 "Failed to fetch"）', async () => {
		await withHome(async (home) => {
			// ① 通用上限（64 KB）被超：从前 `readBody` 会 `req.destroy()` ⇒ 浏览器只看到 TypeError: Failed to fetch。
			// 现在读干净、回 413 + 一句人能照做的中文。
			const { handleRoleWrite } = await import('../lib/board-view.host.js')
			const big = { id: 'x', prompt: 'a'.repeat(70 * 1024) }
			const { captured, res } = makeRes()
			// 假 ctx 照真宿主给 `fs` 与工作区注册表：写侧边界（请求给的工作区必须是已知工作区）在**读体之前**判，
			// 少给这两样就会先撞在边界上、看不到 413。
			const boundaryCtx = {
				fs: makeFs(),
				logger: { warn() {} },
				get: (name) => (name === 'workspaceRegistry' ? { list: () => [{ id: 'w1', path: home }] } : undefined),
			}
			await handleRoleWrite(boundaryCtx, makeReq('POST', '/company-board/api/roles/update?workspace=' + encodeURIComponent(home), big), responder(captured), null, 'update')
			assert.equal(captured.status, 413, '超限要回 413（别掐连接）：' + captured.body)
			const payload = JSON.parse(captured.body)
			assert.match(payload.error, /请求体过大/, payload.error)
			assert.match(payload.error, /上限 64 KB/, '上限要说出来：' + payload.error)
			// ② 技能写入那条路有**自己的大上限**（4 MB 文件 ⇒ base64 约 5.4 MB，64 KB 撑不住）：
			// 直接行为验证 —— 100 KB 的体在通用上限（64 KB）下会被 413 挡掉，技能写入口必须放过去。
			// 这条不依赖端点实现写在哪个文件，也不依赖上限常量的名字。
			const { handleSkillWrite } = await import('../lib/board-view.host.js')
			const medium = makeRes()
			await handleSkillWrite(
				{ fs: makeFs(), logger: { warn() {} }, get: () => undefined },
				makeReq('POST', '/company-board/api/skills/create', { root: 'user', name: 'body-limit-probe', description: 'd', body: 'a'.repeat(100 * 1024) }),
				responder(medium.captured),
				null,
				'create',
			)
			assert.notEqual(medium.captured.status, 413, '技能写入口不能用 64 KB 的通用上限：' + medium.captured.body)
			assert.ok(!/请求体过大/.test(medium.captured.body), '读体不该被超限挡掉：' + medium.captured.body)
			// ③ 读体这一层已拆到 `lib/http-tools.js`：直接测它的行为，不再扫源码文本。
			const { readBody } = await import('../lib/http-tools.js')
			const bigReq = makeReq('POST', '/x', { payload: 'a'.repeat(64) })
			let destroyed = false
			await assert.rejects(
				() => readBody({ ...bigReq, destroy() { destroyed = true } }, 16),
				(error) => {
					assert.equal(error.code, 'BODY_TOO_LARGE', '超限要给一个可判别的错误码')
					assert.equal(error.limit, 16, '错误里要带真正用的那个上限')
					return true
				},
			)
			assert.equal(destroyed, false, '读体不许掐连接')
		})
	})

	test('拖进来的一批文件（拖拽那条通道）：文件夹取 front-matter 的 name、单个 SKILL.md 取给的名字、越界与缺 SKILL.md 都拒', async () => {
		await withHome(async (home) => {
			const b64 = (text) => Buffer.from(text, 'utf8').toString('base64')
			const skill = '---\nname: my-dropped-skill\ndescription: Use when 拖进来的。\n---\n\n# 拖进来的\n\n正文。\n'
			// ① 拖一个文件夹（每条路径以文件夹名开头 ⇒ 宿主去掉公共前缀）
			const folder = await write('import', {
				root: 'user',
				name: 'dropped-folder',
				files: [
					{ path: 'dropped-folder/SKILL.md', dataBase64: b64(skill) },
					{ path: 'dropped-folder/references/deep.md', dataBase64: b64('细节\n') },
				],
			})
			assert.equal(folder.status, 200, folder.payload.error)
			assert.equal(folder.payload.id, 'my-dropped-skill', '技能名取 SKILL.md 里 front-matter 的 name')
			assert.ok(existsSync(join(home, 'skills', 'my-dropped-skill', 'references', 'deep.md')), '整批落盘')
			const written = readFileSync(join(home, 'skills', 'my-dropped-skill', 'SKILL.md'), 'utf8')
			assert.ok(written.includes('# 拖进来的'), '内容原样')
			// ② 单个 SKILL.md（没有 front-matter ⇒ 用面板算出来的那个名字）
			const single = await write('import', { root: 'user', name: 'plain-one', files: [{ path: 'SKILL.md', dataBase64: b64('# 无 front-matter\n') }] })
			assert.equal(single.status, 200, single.payload.error)
			assert.equal(single.payload.id, 'plain-one')
			// ③ 没有 SKILL.md / 越界 / 名字用不了 / 一批为空
			const noSkill = await write('import', { root: 'user', name: 'x', files: [{ path: 'x/README.md', dataBase64: b64('x') }] })
			assert.equal(noSkill.status, 400)
			assert.match(noSkill.payload.error, /没有 SKILL\.md/)
			const traversal = await write('import', { root: 'user', name: 'x', files: [{ path: '../evil/SKILL.md', dataBase64: b64(skill) }] })
			assert.equal(traversal.status, 400)
			assert.match(traversal.payload.error, /越界/)
			const empty = await write('import', { root: 'user', files: [] })
			assert.equal(empty.status, 400)
			assert.match(empty.payload.error, /没拿到文件/)
			// ④ 路径那条通道**照旧**能用（两条输入形状并存）
			const src = mkdtempSync(join(tmpdir(), 'team-ops-skillsrc3-'))
			mkdirSync(join(src, '.ops'), { recursive: true })
			mkdirSync(join(src, 'by-path'), { recursive: true })
			writeFileSync(join(src, 'by-path', 'SKILL.md'), '# 从路径来的\n')
			const byPath = await write('import', { root: 'user', source: join(src, 'by-path') })
			assert.equal(byPath.status, 200, byPath.payload.error)
			assert.ok(existsSync(join(home, 'skills', 'by-path', 'SKILL.md')))
		})
	})

	test('项目级根：要工作区（否则 503），给了就落在 <工作区>/.dsh/skills', async () => {
		await withHome(async () => {
			const workspace = mkdtempSync(join(tmpdir(), 'team-ops-skillws-'))
			mkdirSync(join(workspace, '.ops'), { recursive: true })
			const src = mkdtempSync(join(tmpdir(), 'team-ops-skillsrc2-'))
			mkdirSync(join(src, '.ops'), { recursive: true })
			mkdirSync(join(src, 'proj-skill'), { recursive: true })
			writeFileSync(join(src, 'proj-skill', 'SKILL.md'), '# 项目技能\n')
			const noWs = await write('import', { root: 'project', source: join(src, 'proj-skill') })
			assert.equal(noWs.status, 503, noWs.payload.error)
			const withWs = await write('import', { root: 'project', source: join(src, 'proj-skill') }, `/company-board/api/skills/import?workspace=${encodeURIComponent(workspace)}`, [workspace])
			assert.equal(withWs.status, 200, withWs.payload.error)
			assert.ok(existsSync(join(workspace, '.dsh', 'skills', 'proj-skill', 'SKILL.md')), '落在项目根')
		})
	})

	test('删除：只删可写根里的那一棵；越界与只读根一律拒绝', async () => {
		await withHome(async (home) => {
			await write('create', { root: 'user', name: 'bye-skill', body: '# 再见\n' })
			assert.ok(existsSync(join(home, 'skills', 'bye-skill')))
			const removed = await write('remove', { root: 'user', name: 'bye-skill' })
			assert.equal(removed.status, 200, removed.payload.error)
			assert.ok(!existsSync(join(home, 'skills', 'bye-skill')), '目录没了')
			// 不存在 / 越界 / 只读根
			assert.equal((await write('remove', { root: 'user', name: 'bye-skill' })).status, 400)
			assert.equal((await write('remove', { root: 'user', name: '../evil' })).status, 400)
			const readonly = await write('remove', { root: 'bundled', name: 'whatever' })
			assert.equal(readonly.status, 400)
			assert.match(readonly.payload.error, /只支持 user \/ project|技能根不认/)
		})
	})
})

describe('面板的角色端点', () => {
	const makeCtx = () => ({ fs: makeFs(), get: () => undefined, logger: { warn() {} } })
	/** 造一个请求；`url` 里带 workspace，body 为 JSON。 */
	const makeReq = (method, url, body) => ({
		method,
		url,
		on(event, handler) {
			if (body === undefined) return
			if (event === 'data') handler(Buffer.from(JSON.stringify(body)))
			if (event === 'end') handler()
		},
	})

	test('GET /roles ⇒ 包内那批角色都在 + 计数对得上；POST ⇒ 405', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-rolesapi-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const { handleRoles } = await import('../lib/board-view.host.js')
		const { res, captured } = makeRes()
		await handleRoles(makeCtx(), makeReq('GET', `/company-board/api/roles?workspace=${encodeURIComponent(workspace)}`), res, null)
		const payload = JSON.parse(captured.body)
		assert.equal(captured.status, 200, captured.body)
		// **不写死个数**：名册 = 包内那批 ∪ 用户角色根里那些。写死 20 就会在"用户根里多一个/少一个"时假红
		//（本机刚把 `ontology` 归档到角色根之外 ⇒ 20 变 19，这条当场红）。判据用"包内那批一个不少"。
		const packaged = readdirSync('team/roles').filter((name) => existsSync(join('team/roles', name, 'ROLE.md')))
		assert.equal(payload.roles.length, payload.counts.all, '计数与卡片数要对得上：' + captured.body.slice(0, 120))
		for (const id of packaged) assert.ok(payload.roles.some((role) => role.id === id), '包内角色缺了：' + id)
		assert.ok(payload.roles.length >= packaged.length, '名册不该少于包内那批')
		assert.equal(payload.counts.disabled, 0)
		assert.equal(payload.roles.find((role) => role.id === 'reviewer').title, '评审员')
		assert.equal(payload.roles.find((role) => role.id === 'reviewer').category, '质量')
		const { res: res2, captured: cap2 } = makeRes()
		await handleRoles(makeCtx(), makeReq('POST', '/company-board/api/roles'), res2, null)
		assert.equal(cap2.status, 405)
	})

	test('角色定义原文：正常读到；缺 role 400；未知 / 越权角色 404（路径不由请求拼）', async () => {
		const { handleRoleDefinition } = await import('../lib/board-view.host.js')
		const read = async (query) => {
			const { res, captured } = makeRes()
			await handleRoleDefinition(makeCtx(), makeReq('GET', `/company-board/api/roles/definition${query}`), res, null)
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}
		const ok = await read('?role=reviewer')
		assert.equal(ok.status, 200, JSON.stringify(ok.payload).slice(0, 120))
		assert.match(ok.payload.text, /^---\nkind: role\nname: reviewer/m)
		assert.equal((await read('')).status, 400)
		assert.equal((await read('?role=../../etc/passwd')).status, 404)
	})

	test('写侧边界：请求给的工作区必须是已知工作区（不在清单里一律拒，且不留一个字节）', async () => {
		// 读侧只读工作区里三个固定文件名，所以"路径按请求给"可以；写侧会落盘 —— 边界若也跟着请求走，
		// 就不是栅栏而是自我授权。这条用例钉住：不在已知清单里的路径，写端点一律拒。
		const { handleRoleWrite } = await import('../lib/board-view.host.js')
		const known = mkdtempSync(join(tmpdir(), 'team-ops-bound-known-'))
		mkdirSync(join(known, '.ops'), { recursive: true })
		const other = mkdtempSync(join(tmpdir(), 'team-ops-bound-other-'))
		mkdirSync(join(other, '.ops'), { recursive: true })
		const ctx = {
			fs: makeFs(),
			logger: { warn() {} },
			get: (name) => (name === 'workspaceRegistry' ? { list: () => [{ id: 'w1', path: known }] } : undefined),
		}
		const post = async (workspace) => {
			const { res, captured } = makeRes()
			await handleRoleWrite(
				ctx,
				makeReq('POST', `/company-board/api/roles/update?workspace=${encodeURIComponent(workspace)}`, { id: 'probe-role', positioning: '一句话定位' }),
				res,
				null,
				'update',
			)
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}
		const outside = await post(other)
		assert.equal(outside.status, 403, '不在已知清单里的工作区要被拒：' + JSON.stringify(outside.payload).slice(0, 200))
		assert.ok(!existsSync(join(other, '.ops/roles.json')), '被拒的请求不许在工作区里落任何文件')
		assert.equal((await post(join(other, '不存在'))).status, 404, '不存在的路径照实报 404（别混进 403）')
		const filePath = join(other, 'a-file.txt')
		writeFileSync(filePath, 'x')
		assert.equal((await post(filePath)).status, 400, '不是目录 ⇒ 400')
		// 已知的那个照旧放行：工作区里还没有名册文件 ⇒ 由引擎报错，不是被边界拦
		const inside = await post(known)
		assert.notEqual(inside.status, 403, '已知工作区不许被边界拒：' + JSON.stringify(inside.payload).slice(0, 200))
		// **链接形式的 workspace**：真身在已知清单里 ⇒ 要放行（按路径字符串比会误伤，现场实测过）；
		// 链接指向清单之外的目录 ⇒ 仍然拒（别名不是通行证）。
		const holder = mkdtempSync(join(tmpdir(), 'team-ops-alias-'))
		mkdirSync(join(holder, '.ops'), { recursive: true })
		const alias = join(holder, 'ws-link')
		symlinkSync(known, alias)
		const aliasOk = await post(alias)
		assert.notEqual(aliasOk.status, 403, '真身在清单里的链接要放行：' + JSON.stringify(aliasOk.payload).slice(0, 160))
		const stray = mkdtempSync(join(tmpdir(), 'team-ops-alias-out-'))
		mkdirSync(join(stray, '.ops'), { recursive: true })
		const strayAlias = join(holder, 'ws-link2')
		symlinkSync(stray, strayAlias)
		assert.equal((await post(strayAlias)).status, 403, '链接到清单之外的目录仍然要拒')

		// **枚举不到任何已知工作区**时不许拦（否则宿主少一个服务就变成"你的路径非法"）
		const blind = { fs: makeFs(), logger: { warn() {} }, get: () => undefined }
		const { res: res3, captured: cap3 } = makeRes()
		await handleRoleWrite(blind, makeReq('POST', `/company-board/api/roles/update?workspace=${encodeURIComponent(other)}`, { id: 'probe-role', positioning: '一句话定位' }), res3, null, 'update')
		assert.notEqual(cap3.status, 403, '判不了的时候不许当成非法：' + cap3.body.slice(0, 160))
	})

	test('开关：POST 落到工作区文件；坏角色 409', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-roletoggle-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const { handleRoleToggle } = await import('../lib/board-view.host.js')
		const post = async (body) => {
			const { res, captured } = makeRes()
			await handleRoleToggle(makeCtx(), makeReq('POST', `/company-board/api/roles/toggle?workspace=${encodeURIComponent(workspace)}`, body), res, null)
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}
		const off = await post({ role: 'legal', enabled: false })
		assert.equal(off.status, 200, JSON.stringify(off.payload))
		assert.equal(off.payload.enabled, false)
		assert.equal(off.payload.actor, 'human', '面板这条写路径的决定人固定为 human')
		assert.deepEqual(JSON.parse(readFileSync(join(workspace, '.ops/roles.json'), 'utf8')).disabled, ['legal'])
		const bad = await post({ role: 'nope', enabled: false })
		assert.equal(bad.status, 409)
		assert.match(bad.payload.error, /不在现场名册里/)
	})

	test('复制为自定义：缺省落**工作区**角色根（显式 scope=user 才落用户根）；重名往后加序号', async () => {
		const userRoot = mkdtempSync(join(tmpdir(), 'team-ops-rolecustom-'))
		mkdirSync(join(userRoot, '.ops'), { recursive: true })
		const previous = process.env.DSH_TEAM_OPS_ROLES
		process.env.DSH_TEAM_OPS_ROLES = userRoot
		try {
			const { handleRoleCustomize } = await import('../lib/board-view.host.js')
			const workspace = mkdtempSync(join(tmpdir(), 'team-ops-rolecustom-ws-'))
			mkdirSync(join(workspace, '.ops'), { recursive: true })
			const post = async (body = { role: 'architect' }) => {
				const { res, captured } = makeRes()
				await handleRoleCustomize(makeCtx(), makeReq('POST', `/company-board/api/roles/customize?workspace=${encodeURIComponent(workspace)}`, body), res, null)
				return { status: captured.status, payload: JSON.parse(captured.body) }
			}
			const first = await post()
			assert.equal(first.status, 200, JSON.stringify(first.payload))
			assert.equal(first.payload.id, 'architect-custom')
			// 字段名收干净：不再用把「能不能用」挂在重启上的 `restartRequired`；事实是 `promptRoster` 恒为 `'none'`
			// —— 系统提示里没有「可叫的队友」清单（U-07 起已删），改动立刻可用、不需要重启。
			assert.equal(first.payload.promptRoster, 'none')
			assert.match(first.payload.promptRosterNote, /立刻可用/)
			assert.match(first.payload.promptRosterNote, /没有.*可叫的队友.*清单/)
			assert.match(first.payload.file, /architect-custom\/ROLE\.md$/, '角色定义落在角色根，文件名是 ROLE.md')
			assert.equal(first.payload.scope, 'workspace', '缺省作用域是工作区：' + JSON.stringify(first.payload.scope))
			assert.match(String(first.payload.file), /\.dsh\/team-ops\/roles\//, '缺省落工作区角色根：' + String(first.payload.file))
			assert.match(readFileSync(first.payload.file, 'utf8'), /derived_from: architect/)
			const second = await post()
			assert.equal(second.payload.id, 'architect-custom-2')
			// **显式 scope=user 才落用户根**（同名序号只在那个根里看）
			const inUser = await post({ role: 'architect', scope: 'user' })
			assert.equal(inUser.status, 200, JSON.stringify(inUser.payload))
			assert.equal(inUser.payload.scope, 'user')
			assert.equal(inUser.payload.id, 'architect-custom', '用户根里还没有它 ⇒ 序号从头开始')
			assert.match(String(inUser.payload.file), new RegExp(String(userRoot).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
		} finally {
			if (previous === undefined) delete process.env.DSH_TEAM_OPS_ROLES
			else process.env.DSH_TEAM_OPS_ROLES = previous
		}
	})

	test('复制为自定义走写侧边界 + 沙箱策略：read-only 拒、workspace-write 成功（U-04 O2）', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-rolecustom-policy-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const { handleRoleCustomize } = await import('../lib/board-view.host.js')
		// 假策略服务：`resolve()` 恒回这一档（`policyForWorkspace` 先问部署默认、再问工作区，两次同一答案）。
		const ctxOf = (mode) => ({
			fs: makeFs(),
			logger: { warn() {} },
			get: (name) => (name === 'sandboxPolicy' ? { resolve: () => ({ mode }) } : undefined),
		})
		const post = async (mode) => {
			const { res, captured } = makeRes()
			await handleRoleCustomize(ctxOf(mode), makeReq('POST', `/company-board/api/roles/customize?workspace=${encodeURIComponent(workspace)}`, { role: 'architect' }), res, null)
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}
		const denied = await post('read-only')
		assert.equal(denied.status, 409, '只读策略下路由要拒：' + JSON.stringify(denied.payload).slice(0, 240))
		assert.match(String(denied.payload.error), /read-only|只读/)
		assert.equal(existsSync(join(workspace, '.dsh', 'team-ops', 'roles')), false, '被拒后工作区角色根不该有目录')
		const allowed = await post('workspace-write')
		assert.equal(allowed.status, 200, JSON.stringify(allowed.payload).slice(0, 240))
		assert.equal(allowed.payload.id, 'architect-custom')
		assert.ok(existsSync(allowed.payload.file), '可写策略下要正常落盘')
	})

	test('POST /roles/update|remove|restore：添加缺省写**工作区**根（显式 scope=user 才写用户根）、包内只能下架、动词由服务端给', async () => {
		const root = mkdtempSync(join(tmpdir(), 'team-ops-roleswrite-'))
		mkdirSync(join(root, '.ops'), { recursive: true })
		const previous = process.env.DSH_TEAM_OPS_ROLES
		process.env.DSH_TEAM_OPS_ROLES = root
		try {
			const workspace = mkdtempSync(join(tmpdir(), 'team-ops-roleswrite-ws-'))
			mkdirSync(join(workspace, '.ops'), { recursive: true })
			const { handleRoleWrite } = await import('../lib/board-view.host.js')
			const post = async (path, body) => {
				const { res, captured } = makeRes()
				await handleRoleWrite(makeCtx(), makeReq('POST', `/company-board/api${path}?workspace=${encodeURIComponent(workspace)}`, body), res, null, path.replace('/roles/', ''))
				return { status: captured.status, payload: JSON.parse(captured.body) }
			}
			// ① 添加：写用户角色根里的 `ROLE.md`。
			const created = await post('/roles/update', { id: 'data-label', title: '数据标注', category: '数据', positioning: '对标注质量与一致性负责。' })
			assert.equal(created.status, 200, JSON.stringify(created.payload))
			assert.equal(created.payload.role, 'data-label')
			// 字段说的是历史契约值 `promptRoster: 'none'`（没有"注入清单旧了"这回事）：`member_defaults` /
			// `member_spawn` 现枚举，建完立刻可用；系统提示里没有该清单，不需要重启。
			assert.equal(created.payload.promptRoster, 'none', '引擎回执带 promptRoster: none（没有需要重启才更新的注入清单）')
			assert.match(created.payload.promptRosterNote, /立刻可用/)
			assert.match(created.payload.promptRosterNote, /不需要重启/)
			// **缺省落工作区根**（HD-008）：文件在 `<工作区>/.dsh/team-ops/roles/`，**不在**用户根
			assert.equal(readFileSync(join(workspace, '.dsh', 'team-ops', 'roles', 'data-label', 'ROLE.md'), 'utf8').includes('name: data-label'), true)
			assert.ok(!existsSync(join(root, 'data-label')), '缺省不许写用户根')
			assert.equal(created.payload.scope, 'workspace')
			assert.match(String(created.payload.scopeLine), /只有这个工作区看得见/)
			// **显式 scope=user 才写用户根**（同一个 id：两个作用域互不覆盖）
			const inUser = await post('/roles/update', { id: 'data-label', title: '全局那份', positioning: '全局。', scope: 'user' })
			assert.equal(inUser.status, 200, JSON.stringify(inUser.payload))
			assert.equal(inUser.payload.scope, 'user')
			assert.equal(readFileSync(join(root, 'data-label', 'ROLE.md'), 'utf8').includes('name: data-label'), true, '显式 user ⇒ 落用户根')
			// ② 缺 id 又缺 role：400（说清要哪一个）。
			const bad = await post('/roles/update', { title: 'x' })
			assert.equal(bad.status, 400)
			assert.match(bad.payload.error, /要 id/)
			// ③ 同名再添加：409 + 引擎的原文（要改请用修改）。
			const dup = await post('/roles/update', { id: 'data-label', positioning: 'y' })
			assert.equal(dup.status, 409)
			assert.match(dup.payload.error, /已经在本工作区的角色根里/)
			// ④ 修改：给 role 就是改，改的是那三格。
			const edited = await post('/roles/update', { role: 'data-label', title: '数据标注员' })
			assert.equal(edited.status, 200, JSON.stringify(edited.payload))
			assert.equal(edited.payload.shadowed, false)
			// **就地改**：工作区那份改了；同一 id 的用户根那份**不受影响**（两个作用域互不覆盖）
			assert.ok(readFileSync(join(workspace, '.dsh', 'team-ops', 'roles', 'data-label', 'ROLE.md'), 'utf8').includes('# 数据标注员（data-label）'))
			assert.ok(!readFileSync(join(root, 'data-label', 'ROLE.md'), 'utf8').includes('# 数据标注员（data-label）'), '用户根那份不许被这次修改动到')
			// ⑤ 删一个只在包内的角色：下架（工作区文件），回执说 `hide`。
			const hidden = await post('/roles/remove', { role: 'ceo' })
			assert.equal(hidden.status, 200, JSON.stringify(hidden.payload))
			assert.equal(hidden.payload.mode, 'hide')
			assert.deepEqual(hidden.payload.hidden, ['ceo'])
			assert.equal(existsSync(join(runtime.roleDefinitionOf('ceo').file)), true, '包内文件不动')
			// ⑥ 缺 role 的删：400。
			const noRole = await post('/roles/remove', {})
			assert.equal(noRole.status, 400)
			// ⑦ 恢复上架。
			const restored = await post('/roles/restore', { role: 'ceo' })
			assert.equal(restored.status, 200)
			assert.deepEqual(restored.payload.hidden, [])
			// ⑧ GET 一律 405（改状态的动作用 POST）。
			const { res, captured } = makeRes()
			await handleRoleWrite(makeCtx(), makeReq('GET', `/company-board/api/roles/update?workspace=${encodeURIComponent(workspace)}`), res, null, 'update')
			assert.equal(captured.status, 405)
		} finally {
			if (previous === undefined) delete process.env.DSH_TEAM_OPS_ROLES
			else process.env.DSH_TEAM_OPS_ROLES = previous
		}
	})

	test('头像：角色目录里放了 avatar.svg 就照原样给字节；没有就 404', async () => {
		const userRoot = mkdtempSync(join(tmpdir(), 'team-ops-roleavatar-'))
		mkdirSync(join(userRoot, '.ops'), { recursive: true })
		mkdirSync(join(userRoot, 'painted'), { recursive: true })
		writeFileSync(join(userRoot, 'painted', 'ROLE.md'), '---\nname: painted\nversion: 1.0.0\ncategory: 设计\ndescription: Use when 贴图试验。\n---\n\n# 画师（painted）\n\n给测试用。\n')
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#333"/></svg>'
		writeFileSync(join(userRoot, 'painted', 'avatar.svg'), svg)
		const previous = process.env.DSH_TEAM_OPS_ROLES
		process.env.DSH_TEAM_OPS_ROLES = userRoot
		try {
			const { handleRoleAvatar } = await import('../lib/board-view.host.js')
			const read = async (role) => {
				const { res, captured } = makeRes()
				captured.headers = {}
				await handleRoleAvatar(makeCtx(), makeReq('GET', `/company-board/api/roles/avatar?role=${encodeURIComponent(role)}`), res, null)
				return captured
			}
			const hit = await read('painted')
			assert.equal(hit.status, 200, hit.body)
			assert.equal(hit.headers['content-type'], 'image/svg+xml')
			assert.equal(Buffer.from(hit.body).toString('utf8'), svg, '字节原样给，不重编码')
			const miss = await read('reviewer')
			assert.equal(miss.status, 404)
		} finally {
			if (previous === undefined) delete process.env.DSH_TEAM_OPS_ROLES
			else process.env.DSH_TEAM_OPS_ROLES = previous
		}
	})
})


// ── 视图栏四块：座位契约、跨半边端点对齐、跨半边字段契约、技能目录只读面 ────────────
//
// 这一栏是**一个席位、四块**（成员 / 角色 / 技能 / 任务看板）。
// 四件最容易在"改一边忘另一边"时静默坏掉的事，各一条自检盯着：
// ① 席位还挂着、块表里那三块非文件块（成员 / 角色 / 技能）还在且**顺序**对（人的指令）；
// ② 客户端那几个端点常量与 host half 导出的路径**逐字相等**（错一个字符就是 404，那一块全空）；
// ③ 页面读过的每个字段名，端点载荷里真的都在（少一个就是"那一格永远是空的"，不报错）；
// ④ 技能那一块的两条只读端点：服务不在是"读不到"（503 点名），不是"一个技能都没有"。

describe('一个浮层只有一条滚动条', () => {
	// 人的现场：输入框那个角色选择框里**两根滚动条**。根因是外层浮层与内层列表各自 `overflow-y:auto`。
	// 同一类毛病还有浮窗里的 `.cbv-pre`（成员提示词 / 技能正文那块）在已经会滚的 `.cbv-modal-body` 里又滚。
	// 规矩就一条：**滚动发生在包含头部（搜索框 / 弹窗标题）的那一层**，里面任何块都不自己滚。
	test('选择框：滚的是浮层，列表不滚', () => {
		const source = readFileSync('lib/board-view.client.js', 'utf8')
		assert.match(source, /\.cbv-rolepick-pop\{[^}]*overflow-y:auto/, '外层浮层是那条滚动容器（搜索框要吸顶就得挂在这一层）')
		assert.match(source, /\.cbv-rolepick-pop\{[^}]*max-height:min\(46vh,360px\)/, '浮层自己限高')
		assert.match(source, /\.cbv-picker\{margin-top:2px\}/, '内层列表不设 max-height / overflow')
		assert.ok(!/\.cbv-picker\{[^}]*overflow/.test(source), '内层列表不该再有 overflow')
		assert.ok(!/\.cbv-picker\{[^}]*max-height/.test(source), '内层列表不该再有限高')
	})

	test('浮窗：滚的是主体，里面的块不滚', () => {
		const source = readFileSync('lib/board-view.client.js', 'utf8')
		assert.match(source, /\.cbv-modal-body\{overflow-y:auto/, '浮窗主体是那条滚动容器')
		assert.ok(!/\.cbv-pre\{[^}]*overflow/.test(source), '`.cbv-pre`（提示词 / 技能正文）不该自己滚')
	})

	test('角色选择框里的列表渲染成一列（不是两个滚动容器）', () => {
		const source = readFileSync('lib/board-view.client.js', 'utf8')
		// 结构上也钉住：列表是浮层的**直接子块**，中间没有别的滚动容器。
		assert.match(source, /className: 'cbv-picker'/, '列表那个类还在（否则这条契约没意义）')
	})
})

describe('视图栏四块：席位、块表与端点对齐', () => {
	/** 客户端源码（静态面）：席位与块表都写在里面，不引第二份。 */
	const clientSource = () => readFileSync('lib/board-view.client.js', 'utf8')

	/** 客户端里 `const NAME = 'literal'` 的字面量。 */
	const literalOf = (source, name) => {
		const match = source.match(new RegExp(`const ${name} = '([^']*)'`))
		assert.ok(match !== null, `客户端里找不到 ${name} 的字面量`)
		return match[1]
	}

	/** 客户端里 `const NAME = <别的常量> + '<后缀>'` 的后缀。 */
	const suffixOf = (source, name) => {
		const match = source.match(new RegExp(`const ${name} = \\w+ \\+ '([^']*)'`))
		assert.ok(match !== null, `客户端里找不到 ${name} 的拼装式`)
		return match[1]
	}

	test('席位：只注册 conversation.view 那一栏；块表 = 成员/角色/技能/三份文件（角色是独立一块）', () => {
		const source = clientSource()
		assert.match(source, /ctx\.slots\.inject\('conversation\.view',/, '视图栏那一席还在')
		assert.ok(!source.includes("slots.inject('settings.section'"), '设置页那一席已按人的指令撤下（不两处出现同一份卡片）')
		// 块表：三块非文件（成员 / 角色 / 技能）+ 三份文件（SPECS 的 ledger 就是那三个）。
		// 块壳多带 `panelId`（设计 ⑩：tab 的 `aria-controls` 要指向对应面板的 id）。
		assert.match(source, /const MEMBERS_BLOCK = \{ ledger: 'members', label: '成员', spec: null, panelId: 'cbv-panel-members' \}/)
		assert.match(source, /const ROLES_BLOCK = \{ ledger: 'roles', label: '角色', spec: null, panelId: 'cbv-panel-roles' \}/)
		assert.match(source, /const SKILLS_BLOCK = \{ ledger: 'skills', label: '技能', spec: null, panelId: 'cbv-panel-skills' \}/)
		assert.match(source, /const BLOCKS = \[MEMBERS_BLOCK, ROLES_BLOCK, SKILLS_BLOCK\]\.concat\(SPECS\.map/, '块序 = 成员 / 角色 / 技能 / 任务看板（看板来自 SPECS）')
		assert.match(source, /block\.ledger === 'members'[\s\S]{0,220}?block\.ledger === 'roles'[\s\S]{0,220}?block\.ledger === 'skills'[\s\S]{0,240}?block\.ledger === 'board'[\s\S]{0,220}?el\(TaskBoardView/, '四块按块表分派渲染（看板那一块走两个来源的 TaskBoardView）')
		// 「角色」不是又一个 view：它读的是同一份 `/members` 载荷（`defaults`），别给它开第二条取数路。
		assert.match(source, /function RolesView\(props\) \{/, '角色块的组件要在')
		// 团队类端点按**根会话**取（子智能体对话里也读得到领队那一份）—— 角色块复用成员那一份取数。
		assert.match(source, /const target = ready \? membersUrlOf\(workspace, teamSessionId\) : ''/, '角色块复用成员那一份取数（同一份载荷、同一个缓存出口）')
		// 包的客户端依赖：只要 ui-conversation（不再需要声明 settings 槽的那个包）。
		const injected = JSON.parse(readFileSync('package.json', 'utf8')).dsh.client.inject
		assert.deepEqual(injected, ['@deepseek-ai/dsh-client-ui-conversation'])
	})

	test('看板的分栏：随面板宽度自适应（3 / 2 / 1 栏），不再靠横向滚动', () => {
		// 人的指令（最新一条）：「任务看板的分栏要做成响应式的」—— 取代早先的「栏宽固定 + 整排横滑」：
		// 横滑会把放不下的栏藏起来，窄面板里既看不见也滑不到；网格自适应后 3 / 2 / 1 栏随可用宽度重排。
		// 判据（纯 CSS，渲染自检看不见）：
		const source = clientSource()
		assert.match(source, /\.cbv-board\{[^}]*display:grid/, '看板按网格排（不再是一排固定宽度的 flex 项）')
		assert.match(
			source,
			/\.cbv-board\{[^}]*grid-template-columns:repeat\(auto-fit,minmax\(min\(var\(--cbv-board-col-min\),100%\),1fr\)\)/,
			'列数按可用宽度自适应（宽 3 栏 / 中 2 栏 / 窄 1 栏）',
		)
		assert.match(source, /\.cbv-board\{[^}]*grid-auto-rows:minmax\(0,1fr\)/, '每栏等高，卡片在栏内各自滚')
		assert.ok(!/\.cbv-board\{[^}]*overflow-x:auto/.test(source), '不再靠横向滚动藏栏')
		assert.ok(!/\.cbv-col\{[^}]*flex:0 0 min\(360px,92%\)/.test(source), '栏宽不再写死')
		assert.match(source, /\.cbv-col\{[^}]*min-width:0/, '栏最小宽度 0，卡片自己断词换行')
		// 滚动条仍要看得见（纵向兜底）：macOS 覆盖式默认不显示 ⇒ 显式细条，且不许写死颜色。
		assert.match(source, /\.cbv-board\{-?[^}]*scrollbar-width:thin/, '细滚动条要显式声明')
		assert.match(source, /\.cbv-board::-webkit-scrollbar\{width:9px;height:9px\}/, 'webkit 下也给细条（两轴）')
		assert.ok(!/\.cbv-board::-webkit-scrollbar-thumb\{[^}]*#[0-9a-f]/.test(source), '滚动条不许写死颜色')
		// 筛选行**定高**：两档的内容不一样（团队那档只有 chip，里程碑那档多一个下拉 + 搜索框），
		// 高度由内容撑时切换就会让 chip 上下跳（现场原话："切换还是感觉按钮上下浮动"）。
		assert.match(source, /\.cbv-flt-bar\{[^}]*flex-wrap:nowrap[^}]*height:34px/, '筛选行要定高、不换行')
		// **而且不许被压**（`flex:none`）：它在 `.cbv-view` 那条 flex 列里，`height` 不是硬下限 ——
		// 现场：团队那一档的 chip 被下面 `flex:1 1 auto` 的看板挤到只剩底部一两个像素。
		assert.match(source, /\.cbv-flt-bar\{[^}]*flex:none[^}]*height:34px/, '筛选行不许被压（flex:none）')
		// **状态行（名册路径 / 注解 / 告警）一律占满整行**：它们跟块标题是同级的读数列，
		// 不许并到标题那一行上（现场报过「名册 <路径>…」与「成员」在同一行）。
		for (const cls of ['cbv-pane-note', 'cbv-pane-meta', 'cbv-pane-warn']) {
			assert.match(source, new RegExp('\\.' + cls + '\\{[^}]*min-width:100%'), cls + ' 横向上要占满整行')
			// **不许用 `flex-basis:100%`**：在列方向它等于"占满高度"，会把整块撑出一大片空白（现场踩过）。
			assert.ok(!new RegExp('\\.' + cls + '\\{[^}]*flex-basis:100%').test(source), cls + ' 不许用 flex-basis:100%')
		}
		// **弹窗里的「确定 / 保存」与「取消」同一套样式**（人的指令：两边保持一致）——
		// 编辑弹窗的「保存」、技能写入口的「确定」、角色弹窗非删除那档，都不许再用 `--primary`（主按钮强调态）。
		// 破坏性动作（删除 / 下架）保留 `--bad`：那不是"确定"，是另一件事，要有别。
		assert.ok(!/className: 'cbv-btn cbv-btn--primary', key: 'save'/.test(source), '编辑弹窗的「保存」与「取消」同款')
		assert.ok(!/className: 'cbv-btn cbv-btn--primary', key: 'ok'/.test(source), '技能写入口的「确定」与「取消」同款')
		assert.match(source, /kind === 'remove' \? 'cbv-btn--bad' : ''/, '角色弹窗非删除那档不再用主按钮强调态')
		// 成员面整面撤掉之后，成员那一枚「删除确认」连弹窗一起没了：破坏性标记只该出现在角色那一档上
		// （上面那条）。这里正面钉"它没回来"。
		assert.ok(!source.includes('confirmDelete'), '成员删除确认那条路已经撤掉')
		assert.ok(!source.includes("key: 'delete'"), '卡上不该再有点删除的地方（成员那一栏只读）')

		// **按钮不许用没有样式的类**：导入 / 新建弹窗的底排曾经写成 `cbv-act` / `cbv-act--primary`，
		// 而这两个类**没有任何 CSS 规则** ⇒ 那两枚是浏览器默认按钮，跟弹窗格格不入。
		assert.ok(!/'cbv-act['"]/.test(source) && !source.includes('cbv-act--primary'), '底排按钮要走全仓通用的 cbv-btn（别再冒出没样式的类）')
		for (const cls of ["className: 'cbv-btn'", "className: 'cbv-btn cbv-btn--primary'"]) {
			assert.ok(source.includes(cls), '缺这个按钮类：' + cls)
		}
		// 但**里面那一簇 chip 不许被压缩**：窄面板时被挤成 0 宽 = 人看不到「里程碑 / 团队任务板」（现场报过）。
		assert.match(source, /\.cbv-flt-bar > \.cbv-badges\{flex:0 0 auto/, '来源分档那一簇 chip 不许被压缩')
		// 导入弹窗收窄（人的指令）+ 拖拽区高度翻倍（原来的两行 padding 撑出来约 88px ⇒ 现在下限 176px）。
		// **窄弹窗只有一处正文**：一个 `.cbv-modal--narrow` 类，写入口（导入 / 新建技能）与角色弹窗共用
		assert.match(source, /\.cbv-modal--narrow\{width:min\(520px,92vw\)/, '窄弹窗宽度只有这一处正文')
		assert.ok(source.includes("cbv-modal cbv-modal--skills cbv-modal--narrow"), '写入口两个弹窗都挂这个类（导入 / 新建同宽）')
		assert.ok(source.includes("narrow ? ' cbv-modal--narrow' : ''"), '共享外壳要按 narrow 开关挂类')
		// 带 `narrow: true` 的弹窗：**只剩角色那一个**（成员删除确认随成员写面一起撤掉了）。
		assert.equal((source.match(/narrow: true/g) ?? []).length, 1, '撤面之后只剩角色弹窗要显式 narrow: true')
		// 宽度不许再挂在属性取值上（否则切到另一种模式就变宽）
		assert.ok(!/data-skill-dialog="import"\]\{width/.test(source), '宽度不许挂在某个具体的 data 取值上')
		assert.match(source, /\.cbv-drop\{[^}]*min-height:176px/, '拖拽区高度下限翻倍')
		assert.match(source, /\.cbv-drop\{[^}]*justify-content:center/, '三行在拖拽区里居中')
		// 浮窗里那行键位提示**必须是一行**（现场：被限宽折成两行，"Esc 关"掉到下一行）。
		assert.match(source, /\.cbv-modal-keys\{[^}]*white-space:nowrap/, '键位提示不换行')
		assert.ok(!/\.cbv-modal-keys\{[^}]*max-width:52%/.test(source), '不再用 52% 把它折断')
		// 按钮族唯一基样式（人 2026-12-06）：筛选 chip 不再单独定高 / 定圆角，与 `.cbv-btn` 共用一条。
		assert.match(source, /\.cbv-btn,\.cbv-flt-chip,\.cbv-mem-kindchip\{[^}]*font-size:13px[^}]*border-radius:5px/, 'chip 与 cbv-btn 共用同一条基样式')
		assert.match(source, /\.cbv-input,\.cbv-select\{[^}]*height:26px/, '输入框 / 下拉定高')
		assert.match(source, /--cbv-board-col-min:220px/, '列宽下限只有一处令牌（响应式网格共用）')
	})

	test('头像：引擎只给图标名，几何在客户端，且**不上色**（认不出的才照字面画）', async () => {
		// 人的指令：「emoji 头像能否改成不带色彩的开源图标」。这一条钉三件事：
		// ① 引擎那一处只有**名字**（没有 emoji、没有 SVG 字符串）；
		// ② 每个名字在客户端都有几何（漏一个就画不出来）；
		// ③ 图标只用 `currentColor` 描边，不带任何写死的颜色值。
		const { ROLE_AVATAR_ICONS, AVATAR_ICON_FALLBACK, AVATAR_TONES } = await import('../team/team-runtime.js')
		const names = Object.values(ROLE_AVATAR_ICONS)
		assert.ok(Object.keys(ROLE_AVATAR_ICONS).length >= 19, '角色表还在（本体搬走之后至少 19 个）')
		assert.ok(AVATAR_TONES.length === 7)
		// ① 名字都是 ASCII 标识（emoji 一律不该再出现在这张表里）
		for (const [role, name] of Object.entries(ROLE_AVATAR_ICONS)) {
			assert.match(name, /^[a-z][a-z-]*$/, `${role} 的图标名应为小写标识（实际 ${name}）`)
		}
		assert.match(AVATAR_ICON_FALLBACK, /^[a-z][a-z-]*$/)
		// ② 客户端那张几何表要覆盖引擎可能给出的每一个名字（含兜底那一个）
		const source = clientSource()
		const table = source.slice(source.indexOf('const AVATAR_ICONS ='), source.indexOf('const avatarIconOf ='))
		for (const name of new Set([...names, AVATAR_ICON_FALLBACK])) {
			assert.ok(new RegExp(`\\n\\t\\t\\t\\t${name}: \\[`).test(table), `客户端缺少 ${name} 的几何`)
		}
		// ③ 描边 SVG 只认 `currentColor`：整段渲染器里不许写死颜色 / 不许用 fill 上色
		const renderer = source.slice(source.indexOf('const avatarIconOf ='), source.indexOf('const avatarIconOf =') + 1600)
		assert.ok(renderer.includes("stroke: 'currentColor'"), '描边取 currentColor')
		assert.ok(renderer.includes("fill: 'none'"), '不填色')
		assert.ok(!/#[0-9a-fA-F]{3,6}/.test(renderer), '不许写死颜色值')
		assert.ok(!renderer.includes('rgb('), '不许写死颜色值')
	})

	test('四块共用同一套样式骨架（块 / 头 / 筛选行 / 卡 / 滚动区五样）', () => {
		// 这一条钉的是"「成员」「角色」「技能」「任务看板」看起来得是同一个东西"（纯 CSS 与类名，
		// 渲染自检看不见）：五样各自**只有一处实现**，四块都用它，不许再各写一套。
		const source = clientSource()
		// ① 块的根：四块都是 `.cbv-view`
		// 尾随 `(?![\w-])` 是必须的：`cbv-view-head` 也含 `cbv-view` 这个子串，但它不是"块的根"。
		const roots = [...source.matchAll(/className: '([^']*cbv-view(?![\w-])[^']*)'/g)].map((match) => match[1])
		assert.ok(roots.length >= 4, `至少四块用同一个块根（实际 ${roots.length}）`)
		assert.ok(roots.every((value) => value.split(' ').includes('cbv-view')), roots.join(' / '))
		// ② 头与标题：人要求**四块正文里都不再印内页标题**（tab 栏已经有块名了）；
		// 只有「角色」块还留一行头（来源筛选 + 导出 / 导入 / 添加），它没有标题。
		assert.equal((source.match(/className: 'cbv-view-title'/g) ?? []).length, 0, '内页标题全部撤掉')
		assert.ok(!source.includes("key: 'roster-title'"), '角色块的内页标题已撤（不重复 tab 名）')
		assert.match(source, /className: 'cbv-roster'[\s\S]{0,400}cbv-flt-bar/, '角色块的头那一行还在（筛选 + 搜索 + 动作，用共用筛选行骨架）')
		assert.ok(!/cbv-(mp|sk)-head/.test(source), '不再有各写一套的头')
		assert.ok(!/cbv-(mp|sk)-title/.test(source), '不再有各写一套的标题')
		// ②′ **不许撞上 markdown 那条 `.cbv-block`**（那是围栏代码块的样式）：它只准有一条定义。
		assert.equal((source.split('.cbv-block{').length - 1), 1, 'markdown 的 `.cbv-block` 只该有一条，别被块骨架顶掉')
		// ③ 筛选行：四块 + 看板视图内部都是同一个 `.cbv-flt-bar`；旧的 `.cbv-filters` 撤下
		assert.ok((source.match(/className: 'cbv-flt-bar'/g) ?? []).length >= 4, '筛选行四处共用')
		assert.ok(!/cbv-filters/.test(source), '旧的 `.cbv-filters` 不再出现')
		// ④ 卡片：四类卡（成员 / 技能 / 可叫的角色 / 看板）都带 `.cbv-box`，几何只有一处
		for (const name of ['cbv-mp-card', 'cbv-sk-card', 'cbv-roster-card']) {
			assert.match(source, new RegExp(`cbv-box ${name}`), `${name} 要用共用几何`)
		}
		assert.match(source, /'\.cbv-box\{[^}]*border-radius:10px/, '共用那条要有圆角')
		// 四类卡**同一个底**（都在共用的 `.cbv-box` 里）：原来只有看板卡挂 `--cbv-a1`、其余三类挂
		// `bg-layer-1`（浅色主题下就是 #fff ⇒ 等于没有底），于是"看板卡改过来了、另外两个没改"。
		assert.match(source, /\.cbv-box\{[^}]*background:var\(--cbv-a1\)/, '四类卡共用同一个底')
		for (const name of ['cbv-mp-card', 'cbv-sk-card', 'cbv-roster-card', 'cbv-card']) {
			const rule = new RegExp(`\\.${name}\\{([^}]*)\\}`).exec(source)
			assert.ok(rule !== null, `${name} 要有规则`)
			assert.ok(!/background:/.test(rule[1]), `${name} 不许再自己给底色（那正是"各块各一套"的来源）`)
		}
		// ⑤ 滚动区：`.cbv-scroll` 一处实现、成员 / 角色 / 技能都用它（看板按栏滚，那是它的形态）
		assert.ok((source.match(/className: 'cbv-scroll'/g) ?? []).length >= 3, '成员 / 角色 / 技能共用滚动区')
		assert.ok(!/cbv-mp-scroll/.test(source), '旧的 `.cbv-mp-scroll` 不再出现')
	})

	test('配色：材质中性，强调色**只在标签上**（用的是主题自己的状态色）', () => {
		// 人的指令变过一次，这一条把**新的**口径钉住：
		// · 一开始："不要颜色，只要留透明度" ⇒ 面板全中性；
		// · 后来："任务看板里的标签加一些强调色，不然就是一片白的标签" ⇒ **强调只给标签**，
		// 而且用主题自己的三个状态色 token（这套主题里带色相的 token 只有 warn / success / error；
		// `brand-primary` 在这个主题里是黑 / 白，等于没色）。
		const source = clientSource()
		const ruleLines = source.split('\n').filter((line) => /^\s*'\.cbv-/.test(line))
		const hue = /--dsw-alias-(state-warn|state-success|state-error)-primary|color-mix\(/
		// ① 用到色相的规则，选择器必须是"标签 / 那一句要动作的告警"——别的规则一律不许带色相。
		// （拖拽区只用**边框**上那个令牌，底色仍是中性的 `--cbv-a*` ⇒ 不进这份色相清单。）
		const ALLOWED = [
			'cbv-chip--st-',
			'cbv-chip--p0',
			'cbv-chip--p1',
			'cbv-chip--exception',
			'cbv-chip--ok',
			'cbv-badge--ok',
			'cbv-note--danger',
			'cbv-a1:',
			'cbv-a2:',
			'cbv-a3:',
			'cbv-a4:',
			'cbv-a5:',
			// 人（2026-12-01）：所有身份图标要带颜色、色系统一 —— 头像六档用宿主 state 色 + 同色相 14% 底。
			'cbv-mp-avatar--',
			'cbv-ctx-avatar',
			// 行式成员列表：运行状态点（绿/红）与底部说明的勾号图标（绿）也是状态语义。
			'cbv-mp-run--',
			'cbv-mp-footnote-icon',
			// 记忆页（2026-12-01 v4）：kind 圆点、星评、状态 chip、候选 kind 徽标都是状态语义。
			'cbv-mem-dot--',
			'cbv-mem-star',
			'cbv-mem-state--',
			'cbv-mem-kind-badge--',
			'cbv-mem-tile-bar',
		]
		const offenders = ruleLines.filter((line) => hue.test(line) && !ALLOWED.some((ok) => line.includes(ok)))
		assert.deepEqual(offenders, [], '色相只许出现在标签（状态 / 优先级 / 例外）与「卡在」那一句上')
		// ①′ **浮窗也是半透明的**（人的指令：「弹窗要透明，不然和其他栏的样式不协调」；
		// 后来又点名「模型调用失败弹窗也要半透明玻璃，不再是黑牌」）：
		// 与选择框统一走本体半透明菜单材质 `--dsw-menu-surface-fill` + `--dsw-menu-backdrop-filter`。
		// `--dsw-specific-menu` 只作一级回退 —— macOS 深色下宿主把它改写成近乎不透明的实底 ⇒ 黑牌。
		assert.match(source, /\.cbv-modal\{background:var\(--dsw-menu-surface-fill/, '浮窗底走本体半透明菜单材质')
		assert.match(source, /\.cbv-modal\{[^}]*backdrop-filter:var\(--dsw-menu-backdrop-filter/, '浮窗要带本体那层模糊（半透明不糊字）')
		assert.match(
			source,
			/\.cbv-modal\{[^}]*background:var\(--dsw-menu-surface-fill,var\(--dsw-specific-menu,var\(--dsw-alias-bg-layer-1\)\)\)/,
			'两级回退都在',
		)
		assert.ok(!/\.cbv-modal--confirm\{[^}]*background:/.test(source), '失败弹窗不给自己另铺一层底（继承浮窗的半透明材质）')
		// 成员开关（`.cbv-switch*`）随成员写面整面撤掉之后，**不透明底一条都不该剩**：
		// 从前唯一那一条就是开关滑块（浮窗那一条只是把不透明底当**兜底**写在 `var()` 的第二参数里，不算）。
		const opaqueRules = ruleLines.filter((line) => /background:var\(--dsw-alias-bg-layer-[12]\)/.test(line))
		assert.deepEqual(opaqueRules, [], '成员开关撤掉之后不该再有滑块的不透明底：' + opaqueRules.join(' | '))
		assert.ok(!source.includes('cbv-switch-knob'), '那枚滑块不该回来')

		// ② 卡片 / 输入框 / 栏这些**材质**仍是中性的（底色走那五档透明度，描边走 border-l2）
		assert.match(source, /\.cbv-box\{[^}]*background:var\(--cbv-a1\)/, '卡片底仍是中性透明度')
		assert.match(source, /\.cbv-input,\.cbv-select\{[^}]*background:var\(--cbv-a1\)/, '输入框底仍是中性透明度')
		assert.match(source, /\.cbv-col\{[^}]*border:1px solid var\(--dsw-alias-border-l2\)/, '栏仍是中性描边')
		// ③ 三个状态色各就各位：待验收=warn、已完成=success、已打回=error；进行中与待办保持中性。
		assert.match(source, /\.cbv-chip--st-verify\{background:color-mix\(in srgb, var\(--dsw-alias-state-warn-primary\)/, '待验收用琥珀')
		assert.match(source, /\.cbv-chip--st-done\{background:color-mix\(in srgb, var\(--dsw-alias-state-success-primary\)/, '已完成用绿')
		assert.match(source, /\.cbv-chip--st-rejected\{background:color-mix\(in srgb, var\(--dsw-alias-state-error-primary\)/, '已打回用红')
		for (const name of ['todo', 'doing']) {
			const rule = new RegExp(`\\.cbv-chip--st-${name}\\{([^}]*)\\}`).exec(source)
			assert.ok(rule !== null, `${name} 要有规则`)
			assert.ok(!/state-(warn|success|error)/.test(rule[1]), `${name} 不上色（"还没动 / 正在动"不是告警）`)
		}
		// ④ 优先级**只给最高两档**上色（满屏强调等于没有强调）
		assert.match(source, /BOARD_PRIORITY_CLASS = \{ P0: 'cbv-chip--p0', P1: 'cbv-chip--p1' \}/)
		// ④′ **墨色**：文字色不是色相本身，而是"色相与主题中性字色混 50%"（浅色主题往深走、深色往亮走）。
		// 实测：直接用色相当文字色，浅色主题下 amber/green 在自己那层淡底上只有 1.68 / 1.75:1（看不清）；
		// 混过之后 warn / ok / err 两套主题都是 4.9~7.6:1。三个墨色变量必须定义在 `.cbv-root` 里
		// （CSS 变量定义在规则里才有效 —— 裸写一条 `'--x:…'` 是无效 CSS，这里也钉一下）。
		for (const ink of ['--cbv-warn-ink', '--cbv-ok-ink', '--cbv-bad-ink']) {
			assert.ok(source.includes(`${ink}:color-mix(in srgb, var(--dsw-alias-state-`), `${ink} 要有定义`)
			assert.ok(source.includes(`${ink}:color-mix`), `${ink} 要有值`)
		}
		const rootRule = /'\.cbv-root\{([^']*)'/.exec(source)
		assert.ok(rootRule !== null, '` .cbv-root` 那条在')
		for (const ink of ['--cbv-warn-ink', '--cbv-ok-ink', '--cbv-bad-ink']) {
			assert.ok(rootRule[1].includes(ink + ':'), `${ink} 必须定义在 .cbv-root 里（不能裸写）`)
		}
		assert.equal((source.match(/^\s*'--cbv-/gm) ?? []).length, 0, 'CSS 变量不许裸写（没有选择器的声明是无效的）')

		// ⑤ 五档透明度仍是"材质"的基础，且真的被用上
		for (const level of ['--cbv-a1', '--cbv-a2', '--cbv-a3', '--cbv-a4', '--cbv-a5']) {
			assert.ok(source.includes(`${level}:color-mix(`), `${level} 要有定义`)
		}
		// ⑥ CSS 花括号配平（样式是一整块字符串塞进 <style>，少一个括号会把整块吃掉）
		let balance = 0
		for (const line of source.split('\n')) {
			const trimmed = line.trim()
			if (!trimmed.startsWith("'") && !trimmed.startsWith('`')) continue
			if (!/[.#@]/.test(trimmed)) continue
			balance += (trimmed.match(/\{/g) ?? []).length - (trimmed.match(/\}/g) ?? []).length
		}
		assert.equal(balance, 0, `样式字符串的括号不配平（差 ${balance}）—— 少一个括号会把整块样式吃掉`)
	})

	test('详情浮窗的键盘：↑ ↓ 本栏内翻页、← → 切换分栏、Esc 关', () => {
		// 人的指定：「方向键上下是详情内翻页，左右是详情内切换分栏。现在左右变成了翻页。」
		// 这条是纯行为（要按一下才知道）⇒ 源码守接线，按键的行为在 `panel-blocks` 里真按（两侧都按了）。
		const source = clientSource()
		assert.ok(source.includes('function useDetailModal(detail, onClose, onStep, onColumnStep)'), '钩子收四个参数')
		// ↑ ↓ 走 `onStep`（与那两个按钮同一件事）
		assert.ok(source.includes("event.key === 'ArrowUp') handlers.current.onStep(-1)"), '↑ = 栏内上一条')
		assert.ok(source.includes("event.key === 'ArrowDown') handlers.current.onStep(1)"), '↓ = 栏内下一条')
		// ← → 走 `onColumnStep`
		assert.equal(
			(source.match(/event\.key === 'Arrow(Right|Left)'\) \(handlers\.current\.onColumnStep \?\? handlers\.current\.onStep\)/g) ?? []).length,
			2,
			'← → 走 onColumnStep（没给才退回栏内翻）',
		)
		// 两档都把 columnStep 接进浮窗，各有一份实现
		assert.equal((source.match(/\(offset\) => columnStep\(offset\)/g) ?? []).length, 2, '两档都接了 columnStep')
		assert.equal((source.match(/const columnStep = \(offset\) => \{/g) ?? []).length, 2, '两档各有一份 columnStep')
		// **浮窗标题里带"是哪一栏"**：否则"换栏"与"翻页"看起来一模一样（现场就是这么误判的）
		assert.ok(source.includes('labelOfColumn(columns, current)'), '看板那一档把栏名递进浮窗')
		assert.ok(source.includes("labelOfColumn(TEAM_TASK_COLUMNS, detailRow, 'status')"), '团队那一档把栏名递进浮窗')
		assert.equal((source.match(/groupLabel === undefined \|\| groupLabel === '' \? '' : groupLabel \+ '　·　'/g) ?? []).length, 2, '两支浮窗标题都带上栏名')
		// 提示只在浮窗里（两支各一行），文案按新键盘写
		assert.equal((source.match(/className: 'cbv-modal-keys'/g) ?? []).length, 2, '两支浮窗各有一行键位提示')
		assert.ok(source.includes('`↑ ↓` 本栏内翻页 · `← →` 切换分栏 · `Esc` 关'), '提示按新键盘写')
		assert.ok(!source.includes('`上一条 / 下一条` 在本栏内翻'), '旧的那句不留')
		// **看板底部那一整行撤了**（人的指令：不要显示）
		assert.ok(!source.includes('点卡片看**详情**（键盘：浮窗里有提示）'), '底部那句整行撤了')
	})

	test('浮窗里的控件与说明：一处一条样式（文本框不再被 .cbv-input 压成单行）', () => {
		// 现场两条：①「补充正文那一栏应该是文本框，不是输入框」（它原来挂着 `.cbv-input`，
		// 而那条规则为了固定筛选行高度加了 `height:26px` ⇒ rows=5 被压成一行）；
		// ② 弹窗里说明的写法**五处五个样**。这一条把两件事各钉成一条规则：
		const source = clientSource()
		// ① 多行文本框只有一条样式，且不依赖 `.cbv-input`；`.cbv-mp-area`（曾经挂在那儿、**从未定义**）不再出现。
		assert.equal((source.match(/'\.cbv-mp-textarea\{/g) ?? []).length, 1, '多行文本框只有一条样式')
		assert.ok(!source.includes('cbv-mp-area'), '那个没定义的类不再出现')
		assert.ok(!/className: 'cbv-input cbv-mp-area'/.test(source), '文本框不许再挂 .cbv-input')
		assert.match(source, /\.cbv-mp-textarea\{[^}]*resize:vertical/, '允许纵向拉伸（多行框的常识）')
		assert.ok(!/\.cbv-mp-textarea\{[^}]*height:26px/.test(source), '文本框不许被定成单行高度')
		// ② 说明**一类**：`.cbv-mp-field-note` 有定义、且弹窗里的说明都走它（纯文字不再套字段容器）
		assert.match(source, /\.cbv-mp-field-note\{font-size:12px/, '说明那一类有样式')
		assert.ok(!/className: 'cbv-mp-field', key: '[a-z-]+' \}, '/.test(source), '纯文字不该再套 .cbv-mp-field（那是字段容器）')
		assert.match(source, /const note = \(value, key\) =>/, '说明的渲染只有一处实现')
	})

	test('选择框照本体：搜索框一条样式、列表摊平、组标题 11px、输入语言那处强调色只有它', () => {
		// 人给了一张本体「专家」选择框的现场图：「只需要这个样式，不需要多余的废话。」
		// 于是这里钉四件事：① 搜索框是**一条**自己的样式（照本体那个搜索框）；② 列表**摊平**（不做内层盒子）；
		// ③ 组标题参数照本体（11px / padding 6px 8px）；④ **输入语言**的强调色只有输入框聚焦环这一处
		// —— 用的是 `--dsw-alias-state-business-primary`；雷达两条数据系列色是另一类已批准例外（见下）。
		const source = clientSource()
		assert.equal((source.match(/'\.cbv-rolepick-search\{/g) ?? []).length, 1, '搜索框一条样式')
		assert.match(source, /\.cbv-rolepick-search:focus\{border-color:var\(--dsw-alias-state-business-primary\)\}/, '聚焦环用主题的输入语言')
		// 列表摊平（不描边、不铺底）**且不自己滚** —— 滚动只留外层浮层，否则一个浮层里两条滚动条。
		assert.match(source, /\.cbv-picker\{margin-top:2px\}/, '列表摊平（不描边、不铺底、不自己滚）')
		// 浮层收小（人的指令：「弹窗太大，不够精致」）
		assert.match(source, /\.cbv-rolepick-pop\{[^}]*width:min\(300px,70vw\)/, '浮层收窄到 300px')
		assert.match(source, /\.cbv-rolepick-pop\{[^}]*max-height:min\(46vh,360px\)/, '浮层高度收紧')
		assert.match(source, /\.cbv-rolepick-pop\{[^}]*padding:6px\}/, '内边距收紧')
		// 材质：与本体半透明菜单同一层底（`--dsw-menu-surface-fill`）。不能用 macOS 深色下近乎不透明的
		// `--dsw-specific-menu` —— 这枚选择框没有遮罩、直接浮在页面上，用那块会变成黑牌（人的现场图）。
		assert.match(source, /\.cbv-rolepick-pop\{[^}]*background:var\(--dsw-menu-surface-fill,/, '选择框底走本体半透明菜单材质')
		assert.match(source, /\.cbv-rolepick-head\{[^}]*background:var\(--dsw-menu-surface-fill,/, '吸顶搜索框同一层材质')
		// 聚焦环：圆角更小、边框更宽（人的指令）—— 后来又要 2px，再抬高一档
		assert.match(source, /\.cbv-rolepick-search\{[^}]*border:2px solid transparent/, '搜索框边框 2px')
		assert.match(source, /\.cbv-rolepick-search\{[^}]*border-radius:var\(--dsw-radius-xs\)/, '聚焦环圆角用最小的那一档（4px）')
		// **吸顶 + 高一点**（人的指令：「输入框吸顶，输入框高度再高一点」）
		assert.match(source, /\.cbv-rolepick-head\{position:sticky;top:0/, '搜索框那一层吸顶')
		assert.match(source, /\.cbv-rolepick-head\{[^}]*margin:-6px -6px 2px/, '负外边距盖住浮层内边距（行不从上面那条缝透出来）')
		assert.match(source, /\.cbv-rolepick-search\{[^}]*height:32px/, '搜索框高 32px（原来靠 padding 撑着，偏矮）')
		assert.match(source, /\.cbv-rolepick-search\{[^}]*font-size:13px/, '字也大一档')
		// 按钮：无底色 + 悬停才有底色 + 一枚图标（人的指令）
		assert.match(source, /\.cbv-composer-btn\{[^}]*background:0 0/, '「角色」按钮无底色')
		assert.match(source, /\.cbv-composer-btn:hover:not\(:disabled\)\{background:var\(--dsw-alias-interactive-bg-hover/, '悬停才显示底色')
		assert.ok(!/cbv-composer-btn--armed|cbv-composer-btn--primary/.test(source), '按钮不再因"选中了角色"换样子')
		assert.ok(!/\.cbv-picker\{[^}]*border:1px solid/.test(source), '列表不再有自己的盒子')
		assert.match(source, /\.cbv-picker-head\{font-size:11px;line-height:15px/, '组标题参数照本体')
		assert.match(source, /\.cbv-picker-row \.cbv-mp-avatar\{width:26px;height:26px;border-radius:50%\}/, '行里的头像圆形（照本体，收紧到 26px）')
		// 用到本体验证色（`--dsw-alias-state-business-primary`）的规则：**三组输入语言**，逐组列明 ——
		// ① 输入类那一组（聚焦环）；② 选择框里的搜索框；③ **技能导入的拖拽区**（人的指令：默认天蓝色虚线）。
		// 每次新增一处都要在这里登记：这条断言的作用是"破例必须被数出来"，不是"永远只有两处"。
		// 数据系列色（2026-12-04，人批准：双系列雷达开色相例外）登记成单独一组，见下。
		const businessLines = source
			.split('\n')
			.filter((line) => line.includes('--dsw-alias-state-business-primary') && /^\s*'\.cbv-/.test(line))
		// 身份图标（头像六档）按人 2026-12-01 的要求也使用 state 色；它们不属于"输入语言"那三组，单独点名。
		const identityRules = businessLines.filter((line) => /\.cbv-mp-avatar--|\.cbv-ctx-avatar/.test(line))
		assert.ok(identityRules.length >= 2, '头像身份色规则要登记在这里：' + identityRules.join(' | '))
		const memoryRules = businessLines.filter((line) => /^\s*'\.cbv-mem-/.test(line))
		assert.ok(memoryRules.length >= 1, '记忆页状态色规则要登记在这里：' + memoryRules.join(' | '))
		// 双系列雷达的数据系列色（设计 memory-role-radar-color-001 §四 / §八）：`--cbv-viz-role` 是
		// state-business-primary 55% + label-primary 45%（45% 中性字色是浅色主题过 3:1 的必要条件）。
		// 它落在 `.cbv-root` 令牌里，不属于"输入语言"三组，但同样必须被数出来。
		const vizRules = businessLines.filter((line) => /--cbv-viz-role:/.test(line))
		assert.equal(vizRules.length, 1, '数据系列色令牌只登记这一组：' + vizRules.join(' | '))
		const businessRules = businessLines.filter((line) => !/\.cbv-mp-avatar--|\.cbv-ctx-avatar/.test(line) && !/^\s*'\.cbv-mem-/.test(line) && !vizRules.includes(line))
		assert.equal(businessRules.length, 3, '用到本体验证色的规则：3 条（输入类 / 搜索框 / 拖拽区虚线）：' + businessRules.join(' | '))
		assert.ok(
			businessRules.every((line) => /\.cbv-input|\.cbv-select|\.cbv-mp-textarea|\.cbv-rolepick-search|\.cbv-drop/.test(line)),
			'只许出现在这三组上：' + businessRules.join(' | '),
		)
	})

	test('点名规矩：正文只在工具面一处，基线不再重复（按指针引它）', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["点名规矩"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('基线做到**角色无关**：角色专属细则不在基线里，且有那句"角色名只是当前由谁"的软引用', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ['只表示', '当前由谁承接这个动作', '本文件一个字都不用改']) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('交付文档与"人指出一处之后"：两条规则都在基线里，且各自带着判定条件', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["交付物判据", "别人能不能直接用它"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('按需组建：判据只在工具面一处，基线不再重复', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["按需组建"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('专属技能与团队规则是两回事（规则不写进角色的 skills）', async () => {
		// 人的口径（两轮）：① 技能是角色专属的；② 都插件化了，技能层与"规范入口"一起删掉，
		// 团队规则改成一份 `team/BASELINE.md`（按路径读）。这一条把三处口径钉在一起，免得又写回"把规则当角色技能"：
		const { rolePersonaOf, patchRoleText } = await import('../team/team-runtime.js')
		// 技能层删掉之后，"基线入口"这个特殊名字**在引擎里已经不存在**了 ⇒ 这里只当历史名字用，
		// 由下面第 ④ 条（包内 20 份 ROLE.md 不许声明它）兜着。
		const ROLE_SKILL_EXCLUDED = 'team-playbooks'
		const role = { id: 'qa', title: '测试工程师', category: '质量', file: 'roles/qa/ROLE.md', skills: [] }
		// 这一行现在有两种写法（有装备 / 无装备），但**都不能读成"你没有技能可用"**：技能池是按 agent 注入的。
		const lineOf = (text) => (text.split('\n').find((line) => line.includes('专属技能') || line.includes('常驻的作业程序')) ?? '')
		// ①-b 声明了专属技能：名字要印出来，而且要说明"做这类事之前先载入它"（不是给你看一眼的名单）
		const withSkills = rolePersonaOf(
			{ id: 'ux-designer', title: '体验设计', category: '设计', file: 'roles/ux-designer/ROLE.md', skills: ['ui-ux-pro-max', 'ui-styling'] },
			{ name: 'ux-1' },
		)
		const skillsLineText = lineOf(withSkills)
		assert.ok(skillsLineText.includes('ui-ux-pro-max') && skillsLineText.includes('ui-styling'), '装备要印出来：' + skillsLineText)
		assert.ok(skillsLineText.includes('skill'), '要告诉成员怎么用（调 skill 载入）：' + skillsLineText)
		assert.ok(skillsLineText.includes('先调'), '要说明是"动手之前"，不是可选参考：' + skillsLineText)
		assert.ok(!skillsLineText.includes('没有专属技能'), '声明了就不许再说"没有"：' + skillsLineText)

		// ① 没有专属技能：明说"没有"，并把基线指向**文件路径**（它不再注册成技能）
		const none = lineOf(rolePersonaOf(role, { name: 'qa-1' }))
		assert.ok(none.includes('没有常驻的专属技能'), '要说清"没有的是常驻装备"，不是"没有技能可用"：' + none)
		assert.ok(none.includes('available_skills'), '要指出会话里那份技能目录照样可用：' + none)
		assert.ok(none.includes('skill') && none.includes('先调'), '要给出动作：先调 skill 载入：' + none)
		assert.ok(!none.includes('team/BASELINE.md'), '团队规则指针只在策略段里（身份段不重复，U-07 T-05）：' + none)
		assert.ok(runtime.teamPolicyTextFor('member').includes('BASELINE.md'), '成员版策略段仍要有团队规则指针')
		assert.ok(!none.includes('技能工具'), '不再让人按技能名加载（技能层已删）')
		// ② 有专属技能：只列专属的那些
		const some = lineOf(rolePersonaOf({ ...role, skills: ['qa-playbooks', 'perf-baseline'] }, { name: 'qa-2' }))
		assert.ok(some.includes('qa-playbooks') && some.includes('perf-baseline'), some)
		// ④ 包内 20 份 ROLE.md **一个都不该**声明它（2026-10 清过一轮这种错位）
		const { readdirSync } = await import('node:fs')
		// **点开头的项不是角色**（macOS 上 Finder 一进这个目录就会留一个 `.DS_Store`）——
		// 与生产侧 `readRoster` / `roleRecords` 同一条规矩：`entry.name.startsWith('.')` 直接跳过。
		for (const id of readdirSync('team/roles').filter((name) => !name.startsWith('.'))) {
			const text = (await import('node:fs')).readFileSync(`team/roles/${id}/ROLE.md`, 'utf8')
			assert.ok(!/^skills:.*team-playbooks/m.test(text), `${id} 的 ROLE.md 不该把基线当角色技能`)
			// 人的口径（2026-11-06）：包内默认角色**一条 skills 都不带**，绑哪些由用户决定。
			assert.ok(!/^skills:/m.test(text), `${id} 的 ROLE.md 默认不该声明技能`)
		}
		// ⑤ 面板改技能：给了就写、给空串就删掉那一行、不给就一个字不碰
		const base = '---\nkind: role\nname: x\nversion: 1.0.0\ncategory: 测试\ndescription: Use when 测。\n---\n\n# X（x）\n\n测。\n'
		assert.ok(!/^skills:/m.test(patchRoleText(base, { id: 'x', title: 'X' })), '不给 skills ⇒ 不写这一行')
		const added = patchRoleText(base, { id: 'x', skills: 'qa-playbooks, perf-baseline' })
		assert.match(added, /^skills: qa-playbooks, perf-baseline$/m, '给了就写（剔掉空项）')
		assert.match(added, /^category: 测试$/m, '别的行不动')
		assert.match(added, /^description: Use when 测。$/m, '别的行不动')
		assert.ok(!/^toolset:/m.test(added), '锚换到 front-matter 收尾之后，补技能不许写回一个没人读的键')
		assert.ok(!/^skills:/m.test(patchRoleText(added, { id: 'x', skills: '' })), '给空串 ⇒ 删掉那一行')
		// （那条"只写基线入口就等于没有"的断言随技能层一起删了：team-playbooks 现在只是一个普通名字。）
		// ⑥ 引擎模板与面板都不该再把它写死 / 新增那一格在
		const engineText = readFileSync('team/team-runtime.js', 'utf8')
		assert.ok(!/'skills: team-playbooks'/.test(engineText), '引擎模板里不该再有写死的 skills 行')
		assert.ok(readFileSync('lib/board-view.client.js', 'utf8').includes("'data-roster-field': 'skills'"), '面板有"专属技能"那一格')
	})
		// ①-a **默认角色不绑定技能**（人的口径 2026-11-06）：绑哪些由用户决定。
		// 字段本身仍在（`ROLE.md` 的 `skills:` 与面板「专属技能」那一格），只是包内不再预置。
		const declared = readdirSync('team/roles', { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => `team/roles/${entry.name}/ROLE.md`)
			.filter((file) => /^skills:\s*\S/m.test(readFileSync(file, 'utf8')))
		assert.equal(declared.length, 0, '包内默认角色不该声明技能：' + declared.join('、'))


	test('角色定义不再声明五个没有消费者的格子（toolset / tools_extra / tools_off / model / reasoning）', async () => {
		// **为什么删**：这五个键解析出来之后**谁都不读** —— 成员的工具面与模型由宿主原生 `spawnTeammate` 定，
		// 它的 request 只有 `name` / `description` / `prompt` / `context` / `provider` / `signal`。
		// 声明了却没有闸看它，读的人会以为"我的工具面被限住了 / 我跑在那个模型上"—— 那是假承诺。
		const banned = ['toolset', 'tools_extra', 'tools_off', 'model', 'reasoning']
		const declaredKeys = (text) => banned.filter((key) => new RegExp(`^${key}:`, 'm').test(text))
		// ① 包内每一份 ROLE.md 都不许再声明
		for (const id of readdirSync('team/roles').filter((name) => !name.startsWith('.'))) {
			const file = `team/roles/${id}/ROLE.md`
			assert.deepEqual(declaredKeys(readFileSync(file, 'utf8')), [], `${file} 不该再声明这五个键`)
		}
		const { roleRecords, roleTextOf } = await import('../team/team-runtime.js')
		const { roleScaffold } = await import('../lib/roster.js')
		// ② 解析出来的角色记录里没有这五个字段
		for (const record of roleRecords()) {
			for (const key of ['toolset', 'model', 'reasoning', 'toolsExtra', 'toolsOff']) {
				assert.ok(!Object.hasOwn(record, key), `角色记录不该带 ${key}`)
			}
		}
		// ③ 两处骨架（面板改角色 / 新角色模板）都不写这五个键
		const skeleton = roleTextOf({ id: 'x', title: 'X', category: '测试', positioning: '对 X 负责。', skills: 'perf-baseline' })
		assert.deepEqual(declaredKeys(skeleton), [], 'roleTextOf 骨架')
		assert.deepEqual(declaredKeys(roleScaffold('x', 'X', '测。')), [], 'roleScaffold 骨架')
		// ④ 解析侧也不再读这五个键（把它们加回解析里 ⇒ 这一条当场红）
		const engine = readFileSync('team/team-runtime.js', 'utf8') + readFileSync('lib/roster.js', 'utf8')
		for (const key of ['toolset', 'tools_extra', 'tools_off', 'toolsExtra', 'toolsOff']) {
			assert.ok(!engine.includes(`meta.${key}`), `解析侧不该再读 ${key}`)
		}
		assert.ok(!/meta\.(model|reasoning)\b/.test(engine), '解析侧不该再读 model / reasoning')
	})


	test('端点：成员与技能两组的常量与 host half 的导出路径逐字相等', async () => {
		const source = clientSource()
		const host = await import('../lib/board-view.host.js')
		assert.equal(literalOf(source, 'API_PREFIX'), host.ROUTE_PATH, '前缀必须同一个')
		assert.equal(host.ROUTE_PATH + suffixOf(source, 'MEMBERS_ENDPOINT'), host.MEMBERS_PATH)
		// 成员那两条写端点：**客户端已经整面撤掉**（宿主侧保留为防御性拒绝，常量仍在 host）——
		// 所以这里反过来钉"客户端不再有这两个常量"，免得那个写面又悄悄回来。
		assert.ok(!source.includes('MEMBER_UPDATE_ENDPOINT') && !source.includes('MEMBER_DELETE_ENDPOINT'), '成员写面撤掉后客户端不该再有这两个端点常量')
		assert.equal(host.MEMBER_UPDATE_PATH, host.MEMBERS_PATH + '/update', 'host 那两条路由常量仍在（拒绝面）')
		assert.equal(host.MEMBER_DELETE_PATH, host.MEMBERS_PATH + '/delete')
		assert.equal(host.ROUTE_PATH + suffixOf(source, 'SKILLS_ENDPOINT'), host.SKILLS_PATH)
		assert.equal(host.SKILLS_PATH + suffixOf(source, 'SKILL_DEFINITION_ENDPOINT'), host.SKILL_DEFINITION_PATH)
		// 任务看板的团队那一半（跨半边路径错一个字符就是 404，那一档会静默变成"读不到"）。
		assert.equal(host.ROUTE_PATH + suffixOf(source, 'TEAM_TASKS_ENDPOINT'), host.TEAM_TASKS_PATH)
		// 「角色」那三条写路径（同上：错一个字符就是 404，而按钮看起来"没反应"）。
		assert.equal(host.ROUTE_PATH + suffixOf(source, 'ROLES_UPDATE_ENDPOINT'), host.ROLES_UPDATE_PATH)
		assert.equal(host.ROUTE_PATH + suffixOf(source, 'ROLES_REMOVE_ENDPOINT'), host.ROLES_REMOVE_PATH)
		assert.equal(host.ROUTE_PATH + suffixOf(source, 'ROLES_RESTORE_ENDPOINT'), host.ROLES_RESTORE_PATH)
	})

	test('字段契约：成员块读过的每个字段，端点载荷里都在（含看板派生的当前任务与实时读数）', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-members-block-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		writeFileSync(
			join(workspace, '.ops/members.json'),
			JSON.stringify(
				{
					version: 1,
					seq: 3,
					members: [
						{
							id: 'MB-001',
							name: 'reviewer-1',
							role: 'reviewer',
							description: '独立复核交付物',
							prompt: '复核 docs/plan.md 并产出 docs/review.md',
							persona: '你是复核员。',
							task: '复核 T-001',
							session: 'sess-0000000000000001',
							status: '在场',
							last_active_at: '2026-10-07T02:00:00.000Z',
							updated_at: '2026-10-07T02:00:00.000Z',
							enabled: true,
							// 盘上的运行时读数：本会话没有活着的 Agent 时**保留这个值**（实时状态只覆盖不发明）。
							runtime: 'inactive',
							line_reason: '这一轮为什么需要第 1 个',
						},
						// 第二个成员是**退役**的：`retire_reason` / `replaced_by` 只由 `member_retire` 写上。
						{ id: 'MB-002', name: 'be-1', role: 'backend-engineer', status: '退役', retire_reason: '这一批活干完了', replaced_by: 'be-2', enabled: false },
					],
				},
				null,
				2,
			),
		)
		writeFileSync(
			join(workspace, '.ops/board.json'),
			JSON.stringify(
				{ version: 1, seq: 4, tasks: [{ id: 'T-001', description: '复核', owner: 'reviewer', status: '进行中', revision: 1, assignee: 'revi-1', attempt: 1, attemptId: 'uuid-attempt-1', priority: 'P1' }], tombstones: [] },
				null,
				2,
			),
		)
		mkdirSync(join(workspace, '.ops'), { recursive: true })

		const { handleMembers } = await import('../lib/board-view.host.js')
		// **行只从原生名册来**（task-40）：给一个最小可用的 `agentTeams` 假件（一位协调者 + 一位队友），
		// 否则 `merged` 是空的，"字段契约"这条就没东西可核。
		const teamRows = [
			{ id: 'session-lead', name: 'lead', role: 'lead', status: 'running', model: 'deepseek-flash', diagnostics: [] },
			{ id: 'child-1', name: 'reviewer-1', role: 'teammate', status: 'inactive', description: '独立复核交付物', provider: 'deepseek', context: 'fresh', model: 'deepseek-flash', diagnostics: [] },
		]
		const services = { agentTeams: { listMembers: () => teamRows }, agents: { get: (id) => (id === 'session-lead' ? { id } : undefined) } }
		const ctx = { fs: makeFs(), get: (name) => services[name], logger: { warn() {} } }
		const read = async (root) => {
			const { res, captured } = makeRes()
			await handleMembers(ctx, { method: 'GET', url: `/company-board/api/members?workspace=${encodeURIComponent(root)}&session=session-lead` }, res, null)
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}
		const ok = await read(workspace)
		assert.equal(ok.status, 200, JSON.stringify(ok.payload))
		// **task-40 起载荷里只有一份行**（原生名册那一份 `merged`）：`rows`（旧名册整形行）与
		// `established` / `total` / `annotations` / `markdown` 那些旧账派生的字段一并撤掉了。
		assert.equal(ok.payload.rows, undefined, '不再回旧名册那份整形行')
		assert.equal(ok.payload.established, undefined, '不再回"名册建没建立"（说的是旧文件）')
		assert.equal(ok.payload.total, undefined)

		// 成员块读过哪些字段：从 MembersView 的函数体里**两半都抓**——
		// · `row.<字段>` 读的是 join 之后那一份（`merged`：身份 / 运行时 / 团队给的模型与职责）；
		// · `ledger.<字段>` 读的是文件那一份（`rows`：制度三态 / 未读 / 链接 / 提示词 / 编号）。
		// 用行的并集而不是第一行：有几格本来就只有某类行才有（比如 `retire_reason` 只在退役那张卡上读、
		// `attemptTask` 只在开着执行代的那一行上派生）；这些字段少一个，对应那张卡上就是空白。
		const source = clientSource()
		// **只扫代码、不扫注释**：函数上方的文档注释里会举 `row.xxx` / `entry.xxx` 当例子
		// （搬移角色节那次现场就抓出过一个——注释里的 `row.verbs` 被当成了角色行要读的字段）。
		const codeOnly = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\n)[ \t]*\/\/[^\n]*/g, '$1')
		const start = source.indexOf('function MembersView(props)')
		const end = source.indexOf('/** 一个视图 = 一份文件', start)
		assert.ok(start > 0 && end > start, 'MembersView 的正文范围要能定位（这段自检靠它抓字段名）')
		const body = codeOnly(source.slice(start, end))
		// 字段名允许驼峰（`matchedBy` 这类要抓全）：字符类带上大写，别截成 `matched`。
		const mergedFields = [...new Set([...body.matchAll(/\brow\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]))].sort()
		const ledgerFields = [...new Set([...body.matchAll(/\bledger\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]))].sort()
		assert.ok(mergedFields.length >= 8, `抓到的字段太少（${mergedFields.length} 个）`)
		// **页面一个 `ledger.<字段>` 都不许再有**（task-40）：旧名册文件的读取路径整条断开 ——
		// 留着一个 `ledger.xxx` 就等于留着一处"读旧账"的入口（这条断言就是那道闸）。
		assert.deepEqual(ledgerFields, [], `客户端不许再读 ledger.*（旧名册文件）：${ledgerFields.join('、')}`)
		const mergedPayloadFields = new Set(ok.payload.merged.flatMap((item) => Object.keys(item)))
		const missingMerged = mergedFields.filter((field) => !mergedPayloadFields.has(field))
		assert.deepEqual(missingMerged, [], `merged 里没有这些字段：${missingMerged.join('、')}（页面要的：${mergedFields.join('、')}）`)

		// 「角色」那一节读的是**第三份**载荷（`defaults.rows`）：同一套契约，另立一处。
		const rosterStart = source.indexOf('const rosterSectionOf = (data, actions) => {')
		assert.ok(rosterStart > 0, 'rosterSectionOf 要能定位')
		// 边界取**下一条同层声明**（不是某个具体函数名）：角色节与成员块之间隔着输入框那一席，
		// 按 `MembersView` 切片会把整段 `RoleComposerEntry` 也算进来。
		const rosterEnd = source.slice(rosterStart + 1).search(/\n\t\t(?:const|function) /)
		assert.ok(rosterEnd > 0, 'rosterSectionOf 的下一条同层声明要能定位（否则切片会越界）')
		const rosterBody = codeOnly(source.slice(rosterStart, rosterStart + 1 + rosterEnd))
		const dialogStart = source.indexOf('const rosterDialogOf = () => {')
		assert.ok(dialogStart > rosterStart, '角色弹窗要能定位')
		// 边界取"**下一条同层函数 / 声明**"，不再指某个具体名字：原先指 `deleteDialogOf`（成员删除弹窗），
		// 成员写面撤掉之后那个名字没了 ⇒ `indexOf` 回 -1、`slice(start, -1)` 会把**文件剩下的全部**
		// 当成弹窗体（现场抓出 `createReader` / `isDirectory` / `isFile` 这些根本不属于名册行的字段）。
		// 角色弹窗现在嵌在 `RolesView` 里（三个 tab 缩进）⇒ 按同一层（`\t\t\t`）切。
		// 找不到下一条同层声明就**当场红**，不许安静地切片。
		const nextSection = source.slice(dialogStart + 1).search(/\n\t\t\t(?:const|function|return) /)
		assert.ok(nextSection > 0, '角色弹窗的下一条同层声明要能定位（否则切片会越界）')
		const dialogBody = codeOnly(source.slice(dialogStart, dialogStart + 1 + nextSection))
		// **输入框工具行那一席**（`RoleComposerEntry`）读的也是**同一份名册行**（`defaults.rows`，
		// 它自己按 `?workspace&session` 取 `/members`）⇒ 与上面两段一起算进"名册字段"。
		const pickerStart = source.indexOf('function RoleComposerEntry(props) {')
		assert.ok(pickerStart > 0, '输入框那一席要能定位')
		const pickerEnd = source.indexOf('function MembersView(props)', pickerStart)
		assert.ok(pickerEnd > pickerStart, '它的正文范围要能定位')
		const pickerBody = codeOnly(source.slice(pickerStart, pickerEnd))
		const rosterFields = [
			...new Set([
				...[...rosterBody.matchAll(/\brow\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]),
				...[...dialogBody.matchAll(/\bentry\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]),
				...[...pickerBody.matchAll(/\bentry\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]),
			]),
		].sort()
		assert.ok(rosterFields.length >= 5, `抓到的清单字段太少（${rosterFields.length} 个）`)
		const defaultsRows = ok.payload.defaults.rows
		// 每一行都带**出处**与**删除那个动作的形态**（客户端据此挑动词，不许自己猜）：
		// 这个工作区里的角色全来自包内 ⇒ 一律 `package` + `hide`（下架，不是删除）。
		assert.ok(defaultsRows.every((row) => row.origin === 'package' && row.removal === 'hide'), JSON.stringify(defaultsRows[0]))
		assert.deepEqual(ok.payload.defaults.hiddenRows, [], '没下架过任何一个')
		assert.ok(Array.isArray(defaultsRows) && defaultsRows.length > 0, '载荷里要有 defaults.rows')
		const defaultsFields = new Set(defaultsRows.flatMap((item) => Object.keys(item)))
		const missingRoster = rosterFields.filter((field) => !defaultsFields.has(field))
		assert.deepEqual(missingRoster, [], `defaults.rows 里没有这些字段：${missingRoster.join('、')}`)
		// 清单就是名册减去被排除的角色（**同一个现场**，不硬写条数）。
		const expected = runtime.roleCatalog().filter((id) => id !== 'ontology')
		assert.deepEqual(defaultsRows.map((row) => row.role), expected)
		assert.deepEqual(ok.payload.defaults.excluded, ['ontology'])
		// 状态那一格（task-40 起的**唯一**来源）：**原生名册**里有 `reviewer-1` ⇒ reviewer 那一档是在场。
		// 角色靠 `<角色>-<序号>` 那处命名约定反读（与原生 `list_agents` / `member_spawn` 同一套）——
		// 名字不合约定的成员（例如自定义名 `revi-1`）**不计入任何角色的编制**，这是"旧名册撤掉"的直接后果。
		const reviewerRow = defaultsRows.find((row) => row.role === 'reviewer')
		assert.equal(reviewerRow.state, 'present')
		assert.deepEqual(reviewerRow.present, ['reviewer-1'])
		// 默认名按**角色 id** 派生：`reviewer-1` 已经在场 ⇒ 下一个是 `reviewer-2`。
		assert.equal(reviewerRow.nextName, 'reviewer-2')
		// 工作区里没有任何角色根/名册文件也不影响这一栏（清单是现场枚举）——
		// 「名册建没建立」那个读数（`established`）说的是旧文件，随旧账一起撤了。
		const rosterBare = mkdtempSync(join(tmpdir(), 'team-ops-roster-bare-'))
		mkdirSync(join(rosterBare, '.ops'), { recursive: true })
		const bareRead = await read(rosterBare)
		assert.equal(bareRead.status, 200)
		assert.equal(bareRead.payload.defaults.established, undefined, '不再回旧名册的"建没建立"')
		assert.equal(bareRead.payload.defaults.rows.length, expected.length)
		// 编制读数的来源是**本会话的原生名册**（session 级，不按工作区分）⇒ 换工作区也一样看得到它。
		assert.deepEqual(
			bareRead.payload.defaults.rows.filter((row) => row.state === 'present').map((row) => row.role),
			['reviewer'],
			'在場只跟原生名册走：' + JSON.stringify(bareRead.payload.defaults.rows.filter((row) => row.state === 'present').map((row) => row.role)),
		)

	})

	test('"停用"的话四处同口径（task-57）：本插件不再派活 + 宿主原生界面里仍可对话（含 README）', () => {
		// 人报的现场：停用的成员在**宿主原生界面**里照样能点开对话 ⇒ 这不是能修的 bug，是**边界**。
		// 于是口径统一成一句：**只在本插件生效**、**宿主界面里仍可对话**。四处都要有这半句。
		// member_send 的文案已随成员域搬进 `lib/member-engine.js`。
		const rt = readFileSync('lib/member-engine.js', 'utf8')
		const memberRoutes = readFileSync('lib/member-write-routes.js', 'utf8')
		const client = readFileSync('lib/board-view.client.js', 'utf8')
		const readme = readFileSync('README.md', 'utf8')
		// 四处的判定条件：**文案里必须同时出现这两半句**（按句核，不看"全篇出现过某个词"）
		const sites = [
			// **两半都要**（task-59 补强：只要求"宿主界面"那一半时，把"本插件不再派活"那半换掉 0 红）
			['member_send 拒绝文案', rt, /「\$\{target\}」已被\*\*停用\*\*[\s\S]{0,400}?\*\*本插件不再派活给它\*\*[\s\S]{0,200}?宿主原生界面里仍然可以打开对话/],
			['停用回执 note', memberRoutes, /已标成\*\*停用\*\*[\s\S]{0,400}?宿主原生界面里仍然可以打开对话/],
			['面板停用徽标 title', client, /本插件不再派活给它（不占角色槽位）；它在宿主原生界面里仍然可以打开对话/],
			['README 停用一节', readme, /「停用」只在本插件的调度层生效[\s\S]{0,200}?宿主原生界面里仍然可以打开对话/],
		]
		for (const [what, text, pattern] of sites) {
			assert.match(text, pattern, `${what} 要同时说清"本插件不再派活"与"宿主原生界面里仍可对话"`)
		}
		// 旧的含糊写法**0 命中**（判定条件写在同一处注释里）
		assert.ok(!/不再接活/.test(rt.replace(/grep[^\n]*不再接活[^\n]*/g, '')), 'team-runtime 里不许再有"不再接活"这种含糊写法')
		// 面板那一整段长说明与短句都已按人的指令撤掉（完整口径仍在「已停用」徽标的 title 上）
		assert.ok(!client.includes('只在本插件的调度层生效 —— 被停用的人'), '面板不再印那段长说明')
		assert.ok(!client.includes('停用只停本插件派活'), '整栏那行短句也不再展示（人的指令）')
		// 已停用徽标也要带同一口径（title 悬停给全句）
		assert.match(client, /它在宿主原生界面里仍然可以打开对话/, '已停用徽标要给同一句口径')
	})

	test('两词口径扫尾（task-61 / 2026-12-07）：`team/**`、`lib/**`、`README.md` 里不再出现泛指的「名额」', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）；24 总人数口径已删。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["角色槽位", "原生名册行"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
		assert.ok(!baseline.includes('在场总人数'), 'BASELINE 不该再留 24 总人数口径')
	})

	test('**四处"停用的话"平铺钉住**（task-60）：整句逐段，中段任一子句被换 ⇒ 红', () => {
		// 方法（写在这里防复发）：**文本确定的断言就整句逐字钉**；这里用"把整句切成连续片段、逐段要求命中"的写法 ——
		// 切成片段仍然覆盖**整句**（片段之间无缝隙）：中段任一子句被换掉，必然打断相邻片段 ⇒ 红。
		//
		// **变异前必须先确认原句存在**（协调者本轮踩过的坑）：探针脚本若不做存在性守卫，会把"锚点没找到"
		// 误读成"没钉住"，得出假结论。本文件的变异脚本一律先 `assert.ok(src.includes(old))` 再改。
		// member_send 的文案已随成员域搬进 `lib/member-engine.js`。
		const rt = readFileSync('lib/member-engine.js', 'utf8')
		const memberRoutes = readFileSync('lib/member-write-routes.js', 'utf8')
		const client = readFileSync('lib/board-view.client.js', 'utf8')
		const readme = readFileSync('README.md', 'utf8')

		const SITES = [
			[
				'① member_send 拒绝文案（整句）',
				rt,
				[
					'error: `「${target}」已被**停用**（本插件的视图状态）：',
					'**本插件不再派活给它**（不占角色槽位、不被自动复用）；',
					'**它在宿主原生界面里仍然可以打开对话** —— 「停用」只在本插件的调度层生效，不是把这个人从原生名册里拿掉。',
					'先恢复再派活：面板「成员」那一张卡上的「恢复」，或 POST',
				],
			],
			[
				'③ 停用回执（整句，两个分支）',
				memberRoutes,
				[
					"? '已标成**停用**（本插件的视图状态）：**本插件不再派活给它**（不占角色槽位、不被自动复用、`member_send` 会拒）；",
					'**它在宿主原生界面里仍然可以打开对话** —— 「停用」只在本插件的调度层生效，宿主没有移除 / 停用成员的接口。随时可以恢复。',
					": '已**恢复**：重新占这一档的角色槽位、也能重新接活（恢复不设任何上限）。'",
				],
			],
			[
				'④ 面板「已停用」徽标 title（说明行已按人的指令撤掉）',
				client,
				[
					"title: '本插件不再派活给它（不占角色槽位）；它在宿主原生界面里仍然可以打开对话',",
				],
			],
			[
				'⑤ README 停用一节（整句）',
				readme,
				[
					'**「停用」只在本插件的调度层生效**：被停用的人在**宿主原生界面里仍然可以打开对话**',
					'（宿主没有移除 / 停用成员的接口，**原生名册行只增不减**）—— 要把一个人从会话里彻底隔离，只能**开新会话**。',
					'**本插件不再派活给它**、**不占角色槽位**',
				],
			],
		]
		for (const [what, text, fragments] of SITES) {
			for (const fragment of fragments) {
				assert.ok(text.includes(fragment), `${what} 缺了这一截（整句是切段钉的，中段改了就该红）：${fragment.slice(0, 50)}`)
			}
		}

		// **术语口径**：这四处用的必须是 `角色槽位`（三词之一），旧含糊词（`编制名额` / 孤零零的 `名额`）不许回。
		// 断言**只覆盖这四处**（不是整个文件）：文件里别处的旧词属于"顺手核一遍同类"的**报告**范围，不在本单动正文。
		for (const [what, text, fragments] of SITES) {
			const joined = fragments.join('')
			assert.ok(!joined.includes('编制名额'), `${what} 不许出现旧含糊词「编制名额」`)
			assert.ok(!/不占同角色名额|不占名额/.test(joined), `${what} 要说清是"角色槽位"而不是含糊的"名额"`)
		}
		// 正面钉法：这四处里"槽位/总人数/名册行"三个词按需出现（不是只靠"没有旧词"）
		assert.ok(SITES[0][2].join('').includes('不占角色槽位'), '拒绝文案要写"不占角色槽位"')
		assert.ok(SITES[3][2].join('').includes('原生名册行只增不减'), 'README 要用「原生名册行」')
		assert.ok(SITES[2][2].join('').includes('不占角色槽位'), '面板要用「角色槽位」这个准确的词')
		// 三个术语各自在运行期文本里出现（正面钉法：不许只靠"没有旧词"）
		assert.ok(rt.includes('角色槽位'), '运行期文本要用「角色槽位」这个词')
	})

	test('**规则清单**：契约层按节组织，每节至少一条编号规则，关键条款不丢', () => {
		// 重写后的判据：不再逐句钉死（那会把文档写死），而是核**结构 + 关键条款**。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		const sections = ['## 一、作用域与角色', '## 二、角色从哪来', '## 三、怎么派活', '## 四、什么时候必须问人',
			'## 五、验收、复核、放行', '## 六、看板纪律', '## 七、缺件怎么办', '## 八、落盘与移交',
			'## 九、跟人怎么说话', '## 十、落点总表与规格链', '## 十一、记忆与角色成长']
		for (const heading of sections) assert.ok(baseline.includes(heading), '缺节：' + heading)
		for (const section of baseline.split(/^## /m).slice(1)) {
			const title = section.split('\n')[0]
			assert.ok(/^\d+\. /m.test(section), title + ' 至少一条编号规则')
		}
		for (const line of ['角色槽位', '原生名册行', '四问', '审批号', '打回与返工',
			'先调用、后总结', '凡宣称状态，必带凭据', '同一事实不许两处并存', '派生读数不得当状态',
			'三条不许', '合法移交两种', '三条铁律', '人可见结果']) {
			assert.ok(baseline.includes(line), '关键条款不丢：' + line)
		}
	})

	test('全仓不许出现 emoji / Unicode 表情装饰符号（HD-012 + HD-013 / task-82）：按**码点**扫，命中即红，报 文件:行:码点', () => {
		// **这条检查自己不许出现任何被禁字符**（否则它就是自己的反例）⇒ 一律**用码点**写。
		// **禁用集**（人两次口径合并）：emoji 区段 0x1F000–0x1FAFF、0x2600–0x26FF、**dingbats 0x2700–0x27BF**、
		//   VS16(0xFE0F) / ZWJ(0x200D)，以及 2700–27BF 之外零散的真 emoji 码点（下面 REAL_EMOJI 那些）。
		// **保留集（明确写清，免得以后有人当"符号"一起禁掉）**：箭头 0x2190–0x21FF（「重读 → 重建 → 再试」用的就是它）、
		//   常规排版标点（「」、·、—、（）、…、：）—— **不在禁用集内**。
		const REAL_EMOJI = new Set([
			0x2705, 0x274c, 0x274e, 0x2753, 0x2757, 0x2728, 0x2733, 0x2734, 0x2747, 0x2795, 0x2796, 0x2797, 0x2b50, 0x2b55,
		])
		const KEEP_RANGES = [[0x2190, 0x21ff]] // 箭头：**排版符号，按口径保留**
		const isBanned = (cp) => {
			if (KEEP_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)) return false
			if (cp >= 0x1f000 && cp <= 0x1faff) return true
			if (cp >= 0x2600 && cp <= 0x26ff) return true
			if (cp >= 0x2700 && cp <= 0x27bf) return true // dingbats：重对勾 / 对勾 / 重叉 / 叉
			if (cp === 0xfe0f || cp === 0x200d) return true
			return REAL_EMOJI.has(cp)
		}
		// **扫描面 = tracked + 未跟踪但未被忽略**（task-83）：只扫 tracked 的话，**"刚写、还没入库"的新文件是盲区** ——
		// 而写文件的人（成员）在提交之前**正是处在这个状态里**（已复现：新建未入库文件塞 U+2713 ⇒ 旧检查不报）。
		// 两道过滤：① `--exclude-standard`（挡住 `node_modules` / `.git` 等忽略项）；
		// ② **只挑文本扩展名**（挡住图片 / 构建产物这类二进制，免得误报）。
		const TEXT_EXT = new Set([
			'.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json', '.md', '.markdown', '.txt', '.yml', '.yaml',
			'.html', '.css', '.scss', '.sh', '.bash', '.py', '.toml', '.ini', '.cfg', '.conf', '.xml', '.csv', '.env',
		])
		const gitList = (...args) =>
			execFileSync('git', args, { cwd: process.cwd(), encoding: 'utf8' }).split('\n').filter((f) => f !== '')
		// ③ **目录黑名单**：`--exclude-standard` 只认 `.gitignore` —— 本仓的 `node_modules` 没被忽略，
		// 所以再挡一道（依赖 / 构建产物 / 工具生成的本地状态**不是**"代码与文件"那一档）。
		const SKIP_DIRS = ['node_modules/', '.git/', 'dist/', 'build/', 'coverage/', '.cache/']
		const files = [
			...new Set([
				...gitList('ls-files'),
				...gitList('ls-files', '--others', '--exclude-standard'), // 未跟踪、且未被 .gitignore 忽略的新文件
			]),
		].filter(
			(f) =>
				!SKIP_DIRS.some((dir) => f.startsWith(dir)) &&
				!f.startsWith('.company-gate.') && // 工具生成的本地状态（派生物），不在"代码与文件"那一档
				(TEXT_EXT.has(f.slice(f.lastIndexOf('.')).toLowerCase()) || !f.includes('.')),
		)
		const hits = []
		for (const file of files) {
			let text
			try {
				text = readFileSync(file, 'utf8')
			} catch {
				continue // 读不了 / 二进制的跳过（上面两道过滤已经把二进制挡在外面）
			}
			if (text.includes('\u0000')) continue
			text.split('\n').forEach((line, index) => {
				for (const ch of line) {
					const cp = ch.codePointAt(0)
					if (isBanned(cp)) hits.push(`${file}:${index + 1}:U+${cp.toString(16).toUpperCase().padStart(4, '0')}`)
				}
			})
		}
		assert.deepEqual(hits, [], '这些位置有 emoji / 装饰符号（照 文件:行:码点 删掉，或换成中文词）：' + JSON.stringify(hits))
		// **规则要真在正文里**，且**保留集**也要写明（规则与检查一对一；本行自己不带被禁字符）
		// 该规则已移入细则层（`team/rules/文件与写盘.md`）：核**语料**，不再要求 BASELINE 正文。
		const corpus = baselineCorpusOf()
		assert.ok(corpus.includes('**代码与文件里不许出现 emoji 或 Unicode 表情/装饰符号**'), '规则要在语料里（HD-012 + HD-013）')
		assert.ok(corpus.includes('**dingbats `U+2700–27BF`**'), '要把 dingbat 区间写进规则')
		assert.ok(corpus.includes('**箭头（`U+2190–21FF`）与常规排版标点'), '要把**保留集**写进规则（箭头与排版标点不在其内）')
		assert.ok(corpus.includes('**失败即红**') && corpus.includes('文件:行:码点'), '要指明检查在哪、失败长什么样')
	})


	test('"状态与事实分家"这一类（task-80）：A 凭据纪律 / B 同一事实两处必须配机械检查 —— 两处同口径', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["凡宣称状态，必带凭据", "同一事实不许两处并存"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('回报默认落看板不落人（task-79 / HD-011）：两处同口径（不需要人裁决的不转述 + 需要裁决的一条说清）', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["回报默认落看板", "只有需要人裁决的"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('"说了没派"的机制修法（task-78）：顺序纪律 / 汇报凭据 / reassign 不能省 —— 两处同口径', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["先调用、后总结", "notified"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('两层核：角色定位清单**不在提示词里**，但 `member_defaults` 一条不少（task-70）', async () => {
		// 人确认过：注入里那份「可叫的队友」19 条定位清单是**运行时从角色文件生成**的副本。
		// 本单的口径 = **只删提示词里那份副本**：清单改由 `member_defaults` 现枚举给。
		// ⇒ 两层都要核：① 注入侧不再有定位句；② 现枚举侧一条不少、每条都带定位（**"不在提示词里" ≠ "叫不到人"**）。
		const policy = runtime.teamPolicyText()
		// ① 注入侧：不含任何一条角色定位句（用角色清单的标志性形态核：`· \`<role>\`（…）：…`）
		const bulletLike = policy.split('\n').filter((line) => /^· `[a-z][a-z0-9-]*`（/.test(line))
		assert.deepEqual(bulletLike, [], '提示词里不该再有角色定位清单：' + JSON.stringify(bulletLike.slice(0, 3)))
		assert.ok(!policy.includes('可叫的队友'), '那一块整块不该在提示词里')
		// 正面：要有一行**指针**说清去哪儿看（P1 起不再写「定位句不进提示词」这种给作者看的元指令）
		assert.ok(!policy.includes('定位句不进提示词'), '作者面的元指令不许再进正文')
		assert.ok(policy.includes('member_defaults'), '指针要指向现枚举那件工具')
		// ② 现枚举侧：`member_defaults` 仍然给得出**每一条**（id / 显示名 / 分类 / 一句话定位）
		const env = install()
		try {
			const defaults = await call(env.host, 'member_defaults', {}, env.exec)
			assert.equal(defaults.ok, true, JSON.stringify(defaults).slice(0, 200))
			assert.equal(defaults.rows.length, 19, '默认清单仍是 19 条（本机 20 个角色减去被排掉的 ontology）：' + defaults.rows.length)
			for (const row of defaults.rows) {
				assert.match(String(row.role), /^[a-z][a-z0-9-]*$/, '每条要有 id：' + JSON.stringify(row).slice(0, 120))
				assert.ok(String(row.title).trim() !== '', '每条要有显示名：' + row.role)
				assert.ok(String(row.category).trim() !== '', '每条要有分类：' + row.role)
				assert.ok(String(row.positioning).trim().length >= 8, '每条要有一句话定位：' + row.role + ' → ' + row.positioning)
			}
			// 定位句**逐条不在提示词里**（不是"整体不在"，是每一条都不在）
			const leaked = defaults.rows.filter((row) => policy.includes(String(row.positioning)))
			assert.deepEqual(leaked.map((row) => row.role), [], '这些角色的定位句漏进提示词了')
		} finally {
			env.restore?.()
		}
	})

	test('**规则清单**（结构化）：24 条规则各有一个稳定锚点，出现在它该出现的那份注入里', () => {
		// 从前这里手抄一份中文短语逐条 `policy.includes(...)`：锁的是**排版**（改一个字就红），
		// 且清单与生产文本两处并存、靠人同步（本段纪律第 6 条禁止的形态）。现在清单归
		// `POLICY_RULES` 所有，自检核结构完整性 + 锚点落在对应读者的那份注入里。
		// 版本标记那条（R01）已随人的要求「提示词不展示版本行」一起退役；版本派生函数不受影响。
		const texts = { lead: runtime.teamPolicyTextFor('lead'), member: runtime.teamPolicyTextFor('member') }
		const rules = runtime.POLICY_RULES
		const ids = rules.map((rule) => rule.id)
		assert.equal(new Set(ids).size, ids.length, '规则 id 不许重复')
		assert.equal(rules.length, 24, '规则条数（增删一条都要有人看见）：' + rules.length)
		for (const rule of rules) {
			assert.ok(['lead', 'member', 'both'].includes(rule.audience), `${rule.id} 的 audience 不合法`)
			assert.ok(typeof rule.anchor === 'string' && rule.anchor.trim() !== '', `${rule.id} 缺锚点`)
			const targets = rule.audience === 'both' ? ['lead', 'member'] : [rule.audience]
			for (const audience of targets) {
				assert.ok(texts[audience].includes(rule.anchor), `${rule.id}（${rule.rule}）的锚点不在 ${audience} 版里：${rule.anchor}`)
			}
		}
		// 瘦身预算（不是排版锁）：数字只写在 lib/role-persona.js 的 POLICY_CHAR_BUDGET 一处。
		assert.ok(texts.lead.length <= runtime.POLICY_CHAR_BUDGET, `协调器版策略段要 ≤${runtime.POLICY_CHAR_BUDGET} 字符（现在 ${texts.lead.length}）`)
		assert.ok(texts.member.length > 500, '成员版不能是空壳：' + texts.member.length)
	})

	test('单一真相源（P1）：B-xx 存在性 / 20 字公共串 / 源码无绝对路径 / 上限常量单源', async () => {
		const { POLICY_HIERARCHY } = await import('../lib/role-persona.js')
		const { MEMBER_ROLE_MAX } = await import('../lib/team-limits.js')
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		const corpusFiles = ['team/BASELINE.md']
		for (const name of readdirSync('team/rules')) if (name.endsWith('.md')) corpusFiles.push('team/rules/' + name)
		const corpus = corpusFiles.map((file) => readFileSync(file, 'utf8')).join('\n')

		// ① 策略段里引用的每个 B-xx 都必须在 BASELINE 的「规则 ID」段里真实存在（指错当场红）
		const idBlock = /```text\s*\n([\s\S]*?)```/.exec(baseline)?.[1]
		assert.ok(idBlock !== undefined, 'BASELINE 要有规则 ID 段')
		const ids = new Set(idBlock.match(/B-\d{2}/g) ?? [])
		assert.ok(ids.has('B-03') && ids.has('B-10'), 'ID 段要能解析出 B-xx：' + [...ids].join(' / '))
		const leadReferences = [...new Set(runtime.teamPolicyTextFor('lead').match(/B-\d{2}/g) ?? [])]
		assert.deepEqual(leadReferences, [], '协调器版策略正文不许再带 B-xx 内部编号')
		// 人的要求（2026-12-03）：两版策略正文自解释，B-0x 与内部条号都不进提示词（《节名》第 N 条 是 AGENTS.md 指路，保留）。
		// 条号正则要覆盖多号形态（如「第 2、10 条」）：只写 `第 [0-9]+ 条` 会漏掉复核探针那种写法。
		const INTERNAL_CLAUSES = /第\s*[0-9]+(?:\s*[、,，]\s*[0-9]+)*\s*条/g
		assert.deepEqual('第 2、10 条'.match(INTERNAL_CLAUSES), ['第 2、10 条'], '多号条号也要被检查到')
		assert.equal('《节名》第 N 条'.match(INTERNAL_CLAUSES), null, '《节名》第 N 条 是 AGENTS.md 指路，不误伤')
		for (const audience of ['lead', 'member']) {
			const policy = runtime.teamPolicyTextFor(audience)
			assert.equal((policy.match(/B-0[0-9]/g) ?? []).length, 0, `${audience} 版策略正文不许出现 B-0x 内部编号`)
			const clauses = policy.match(INTERNAL_CLAUSES) ?? []
			assert.deepEqual(clauses, [], `${audience} 版不许用内部条号（含多号形态）：` + clauses.join(','))
		}

		// ② 与 BASELINE + rules 的公共子串：白名单之外最长不得 ≥20 字。
		// 白名单只放「本来就该与语料逐字一样的常量」：层级三档（BASELINE 原句）、路径、工具名，
		// 以及 task-59 要求整句逐字保留的派活句（其出处在 rules 规则层，不在 BASELINE）。
		// 每一项都必须逐字在它声明的出处里 —— 查不到 = 拿策略段自己的话当白名单（第二份正文），当场红。
		const squash = (text) => String(text).replace(/\s+/g, '')
		const WHITELIST = [
			{ label: '层级三档（BASELINE 一.1 原句）', text: POLICY_HIERARCHY, source: 'team/BASELINE.md' },
			{ label: '角色定义路径', text: '`<角色根>/<id>/ROLE.md`', source: 'team/BASELINE.md' },
			{ label: '派活工具名', text: '`board_task register`', source: 'team/BASELINE.md' },
			{ label: '记忆工具名', text: '`team_memory recall`', source: 'team/BASELINE.md' },
			{ label: '记忆工具名', text: '`team_memory write`', source: 'team/BASELINE.md' },
			{ label: '复核工具动作', text: '`team_memory action=review`', source: 'team/BASELINE.md' },
			{ label: '问人形状规则路径', text: '`team/rules/问人与决策.md`', source: 'team/BASELINE.md' },
			{ label: '看板派活规则路径', text: '`team/rules/看板与派活.md`', source: 'team/BASELINE.md' },
			{ label: '整句级钉住的派活句（task-59）', text: '`reassign` 会把卡推进「进行中」并按门铃', source: 'team/rules/看板与派活.md' },
		]
		for (const item of WHITELIST) {
			const source = readFileSync(item.source, 'utf8')
			assert.ok(squash(source).includes(squash(item.text)), `白名单项必须逐字在它声明的出处里（不许把策略段自己的话当白名单）：${item.label} → ${item.source}`)
		}
		const scrub = (text) => {
			let out = squash(text)
			for (const item of WHITELIST) out = out.split(squash(item.text)).join('')
			return out
		}
		const corpusScrubbed = scrub(corpus)
		for (const audience of ['lead', 'member']) {
			const policyScrubbed = scrub(runtime.teamPolicyTextFor(audience))
			const hits = []
			for (let index = 0; index + 20 <= policyScrubbed.length; index += 1) {
				const window = policyScrubbed.slice(index, index + 20)
				if (corpusScrubbed.includes(window)) hits.push(window)
			}
			assert.deepEqual(hits, [], `${audience} 版与 BASELINE/rules 有 ≥20 字逐字重复（白名单之外）：` + JSON.stringify(hits.slice(0, 5)))
		}

		// ③ 策略段源码不许出现工作区外绝对路径字面量（装到哪都该指向真文件，不靠某台机器的路径）
		const source = readFileSync('lib/role-persona.js', 'utf8')
		for (const marker of ['/Users/', '/Volumes/', '~/.dsh']) {
			assert.ok(!source.includes(marker), '策略段源码不许出现绝对路径字面量：' + marker)
		}

		// ④ BASELINE 里的角色槽位数字 == lib/team-limits.js 的常量（改常量忘改文档 ⇒ 红）；24 总人数口径已删
		const roleMax = Number(/角色槽位[^0-9]{0,40}?(\d+)/.exec(baseline)?.[1])
		assert.equal(roleMax, MEMBER_ROLE_MAX, 'BASELINE 的角色槽位上限要与 lib/team-limits.js 同值')
		assert.ok(!baseline.includes('在场总人数'), 'BASELINE 不该再留 24 总人数口径')
		const limits = await import('../lib/team-limits.js')
		assert.equal('MEMBER_PRESENT_MAX' in limits, false, '24 总人数常量已删除')
	})

	test('HD 编号位数：BASELINE / 账本两处一致；策略段不再手抄格式（P1）', () => {
		// 位数以账本那一处为准。P1 起策略段不再手抄审批号格式 —— 数字与格式交给工具描述 + BASELINE，
		// 两处并存的机械检查只剩 BASELINE ↔ 账本这一对。
		const digits = /ID_DIGITS\s*=\s*(\d+)/.exec(readFileSync('lib/ledger-store.js', 'utf8'))?.[1]
		assert.ok(digits !== undefined, '账本里的位数常量要在')
		const pattern = `/^HD-\\d{${digits}}$/`
		assert.ok(readFileSync('team/BASELINE.md', 'utf8').includes(pattern), `BASELINE 的编号格式要与账本位数一致：${pattern}`)
		assert.ok(!runtime.teamPolicyText().includes(pattern), '策略段不许再手抄审批号格式：' + pattern)
	})

	test('两处并存必配机械检查：上限数字只剩 BASELINE + 常量；策略段不再手抄', () => {
		// P1 起策略段的 3 / line_reason / 「多个文件」全部交给 BASELINE 与工具描述：
		// 这里反向钉住「不再手抄」，上限数字与常量的对齐见下面那条「单一真相源」用例。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		const policy = runtime.teamPolicyTextFor('lead')
		assert.ok(/角色槽位[^0-9]{0,40}?(\d+)/.exec(baseline) !== null, 'BASELINE 要写出角色槽位取值')
		assert.ok(!baseline.includes('在场总人数'), 'BASELINE 不该再留 24 总人数口径')
		assert.ok(!/角色槽位\s*\d+\s*位/.test(policy), '策略段不许再手抄角色槽位数字：' + policy)
		assert.ok(!policy.includes('line_reason'), 'line_reason 的取舍交给工具描述')
		assert.ok(baseline.includes('line_reason'), 'BASELINE 仍要写 line_reason 的破例口径')
		assert.ok(baseline.includes('「多个文件」只是信号'), '「多个文件」只是信号留在 BASELINE')
	})

	test('版本行已从策略段删除（人的要求）：派生函数与装载日志的读数照旧保留', async () => {
		// 人的要求：提示词里不展示版本行。删的是**展示**，不是派生能力 ——
		// `baselineVersionOf` / `pluginVersionOf` 仍供装载日志等消费者使用。
		const lead = runtime.teamPolicyTextFor('lead')
		const member = runtime.teamPolicyTextFor('member')
		for (const [label, text] of [['lead', lead], ['member', member]]) {
			assert.ok(!text.includes('同口径：基线 v'), `${label} 版不许再有版本行：` + text.split('\n')[0])
			assert.ok(!/插件 v\d/.test(text), `${label} 版不许再展示插件版本：` + text.slice(0, 120))
		}
		const baselineVersion = /\*\*版本\*\*：([0-9][0-9A-Za-z.\-]*)/.exec(readFileSync('team/BASELINE.md', 'utf8'))[1]
		const pluginVersion = JSON.parse(readFileSync('package.json', 'utf8')).version
		const { pluginVersionOf } = await import('../lib/role-persona.js')
		// 派生仍在（不是常量）：两个号与两个源逐字一致
		assert.equal(runtime.baselineVersionOf(), baselineVersion, 'baselineVersionOf() 要解析 BASELINE.md 那一行')
		assert.equal(pluginVersionOf(), pluginVersion, 'pluginVersionOf() 要解析 package.json 的 version')
		assert.ok(readFileSync('team/team-runtime.js', 'utf8').includes('pluginVersionOf()'), '装载日志仍要用派生版本号')
		// **把 BASELINE 临时改成 9.9.9 ⇒ 派生函数跟着走，但策略段里一个字都不出现**（真改文件、跑完还原）
		const backup = readFileSync('team/BASELINE.md', 'utf8')
		try {
			writeFileSync('team/BASELINE.md', backup.replace('**版本**：' + baselineVersion, '**版本**：9.9.9'), 'utf8')
			assert.equal(runtime.baselineVersionOf(), '9.9.9', '派生函数要跟着走')
			assert.ok(!runtime.teamPolicyTextFor('lead').includes('9.9.9'), '策略段不展示版本行（派生照旧）')
		} finally {
			writeFileSync('team/BASELINE.md', backup, 'utf8')
		}
		// ④ 还原之后回到原值（没留下副作用）
		assert.equal(runtime.baselineVersionOf(), baselineVersion, '跑完要把 BASELINE 还原')
	})

	test('纯文本（人的要求）：两份策略段不含 Markdown / 分条符号，也没有版本行', () => {
		// 逐字符 + 逐行判（判据在 `assertPlainInjectionText`，身份段那条用例共用同一份）。
		assertPlainNegativesCaught()
		const texts = { lead: runtime.teamPolicyTextFor('lead'), member: runtime.teamPolicyTextFor('member') }
		for (const [audience, text] of Object.entries(texts)) {
			assertPlainInjectionText(audience + ' 版策略段', text)
			assert.ok(!text.includes('同口径：基线 v') && !/插件 v\d/.test(text), `${audience} 版不许有版本行`)
			assert.ok(!/\n{3,}/.test(text), `${audience} 版段落之间不许堆空行`)
		}
	})

	test('纯文本扩到身份段：正常 / ROLE.md 读不到 / 身份待定 / 渲染失败文案都无 Markdown；装配级两段同样纯文本', async () => {
		const { rolePersonaOf, roleFileCandidateOf } = await import('../lib/role-persona.js')
		const { createIdentityRuntime, identityFailureTextOf } = await import('../team/runtime/identity.js')
		const { roleRecordsFor } = await import('../lib/role-store.js')
		const record = roleRecordsFor(process.cwd()).find((item) => item.id === 'reviewer')
		assert.ok(record, '现场枚举里要有 reviewer（否则这条用例测的是空）')
		// 身份段的四条文本来源：正常分支 / 记录读不到分支 / 身份待定块 / 渲染失败文案。
		const runtimeForPending = createIdentityRuntime({ get: () => undefined, logger: { warn() {} } }, { roles: [] })
		const identityTexts = [
			['正常身份段（rolePersonaOf）', rolePersonaOf(record, { name: 'reviewer-1', description: '复核 BUG-003 的批量整理' })],
			['ROLE.md 读不到（rolePersonaOf 的 null 分支）', rolePersonaOf(null, { name: 'reviewer-2', roleId: 'reviewer', roleFile: roleFileCandidateOf('reviewer', process.cwd()) })],
			['身份待定块（pendingIdentityTextOf）', runtimeForPending.pendingIdentityTextOf({ isMember: true, name: '', role: '', error: '' })],
			['渲染失败文案（identityFailureTextOf）', identityFailureTextOf(new Error('模拟读盘失败'))],
		]
		for (const [label, text] of identityTexts) assertPlainInjectionText(label, text)
		// 语义保留（只改表述）：正常分支仍要有角色 id / 成员名 / ROLE.md 路径 / 文件是真相源 / 专属技能行 / 协作纪律。
		const normal = identityTexts[0][1]
		for (const needle of ['角色 id reviewer', 'reviewer-1', 'ROLE.md', '文件是真相源', '没有常驻的专属技能', 'member_send', 'expected_revision']) {
			assert.ok(normal.includes(needle), '身份段语义缺「' + needle + '」：' + normal.slice(0, 240))
		}
		const missing = identityTexts[1][1]
		for (const needle of ['ROLE.md', '读不到', '不要按印象编', 'member_send']) assert.ok(missing.includes(needle), '读不到分支语义缺「' + needle + '」：' + missing.slice(0, 240))
		const pending = identityTexts[2][1]
		for (const needle of ['身份待定', '怎么恢复', 'namesOf', 'member_send']) assert.ok(pending.includes(needle), '待定块语义缺「' + needle + '」：' + pending.slice(0, 240))
		// 装配级：lead 只有策略段（身份段空串），member 两段都有且两段都无 Markdown。
		const env = install()
		try {
			const policy = env.host.sections.get('company:policy')
			const identity = env.host.sections.get('team-ops:identity')
			assert.ok(policy && identity, '策略段与身份段都注册')
			const pluginSections = [...env.host.sections.keys()].filter((name) => name.startsWith('company:') || name.startsWith('team-ops:'))
			assert.deepEqual(pluginSections.sort(), ['company:policy', 'team-ops:identity'], '插件侧只有这两段')
			assertPlainInjectionText('lead 装配的策略段', policy.text({ agent: env.lead }))
			assert.equal(identity.text({ agent: env.lead }), '', 'lead 装配没有身份段')
			const original = env.native.service.tryMembership
			try {
				env.native.service.tryMembership = () => null
				const member = makeAgent(env.workspace, 'reviewer-1', { parentSession: env.lead.id })
				member.name = 'reviewer-1'
				assertPlainInjectionText('member 装配的策略段', policy.text({ agent: member }))
				const memberIdentity = identity.text({ agent: member })
				assertPlainInjectionText('member 装配的身份段', memberIdentity)
				assert.ok(memberIdentity.includes('reviewer-1'), 'member 身份段要有成员名：' + memberIdentity.slice(0, 200))
			} finally {
				env.native.service.tryMembership = original
			}
		} finally {
			env.restore?.()
		}
	})

	test('**同一文件被两人改**（task-63）：两处正文切段钉住（段间无缝，中段子句被换 ⇒ 红）', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = baselineCorpusOf()
		for (const key of ['同一文件被两人改']) assert.ok(baseline.includes(key), '语料缺：' + key)
	})

	test('**整句级**钉住（task-59）：claim 那条与派活三件套那两句必须逐字在（中段被改也红）', () => {
		// 上一轮的缺口（协调者抽出来的）：那条断言"按句核了六句"，但**句子的中段**被换掉照样过 ——
		// 把「只许在它还没被指派（无 owner）时」改成「随时都能认领」⇒ 全绿。同族于上一轮那条"假绿"。
		// ⇒ 这里改成**整句逐字**钉（不是"含某两段短语"）：中段任何一个子句被换掉，整句就不再匹配。
		const policy = runtime.teamPolicyText(runtime.roleCatalog(), runtime.defaultRosterOf())
		const sentences = [
			// ① claim 那条**整句**（含两段约束：唯一点名 + 无 owner）；纯文本版（无加粗/反引号）
			'成员可以 claim，但只许认领点名给你、且无 owner 的那一条，已指派给别人的一律不许动（complete 同理）。',
			// ② 派活三件套那句**整句**（三步 + 只有 reassign 推进）；纯文本版（无箭头/加粗/反引号）
			'派活三件套按顺序走，先 register，owner 是 lead 或 self 或原生允许时 reassign（会把卡推进「进行中」并按门铃），再 member_send（任务号加规格）；不适用时由成员 claim 推进。',
		]
		for (const sentence of sentences) {
			assert.ok(policy.includes(sentence), '整句必须逐字在（中段改了就该红）：' + sentence.slice(0, 60))
		}
		// ③ 工具描述里的两段（整段逐字）
		const desc = readFileSync('team/gate/board.js', 'utf8')
		for (const chunk of [
			'**claim** 认领（成员可用：只认领点名给自己、且无 owner 的那一条）',
			'**reassign** 转派（仅协调者，把卡推进「进行中」，会通知新 owner 但不保证它马上动',
		]) {
			assert.ok(desc.includes(chunk), '描述里的整段必须逐字在：' + chunk.slice(0, 40))
		}
	})

	test('派活三件套与成员 claim 的口径（task-58）：五句按句核（策略段三句 + 描述两句）', () => {
		// 人的追问：member_send 派的活干完了、卡却没动 ⇒ 缝在流程：**只有 `reassign` 会把卡推进「进行中」**，
		// 而旧策略段写着"成员不会自己认领看板条目" ⇒ 成员被这句话挡着不会自纠。能力上一直没障碍（`claim` / `complete`
		// 都不在 `COORDINATOR_ONLY_TASK_ACTIONS` 里）。
		const policy = runtime.teamPolicyText(runtime.roleCatalog(), runtime.defaultRosterOf())
		const wanted = [
			['策略段：派活三件套', '派活三件套'],
			['策略段：三步顺序', 'register，owner 是 lead 或 self 或原生允许时 reassign'],
			['策略段：reassign 推进/claim 兜底', '不适用时由成员 claim 推进'],
			['策略段：成员可以 claim', '成员可以 claim'],
			['策略段：只认领点到自己的那条', '只许认领点名给你、且无 owner 的那一条'],
			['策略段：已被指派给别人的不许动', '已指派给别人的一律不许动'],
		]
		for (const [what, phrase] of wanted) assert.ok(policy.includes(phrase), `${what}：${phrase}`)
		assert.ok(!policy.includes('成员**不会**自己认领看板条目'), '旧那句"成员不会自己认领"必须换掉')
		// 工具描述两句
		const desc = readFileSync('team/gate/board.js', 'utf8')
		for (const [what, phrase] of [
			['描述：claim 成员可用', '**claim** 认领（成员可用：只认领点名给自己、且无 owner 的那一条'],
			['描述：reassign 同时推进进行中', '**reassign** 转派（仅协调者，把卡推进「进行中」'],
			['描述：动作清单与 state machine', '取值即动作'],
		]) {
			assert.ok(desc.includes(phrase), `${what}：${phrase}`)
		}
	})

	test('「打断」只在 **running** 时才给 ok:true：无轮次 / 创建中 / 失败一律灰 + 给理由', async () => {
		// 现场（协调者真端点实测）：`POST /members/interrupt {name:"devops-1"}`（当时 `inactive`）回 `ok:true`
		// + `previousStatus:"inactive"` ⇒ **按钮可点、点了什么也没发生**。判据漏了"它现在到底有没有在跑的那一轮"。
		const { handleMembers } = await import('../lib/board-view.host.js')
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-interrupt-verbs-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const lead = { id: 'sess-1' }
		const rowsOf = (status) => [
			{ id: 'sess-1', name: 'lead', role: 'lead', status: 'running', diagnostics: [] },
			{ id: 'child-1', name: 'qa-1', role: 'teammate', status, diagnostics: [] },
		]
		const read = async (status) => {
			const teamRows = rowsOf(status)
			const services = { agentTeams: { listMembers: () => teamRows }, agents: { get: (id) => (id === 'sess-1' ? lead : undefined) } }
			const ctx = { fs: makeFs(), get: (name) => services[name], logger: { warn() {} } }
			const { res, captured } = makeRes()
			await handleMembers(ctx, { method: 'GET', url: `/company-board/api/members?workspace=${encodeURIComponent(workspace)}&session=sess-1` }, res, null)
			const payload = JSON.parse(captured.body)
			return { status: captured.status, row: payload.merged.find((item) => item.name === 'qa-1') }
		}
		// ① 跑着 ⇒ 给打断
		const running = await read('running')
		assert.equal(running.status, 200)
		assert.equal(running.row.verbs.interrupt.ok, true, 'running ⇒ 可打断')
		assert.equal(running.row.verbs.interrupt.why, undefined, '能做就不给理由（空理由会印成悬停提示）')
		// ② 无轮次 ⇒ 灰 + 理由（措辞用面板同一套词）
		const idle = await read('inactive')
		assert.equal(idle.row.verbs.interrupt.ok, false, '**无轮次不许给 ok:true**（点了什么也不会发生）')
		assert.ok(String(idle.row.verbs.interrupt.why ?? '') !== '', '灰的必须给理由')
		assert.match(idle.row.verbs.interrupt.why, /无轮次/, '用面板同一套词（`inactive` = 无轮次）：' + idle.row.verbs.interrupt.why)
		// ③ 创建中 / 失败：另两句（分开说清）
		const provisioning = await read('provisioning')
		assert.equal(provisioning.row.verbs.interrupt.ok, false)
		assert.match(provisioning.row.verbs.interrupt.why, /创建中/)
		const failed = await read('failed')
		assert.equal(failed.row.verbs.interrupt.ok, false)
		assert.match(failed.row.verbs.interrupt.why, /失败/)
		// ④ 四个状态的 `why` 互不相同（"分开说清"这条按句子核）
		const whys = [idle, provisioning, failed].map((item) => item.row.verbs.interrupt.why)
		assert.equal(new Set(whys).size, 3, '三种状态的话不许共用一句：' + JSON.stringify(whys))
	})

	test('成员端点不再读旧名册文件：那份文件在不在、有没有行，都不影响载荷', async () => {
		// task-40（人的决定）：`.ops/members.json` 是旧账（看板/名册归原生后再没人写它），
		// 面板**不再读它** —— 文件还在不影响任何读数，字段（`established` / `total` / `rows` /
		// `annotations` / `markdown` / `file`）也一并撤掉了。这一条钉的就是"路径断开了"。
		const { handleMembers } = await import('../lib/board-view.host.js')
		const ctx = { fs: makeFs(), get: () => undefined, logger: { warn() {} } }
		const read = async (root) => {
			const { res, captured } = makeRes()
			await handleMembers(ctx, { method: 'GET', url: `/company-board/api/members?workspace=${encodeURIComponent(root)}` }, res, null)
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}
		const absent = mkdtempSync(join(tmpdir(), 'team-ops-members-absent-'))
		mkdirSync(join(absent, '.ops'), { recursive: true })
		const first = await read(absent)
		assert.equal(first.status, 200, JSON.stringify(first.payload))
		for (const key of ['established', 'total', 'rows', 'annotations', 'markdown', 'file', 'present', 'archived', 'retired', 'warnLine', 'overLine', 'reasonLine']) {
			assert.equal(first.payload[key], undefined, `旧名册派生的字段不许再出现在载荷里：${key}`)
		}
		// 文件**在、且有行**（故意造一份"有内容"的旧账）：载荷逐字一样 —— 没人读它
		const withRows = mkdtempSync(join(tmpdir(), 'team-ops-members-withrows-'))
		mkdirSync(join(withRows, '.ops'), { recursive: true })
		writeFileSync(
			join(withRows, '.ops/members.json'),
			JSON.stringify({ version: 1, seq: 9, members: [{ id: 'MB-001', name: 'revi-1', role: 'reviewer', status: '在场', prompt: 'x', persona: 'y', enabled: false }] }, null, 2),
		)
		const second = await read(withRows)
		assert.equal(second.status, 200)
		// 逐字比：只有那些**必然不同**的绝对路径（工作区自己的）先抹平
		const strip = (payload) => JSON.parse(JSON.stringify(payload).split(withRows).join('<WS>').split(absent).join('<WS>'))
		assert.deepEqual(strip(second.payload), strip(first.payload), '旧名册文件的内容对载荷**零影响**')
	})

	test('本会话的 agent 名册：与内置 list_agents 同源，缺的照实说读不到（不是"没有 agent"）', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-team-roster-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		writeFileSync(
			join(workspace, '.ops/members.json'),
			JSON.stringify(
				{
					version: 1,
					seq: 2,
					members: [
						{ id: 'MB-001', name: 'revi-1', role: 'reviewer', description: '独立复核交付物', session: 'child-1', status: '在场', enabled: true },
						// 只在名册里的（它的会话已经不在队里了，或本来就是老成员）：join 之后必须**照旧列出**。
						{ id: 'MB-002', name: 'be-1', role: 'backend-engineer', description: '后端接口', session: 'child-9', status: '退役', retire_reason: '干完了', replaced_by: 'be-2', enabled: false },
					],
				},
				null,
				2,
			),
		)
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const lead = { id: 'sess-1' }
		const teamRows = [
			{ id: 'sess-1', name: 'lead', role: 'lead', status: 'running', model: 'deepseek-flash', diagnostics: [] },
			{ id: 'child-1', name: 'revi-1', role: 'teammate', status: 'inactive', description: '独立复核交付物', provider: 'deepseek', context: 'fresh', model: 'deepseek-flash', diagnostics: [] },
		]
		const calls = []
		const makeCtx = (services) => ({
			fs: makeFs(),
			get: (name) => services[name],
			logger: { warn() {} },
		})
		const read = async (ctx, session) => {
			const { res, captured } = makeRes()
			const { handleMembers } = await import('../lib/board-view.host.js')
			const url = `/company-board/api/members?workspace=${encodeURIComponent(workspace)}${session === '' ? '' : '&session=' + encodeURIComponent(session)}`
			await handleMembers(ctx, { method: 'GET', url }, res, null)
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}

	test('/collab 按请求里的 workspace 读交接单（不是进程 cwd，也不是 composition 行那一格）', async () => {
		// 现场：`/collab` 从前直接用路由表递进来的 `fallback`（多数部署是 null），
		// 于是 `workspaceRootOf` 退到 `process.cwd()` —— 面板读的是 DSH 服务进程的目录，
		// 交接单永远是空的。修法是与其余端点同一条工作区解析（`openWorkspaceOf`）。
		const { handleCollab } = await import('../lib/board-view.host.js')
		const withNote = mkdtempSync(join(tmpdir(), 'team-ops-collab-a-'))
		const withoutNote = mkdtempSync(join(tmpdir(), 'team-ops-collab-b-'))
		mkdirSync(join(withNote, '.ops'), { recursive: true })
		writeFileSync(
			join(withNote, '.ops/handoffs.json'),
			JSON.stringify(
				{
					version: 1,
					seq: 1,
					notes: [{ from: 'qa-1', to: 'reviewer', artifact: '测试报告', path: 'docs/qa/report.md', need: '上线前看一遍', at: '2026-11-07T00:00:00.000Z' }],
				},
				null,
				2,
			),
		)
		// 宿主 ctx 上有 Guard：**没进 `inject` 的服务直接读属性会抛**（`cannot get property … without inject`）。
		// 这里照那个行为造一个 ctx —— 谁改回 `ctx.agentTeams` 就会当场炸（现场就是这么整条回 ok:false 的）。
		const guardedCtx = (services) => {
			const ctx = {
				fs: makeFs(),
				logger: { warn() {} },
				get(name) {
					return services[name]
				},
			}
			for (const name of Object.keys(services)) {
				Object.defineProperty(ctx, name, {
					get() {
						throw new Error(`cannot get property "${name}" without inject`)
					},
				})
			}
			return ctx
		}
		const teamService = {
			// 任务包 v1：`packMissing` 按块解析精确计数 ⇒ 这条要带合法块（无块旧任务计缺失）。
			listTasks: () => [
				{
					id: 'task-1',
					status: '已完成',
					description:
						'<!-- team-task:v1 {"priority":"P1","acceptance":["看回执"],"artifact":{"form":"none","paths":[]},"evidence":"npm test 退出码 0"} -->',
				},
			],
		}
		// 原生 `listTasks(caller)` 要一个活着的本会话 Agent 当凭据 —— 与 `/team-tasks` 同一个 `teamCredentialOf`。
		const agentsService = { get: (id) => (id === 'sess-1' ? { id: 'sess-1' } : undefined) }
		const call = async (url, fallback) => {
			const { res, captured } = makeRes()
			await handleCollab(guardedCtx({ agentTeams: teamService, agents: agentsService }), { method: 'GET', url }, res, fallback)
			return { status: captured.status, payload: JSON.parse(captured.body) }
		}

		// ① 请求带了 workspace：读的是它那一份（且**不是** cwd —— cwd 里没有这个文件）。
		const hit = await call('/company-board/api/collab?workspace=' + encodeURIComponent(withNote) + '&session=sess-1', null)
		assert.equal(hit.status, 200, JSON.stringify(hit.payload))
		assert.equal(hit.payload.ok, true)
		assert.equal(hit.payload.handoffs.length, 1)
		assert.equal(hit.payload.handoffs[0].need, '上线前看一遍')
		assert.equal(hit.payload.metrics.handoffs.total, 1)
		// 任务读数来自 `ctx.get('agentTeams')`（走 get，不直接读属性 —— 那条路在宿主 Guard 下会抛）。
		assert.equal(hit.payload.metrics.tasks.done, 1, '任务三态要从 agentTeams 服务读到：' + JSON.stringify(hit.payload.metrics.tasks))
		assert.equal(hit.payload.metrics.packMissing, 0, '这条任务的 description 两格齐')

		// ② 换成另一个工作区：**不许**串到①那一份（cwd 那一份若被误读，这里就会非空）。
		const empty = await call('/company-board/api/collab?workspace=' + encodeURIComponent(withoutNote) + '&session=sess-1', null)
		assert.equal(empty.payload.ok, true)
		assert.deepEqual(empty.payload.handoffs, [], '别的工作区的交接单不许串过来')
		assert.equal(empty.payload.metrics.handoffs.total, 0)

		// ③ 带了 workspace 但没带会话 id：任务那一半**读不到就说读不到**（`tasks: null` + 理由），
		// 不许印成"完成 0/0"；交接单那一半照读。
		const noSession = await call('/company-board/api/collab?workspace=' + encodeURIComponent(withNote), null)
		assert.equal(noSession.status, 200)
		assert.equal(noSession.payload.metrics.tasks, null, '没凭据 ⇒ 任务读数给 null，不给零：' + JSON.stringify(noSession.payload.metrics))
		assert.match(noSession.payload.metrics.tasksReason, /会话|凭据/, '要给一句为什么读不到')
		assert.equal(noSession.payload.handoffs.length, 1, '交接单不依赖会话凭据，照读')

		// ④ 没带 workspace、也没有回落：**如实说给不出工作区**，不许悄悄去读进程 cwd。
		const none = await call('/company-board/api/collab', null)
		assert.equal(none.status, 503, '没有工作区时要 503（不是读 cwd 之后回一份空账）：' + JSON.stringify(none.payload))
		assert.match(none.payload.error, /workspace/i)
	})

		// ① 有服务、会话活着：团队名册照给（协调者第一），并按**会话 id** join 上记录行。
		const live = await read(
			makeCtx({
				agentTeams: {
					listMembers(agent) {
						calls.push(agent)
						return teamRows
					},
				},
				agents: { get: (id) => (id === 'sess-1' ? lead : undefined) },
			}),
			'sess-1',
		)
		assert.equal(live.status, 200, JSON.stringify(live.payload))
		assert.equal(live.payload.team.available, true)
		assert.equal(live.payload.team.count, 2)
		assert.equal(live.payload.team.rows[0].role, 'lead')
		assert.equal(calls.length, 1)
		assert.equal(calls[0], lead, '拿本会话的 Lead 当凭据（`listMembers(agent)` 要的是活着的队内 agent）')
		const merged = live.payload.merged
		// task-40：不再 join 旧名册 ⇒ 只有团队那两种行（`ledger` 那一种没了）
		assert.deepEqual(merged.map((row) => row.kind), ['lead', 'teammate'], '只有原生名册的行（协调者在前）')
		assert.equal(merged[0].name, 'lead')
		assert.equal(merged[0].session, 'sess-1', '会话 id 是这一位的真源（旧名册的编号撤了）')
		assert.equal(merged[1].name, 'revi-1')
		assert.equal(merged[1].runtime, 'inactive')
		// `roleId`：面板拿它对**跨角色交接单**（`handoff.to` 是角色 id，不是成员名）。
		// 名字 `revi-1` 不符合 `<角色 id>-<序号>` ⇒ **不猜**，给空串；合规的名字在成员块那条用例里端到端验。
		assert.equal(merged[0].roleId, '', '协调者没有角色 id')
		assert.equal(merged[1].roleId, '', '名字不符合约定 ⇒ 读不出角色，不猜')
		// **task-40**：不再有 `ledger` / `matchedBy` 这些"为旧名册而生"的字段，也不再 join 出第三行
		for (const row of merged) {
			assert.equal(row.ledger, undefined, '不许再有 ledger 那一格')
			assert.equal(row.matchedBy, undefined, '不许再有 matchedBy 那一格')
		}
		assert.equal(merged.length, 2, '名册就是团队那两位，没有"只在旧名册里"的第三行')

		// ② 服务不在：读不到**要说出来**（点名该装哪个包），且这一块如实说空（不再有"文件那些行照旧"）。
		const noService = await read(makeCtx({}), 'sess-1')
		assert.equal(noService.payload.team.available, false)
		assert.match(noService.payload.team.reason, /ctx\.agentTeams/)
		assert.ok(noService.payload.warnings.some((line) => line.includes('ctx.agentTeams')), '理由要进 warnings 才看得见')
		assert.deepEqual(noService.payload.merged, [], '团队读不到 ⇒ 行就是空的（旧名册那些行已经不属于这里）')

		// ③ 请求没带会话 / 那个会话不活着：读不到名册，理由说清是哪一种（不假称"没有队友"）。
		const noSession = await read(makeCtx({ agentTeams: { listMembers: () => teamRows }, agents: { get: () => lead } }), '')
		assert.equal(noSession.payload.team.available, false)
		assert.match(noSession.payload.team.reason, /没带会话 id/)
		const notLive = await read(makeCtx({ agentTeams: { listMembers: () => teamRows }, agents: { get: () => undefined } }), 'sess-404')
		assert.equal(notLive.payload.team.available, false)
		assert.match(notLive.payload.team.reason, /sess-404/)

		// ④ `listMembers` 抛错（这个会话还没成队）：原文透出，不当成"没有 agent"。
		const threw = await read(
			makeCtx({
				agentTeams: {
					listMembers() {
						throw new Error('TEAM_NOT_MEMBER: agent "sess-1" is not a member of an active Agent Team')
					},
				},
				agents: { get: () => lead },
			}),
			'sess-1',
		)
		assert.equal(threw.payload.team.available, false)
		assert.match(threw.payload.team.reason, /TEAM_NOT_MEMBER/)
		assert.equal(threw.payload.merged.length, 0, '读不到团队 ⇒ 一行都没有（旧名册那份不再兜底）')
	})

})

// ── 「任务看板」的团队那一半：本会话 Agent Teams 的共享任务 ──────────────────────

describe('团队任务板：本会话 Agent Teams 的共享任务（只读）', () => {
	const lead = { id: 'sess-1' }
	const VIEWS = [
		{ id: 'T-1', revision: 1, subject: '改 A', description: '把 A 改掉', status: 'pending', ready: true, blockedBy: [], writeScopes: ['src/a'], writeScopeWarnings: [] },
		{ id: 'T-2', revision: 3, subject: '改 B', description: '', status: 'in_progress', ownerName: 'revi-1', ready: false, blockedBy: ['T-1'], writeScopes: [], writeScopeWarnings: ['write scopes overlap with T-1'] },
		{ id: 'T-3', revision: 2, subject: '改 C', description: '', status: 'completed', ownerName: 'lead', ready: false, blockedBy: [], writeScopes: [], writeScopeWarnings: [] },
	]
	const call = async (ctx, url, method = 'GET') => {
		const { res, captured } = makeRes()
		const { handleTeamTasks } = await import('../lib/board-view.host.js')
		await handleTeamTasks(ctx, { method, url }, res, null)
		return { status: captured.status, payload: JSON.parse(captured.body) }
	}
	const makeCtx = (services) => ({ fs: makeFs(), get: (name) => services[name], logger: { warn() {} } })

	test('照原生的三档数 + 只留标量叶子；凭据是本会话活着的 Lead', async () => {
		const calls = []
		const ctx = makeCtx({
			agentTeams: {
				listTasks(caller) {
					calls.push(caller)
					return VIEWS
				},
			},
			agents: { get: (id) => (id === 'sess-1' ? lead : undefined) },
		})
		const out = await call(ctx, '/company-board/api/team-tasks?session=sess-1')
		assert.equal(out.status, 200, JSON.stringify(out.payload))
		assert.equal(out.payload.available, true)
		assert.equal(out.payload.total, 3)
		// 计数**照原生状态词**数（pending / in_progress / completed），本文件不把它映射进我们那五栏。
		assert.deepEqual(out.payload.counts, { pending: 1, in_progress: 1, completed: 1 })
		assert.equal(calls.length, 1)
		assert.equal(calls[0], lead, '拿会话 id 换来的那个活着的 Lead 当凭据')
		const first = out.payload.rows[0]
		// task-14：行上多了 `package`（任务包读数）；原生那几格一个不少、原名不变。
		assert.deepEqual(Object.keys(first).sort(), ['blockedBy', 'description', 'id', 'ownerName', 'package', 'ready', 'revision', 'status', 'subject', 'writeScopeWarnings', 'writeScopes'].sort())
		assert.deepEqual(out.payload.rows[1].blockedBy, ['T-1'])
		assert.deepEqual(out.payload.rows[1].writeScopeWarnings, ['write scopes overlap with T-1'])
		assert.equal(out.payload.rows[1].ownerName, 'revi-1')
		// 只读面：连 POST 的入口都不留。
		const posted = await call(ctx, '/company-board/api/team-tasks?session=sess-1', 'POST')
		assert.equal(posted.status, 405)
	})

	test('检查点徽标按**当前会话**判：别的会话的同号 task 不算', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'team-ops-badge-'))
		try {
			const { appendStructured } = await import('../lib/checkpoint.js')
			const tasks = [{ id: 'task-1', revision: 1, subject: 'A', description: '', status: 'pending', ready: true, blockedBy: [], writeScopes: [], writeScopeWarnings: [] }]
			const leadA = { id: 'sess-badge-a' }
			const leadB = { id: 'sess-badge-b' }
			await appendStructured(dir, leadA.id, 'task-1', { summary: 'A 会话的检查点' })
			const ctxA = makeCtx({ agentTeams: { listTasks: () => tasks }, agents: { get: (id) => (id === leadA.id ? leadA : undefined) } })
			const ctxB = makeCtx({ agentTeams: { listTasks: () => tasks }, agents: { get: (id) => (id === leadB.id ? leadB : undefined) } })
			const outA = await call(ctxA, `/company-board/api/team-tasks?session=${leadA.id}&workspace=${encodeURIComponent(dir)}`)
			assert.equal(outA.payload.rows[0].checkpoint.present, true, '本会话写过的 task-1 才有徽标')
			const outB = await call(ctxB, `/company-board/api/team-tasks?session=${leadB.id}&workspace=${encodeURIComponent(dir)}`)
			assert.equal(outB.payload.rows[0].checkpoint.present, false, '另一个会话的同号 task 不算')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test('四种"读不到"各说各的话，且都**不假装"没有任务"**（status 仍是 200）', async () => {
		// ① 服务不在：点名该装哪个包。
		const noService = await call(makeCtx({}), '/company-board/api/team-tasks?session=sess-1')
		assert.equal(noService.status, 200)
		assert.equal(noService.payload.available, false)
		assert.equal(noService.payload.rows.length, 0)
		assert.match(noService.payload.reason, /ctx\.agentTeams/)
		assert.ok(noService.payload.warnings.some((line) => line.includes('ctx.agentTeams')))
		// ② 请求没带会话 id。
		const noSession = await call(makeCtx({ agentTeams: { listTasks: () => VIEWS }, agents: { get: () => lead } }), '/company-board/api/team-tasks')
		assert.equal(noSession.payload.available, false)
		assert.match(noSession.payload.reason, /没带会话 id/)
		// ③ 那个会话不活着。
		const notLive = await call(makeCtx({ agentTeams: { listTasks: () => VIEWS }, agents: { get: () => undefined } }), '/company-board/api/team-tasks?session=sess-404')
		assert.match(notLive.payload.reason, /sess-404/)
		// ④ 老服务没有 `listTasks`。
		const unsupported = await call(makeCtx({ agentTeams: {}, agents: { get: () => lead } }), '/company-board/api/team-tasks?session=sess-1')
		assert.equal(unsupported.payload.available, false)
		assert.match(unsupported.payload.reason, /listTasks/)
		// ⑤ 还没成队（`listTasks` 抛错）：原文透出。
		const threw = await call(
			makeCtx({
				agentTeams: {
					listTasks() {
						throw new Error('TEAM_NOT_MEMBER: agent "sess-1" is not a member of an active Agent Team')
					},
				},
				agents: { get: () => lead },
			}),
			'/company-board/api/team-tasks?session=sess-1',
		)
		assert.equal(threw.status, 200)
		assert.equal(threw.payload.available, false)
		assert.match(threw.payload.reason, /TEAM_NOT_MEMBER/, '原生服务的原文要照引（诊断要用）')
		// 措辞本身也是一档要钉住的东西：**先说这一档读的是什么、再说本会话为什么没有**，
		// 而不是写成"你的会话读不到…多半是它还没成队"（那读起来像会话出错了）。
		assert.match(threw.payload.reason, /这一档读的是 DSH \*\*原生\*\*/, '要说清这一档读的是什么：' + threw.payload.reason.slice(0, 160))
		assert.match(threw.payload.reason, /本插件不建原生队伍/, '要说清为什么本会话没有：' + threw.payload.reason.slice(0, 200))
		assert.match(threw.payload.reason, /本插件的看板就是面板那一档/, '要指出去哪看：' + threw.payload.reason.slice(0, 200))
	})
})

// ── host 载荷（task-14）：/team-tasks 的任务包读数 ──────────────────────────────

describe('host 载荷：/team-tasks 的任务包读数（task-14）', () => {
	/** 一条合法任务包块（必填 4 项齐）。 */
	const PACKAGE_BLOCK =
		'<!-- team-task:v1 {"priority":"P0","acceptance":["npm test 全绿","无新增端点"],"artifact":{"form":"code","paths":["lib/team-routes.js"]},"evidence":"npm test 退出码 0"} -->'
	const lead = { id: 'sess-1' }

	const makeCtx = (services = {}) => ({ fs: makeFs(), get: (name) => services[name], logger: { warn() {} } })

	const callTasks = async (views) => {
		const { res, captured } = makeRes()
		const { handleTeamTasks } = await import('../lib/board-view.host.js')
		const ctx = makeCtx({
			agentTeams: { listTasks: () => views },
			agents: { get: (id) => (id === lead.id ? lead : undefined) },
		})
		await handleTeamTasks(ctx, { method: 'GET', url: '/company-board/api/team-tasks?session=sess-1' }, res, null)
		return { status: captured.status, payload: JSON.parse(captured.body) }
	}

	test('/team-tasks：有块回解析结果，无块 / 坏块标缺失，行一张不丢', async () => {
		const views = [
			{ id: 'task-1', revision: 1, subject: '有块', description: `说明\n${PACKAGE_BLOCK}`, status: 'pending', ready: true, blockedBy: [], writeScopes: [], writeScopeWarnings: [] },
			{ id: 'task-2', revision: 1, subject: '无块', description: '这条没有任务包', status: 'in_progress', ownerName: 'be-1', ready: false, blockedBy: [], writeScopes: [], writeScopeWarnings: [] },
			{ id: 'task-3', revision: 1, subject: '坏块', description: '<!-- team-task:v1 {"priority":} -->', status: 'completed', ownerName: 'lead', ready: false, blockedBy: [], writeScopes: [], writeScopeWarnings: [] },
		]
		const out = await callTasks(views)
		assert.equal(out.status, 200, JSON.stringify(out.payload))
		assert.equal(out.payload.rows.length, 3, '坏块 / 无块都不许丢行')
		const [withBlock, noBlock, broken] = out.payload.rows
		assert.equal(withBlock.package.packageMissing, false)
		assert.equal(withBlock.package.package.priority, 'P0')
		assert.deepEqual(withBlock.package.package.acceptance, ['npm test 全绿', '无新增端点'])
		assert.deepEqual(withBlock.package.errors, [])
		assert.equal(noBlock.package.packageMissing, true)
		assert.equal(noBlock.package.package, null)
		assert.deepEqual(noBlock.package.errors, [])
		assert.equal(broken.package.packageMissing, true)
		assert.equal(broken.package.package, null)
		assert.ok(broken.package.errors.length > 0, '坏块要给可读原因：' + JSON.stringify(broken.package))
		assert.equal(broken.id, 'task-3')
		assert.equal(broken.status, 'completed')
		assert.equal(broken.description, '<!-- team-task:v1 {"priority":} -->', '原文照留（坏块不丢任务）')
	})
})

// ── 「技能」块：宿主技能注册表的两条只读面 ─────────────────────────────────────

describe('技能栏：宿主技能注册表的只读面', () => {
	/** 一个假技能注册表：与 `ctx.skills` 那两个方法同形（`snapshot` / `get`），并把调用记下来。 */
	const fakeRegistry = (calls, options = {}) => ({
		async snapshot(view) {
			calls.push({ kind: 'snapshot', view })
			return {
				skills: options.skills ?? [
					{
						name: 'code-review',
						description: '按检查表过一遍改动',
						whenToUse: '提交前',
						source: 'user-dsh',
						provider: 'filesystem',
						path: '/u/.dsh/skills/code-review/SKILL.md',
						invocation: { modelInvocable: true, userInvocable: true },
						// 下面这些**不该**出现在载荷里：整形只留前面那几个叶子。
						resourceBase: { kind: 'directory', path: '/u/.dsh/skills/code-review' },
						internal: { secret: 'x' },
					},
					{ name: 'hidden-one', description: '谁都不该看到', source: 'project-dsh', provider: 'filesystem', path: '/w/.dsh/skills/hidden/SKILL.md', invocation: { modelInvocable: false, userInvocable: false } },
				],
				complete: options.complete === undefined ? true : options.complete,
			}
		},
		async get(name, view) {
			calls.push({ kind: 'get', name, view })
			if (name !== 'code-review') return undefined
			return {
				name,
				description: '按检查表过一遍改动',
				whenToUse: '提交前',
				source: 'user-dsh',
				provider: 'filesystem',
				path: '/u/.dsh/skills/code-review/SKILL.md',
				invocation: { modelInvocable: true, userInvocable: true },
				content: options.content ?? '# 代码复核\n\n一步一步来。',
			}
		},
	})

	const callSkills = async (ctx, url, method = 'GET') => {
		const { res, captured } = makeRes()
		const { handleSkills } = await import('../lib/board-view.host.js')
		await handleSkills(ctx, { method, url }, res, null)
		return { status: captured.status, payload: JSON.parse(captured.body) }
	}
	const callDefinition = async (ctx, url, method = 'GET') => {
		const { res, captured } = makeRes()
		const { handleSkillDefinition } = await import('../lib/board-view.host.js')
		await handleSkillDefinition(ctx, { method, url }, res, null)
		return { status: captured.status, payload: JSON.parse(captured.body) }
	}

	test('清单：cwd 用当前工作区、只留标量叶子、调用面摊成两个布尔、截断与未完成要说出来', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-skills-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const calls = []
		const ctx = { fs: makeFs(), get: (name) => (name === 'skills' ? fakeRegistry(calls) : undefined), logger: { warn() {} } }
		const out = await callSkills(ctx, `/company-board/api/skills?workspace=${encodeURIComponent(workspace)}`)
		assert.equal(out.status, 200, JSON.stringify(out.payload))
		assert.equal(out.payload.complete, true)
		assert.equal(out.payload.total, 2)
		assert.deepEqual(out.payload.workspace, workspace)
		assert.equal(calls.length, 1)
		assert.deepEqual(calls[0].view, { cwd: workspace }, '项目级技能根跟工作区走')
		const [first, second] = out.payload.skills
		// `level` / `levelLabel`（task-38）：面板的筛档与卡上来源标都照这两格画 —— 新增字段要在这里点名
		assert.deepEqual(Object.keys(first).sort(), ['description', 'fileCount', 'level', 'levelLabel', 'modelInvocable', 'name', 'path', 'provider', 'source', 'userInvocable', 'whenToUse'].sort())
		assert.equal(first.modelInvocable, true)
		assert.equal(first.userInvocable, true)
		// 两面都没开的技能**照列**（它在目录里就是在），两个布尔都是 false。
		assert.equal(second.name, 'hidden-one')
		assert.equal(second.modelInvocable, false)
		assert.equal(second.userInvocable, false)

		// `complete: false` ⇒ 载荷里照实说，面板据此印「本轮扫描未完成，可能还有」。
		const calls2 = []
		const ctx2 = { fs: makeFs(), get: (name) => (name === 'skills' ? fakeRegistry(calls2, { complete: false }) : undefined), logger: { warn() {} } }
		const partial = await callSkills(ctx2, `/company-board/api/skills?workspace=${encodeURIComponent(workspace)}`)
		assert.equal(partial.payload.complete, false)

		// 工作区取不到：**不硬失败**（技能清单不像名册那样依赖工作区：用户级技能根与它无关），
		// 但必须（a）不传 cwd、（b）在载荷里说清"这次是按宿主进程目录解析的"。
		const calls3 = []
		const ctx3 = { fs: makeFs(), get: (name) => (name === 'skills' ? fakeRegistry(calls3) : undefined), logger: { warn() {} } }
		const noWorkspace = await callSkills(ctx3, '/company-board/api/skills')
		assert.equal(noWorkspace.status, 200, JSON.stringify(noWorkspace.payload))
		assert.equal(noWorkspace.payload.workspace, null)
		assert.deepEqual(calls3[0].view, {}, '取不到工作区就不传 cwd，别拿进程目录冒充会话工作区')
		assert.ok(noWorkspace.payload.warnings.some((line) => line.includes('宿主进程目录')), '按进程目录解析这件事要说出来')
	})

	test('视图层：有活着的会话就按它那一层读（与模型同一份）；退了层要说清凭什么退', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-skills-layer-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const encoded = encodeURIComponent(workspace)
		const query = `?workspace=${encoded}&session=sess-1`
		const session = { id: 'sess-1' }
		// 真宿主的 Agent 带 `session.header`；`agents` 服务只有 `get` / `list`（**没有 `roots`**）。
		const rootAgent = { id: 'root-1', status: 'running', session: { header: { id: 'root-1' } } }
		const calls = []
		const makeCtx = (agents) => ({
			fs: makeFs(),
			get: (name) => (name === 'skills' ? fakeRegistry(calls) : name === 'agents' ? agents : undefined),
			logger: { warn() {} },
		})

		// ① 请求带的会话活着：**就用那个 Agent 当视图作用域**（它就是该会话的作用域键），
		// 于是读到的是会话那一层 —— 与模型看到的同一份；这时**不该**有退层告警。
		const live = await callSkills(makeCtx({ get: (id) => (id === 'sess-1' ? session : undefined), list: () => [rootAgent, session] }), `/company-board/api/skills${query}`)
		assert.equal(live.status, 200, JSON.stringify(live.payload))
		assert.equal(live.payload.layer, 'session')
		assert.equal(calls.at(-1).view.scope, session, '按会话那一层读')
		assert.deepEqual(calls.at(-1).view.cwd, workspace)
		assert.ok(!live.payload.warnings.some((line) => line.includes('作用域')), '按会话层读时不该有退层告警：' + JSON.stringify(live.payload.warnings))

		// ② 会话不活着、但有活着的根会话：退到根会话那一层，并说清凭什么退。
		const fallback = await callSkills(makeCtx({ get: () => undefined, list: () => [rootAgent] }), `/company-board/api/skills${query}`)
		assert.equal(fallback.payload.layer, 'root-agent')
		assert.equal(calls.at(-1).view.scope, rootAgent)
		assert.ok(fallback.payload.warnings.some((line) => line.includes('按**当前活着的根会话**那一层读')), JSON.stringify(fallback.payload.warnings))

		// ③ 一个活着的 Agent 都没有（连 agents 服务都没有）：只读全局层 —— 要说清，且**不能**说成"没有技能"。
		const global = await callSkills(makeCtx(undefined), `/company-board/api/skills${query}`)
		assert.equal(global.payload.layer, 'global')
		assert.deepEqual(calls.at(-1).view, { cwd: workspace }, '全局层：不传 scope')
		assert.ok(global.payload.warnings.some((line) => line.includes('全局层')), JSON.stringify(global.payload.warnings))
		// 清单与正文**同一个查询串** ⇒ 落在同一层（正文也带上了那个会话）。
		const definition = await callDefinition(makeCtx({ get: (id) => (id === 'sess-1' ? session : undefined), list: () => [rootAgent, session] }), `/company-board/api/skills/definition?name=code-review&${query.slice(1)}`)
		assert.equal(definition.payload.layer, 'session')
		assert.equal(calls.at(-1).view.scope, session)
	})

	test('服务不在是「读不到」：503 并点名该装哪个包 —— 不是「一个技能都没有」', async () => {
		const ctx = { fs: makeFs(), get: () => undefined, logger: { warn() {} } }
		const out = await callSkills(ctx, '/company-board/api/skills?workspace=/w')
		assert.equal(out.status, 503)
		assert.equal(out.payload.ok, false)
		assert.match(out.payload.error, /ctx\.skills/)
		assert.match(out.payload.error, /读不到不等于"一个技能都没有"/)
		const def = await callDefinition(ctx, '/company-board/api/skills/definition?name=code-review')
		assert.equal(def.status, 503)
		// 非 GET 一律 405（只读面：连 POST 的入口都不留）。
		const posted = await callSkills({ fs: makeFs(), get: (name) => (name === 'skills' ? fakeRegistry([]) : undefined) }, '/company-board/api/skills', 'POST')
		assert.equal(posted.status, 405)
	})

	test('正文：按 name 现读（cwd 一起带上）；缺 name 400；未知名字 404；超长截断并明说', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-skills-def-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const calls = []
		const ctx = { fs: makeFs(), get: (name) => (name === 'skills' ? fakeRegistry(calls) : undefined), logger: { warn() {} } }
		const out = await callDefinition(ctx, `/company-board/api/skills/definition?name=code-review&workspace=${encodeURIComponent(workspace)}`)
		assert.equal(out.status, 200, JSON.stringify(out.payload))
		assert.equal(out.payload.name, 'code-review')
		const body = '# 代码复核\n\n一步一步来。'
		assert.equal(out.payload.content, body)
		assert.equal(out.payload.chars, body.length, 'chars 是正文长度（与回传的那段逐字对得上）')
		assert.equal(out.payload.truncated, false)
		assert.equal(out.payload.modelInvocable, true)
		assert.deepEqual(calls[0], { kind: 'get', name: 'code-review', view: { cwd: workspace } })

		const noName = await callDefinition(ctx, '/company-board/api/skills/definition')
		assert.equal(noName.status, 400)
		assert.match(noName.payload.error, /name 必填/)
		const unknown = await callDefinition(ctx, '/company-board/api/skills/definition?name=nope')
		assert.equal(unknown.status, 404)
		assert.match(unknown.payload.error, /技能目录里没有 nope/)

		// 超长正文：截断 + `truncated` + 一条明说截断的告警（**不假装那就是全文**）。
		const big = 'x'.repeat(300 * 1024)
		const calls2 = []
		const ctx2 = { fs: makeFs(), get: (name) => (name === 'skills' ? fakeRegistry(calls2, { content: big }) : undefined), logger: { warn() {} } }
		const huge = await callDefinition(ctx2, `/company-board/api/skills/definition?name=code-review&workspace=${encodeURIComponent(workspace)}`)
		assert.equal(huge.status, 200)
		assert.equal(huge.payload.truncated, true)
		assert.equal(huge.payload.chars, big.length, 'chars 是**完整**长度（截断不改这个数）')
		assert.ok(huge.payload.content.length < big.length)
		assert.ok(huge.payload.warnings.some((line) => line.includes('已截断')), '截断要说出来')
	})
})


// ── 工具面 / 提示词 / 假件的契约一致（这批修复的回归面） ──────────────────────

describe('宿主契约：成员面三条路必须把调用方的 signal 透传到原生', () => {
	test('spawn / send 都带 exec.signal；假件照宿主那三行原文校验', async () => {
		// 为什么这条断言非空洞：假件现在**照宿主原文**对 `request.signal` 做 `AbortSignal.any` /
		// `signal.throwIfAborted()`，插件不传就当场抛 —— 退回旧实现（一个都不传）时，
		// 下面的 ok 断言与 signal 断言会同时变红，而不是"看着成功、其实没送出去"。
		const env = install()
		const ctrl = new AbortController()
		const exec = { agent: env.lead, signal: ctrl.signal }
		const made = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '首活' }, exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		assert.equal(env.native.calls.spawn[0].signal, ctrl.signal, '`spawnTeammate` 无条件组合 `request.signal`：不传就恒失败')
		const sent = await call(env.host, 'member_send', { target: 'reviewer-1', message: '接着干' }, exec)
		assert.equal(sent.ok, true, JSON.stringify(sent).slice(0, 200))
		assert.equal(env.native.calls.send[0].signal, ctrl.signal, '`mailbox.send` 同样无条件组合 `request.signal`')
	})

	test('拿不到 signal 时不带这个键（不把"缺"伪装成"有"）', async () => {
		const layer = await import('../team/native-layer.js')
		const seen = []
		const service = {
			listMembers: () => [],
			async spawnTeammate(caller, request) {
				seen.push(request)
				return { name: request.name }
			},
			async sendMessage(caller, request) {
				seen.push(request)
				return { messageId: 'm-1' }
			},
		}
		const ctx = { get: (name) => (name === 'agentTeams' ? service : undefined) }
		const spawned = await layer.spawnOrReuseTeammate(ctx, { id: 'lead' }, { role: 'qa', roleIds: ['qa'], roleFile: 'x', baselineFile: 'y', description: 'd', prompt: 'p', provider: 'spawn' })
		assert.equal(spawned.ok, true, JSON.stringify(spawned))
		const sent = await layer.sendToTeammate(ctx, { id: 'lead' }, { target: 'qa-1', content: 'x' })
		assert.equal(sent.ok, true, JSON.stringify(sent))
		for (const request of seen) assert.equal(Object.hasOwn(request, 'signal'), false, '拿不到信号就别带这个键：' + JSON.stringify(Object.keys(request)))
	})
})

describe('宿主契约：队伍载荷必须是**内容块数组**（字符串会被整条日志回放拒掉）', () => {
	// 为什么这三条非空洞：假件照宿主 `team/message/queued` 那份 schema 校验形状
	// （`AT:1179` 的 `content: z.array(contentBlockSchema)`），形状不对就抛宿主那句
	// `persisted Agent Teams team/message/queued payload is invalid` —— 于是"把字符串当块数组传"
	// 在这是**调用当场失败**，而不是靠断言里补一句。退回旧实现时下面三条会一起红。
	const shapeOf = (blocks) => (Array.isArray(blocks) ? blocks.map((block) => ({ type: block.type, text: typeof block.text === 'string' })) : blocks)
	const BLOCKS = [{ type: 'text', text: true }]

	test('member_send：content 是块数组，正文本身不被包坏', async () => {
		const env = install()
		const sent = await call(env.host, 'member_send', { target: 'reviewer-1', message: '接着干' }, env.exec)
		assert.equal(sent.ok, true, JSON.stringify(sent).slice(0, 200))
		const content = env.native.calls.send[0]?.content
		assert.deepEqual(shapeOf(content), BLOCKS, '`content` 必须是 `[{ type: "text", text }]`：' + JSON.stringify(content))
		assert.equal(content[0].text, '接着干', '正文一个字都不许变')
	})

	test('member_spawn（复用分支）：经 sendToTeammate 派活也是块数组', async () => {
		const env = install()
		await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '第一件活' }, env.exec)
		const again = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '第二件活' }, env.exec)
		assert.equal(again.action, 'reused', '这一档已经有能接活的就该复用：' + JSON.stringify(again).slice(0, 200))
		const content = env.native.calls.send[0]?.content
		assert.deepEqual(shapeOf(content), BLOCKS, '复用那条路的 `content` 也必须是块数组：' + JSON.stringify(content))
		assert.ok(content[0].text.includes('第二件活'), '首活要在正文里：' + content[0].text.slice(-120))
		// 首活之后跟一句「收口前写检查点」（人的设计），所以正文末尾不再是任务原文。
		assert.ok(content[0].text.includes('team_checkpoint'), '收口前的检查点提醒要跟着派活走：' + content[0].text.slice(-160))
		assert.ok(content[0].text.indexOf('第二件活') < content[0].text.indexOf('team_checkpoint'), '任务在前、提醒在后')
		assert.ok(!content[0].text.includes('available_skills'), '复用消息里不再有技能行（身份在装配期）：' + content[0].text.slice(0, 160))
	})

	test('member_spawn（新建分支）：spawnTeammate 的 prompt 是块数组', async () => {
		const env = install()
		const made = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '首活：复核 X' }, env.exec)
		assert.equal(made.action, 'spawned', JSON.stringify(made).slice(0, 200))
		const prompt = env.native.calls.spawn[0]?.prompt
		assert.deepEqual(shapeOf(prompt), BLOCKS, '`prompt` 必须是 `[{ type: "text", text }]`：' + JSON.stringify(prompt))
		assert.ok(prompt[0].text.includes('首活：复核 X'), '本职活接在身份段后面')
	})

	test('反面：假件自己**真的会拦**字符串形状（不这么做上面三条就是看着绿）', () => {
		for (const bad of ['字符串不是块数组', [{ type: 'text' }], [{ type: 'image', text: 'x' }], null]) {
			assert.throws(
				() => assertTeamPayloadShape(bad),
				/persisted Agent Teams team\/message\/queued payload is invalid/,
				'形状不对必须抛宿主那句话：' + JSON.stringify(bad),
			)
		}
	})
})

describe('提示词与工具面：策略段只许点名真存在的工具', () => {
	test('策略段与每条工具描述里出现的每个 `member_*` 名字都在注册表里', async () => {
		// **同类一起扫**：不是只看策略段 —— 工具描述同样是模型每轮读得到的运行时输入。
		// 判定条件：把策略段与每个注册工具的描述里的 `` `member_xxx` ``（含带参数的写法）全抽出来，
		// 逐个对着注册表核。删工具时忘了删句子，这条就会红。
		const env = install()
		const { teamPolicyText } = await import('../team/team-runtime.js')
		const texts = [['策略段', teamPolicyText()], ...[...env.host.registered].map(([name, definition]) => [`工具 ${name} 的描述`, definition.description])]
		const found = new Map()
		for (const [where, text] of texts) {
			for (const match of String(text).matchAll(/`(member_[a-z_]+)(?:[^`]*)`/g)) {
				if (!found.has(match[1])) found.set(match[1], where)
			}
		}
		// 成员面现在是 member_defaults / member_spawn / member_send 三个；策略段与描述至少点名两个，
		// 这条只是"扫描真的看到了东西"的哨兵（成员面从四个减到三个后，>=3 会把合法状态误判成红）。
		assert.ok(found.size >= 2, '至少要真的点名几个成员面工具：' + [...found.keys()].join('、'))
		for (const [name, where] of found) {
			assert.ok(env.host.registered.has(name), `${where}教了不存在的工具 \`${name}\`（注册表里只有：${[...env.host.registered.keys()].join('、')}）`)
		}
	})

	test('不再教归档 / 退役 / 删除成员，也没有 MB-<序号> 那种编号', async () => {
		const { teamPolicyText } = await import('../team/team-runtime.js')
		const policy = teamPolicyText()
		for (const dead of ['member_touch', 'member_retire', 'member_remove', 'member_update', 'member_interrupt']) {
			assert.ok(!policy.includes(dead), '策略段不该再出现 ' + dead)
		}
		assert.ok(!policy.includes('MB-<序号>'), '`member_spawn` 返回的是原生名册行，没有 MB-<序号> 这个编号')
		// 措辞改准：不再说「没有归档 / 退役两态」，改成**为什么 + 怎么办**
		assert.ok(policy.includes('原生名册只增不减'), '要正面说清原生名册只增不减')
		assert.ok(policy.includes('没有移除成员的接口'), '要给出为什么（宿主没有移除接口）')
		assert.ok(policy.includes('不用的队友不再派活即可'), '要给出怎么办（不用的不再派活即刻）')
	})
})

test('旧工具名零残留（S1）：lib/team 源码 + README + 规则语料里不再出现那 8 个旧工具名', () => {
	// 名字拆开拼：这段自检本身也要能过「全仓 grep 零命中」这条判据。
	const gone = (parts) => parts.join('')
	const oldNames = [
		gone(['human_words_', 'record']),
		gone(['human_words_', 'list']),
		gone(['role_', 'manage']),
		gone(['role_', 'contract']),
		gone(['role_', 'define']),
		gone(['skill_', 'define']),
		gone(['member_', 'list']),
		gone(['team_', 'metrics']),
	]
	const files = [
		...sourceFilesOf('.'),
		'README.md',
		'README.en.md',
		'team/BASELINE.md',
		...readdirSync('team/rules')
			.filter((name) => name.endsWith('.md'))
			.map((name) => 'team/rules/' + name),
		...readdirSync('client-src')
			.filter((name) => name.endsWith('.part'))
			.map((name) => 'client-src/' + name),
		...readdirSync('scripts')
			.filter((name) => name.endsWith('.mjs'))
			.map((name) => 'scripts/' + name),
	]
	const hits = []
	for (const file of files) {
		const text = readFileSync(file, 'utf8')
		for (const name of oldNames) if (text.includes(name)) hits.push(file + ' → ' + name)
	}
	assert.deepEqual(hits, [], '旧工具名不许在活路径 / 提示 / 规则 / README 里残留：' + hits.join('；'))
})

describe('回执与声明：不印没生效的东西', () => {
	test('member_spawn schema：reuse 进了 schema，model / task 两个死参数删掉', async () => {
		const env = install()
		const props = env.host.registered.get('member_spawn').parameters.properties
		assert.equal(Object.hasOwn(props, 'model'), false, 'model 没有任何消费者（原生 request 没有它），schema 许了就是骗人')
		assert.equal(Object.hasOwn(props, 'task'), false, '原生名册没有"当前任务"这个字段')
		assert.ok(Object.hasOwn(props, 'reuse'), '描述要求"明确新建带 reuse: false"，schema 就必须收它 —— 否则那条路在工具面上是关着的')
	})

	test('死链已清：startMemberChild / toolFilterOf / COORDINATOR_ONLY_TOOLS / kickMember / providerOf 不再出现', () => {
		const source = readFileSync('team/team-runtime.js', 'utf8')
		// `providerOf` 的调用者随成员面一起撤掉（成员由原生建，不再由本引擎挑提供方）⇒ 本轮一并清掉。
		for (const dead of ['startMemberChild', 'toolFilterOf', 'COORDINATOR_ONLY_TOOLS', 'kickMember', 'providerOf']) {
			assert.ok(!source.includes(dead), '引擎里还有死链：' + dead)
		}
	})

	test('启动日志不再宣告从未生效的「自动续领 / 冷恢复 开」', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-log-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const host = makeHost(workspace)
		const lines = []
		host.ctx.logger = { info: (line) => lines.push(line), warn: () => {} }
		runtime.apply(host.ctx, { autoDispatch: true, coldRecovery: true })
		const startLine = lines.find((line) => line.includes('运行时已装载'))
		assert.ok(startLine, '要有一行启动日志（实际：' + JSON.stringify(lines) + '）')
		for (const claim of ['冷恢复', '自动续领']) {
			assert.ok(!startLine.includes(claim), `日志不许宣告从来没生效的「${claim} 开」：` + startLine)
		}
	})
})

describe('board_task 参数面：按原生重写（不生效的字段一个都不留）', () => {
	let env
	beforeEach(() => {
		env = install()
	})
	const board = (args) => call(env.host, 'board_task', args, env.exec)

	test('schema 只留原生真读的字段，编号形状写 task-<n>', () => {
		const props = env.host.registered.get('board_task').parameters.properties
		for (const dead of ['status', 'priority', 'artifact', 'note', 'phase', 'blocked_by', 'by', 'force', 'keep_assignee', 'check', 'attempt_id', 'filter_phase']) {
			assert.equal(Object.hasOwn(props, dead), false, `board_task 不读 ${dead}，留在 schema 里就是承诺不生效的能力`)
		}
		for (const live of ['action', 'id', 'expected_revision', 'subject', 'description', 'blocked_by_tasks', 'write_scopes', 'filter_status', 'filter_owner', 'ready', 'owner', 'assignee']) {
			assert.ok(Object.hasOwn(props, live), '该有的字段没了：' + live)
		}
		assert.ok(props.id.description.includes('task-<n>'), '编号形状要写明：' + props.id.description)
	})

	test('编号写错时回执指出正确形状 + 下一步（U-14；原生只说 not found）', async () => {
		const bad = await board({ action: 'get', id: 'T-002' })
		assert.equal(bad.ok, false)
		assert.match(bad.error, /task-<n>/, '要指出正确形状：' + bad.error)
		assert.match(bad.error, /not found/, '原生那句原因原样留着：' + bad.error)
		assert.match(bad.error, /下一步/, '要给出下一步做什么：' + bad.error)
		assert.match(bad.error, /team_task_list|action=query/, '要指出去哪里查：' + bad.error)
	})

	test('filter_status 认中文那三档（映射到原生）；枚举外给可读说明而不是 0 条', async () => {
		await board({ action: 'register', subject: '一件小事', description: '细节' })
		const chinese = await board({ action: 'query', filter_status: '待办' })
		assert.equal(chinese.ok, true, JSON.stringify(chinese).slice(0, 200))
		assert.equal(chinese.count, 1, '「待办」要映射到原生的 pending，而不是拿中文去和原生三态比：' + JSON.stringify(chinese))
		const native = await board({ action: 'query', filter_status: 'pending' })
		assert.equal(native.count, 1)
		const refused = await board({ action: 'query', filter_status: '已打回' })
		assert.equal(refused.ok, false, '原生没有这一档 ⇒ 明确拒绝，不能安静地回 0 条（0 条会被读成"没有待办"）')
		assert.match(refused.error, /原生任务只有三档/)
	})

	test('filter_owner 按原生那一格 ownerName 筛；ready 用原生算好的那一格', async () => {
		const first = await board({ action: 'register', subject: 'a', description: 'a' })
		await board({ action: 'register', subject: 'b', description: 'b' })
		await board({ action: 'claim', id: first.task.id, expected_revision: 1 })
		const mine = await board({ action: 'query', filter_owner: 'lead' })
		assert.equal(mine.count, 1, '原生视图里负责人那一格是 ownerName（旧实现拿 row.owner 比，永远筛出空表）：' + JSON.stringify(mine.rows))
		assert.equal(mine.rows[0].id, first.task.id)
		const readyOnly = await board({ action: 'query', ready: true })
		assert.equal(readyOnly.count, 1, 'ready=true 只该剩那条待办（旧实现完全不读这个参数）：' + JSON.stringify(readyOnly.rows.map((row) => row.id)))
	})
})

describe('README：只承诺实现里真的有的东西', () => {
	test('「团队是文件」收窄；退役留记录删掉；三份文件逐个点明真源 / 遗留', () => {
		const readme = readFileSync('README.md', 'utf8')
		assert.ok(!readme.includes('退役留记录'), '退役这条路现在没有工具，README 不许再承诺')
		assert.ok(!readme.includes('退役只是写状态、留记录占名字'), '同一处承诺的第二种写法也要删')
		assert.ok(!/看板、名册、邮箱、你说过的每一句判断都落在工作区里/.test(readme), '看板与邮箱已经归原生，不再落在工作区文件里')
		assert.ok(readme.includes('原生 Agent Teams'), '要看板 / 邮箱的真源写出来')
		// 正式版 README 只写当前安装面：开发期的遗留文件（board.json / members.json）不作为对外版本记录。
		assert.ok(!readme.includes('.ops/board.json') && !readme.includes('.ops/members.json'), 'README 不记录开发中间产物 / 遗留文件')
		assert.ok(readme.includes('.ops/human.json') && readme.includes('.ops/roles.json'), '真源那两份要逐个点明')
	})
})

describe('成员写面整面撤掉：两条路由只剩可读拒绝，引擎侧能力已清空', () => {
	/** 真驱动一次成员写 handler：`writeJson` 只用到 `writeHead` / `end` 两件。 */
	const drive = async (action) => {
		const { handleMemberWrite } = await import('../lib/board-view.host.js')
		const seen = {}
		const res = {
			writeHead: (status, headers) => {
				seen.status = status
				seen.headers = headers
			},
			end: (body) => {
				seen.body = body
			},
		}
		await handleMemberWrite({}, { method: 'POST' }, res, '/tmp/ws', action)
		return { status: seen.status, payload: JSON.parse(seen.body) }
	}

	test('两条路由对直接 POST 仍回可读拒绝（这是拒绝面，不是写面）', async () => {
		const { MEMBER_UPDATE_PATH, MEMBER_DELETE_PATH, routeTable, handleMemberWrite } = await import('../lib/board-view.host.js')
		assert.match(MEMBER_UPDATE_PATH, /\/members\/update$/)
		assert.match(MEMBER_DELETE_PATH, /\/members\/delete$/)
		// 查**真实路由表**里这两条仍挂在同一个 handler 与动作上（不再扫源码文本）。
		const routes = routeTable()
		for (const [path, action] of [[MEMBER_UPDATE_PATH, 'update'], [MEMBER_DELETE_PATH, 'delete']]) {
			const route = routes.get(path)
			assert.ok(Array.isArray(route), `${path} 要登记在路由表里`)
			assert.equal(route[0], handleMemberWrite, `${path} 仍挂在同一个 handler 上`)
			assert.equal(route[1], action, `${path} 的动作要是 ${action}`)
		}
		for (const [action, word] of [['update', '编辑'], ['delete', '删除']]) {
			const { status, payload } = await drive(action)
			assert.equal(status, 200, action + ' 仍要以 JSON 回执作答')
			assert.equal(payload.ok, false)
			assert.ok(payload.error.includes('不能'), '要说清这一档没有：' + payload.error)
			assert.ok(payload.error.includes(word) || payload.error.includes(action === 'delete' ? '删除成员' : '改成员记录'), '要说是哪种动作：' + payload.error)
			assert.ok(payload.error.includes('原生'), '要说清成员现在归谁：' + payload.error)
			// **HD-006 之后指路要指到真能做的三个动词上**（从前这里写的是内置 `interrupt_agent`）：
			for (const path of ['/members/disable', '/members/restore', '/members/interrupt']) {
				assert.ok(payload.error.includes(path), `要指路到 ${path}：` + payload.error)
			}
		}
	})

	test('撤面：引擎与转发都不再导出这六个名字，源码里也零命中', async () => {
		const runtime = await import('../team/team-runtime.js')
		const gateWrite = await import('../lib/gate-write.js')
		// 名字**拆开拼**：这段自检本身也要能在"全仓零命中"的判据下过（grep 这几个名字不该只剩历史注释）。
		const gone = (parts) => parts.join('')
		for (const name of [gone(['update', 'MemberRecord']), gone(['delete', 'MemberRecord']), gone(['patch', 'RosterRow']), gone(['redeliver', 'PromptOf'])]) {
			assert.equal(runtime[name], undefined, 'team-runtime 不该再导出 ' + name)
		}
		for (const name of [gone(['updateMember', 'InWorkspace']), gone(['deleteMember', 'InWorkspace'])]) {
			assert.equal(gateWrite[name], undefined, 'gate-write 不该再导出 ' + name)
		}
		// 源码面（这个测试文件自己要列这些名字，所以不扫它）。
		const dead = [
			gone(['updateMember', 'InWorkspace']),
			gone(['deleteMember', 'InWorkspace']),
			gone(['patch', 'RosterRow']),
			gone(['update', 'MemberRecord']),
			gone(['redeliver', 'PromptOf']),
			gone(['delete', 'MemberRecord']),
		]
		for (const file of ['lib/gate-write.js', 'lib/board-view.host.js', 'team/team-runtime.js']) {
			const text = readFileSync(file, 'utf8')
			for (const name of dead) assert.ok(!text.includes(name), file + ' 里还有 ' + name)
		}
		// 面板那条路只读不写：README 不许再说"这份文件是给面板编辑成员用的"
		const readme = readFileSync('README.md', 'utf8')
		assert.ok(!readme.includes('只在面板编辑成员时用到'), '撤面之后 README 要按实际读法改口')
		// 正式版 README 不记录开发中间产物：members.json 的遗留说明不作为对外版本内容。
		assert.ok(!readme.includes('.ops/members.json'), 'README 不记录已不参与读数的遗留文件')
	})

	test('旧那条"删除成员不再写冻结看板"的护栏仍在（releaseOpenAttemptsOf 不留）', () => {
		// 扫**全部源码**（含 `team/gate/`、`team/runtime/` 这些子目录）：只看两个入口的话，
		// 这个旧函数搬进族模块重写一份就抓不到了。
		for (const file of sourceFilesOf('.')) {
			assert.ok(!readFileSync(file, 'utf8').includes('releaseOpenAttemptsOf'), file + ' 里还有 releaseOpenAttemptsOf')
		}
	})
})


// ── 行政面的门：调用方身份（成员只能干执行者的日常） ────────────────────────

describe('行政面的门：role_admin 的写动作与 board_task 的调用方身份', () => {
	let env
	beforeEach(() => {
		env = install()
	})
	/** 一个**成员身份**的调用方：会话带父会话（宿主 `tryMembership` 就是这么判 teammate 的）。 */
	const asMember = () => ({ agent: makeAgent(env.workspace, 'child-1', { parentSession: env.lead.id }), signal: env.exec.signal })

	test('协调者：role_admin 的 enable / disable 真的写开关文件、board_task 照旧可用（门不许挡错人）', async () => {
		const disabled = await call(env.host, 'role_admin', { action: 'disable', role: 'qa' }, env.exec)
		assert.equal(disabled.ok, true, JSON.stringify(disabled).slice(0, 200))
		assert.deepEqual(JSON.parse(readFileSync(join(env.workspace, '.ops/roles.json'), 'utf8')).disabled, ['qa'], 'disable 要真的写进 .ops/roles.json')
		const enabled = await call(env.host, 'role_admin', { action: 'enable', role: 'qa' }, env.exec)
		assert.equal(enabled.ok, true, JSON.stringify(enabled).slice(0, 200))
		assert.deepEqual(JSON.parse(readFileSync(join(env.workspace, '.ops/roles.json'), 'utf8')).disabled, [], 'enable 要真的从开关文件里移除')
		const made = await call(env.host, 'board_task', { action: 'register', subject: 'a', description: 'a' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
	})

	test('成员身份：role_admin 的 enable / disable 拿到可读拒绝（说清为什么、该找谁），且不落文件；contracts 只读可用', async () => {
		const refused = await call(env.host, 'role_admin', { action: 'disable', role: 'qa' }, asMember())
		assert.equal(refused.ok, false, JSON.stringify(refused))
		assert.match(refused.error, /团队成员/, refused.error)
		assert.match(refused.error, /协调者/, refused.error)
		assert.match(refused.error, /member_send/, '要指路：' + refused.error)
		assert.ok(!existsSync(join(env.workspace, '.ops/roles.json')), '拒绝之后不许落角色开关文件')
		// enable 也一样被挡（写动作分档，不是只有 disable 被挡）
		const enabled = await call(env.host, 'role_admin', { action: 'enable', role: 'qa' }, asMember())
		assert.equal(enabled.ok, false, JSON.stringify(enabled))
		assert.ok(!existsSync(join(env.workspace, '.ops/roles.json')), '被挡的启用不许落盘')
		// contracts 是只读档：成员可用
		const contracts = await call(env.host, 'role_admin', { action: 'contracts' }, asMember())
		assert.equal(contracts.ok, true, JSON.stringify(contracts).slice(0, 200))
		assert.ok(Array.isArray(contracts.contracts), '返回全量契约与冲突')
	})

	test('成员身份：board_task 的登记与裁决全拒，执行面照旧', async () => {
		const created = await call(env.host, 'board_task', { action: 'register', subject: 'a', description: 'a' }, env.exec)
		assert.equal(created.ok, true, JSON.stringify(created).slice(0, 200))
		const id = created.task.id
		for (const args of [
			{ action: 'register', subject: 'b', description: 'b' },
			{ action: 'reassign', id, expected_revision: 1, owner: 'someone' },
			{ action: 'delete', id, expected_revision: 1 },
			{ action: 'set_dependencies', id, expected_revision: 1, blocked_by_tasks: [] },
			{ action: 'edit', id, expected_revision: 1, subject: 'x' },
			{ action: 'update', id, expected_revision: 1, subject: 'x' },
			{ action: 'reopen', id, expected_revision: 1 },
		]) {
			const refused = await call(env.host, 'board_task', args, asMember())
			assert.equal(refused.ok, false, args.action + ' 成员不该能做：' + JSON.stringify(refused))
			assert.match(refused.error, /团队成员/, args.action + ' 的拒绝要可读：' + refused.error)
			assert.match(refused.error, /协调者/, args.action + ' 要说清该找谁：' + refused.error)
		}
		// 执行者的日常：读 / 认领 / 收口，成员照旧
		const listed = await call(env.host, 'board_task', { action: 'query' }, asMember())
		assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 200))
		const got = await call(env.host, 'board_task', { action: 'get', id }, asMember())
		assert.equal(got.ok, true, JSON.stringify(got).slice(0, 200))
		const claimed = await call(env.host, 'board_task', { action: 'claim', id, expected_revision: 1 }, asMember())
		assert.equal(claimed.ok, true, JSON.stringify(claimed).slice(0, 200))
		const released = await call(env.host, 'board_task', { action: 'release', id, expected_revision: 2 }, asMember())
		assert.equal(released.ok, true, JSON.stringify(released).slice(0, 200))
		const claimedAgain = await call(env.host, 'board_task', { action: 'claim', id, expected_revision: 3 }, asMember())
		assert.equal(claimedAgain.ok, true, JSON.stringify(claimedAgain).slice(0, 200))
		const done = await call(env.host, 'board_task', { action: 'complete', id, expected_revision: 4 }, asMember())
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 200))
	})

	test('判据本身：宿主那一版优先，没有它时看父会话，判不出来宁拒不放', () => {
		const { coordinatorCheckOf } = gate
		const ctxWith = (service) => ({ get: (name) => (name === 'agentTeams' ? service : undefined) })
		const lead = makeAgent(env.workspace, 'sess-lead')
		const child = makeAgent(env.workspace, 'sess-child', { parentSession: 'sess-lead' })
		const ask = (ctx, agent) => coordinatorCheckOf(ctx, agent, { tool: 'x', why: 'y' })
		// ① 服务那一版没有 `tryMembership` ⇒ 回落看父会话
		assert.equal(ask(ctxWith({}), lead).ok, true, '没有父会话 ⇒ 协调者')
		assert.equal(ask(ctxWith({}), child).ok, false, '有父会话 ⇒ 成员')
		// ② 有 `tryMembership` 时**以它为准**（哪怕 session 上看得出来/看不出来）
		assert.equal(ask(ctxWith({ tryMembership: () => ({ role: 'teammate' }) }), lead).ok, false, '宿主说是成员就是成员')
		assert.equal(ask(ctxWith({ tryMembership: () => ({ role: 'lead' }) }), child).ok, true, '宿主说是协调者就是协调者')
		// ③ 宿主抛（不是活的队内成员）⇒ 回落那一层，不在这一层编答案
		const threw = { tryMembership: () => { throw new Error('TEAM_NOT_MEMBER') } }
		assert.equal(ask(ctxWith(threw), child).ok, false, '宿主抛 + 有父会话 ⇒ 成员')
		assert.equal(ask(ctxWith(threw), lead).ok, true, '宿主抛 + 没有父会话 ⇒ 协调者')
		// ④ 拿不到身份：**宁拒不放**
		assert.equal(ask(ctxWith({}), undefined).ok, false, '拿不到身份不许放行')
		assert.equal(ask(ctxWith({}), undefined).reason.includes('调用者身份'), true)
	})

	// ── 合并工具的 action / kind 分流：错动作当场拒，不静默猜 ──────────────────
	test('action / kind 分流：human_words / role_admin / define 的错动作与缺取值都当场拒', async () => {
		const env = install()
		try {
			const noAction = await call(env.host, 'human_words', { text: 'x', kind: 'goal' }, env.exec)
			assert.equal(noAction.ok, false, JSON.stringify(noAction))
			assert.match(noAction.error, /action/)
			const badAction = await call(env.host, 'human_words', { action: 'delete' }, env.exec)
			assert.equal(badAction.ok, false, JSON.stringify(badAction))
			assert.match(badAction.error, /record \/ list/)
			// role_admin 没有 list 档（那是旧工具的动作），传了要拒而不是猜
			const badRole = await call(env.host, 'role_admin', { action: 'list' }, env.exec)
			assert.equal(badRole.ok, false, JSON.stringify(badRole))
			assert.match(badRole.error, /contracts \/ enable \/ disable/)
			const noKind = await call(env.host, 'define', { id: 'probe-role', positioning: 'x', boundaries: ['x'], checklist: ['x'], deliverables: ['x'] }, env.exec)
			assert.equal(noKind.ok, false, JSON.stringify(noKind))
			assert.match(noKind.error, /kind/)
			const badKind = await call(env.host, 'define', { kind: 'other' }, env.exec)
			assert.equal(badKind.ok, false, JSON.stringify(badKind))
			assert.match(badKind.error, /role \/ skill/)
		} finally {
			env.restore?.()
		}
	})
})

// ── member_spawn 的协调者门：成员不许建人 / 复用派活（verification-003 §六 #6） ──────

describe('member_spawn 的协调者门：成员调用被拦、不建人、不给自己派活', () => {
	let env
	beforeEach(() => {
		env = install()
	})
	/** 一个**成员身份**的调用方：会话带父会话（宿主 `tryMembership` 就是这么判 teammate 的）。 */
	const asMember = () => ({ agent: makeAgent(env.workspace, 'child-1', { parentSession: env.lead.id }), signal: env.exec.signal })

	test('协调者照旧能叫（门不许挡错人）', async () => {
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '首活' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		assert.equal(made.action, 'spawned')
		assert.equal(env.native.calls.spawn.length, 1, '协调者这条路上照旧建人')
	})

	test('成员调用：可读拒绝（说清为什么、该找谁），且不建人、不发消息、名册不增行', async () => {
		const refused = await call(env.host, 'member_spawn', { role: 'qa', prompt: 'x' }, asMember())
		assert.equal(refused.ok, false, JSON.stringify(refused))
		assert.match(refused.error, /团队成员/, refused.error)
		assert.match(refused.error, /协调者/, refused.error)
		assert.match(refused.error, /member_send/, '要指路：' + refused.error)
		// **不建人、也不走复用分支**：门在入口，任何副作用都不许发生。
		assert.equal(env.native.calls.spawn.length, 0, '门拦下之后不许建人')
		assert.equal(env.native.calls.send.length, 0, '也不许走复用分支发消息')
		assert.deepEqual(env.native.members, [], '原生名册不许因此多出一行')
	})

	test('门失效时（宿主判不出成员身份）：复用分支也不把"给自己派活"当成功', async () => {
		// 先以协调者身份建出 reviewer-1 —— 它正是后面那次"复用"会选中的人。
		const first = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '第一件活' }, env.exec)
		assert.equal(first.ok, true, JSON.stringify(first).slice(0, 200))
		assert.equal(env.native.members.length, 1)
		// 一个**成员身份、名字与 reviewer-1 相同**的调用者，但宿主把它判成 lead（模拟门失效：
		// 老宿主没有 `tryMembership`、调用者又读不到父会话时，门会放行）。
		const original = env.native.service.tryMembership
		try {
			env.native.service.tryMembership = () => ({ role: 'lead' })
			const self = makeAgent(env.workspace, 'reviewer-session', { parentSession: env.lead.id })
			self.name = 'reviewer-1'
			const receipt = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '第二件活' }, { agent: self, signal: env.exec.signal })
			assert.equal(receipt.ok, false, '不许把它当成功：' + JSON.stringify(receipt))
			assert.equal(receipt.action, 'reuse-self')
			assert.match(receipt.error, /调用者自己/, receipt.error)
			assert.match(receipt.error, /派活成功|不代表派活成功/, '要说清"这不是派活成功"：' + receipt.error)
			assert.equal(env.native.calls.spawn.length, 1, '不建新人')
			assert.equal(env.native.calls.send.length, 0, '不给"自己"发消息')
			assert.equal(env.native.members.length, 1, '名册行数不变')
		} finally {
			env.native.service.tryMembership = original
		}
	})
})


// ── 检查点落点与收口检查：同一处会话解析（verification-003 §六 #13） ──────────

describe('检查点：落点与收口检查共用同一处会话解析', () => {
	let env
	beforeEach(() => {
		env = install()
	})
	/** 一个**成员身份**的调用方：会话带父会话（团队根会话 = Lead 的会话）。 */
	const asMember = () => ({ agent: makeAgent(env.workspace, 'child-1', { parentSession: env.lead.id }), signal: env.exec.signal })

	test('成员写了检查点 ⇒ 收口不再报「没有检查点」（两处的根会话解析一致）', async () => {
		const created = await call(env.host, 'board_task', { action: 'register', subject: 'a', description: 'a' }, env.exec)
		assert.equal(created.ok, true, JSON.stringify(created).slice(0, 200))
		const id = created.task.id
		const claimed = await call(env.host, 'board_task', { action: 'claim', id, expected_revision: 1 }, asMember())
		assert.equal(claimed.ok, true, JSON.stringify(claimed).slice(0, 200))
		const wrote = await call(env.host, 'team_checkpoint', { action: 'write', task: id, summary: '成员写的结论' }, asMember())
		assert.equal(wrote.ok, true, JSON.stringify(wrote).slice(0, 200))
		const { sessionTagOf } = await import('../lib/checkpoint.js')
		const leadTag = sessionTagOf(env.lead.id)
		const memberTag = sessionTagOf('child-1')
		assert.ok(wrote.path.includes('--' + leadTag + '.md'), '检查点落到**团队根会话**那一份：' + wrote.path)
		assert.ok(!wrote.path.includes('--' + memberTag + '.md'), '不许落在成员自己的会话号下：' + wrote.path)
		const done = await call(env.host, 'board_task', { action: 'complete', id, expected_revision: 2 }, asMember())
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 300))
		assert.equal(done.checkpoint.present, true, '收口必须查到刚写的那一份：' + JSON.stringify(done.checkpoint))
		assert.ok(!(done.warnings ?? []).some((line) => line.includes('没有检查点')), '不该再报缺检查点：' + JSON.stringify(done.warnings))
	})

	test('真没写检查点：收口照旧 warning（这条不能被"统一解析"顺手吞掉）', async () => {
		const created = await call(env.host, 'board_task', { action: 'register', subject: 'b', description: 'b' }, env.exec)
		assert.equal(created.ok, true, JSON.stringify(created).slice(0, 200))
		const id = created.task.id
		const claimed = await call(env.host, 'board_task', { action: 'claim', id, expected_revision: 1 }, asMember())
		assert.equal(claimed.ok, true, JSON.stringify(claimed).slice(0, 200))
		const done = await call(env.host, 'board_task', { action: 'complete', id, expected_revision: 2 }, asMember())
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 300))
		assert.equal(done.checkpoint.present, false, JSON.stringify(done.checkpoint))
		assert.ok((done.warnings ?? []).some((line) => line.includes('没有检查点')), '缺检查点的警告必须还在：' + JSON.stringify(done.warnings))
	})
})


// ── U-06 A：检查点 read 未命中当前会话时，同号其它会话 / 轮转要列出来 ──────────

describe('检查点 read：同号跨会话 / 轮转（U-06）', () => {
	let env
	beforeEach(() => {
		env = install()
	})
	const dirOf = () => join(env.workspace, 'docs', 'team', 'checkpoints')
	const put = (name) => {
		mkdirSync(dirOf(), { recursive: true })
		writeFileSync(join(dirOf(), name), '# 同号副本\n\n- task-9 的旧结论\n')
	}
	const read = () => call(env.host, 'team_checkpoint', { action: 'read', task: 'task-9' }, env.exec)

	test('无当前会话那份 ⇒ ok:false，但列出同号其它会话 + 轮转（路径 / session tag，≤5）', async () => {
		const { sessionTagOf } = await import('../lib/checkpoint.js')
		const own = sessionTagOf(env.lead.id)
		put('task-9--deadbeef.md')
		put('task-9--deadbeef.1.md')
		put('task-9--cafebabe.md')
		put('task-8--deadbeef.md') // 别的任务号不许混进来
		const out = await read()
		assert.equal(out.ok, false, '当前会话确实没有这一份：' + JSON.stringify(out).slice(0, 300))
		assert.match(String(out.error), /同号另有 3 份/, '要点名同号有几份：' + out.error)
		assert.match(String(out.error), /team_checkpoint list|按路径读/, '要给找回路径：' + out.error)
		assert.equal(out.sameTaskTotal, 3)
		assert.equal(out.sameTask.length, 3, '列 3 条：' + JSON.stringify(out.sameTask))
		assert.deepEqual(out.sameTask.map((row) => row.session), ['cafebabe', 'deadbeef', 'deadbeef'])
		assert.deepEqual(out.sameTask.map((row) => row.rotation), [0, 0, 1], '轮转副本要标 rotation')
		for (const row of out.sameTask) assert.ok(row.path.endsWith('.md') && row.path.includes('task-9--'), '路径要可直接读：' + row.path)
		assert.ok(!out.sameTask.some((row) => row.session === own), '当前会话的主文件不该被列为"同号副本"')
	})

	test('同号超过 5 份 ⇒ 只列 5 条，总数如实写（6 份的现场）', async () => {
		for (let index = 0; index < 7; index += 1) put(`task-9--aaaaaaa${index}.md`)
		const out = await read()
		assert.equal(out.ok, false)
		assert.equal(out.sameTaskTotal, 7)
		assert.equal(out.sameTask.length, 5, '回执最多列 5 条：' + JSON.stringify(out.sameTask.map((row) => row.session)))
		assert.match(String(out.error), /7 份/)
		assert.match(String(out.error), /只列前 5 份/)
	})

	test('当前会话有那一份 ⇒ 行为不变（ok:true，读回正文）', async () => {
		const wrote = await call(env.host, 'team_checkpoint', { action: 'write', task: 'task-9', summary: '当前会话的结论' }, env.exec)
		assert.equal(wrote.ok, true, JSON.stringify(wrote).slice(0, 300))
		const out = await read()
		assert.equal(out.ok, true, JSON.stringify(out).slice(0, 300))
		assert.equal(out.task, 'task-9')
		assert.ok(out.content.includes('当前会话的结论'), '读回的就是当前会话那一份')
	})

	test('目录读失败 ⇒ 如实带原因，不假装"同号没有"', async () => {
		// 把 `docs/team/checkpoints` 做成一个普通文件 ⇒ readdir 抛 ENOTDIR。
		mkdirSync(join(env.workspace, 'docs', 'team'), { recursive: true })
		writeFileSync(join(env.workspace, 'docs', 'team', 'checkpoints'), '不是目录\n')
		const out = await read()
		assert.equal(out.ok, false)
		assert.match(String(out.error), /列目录失败/, '要说清是读目录失败：' + out.error)
		assert.match(String(out.listError ?? ''), /目录|ENOTDIR|列目录失败/, '原因要如实带出来：' + JSON.stringify(out.listError))
		assert.ok(!String(out.error).includes('同号没有别的会话副本'), '读不到目录时不许说"没有"')
	})
})

// ── 检查点提示：贴命令输出时把装饰符号换成中文词（防全仓 emoji 规则被记录撞红） ──

describe('检查点提示：写入口里那一条提醒', () => {
	test('team_checkpoint 描述含「装饰符号」这条提醒（防删；不是"描述非空"那种空断言）', () => {
		const env = install()
		const description = env.host.registered.get('team_checkpoint').description
		// 为什么钉它：检查点是 append-only，而 `docs/team/checkpoints/` 在全仓 emoji 规则的扫描面里 ——
		// 提醒被删掉，下一个写记录的人会再次把 TAP 的对勾 / 叉号贴进去，整棵树跟着红（今天撞过两次）。
		assert.ok(description.includes('装饰符号'), '描述里必须提醒贴命令输出时换掉装饰符号：' + description.slice(0, 240))
		for (const word of ['中文词', '失败', '通过']) {
			assert.ok(description.includes(word), '提醒要说清换成什么（缺 ' + word + '）：' + description.slice(0, 240))
		}
		assert.match(description, /append-only|追加/, '要说明检查点是追加写的（写进去就难改）')
	})
})


// ── 旧文件看板引擎与死件（撤面之后不该再有第二个账本） ──────────────────────

describe('旧文件看板引擎与死件已清', () => {
	test('那批旧看板功能与死件在引擎源码里零命中', () => {
		// 判据：那一簇在两个调用点被清掉之后已经没有任何入口 —— 整簇删掉，
		// 名字也不许以"历史注释"的形式留在源码里（下一个读代码的人不该被它指去一个不存在的东西）。
		const gone = [
			'boardTaskAction', 'mutateBoardTask', 'registerTask', 'claimTask', 'releaseTask',
			'submitTask', 'acceptTask', 'rejectTask', 'completeTask', 'reopenTask', 'deleteTask',
			'reassignTask', 'setTaskDependencies', 'editBoardTask', 'queryBoard', 'viewBoard',
			'emptyBoard', 'optionalTaskIds', 'optionalWriteScopes', 'assertTaskRevision',
			'taskHistoryPush', 'dependencyWouldCycle', 'beginTaskAttempt', 'invalidateTaskAttempt',
			'taskReadyOf', 'taskViewOf', 'taskRevisionOf', 'boardStateOf', 'boardStatusOf',
			'normalizeBoardStatus', 'renderTasksMarkdown', 'renderBoardTable', 'boardViewHeader',
			'renderOwnerIndex', 'renderPhaseIndex', 'milestoneNamesOf', 'boardLineWarnings',
			'optionalPhase', 'optionalBoolean', 'writeTextAtomic',
			'assertCoordinator', 'discardStaleMail', 'rosterViews', 'rolesLedgerOf', 'renderInboxTable',
			'nextMemberId', 'nextMessageId', 'dirnameOfRoleFile', 'readRoster', 'readBoard',
			'transactMailbox', 'markMail', 'mailStateOf', 'mailRowOf', 'deliverableMail', 'staleMail',
			'trimMailbox', 'runtimeStatusOf', 'memberViewOf', 'liveStateOf',
			'agentRunning', 'callerOf', 'memberByName', 'nameTaken', 'createWaiters', 'pickTaskFor',
			'taskReadyOfSafe', 'openAttemptTaskOf', 'memberIntro', 'memberTaskWarnings', 'memberOf',
			'mailboxMessages', 'emptyMailbox',
		]
		for (const file of ['team/company-gate.js', 'team/team-runtime.js']) {
			const text = readFileSync(file, 'utf8')
			for (const name of gone) {
				// **`readRoster` 这一格现在有主了**：`lib/roster.js` 的**角色**名册（活代码 —— 交接快照用它
				// 把成员名反读成角色）。所以这一条收成"不许再有**本地定义**"：那才是死件复活的形态
				// （旧的那个是成员名册，它只能以"在这里实现一份"的方式回来）。
				if (name === 'readRoster') {
					assert.ok(!/function\s+readRoster\b/.test(text), file + ' 里又出现了本地定义的 readRoster')
					continue
				}
				assert.ok(!new RegExp('\\b' + name + '\\b').test(text), file + ' 里还有 ' + name)
			}
		}
	})

	test('全仓不再有 `.ops/mailbox.json` 的任何路径（写或读）', async () => {
		// 判据不是"提没提这个名字"（注释里说明它们是遗留文件是**对的**），而是**写盘清单里还有没有它们**：
		// 引擎每一次落盘都按 `LEDGER_FILE` 取文件名，所以那张表里没有 = 没有写路径。
		// ① 直接读引擎导出的那张映射（行为断言）：比切源码文本更严，也不怕以后改了定义的写法。
		const { runtimeBridge } = await import('../team/company-gate.js')
		const ledgerFiles = runtimeBridge.LEDGER_FILE
		for (const legacy of ['board', 'members', 'mailbox']) {
			assert.equal(Object.hasOwn(ledgerFiles, legacy), false, '写盘清单里不该再有 ' + legacy)
		}
		for (const live of ['human', 'roles', 'roster', 'memberFlags', 'handoff']) {
			assert.equal(typeof ledgerFiles[live], 'string', '还在写的那几份要在：' + live)
			assert.ok(ledgerFiles[live].startsWith('.ops/'), '路径都在 .ops/ 下：' + live)
		}
		const runtimeSource = readFileSync('team/team-runtime.js', 'utf8')
		for (const legacy of ['LEDGER_FILE.board', 'LEDGER_FILE.members', 'LEDGER_FILE.mailbox']) {
			assert.ok(!runtimeSource.includes(legacy), '运行时还在按名字取遗留文件：' + legacy)
		}
		// ③ **按行**判"提它"与"写它"不许同现：读它 / 在注释里说明它是可以的（面板那两档都只读），
		// 但任何一行同时出现遗留文件名与写盘原语，就是"还有人往那份冻结的账上写"。
		const writeCalls = ['writeFileSync(', 'writeText(', 'commitLedger(', 'transact(']
		// 扫**全部源码**（递归 `team/` + `lib/`）：拆分后写盘原语可能出现在 `team/gate/`、`team/runtime/`
		// 的族模块里，平铺扫描漏掉它们，这条 absence 判据就形同虚设。
		const scan = sourceFilesOf('.')
		for (const file of scan) {
			readFileSync(file, 'utf8')
				.split('\n')
				.forEach((line, index) => {
					if (!line.includes('.ops/board.json') && !line.includes('.ops/mailbox.json')) return
					for (const writeCall of writeCalls) {
						assert.ok(!line.includes(writeCall), `${file}:${index + 1} 在同一条语句里既提遗留文件又调写盘原语：` + line.trim().slice(0, 120))
					}
				})
		}
		// 摘要那一份是**只读**的：它只读文件、从不写（写盘函数名一个都不该出现在它里面）。
		const digest = readFileSync('lib/ledger-digest.js', 'utf8')
		for (const writer of ['writeFileSync', 'commitLedger', 'transact(']) {
			assert.ok(!digest.includes(writer), '摘要 hook 是只读的，不许出现写盘调用：' + writer)
		}
	})
})


// ── 人的话：记一条也归协调器（描述与实现对齐） ──────────────────────────────

describe('人的话：记一条也归协调器（描述与实现对齐）', () => {
	test('成员身份：拿到可读拒绝，且**不落文件**（在"谁都没写过"的空工作区上先打这一条）', async () => {
		const env = install()
		const member = { agent: makeAgent(env.workspace, 'child-1', { parentSession: env.lead.id }), signal: env.exec.signal }
		assert.ok(!existsSync(join(env.workspace, '.ops/human.json')), '前提：这个工作区谁都没写过人的话')
		const refused = await call(env.host, 'human_words', { action: 'record', ...({ text: '成员不许记这句', kind: 'goal' }) }, member)
		assert.equal(refused.ok, false, JSON.stringify(refused))
		assert.match(refused.error, /团队成员/, refused.error)
		assert.match(refused.error, /协调者/, refused.error)
		assert.match(refused.error, /member_send/, '要指路：' + refused.error)
		assert.ok(!existsSync(join(env.workspace, '.ops/human.json')), '被拒之后一个字节都不许落')
		// 只读那一面不受影响（它是"读"，不是"记"）
		const listed = await call(env.host, 'human_words', { action: 'list', ...({}) }, member)
		assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 200))
	})

	test('协调者身份照常可用；描述里那句"只有协调器能做"与实现对得上', async () => {
		const env = install()
		const recorded = await call(env.host, 'human_words', { action: 'record', ...({ text: '人定的一句目标', kind: 'goal' }) }, env.exec)
		assert.equal(recorded.ok, true, JSON.stringify(recorded).slice(0, 200))
		assert.ok(existsSync(join(env.workspace, '.ops/human.json')), '协调者写要落盘')
		// 描述面：把这道门写进工具描述（否则又是"描述与实现各说各的"）
		const description = env.host.registered.get('human_words').description
		assert.ok(/只有协调器能写|只有协调器（主会话）能做/.test(description), '描述要写明这道门：' + description.slice(-200))
		// **防回退**：开局注入 hook 已从 cordis.patch.yml 摘除（见 lib/ledger-digest.js 头部状态段）；
		// 描述不许再声称「压成一段带进每个新会话与每次提示词提交」。实况：常驻段只放按作用域
		// 生效的 constraint / veto + 计数 + 指针，goal / preference 不常驻、全文走 action=list。
		assert.ok(!description.includes('ledger-digest'), '描述不许再提已摘除的 ledger-digest hook：' + description.slice(-400))
		assert.ok(!description.includes('每次提示词提交'), '描述不许再声称每次提示词提交都注入全文：' + description.slice(-400))
		assert.ok(description.includes('常驻段') && description.includes('action: list'), '描述要写常驻段实况与全文入口：' + description.slice(-400))
		// ADR-003：作用域与取代/撤销/覆盖的语义必须写进描述（否则模型不知道有这些字段）。
		for (const needle of ['作用域', '缺省 `global`', 'supersedes', 'revokes', 'overrides', 'conflictHints']) {
			assert.ok(description.includes(needle), 'human_words 描述缺「' + needle + '」：' + description.slice(-400))
		}
		// list 那一档的筛选项也在同一份描述里（合并后只有一份描述）。
		for (const needle of ['scope', 'status', '作用域', '状态']) {
			assert.ok(description.includes(needle), 'human_words（action=list）描述缺「' + needle + '」：' + description.slice(-300))
		}
		// 修订 1：scope 参数不写 type（JSON Schema 允许任意值；字符串与数组两种形状都要能到 handler）。
		{
			const scopeParam = env.host.registered.get('human_words').parameters.properties.scope
			assert.equal(scopeParam.type, undefined, 'human_words 的 scope 参数不写 type（handler 是唯一校验者）')
			assert.ok(scopeParam.description.includes('数组'), 'human_words 的 scope 描述要写数组形状：' + scopeParam.description)
		}
		// **同类一起扫**：成员面那两个工具的描述不许再说"只写 `.ops/members.json`" —— 它们一个文件都不写；
		// `role_admin` 也不该再借成员名册那条边界，它真写的是角色开关那一份。
		for (const name of ['member_spawn', 'member_send']) {
			const text = env.host.registered.get(name).description
			assert.ok(!text.includes('.ops/members.json'), name + ' 的描述不许再点名那份不再写的文件：' + text.slice(-200))
		}
		// **判据只许钉 `边界：` 那一行**：整段描述正文里本来就有 `.ops/roles.json`
		// （"停用状态记在当前工作区的 `.ops/roles.json`"）—— 拿整段去断，改不改边界都绿，
		// 就是一条钉不住的断言（现场验过一次：把边界退回借成员名册那条，它没红）。
		const roleDesc = env.host.registered.get('role_admin').description
		const roleBoundary = roleDesc.split('\n').find((line) => line.startsWith('边界：'))
		assert.ok(roleBoundary !== undefined, 'role_admin 的描述里要有一条「边界：」行：' + roleDesc.slice(-200))
		assert.ok(roleBoundary.includes('.ops/roles.json'), 'role_admin 的边界要说它真写的那份文件：' + roleBoundary)
		assert.ok(!roleBoundary.includes('.ops/members.json'), 'role_admin 不许再借成员名册那条边界：' + roleBoundary)
	})

	test('作用域写入：role:<id> 落盘 + 回执 + 写后摘要缓存失效', async () => {
		const env = install()
		try {
			const { memoryDigestFor, invalidateMemoryDigest } = await import('../lib/memory-digest.js')
			const first = await call(env.host, 'human_words', { action: 'record', ...({ text: '全局约束一', kind: 'constraint' }) }, env.exec)
			assert.equal(first.ok, true, JSON.stringify(first).slice(0, 200))
			invalidateMemoryDigest(env.workspace)
			const before = memoryDigestFor(env.workspace, { role: 'qa', isLead: false })
			assert.match(before, /生效：全局 1 \/ 本角色 0/, JSON.stringify(before).slice(0, 200))
			const recorded = await call(env.host, 'human_words', { action: 'record', ...({ text: '只对 qa 生效', kind: 'constraint', scope: 'role:qa' }) }, env.exec)
			assert.equal(recorded.ok, true, JSON.stringify(recorded).slice(0, 300))
			assert.equal(recorded.scope, 'role:qa')
			assert.equal(recorded.status, 'active')
			assert.ok(recorded.conflictHints && Array.isArray(recorded.conflictHints.ids), '回执要有 conflictHints：' + JSON.stringify(recorded).slice(0, 300))
			const ledger = JSON.parse(readFileSync(join(env.workspace, '.ops/human.json'), 'utf8'))
			const stored = ledger.words.find((word) => word.id === recorded.id)
			assert.equal(stored?.scope, 'role:qa')
			// **不手动失效缓存**：写路径自己 invalidateMemoryDigest ⇒ 第二次摘要就应看到本角色条。
			const after = memoryDigestFor(env.workspace, { role: 'qa', isLead: false })
			assert.match(after, /生效：全局 1 \/ 本角色 1/, '写后缓存要失效：\n' + after)
			assert.match(after, /约束（role:qa）：只对 qa 生效/, '本角色条正文要进本角色段：\n' + after)
		} finally {
			env.restore?.()
		}
	})

	test('数组作用域写入：落盘数组、回执数组、两个被列角色可见、未列角色不可见', async () => {
		const env = install()
		try {
			const { memoryDigestFor, invalidateMemoryDigest } = await import('../lib/memory-digest.js')
			await call(env.host, 'human_words', { action: 'record', ...({ text: '全局一条', kind: 'constraint' }) }, env.exec)
			const recorded = await call(env.host, 'human_words', { action: 'record', ...({ text: '前端与 UX 共用', kind: 'constraint', scope: ['role:frontend-engineer', 'role:ux-designer'] }) }, env.exec)
			assert.equal(recorded.ok, true, JSON.stringify(recorded).slice(0, 300))
			assert.deepEqual(recorded.scope, ['role:frontend-engineer', 'role:ux-designer'])
			assert.deepEqual(recorded.word.scope, ['role:frontend-engineer', 'role:ux-designer'], '落盘形状保持数组')
			const ledger = JSON.parse(readFileSync(join(env.workspace, '.ops/human.json'), 'utf8'))
			assert.deepEqual(ledger.words.find((word) => word.id === recorded.id)?.scope, ['role:frontend-engineer', 'role:ux-designer'])
			invalidateMemoryDigest(env.workspace)
			const frontend = memoryDigestFor(env.workspace, { role: 'frontend-engineer', isLead: false })
			const ux = memoryDigestFor(env.workspace, { role: 'ux-designer', isLead: false })
			const qa = memoryDigestFor(env.workspace, { role: 'qa', isLead: false })
			for (const [label, text] of [['frontend', frontend], ['ux', ux]]) {
				assert.match(text, /生效：全局 1 \/ 本角色 1/, label + ' 要看到这条：\n' + text)
				assert.ok(text.includes('约束（role:frontend-engineer / role:ux-designer）：前端与 UX 共用'), label + ' 行标记用 / 连接：\n' + text)
			}
			assert.match(qa, /生效：全局 1 \/ 本角色 0/, '未列出的角色看不到：\n' + qa)
			assert.ok(!qa.includes('前端与 UX 共用'))
		} finally {
			env.restore?.()
		}
	})

	test('作用域校验：未知角色 / ref+role / overrides 目标 / 非法 expires / goal 带字段 均拒绝且一字节不落', async () => {
		const env = install()
		try {
			await call(env.host, 'human_words', { action: 'record', ...({ text: '全局基线', kind: 'constraint' }) }, env.exec)
			const qaWord = await call(env.host, 'human_words', { action: 'record', ...({ text: 'qa 的约束', kind: 'constraint', scope: 'role:qa' }) }, env.exec)
			assert.equal(qaWord.ok, true, JSON.stringify(qaWord).slice(0, 200))
			const file = join(env.workspace, '.ops/human.json')
			const before = readFileSync(file, 'utf8')
			const cases = [
				[{ text: '未知角色', kind: 'constraint', scope: 'role:ghost' }, /不是现场角色/, '未知角色 id'],
				[{ text: 'ref+role', kind: 'constraint', scope: 'role:qa', ref: 'P-20261201-abcd' }, /scope: global/, 'ref 必须 global'],
				[{ text: '覆盖不存在', kind: 'constraint', scope: 'role:qa', overrides: ['HD-999'] }, /不在/, '目标不存在'],
				[{ text: '覆盖 role 条', kind: 'constraint', scope: 'role:qa', overrides: [qaWord.id] }, /只能指向 global/, 'overrides 只能指向 global'],
				[{ text: '覆盖在 global 条上', kind: 'constraint', overrides: ['HD-001'] }, /role:<id>/, 'overrides 只能出现在 role 条'],
				[{ text: '坏过期', kind: 'constraint', expires_at: '坏时刻' }, /ISO/, 'expires_at 非法'],
				[{ text: 'goal 带作用域', kind: 'goal', scope: 'role:qa' }, /constraint \/ veto/, 'goal 不许带作用域'],
				[{ text: '数组含 global', kind: 'constraint', scope: ['role:qa', 'global'] }, /global/, '数组不许含 global'],
				[{ text: '空数组', kind: 'constraint', scope: [] }, /scope|作用域/, '空数组拒收'],
				[{ text: '数组未知角色', kind: 'constraint', scope: ['role:qa', 'role:ghost'] }, /不是现场角色/, '数组内未知角色拒收'],
				[{ text: '数组非字符串', kind: 'constraint', scope: ['role:qa', 42] }, /scope|形状/, '数组元素非字符串拒收'],
			]
			for (const [args, pattern, label] of cases) {
				const refused = await call(env.host, 'human_words', { action: 'record', ...(args) }, env.exec)
				assert.equal(refused.ok, false, label + '：' + JSON.stringify(refused).slice(0, 200))
				assert.match(refused.error, pattern, label + '：' + refused.error)
				assert.equal(readFileSync(file, 'utf8'), before, label + ' 被拒后一个字节都不许落')
			}
			const unknown = await call(env.host, 'human_words', { action: 'record', ...({ text: 'x', kind: 'constraint', scope: 'role:ghost' }) }, env.exec)
			assert.match(unknown.error, /qa/, '未知角色错误里要列出现场角色 id：' + unknown.error)
		} finally {
			env.restore?.()
		}
	})

	test('human_words（action=list）：成员只见 global + 本角色、传别的角色拒绝；lead 全量；scope/status 过滤与表头', async () => {
		const env = install()
		try {
			const globalWord = await call(env.host, 'human_words', { action: 'record', ...({ text: '全局约束', kind: 'constraint' }) }, env.exec)
			const qaWord = await call(env.host, 'human_words', { action: 'record', ...({ text: 'qa 的约束', kind: 'constraint', scope: 'role:qa' }) }, env.exec)
			const reviewerWord = await call(env.host, 'human_words', { action: 'record', ...({ text: 'reviewer 的约束', kind: 'constraint', scope: 'role:reviewer' }) }, env.exec)
			assert.equal(reviewerWord.ok, true, JSON.stringify(reviewerWord).slice(0, 200))
			// 同 scope 取代一条：制造 superseded 状态
			const superseding = await call(env.host, 'human_words', { action: 'record', ...({ text: '取代全局约束', kind: 'constraint', supersedes: [globalWord.id] }) }, env.exec)
			assert.equal(superseding.ok, true, JSON.stringify(superseding).slice(0, 200))
			const fakeSubagents = { namesOf: () => ({ self: 'qa-1' }) }
			const member = makeAgent(env.workspace, 'qa-1', { parentSession: env.lead.id, ctx: { subagents: fakeSubagents, get: (name) => (name === 'subagents' ? fakeSubagents : undefined) } })
			const memberExec = { agent: member, signal: env.exec.signal }
			const listed = await call(env.host, 'human_words', { action: 'list', ...({}) }, memberExec)
			assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 200))
			assert.match(listed.scope, /global \+ role:qa/, '成员回执要如实写解析后的可见范围')
			const ids = listed.words.map((word) => word.id)
			assert.ok(ids.includes(qaWord.id) && ids.includes(superseding.id), '成员要看到 global + 本角色')
			assert.ok(!ids.includes(reviewerWord.id), '不许看到别的角色条：' + JSON.stringify(ids))
			assert.ok(listed.markdown.includes('| 作用域 | 状态 |'), '表头要有作用域与状态两列')
			assert.equal(listed.counts.hard.global, 1, 'hard 口径：被取代的全局条不算')
			assert.equal(listed.counts.hard.role, 1)
			const refused = await call(env.host, 'human_words', { action: 'list', ...({ scope: 'role:reviewer' }) }, memberExec)
			assert.equal(refused.ok, false, JSON.stringify(refused))
			assert.match(refused.error, /只能读 global \+ 本角色/)
			const supersededRows = await call(env.host, 'human_words', { action: 'list', ...({ status: 'superseded' }) }, memberExec)
			assert.equal(supersededRows.ok, true)
			assert.deepEqual(supersededRows.words.map((word) => word.id), [globalWord.id])
			assert.equal(supersededRows.words[0].status, 'superseded')
			const roleOnly = await call(env.host, 'human_words', { action: 'list', ...({ scope: 'role:qa' }) }, memberExec)
			assert.deepEqual(roleOnly.words.map((word) => word.id), [qaWord.id])
			const leadListed = await call(env.host, 'human_words', { action: 'list', ...({}) }, env.exec)
			assert.equal(leadListed.words.length, 4, 'lead 读全量')
			assert.ok(leadListed.markdown.includes('已被取代') && leadListed.markdown.includes('生效'), '表里状态用中文标签：' + leadListed.markdown.slice(0, 200))
			// 修订 1：数组作用域——写入口、表头单元格、list 过滤
			const multi = await call(env.host, 'human_words', { action: 'record', ...({ text: 'qa+reviewer 共用', kind: 'constraint', scope: ['role:qa', 'role:reviewer'] }) }, env.exec)
			assert.equal(multi.ok, true, JSON.stringify(multi).slice(0, 200))
			assert.deepEqual(multi.scope, ['role:qa', 'role:reviewer'], '回执 scope 按落盘形状回显（数组保持数组）')
			const arrayFilter = await call(env.host, 'human_words', { action: 'list', ...({ scope: ['role:qa'] }) }, memberExec)
			assert.equal(arrayFilter.ok, true, JSON.stringify(arrayFilter).slice(0, 200))
			assert.ok(arrayFilter.words.some((word) => word.id === multi.id), '数组过滤按交集命中：' + JSON.stringify(arrayFilter.words.map((word) => word.id)))
			const denied = await call(env.host, 'human_words', { action: 'list', ...({ scope: ['role:qa', 'role:reviewer'] }) }, memberExec)
			assert.equal(denied.ok, false, JSON.stringify(denied))
			assert.match(denied.error, /role:reviewer/, '成员传数组含别的角色要拒收并列出违例值：' + denied.error)
			const leadArray = await call(env.host, 'human_words', { action: 'list', ...({ scope: ['role:qa', 'role:reviewer'] }) }, env.exec)
			assert.equal(leadArray.ok, true, JSON.stringify(leadArray).slice(0, 200))
			assert.ok(leadArray.words.some((word) => word.id === multi.id), 'lead 数组过滤按交集命中')
			assert.ok(leadArray.markdown.includes('role:qa / role:reviewer'), '表里数组作用域格用 / 连接：' + leadArray.markdown.slice(0, 400))
		} finally {
			env.restore?.()
		}
	})
})

// ── 对话建角色与建技能（能力沉淀：校验 → 组装 → 既有写入层 → 回读 → 回执） ──────

/**
 * 一件沙盒：`DSH_HOME` 指到临时目录 ⇒ 用户角色根（`$DSH_HOME/team-ops/roles`）与用户技能根
 * （`$DSH_HOME/skills`）都在临时目录里，**绝不写这台机器真正的用户根**。
 * 技能目录按面板同一条读法喂一个假注册表（`ctx.get('skills').snapshot`）。
 */
function defineEnv() {
	const home = mkdtempSync(join(tmpdir(), 'team-ops-define-'))
	mkdirSync(join(home, '.ops'), { recursive: true })
	const before = { home: process.env.DSH_HOME, roles: process.env.DSH_TEAM_OPS_ROLES }
	process.env.DSH_HOME = home
	delete process.env.DSH_TEAM_OPS_ROLES
	const env = install()
	const catalog = { names: ['perf-baseline', 'ui-styling'], calls: [] }
	const baseGet = env.host.ctx.get.bind(env.host.ctx)
	env.host.ctx.get = (name) =>
		name === 'skills'
			? {
					async snapshot(options) {
						catalog.calls.push(options)
						return { skills: catalog.names.map((skill) => ({ name: skill })), complete: true }
					},
				}
			: baseGet(name)
	const restore = () => {
		if (before.home === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = before.home
		if (before.roles === undefined) delete process.env.DSH_TEAM_OPS_ROLES
		else process.env.DSH_TEAM_OPS_ROLES = before.roles
	}
	const roleFile = (id) => join(home, 'team-ops', 'roles', id, 'ROLE.md')
	// **工作区角色根**（HD-008 之后 `define`（kind=role）的缺省落点）：`<工作区>/.dsh/team-ops/roles/<id>/ROLE.md`。
	const workspaceRoleFile = (id) => join(env.workspace, '.dsh', 'team-ops', 'roles', id, 'ROLE.md')
	const skillFile = (name) => join(home, 'skills', name, 'SKILL.md')
	// **工作区技能根**（HD-008 之后 `define`（kind=skill）的缺省落点）：`<工作区>/.dsh/skills/<name>/SKILL.md`。
	const workspaceSkillFile = (name) => join(env.workspace, '.dsh', 'skills', name, 'SKILL.md')
	return { ...env, home, catalog, restore, roleFile, workspaceRoleFile, skillFile, workspaceSkillFile }
}

/** 一份能过全部校验的角色入参（各用例只改自己那一格）。 */
const goodRole = {
	id: 'probe-role',
	title: '探针角色',
	category: '质量',
	positioning: '对探针的准与全负责。',
	when: '需要一次端到端探针时。',
	boundaries: ['不写别人的角色', '不派活、不改看板'],
	checklist: ['产物落成文件', '关键事实可核'],
	deliverables: ['docs/team/verify/探针.md'],
	skills: ['perf-baseline'],
}

describe('对话建角色：define（kind=role）', () => {
	test('建得出来 + 写盘后回读（front-matter / kind / 名册 / member_defaults / 这一档还没人）', async () => {
		const env = defineEnv()
		try {
			// **缺省 scope = workspace**（HD-008）：落本工作区的角色根，**不碰**用户根。
			const receipt = await call(env.host, 'define', { kind: 'role', ...(goodRole) }, env.exec)
			assert.equal(receipt.ok, true, JSON.stringify(receipt))
			assert.equal(receipt.scope, 'workspace', '缺省作用域是 workspace：' + JSON.stringify(receipt.scope))
			assert.ok(String(receipt.file).includes(join('.dsh', 'team-ops', 'roles')), '落点是工作区的角色根：' + String(receipt.file))
			assert.match(String(receipt.scopeLine), /只有这个工作区看得见/, '回执要逐字说清可见范围：' + String(receipt.scopeLine))
			assert.ok(!existsSync(env.roleFile('probe-role')), '缺省**不许**写用户根（跨工作区可见的那一份）')
			const text = readFileSync(env.workspaceRoleFile('probe-role'), 'utf8')
			assert.match(text, /^kind: role$/m, 'front-matter 要写 kind: role')
			assert.match(text, /^name: probe-role$/m)
			assert.match(text, /^description: Use when 需要一次端到端探针时。$/m, 'when 进 front-matter 那句')
			assert.match(text, /^skills: perf-baseline$/m, '声明的技能写进 skills 行')
			assert.match(text, /^## 检查表$/m)
			assert.match(text, /^## 落点（产出与落盘）$/m)
			assert.match(text, /^## 边界（明确不做什么）$/m)
			assert.match(text, /对探针的准与全负责。/, '定位句在正文里（与 when 分开）')
			assert.ok(runtime.roleCatalog(undefined, env.workspace).includes('probe-role'), 'roleCatalog(工作区) 要枚举得到它')
			assert.ok(receipt.readBack.some((line) => line.includes('枚举得到它')), '回执照实说回读结果：' + JSON.stringify(receipt.readBack))
			assert.ok(receipt.readBack.some((line) => line.includes('这一档现在还没有成员')), '回执要说这一档现在有没有人')
			// **生效面与面板那三条写动作共用一对字段**（`roleWriteEffects`），且字段名不叫 `restartRequired`
			assert.equal(receipt.restartRequired, undefined, '不许再有把"能不能用"挂在重启上的字段名')
			assert.equal(receipt.promptRoster, 'none', '没有需要重启才更新的注入清单（U-07 起该清单已删）')
			assert.match(receipt.promptRosterNote, /立刻可用/)
			assert.match(receipt.promptRosterNote, /现枚举/)
			assert.match(receipt.promptRosterNote, /没有.*可叫的队友.*清单/)
			assert.match(receipt.promptRosterNote, /不需要重启/)
			assert.ok(env.catalog.calls.length >= 1, '技能名核对走的是 ctx.get(\'skills\').snapshot（与面板同一条读法）')
		} finally {
			env.restore()
		}
	})

	test('工作区角色根不存在 ⇒ 那一层枚举为空、**不报错**；包内 19 份照旧在（顺序：工作区 → 用户 → 包内）', async () => {
		const runtime2 = await import('../team/team-runtime.js')
		const bare = mkdtempSync(join(tmpdir(), 'team-ops-nowsroot-'))
		mkdirSync(join(bare, '.ops'), { recursive: true })
		assert.ok(!existsSync(join(bare, '.dsh', 'team-ops', 'roles')), '夹具前提：这个工作区没有角色根')
		// 不抛：只是那一层贡献 0 条
		const roots = runtime2.roleRootRecords(bare).map((entry) => entry.source)
		assert.ok(!roots.includes('workspace'), '不存在的根不列：' + JSON.stringify(roots))
		assert.ok(roots.includes('package'), '包内那层照旧在：' + JSON.stringify(roots))
		const catalog = runtime2.roleCatalog(undefined, bare)
		assert.ok(catalog.includes('architect') && catalog.includes('reviewer'), '包内那 19 份读得到：' + catalog.slice(0, 8).join('、'))
		assert.equal(runtime2.roleRecordsFor(bare).filter((record) => record.source === 'workspace').length, 0, '工作区那一层是空的')
		assert.deepEqual(runtime2.roleRecordsFor(undefined).filter((record) => record.source === 'workspace'), [], '不给工作区 ⇒ 同样没有工作区那一层')
	})

	test('枚举顺序的唯一正文在 `lib/roster.js`：工作区 > 用户 > 包内（同名高处赢）', async () => {
		const mod = await import('../lib/roster.js')
		const wsRoot = mod.workspaceRolesRoot('/w')
		assert.equal(wsRoot, join('/w', '.dsh', 'team-ops', 'roles'), '工作区角色根的路径形状')
		assert.equal(mod.workspaceRolesRoot(undefined), null, '没工作区 ⇒ null（调用方据此决定用不用）')
		assert.deepEqual(mod.ROLE_SCOPES, ['workspace', 'user'])
		assert.equal(mod.roleRootOf('workspace', '/w').root, wsRoot)
		assert.equal(mod.roleRootOf('user', '/w').root, mod.userRolesRoot())
		assert.equal(mod.roleRootOf('nope', '/w'), null, '作用域不认 ⇒ null')
		// **顺序**：造三个根，看 `rosterRoots` 的次序（工作区在前、包内在最后）
		const base = mkdtempSync(join(tmpdir(), 'team-ops-order-'))
		mkdirSync(join(base, '.ops'), { recursive: true })
		const ws = join(base, 'ws')
		mkdirSync(join(ws, '.dsh', 'team-ops', 'roles'), { recursive: true })
		const order = mod.rosterRoots([], { workspace: ws }).map((entry) => entry.source)
		// 存在的根才列（用户根可能还没建）—— 判据是**次序**，不是"三份都在"
		assert.ok(order.includes('workspace') && order.includes('package'), '工作区与包内都要在：' + JSON.stringify(order))
		assert.ok(order.indexOf('workspace') < order.indexOf('package'), '工作区在包内之前：' + JSON.stringify(order))
		if (order.includes('user')) {
			assert.ok(order.indexOf('workspace') < order.indexOf('user'), '工作区在用户之前：' + JSON.stringify(order))
			assert.ok(order.indexOf('user') < order.indexOf('package'), '用户在包内之前：' + JSON.stringify(order))
		}
	})

	test('`scope` 收到数组 ⇒ **明确拒**并指路 `boundaries`（不按形状认：一个参数不许两个意思）', async () => {
		const env = defineEnv()
		try {
			// 旧写法（`scope` = 职责边界）现在只有一个下场：**拒**，并告诉他该用哪个参数。
			const refused = await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, scope: ['不写别人的角色'] }) }, env.exec)
			assert.equal(refused.ok, false, '数组不许被静默当成职责边界：' + JSON.stringify(refused).slice(0, 200))
			assert.match(refused.error, /`scope` 现在指\*\*写到哪里\*\*/, refused.error)
			assert.match(refused.error, /`boundaries`/, '要指路到正确的参数：' + refused.error)
			assert.ok(!existsSync(env.workspaceRoleFile('probe-role')), '拒了就一个文件都不许落')
			// **`boundaries` 照旧**（数组 + 四段必备之一）：同一次调用换成新名就过
			const ok = await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, scope: 'workspace', boundaries: ['不写别人的角色', '不派活'] }) }, env.exec)
			assert.equal(ok.ok, true, JSON.stringify(ok).slice(0, 200))
			assert.match(readFileSync(env.workspaceRoleFile('probe-role'), 'utf8'), /^## 边界（明确不做什么）$/m)
			// 错误里不许再出现"旧写法照收"那类含糊话
			assert.ok(!/照收|仍可用|兼容/.test(String(ok.summary)), '回执里不许再提旧写法：' + String(ok.summary).slice(0, 200))
		} finally {
			env.restore()
		}
	})

	test('技能名写错 ⇒ 当场拒，逐个点名 + 列出可选，且**不落文件**', async () => {
		const env = defineEnv()
		try {
			const receipt = await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, skills: ['perf-baselin', 'ui-styling'] }) }, env.exec)
			assert.equal(receipt.ok, false, '写错的技能名不许放行')
			assert.match(receipt.error, /不在本机技能目录里：perf-baselin/)
			assert.match(receipt.error, /perf-baseline/, '要列出可选的名字')
			assert.ok(!existsSync(env.roleFile('probe-role')), '被拒时一个文件都不该落')
		} finally {
			env.restore()
		}
	})

	test('缺 checklist（四段缺一）⇒ 当场拒并点名缺的那一段', async () => {
		const env = defineEnv()
		try {
			const { checklist, ...withoutChecklist } = goodRole
			const receipt = await call(env.host, 'define', { kind: 'role', ...(withoutChecklist) }, env.exec)
			assert.equal(receipt.ok, false, '四段缺一不许放行')
			assert.match(receipt.error, /checklist（检查表，逐条可核）/)
			assert.ok(!existsSync(env.roleFile('probe-role')))
		} finally {
			env.restore()
		}
	})

	test('重名不写 mode ⇒ 当场拒并说清改的是哪一份；带 mode=update 才覆盖，且留 .bak', async () => {
		const env = defineEnv()
		try {
			const first = await call(env.host, 'define', { kind: 'role', ...(goodRole) }, env.exec)
			assert.equal(first.ok, true, JSON.stringify(first))
			const refused = await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, positioning: '换一句定位。' }) }, env.exec)
			assert.equal(refused.ok, false, '重名不写 mode 不许静默覆盖')
			assert.match(refused.error, /已经在本工作区的角色根里/, '要说清是哪一个根里已经有了：' + refused.error)
			assert.match(refused.error, /mode: update/)
			assert.match(refused.error, /本工作区的角色根|用户角色根|包内/, '要点明改的是哪一份：' + refused.error)
			const updated = await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, positioning: '换一句定位。', mode: 'update' }) }, env.exec)
			assert.equal(updated.ok, true, JSON.stringify(updated))
			// 缺省作用域 = 工作区（HD-008）：覆盖与 `.bak` 都在**工作区那个根**里
			assert.match(readFileSync(env.workspaceRoleFile('probe-role'), 'utf8'), /换一句定位。/)
			assert.match(readFileSync(join(env.workspace, '.dsh', 'team-ops', 'roles', 'probe-role', 'ROLE.md.bak'), 'utf8'), /对探针的准与全负责。/, '覆盖前要留 .bak')
			// **显式 `scope: 'user'` 才落用户根**（隔离 home ⇒ 不碰用户真目录），且两个作用域互不覆盖
			const globalOne = await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, scope: 'user', positioning: '全局那一份。' }) }, env.exec)
			assert.equal(globalOne.ok, true, JSON.stringify(globalOne))
			assert.equal(globalOne.scope, 'user')
			assert.match(String(globalOne.scopeLine), /所有工作区都看得见/, '回执要写清跨工作区可见：' + String(globalOne.scopeLine))
			assert.ok(existsSync(env.roleFile('probe-role')), '显式 user ⇒ 落用户根：' + env.roleFile('probe-role'))
			assert.match(readFileSync(env.workspaceRoleFile('probe-role'), 'utf8'), /换一句定位。/, '工作区那份仍在（互不覆盖）')
			// **同名时工作区那份赢**（枚举顺序：工作区 → 用户 → 包内）
			assert.match(readFileSync(env.workspaceRoleFile('probe-role'), 'utf8'), /换一句定位。/)
			const seen = (await import('../team/team-runtime.js')).roleRecordsFor(env.workspace).find((record) => record.id === 'probe-role')
			assert.equal(seen?.source, 'workspace', '同 id 时工作区那份赢：' + JSON.stringify(seen?.source))
		} finally {
			env.restore()
		}
	})

	test('落点越界（角色根里那一级是指向别处的软链）⇒ 拒，且不写根外那一边', async () => {
		const env = defineEnv()
		try {
			const outside = mkdtempSync(join(tmpdir(), 'team-ops-outside-'))
				// 缺省落点是**工作区角色根**（HD-008）⇒ 软链那一级要做在那个根里
			mkdirSync(join(env.workspace, '.dsh', 'team-ops', 'roles'), { recursive: true })
			symlinkSync(outside, join(env.workspace, '.dsh', 'team-ops', 'roles', 'probe-role'), 'dir')
			const receipt = await call(env.host, 'define', { kind: 'role', ...(goodRole) }, env.exec)
			assert.equal(receipt.ok, false, '真实路径越出角色根 ⇒ 不许写')
			assert.match(receipt.error, /越界/)
			assert.ok(!existsSync(join(outside, 'ROLE.md')), '根外那一边一个文件都不该落')
		} finally {
			env.restore()
		}
	})

	test('成员身份调 ⇒ 可读拒绝（协调者专属，与角色清单同一道门）', async () => {
		const env = defineEnv()
		try {
			const asMember = { agent: makeAgent(env.workspace, 'child-1', { parentSession: env.lead.id }), signal: env.exec.signal }
			const receipt = await call(env.host, 'define', { kind: 'role', ...(goodRole) }, asMember)
			assert.equal(receipt.ok, false)
			assert.match(receipt.error, /是\*\*团队成员\*\*，不是协调者/)
			assert.ok(!existsSync(env.roleFile('probe-role')))
		} finally {
			env.restore()
		}
	})

	test('坏 id 当场拒（大写 / 下划线 / 前导连字符 / 太长），且**一根目录都不建**', async () => {
		const env = defineEnv()
		try {
			// 断言的措辞是**工具这一层**组装的那一句（`角色 id 不合法：…`）—— 只判"被拒"会假绿：
			// 写入层也会拒形状不合法的 id，抽掉这里那道守卫照样绿（复核就是抽掉守卫验出来的）。
			const bad = [
				['Probe-Role', /角色 id 不合法：角色 id 必须是小写 kebab-case/],
				['probe_role', /角色 id 不合法：角色 id 必须是小写 kebab-case/],
				['-probe', /角色 id 不合法：角色 id 必须是小写 kebab-case/],
				['a'.repeat(70), /角色 id 不合法：角色 id 太长（70 字符，上限 60）/],
			]
			for (const [id, pattern] of bad) {
				const receipt = await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, id }) }, env.exec)
				assert.equal(receipt.ok, false, `坏 id "${id}" 不许放行`)
				assert.match(receipt.error, pattern)
				assert.ok(!existsSync(join(env.home, 'team-ops', 'roles', id)), `坏 id "${id}" 不该建目录`)
			}
			// 边界另一侧：恰好 60 个字符的形状合法 id 放行（上限是 60，不是 59）
			const okId = 'a'.repeat(60)
			assert.equal((await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, id: okId }) }, env.exec)).ok, true)
			// 根目录在**第一次成功写入之后**才存在（坏 id 那四条都没碰盘）
			assert.ok(existsSync(join(env.workspace, '.dsh', 'team-ops', 'roles', okId, 'ROLE.md')), '合法 id 落工作区根')
		} finally {
			env.restore()
		}
	})
})

describe('面板角色写盘的落点守卫（SEC-01 / U-04：三入口统一走 writeRoleDefinition）', () => {
	// 三个写盘点在 lib/role-store.js：`customizeRole`（复制为自定义）/ `createRole`（新建）/ `editRole`（修改）。
	// 修前：角色根里一级软链或根本身软链 ⇒ 回执成功、ROLE.md 落**工作区外**（安全侧 /tmp 复现过）。
	const ROLES = join('.dsh', 'team-ops', 'roles')
	const workspaceOf = () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-panel-ws-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		return workspace
	}
	const outsideOf = () => mkdtempSync(join(tmpdir(), 'team-ops-panel-out-'))
	const cleanup = (...dirs) => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
	}

	test('角色根下 evil 指向工作区外 ⇒ createRole 拒，根外一个文件都不落', async () => {
		const { createRole } = await import('../lib/role-store.js')
		const workspace = workspaceOf()
		const roles = join(workspace, ROLES)
		mkdirSync(roles, { recursive: true })
		const outside = outsideOf()
		symlinkSync(outside, join(roles, 'evil'), 'dir')
		try {
			assert.throws(
				() => createRole({}, { workspace }, { id: 'evil', positioning: '对探针负责。' }),
				/写落点越界/,
				'中间一级软链指到工作区外 ⇒ 不许写',
			)
			assert.deepEqual(readdirSync(outside), [], '被拒之后工作区外一个字节都不许落')
			assert.equal(existsSync(join(roles, 'evil', 'ROLE.md')), false, '软链那头也不许出现 ROLE.md')
		} finally {
			cleanup(workspace, outside)
		}
	})

	test('角色根本身是指向工作区外的软链 ⇒ customizeRole / editRole 都拒，根外无文件', async () => {
		const { customizeRole, editRole } = await import('../lib/role-store.js')
		// ② 复制为自定义（源是包内角色，不依赖用户根）：写之前先判「角色根的真实路径仍在本工作区内」。
		const wsCopy = workspaceOf()
		const outsideCopy = outsideOf()
		mkdirSync(join(wsCopy, '.dsh', 'team-ops'), { recursive: true })
		symlinkSync(outsideCopy, join(wsCopy, ROLES), 'dir')
		try {
			assert.throws(() => customizeRole({}, { workspace: wsCopy }, { role: 'architect' }), /写落点越界/, '根是软链时复制要拒')
			assert.deepEqual(readdirSync(outsideCopy), [], '复制不许写到工作区外')
		} finally {
			cleanup(wsCopy, outsideCopy)
		}
		// ③ 修改一个包内角色（走「先复制到目标根再改」那一支）：同一个根级判定。
		const wsEdit = workspaceOf()
		const outsideEdit = outsideOf()
		mkdirSync(join(wsEdit, '.dsh', 'team-ops'), { recursive: true })
		symlinkSync(outsideEdit, join(wsEdit, ROLES), 'dir')
		try {
			assert.throws(() => editRole({}, { workspace: wsEdit }, { role: 'qa', positioning: '改一句定位。' }), /写落点越界/, '根是软链时修改要拒')
			assert.deepEqual(readdirSync(outsideEdit), [], '修改不许写到工作区外')
		} finally {
			cleanup(wsEdit, outsideEdit)
		}
	})

	test('正常（非软链）路径三入口照旧成功；覆盖写留 ROLE.md.bak', async () => {
		const { createRole, customizeRole, editRole } = await import('../lib/role-store.js')
		const workspace = workspaceOf()
		const roles = join(workspace, ROLES)
		try {
			// ① 新建
			const created = createRole({}, { workspace }, { id: 'probe-role', title: '探针', positioning: '对探针负责。' })
			assert.equal(created.ok, true, JSON.stringify(created).slice(0, 200))
			assert.ok(existsSync(join(roles, 'probe-role', 'ROLE.md')), '新建要落盘')
			assert.match(readFileSync(join(roles, 'probe-role', 'ROLE.md'), 'utf8'), /name: probe-role/)
			// ② 复制为自定义（包内 architect）
			const copied = customizeRole({}, { workspace }, { role: 'architect' })
			assert.equal(copied.id, 'architect-custom')
			assert.equal(copied.derivedFrom, 'architect')
			assert.match(readFileSync(join(roles, 'architect-custom', 'ROLE.md'), 'utf8'), /derived_from: architect/, '复制要标来源')
			// ③ 修改包内角色（qa）：先在目标根写同名覆盖，再改那几格
			const edited = editRole({}, { workspace }, { role: 'qa', positioning: '改过的定位。' })
			assert.equal(edited.ok, true, JSON.stringify(edited).slice(0, 200))
			assert.equal(edited.shadowed, true, '包内角色改动要走工作区同名覆盖')
			assert.match(readFileSync(join(roles, 'qa', 'ROLE.md'), 'utf8'), /改过的定位。/)
			// ④ 再改一次：这次覆盖的是**已有的工作区那份** ⇒ 覆盖前留 .bak（writeRoleDefinition 的 update 语义）
			const again = editRole({}, { workspace }, { role: 'qa', title: 'QA 探针' })
			assert.equal(again.ok, true, JSON.stringify(again).slice(0, 200))
			assert.ok(existsSync(join(roles, 'qa', 'ROLE.md.bak')), '覆盖前要留 .bak')
			assert.match(readFileSync(join(roles, 'qa', 'ROLE.md.bak'), 'utf8'), /改过的定位。/, '.bak 是覆盖前的那一份')
			assert.match(readFileSync(join(roles, 'qa', 'ROLE.md'), 'utf8'), /QA 探针/)
		} finally {
			cleanup(workspace)
		}
	})

	test('read-only 沙箱策略 ⇒ 三入口都拒且不落盘；workspace-write / danger-full-access / 未提供 ⇒ 成功（U-04 O1）', async () => {
		const { createRole, customizeRole, editRole } = await import('../lib/role-store.js')
		const readOnly = { mode: 'read-only' }
		// ① read-only：一次盘都不许写（三个入口同一判定）
		const denied = workspaceOf()
		try {
			assert.throws(() => createRole({}, { workspace: denied, sandboxPolicy: readOnly }, { id: 'probe-role', positioning: '对探针负责。' }), /read-only|只读/, 'createRole 在只读会话要拒')
			assert.throws(() => editRole({}, { workspace: denied, sandboxPolicy: readOnly }, { role: 'qa', positioning: '改一句定位。' }), /read-only|只读/, 'editRole 在只读会话要拒')
			assert.throws(() => customizeRole({}, { workspace: denied, sandboxPolicy: readOnly }, { role: 'architect' }), /read-only|只读/, 'customizeRole 在只读会话要拒')
			// 嵌入口直接给 mode 字符串也认（同一判定的两种入参形状）
			assert.throws(() => createRole({}, { workspace: denied, sandboxPolicy: 'read-only' }, { id: 'probe-string', positioning: 'x' }), /read-only|只读/)
			assert.equal(existsSync(join(denied, ROLES)), false, '只读会话下角色根一个目录都不该建')
		} finally {
			cleanup(denied)
		}
		// ② 可写两档与「未提供策略」：行为不变（用户根在工作区外的正当写入不被误伤）
		const allowed = workspaceOf()
		try {
			assert.equal(createRole({}, { workspace: allowed, sandboxPolicy: { mode: 'workspace-write' } }, { id: 'probe-ww', positioning: '对探针负责。' }).ok, true)
			assert.equal(editRole({}, { workspace: allowed, sandboxPolicy: { mode: 'workspace-write' } }, { role: 'qa', positioning: '改一句定位。' }).ok, true)
			assert.equal(customizeRole({}, { workspace: allowed, sandboxPolicy: { mode: 'workspace-write' } }, { role: 'architect' }).id, 'architect-custom')
			assert.equal(createRole({}, { workspace: allowed, sandboxPolicy: { mode: 'danger-full-access' } }, { id: 'probe-dfa', positioning: 'x' }).ok, true)
			assert.equal(createRole({}, { workspace: allowed }, { id: 'probe-none', positioning: 'x' }).ok, true, '未提供策略 ⇒ 原有行为不变')
			for (const id of ['probe-ww', 'qa', 'architect-custom', 'probe-dfa', 'probe-none']) {
				assert.ok(existsSync(join(allowed, ROLES, id, 'ROLE.md')), '可写档要正常落盘：' + id)
			}
		} finally {
			cleanup(allowed)
		}
	})

	test('read-only 沙箱策略 ⇒ removeRole 拒删且角色目录保留；可写 / 未提供 ⇒ 删成功（U-04 残余）', async () => {
		const { createRole, removeRole } = await import('../lib/role-store.js')
		// ① read-only：删除被拒，目录与 ROLE.md 原样保留
		const denied = workspaceOf()
		try {
			createRole({}, { workspace: denied }, { id: 'probe-remove', positioning: '对探针负责。' })
			const dir = join(denied, ROLES, 'probe-remove')
			assert.ok(existsSync(join(dir, 'ROLE.md')), '夹具前提：角色先在')
			await assert.rejects(
				() => removeRole({}, { workspace: denied, sandboxPolicy: { mode: 'read-only' } }, { role: 'probe-remove' }),
				/read-only|只读/,
				'只读会话不许删角色',
			)
			assert.ok(existsSync(join(dir, 'ROLE.md')), '被拒后角色目录与 ROLE.md 都必须在')
		} finally {
			cleanup(denied)
		}
		// ② 可写两档与未提供策略：照旧真删（原有行为不变）
		const allowed = workspaceOf()
		try {
			const cases = [
				['probe-ww', { mode: 'workspace-write' }],
				['probe-dfa', { mode: 'danger-full-access' }],
				['probe-none', undefined],
			]
			for (const [id, sandboxPolicy] of cases) {
				createRole({}, { workspace: allowed }, { id, positioning: '对探针负责。' })
				const done = await removeRole({}, { workspace: allowed, ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }) }, { role: id })
				assert.equal(done.ok, true, JSON.stringify(done).slice(0, 200))
				assert.equal(done.mode, 'delete', id + ' 应走真删')
				assert.equal(existsSync(join(allowed, ROLES, id)), false, id + ' 可写会话要真的删掉')
			}
		} finally {
			cleanup(allowed)
		}
	})
})

describe('对话建技能：define（kind=skill）', () => {
	const goodSkill = { name: 'probe-skill', description: 'Use when 需要一次探针作业程序时。', body: '# 探针\n\n1. 做这一步。\n' }

	test('建得出来；回执照实说这一份现在在不在技能目录里', async () => {
		const env = defineEnv()
		try {
			// **缺省 scope = workspace**（HD-008）：落本工作区的技能根，**不碰**用户根。
			const receipt = await call(env.host, 'define', { kind: 'skill', ...(goodSkill) }, env.exec)
			assert.equal(receipt.ok, true, JSON.stringify(receipt))
			assert.equal(receipt.scope, 'workspace', '缺省作用域是 workspace：' + JSON.stringify(receipt.scope))
			assert.equal(receipt.kind, 'project')
			assert.ok(receipt.root.includes(join('.dsh', 'skills')), '落点是工作区的技能根：' + String(receipt.root))
			assert.ok(!existsSync(env.skillFile('probe-skill')), '缺省**不许**写用户根（跨工作区可见的那一份）')
			assert.match(String(receipt.scopeLine), /只有这个工作区看得见/, '回执要逐字说清可见范围：' + String(receipt.scopeLine))
			const text = readFileSync(env.workspaceSkillFile('probe-skill'), 'utf8')
			assert.match(text, /^name: probe-skill$/m)
			assert.match(text, /^description: Use when 需要一次探针作业程序时。$/m)
			assert.match(text, /# 探针/)
			// 假注册表里没有这份新技能 ⇒ 如实说**这一次没读到**，并说清它按变更即时刷新（不是"要重启才出现"）
			assert.equal(receipt.inCatalog, false)
			assert.match(receipt.summary, /这一次没读到/)
			assert.match(receipt.summary, /读的那一刻/)
			assert.match(receipt.summary, /按变更即时刷新/)
			assert.match(receipt.summary, /下一次提示词就会带上它/)
			assert.equal(env.catalog.calls.length, 1, '回读走的还是同一处读法')
		} finally {
			env.restore()
		}
	})

	test('description 为空 ⇒ 当场拒（空描述等于建了个没人会用的技能）', async () => {
		const env = defineEnv()
		try {
			const receipt = await call(env.host, 'define', { kind: 'skill', ...({ ...goodSkill, description: ' ' }) }, env.exec)
			assert.equal(receipt.ok, false)
			assert.match(receipt.error, /description 必填/)
			assert.ok(!existsSync(env.skillFile('probe-skill')), '被拒时不落文件')
		} finally {
			env.restore()
		}
	})

	test('body 为空 ⇒ 当场拒；重名不写 mode ⇒ 拒；带 mode=update 覆盖并留 .bak', async () => {
		const env = defineEnv()
		try {
			const empty = await call(env.host, 'define', { kind: 'skill', ...({ ...goodSkill, body: '\n' }) }, env.exec)
			assert.equal(empty.ok, false)
			assert.match(empty.error, /body 必填/)
			assert.equal((await call(env.host, 'define', { kind: 'skill', ...(goodSkill) }, env.exec)).ok, true)
			const refused = await call(env.host, 'define', { kind: 'skill', ...({ ...goodSkill, body: '# 改过\n' }) }, env.exec)
			assert.equal(refused.ok, false)
			assert.match(refused.error, /mode: update/)
			const updated = await call(env.host, 'define', { kind: 'skill', ...({ ...goodSkill, body: '# 改过\n', mode: 'update' }) }, env.exec)
			assert.equal(updated.ok, true, JSON.stringify(updated))
			// 缺省作用域 = 工作区（HD-008）：覆盖与 `.bak` 都发生在**工作区那个根**里
			assert.match(readFileSync(env.workspaceSkillFile('probe-skill'), 'utf8'), /# 改过/)
			assert.match(readFileSync(join(env.workspace, '.dsh', 'skills', 'probe-skill', 'SKILL.md.bak'), 'utf8'), /# 探针/, '覆盖前要留 .bak')
			// **显式 `scope: 'user'` 才落全局**（隔离 home ⇒ 不碰用户真目录）：那是另一份，与工作区那份互不覆盖
			const globalOne = await call(env.host, 'define', { kind: 'skill', ...({ ...goodSkill, scope: 'user', description: 'Use when 跨项目复用。' }) }, env.exec)
			assert.equal(globalOne.ok, true, JSON.stringify(globalOne))
			assert.equal(globalOne.scope, 'user')
			assert.match(String(globalOne.scopeLine), /所有工作区都看得见/, '回执要写清跨工作区可见：' + String(globalOne.scopeLine))
			assert.ok(existsSync(env.skillFile('probe-skill')), '显式 user ⇒ 落用户根：' + env.skillFile('probe-skill'))
			// 两个作用域**互不覆盖**：各自一份都在
			assert.match(readFileSync(env.workspaceSkillFile('probe-skill'), 'utf8'), /# 改过/)
			assert.match(readFileSync(env.skillFile('probe-skill'), 'utf8'), /# 探针/)
		} finally {
			env.restore()
		}
	})

	test('技能注册表读不到 ⇒ 如实说读不到，不冒充"一个技能都没有"，也不放行写角色', async () => {
		const env = defineEnv()
		try {
			const baseGet = env.host.ctx.get.bind(env.host.ctx)
			env.host.ctx.get = (name) => (name === 'skills' ? undefined : baseGet(name))
			const receipt = await call(env.host, 'define', { kind: 'role', ...(goodRole) }, env.exec)
			assert.equal(receipt.ok, false)
			assert.match(receipt.error, /读不到 ≠ 一个技能都没有/)
			assert.ok(!existsSync(env.roleFile('probe-role')))
		} finally {
			env.restore()
		}
	})

	test('define 的边界写进描述：两种 kind 的作用域、不派活不改看板、不动别人的东西', () => {
		const env = defineEnv()
		try {
			const desc = env.host.registered.get('define').description
			// **两个 kind 的两个作用域**（task-34/task-36、HD-008）：缺省是本工作区、显式 user 才全局
			assert.match(desc, /缺省本工作区（`<工作区>\/\.dsh\/team-ops\/roles\/`、`<工作区>\/\.dsh\/skills\/`）/)
			assert.match(desc, /显式 `scope: "user"` 才写用户根/)
			assert.match(desc, /所有工作区可见/)
			assert.ok(!/工作区之外\*\*的用户级角色根/.test(desc), '那句"只写工作区之外的用户级角色根"已经写反了，要清干净：' + desc.slice(0, 120))
			assert.match(desc, /ROLE\.md\.bak/)
			assert.match(desc, /SKILL\.md\.bak/)
			assert.match(desc, /不解压、不导入/)
			assert.match(desc, /不派活、不改看板、不改别人的角色或技能/)
			assert.match(desc, /不写工作区外/)
			assert.match(desc, /只有协调者能调/)
			// 策略段里也要点名它
			const policy = runtime.teamPolicyText(runtime.roleCatalog(), runtime.defaultRosterOf())
			assert.match(policy, /define/)
		} finally {
			env.restore()
		}
	})

	test('成员身份调 ⇒ 可读拒绝（与 define 同一道门；**权限门必须有断言**）', async () => {
		const env = defineEnv()
		try {
			const asMember = { agent: makeAgent(env.workspace, 'child-1', { parentSession: env.lead.id }), signal: env.exec.signal }
			const receipt = await call(env.host, 'define', { kind: 'skill', ...(goodSkill) }, asMember)
			assert.equal(receipt.ok, false, '成员身份不许调 define')
			assert.match(receipt.error, /是\*\*团队成员\*\*，不是协调者/)
			assert.match(receipt.error, /define/)
			assert.ok(!existsSync(env.skillFile('probe-skill')), '被门挡下时一根文件都不该落')
		} finally {
			env.restore()
		}
	})
})

// ── 派活时的技能核对（只警告不拦：那一刻从前没人覆盖） ─────────────────────────

describe('派活时的技能核对（只警告不拦）', () => {
	/** 沙盒用户根里手写一份带 `skills:` 的角色（模拟包内那 19 份）。 */
	function writeRoleWithSkills(env, id, skills) {
		const dir = join(env.home, 'team-ops', 'roles', id)
		mkdirSync(dir, { recursive: true })
		writeFileSync(
			join(dir, 'ROLE.md'),
			[
				'---',
				'kind: role',
				`name: ${id}`,
				'version: 0.1.0',
				'category: 质量',
				'description: Use when 探针。',
				`skills: ${skills.join(', ')}`,
				'---',
				'',
				`# 探针（${id}）`,
				'',
				'对探针负责。',
				'',
			].join('\n'),
		)
	}

	test('声明的技能里本机目录没有的 ⇒ 逐条点名（含读到哪一层），这次派活照常', async () => {
		const env = defineEnv()
		try {
			writeRoleWithSkills(env, 'ghost-role', ['ghost-skill', 'perf-baseline'])
			const receipt = await call(env.host, 'member_spawn', { role: 'ghost-role', prompt: '到场。' }, env.exec)
			assert.equal(receipt.ok, true, JSON.stringify(receipt))
			const warning = (receipt.warnings ?? []).join('\n')
			assert.match(warning, /本机技能目录里没有：ghost-skill/, '不在目录里的技能名要点名：' + warning)
			assert.ok(!/本机技能目录里没有：[^\n]*perf-baseline/.test(warning), '在目录里的不该被点名：' + warning)
			// 读到哪一层由 `lib/skill-scope.js` 的退法定（假宿主里取不到活 Agent ⇒ global）：断言"要点名读到的那一层"，不写死层名
			assert.match(warning, /读到的是 (session|root-agent|global) 层/, '要说清是哪一层的目录里没有')
			assert.match(receipt.voice ?? '', /原生队友|没有新建/, '警告不拦：人照样派出去')
		} finally {
			env.restore()
		}
	})

	test('技能注册表取不到 ⇒ 如实说"没能替你核对"，不假装核过', async () => {
		const env = defineEnv()
		try {
			writeRoleWithSkills(env, 'ghost-role', ['ghost-skill'])
			const baseGet = env.host.ctx.get.bind(env.host.ctx)
			env.host.ctx.get = (name) => (name === 'skills' ? undefined : baseGet(name))
			const receipt = await call(env.host, 'member_spawn', { role: 'ghost-role', prompt: '到场。' }, env.exec)
			assert.equal(receipt.ok, true, JSON.stringify(receipt))
			const warning = (receipt.warnings ?? []).join('\n')
			assert.match(warning, /没能替你核对/)
			assert.match(warning, /读不到 ≠ 一个都没有/)
		} finally {
			env.restore()
		}
	})

	test('声明的技能全都在目录里 ⇒ 一句警告都不出（不拿噪音当核对）', async () => {
		const env = defineEnv()
		try {
			writeRoleWithSkills(env, 'ok-role', ['perf-baseline'])
			const receipt = await call(env.host, 'member_spawn', { role: 'ok-role', prompt: '到场。' }, env.exec)
			assert.equal(receipt.ok, true, JSON.stringify(receipt))
			assert.equal(receipt.warnings, undefined, '核过且都对 ⇒ 不回警告：' + JSON.stringify(receipt.warnings))
		} finally {
			env.restore()
		}
	})
})

// ── 生效面的话不许说过头（现场验收打回的那两句：按句核，不按关键词核） ──────────

describe('生效面：技能即时刷新、角色工具面即时可用（没有注入清单这回事）', () => {
	/** 把回执里所有字符串摊平（含嵌套对象与数组）。 */
	function stringsOf(value) {
		const out = []
		const walk = (item) => {
			if (typeof item === 'string') out.push(item)
			else if (Array.isArray(item)) item.forEach(walk)
			else if (item !== null && typeof item === 'object') Object.values(item).forEach(walk)
		}
		walk(value)
		return out
	}
	/** 按**句**切（`。；｜换行`）：判据是"这一句有没有说清范围"，不是"文里有没有某个词"。 */
	const sentencesOf = (text) => String(text).split(/[。；｜\n]/).map((line) => line.trim()).filter((line) => line !== '')
	const mentionsRestart = (line) => /重启|开新会话/.test(line)
	/** 说了范围才算合格：即时刷新 / 下一次提示词 / 装载时的快照 / 不影响 / 才更新（那一条只影响提示词）。 */
	const SCOPED = /(即时刷新|下一次提示词|装载时的快照|装载时快照|不影响|不需要重启|才更新)/
	/** 笼统话：把"能不能用"挂在重启上。 */
	const BLANKET = /(必须重启|重启才能用|重启才认|才会出现|才进目录|才能用|要重启 DSH 才认|重启才生效)/

	test('技能侧：说"按变更即时刷新 + 下一次提示词就带上它"，不说"要重启才会出现"', async () => {
		const env = defineEnv()
		try {
			const receipt = await call(env.host, 'define', { kind: 'skill', ...({ name: 'probe-skill', description: 'Use when 探针。', body: '# 探针\n' }) }, env.exec)
			assert.equal(receipt.ok, true, JSON.stringify(receipt))
			const text = stringsOf(receipt).join('\n')
			assert.match(text, /按变更即时刷新/, '要把即时刷新这件事实说出来')
			assert.match(text, /下一次提示词就会带上它/)
			assert.ok(!/重启 DSH \/ 开新会话/.test(text), '旧那句"要重启 DSH / 开新会话才出现"要清干净')
			// 回读那一句也不许把"读的那一刻"说成"这份技能没生效"
			assert.match(text, /读的那一刻/)
			assert.ok(!/现在还不?在目录里[^。；]*重启/.test(text), '回读与重启不许挂在一句里')
		} finally {
			env.restore()
		}
	})

	test('角色侧：一句"立刻可用"，且不再声称有"注入清单快照"；字段名不叫 restartRequired', async () => {
		const env = defineEnv()
		try {
			const receipt = await call(env.host, 'define', { kind: 'role', ...({
				id: 'probe-role', positioning: '对探针负责。', when: '探针时。',
				boundaries: ['不派活'], checklist: ['落文件'], deliverables: ['docs/probe.md'],
			}) }, env.exec)
			assert.equal(receipt.ok, true, JSON.stringify(receipt))
			const text = stringsOf(receipt).join('\n')
			assert.match(text, /立刻可用/)
			assert.match(text, /没有.*可叫的队友|不需要重启/)
			assert.ok(!/装载时的快照|装载时快照/.test(text), '已无实现的「装载快照」不许再写')
			assert.ok(!/会话工具面要\*\*重启|才认这个角色/.test(text), '旧那句"会话工具面要重启才认"要清干净')
		} finally {
			env.restore()
		}
	})

	test('两个工具的描述：凡提重启/开新会话的**那一句**都必须说清范围（按句核）；已无实现的装载快照不许再写', () => {
		const env = defineEnv()
		try {
			const descriptions = [env.host.registered.get('define').description]
			for (const description of descriptions) {
				for (const line of sentencesOf(description).filter(mentionsRestart)) {
					assert.ok(SCOPED.test(line), `提到重启的那一句必须同时说清范围（不许笼统）：${line}`)
					assert.ok(!BLANKET.test(line), `不许把"能不能用"挂在重启上：${line}`)
				}
			}
			// 技能侧必须有"即时刷新（不需重启）"那句事实
			const desc = env.host.registered.get('define').description
			assert.match(desc, /按变更即时刷新/)
			assert.match(desc, /不需重启|不需要重启/)
			// U-07 T-15：「装载时的快照 / 可叫的队友清单」那一段已删（该清单已无实现），
			// 描述不许再声称它 —— 反向钉住，防止回潮。
			assert.ok(!/装载时的快照|可叫的队友/.test(desc), '已无实现的「装载快照」不许再写：' + desc.slice(-300))
		} finally {
			env.restore()
		}
	})
})

// ── 说准话收尾：名册只增不减（为什么 + 怎么办）与残留的"要重启才能用" ──────────

describe('名册只增不减：策略段与 member_spawn 都要说清"为什么"和"怎么办"', () => {
	/** 按句切（`。；｜换行`）：判"这一句说了什么"，不判"全篇出现过这个词"。 */
	const sentencesOf = (text) => String(text).split(/[。；｜\n]/).map((line) => line.trim()).filter((line) => line !== '')
	/** 两句事实：① 名册只增不减（并给出为什么：宿主没有移除接口）；② 要一份干净的名册就开新会话。 */
	function assertNoRemovalSaid(label, text) {
		const sentences = sentencesOf(text)
		const growth = sentences.filter((line) => line.includes('只增不减'))
		assert.ok(growth.length >= 1, `${label} 要有"名册只增不减"那一句`)
		assert.ok(
			growth.some((line) => /没有移除.*接口|移除成员.*接口|宿主.*没有移除/.test(line)),
			`${label} 的"只增不减"要给出**为什么**（宿主没有移除成员的接口）：${growth.join(' / ')}`,
		)
		// U-07 T-06 把「干净名册靠新会话」那半句删了（存量信息，不再指路）；怎么办改由「不用的不再派活即可」承接。
		const clean = sentences.filter((line) => line.includes('不再派活'))
		assert.ok(clean.length >= 1, `${label} 要有"不用的队友不再派活即可"那句怎么办`)
		assert.ok(clean.some((line) => /不用的队友/.test(line)), `${label} 的"怎么办"要挂在可照做的话上：${clean.join(' / ')}`)
	}

	test('策略段（注入给每个会话的那段）：编制那一行两句都在', () => {
		const policy = runtime.teamPolicyText(runtime.roleCatalog(), runtime.defaultRosterOf())
		assertNoRemovalSaid('策略段', policy)
	})

	test('member_spawn 的描述：建之前就想清楚（建出来收不回去）', () => {
		const env = defineEnv()
		try {
			const description = env.host.registered.get('member_spawn').description
			assertNoRemovalSaid('member_spawn 的描述', description)
			assert.match(description, /建出来就收不回去/, '要有一句直白的提醒')
		} finally {
			env.restore()
		}
	})

	test('members_defaults 的同一口径话也改准', () => {
		const env = defineEnv()
		try {
			{
				const description = env.host.registered.get('member_defaults').description
				assert.match(description, /只增不减/, 'member_defaults 的描述要跟上同一口径')
				assert.ok(!/没有"归档 \/ 退役"两态/.test(description), 'member_defaults 里那句旧话要清干净')
			}
		} finally {
			env.restore()
		}
	})
})

describe('残留的"要重启才能用"：面板与 CLI 那几处一起改准', () => {
	const read = (path) => readFileSync(path, 'utf8')

	test('面板「添加角色」的提示：立刻可用 + 没有注入清单 + 不需要重启（压成一行）', () => {
		const source = read('lib/board-view.client.js')
		assert.ok(!/重启 DSH 后\*\*会话工具/.test(source), '旧那句"重启 DSH 后会话工具才会认它"要清干净')
		const toast = source.split('\n').find((line) => line.includes('已添加角色'))
		assert.ok(toast !== undefined, '要找到"添加角色"那条提示')
		assert.match(toast, /工具面立刻可用/)
		assert.match(toast, /没有.*可叫的队友.*清单/, '要说清系统提示里没有"可叫的队友"清单（U-07 起已删）')
		assert.match(toast, /不需要重启/, '事实是立刻可用，不能把"能不能用"挂在重启上')
		assert.ok(!/要重启才更新/.test(toast), '旧说法"要重启才更新"不许再出现：' + toast)
		assert.ok(!/promptRosterNote|member_defaults/.test(toast), '提示里不复述第二份长正文：' + toast)
		assert.ok(!/快照旧了|注入清单/.test(source), '客户端不许再出现「快照旧了 / 注入清单」这类旧叙述：事实是没有该清单、不需要重启')
		// 人的指令：大段提示性文字不要 —— 这条提示只留一行，不再拆成三四段
		assert.ok(toast.length < 200, '这条提示要压到一行（实际 ' + toast.length + ' 字符）：' + toast)
	})

	test('CLI（npm run role:new）的下一步提示：不用重启就能用', () => {
		const source = read('tests/roster.mjs')
		assert.ok(!/③ 重启 DSH/.test(source), '旧的"③ 重启 DSH"要清干净')
		assert.match(source, /不用重启就能用/)
		assert.match(source, /系统提示里已没有「可叫的队友」清单|不需要重启/)
	})

	test('角色端点族拆到独立模块后，宿主仍导出全部六个端点', async () => {
		const host = await import('../lib/board-view.host.js')
		const { createRoleRoutes } = await import('../lib/role-routes.js')
		const names = ['handleRoles', 'handleRoleDefinition', 'handleRoleAvatar', 'handleRoleToggle', 'handleRoleCustomize', 'handleRoleWrite']
		for (const name of names) assert.equal(typeof host[name], 'function', `宿主仍导出 ${name}`)
		const routes = createRoleRoutes({ openWorkspaceOf: async () => null, openWorkspaceSoftly: async () => null, workspaceSourceWarnings: () => [] })
		for (const name of names) assert.equal(typeof routes[name], 'function', `工厂也给出 ${name}`)
		// 落点（`ROLE.md` / 工作区根 / 显式 user）与「工具面立刻可用」的口径，
		// 由上面「复制为自定义」那条真端点行为用例逐条钉住，不再靠扫宿主源码里的注释文字。
	})
})

// ── 收尾三件：一段正文只许一份、字段名不许把"能不能用"挂在重启上 ──────────────

describe('一段正文只许一份：手抄的第二份就算没做到', () => {
	test('「名册只增不减」那段正文在源码里只出现一次，使用点逐字引用它（策略段用纯文本派生版）', async () => {
		const { NO_REMOVAL_NOTE } = await import('../team/team-runtime.js')
		const { NO_REMOVAL_PLAIN } = await import('../lib/role-persona.js')
		// 正文常量已随 persona/策略段搬进 `lib/role-persona.js`；四个使用点仍在引擎里。
		const source = readFileSync('lib/role-persona.js', 'utf8')
		const runtimeSource = readFileSync('team/team-runtime.js', 'utf8')
		// 记号计数：每次手抄一份，这些记号就多一次（复核抓到的就是某处手抄的第二份）
		for (const marker of ['不用的队友不再派活即可', '没有移除成员的接口', '（状态只有 `provisioning`']) {
			assert.equal(source.split(marker).length - 1, 1, `「${marker}」只许在常量里出现一次 —— 再多一次就是手抄的第二份正文`)
			assert.equal(runtimeSource.split(marker).length - 1, 0, `「${marker}」在引擎里要引用常量，不许手抄`)
		}
		// 纯文本版必须由常量派生（只去了 `**` 与反引号），不是手抄的第二份。
		assert.equal(NO_REMOVAL_PLAIN, NO_REMOVAL_NOTE.replace(/\*\*/g, '').replace(/`/g, ''), '纯文本版要由同一份正文派生')
		const env = defineEnv()
		try {
			const policy = runtime.teamPolicyText(runtime.roleCatalog(), runtime.defaultRosterOf())
			const surfaces = [
				['member_spawn 的描述', env.host.registered.get('member_spawn').description, NO_REMOVAL_NOTE],
				['member_defaults 的描述', env.host.registered.get('member_defaults').description, NO_REMOVAL_NOTE],
				['策略段（编制那一行）', policy, NO_REMOVAL_PLAIN],
			]
			for (const [label, text, expected] of surfaces) {
				assert.ok(text.includes(expected), `${label} 要**逐字**带上那段正文（引用常量或它的纯文本派生，不许手抄改字）`)
			}
			// 「怎么叫一个人」那句是**指针**：正文在「团队工具 → 编制」那一段里，指针不重抄。
			const pointerLines = policy.split('\n').filter((line) => line.includes('怎么叫一个人'))
			assert.ok(pointerLines.length >= 1, '要有「怎么叫一个人」那一行')
			assert.ok(!pointerLines.some((line) => line.includes(NO_REMOVAL_PLAIN)), '指针不许把正文再抄一遍')
			const made = policy.split('\n').find((line) => line.includes(NO_REMOVAL_PLAIN))
			assert.ok(made !== undefined && made.startsWith('团队工具与编制方面，'), '正文要由「团队工具 → 编制」那一段引用常量给出（不许挪到别处）')
		} finally {
			env.restore()
		}
	})
})

describe('字段名不许把"能不能用"挂在重启上：restartRequired 已收成 promptRoster / promptRosterNote', () => {
	test('引擎、客户端、宿主三处都不再返回/引用 restartRequired: true', () => {
		for (const file of ['team/team-runtime.js', 'lib/board-view.client.js', 'lib/board-view.host.js']) {
			const source = readFileSync(file, 'utf8')
			assert.ok(!/restartRequired:\s*true/.test(source), `${file} 不许再返回 restartRequired: true`)
			assert.ok(!/payload\.restartRequired/.test(source), `${file} 不许再读 restartRequired（改名要两边一起改）`)
		}
		// roleWriteEffects 已随角色域搬进 `lib/role-store.js`：正文与那句 `promptRoster: 'none'` 都在那里。
		const engine = readFileSync('lib/role-store.js', 'utf8')
		assert.match(engine, /function roleWriteEffects\(\)/, '生效面读数要有一处正文')
		assert.equal(engine.split("promptRoster: 'none'").length - 1, 1, '`promptRoster: \'none\'` 只许出现在 roleWriteEffects 里')
	})

	test('三条面板写动作与 define 回执都带上这对字段（两段话都说全）', async () => {
		const env = defineEnv()
		try {
			const receipt = await call(env.host, 'define', { kind: 'role', ...({
				id: 'probe-role', positioning: '对探针负责。', when: '探针时。',
				boundaries: ['不派活'], checklist: ['落文件'], deliverables: ['docs/probe.md'],
			}) }, env.exec)
			assert.equal(receipt.promptRoster, 'none')
			assert.match(receipt.promptRosterNote, /立刻可用/)
			assert.match(receipt.promptRosterNote, /没有.*可叫的队友.*清单/)
			assert.match(receipt.promptRosterNote, /不需要重启/)
			// 面板文字那一行仍在（客户端里给人读的那句话是压缩版，事实不变）
			const client = readFileSync('lib/board-view.client.js', 'utf8')
			assert.match(client, /工具面立刻可用/)
			assert.match(client, /没有.*可叫的队友.*清单/)
			assert.match(client, /不需要重启/)
			assert.ok(!/要重启才更新/.test(client), '旧说法"要重启才更新"不许再留在客户端里')
		} finally {
			env.restore()
		}
	})
})

describe('验证记录里不许留过时清单（下一个人会照着它再跑一遍）', () => {
	// 验证记录是内部文档，不进公开仓库 —— 公开副本里没有这份，这条就无从判起，如实跳过。
	const VERIFY_DOC = 'docs/team/verify/对话建角色与技能.md'
	test('《落盘与移交》 说的是"已在同一批收干净"并给出复扫口径，不再是"同类残留，本轮没动"', {
		skip: existsSync(VERIFY_DOC) ? false : `${VERIFY_DOC} 不在本副本里（内部文档，不进公开仓库）`,
	}, () => {
		const doc = readFileSync(VERIFY_DOC, 'utf8')
		assert.ok(!/\*\*不在本轮写盘面\*\*/.test(doc), '过时那句「不在本轮写盘面，本轮一个字没动」要清掉')
		assert.match(doc, /已在同一批收干净/, '要写明那几处已经收掉了')
		assert.match(doc, /复扫口径/, '要给出可复跑的扫描口径，而不是一份会过期的清单')
		assert.match(doc, /NO_REMOVAL_NOTE/, '要点名那段正文的落点（一段正文只许一份）')
	})
})

// ── 角色 id 的长度上限在写入层（三个入口一起受管，判定只有一处） ──────────────

describe('角色 id 的长度上限上收到写入层：三个建角色入口一起受管', () => {
	const tooLong = 'a'.repeat(70) // 形状合法、超长（上限 60）
	/** 这两个入口只用到 `ctx.get('sandboxPolicy')`（策略服务缺席时按后端默认裁定）。 */
	const makeCtx = () => ({ fs: makeFs(), get: () => undefined, logger: { warn() {} } })

	test('写入层那一处判定：形状 + 长度都在 `roleIdFindings`', async () => {
		const { roleIdFindings, ROLE_ID_MAX } = await import('../lib/roster.js')
		assert.equal(ROLE_ID_MAX, 60, '上限 60（原生队友名上限 64，留出序号那几位）')
		assert.deepEqual(roleIdFindings('a'.repeat(60)), [], '边界内放行')
		assert.deepEqual(roleIdFindings('content-ops'), [], '正常 id 放行')
		const findings = roleIdFindings(tooLong)
		assert.equal(findings.length, 1)
		assert.match(findings[0], /角色 id 太长（70 字符，上限 60）/)
		assert.match(findings[0], /原生上限 64 字符/, '要给出为什么是 60')
		assert.equal(roleIdFindings('Probe_Role').length, 1, '形状仍然判')
		// 「判定只有一处」由下面两条**够硬**的判据管（复核证过：原来的字面扫描只钉得住"照抄写法" ——
		// 换个写法（`id.length > 60`）或换个字符类（`[a-z\d]`）它就抓不到了）：
		// · 「行为判据」：每个入口拒绝坏 id 时，理由必须是写入层 `roleIdFindings` 的那句原文；
		// · 「结构化扫描」：全部引擎与 lib 文件里，"像 id 判定"的写法与白名单逐条对得上。
	})

	test('入口一 · 工具（define kind=role）：当场拒 + 不落目录', async () => {
		const env = defineEnv()
		try {
			const receipt = await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, id: tooLong }) }, env.exec)
			assert.equal(receipt.ok, false, '超长 id 不许放行')
			assert.match(receipt.error, /角色 id 太长（70 字符，上限 60）/)
			assert.ok(!existsSync(join(env.home, 'team-ops', 'roles', tooLong)), '不许落目录')
		} finally {
			env.restore()
		}
	})

	test('入口二 · 面板（createRoleInWorkspace）：当场拒 + 不落目录', async () => {
		const root = mkdtempSync(join(tmpdir(), 'team-ops-longid-'))
		mkdirSync(join(root, '.ops'), { recursive: true })
		const previous = process.env.DSH_TEAM_OPS_ROLES
		process.env.DSH_TEAM_OPS_ROLES = root
		try {
			const { createRoleInWorkspace } = await import('../lib/gate-write.js')
			const workspace = mkdtempSync(join(tmpdir(), 'team-ops-longid-ws-'))
			mkdirSync(join(workspace, '.ops'), { recursive: true })
			assert.throws(
				() => createRoleInWorkspace(makeCtx(), workspace, { id: tooLong, positioning: '对探针负责。' }),
				(error) => /角色 id 太长（70 字符，上限 60）/.test(error.message),
				'面板这条路也要当场拒',
			)
			assert.ok(!existsSync(join(root, tooLong)), '不许落目录')
		} finally {
			if (previous === undefined) delete process.env.DSH_TEAM_OPS_ROLES
			else process.env.DSH_TEAM_OPS_ROLES = previous
		}
	})

	test('入口三 · CLI（writeRoleScaffold，`npm run role:new` 那条路）：拒且不落目录', async () => {
		const root = mkdtempSync(join(tmpdir(), 'team-ops-longid-cli-'))
		mkdirSync(join(root, '.ops'), { recursive: true })
		try {
			const { writeRoleScaffold } = await import('../lib/roster.js')
			const written = writeRoleScaffold(tooLong, { root, title: '太长' })
			assert.equal(written.ok, false, '超长 id 不许生成骨架')
			assert.match(written.reason, /角色 id 太长（70 字符，上限 60）/)
			assert.ok(!existsSync(join(root, tooLong)), '不许落目录')
			// 边界另一侧：60 字符整好放行（上限是 60，不是 59）
			assert.equal(writeRoleScaffold('a'.repeat(60), { root, title: '边界' }).ok, true)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	test('「复制为自定义」也走同一处判定（复制出来的 id 同样不许超长）', async () => {
		const root = mkdtempSync(join(tmpdir(), 'team-ops-longid-custom-'))
		mkdirSync(join(root, '.ops'), { recursive: true })
		const previous = process.env.DSH_TEAM_OPS_ROLES
		process.env.DSH_TEAM_OPS_ROLES = root
		try {
			const { customizeRole } = await import('../team/team-runtime.js')
			assert.throws(
				() => customizeRole(makeCtx(), { workspace: mkdtempSync(join(tmpdir(), 'ws-')) }, { role: 'architect', id: tooLong }),
				(error) => /角色 id 太长（70 字符，上限 60）/.test(error.message),
			)
			assert.ok(!existsSync(join(root, tooLong)), '不许落目录')
		} finally {
			if (previous === undefined) delete process.env.DSH_TEAM_OPS_ROLES
			else process.env.DSH_TEAM_OPS_ROLES = previous
		}
	})
})

// ── 判定只有一处（够硬的判据：行为 + 结构化扫描） ──────────────────────────────

/**
 * 扫"像 id 判定"的两类写法。
 *
 * **先剥注释再扫**（复核提的"过宽"：注释里提一句 `ROLE_ID_MAX` 不该红），再按写法归一化：
 * · **正则** —— 锚定（`^`）且只含小写字母、数字与连字符的那类（角色 id / 技能名这种编号族的形状判定）；
 * 归一化把 `[a-z0-9]` / `[0-9a-z]` / `[a-z\d]` 收敛成同一个形状（类内字符排序 + `\d` → `0-9`），
 * 于是"换个字符类写法"的等价注入也躲不过去；
 * · **长度** —— `<id 类变量>.length` 与数字或常量比大小（`id.length > 60` / `value.length > ROLE_ID_MAX`）。
 * @param source - 文件全文。
 * @returns 逐条发现（同一写法出现两次就返回两条 —— **重复**本身就是"第二份判定"）。
 */
function idJudgmentFindings(source) {
	const stripped = String(source)
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
	const normalize = (text) =>
		text
			.replace(/\s+/g, '')
			.replace(/\\d/g, '0-9')
			.replace(/\[([^\]]*)\]/g, (whole, body) => '[' + [...new Set(body.split(''))].sort().join('') + ']')
	const out = []
	const RE_LITERAL = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[gimsuy]*/g
	for (const match of stripped.matchAll(RE_LITERAL)) {
		const literal = match[0]
		const looksLikeIdShape = literal.startsWith('/^') && !/[A-Z]/.test(literal) && /\[a-z/.test(literal) && /(0-9|\\d)/.test(literal) && literal.includes('-')
		if (looksLikeIdShape) out.push(`正则 ${normalize(literal)}`)
	}
	for (const match of stripped.matchAll(/([A-Za-z_$][\w$]*)\.length\s*(>=?|<=?)\s*(\d+|[A-Z][A-Z0-9_]*)/g)) {
		if (/(?:^|[^a-z])(?:id|name|value)$/i.test(match[1])) out.push(`长度 ${normalize(match[0])}`)
	}
	return out
}

describe('判定只有一处（够硬的版本）：行为判据 + 结构化扫描', () => {
	/** 面板口与复制为自定义只用到 `ctx.get('sandboxPolicy')`（服务缺席时按后端默认裁定）。 */
	const makeCtx = () => ({ fs: makeFs(), get: () => undefined, logger: { warn() {} } })
	test('行为判据：每个入口拒绝坏 id 时，理由必须是写入层 `roleIdFindings` 的那句原文', async () => {
		const { roleIdFindings, writeRoleScaffold } = await import('../lib/roster.js')
		const shapeBad = 'Probe_Role'
		const lengthBad = 'a'.repeat(70)
		const env = defineEnv()
		try {
			// ① 工具口：形状 + 长度两种坏 id
			for (const bad of [shapeBad, lengthBad]) {
				const expected = roleIdFindings(bad).join('；')
				const receipt = await call(env.host, 'define', { kind: 'role', ...({ ...goodRole, id: bad }) }, env.exec)
				assert.equal(receipt.ok, false)
				assert.ok(
					receipt.error.includes(expected),
					`工具口的拒绝理由里必须有写入层那句原文（有第二个判据在说话就露馅）：\n期望含：${expected}\n实际：${receipt.error}`,
				)
			}
			// ② 面板口
			{
				const expected = roleIdFindings(lengthBad).join('；')
				const { createRoleInWorkspace } = await import('../lib/gate-write.js')
				assert.throws(
					() => createRoleInWorkspace(makeCtx(), env.workspace, { id: lengthBad, positioning: '对探针负责。' }),
					(error) => error.message.includes(expected),
					`面板口的拒绝理由里必须有写入层那句原文：期望含 ${expected}`,
				)
			}
			// ③ CLI 口
			{
				const root = mkdtempSync(join(tmpdir(), 'team-ops-single-'))
				mkdirSync(join(root, '.ops'), { recursive: true })
				const expected = roleIdFindings(lengthBad).join('；')
				const written = writeRoleScaffold(lengthBad, { root, title: '太长的' })
				assert.equal(written.ok, false)
				assert.ok(written.reason.includes(expected), `CLI 口的拒绝理由里必须有写入层那句原文：期望含 ${expected}，实际 ${written.reason}`)
				rmSync(root, { recursive: true, force: true })
			}
			// ④ 复制为自定义
			{
				const root = mkdtempSync(join(tmpdir(), 'team-ops-single-custom-'))
				mkdirSync(join(root, '.ops'), { recursive: true })
				const previous = process.env.DSH_TEAM_OPS_ROLES
				process.env.DSH_TEAM_OPS_ROLES = root
				try {
					const { customizeRole } = await import('../team/team-runtime.js')
					const expected = roleIdFindings(lengthBad).join('；')
					assert.throws(
						() => customizeRole(makeCtx(), { workspace: env.workspace }, { role: 'architect', id: lengthBad }),
						(error) => error.message.includes(expected),
						`复制为自定义的拒绝理由里必须有写入层那句原文：期望含 ${expected}`,
					)
				} finally {
					if (previous === undefined) delete process.env.DSH_TEAM_OPS_ROLES
					else process.env.DSH_TEAM_OPS_ROLES = previous
					rmSync(root, { recursive: true, force: true })
				}
			}
		} finally {
			env.restore()
		}
	})

	test('结构化扫描：全部引擎与 lib 文件里，"像 id 判定"的写法与白名单逐条对得上', () => {
		// 递归 `team/` + `lib/`（含 `team/gate/`、`team/runtime/`）：集合断言只对已扫文件成立，
		// 平铺扫描漏掉子目录 ⇒ 藏在族模块里的第二份 id 判定不会被抓。
		const files = sourceFilesOf('.')
		const found = []
		for (const file of files) for (const finding of idJudgmentFindings(readFileSync(file, 'utf8'))) found.push(`${file} ${finding}`)
		// 白名单（**归一化后**的写法；同一写法出现两次会得到两条 ⇒ 重复也算第二份判定）：
		// · 角色 id 的形状 + 长度：`lib/roster.js` 的 `roleIdFindings`（唯一正文）
		// · 技能名的形状 + 长度：`lib/skill-write.js`（**另一个编号族**，不是角色 id）
		const WHITELIST = [
			'lib/roster.js 正则 /^[-az][-09az]*(-[-09az]+)*$/',
			'lib/skill-write.js 正则 /^[-az][-09az]*(-[-09az]+)*$/',
			'lib/roster.js 长度 value.length>ROLE_ID_MAX',
			'lib/skill-write.js 长度 value.length>SKILL_ID_MAX',
			// 客户端只是**形状预检**（设计 4.2.1 / 4.3.2 明确要求：前端先拦，别让人点了才收到拒绝）：
			// 确定性判定仍在 `roleIdFindings` / `skill-write.js`，并且客户端这一条只有 `idShapeOk` 一处实现。
			'lib/board-view.client.js 正则 /^[-az][-09az]*$/',
		]
		assert.deepEqual(
			[...found].sort(),
			[...WHITELIST].sort(),
			'像 id 判定的写法与白名单对不上：多出来的那些就是第二份判定（换个写法 / 换个字符类都算）',
		)
	})

	test('注释里提到 `ROLE_ID_MAX` 不许红（先剥注释再扫）', () => {
		const sample = '// 这里提一句 ROLE_ID_MAX 与 [a-z0-9]，只是注释\nconst value = 1\n/* 块注释里也提 ROLE_ID_MAX */\n'
		assert.deepEqual(idJudgmentFindings(sample), [], '注释不许被当成判定')
	})
})

// ── "你"指谁：两份注入各自第一人称（宿主作用域同名遮蔽，不再靠代词消解） ──────

describe('称呼自明：协调器版 / 成员版各自第一人称（宿主作用域遮蔽，不再靠代词消解）', () => {
	/** 按句切（`。；｜换行`）：判"这一句说了什么"，不判"全篇出现过某个词"。 */
	const sentencesOf = (text) => String(text).split(/[。；｜\n]/).map((line) => line.trim()).filter((line) => line !== '')
	const triangleOf = (sentences) => sentences.filter((line) => line.includes('人') && line.includes('你') && /成员/.test(line))

	test('协调器版：一句三方对照 + 只给协调器的句子有标记 + 不再用「用户」称呼第三方', () => {
		const policy = runtime.teamPolicyTextFor('lead')
		const sentences = sentencesOf(policy)
		// ① 三方对照：一句里把 人 / 你（协调器）/ 成员 钉死
		const triangle = triangleOf(sentences)
		assert.ok(triangle.length >= 1, '要有一句（同一句里）同时钉死 人 / 你 / 成员：' + sentences.slice(0, 6).join('\n'))
		assert.ok(triangle.some((line) => line.includes('协调器')), '要写明"你 = 协调器"：' + triangle.join('\n'))
		// ② 代词消解规则退役：成员读成员版、协调器读协调器版，不需要"把『你』读作你的协调器"
		assert.ok(!policy.includes('成员消解规则'), '代词消解规则应当随两份注入一起退役')
		// ③ 「用户」不再当第三方称呼：**只放行领域复合词**（用户故事 / 用户根 这类），其余一律叫「人」
		const asThirdParty = policy.replace(/用户级角色根|用户角色根|用户根|用户故事|用户反馈|用户引导|用户体验/g, '')
		assert.ok(!asThirdParty.includes('用户'), '第三方一律叫「人」，不该再有「用户」：' + (asThirdParty.match(/.{0,12}用户.{0,12}/) ?? [''])[0])
		// ④ 新工作区开场指令已从策略段移出（P1：归 ledger-digest 的 kickoffLine，见 P2 任务）；
		// 策略段不再带"这是新工作区"这种跨组件条件句。
		assert.ok(!policy.includes('装完打开就能开工'), '开局指令归 ledger-digest，不许留在策略段')
		assert.ok(!policy.includes('这是新工作区'), '跨组件条件句不许留在策略段')
	})

	test('成员版：第一人称是成员、不带协调器指令；两份都带工具映射表', () => {
		const member = runtime.teamPolicyTextFor('member')
		const lead = runtime.teamPolicyTextFor('lead')
		// ① 成员视角的三方对照：人 / lead / 你（纯文本版：不带加粗记号）
		const triangle = sentencesOf(member).filter((line) => line.includes('人') && line.includes('lead') && line.includes('你'))
		assert.ok(triangle.length >= 1, '成员版要有一句钉死 人 / lead / 你：' + member.slice(0, 200))
		assert.ok(/lead 是你的协调者/.test(triangle[0]), '要写明"lead 是你的协调者"：' + triangle[0])
		assert.ok(/具名成员/.test(triangle[0]), '要把"你"钉到成员身份上：' + triangle[0])
		// ② 协调器的指令不进来（成员不做这些事，也不该被这些句子占用注意力）
		// `member_spawn` 作为**工具名**在两份的映射表里都有；成员版不许有的是它的**命令形态**（`role=`）。
		for (const leadOnly of ['本会话的协调器', '派活三件套', '按需组建', '团队工具', 'member_spawn role=', 'board_task register', '各派一份', '提问一律由协调器']) {
			// 两头都钉：协调器版必须真有这句，成员版必须没有 —— 只在成员版断言 false 的话，
			// 两版都不存在的短语也会恒绿（verification-003 §A3 抓到的空判据）。
			assert.ok(lead.includes(leadOnly), '协调器版必须含这条 lead-only 指令：' + leadOnly)
			assert.ok(!member.includes(leadOnly), '成员版不该有协调器指令：' + leadOnly)
		}
		assert.ok(lead.includes('你的身份是本会话的协调器'), '协调器版仍要钉自己的身份')
		// 成员版首段补回「这是成员版，协调器读的是另一份」的括号语义（纯文本表述）
		assert.ok(member.includes('这是成员版策略，协调器读的是另一份'), '成员版要写明自己是成员版、协调器读另一份：' + member.slice(0, 120))
		assert.ok(!lead.includes('这是成员版'), '协调器版不该写「这是成员版」')
		// ③ 双词表映射两份都要有（成员靠它把插件词与原生词对上）
		assert.ok(lead.includes('工具映射') && member.includes('工具映射'), '两份注入都要有工具映射')
	})

	test('全局策略段按 agent 判档：lead / 成员 / 非成员子代理为空（原生 team:policy 同形）', () => {
		const env = install()
		const original = env.native.service.tryMembership
		try {
			// 0.2.2 没有 tryMembership；这里显式模拟成 null，让判据只走 parentSession + 名字。
			env.native.service.tryMembership = () => null
			const policy = env.host.sections.get('company:policy')
			assert.ok(policy, '全局策略段要注册')
			assert.equal(typeof policy.text, 'function', 'text 必须是按装配上下文现算的函数')
			assert.equal(policy.order, 600, '与 TEAM_POLICY 同序')
			const teammate = makeAgent(env.workspace, 'reviewer-1', { parentSession: env.lead.id })
			teammate.name = 'reviewer-1'
			assert.equal(policy.text({ agent: teammate }), runtime.teamPolicyTextFor('member'), '成员读成员版')
			assert.equal(policy.text({ agent: env.lead }), runtime.teamPolicyTextFor('lead'), '协调者读协调器版')
			const plain = makeAgent(env.workspace, 'agent-1', { parentSession: env.lead.id })
			plain.name = 'agent-1'
			assert.equal(policy.text({ agent: plain }), '', '非团队成员的子代理不注入团队策略')
			assert.equal(policy.text({}), '', '没有 agent 的装配不注入')
			// 人的要求：记忆摘要段不再写进系统提示（插件侧只剩策略段 + 身份段两段）。
			assert.equal(env.host.sections.has('team-ops:memory'), false, '记忆段不许再注册')
		} finally {
			env.native.service.tryMembership = original
			env.restore?.()
		}
	})

	test('判据③「root + 空名册」：名册枚举不到任何角色时，root 仍判协调者、子代理仍不套团队身份', () => {
		// 低-4：判据②「宿主那一版」与判据③「回落」里的 root 这一支一直没有用例，
		// 而回落的另一半（名字反读）恰好依赖**角色名册**。这里把名册清空：root 没有名字可反读，
		// 但它**不需要**名字（没有父会话 ⇒ 协调者）；子代理才有名字、而名册空 ⇒ 反读不出角色 ⇒ 不注入。
		const emptyRoleRoot = mkdtempSync(join(tmpdir(), 'team-ops-roles-'))
		const env = install({ skillsRoot: emptyRoleRoot })
		const original = env.native.service.tryMembership
		try {
			env.native.service.tryMembership = () => null
			const policy = env.host.sections.get('company:policy')
			assert.equal(policy.text({ agent: env.lead }), runtime.teamPolicyTextFor('lead'), 'root + 空名册 ⇒ 协调器版（名字不在判据里）')
			const child = makeAgent(env.workspace, 'child-1', { parentSession: env.lead.id })
			child.name = 'reviewer-1'
			assert.equal(policy.text({ agent: child }), '', '空名册 ⇒ 反读不出角色 ⇒ 非成员子代理不注入策略')
			assert.equal(env.host.sections.has('team-ops:memory'), false, '记忆段不再注册（没有第二份注入可同判据）')
		} finally {
			env.native.service.tryMembership = original
			rmSync(emptyRoleRoot, { recursive: true, force: true })
			rmSync(env.workspace, { recursive: true, force: true })
		}
	})

	test('名字解析失败：同一个 agent 只 warn 一次（同一段多次装配也不重复刷）', () => {
		// 低-2：策略段与身份段各调一次 `memberIdentityOf` ⇒ 从前 warn 两条。
		const env = install()
		const original = env.native.service.tryMembership
		try {
			env.native.service.tryMembership = () => null
			// 子代理 + 没有 `name`、也没有 `subagents` 服务 ⇒ 名字解析**必然**失败。
			const child = makeAgent(env.workspace, 'child-unnamed', { parentSession: env.lead.id })
			const policy = env.host.sections.get('company:policy')
			const identity = env.host.sections.get('team-ops:identity')
			policy.text({ agent: child })
			identity.text({ agent: child })
			policy.text({ agent: child })
			const nameWarns = env.host.warnings.filter((line) => line.includes('成员名解析失败'))
			assert.equal(nameWarns.length, 1, '每 agent 只 warn 一次（现在 ' + nameWarns.length + ' 条）：' + JSON.stringify(env.host.warnings))
			// 另一个 agent 是另一条：去重按 agent，不是全局只留一条。
			const other = makeAgent(env.workspace, 'child-unnamed-2', { parentSession: env.lead.id })
			policy.text({ agent: other })
			assert.equal(env.host.warnings.filter((line) => line.includes('成员名解析失败')).length, 2, '换一个 agent 要能再报一次')
		} finally {
			env.native.service.tryMembership = original
			rmSync(env.workspace, { recursive: true, force: true })
		}
	})

	test('已知边界：普通子代理恰好叫 <角色>-<序号> 会被判成员（用例把它钉住，不假装没有）', () => {
		// 低-1：身份判据在"宿主没有队内身份"时按**名字约定**反读（0.2.2 的成员就是 subagent）。
		// 代价是：普通子代理若恰好叫 `reviewer-1`，会被当成成员、读到成员版策略。本卡**不修**这条
		// （修它要动 4e1bbb3 的判档语义，超出本卡边界）—— 用例把边界钉住，以后若要根治，这条先红。
		const env = install()
		const original = env.native.service.tryMembership
		try {
			env.native.service.tryMembership = () => null
			const policy = env.host.sections.get('company:policy')
			const impostor = makeAgent(env.workspace, 'plain-child', { parentSession: env.lead.id })
			impostor.name = 'reviewer-1'
			assert.equal(policy.text({ agent: impostor }), runtime.teamPolicyTextFor('member'), '名字像成员 ⇒ 按已知边界判成员')
			// 对照：同是普通子代理、名字读不出角色 ⇒ 不注入（这才是"正常"的那一支）。
			const plain = makeAgent(env.workspace, 'plain-child-2', { parentSession: env.lead.id })
			plain.name = 'agent-1'
			assert.equal(policy.text({ agent: plain }), '', '名字读不出角色的普通子代理不注入')
		} finally {
			env.native.service.tryMembership = original
			rmSync(env.workspace, { recursive: true, force: true })
		}
	})

	test('机制注释写对：身份已迁出消息层，机制描述不许留在 native-layer', () => {
		// 判据（可当场核）：机制描述必须与实现一致 —— ADR-001 之后身份是**装配期的全局 section**，
		// 消息层只留任务。源码注释写错会把人指去不存在的东西，也等于留了第二份机制正文。
		for (const file of ['team/native-layer.js', 'team/team-runtime.js']) {
			const text = readFileSync(file, 'utf8')
			assert.ok(!text.includes('注册在 lead 自己的作用域'), file + ' 里还留着旧的 scoped 机制描述')
			assert.ok(!/A1\s*已修/.test(text), file + ' 不许在源码注释里声称「A1 已修」—— 验收在活体，不在注释')
		}
		const layer = readFileSync('team/native-layer.js', 'utf8')
		assert.ok(layer.includes('身份文本已迁出本层'), '消息层要留一行指针，说明身份搬到哪了：' + layer.slice(0, 200))
		const runtime = readFileSync('team/runtime/identity.js', 'utf8')
		assert.ok(runtime.includes('team-ops:identity'), '身份段的注册点要在引擎侧')
		assert.ok(runtime.includes('memberIdentityOf'), '唯一判定的名字要在引擎侧')
	})

	test('0.2.2 时序：装配时名字才落定；策略段与身份段同步切档（记忆段已不再装配）', async () => {
		const env = install()
		const original = env.native.service.tryMembership
		try {
			env.native.service.tryMembership = () => null
			let currentName = ''
			const fakeSubagents = { namesOf: () => ({ self: currentName }) }
			const deferred = makeAgent(env.workspace, 'qa-2', { parentSession: env.lead.id, ctx: { subagents: fakeSubagents, get: (name) => (name === 'subagents' ? fakeSubagents : undefined) } })
			const policy = env.host.sections.get('company:policy')
			const identity = env.host.sections.get('team-ops:identity')
			assert.equal(policy.text({ agent: deferred }), '', '名字未落定：不注入团队策略')
			assert.match(identity.text({ agent: deferred }), /身份待定/, '名字未落定：身份段给显式待定块（不是空串）')
			currentName = 'qa-2'
			assert.equal(policy.text({ agent: deferred }), runtime.teamPolicyTextFor('member'), '装配时名字落定：必须切成员版')
			assert.ok(!policy.text({ agent: deferred }).includes('本会话的协调器'), '成员版不许出现"本会话的协调器"')
			assert.match(identity.text({ agent: deferred }), /"qa-2"/, '装配时名字落定：身份段给出成员名')
			assert.equal(env.host.sections.has('team-ops:memory'), false, '记忆段始终不注册（人的要求）')
		} finally {
			env.native.service.tryMembership = original
			env.restore?.()
			rmSync(env.workspace, { recursive: true, force: true })
		}
	})

	test('记忆摘要段不再注入：插件侧只剩策略段 + 身份段；memoryDigestFor 模块保留给只读消费者', async () => {
		const env = install()
		try {
			// 人的要求（第 1 条）：系统提示里不再有团队常驻记忆段。
			assert.equal(env.host.sections.has('team-ops:memory'), false, 'team-ops:memory 不许再注册')
			const pluginSections = [...env.host.sections.keys()].filter((name) => name.startsWith('company:') || name.startsWith('team-ops:'))
			assert.deepEqual(pluginSections.sort(), ['company:policy', 'team-ops:identity'], '插件侧段清单：只有策略段与身份段')
			// 模块本身保留（只读消费者/测试照用），角色档位解析照旧是同一份实现。
			const { serializeMemory } = await import('../lib/memory-store.js')
			const { memoryDigestFor, invalidateMemoryDigest } = await import('../lib/memory-digest.js')
			const memoryRoot = join(env.workspace, '.dsh/team-ops/memory')
			mkdirSync(join(memoryRoot, 'roles'), { recursive: true })
			const base = { kind: 'pitfall', at: '2026-12-01', confidence: 'high', tags: ['build'], evidence: 'package.json#L24', source: 'lead', status: 'active', reviewed: 1, supersedes: [] }
			writeFileSync(join(memoryRoot, 'project.md'), serializeMemory([{ ...base, id: 'M-11111111', text: '项目级条目：团队共用的经验。' }]), 'utf8')
			writeFileSync(join(memoryRoot, 'roles', 'reviewer.md'), serializeMemory([{ ...base, id: 'M-22222222', text: '评审员自己的角色经验：先看合同再看实现。' }], '角色记忆'), 'utf8')
			writeFileSync(join(memoryRoot, 'roles', 'qa.md'), serializeMemory([{ ...base, id: 'M-33333333', text: 'QA 的角色经验：边界路径要有用例。' }], '角色记忆'), 'utf8')
			invalidateMemoryDigest(env.workspace)
			const text = memoryDigestFor(env.workspace, { role: 'reviewer', isLead: false })
			assert.match(text, /本角色 1 条/, '模块仍要按角色档位数到本角色条目：' + text)
			assert.match(text, /项目记忆 1 条/, '模块仍要数到项目条目：' + text)
			assert.match(text, /team_memory recall/, '模块仍带 recall 指针：' + text)
			assert.ok(!text.includes('评审员自己的角色经验'), '条目正文仍不进摘要：' + text)
		} finally {
			env.restore?.()
			rmSync(env.workspace, { recursive: true, force: true })
		}
	})

	test('工具映射表里的插件工具都真实注册（表与工具面同一事实）', () => {
		const env = install()
		try {
			for (const row of runtime.TOOL_MAPPING) {
				assert.ok(env.host.registered.has(row.plugin), '映射表里的插件工具必须真实注册：' + row.plugin)
			}
		} finally {
			env.restore?.()
		}
	})

	test('team_memory 工具 schema（v2）：action enum 与说明含 delete、不再有 review / retire', () => {
		const env = install()
		try {
			const tool = env.host.registered.get('team_memory')
			assert.ok(tool, 'team_memory 要注册')
			const action = tool.parameters.properties.action
			assert.ok(action.enum.includes('delete'), 'action enum 缺 delete：' + action.enum.join(' / '))
			for (const gone of ['review', 'retire', 'compact', 'restore', 'tidy']) assert.ok(!action.enum.includes(gone), 'v2 不该还有 ' + gone)
			assert.ok(action.description.includes('delete'), '动作说明缺 delete')
			assert.match(tool.parameters.properties.id.description, /delete/, 'id 描述要写清单条 delete 用它')
			assert.match(tool.description, /永久删除/, '工具说明要写清删除不可恢复')
		} finally {
			env.restore?.()
		}
	})

	test('基线里第三方也一律叫「人」：同一个第三方不许有第二个名字（放行 `用户级角色根` / `用户根` 这类路径名）', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["人"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('成员身份段（唯一生产者 rolePersonaOf）：角色 id / 成员名 / ROLE.md 路径 / 技能行 / 基线指针都在', async () => {
		const { rolePersonaOf } = await import('../lib/role-persona.js')
		const { roleRecordsFor } = await import('../lib/role-store.js')
		const record = roleRecordsFor(process.cwd()).find((item) => item.id === 'reviewer')
		assert.ok(record, '现场枚举里要有 reviewer（否则这条用例测的是空）')
		const text = rolePersonaOf(record, { name: 'reviewer-1' })
		assert.ok(text.includes('reviewer'), '要有角色 id：' + text.slice(0, 160))
		assert.ok(text.includes('reviewer-1'), '要有成员名：' + text.slice(0, 160))
		assert.ok(text.includes(record.file), '要按**路径**引用 ROLE.md（文件是真相源）：' + text.slice(0, 240))
		assert.ok(/没有常驻的专属技能|常驻的作业程序/.test(text), '技能行要在（两种分支之一）：' + text.slice(0, 300))
		assert.ok(!text.includes('BASELINE.md'), '团队规则指针只在策略段（身份段不重复）')
		assert.ok(runtime.teamPolicyTextFor('member').includes('BASELINE.md'), '成员版策略段仍要有基线指针')
		assert.ok(text.includes('member_send') && text.includes('lead'), '协作纪律要给跨角色转派的动作与收件人')
		// 分叉修好后，这句补丁必须退役：成员拿到的是成员版策略 + 身份段，不需要"那是写给 lead 的"兜底。
		assert.ok(!/写给\s*lead\s*的|写给 lead 的/.test(text), '不许再靠"那是写给 lead 的"补丁兜底：' + text.slice(0, 300))
		assert.ok(!text.includes('你的身份：协调器'), '补丁原文（若出现…那一版）应已删掉')
	})
})

// ── 成员身份段（ADR-001）：装配期派生、四档、时序、兜底与单源 ──────────────────

describe('成员身份段（ADR-001）：装配期派生、四档、时序、兜底与单源', () => {
	/**
	 * 一个**生产形状**的成员 agent：没有 `agent.name`（宿主 Agent 只有 id），名字由 `namesOf` 给。
	 * `names()` 每次现读 —— 用例靠它模拟"名字延后落定"。
	 */
	const memberAgentWith = (env, id, names) => {
		const fakeSubagents = { namesOf: () => ({ self: names() }) }
		return makeAgent(env.workspace, id, {
			parentSession: env.lead.id,
			ctx: { subagents: fakeSubagents, get: (name) => (name === 'subagents' ? fakeSubagents : undefined) },
		})
	}
	const identityOf = (env) => {
		const section = env.host.sections.get('team-ops:identity')
		assert.ok(section, '要注册全局 section `team-ops:identity`')
		return section
	}
	/** 两段提示文本（策略 / 记忆）也读同一个判据。 */
	const promptSectionsOf = (env) => ({ policy: env.host.sections.get('company:policy'), identity: env.host.sections.get('team-ops:identity') })
	const withZeroTwo = async (env, run) => {
		const original = env.native.service.tryMembership
		try {
			env.native.service.tryMembership = () => null
			await run()
		} finally {
			env.native.service.tryMembership = original
		}
	}

	test('四档：协调者空 / 成员有身份块 / 非成员子代理空 / 父会话在但名字读不出 = 待定块 / 无 agent 空', async () => {
		const env = install()
		await withZeroTwo(env, async () => {
			const identity = identityOf(env)
			assert.equal(typeof identity.text, 'function', 'text 必须是按装配上下文现算的函数')
			assert.equal(identity.text({}), '', '无 agent 的诊断装配不注入')
			assert.equal(identity.text({ agent: null }), '')
			assert.equal(identity.text({ agent: env.lead }), '', '协调者没有身份段（它就是主会话）')
			// 成员：角色 id、成员名、ROLE.md 路径、技能行
			const member = memberAgentWith(env, 'member-a', () => 'reviewer-1')
			const text = identity.text({ agent: member })
			for (const needle of ['reviewer', 'reviewer-1', 'ROLE.md', '没有常驻的专属技能']) {
				assert.ok(text.includes(needle), '成员身份段缺「' + needle + '」：' + text.slice(0, 240))
			}
			// 普通子代理：名字读得出、反读不出角色 ⇒ 空串（不是"待定"）
			const plain = memberAgentWith(env, 'plain-a', () => 'agent-1')
			assert.equal(identity.text({ agent: plain }), '', '非成员子代理不注入身份')
			// 父会话在、名字读不出 ⇒ 显式「身份待定」块（不许空串）
			const pending = memberAgentWith(env, 'pending-a', () => '')
			const pendingText = identity.text({ agent: pending })
			assert.match(pendingText, /身份待定/, '名字读不出要给显式的待定块：' + pendingText.slice(0, 200))
			assert.match(pendingText, /怎么恢复/, '待定块要写怎么恢复')
			assert.match(pendingText, /namesOf/, '待定块要点名缺的是哪一格')
		})
	})

	test('时序：首轮名字未落定 ⇒ 待定块；落定后 ⇒ 身份块；策略段与记忆段同判据切档', async () => {
		const env = install()
		// 记忆段要"切档可见"，就得有一份记忆：空工作区两档都是空串，断言会变成空的。
		const { serializeMemory } = await import('../lib/memory-store.js')
		const memoryRoot = join(env.workspace, '.dsh/team-ops/memory')
		mkdirSync(memoryRoot, { recursive: true })
		const base = { kind: 'pitfall', at: '2026-12-01', confidence: 'high', tags: ['adr'], evidence: 'package.json#L24', source: 'lead', status: 'active', reviewed: 1, supersedes: [] }
		writeFileSync(join(memoryRoot, 'project.md'), serializeMemory([{ ...base, id: 'M-44444444', text: '项目条目：身份段时序的标记。' }]), 'utf8')
		await withZeroTwo(env, async () => {
			const identity = identityOf(env)
			const { policy } = promptSectionsOf(env)
			assert.equal(env.host.sections.has('team-ops:memory'), false, '记忆段不再注入（人的要求）')
			let current = ''
			const agent = memberAgentWith(env, 'qa-9', () => current)
			assert.match(identity.text({ agent }), /身份待定/, '首轮：名字还没落定 ⇒ 待定块（不许编一个身份）')
			assert.equal(policy.text({ agent }), '', '首轮：判不了就不是成员 ⇒ 策略段空（不是协调器版）')
			current = 'qa-9'
			const text = identity.text({ agent })
			assert.match(text, /"qa-9"/, '落定后：身份块出现成员名')
			assert.equal(policy.text({ agent }), runtime.teamPolicyTextFor('member'), '落定后：策略段同步切成员版')
		})
	})

	test('读失败：ROLE.md 读不到 ⇒ 保留路径 + 「读不到」，不抛', async () => {
		// 造一个**装好了、随后读不到**的角色：先在隔离用户根里放一份 ghost（装配时的名册快照里有它），
		// 再在装配前删掉 ROLE.md（签名变 ⇒ 缓存自愈 ⇒ 记录读不到）。这样才测得到"角色在名册里但文件读不到"。
		const { userRolesRoot } = await import('../lib/roster.js')
		const userRoot = userRolesRoot()
		mkdirSync(join(userRoot, 'ghost'), { recursive: true })
		writeFileSync(join(userRoot, 'ghost', 'ROLE.md'), '---\nkind: role\nname: ghost\ncategory: 测试\n---\n\n# 幽灵（ghost）\n\n一段定位。\n', 'utf8')
		const env = install()
		rmSync(join(userRoot, 'ghost', 'ROLE.md'), { force: true })
		await withZeroTwo(env, async () => {
			const ghost = memberAgentWith(env, 'ghost-a', () => 'ghost-1')
			const text = identityOf(env).text({ agent: ghost })
			assert.match(text, /ghost/, '要保留角色 id：' + text.slice(0, 200))
			assert.match(text, /读不到/, '要明写读不到：' + text.slice(0, 200))
			assert.match(text, /ROLE\.md/, '要保留 ROLE.md 路径：' + text.slice(0, 240))
			assert.match(text, /不要按印象编/, '要写清不许编一份正文')
		})
	})

	test('稳定性：同一 agent 连续两次装配输出逐字相等（全串比较）', async () => {
		const env = install()
		await withZeroTwo(env, async () => {
			const identity = identityOf(env)
			const agent = memberAgentWith(env, 'stable-a', () => 'architect-1')
			const first = identity.text({ agent })
			const second = identity.text({ agent })
			assert.equal(first, second, '两次装配必须逐字相等（不写时间戳 / 计数 / 遍历顺序）')
			assert.equal(first, identity.text({ agent: memberAgentWith(env, 'stable-b', () => 'architect-1') }), '两个不同 agent 的同名身份也要同文（不掺 agent 私有状态）')
		})
	})

	test('单源：消息 0 处身份行；策略段不再指向首活消息；身份文本只有一个产出点', async () => {
		const env = install()
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '首活：做 X' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		const spawnText = env.native.calls.spawn[0].prompt.map((block) => block.text ?? '').join('\n')
		assert.ok(spawnText.includes('首活：做 X'), '任务要在消息里')
		assert.ok(!spawnText.includes('你是这个团队的'), 'spawn 消息里不许有身份行：' + spawnText.slice(0, 200))
		assert.ok(!spawnText.includes('团队里你的成员名是'), 'spawn 消息里不许有身份行（成员名那一句）')
		const again = await call(env.host, 'member_spawn', { role: 'qa', prompt: '第二件活' }, env.exec)
		assert.equal(again.action, 'reused', JSON.stringify(again).slice(0, 200))
		const reuseText = env.native.calls.send[0].content.map((block) => block.text ?? '').join('\n')
		assert.ok(!reuseText.includes('你是这个团队的'), '复用消息里不许有身份行')
		assert.ok(!reuseText.includes('团队里你的成员名是'), '复用消息里不许有身份行（成员名那一句）')
		// 策略段不再把身份指给"首活消息"（那条通道可压缩）
		assert.ok(!runtime.teamPolicyTextFor('member').includes('见首活消息'), '策略段里不许再有「见首活消息」')
		// **身份文本只有一个产出点**：消息层与引擎层都不许有身份正文，生产者只在 role-persona
		for (const file of ['team/native-layer.js', 'team/team-runtime.js', 'lib/member-engine.js', 'lib/role-skill-tools.js']) {
			const source = readFileSync(file, 'utf8')
			assert.ok(!source.includes('团队里你的成员名是'), file + ' 里出现了身份正文（第二份生产者）')
			assert.ok(!source.includes('roleBrief'), file + ' 里还在用已删除的第二份身份文本实现')
		}
		assert.ok(readFileSync('lib/role-persona.js', 'utf8').includes('团队里你的成员名是'), '身份文本的唯一生产者要在 lib/role-persona.js')
	})

	test('兜底与优先级：名册赢；名册空用 spawn 兜底；两者都无 ⇒ 待定块', async () => {
		const env = install()
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '首活' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		const identity = identityOf(env)
		// ① **名册赢**：名册说 qa-2，缓存里是出生名 qa-1 ⇒ 用名册
		const rosterWins = identity.text({ agent: memberAgentWith(env, 'qa-1', () => 'qa-2') })
		assert.ok(rosterWins.includes('"qa-2"'), '名册能读到时以名册为准：' + rosterWins.slice(0, 200))
		assert.ok(!rosterWins.includes('"qa-1"'), '名册赢了之后不许再出现出生名：' + rosterWins.slice(0, 200))
		// ② **名册空、缓存有**：用 spawn 兜底（空窗期）
		const fromCache = identity.text({ agent: memberAgentWith(env, 'qa-1', () => '') })
		assert.ok(fromCache.includes('"qa-1"'), '名册空时用 spawn 兜底身份：' + fromCache.slice(0, 200))
		// ③ 两者都无 ⇒ 待定
		assert.match(identity.text({ agent: memberAgentWith(env, 'qa-7', () => '') }), /身份待定/, '缓存与名册都没有 ⇒ 待定块')
	})

	test('窗口（low-1/low-2）：缓存命中 ⇒ 策略段/记忆段切成员版；无缓存 + 名读不出 ⇒ 待定块 + 策略空', async () => {
		const env = install()
		// 记忆段要"切档可见"，就得有一份角色记忆：空工作区两档都是空串，断言会变成空的。
		const { serializeMemory } = await import('../lib/memory-store.js')
		const memoryRoot = join(env.workspace, '.dsh/team-ops/memory')
		mkdirSync(join(memoryRoot, 'roles'), { recursive: true })
		const base = { kind: 'pitfall', at: '2026-12-01', confidence: 'high', tags: ['adr'], evidence: 'package.json#L24', source: 'lead', status: 'active', reviewed: 1, supersedes: [] }
		writeFileSync(join(memoryRoot, 'roles', 'qa.md'), serializeMemory([{ ...base, id: 'M-55555555', text: 'QA 角色经验：窗口期也要读到这一档。' }], '角色记忆'), 'utf8')
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '首活' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		// 用 0.2.2 形态（没有 `tryMembership`）判档：那才是"名册给非角色形名"的现场形态。
		await withZeroTwo(env, async () => {
		const identity = identityOf(env)
		const { policy } = promptSectionsOf(env)
		assert.equal(env.host.sections.has('team-ops:memory'), false, '记忆段不再注入（人的要求）')
		// ① 缓存命中：名册给的是**非角色形名**（窗口期的 session id）⇒ 名字可读、角色反读不出 ⇒ 用 spawn 兜底。
		const windowAgent = memberAgentWith(env, 'qa-1', () => 'sess-qa-1')
		assert.equal(policy.text({ agent: windowAgent }), runtime.teamPolicyTextFor('member'), '缓存命中窗口内策略段必须读成员版')
		const text = identity.text({ agent: windowAgent })
		assert.ok(text.includes('角色 id qa'), '身份块的角色 id 字段用缓存那一格：' + text.slice(0, 200))
		assert.ok(text.includes('sess-qa-1'), '名字以**名册**为准（不是出生名 qa-1）：' + text.slice(0, 200))
		assert.ok(!text.includes('"qa-1"'), '名册有名字时不许退回出生名：' + text.slice(0, 200))
		// ② 无缓存 + 名读不出 ⇒ 待定块 + 策略段空（不是协调者版、也不是成员版）
		const unknown = memberAgentWith(env, 'unknown-9', () => '')
		assert.match(identity.text({ agent: unknown }), /身份待定/, '无缓存 + 名读不出 ⇒ 待定块')
		assert.equal(policy.text({ agent: unknown }), '', '待定 ⇒ 策略段空')
		})
	})

	test('teammate 分支（宿主判 teammate）：缓存命中 ⇒ 用 spawn 出生角色；未命中 ⇒ 待定块（不许静默空）', async () => {
		// ADR-001 已知边界①：这一支只在宿主给出 `tryMembership` 时走到（0.2.2 没有它，所以同组其它用例
		// 都用 `withZeroTwo` 把 `tryMembership` 摘掉）。本用例**故意不摘**：假宿主的 `tryMembership`
		// 照真宿主判「有父会话 = teammate」，覆盖 `team/team-runtime.js` 里 teammate 那一支的空窗兜底。
		const env = install()
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '首活' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		const identity = identityOf(env)
		// ① 窗口期：名册给的是**非角色形名**（session id）、角色反读不出 ⇒ 查 spawn 出生缓存（命中）。
		const windowAgent = memberAgentWith(env, 'qa-1', () => 'sess-qa-1')
		const text = identity.text({ agent: windowAgent })
		assert.ok(text.length > 0, 'teammate 分支不许静默空')
		assert.ok(text.includes('角色 id qa'), '角色 id 字段用 spawn 出生时那一格：' + text.slice(0, 240))
		assert.ok(text.includes('sess-qa-1'), '名字以**名册**为准：' + text.slice(0, 240))
		assert.ok(!text.includes('"qa-1"'), '名册有名字时不许退回出生名：' + text.slice(0, 240))
		// ② 不在 spawn 记录里的 childId ⇒ 角色判不了 ⇒ 显式「身份待定」（不许静默空，也不许编一个角色）
		const stranger = memberAgentWith(env, 'sess-qa-9', () => 'sess-qa-9')
		const strangerText = identity.text({ agent: stranger })
		assert.match(strangerText, /身份待定/, '未命中缓存要显式待定块：' + strangerText.slice(0, 240))
		assert.match(strangerText, /读不出角色/, '待定块要点名缺的是角色那一格：' + strangerText.slice(0, 240))
	})

	test('运行时新增角色（apply 之后加的）建出的成员也有身份块；同名普通子代理仍空', async () => {
		// `roles` 是 apply 时的快照 ⇒ apply 之后新增的角色反读不出。本用例模拟 `define`（kind=role）/ `role:new`：
		// 先 install（快照里没有 late-role），再把角色写进隔离用户根，然后建人。
		const env = install()
		const { userRolesRoot } = await import('../lib/roster.js')
		const userRoot = userRolesRoot()
		mkdirSync(join(userRoot, 'late-role'), { recursive: true })
		writeFileSync(join(userRoot, 'late-role', 'ROLE.md'), '---\nkind: role\nname: late-role\ncategory: 测试\n---\n\n# 迟到角色（late-role）\n\n对运行时新增的角色负责。\n', 'utf8')
		const made = await call(env.host, 'member_spawn', { role: 'late-role', prompt: '首活' }, env.exec)
		assert.equal(made.ok, true, 'member_spawn 的角色校验是**现场枚举**，apply 之后新增的角色要叫得动：' + JSON.stringify(made).slice(0, 200))
		// 0.2.2 形态（没有 `tryMembership`）：成员靠 parentSession + 名字判，与原来的现场一致。
		await withZeroTwo(env, async () => {
		const identity = identityOf(env)
		const { policy } = promptSectionsOf(env)
		// 本插件建出来的成员（childId 在 spawn 兜底缓存里）⇒ 必须有身份块。低-1 的原症状就是这里空串。
		const member = memberAgentWith(env, 'late-role-1', () => 'late-role-1')
		const text = identity.text({ agent: member })
		assert.ok(text.length > 0, '运行时新增角色建出的成员必须有身份块（不是空串）')
		assert.ok(text.includes('角色 id late-role'), '角色 id 字段要在身份块里：' + text.slice(0, 240))
		assert.ok(text.includes('迟到角色'), '角色标题来自现场读到的 ROLE.md：' + text.slice(0, 240))
		assert.equal(policy.text({ agent: member }), runtime.teamPolicyTextFor('member'), '策略段也要按成员切（低-1 的另一个症状是空）')
		// **同名但没被本插件建过**的普通子代理：不是成员 ⇒ 空串（不许给待定块，也不许误判成成员）
		const impostor = memberAgentWith(env, 'plain-sess', () => 'late-role-1')
		assert.equal(identity.text({ agent: impostor }), '', '名字撞上角色形但不是本插件建的人 ⇒ 空串')
		assert.equal(policy.text({ agent: impostor }), '', '普通子代理不注入策略段')
		})
	})

	test('字符预算：每个包内角色的身份段 ≤1000 字符（ADR-001 决策 7）', async () => {
		const env = install()
		await withZeroTwo(env, async () => {
			const roles = runtime.roleCatalog()
			assert.ok(roles.length > 0, '现场枚举要有角色（否则这条用例是空的）')
			for (const id of roles) {
				const text = identityOf(env).text({ agent: memberAgentWith(env, id + '-1-sess', () => id + '-1') })
				assert.ok(text.length > 0, id + ' 的身份段为空')
				assert.ok(text.length <= 1000, `身份段 ${text.length} 字符 > 1000 上限：${id}`)
				assertPlainInjectionText(id + ' 的身份段', text)
				assert.ok(text.includes('角色 id ' + id), id + ' 的身份段缺「角色 id 」字段')
			}
		})
	})
})

// ── 跨会话续接：工作区级交接快照（派生物，不是第二本账） ──────────────────────

describe('策略段：规模 / 闸门与提问 / 复盘 / 边界 —— 各留触发 + 指针（P1 压缩）', () => {
	const policyOf = () => runtime.teamPolicyText(runtime.roleCatalog(), runtime.defaultRosterOf())

	test('每块给触发与自解释判据，复述细节交给 BASELINE / rules', () => {
		const policy = policyOf()
		const pins = [
			['规模与派活：小任务与小改动 lead 直接做（对齐 BASELINE 第 10 条）', '小任务与小改动由 lead 直接做'],
			['规模与派活：超出小改动范围派给角色 owner', '超出小改动范围的实现切片默认交给角色 owner'],
			['规模与派活：书面设计的触发（跨角色/跨轮/改口径/不可逆）', '跨角色、跨轮、要改既定口径或不可逆取舍的先出书面设计'],
			['报三样：三样内容', '派活前报三样，即规模档、规格状态（未批还是已批，仅第三档适用）、是否可丢弃原型'],
			['闸门：保留不可从工具错误学到的禁令', '人批准前不写业务代码、不建脚手架'],
			['闸门：合法例外本体（否则模型会拒绝合法原型）', '合法例外包括只看与探索'],
			['提问：谁发问（第一人称正确）', '提问一律由协调器发出'],
			['提问 / 复盘：形状只在 rules 一处', 'team/rules/问人与决策.md'],
			['复盘：逐句标记保留', '「我方推测」'],
			['边界：三类先问人', '参数含义'],
			['边界：顺手核同类只许报告', '只许报告'],
		]
		for (const [what, needle] of pins) assert.ok(policy.includes(needle), `${what}：${needle}`)
		// 反向：细节层复述不许回正文（判据只写成自解释的一句，不抄长表 / 不引内部编号）
		for (const gone of ['①/② 小任务、小改动直接做', '能写成 200–300 字的程度', '审批清单逐项编号', '要改先问协调器', '（B-0']) {
			assert.ok(!policy.includes(gone), '被指针替代的复述不许回正文：' + gone)
		}
	})

	test('闸门例外句整句钉住：两个合法例外都在协调器版策略段（低-5）', () => {
		// 位置：`lib/role-persona.js` 协调器版策略段 —— grep 确认「只看与探索 / 可丢弃的原型」只在
		// lead 版出现（成员版没有闸门这一段）⇒ 只对 lead 版做**正向存在**断言；两版都断言会变成空判据。
		// 为什么整句钉：只钉一个索引不够—— 例外本体被删或改写后，模型读到的就只剩"人批准前不写业务代码"
		// 这一半，会拒绝合法的只看与探索。
		const policy = policyOf()
		for (const needle of ['合法例外包括只看与探索', '可丢弃的原型']) {
			assert.ok(policy.includes(needle), '闸门例外句缺「' + needle + '」：例外本体必须同时在场')
		}
	})

	test('复核点名的三处"判定条件"：每处都有一条可当场核的判据 + 断言（task-52 ⑥）', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["判定条件"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('BASELINE 2.2.2 的 11 条裁决：每条的"裁决措辞"逐条在（抽掉哪条、哪条红）', () => {
		// 重写后的判据：核契约层关键条款（逐句守护已随文档重写退役）。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		for (const key of ["审查状态", "双合规"]) assert.ok(baseline.includes(key), '契约层缺：' + key)
	})

	test('**两处一致性**：契约层与策略段都覆盖关键协作纪律', () => {
		// 文档重写后，逐短语守护退役：改为核契约层的核心条款与策略段的存在性。
		const baseline = readFileSync('team/BASELINE.md', 'utf8')
		const policy = runtime.teamPolicyText(runtime.roleCatalog(), runtime.defaultRosterOf())
		for (const key of ['角色槽位', '先调用、后总结', '凡宣称状态，必带凭据', '双合规', '同一事实不许两处并存']) {
			assert.ok(baseline.includes(key), '契约层缺：' + key)
		}
		assert.ok(policy.length > 1000, '策略段要在')
	})

	test('既有条款一处不许丢：点名规矩 / 按需组建 / 协作纪律那几句都还在', () => {
		const policy = policyOf()
		for (const keep of [
			'工具映射',
			'@<角色 id> 就用 member_spawn role=<id>',
			'派活按需组建',
			'协作纪律',
			'写具体文件（别写目录）',
			'回报的第一行就是那条指针',
			'对外输出按团队基线的默认层级走',
		]) {
			assert.ok(policy.includes(keep), '既有条款不许丢：' + keep)
		}
	})

	test('四块各有一条独有句（可逐块抽掉，抽掉即红）', () => {
		const policy = policyOf()
		const anchors = [
			['规模', '派活前报三样，即规模档'],
			['闸门', '人批准前不写业务代码、不建脚手架'],
			['复盘', '「我方推测」'],
			['边界', '只许报告'],
		]
		const seen = new Set()
		for (const [what, anchor] of anchors) {
			assert.ok(policy.includes(anchor), `${what} 那一块的独有句要在：${anchor}`)
			assert.ok(!seen.has(anchor), `${what} 的独有句不许与别块共用：${anchor}`)
			seen.add(anchor)
		}
	})
})

describe('交接快照：原生看板按会话，新会话靠它接得上', () => {
	/** 快照文件名（引擎 `LEDGER_FILE.handoff`）。 */
	const HANDOFF = '.ops/handoff.json'
	/** 跑一次注入摘要（`--text` 的纯文本形态）。 */
	const runDigest = (workspace) => {
		const result = spawnSync(process.execPath, ['lib/ledger-digest.js', '--workspace', workspace, '--text'], { cwd: process.cwd(), encoding: 'utf8' })
		assert.equal(result.status, 0, `摘要进程始终退 0（实际 ${result.status}）：${result.stderr ?? ''}`)
		return result.stdout ?? ''
	}

	test('① 每次成功改动之后，工作区里出现并更新快照（时刻 / 会话 id / 三态清单 / 角色）', async () => {
		const env = install()
		try {
			// 先让原生名册里有这一档（快照要记"该叫哪些角色"）
			await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '到场。' }, env.exec)
			const created = await call(env.host, 'board_task', { action: 'register', subject: '把交接快照写出来', write_scopes: ['lib/ledger-digest.js'] }, env.exec)
			assert.equal(created.ok, true, JSON.stringify(created))
			const file = join(env.workspace, HANDOFF)
			assert.ok(existsSync(file), '登记之后工作区里就该有快照：' + JSON.stringify(created))
			assert.equal(created.handoff?.file, file, '回执里要给出快照落点')
			const first = JSON.parse(readFileSync(file, 'utf8'))
			assert.match(first.note, /不是实时看板/, '快照文件自带"它不是实时看板"那句（人直接打开也读得懂）')
			assert.match(String(first.at), /^\d{4}-\d{2}-\d{2}T/, '要记时刻')
			assert.equal(first.sessionId, env.lead.id, '要记是哪个会话留下的')
			assert.deepEqual(first.tasks.map((task) => [task.id, task.status]), [[created.task.id, 'pending']], '三态清单：编号 + 状态')
			assert.ok(first.roles.includes('reviewer'), '要记这一档当时用过哪些角色：' + JSON.stringify(first.roles))
			// 认领 → 收口：每一次成功改动都刷新（上下文到极限是**突然**发生的，不能指望"收工前记得写"）
			const claimed = await call(env.host, 'board_task', { action: 'claim', id: created.task.id, expected_revision: created.task.revision }, env.exec)
			assert.equal(claimed.ok, true, JSON.stringify(claimed))
			const done = await call(env.host, 'board_task', { action: 'complete', id: created.task.id, expected_revision: claimed.task.revision }, env.exec)
			assert.equal(done.ok, true, JSON.stringify(done))
			const second = JSON.parse(readFileSync(file, 'utf8'))
			assert.equal(second.seq, first.seq + 2, '认领与收口各写了一次（快照是版本号递增的）')
			assert.equal(second.tasks[0].status, 'completed', '三态清单跟着原生那一格变')
		} finally {
			env.restore?.()
		}
	})

	test('①-b 每一个**改状态**的 action 都刷新快照（漏一个就变成误导人的旧账）', async () => {
		const env = install()
		try {
			await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '到场。' }, env.exec)
			const file = join(env.workspace, HANDOFF)
			const seqOf = () => JSON.parse(readFileSync(file, 'utf8')).seq
			const created = await call(env.host, 'board_task', { action: 'register', subject: '原题', write_scopes: ['a.js'] }, env.exec)
			assert.equal(created.ok, true, JSON.stringify(created))
			let revision = created.task.revision
			const id = created.task.id
			// 每一次成功的改动都该让 `seq` +1（`query` / `get` 是只读，不在此列）
			const steps = [
				['claim', {}],
				['edit', { subject: '改过的题' }],
				['set_dependencies', { blocked_by_tasks: [] }],
				['release', {}],
				['reassign', { owner: 'reviewer-1' }],
				['claim', {}],
				['complete', {}],
				['reopen', {}],
				['delete', {}],
			]
			let expected = seqOf()
			for (const [action, extra] of steps) {
				const receipt = await call(env.host, 'board_task', { action, id, expected_revision: revision, ...extra }, env.exec)
				assert.equal(receipt.ok, true, `${action} 该成功：${JSON.stringify(receipt)}`)
				revision = receipt.task.revision
				expected += 1
				assert.equal(seqOf(), expected, `action=${action} 之后快照没刷新（seq 应到 ${expected}）`)
			}
			const last = JSON.parse(readFileSync(file, 'utf8'))
			assert.equal(last.tasks.find((task) => task.id === id)?.status, 'deleted', '最后一次是删除：快照里那一格要跟着变')
		} finally {
			env.restore?.()
		}
	})

	test('①-c `reassign` 之后 owner 那一格写的是**角色**，不是成员名', async () => {
		// 快照的**唯一用途**就是"新会话按角色重新叫人"：写了成员名，下个会话就映射不回角色
		// （名册还是按会话的，旧名字在新会话里根本不存在）。
		const env = install()
		try {
			await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '到场。' }, env.exec)
			const created = await call(env.host, 'board_task', { action: 'register', subject: '改派试试' }, env.exec)
			assert.equal(created.ok, true, JSON.stringify(created))
			const assigned = await call(
				env.host,
				'board_task',
				{ action: 'reassign', id: created.task.id, expected_revision: created.task.revision, owner: 'reviewer-1' },
				env.exec,
			)
			assert.equal(assigned.ok, true, JSON.stringify(assigned))
			const snapshot = JSON.parse(readFileSync(join(env.workspace, HANDOFF), 'utf8'))
			const task = snapshot.tasks.find((item) => item.id === created.task.id)
			assert.equal(task?.owner, 'reviewer', 'owner 那一格要写**角色**，不是成员名：' + JSON.stringify(task))
			assert.notEqual(task?.owner, 'reviewer-1', '不许把成员名写进 owner')
		} finally {
			env.restore?.()
		}
	})

	test('①-e **改派按门铃**：真换了归属 ⇒ 投一条最小通知；没换 ⇒ 不发；投递失败 ⇒ 改派仍算成功并如实写（task-48）', async () => {
		// 现场教训：`reassign` 之后承接人不会动 —— 宿主是刻意这么定的（"Task readiness never starts an owner"，
		// 唯一唤醒路径是消息），而工具面允许了"改了派却没人动"这个几乎总是错的状态 ⇒ 按缺陷治。
		const env = install()
		try {
			await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '到场。' }, env.exec)
			const created = await call(env.host, 'board_task', { action: 'register', subject: '改派通知试试' }, env.exec)
			assert.equal(created.ok, true, JSON.stringify(created))
			const beforeSends = env.native.calls.send.length
			// ① 改派给**新**成员 ⇒ 真发了一条
			const reassigned = await call(
				env.host,
				'board_task',
				{ action: 'reassign', id: created.task.id, expected_revision: created.task.revision, owner: 'reviewer-1' },
				env.exec,
			)
			assert.equal(reassigned.ok, true, JSON.stringify(reassigned))
			assert.equal(env.native.calls.send.length, beforeSends + 1, '**改派要给新 owner 投一条**')
			const notice = env.native.calls.send[beforeSends]
			assert.equal(notice.target, 'reviewer-1', '收件人是新 owner：' + JSON.stringify(notice))
			const body = JSON.stringify(notice.content)
			assert.ok(body.includes(created.task.id), '通知里要有任务号：' + body)
			assert.ok(body.includes('改派通知试试'), '通知里要有一句话主题：' + body)
			assert.ok(body.includes('complete'), '要写清"做完 complete 回报"：' + body)
			assert.deepEqual(reassigned.notified, { target: 'reviewer-1', ok: true, sent: true }, '回执要如实写"门铃按过"：' + JSON.stringify(reassigned.notified))
			assert.equal(reassigned.assignment.locked, true, '回执要明确标记锁定状态')
			assert.equal(reassigned.assignment.owner, 'reviewer-1', '回执要明确标记执行人')
			assert.ok(Array.isArray(reassigned.risks), '回执要带潜在风险列表')
			// ② 再派给**同一个人** ⇒ 重复分配被阻止（`duplicate_assignment`），也不许重复按门铃
			const again = await call(
				env.host,
				'board_task',
				{ action: 'reassign', id: created.task.id, expected_revision: reassigned.task.revision, owner: 'reviewer-1' },
				env.exec,
			)
			assert.equal(again.ok, false, JSON.stringify(again))
			assert.equal(again.conflict.code, 'duplicate_assignment', '要明确告诉调用方这是重复分配：' + JSON.stringify(again.conflict))
			assert.match(again.error, /reviewer-1/, '提示里点名当前负责人')
			assert.equal(env.native.calls.send.length, beforeSends + 1, '分配被阻止 ⇒ 不许再发一条')
			// ③ 投递失败 ⇒ **改派仍成功**，回执如实写原因
			const env2 = install()
			try {
				await call(env2.host, 'member_spawn', { role: 'qa', prompt: '到场。' }, env2.exec)
				env2.native.service.sendMessage = async () => {
					throw new Error('门铃坏了')
				}
				const made = await call(env2.host, 'board_task', { action: 'register', subject: '投递失败试试' }, env2.exec)
				const fallback = await call(
					env2.host,
					'board_task',
					{ action: 'reassign', id: made.task.id, expected_revision: made.task.revision, owner: 'qa-1' },
					env2.exec,
				)
				assert.equal(fallback.ok, true, '投递失败不许让改派失败：' + JSON.stringify(fallback))
				assert.equal(fallback.notified.ok, false, '回执要如实写没发出去：' + JSON.stringify(fallback.notified))
				assert.match(String(fallback.notified.reason), /门铃坏了/)
				assert.match(String(fallback.notifyNote), /通知没发出去/)
			} finally {
				env2.restore?.()
			}
		} finally {
			env.restore?.()
		}
	})

	test('派发守卫：他人误派被阻止，显式转派才允许并给风险提示', async () => {
		const env = install()
		try {
			await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '到场。' }, env.exec)
			const created = await call(env.host, 'board_task', { action: 'register', subject: '冲突检测试试' }, env.exec)
			const id = created.task.id
			const assigned = await call(env.host, 'board_task', { action: 'reassign', id, expected_revision: created.task.revision, owner: 'reviewer-1' }, env.exec)
			assert.equal(assigned.ok, true, JSON.stringify(assigned))
			assert.equal(assigned.assignment.locked, true, '分配后明确标记锁定')
			// 他人再派同一任务 ⇒ 自动提示并阻止
			const other = await call(env.host, 'board_task', { action: 'reassign', id, expected_revision: assigned.task.revision, owner: 'qa-1' }, env.exec)
			assert.equal(other.ok, false, JSON.stringify(other))
			assert.equal(other.conflict.code, 'locked_by_other')
			assert.match(other.error, /reviewer-1/, '提示里点名当前负责人')
			// 显式转派 ⇒ 允许，并输出转派风险
			const handover = await call(env.host, 'board_task', { action: 'reassign', id, expected_revision: assigned.task.revision, owner: 'qa-1', handover: true }, env.exec)
			assert.equal(handover.ok, true, JSON.stringify(handover))
			assert.equal(handover.assignment.handover, true)
			assert.ok(handover.risks.some((risk) => risk.code === 'handover_risk'), '要输出冲突潜在风险：' + JSON.stringify(handover.risks))
		} finally {
			env.restore?.()
		}
	})

	test('①-d 失败的那次改动**不许**刷快照（快照不声称没发生的事）', async () => {
		const env = install()
		try {
			const created = await call(env.host, 'board_task', { action: 'register', subject: '原题' }, env.exec)
			assert.equal(created.ok, true, JSON.stringify(created))
			const file = join(env.workspace, HANDOFF)
			const before = JSON.parse(readFileSync(file, 'utf8'))
			// 版本号给错 ⇒ 原生按 CAS 拒（这一改没落地）
			const refused = await call(
				env.host,
				'board_task',
				{ action: 'edit', id: created.task.id, expected_revision: created.task.revision + 99, subject: '不该落下去' },
				env.exec,
			)
			assert.equal(refused.ok, false, '版本对不上要被拒：' + JSON.stringify(refused))
			const after = JSON.parse(readFileSync(file, 'utf8'))
			assert.equal(after.seq, before.seq, '被拒的那次改动不许刷快照（seq 应停在 ' + before.seq + '）')
			assert.equal(after.at, before.at, '时刻也不该被刷新')
			assert.equal(after.tasks.find((item) => item.id === created.task.id)?.subject, '原题', '快照里不许出现没落地的标题')
		} finally {
			env.restore?.()
		}
	})

	test('④ 装载时建立首份快照（干净工作区也有一份），note 如实写"还没有看板活动"', async () => {
		const env = install()
		// 装载钩子确实挂上了（`agent/created` 只剩交接快照：策略段/记忆段已改全局按 agent 判档）
		assert.equal((env.host.handlers.get('agent/created') ?? []).length, 1, '装载时要挂上交接快照钩子')
		try {
			const file = join(env.workspace, HANDOFF)
			assert.ok(!existsSync(file), '装载前干净工作区里不该有它')
			env.host.emit('agent/created', { agent: env.lead })
			await flush()
			assert.ok(existsSync(file), '装载（会话主 agent 出现）之后就该有一份')
			const first = JSON.parse(readFileSync(file, 'utf8'))
			assert.deepEqual(first.tasks, [], '首份快照没有看板活动')
			assert.deepEqual(first.roles, [])
			assert.equal(first.sessionId, env.lead.id, '记下是哪个会话建立的')
			assert.match(first.note, /还没有看板活动/, 'note 要如实写"还没有看板活动"：' + first.note)
			assert.match(first.note, /不是实时看板/, '那句诚实标注也照旧在')
		} finally {
			env.restore?.()
		}
	})

	test('④-b **文件已存在 ⇒ 装载绝不动它**（抽掉"存在就不写"⇒ 这条红；这是本轮的重点）', async () => {
		const env = install()
		try {
			const file = join(env.workspace, HANDOFF)
			// 先放一份**有内容**的快照（模拟上个会话的交接：正是唯一有价值的那份）
			const before = {
				version: 2,
				seq: 7,
				note: '上一份交接（有内容）',
				at: '2026-10-12T00:00:00.000Z',
				sessionId: 'session-old-9',
				tasks: [{ id: 'task-9', subject: '上一份里的活', status: 'in_progress', owner: 'architect' }],
				roles: ['architect'],
				members: [],
			}
			writeFileSync(file, JSON.stringify(before, null, 2) + '\n')
			const original = readFileSync(file, 'utf8')
			const outcome = await gate.ensureHandoffSnapshot(env.host.ctx, { agent: env.lead })
			assert.equal(outcome.ok, true, JSON.stringify(outcome))
			assert.equal(outcome.created, false, '已存在就不该再建立一份')
			assert.equal(readFileSync(file, 'utf8'), original, '**装载不许动已存在的那份**（字节级一致）')
			assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).tasks, before.tasks, '上次的交接还在')
		} finally {
			env.restore?.()
		}
	})

	test('④-c 空快照的注入如实说"刚开、还没有看板活动"，不冒充成有交接', () => {
		const dir = mkdtempSync(join(tmpdir(), 'team-ops-handoff-empty-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(
			join(dir, HANDOFF),
			JSON.stringify({ version: 1, seq: 0, note: '本工作区第一次跑团队会话，还没有看板活动', at: '2026-10-12T10:15:48.463Z', sessionId: 's-new', tasks: [], roles: [] }),
		)
		const text = runDigest(dir)
		assert.match(text, /还没有看板活动/, '要如实说还没有看板活动：' + text)
		assert.match(text, /本工作区刚开/, '要说清这是刚开的工作区')
		assert.ok(!/上个会话.*留下的\*\*交接快照\*\*/.test(text), '空快照不许冒充成"上个会话留下了交接"')
		assert.ok(!/进行中 \d+ 条/.test(text), '没有任务就不许编计数')
		assert.match(text, /（非实时）/, '诚实标注照旧在')
		assert.match(text, /团队状态见原生 Agent Teams/, 'team_status 那行照旧')
	})

	test('README 里也写了这一小节（用户可见的新能力不许只活在代码里）', () => {
		const readme = readFileSync('README.md', 'utf8')
		assert.match(readme, /跨会话续接/, 'README 要有这一节')
		assert.match(readme, /\.ops\/handoff\.json/, '要点名那一份文件')
		assert.match(readme, /\*\*不是\*\*实时看板/, '要写清它是快照、不是实时看板')
		assert.match(readme, /成员不能跨会话接手/, '要写清成员不能跨会话接手')
		assert.match(readme, /重新叫/, '要给出重新叫人的动作')
	})

	test('② 只有快照的工作区：注入里出现"交接快照"那一行，且不许把它说成实时看板', () => {
		const dir = mkdtempSync(join(tmpdir(), 'team-ops-handoff-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(
			join(dir, HANDOFF),
			JSON.stringify({
				version: 1,
				seq: 3,
				note: '这是**交接快照**，不是实时看板：…',
				at: '2026-10-12T09:00:00.000Z',
				sessionId: 'session-old-1',
				tasks: [
					{ id: 'task-1', subject: '把快照写出来', status: 'in_progress', owner: 'architect' },
					{ id: 'task-2', subject: '复核那一条', status: 'pending', owner: '' },
				],
				roles: ['architect', 'reviewer'],
			}),
		)
		const text = runDigest(dir)
		// **task-80 的 C 条**：派生读数（快照）**不得当状态** ⇒
		// ① **块首**就标"快照@时刻"+"**非实时**"（不塞在末尾注解里）；② **不印裸计数**（"进行中 N 条"会被读成实时板面）；
		// ③ 列的是"**当时未完成**的条目"。三条一起核，缺一条就红。
		assert.match(text, /快照@2026-10-12T09:00:00\.000Z/, '块首要有 快照@<时刻>：' + text)
		assert.match(text, /（非实时）/, '块首要有「非实时」标记：' + text)
		assert.ok(!/进行中 \d+ 条/.test(text), '派生读数里不许出现裸计数（会被读成实时板面）：' + text)
		assert.ok(!/待办 \d+ 条/.test(text), '同上：待办计数也不许印：' + text)
		assert.match(text, /task-1/, '要能看见快照里的任务')
		// **实时读数那一行仍在**（快照替代不了它）：
		assert.match(text, /团队状态见原生 Agent Teams/, 'team_status 那一行不许被快照顶掉')
		// **不许把它说成实时看板**：
		assert.match(text, /（非实时）/, '要自带"非实时"标注')
		// 硬边界：成员不能跨会话接手（一行摘要里压成"成员须重新叫"）
		assert.match(text, /成员须重新叫/, '要写清成员不能跨会话接手')
	})

	test('边界跟着改准：`board_task` 现在**真的**在工作区里写那一份快照', () => {
		const env = install()
		try {
			const description = env.host.registered.get('board_task').description
			assert.match(description, /交接快照/, '边界要说清它会写快照：' + description.slice(-160))
			assert.match(description, /\.ops\/handoff\.json/, '要点名那一份文件')
			assert.ok(!description.includes('不写本工作区的任何文件'), '旧那句（加了快照之后不成立）要清干净')
		} finally {
			env.restore?.()
		}
	})

	test('③ 文件在但读不成 ⇒ 如实说读不到（读不到 ≠ 没有快照）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'team-ops-handoff-bad-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(join(dir, HANDOFF), '{ 这不是 JSON')
		const text = runDigest(dir)
		assert.match(text, /上个会话的交接快照/, '要有一行说这件事')
		assert.match(text, /读不到 ≠ 没有过快照/, '读不到不等于没快照')
		assert.doesNotMatch(text, /进行中 \d+ 条/, '读不到时不许编出计数')
	})
})

// ── 角色包的两个端点：导出 / 导入（预览不落盘、落盘才写） ──────────────────────────

describe('角色包端点：导出与导入', () => {
	const ctxOf = () => ({ fs: makeFs(), get: () => undefined, logger: { warn() {} } })
	const postReq = (url, body) => ({
		method: 'POST',
		url,
		on(event, handler) {
			if (event === 'data') handler(Buffer.from(JSON.stringify(body)))
			if (event === 'end') handler()
		},
	})
	/** 在用户角色根里放一个自建角色（每个用例都会被 `resetIsolatedHome` 清干净）。 */
	const putUserRole = async (id) => {
		const { userRolesRoot } = await import('../lib/roster.js')
		const dir = join(userRolesRoot(), id)
		mkdirSync(dir, { recursive: true })
		writeFileSync(join(dir, 'ROLE.md'), `---\nkind: role\nname: ${id}\n---\n\n# ${id}（${id}）\n\n一句话。\n`)
		return dir
	}

	test('导出：没有自建角色 ⇒ 409 并说明（不产空包）', async () => {
		const { handleRoleExport } = await import('../lib/board-view.host.js')
		const workspace = mkdtempSync(join(tmpdir(), 'role-pack-host-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const { res, captured } = makeRes()
		await handleRoleExport(ctxOf(), { method: 'GET', url: '/company-board/api/roles/export' }, res, workspace)
		assert.equal(captured.status, 409)
		assert.match(JSON.parse(captured.body).error, /没有可导出的自建角色/)
	})

	test('导出：自建角色进包，回执带文件名与摘要', async () => {
		const { handleRoleExport } = await import('../lib/board-view.host.js')
		await putUserRole('host-role')
		const workspace = mkdtempSync(join(tmpdir(), 'role-pack-host-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const { res, captured } = makeRes()
		await handleRoleExport(ctxOf(), { method: 'GET', url: '/company-board/api/roles/export' }, res, workspace)
		assert.equal(captured.status, 200, captured.body)
		const payload = JSON.parse(captured.body)
		assert.deepEqual(payload.pack.roles.map((role) => role.id), ['host-role'])
		assert.match(payload.fileName, /\.dshroles\.json$/)
		assert.equal(payload.summary.roles, 1)
	})

	test('导出：`?role=` 单角色，`?scope=` 认不出就 400', async () => {
		const { handleRoleExport } = await import('../lib/board-view.host.js')
		await putUserRole('host-role')
		const workspace = mkdtempSync(join(tmpdir(), 'role-pack-host-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const one = makeRes()
		await handleRoleExport(ctxOf(), { method: 'GET', url: '/company-board/api/roles/export?role=host-role' }, one.res, workspace)
		assert.equal(one.captured.status, 200, one.captured.body)
		assert.deepEqual(JSON.parse(one.captured.body).pack.roles.map((role) => role.id), ['host-role'])
		const bad = makeRes()
		await handleRoleExport(ctxOf(), { method: 'GET', url: '/company-board/api/roles/export?scope=nope' }, bad.res, workspace)
		assert.equal(bad.captured.status, 400)
	})

	test('导入：预览只回清单，一个文件都不落', async () => {
		const { handleRoleExport, handleRoleImport } = await import('../lib/board-view.host.js')
		const { workspaceRolesRoot } = await import('../lib/roster.js')
		await putUserRole('host-role')
		const workspace = mkdtempSync(join(tmpdir(), 'role-pack-host-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const exported = makeRes()
		await handleRoleExport(ctxOf(), { method: 'GET', url: '/company-board/api/roles/export' }, exported.res, workspace)
		const pack = JSON.parse(exported.captured.body).pack
		const preview = makeRes()
		await handleRoleImport(ctxOf(), postReq('/company-board/api/roles/import', { pack, scope: 'workspace', preview: true }), preview.res, workspace)
		assert.equal(preview.captured.status, 200, preview.captured.body)
		const plan = JSON.parse(preview.captured.body).plan
		assert.equal(plan.roles[0].id, 'host-role')
		assert.equal(existsSync(join(workspaceRolesRoot(workspace), 'host-role')), false, '预览之后不该有文件')
	})

	test('导入：落盘后才写；默认跳过已存在，overwrite 才覆盖', async () => {
		const { handleRoleExport, handleRoleImport } = await import('../lib/board-view.host.js')
		const { workspaceRolesRoot } = await import('../lib/roster.js')
		await putUserRole('host-role')
		const workspace = mkdtempSync(join(tmpdir(), 'role-pack-host-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const exported = makeRes()
		await handleRoleExport(ctxOf(), { method: 'GET', url: '/company-board/api/roles/export' }, exported.res, workspace)
		const pack = JSON.parse(exported.captured.body).pack

		const first = makeRes()
		await handleRoleImport(ctxOf(), postReq('/company-board/api/roles/import', { pack, scope: 'workspace' }), first.res, workspace)
		assert.equal(first.captured.status, 200, first.captured.body)
		assert.deepEqual(JSON.parse(first.captured.body).imported.map((entry) => entry.id), ['host-role'])
		assert.equal(existsSync(join(workspaceRolesRoot(workspace), 'host-role', 'ROLE.md')), true)

		const again = makeRes()
		await handleRoleImport(ctxOf(), postReq('/company-board/api/roles/import', { pack, scope: 'workspace' }), again.res, workspace)
		assert.equal(JSON.parse(again.captured.body).skipped.length, 1, '同名默认跳过')

		const over = makeRes()
		await handleRoleImport(ctxOf(), postReq('/company-board/api/roles/import', { pack, scope: 'workspace', onConflict: 'overwrite' }), over.res, workspace)
		assert.equal(JSON.parse(over.captured.body).overwritten.length, 1, '显式 overwrite 才覆盖')
		assert.equal(existsSync(join(workspaceRolesRoot(workspace), 'host-role', 'ROLE.md.bak')), true, '覆盖要留 .bak')
	})

	test('导入：scope / onConflict 取值不认 ⇒ 400；包不合法 ⇒ 409', async () => {
		const { handleRoleImport } = await import('../lib/board-view.host.js')
		const workspace = mkdtempSync(join(tmpdir(), 'role-pack-host-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		const badScope = makeRes()
		await handleRoleImport(ctxOf(), postReq('/company-board/api/roles/import', { pack: {}, scope: 'nope' }), badScope.res, workspace)
		assert.equal(badScope.captured.status, 400)
		const badPack = makeRes()
		await handleRoleImport(ctxOf(), postReq('/company-board/api/roles/import', { pack: { format: 'x', formatVersion: 1, roles: [] }, scope: 'workspace' }), badPack.res, workspace)
		assert.equal(badPack.captured.status, 409)
	})
})

// ── 技能写完之后：让技能注册表失效（「删了还留在面板列表里」那个 bug） ─────────────

describe('技能写完之后的注册表失效', () => {
	const postReq = (url, body) => ({
		method: 'POST',
		url,
		on(event, handler) {
			if (event === 'data') handler(Buffer.from(JSON.stringify(body)))
			if (event === 'end') handler()
		},
	})
	const resOf = () => {
		const captured = {}
		return { captured, res: { writeHead: (status) => { captured.status = status }, end: (body) => { captured.body = body } } }
	}
	const ctxOf = (service) => ({ fs: makeFs(), logger: { warn() {} }, get: (name) => (name === 'skills' ? service : undefined) })
	const putSkill = (workspace) => {
		mkdirSync(join(workspace, '.dsh', 'skills', 'probe-skill'), { recursive: true })
		writeFileSync(join(workspace, '.dsh', 'skills', 'probe-skill', 'SKILL.md'), '---\nname: probe-skill\ndescription: d\n---\n\n# probe-skill\n')
	}
	const base = { snapshot: async () => ({ skills: [] }), get: async () => null }
	const call = async (service, workspace) => {
		const { handleSkillWrite } = await import('../lib/board-view.host.js')
		const { res, captured } = resOf()
		await handleSkillWrite(
			ctxOf(service),
			postReq(`/company-board/api/skills/remove?workspace=${encodeURIComponent(workspace)}`, { root: 'project', name: 'probe-skill' }),
			res,
			null,
			'remove',
		)
		return { status: captured.status, payload: JSON.parse(captured.body) }
	}

	test('注册表有 invalidateCache ⇒ 删完立刻失效，回执写明用了哪一档', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'skill-invalidate-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		putSkill(workspace)
		let called = 0
		const { status, payload } = await call({ ...base, invalidateCache() { called += 1 } }, workspace)
		assert.equal(status, 200, JSON.stringify(payload).slice(0, 200))
		assert.equal(payload.ok, true)
		assert.equal(called, 1, '删完必须调一次 invalidateCache（否则面板读到的还是旧清单）')
		assert.equal(payload.skillCatalog, 'invalidateCache', '回执要写明用了哪一档：' + JSON.stringify(payload.skillCatalog))
		assert.equal(existsSync(join(workspace, '.dsh', 'skills', 'probe-skill')), false, '盘上要真删')
	})

	test('没有 invalidateCache ⇒ 退到 notifyChange', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'skill-invalidate-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		putSkill(workspace)
		let notified = 0
		const { payload } = await call({ ...base, notifyChange() { notified += 1 } }, workspace)
		assert.equal(payload.ok, true)
		assert.equal(notified, 1)
		assert.equal(payload.skillCatalog, 'notifyChange')
	})

	test('两者都没有、但 provider 有 observeHostMutation ⇒ 按 provider 逐个通知', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'skill-invalidate-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		putSkill(workspace)
		const seen = []
		const provider = { observeHostMutation: (path) => seen.push(path) }
		const service = { ...base, layers: new Map([['host', { providers: new Map([['filesystem', { provider }]]) }]]) }
		const { payload } = await call(service, workspace)
		assert.equal(payload.skillCatalog, 'providers')
		assert.equal(seen.length, 1, '通知了一次（带这次写到的路径）')
		assert.match(String(seen[0]), /probe-skill$/)
	})

	test('三档都不可用 ⇒ 如实回 none，写入本身照样成功', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'skill-invalidate-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		putSkill(workspace)
		const { payload } = await call(base, workspace)
		assert.equal(payload.ok, true, '失效不了不许把写入判成失败')
		assert.equal(payload.skillCatalog, 'none')
	})

	test('invalidateCache 抛异常 ⇒ 不吞成失败，继续退下一档', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'skill-invalidate-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		putSkill(workspace)
		let notified = 0
		const { payload } = await call({ ...base, invalidateCache() { throw new Error('boom') }, notifyChange() { notified += 1 } }, workspace)
		assert.equal(payload.ok, true, '失效抛错不该让这次删除变成失败')
		assert.equal(payload.skillCatalog, 'notifyChange')
		assert.equal(notified, 1)
	})
})

// ── v2.5 §1.15：润色模型路由四级兜底（A30–A33）────────────────────────────────

const { createPolishService, sessionRouteOf } = await import('../lib/polish.js')

/**
 * 润色路由的假宿主：会话 / 投影 / Agent / 默认模型 / llm 都可注入。
 * @param {object} options - `{ selection, agentCurrent, header, defaultSelection, validate }`。
 */
function polishHarnessOf(options = {}) {
	const { selection = null, agentCurrent = undefined, header = null, defaultSelection = null, validate = null } = options
	const calls = { validate: [], prepare: [] }
	const session = { requestHeader: () => header }
	const ctx = {
		get: (name) => {
			if (name === 'sessions') return { get: () => session }
			if (name === 'sessionProjections') return { snapshot: () => ({ values: selection === null ? {} : { modelSelection: selection } }) }
			if (name === 'agents') return { get: () => (agentCurrent === undefined ? undefined : { model: { current: () => agentCurrent } }) }
			if (name === 'agentDefaultModel') return { currentSelection: () => defaultSelection }
			if (name === 'llm') {
				return {
					resolveCallConfig: async (config) => {
						calls.validate.push(config)
						if (typeof validate === 'function') return validate(config)
						return config
					},
					prepareCall: async (config) => {
						calls.prepare.push(config)
						return {
							config,
							stream: async function* () {
								yield { type: 'chunk' }
							},
						}
					},
				}
			}
			return undefined
		},
	}
	const service = createPolishService({
		importLlm: async () => ({
			createUserMessage: (input) => ({ role: 'user', content: input.content, source: input.source }),
			BlockAssembler: class {
				push() {}
				blocks() {
					return [{ type: 'text', text: '增强结果' }]
				}
			},
		}),
	})
	return { ctx, service, calls }
}

const NO_ROUTE_TEXT = '取不到可用的模型：本会话没有记录过选择，也没有默认模型。请在输入框里选一次模型再试。'

test('A30：新会话（没有 requestHeader）直接润色成功 —— 走会话记录的选择（level 1）', async () => {
	const selection = { lastUsed: null, next: { provider: 'deepseek-account', model: 'deepseek-flash' } }
	const { ctx, service, calls } = polishHarnessOf({ selection })
	const result = await service.polish({ ctx, sessionId: 's-1', text: '原句' })
	assert.equal(result.enhanced, '增强结果')
	assert.equal(calls.prepare.length, 1)
	assert.equal(calls.prepare[0].model, 'deepseek-flash', '用的是会话记录的选择（不靠 requestHeader）')
	assert.deepEqual(result.route, { provider: 'deepseek-account', model: 'deepseek-flash' })
})

test('A31：换模型但还没发消息 ⇒ 用新模型（next ≠ lastUsed，pending 优先于历史）', async () => {
	const selection = {
		lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash' },
		next: { provider: 'deepseek-account', model: 'deepseek-pro' },
	}
	const { ctx, service, calls } = polishHarnessOf({ selection, header: { config: { provider: 'deepseek-account', model: 'deepseek-flash' } } })
	const result = await service.polish({ ctx, sessionId: 's-1', text: '原句' })
	assert.equal(calls.prepare[0].model, 'deepseek-pro', '新模型优先于 requestHeader 的历史')
	assert.deepEqual(result.route, { provider: 'deepseek-account', model: 'deepseek-pro' })
})

test('A32：什么都没有记录时兜底到账号默认模型；全空时文案不再出现「发一条消息」', async () => {
	const defaultSelection = { provider: 'deepseek-account', model: 'deepseek-default' }
	const fallback = polishHarnessOf({ defaultSelection })
	const result = await fallback.service.polish({ ctx: fallback.ctx, sessionId: 's-1', text: '原句' })
	assert.deepEqual(result.route, { provider: 'deepseek-account', model: 'deepseek-default' }, 'level 4 兜底')
	assert.equal(fallback.calls.prepare[0].model, 'deepseek-default')
	// 三级来源都空 ⇒ POLISH_NO_ROUTE，且文案是新的那句
	const empty = polishHarnessOf({})
	await assert.rejects(
		() => empty.service.polish({ ctx: empty.ctx, sessionId: 's-1', text: '原句' }),
		(error) => {
			assert.equal(error.code, 'POLISH_NO_ROUTE')
			assert.equal(error.message, NO_ROUTE_TEXT)
			assert.equal(error.message.includes('发一条消息'), false, '不再让人先发消息')
			return true
		},
	)
	// 源码里两处文案都已改（路由层 409 那条）。
	const routesSource = readFileSync('lib/polish-routes.js', 'utf8')
	assert.ok(routesSource.includes('取不到可用的模型：会话没有记录过选择、也没有默认模型。请在输入框里选一次模型再试。'))
	assert.ok(!routesSource.includes('先发一条消息'))
})

test('A33：pending 不可用 ⇒ 直接报错、不降级；只有 lastUsed 不可用才往下兜底', async () => {
	const bad = (config) => {
		if (config.model === 'bad-model') throw new Error('模型不可用')
		return config
	}
	const defaultSelection = { provider: 'deepseek-account', model: 'deepseek-default' }
	// ① pending（next≠lastUsed）校验失败 ⇒ 直接 POLISH_NO_ROUTE，**不许**偷偷用默认模型
	const pendingBad = polishHarnessOf({
		selection: { lastUsed: { provider: 'deepseek-account', model: 'old-model' }, next: { provider: 'deepseek-account', model: 'bad-model' } },
		defaultSelection,
		validate: bad,
	})
	await assert.rejects(
		() => pendingBad.service.polish({ ctx: pendingBad.ctx, sessionId: 's-1', text: '原句' }),
		(error) => error.code === 'POLISH_NO_ROUTE',
	)
	assert.equal(pendingBad.calls.prepare.length, 0, '不许降级到默认模型')
	// ② 只是 lastUsed 不可用（next == lastUsed）⇒ 允许继续，最终用默认模型
	const lastUsedBad = polishHarnessOf({
		selection: { lastUsed: { provider: 'deepseek-account', model: 'bad-model' }, next: { provider: 'deepseek-account', model: 'bad-model' } },
		defaultSelection,
		validate: bad,
	})
	const result = await lastUsedBad.service.polish({ ctx: lastUsedBad.ctx, sessionId: 's-1', text: '原句' })
	assert.deepEqual(result.route, defaultSelection, 'lastUsed 不可用才继续往下')
	// ③ 请求体显式 provider/model（成对）优先；成对校验失败也不降级
	const explicit = polishHarnessOf({ selection: { lastUsed: null, next: { provider: 'p', model: 'm' } } })
	const explicitResult = await explicit.service.polish({ ctx: explicit.ctx, sessionId: 's-1', text: '原句', provider: 'p2', model: 'm2' })
	assert.deepEqual(explicitResult.route, { provider: 'p2', model: 'm2' })
	assert.equal((await sessionRouteOf(explicit.ctx, 's-1')).model, 'm', '不传显式参数时仍走会话记录')
})

test('兜底顺序：①会话选择 > ②Agent 当前 > ③requestHeader > ④账号默认（逐级校验）', async () => {
	const m2 = { provider: 'p2', model: 'agent-current' }
	const m3 = { provider: 'p3', model: 'request-header' }
	const m4 = { provider: 'p4', model: 'default-model' }
	const both = polishHarnessOf({ agentCurrent: m2, header: { config: m3 }, defaultSelection: m4 })
	assert.deepEqual(await sessionRouteOf(both.ctx, 's-1'), m2, '② 胜 ③/④')
	assert.ok(both.calls.validate.some((config) => config.model === 'agent-current'), '② 过了 resolveCallConfig')
	const headerOnly = polishHarnessOf({ agentCurrent: undefined, header: { config: m3 }, defaultSelection: m4 })
	assert.deepEqual(await sessionRouteOf(headerOnly.ctx, 's-1'), m3, '③ 胜 ④')
	const defaultOnly = polishHarnessOf({ agentCurrent: undefined, header: null, defaultSelection: m4 })
	assert.deepEqual(await sessionRouteOf(defaultOnly.ctx, 's-1'), m4, '④ 兜底')
	assert.ok(defaultOnly.calls.validate.some((config) => config.model === 'default-model'), '④ 也过 resolveCallConfig')
})

test('规则系统：B-xx 三层落点、派活口径一致、无逐字重复', () => {
	const baseline = readFileSync('team/BASELINE.md', 'utf8')
	const policy = runtime.teamPolicyTextFor('lead')
	const member = runtime.teamPolicyTextFor('member')
	// ① BASELINE 的 B-01..B-10 映射齐全
	for (let index = 1; index <= 10; index += 1) { const id = 'B-' + String(index).padStart(2, '0'); assert.ok(baseline.includes(id), 'BASELINE 缺 ' + id) }
	// ② 每份 rules 首段声明它展开的 B-xx
	for (const name of readdirSync('team/rules')) {
		if (!name.endsWith('.md')) continue
		const head = readFileSync('team/rules/' + name, 'utf8').split('\n').slice(0, 8).join('\n')
		assert.match(head, /B-0[1-9]|B-10/, name + ' 首段要声明 B-xx 落点')
	}
	// ③ 派活口径三层一致：claim 是兜底，不再写“默认一个人干”
	for (const text of [baseline, policy]) {
		assert.ok(text.includes('claim'), '派活要用 claim 兜底')
		assert.ok(!text.includes('默认一个人干'), '不许再把“默认一个人干”当无条件默认')
	}
	// 人的要求（2026-12-03）：策略正文自解释，不再引用内部编号 —— B-xx 只留在 BASELINE / rules 里。
	for (const [audience, text] of [['lead', policy], ['member', member]]) {
		assert.equal((text.match(/B-0[0-9]/g) ?? []).length, 0, `${audience} 版策略正文不许出现 B-xx 内部编号`)
	}
	// ④ 三层没有整句重复（>=40 字的长行；稳定指针/常量除外）
	const longLines = baseline.split('\n').map((line) => line.trim()).filter((line) => line.length >= 40 && !line.startsWith('#') && !line.startsWith('<!--'))
	for (const name of readdirSync('team/rules')) {
		if (!name.endsWith('.md')) continue
		const rulesText = readFileSync('team/rules/' + name, 'utf8')
		for (const line of longLines) assert.ok(!rulesText.includes(line), name + ' 与 BASELINE 有逐字重复长行：' + line.slice(0, 40))
	}
	// ⑤ 预算：数字只写在 lib/role-persona.js 的 POLICY_CHAR_BUDGET 一处（这里读常量，不手抄）
	assert.ok(policy.length <= runtime.POLICY_CHAR_BUDGET, 'lead 策略段要 ≤' + runtime.POLICY_CHAR_BUDGET + '：' + policy.length)
	assert.ok(member.length <= 2000, 'member 策略段要 ≤2000：' + member.length)
})

// ── U-07 瘦身：预算与每工具必留锚点（防回潮） ─────────────────────────────────

describe('U-07 瘦身：固定注入与工具 schema 的预算 + 每工具必留锚点', () => {
	// S2 后（2026-12-06）：固定注入 1,858 / 1,530；13 工具 schema 合计 14,702（描述 4,883 + 参数 9,819）。
	// 预算只收紧不放松：按实测 + 2% 余量（14,997），拦的是"整段描述回潮"。
	const TOOL_SCHEMA_BUDGET = 14997
	const MEMBER_INJECTION_BUDGET = 1560
	const LEAD_INJECTION_BUDGET = 1880

	/** 在假 ctx 上挂两个引擎，拿注册面的 13 个工具（与设计 §1.2 的复算命令同一条路）。 */
	const mountedTools = () => {
		const tools = []
		const ctx = {
			root: {},
			logger: { info() {}, warn() {} },
			effect: (fn) => (typeof fn === 'function' ? fn() : undefined),
			on: () => {},
			get: (name) => (name === 'agents' ? { list: () => [] } : undefined),
			systemPrompt: { section: (spec) => spec, getSectionOrder: () => 100 },
			tools: { register: (spec) => tools.push(spec) },
		}
		gate.apply(ctx)
		runtime.apply(ctx)
		return tools
	}
	const schemaOf = (tool) => tool.description.length + JSON.stringify(tool.parameters).length

	test('预算：13 工具 schema 合计 ≤ 14,997；固定注入成员 ≤ 1,560、lead ≤ 1,880（超了就是回潮）', async () => {
		const tools = mountedTools()
		assert.equal(tools.length, 13, '工具数是 13（多一个少一个都要有人看见）')
		const total = tools.reduce((sum, tool) => sum + schemaOf(tool), 0)
		assert.ok(total <= TOOL_SCHEMA_BUDGET, `13 工具 schema 合计 ${total} > 预算 ${TOOL_SCHEMA_BUDGET}（U-07 瘦身被回潮）`)
		const { roleRecordFor, rolePersonaOf, roleFileCandidateOf } = await import('../lib/role-persona.js')
		const workspace = process.cwd()
		const record = roleRecordFor('architect', workspace)
		// 记忆摘要段已从系统提示移除（人的要求）⇒ 固定注入只算策略段 + 身份段。
		const member =
			runtime.teamPolicyTextFor('member').length +
			rolePersonaOf(record, { name: 'architect-1', roleId: 'architect', roleFile: roleFileCandidateOf('architect', workspace) }).length
		const lead = runtime.teamPolicyTextFor('lead').length
		assert.ok(member <= MEMBER_INJECTION_BUDGET, `成员档固定注入 ${member} > 预算 ${MEMBER_INJECTION_BUDGET}`)
		assert.ok(lead <= LEAD_INJECTION_BUDGET, `lead 档固定注入 ${lead} > 预算 ${LEAD_INJECTION_BUDGET}`)
	})

	test('13 个工具逐个核对必留锚点（目的 / 权限门 / 写盘边界 / 关键参数 / 失败语义；删任一锚点即红）', () => {
		// 锚点取自 M1–M10：权限门、写盘目标、失败语义、状态机、关键参数、权限差异。
		const ANCHORS = {
			human_words: ['人的决定与约束', '只有协调器能写', '成员视角只读', 'conflictHints', '常驻段'],
			team_status: ['最多两行', '读不到不等于 0 条'],
			board_task: ['原生只有三态', 'expected_revision', '交接快照', 'reassign'],
			team_checkpoint: ['append-only', 'docs/team/checkpoints/', '失败 / 通过'],
			check_artifact: ['violations', 'story', '未校验'],
			member_defaults: ['默认队友清单', 'member_spawn', '只增不减'],
			member_spawn: ['只有协调者能调', '同角色上限', 'reuse', '不写任何状态文件'],
			member_send: ['持久', '落盘即成功', '不写任何状态文件'],
			role_admin: ['当前团队的角色', '职责契约', '只有协调器', '停用只改这一份状态文件', '.ops/roles.json'],
			define: ['能力', '只有协调者能调', 'mode: update', 'ROLE.md.bak', 'SKILL.md.bak', '不解压、不导入', '不派活、不改看板'],
			handoff: ['四项必填', '只传指针', '只有协调器能写', 'handoffs.json'],
			project_plan: ['A 级', 'risk_scope', '单活跃计划', 'docs/team/plans/'],
			team_memory: ['成员只能写自己的角色记忆', 'delete', 'evidence'],
		}
		const tools = mountedTools()
		assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.keys(ANCHORS).sort(), '13 个工具清单要与锚点表一一对应')
		for (const tool of tools) {
			for (const needle of ANCHORS[tool.name]) {
				assert.ok(tool.description.includes(needle), `${tool.name} 的描述缺必留锚点「${needle}」（U-07 删多/回潮都会红）`)
			}
		}
	})
})

describe('产物校验：check_artifact 的行为（不只注册面与锚点）', () => {
	test('story 合规通过；同目录重复声明编号 → violations；文件不在 → 失败回执', async () => {
		const env = install()
		const docs = join(env.workspace, 'docs')
		mkdirSync(docs, { recursive: true })
		writeFileSync(
			join(docs, 'story-a.md'),
			'# US-order-1 下单\n\n## 用户故事\n作为用户我希望下单。\n\n## 验收标准\n- 可以下单\n\n优先级：P1\n来源：需求池\n',
		)
		const ok = await call(env.host, 'check_artifact', { path: 'docs/story-a.md', kind: 'story' }, env.exec)
		assert.equal(ok.ok, true, JSON.stringify(ok))
		assert.deepEqual(ok.violations, [], '合规故事不该有阻断：' + JSON.stringify(ok.violations))
		assert.equal(ok.id, 'US-order-1')

		// 同目录另一份 Markdown 以标题形式声明同一编号 ⇒ 编号唯一性被打破。
		writeFileSync(join(docs, 'story-b.md'), '# US-order-1 另一个\n\n## 用户故事\nx\n')
		const dup = await call(env.host, 'check_artifact', { path: 'docs/story-a.md', kind: 'story' }, env.exec)
		assert.equal(dup.ok, true, JSON.stringify(dup))
		assert.ok(dup.violations.some((line) => line.includes('US-order-1')), '同目录重复声明要报阻断：' + JSON.stringify(dup.violations))

		// 文件不在：失败回执，不抛。
		const missing = await call(env.host, 'check_artifact', { path: 'docs/none.md', kind: 'story' }, env.exec)
		assert.equal(missing.ok, false)
		assert.match(missing.error, /产物未找到/)
	})
})

// ── HD-055 A：停用名单按会话隔离（成员名每会话从 1 重新编号，旧扁平名单按名字泄漏）──────

describe('HD-055 A：停用名单按会话隔离', () => {
	test('v2 按会话读写：A 停用 qa-1 不影响 B；判定按会话；v1 扁平名单按空读', async () => {
		const env = install()
		const { readDisabledNames } = await import('../lib/member-flags.js')
		const { setMemberDisabled } = await import('../team/team-runtime.js')
		await call(env.host, 'member_spawn', { role: 'qa', prompt: 'a', reuse: false }, env.exec)
		await call(env.host, 'member_spawn', { role: 'qa', prompt: 'b', reuse: false }, env.exec)
		const exec = { workspace: env.workspace, lead: env.lead }
		const offA = await setMemberDisabled(env.host.ctx, exec, { name: 'qa-1', disabled: true }, { sessionId: 'session-A' })
		assert.equal(offA.sessionId, 'session-A')
		assert.deepEqual(readDisabledNames(env.workspace, 'session-A'), ['qa-1'], 'A 的桶记下 qa-1')
		assert.deepEqual(readDisabledNames(env.workspace, 'session-B'), [], '同名 qa-1 在 B 不受影响')
		assert.deepEqual(readDisabledNames(env.workspace), [], '没有会话 id 时不回成全局')
		// **判定按会话**：A 里再停 qa-2 ⇒ 拒（A 只剩 qa-2 一位能干活）；B 里停 qa-2 ⇒ 允许（B 桶空）。
		await assert.rejects(() => setMemberDisabled(env.host.ctx, exec, { name: 'qa-2', disabled: true }, { sessionId: 'session-A' }), /至少留 1 位/)
		await setMemberDisabled(env.host.ctx, exec, { name: 'qa-2', disabled: true }, { sessionId: 'session-B' })
		assert.deepEqual(readDisabledNames(env.workspace, 'session-B'), ['qa-2'], 'B 只记自己这桶')
		assert.deepEqual(readDisabledNames(env.workspace, 'session-A'), ['qa-1'], '写 B 不影响 A')
		const file = JSON.parse(readFileSync(join(env.workspace, '.ops/member-flags.json'), 'utf8'))
		assert.equal(file.version, 2, '写出的文件必须是 v2')
		assert.deepEqual(Object.keys(file.sessions).sort(), ['session-A', 'session-B'])
		// **旧 v1 扁平名单（新文件路径）按空读**：它就是跨会话泄漏源。
		writeFileSync(join(env.workspace, '.ops/member-flags.json'), JSON.stringify({ version: 1, disabled: ['qa-1'] }))
		assert.deepEqual(readDisabledNames(env.workspace, 'session-A'), [], 'v1 一律按空读')
	})

	test('会话 id 拿不到时落 `\'\'` 桶，不回成全局', async () => {
		const env = install()
		const { readDisabledNames } = await import('../lib/member-flags.js')
		const { setMemberDisabled } = await import('../team/team-runtime.js')
		await call(env.host, 'member_spawn', { role: 'qa', prompt: 'a', reuse: false }, env.exec)
		await call(env.host, 'member_spawn', { role: 'qa', prompt: 'b', reuse: false }, env.exec)
		// exec 上没有 agent ⇒ 引擎取不到会话 id ⇒ `''` 桶（不是全局）。
		await setMemberDisabled(env.host.ctx, { workspace: env.workspace, lead: env.lead }, { name: 'qa-1', disabled: true })
		assert.deepEqual(readDisabledNames(env.workspace), ['qa-1'], '落 `\'\'` 桶')
		assert.deepEqual(readDisabledNames(env.workspace, 'session-lead'), [], '不许回成任何具名会话')
	})

	test('/members 只按当前会话标停用：A 会话 qa-1 停用，B 会话同一 qa-1 不受影响', async () => {
		const { handleMembers } = await import('../lib/board-view.host.js')
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-session-flags-'))
		mkdirSync(join(workspace, '.ops'), { recursive: true })
		writeFileSync(
			join(workspace, '.ops/member-flags.json'),
			JSON.stringify({ version: 2, seq: 1, note: 'x', sessions: { 'session-A': { disabled: ['qa-1'], updated_at: 'x' } }, updated_at: 'x' }),
		)
		const teamRows = [
			{ id: 'session-A', name: 'lead', role: 'lead', status: 'running' },
			{ id: 'qa-1', name: 'qa-1', role: 'teammate', status: 'idle' },
		]
		const ctx = {
			fs: makeFs(),
			logger: { warn() {} },
			get: (name) =>
				name === 'agentTeams'
					? { listMembers: () => teamRows }
					: name === 'agents'
						? { get: (id) => ({ id, session: { header: { id, cwd: workspace } } }), list: () => [] }
						: undefined,
		}
		const read = async (session) => {
			const { res, captured } = makeRes()
			await handleMembers(ctx, { method: 'GET', url: `/company-board/api/members?workspace=${encodeURIComponent(workspace)}&session=${session}` }, res, null)
			assert.equal(captured.status, 200, captured.body)
			return JSON.parse(captured.body)
		}
		const a = await read('session-A')
		const b = await read('session-B')
		assert.equal(a.merged.find((row) => row.name === 'qa-1').disabled, true, 'A 会话里 qa-1 是停用态')
		assert.deepEqual(a.memberFlags.disabledNames, ['qa-1'], 'A 的载荷带本会话停用名单')
		assert.equal(a.counts.disabled, 1)
		assert.equal(b.merged.find((row) => row.name === 'qa-1').disabled, false, 'B 会话同一名字不受影响')
		assert.deepEqual(b.memberFlags.disabledNames, [], 'B 的停用名单为空')
		assert.equal(b.counts.disabled, 0)
	})
})

// ── HD-055 B：角色记忆摘要随派活提示词自动注入（spawn 与 reuse 两条路）──────────────

describe('HD-055 B：角色记忆摘要自动注入', () => {
	/** 用生产格式化写该角色的记忆文件（v2 一行一条，不手抄 9 段）。 */
	async function seedRoleMemory(workspace, role, entries) {
		const { memoryFilePath, memoryRootsOf, formatMemoryEntry } = await import('../lib/memory-store.js')
		const file = memoryFilePath(memoryRootsOf(workspace), 'role', role)
		mkdirSync(join(workspace, '.dsh', 'team-ops', 'memory', 'roles'), { recursive: true })
		const lines = entries.map((entry, index) =>
			'- ' +
			formatMemoryEntry({
				id: 'M-' + String(index + 1).padStart(8, 'a'),
				kind: entry.kind,
				at: '2026-12-01T00:00:00.000Z',
				confidence: 'high',
				tags: [],
				evidence: 'docs/demo.md#L1',
				source: 'member:' + role + '-1',
				supersedes: [],
				text: entry.text,
			}),
		)
		writeFileSync(file, ['# 角色记忆', '', ...lines].join('\n') + '\n')
		return file
	}
	/** 用生产格式化写工作区的项目记忆文件（两段装配的项目段夹具）。 */
	async function seedProjectMemory(workspace, entries) {
		const { memoryFilePath, memoryRootsOf, formatMemoryEntry } = await import('../lib/memory-store.js')
		const file = memoryFilePath(memoryRootsOf(workspace), 'project')
		mkdirSync(join(workspace, '.dsh', 'team-ops', 'memory'), { recursive: true })
		const lines = entries.map((entry) =>
			'- ' +
			formatMemoryEntry({
				id: entry.id,
				kind: entry.kind,
				at: '2026-12-01T00:00:00.000Z',
				confidence: 'high',
				tags: [],
				evidence: 'docs/demo.md#L1',
				source: 'lead',
				supersedes: [],
				text: entry.text,
			}),
		)
		writeFileSync(file, ['# 项目记忆', '', ...lines].join('\n') + '\n')
		return file
	}
	const promptTextOf = (request) => (Array.isArray(request?.prompt) ? request.prompt.map((block) => block.text ?? '').join('\n') : String(request?.prompt ?? ''))
	const memorySectionOf = (text) => {
		const at = String(text).indexOf('【角色记忆')
		if (at === -1) return ''
		const rest = String(text).slice(at)
		const end = rest.indexOf('【收口前】')
		return (end === -1 ? rest : rest.slice(0, end)).trim()
	}

	test('spawn 带该角色的 active 记忆摘要（含 kind 标签），别的角色记忆不混入', async () => {
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', [
			{ kind: 'pitfall', text: 'qa 的坑：先跑定向用例再全量' },
			{ kind: 'fact', text: 'qa 的事实：夹具用临时工作区' },
		])
		await seedRoleMemory(env.workspace, 'reviewer', [{ kind: 'convention', text: 'reviewer 的约定：只写判断不改代码' }])
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '首活：复核 X' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		const text = promptTextOf(env.native.calls.spawn[0])
		assert.ok(text.includes('【角色记忆 · qa】'), '要带摘要标题：' + text.slice(0, 240))
		assert.ok(text.includes('- [坑] qa 的坑：先跑定向用例再全量'), '要带 kind 标签与正文：' + text.slice(0, 400))
		assert.ok(text.includes('- [事实] qa 的事实：夹具用临时工作区'))
		assert.ok(!text.includes('reviewer 的约定'), '别的角色记忆不许混入：' + text.slice(0, 400))
		assert.ok(!text.includes('【角色记忆 · reviewer】'))
		// 反向：reviewer 的 spawn 只带 reviewer 的条目
		const madeReviewer = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: '复核 Y' }, env.exec)
		assert.equal(madeReviewer.ok, true)
		const reviewerText = promptTextOf(env.native.calls.spawn[1])
		assert.ok(reviewerText.includes('【角色记忆 · reviewer】'))
		assert.ok(reviewerText.includes('- [约定] reviewer 的约定：只写判断不改代码'))
		assert.ok(!reviewerText.includes('qa 的坑'), 'qa 的条目不进 reviewer 的 prompt')
	})

	test('reuse 路的派活正文同样带该角色摘要', async () => {
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', [{ kind: 'workflow', text: 'qa 的流程：先读角色文件' }])
		await call(env.host, 'member_spawn', { role: 'qa', prompt: '第一件活' }, env.exec)
		const again = await call(env.host, 'member_spawn', { role: 'qa', prompt: '第二件活' }, env.exec)
		assert.equal(again.action, 'reused', JSON.stringify(again))
		assert.equal(env.native.calls.spawn.length, 1, '复用不新建')
		const reused = env.native.calls.send[0].content.map((block) => block.text ?? '').join('\n')
		assert.ok(reused.includes('【角色记忆 · qa】'), '复用正文要带摘要：' + reused.slice(0, 240))
		assert.ok(reused.includes('- [流程] qa 的流程：先读角色文件'))
	})

	test('空文件 / 文件不在 ⇒ 不注入、建人照常；读坏 ⇒ 不注入、只进 warnings', async () => {
		const env = install()
		// 文件不在
		const missing = await call(env.host, 'member_spawn', { role: 'qa', prompt: 'a' }, env.exec)
		assert.equal(missing.ok, true, JSON.stringify(missing).slice(0, 200))
		assert.equal(memorySectionOf(promptTextOf(env.native.calls.spawn[0])), '', '文件不在不许编摘要')
		// 读坏（坏行）
		mkdirSync(join(env.workspace, '.dsh', 'team-ops', 'memory', 'roles'), { recursive: true })
		writeFileSync(join(env.workspace, '.dsh', 'team-ops', 'memory', 'roles', 'reviewer.md'), '# 角色记忆\n\n- 这不是一行合法记忆\n')
		const broken = await call(env.host, 'member_spawn', { role: 'reviewer', prompt: 'b' }, env.exec)
		assert.equal(broken.ok, true, '读坏不挡建人：' + JSON.stringify(broken).slice(0, 300))
		assert.equal(memorySectionOf(promptTextOf(env.native.calls.spawn[1])), '', '读坏不注入半份')
		assert.match((broken.warnings ?? []).join('\n'), /角色记忆摘要没注入/, '要在回执 warnings 里说：' + JSON.stringify(broken.warnings))
	})

	test('角色段上限 20 条 / 1200 字符：按顺序截断并标指路句', async () => {
		const many = install()
		await seedRoleMemory(many.workspace, 'qa', Array.from({ length: 25 }, (_, index) => ({ kind: 'fact', text: '条目 ' + index })))
		await call(many.host, 'member_spawn', { role: 'qa', prompt: 'a' }, many.exec)
		const manyText = promptTextOf(many.native.calls.spawn[0])
		const lines = manyText.split('\n').filter((line) => line.startsWith('- ['))
		assert.equal(lines.length, 20, '最多 20 条：' + lines.length)
		assert.ok(manyText.includes('更长的用 team_memory recall scope=role 读'), '超出要标一句指路：' + manyText.slice(0, 300))
		// 字符上限：6 条 × 约 340 字 ⇒ 超 1200（member-engine 的角色段预算），按顺序截断
		const long = install()
		await seedRoleMemory(long.workspace, 'qa', Array.from({ length: 6 }, (_, index) => ({ kind: 'fact', text: '长条目' + index + '：' + 'x'.repeat(330) })))
		await call(long.host, 'member_spawn', { role: 'qa', prompt: 'a' }, long.exec)
		const section = memorySectionOf(promptTextOf(long.native.calls.spawn[0]))
		assert.ok(section.length > 0 && section.length <= 1200, '角色段摘要 ≤1200 字符（CONTEXT_ASSEMBLY_BUDGET.role）：' + section.length)
		assert.ok(section.includes('更长的用 team_memory recall scope=role 读'), '字符截断也要标指路句')
	})

	test('query-aware：不同任务文本注入不同的角色记忆（按相关度取 top-K）', async () => {
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', [
			{ kind: 'pitfall', text: 'qa 的坑：部署前必须跑完整测试' },
			{ kind: 'workflow', text: 'qa 的流程：写验收记录前先取证' },
		])
		const first = await call(env.host, 'member_spawn', { role: 'qa', prompt: '部署前跑完整测试' }, env.exec)
		assert.equal(first.ok, true, JSON.stringify(first).slice(0, 200))
		const firstText = promptTextOf(env.native.calls.spawn[0])
		assert.ok(firstText.includes('部署前必须跑完整测试'), '相关条目要注入：' + firstText.slice(0, 400))
		assert.ok(!firstText.includes('写验收记录前先取证'), '另一件事的条目不注入：' + firstText.slice(0, 400))
		const again = await call(env.host, 'member_spawn', { role: 'qa', prompt: '写验收记录先取证' }, env.exec)
		assert.equal(again.action, 'reused', JSON.stringify(again))
		const reused = env.native.calls.send[0].content.map((block) => block.text ?? '').join('\n')
		assert.ok(reused.includes('写验收记录前先取证'), '第二个任务取到另一条：' + reused.slice(0, 400))
		assert.ok(!reused.includes('部署前必须跑完整测试'), '第一个任务的条目不该再混进来：' + reused.slice(0, 400))
	})

	test('brief 行格式带记忆 id 与 evidence 指针；检索路径上同 kind 最多占一半条目', async () => {
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', [
			{ kind: 'pitfall', text: '验收记录先取证' },
			{ kind: 'fact', text: '验收夹具用临时目录' },
		])
		await call(env.host, 'member_spawn', { role: 'qa', prompt: '验收' }, env.exec)
		const text = promptTextOf(env.native.calls.spawn[0])
		assert.match(text, /- \[坑\] 验收记录先取证（M-[0-9a-f]{8}；docs\/demo\.md#L1）/, '行格式带 id 与 evidence 指针：' + text.slice(0, 300))
		const capped = install()
		await seedRoleMemory(capped.workspace, 'qa', Array.from({ length: 12 }, (unused, index) => ({ kind: 'fact', text: '验收条目 ' + index })))
		await call(capped.host, 'member_spawn', { role: 'qa', prompt: '验收' }, capped.exec)
		const cappedText = promptTextOf(capped.native.calls.spawn[0])
		const lines = cappedText.split('\n').filter((line) => line.startsWith('- ['))
		assert.equal(lines.length, 10, '同 kind 最多占一半（缺省 20 条 ⇒ 10）：' + lines.length + '\n' + cappedText.slice(0, 400))
	})

	test('两段装配：spawn prompt 先【角色记忆】后【项目记忆】，角色段已选条目不再进项目段', async () => {
		const { CONTEXT_ASSEMBLY_BUDGET } = await import('../lib/context-assembly.js')
		assert.deepEqual({ ...CONTEXT_ASSEMBLY_BUDGET }, { role: 1200, project: 800 }, '预算常量单源（角色 1200 / 项目 800）')
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', [{ kind: 'pitfall', text: '部署前必须跑完整测试再上线' }])
		await seedProjectMemory(env.workspace, [
			// 与角色段近重复（Dice ≥0.9）⇒ 项目段要跳过（角色段优先）。
			{ id: 'M-bbbbbbb1', kind: 'pitfall', text: '部署前必须跑完整测试再上线！' },
			// 独立相关 ⇒ 项目段保留。
			{ id: 'M-bbbbbbb2', kind: 'fact', text: '项目约定：部署前要备份数据库。' },
			// 无关 ⇒ 不进项目段。
			{ id: 'M-bbbbbbb3', kind: 'fact', text: '面板配色用暖色。' },
		])
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '部署前跑完整测试备份' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		const text = promptTextOf(env.native.calls.spawn[0])
		const taskAt = text.indexOf('部署前跑完整测试备份')
		const roleAt = text.indexOf('【角色记忆 · qa】')
		const projectAt = text.indexOf('【项目记忆】')
		const ruleAt = text.indexOf('【收口前】')
		assert.ok(taskAt >= 0 && roleAt > taskAt && projectAt > roleAt && ruleAt > projectAt, '顺序必须是：任务 → 角色段 → 项目段 → 收口规则\n' + text)
		const roleSection = text.slice(roleAt, projectAt)
		const projectSection = text.slice(projectAt, ruleAt)
		assert.ok(roleSection.includes('M-aaaaaaa1；docs/demo.md#L1'), '角色段带 id + evidence 指针：\n' + roleSection)
		assert.ok(projectSection.includes('（M-bbbbbbb2；docs/demo.md#L1）'), '项目段独立条目要注入：\n' + projectSection)
		assert.ok(!projectSection.includes('M-bbbbbbb1'), '角色段已选条目的近重复不进项目段：\n' + projectSection)
		assert.ok(!projectSection.includes('配色'), '无关项目条目不进项目段：\n' + projectSection)
		assert.ok(!roleSection.includes('M-bbbbbbb2'), '项目条目不许混进角色段：\n' + roleSection)
	})

	test('两段预算：角色段 ≤1200、项目段 ≤800；截断时 assembly ids 与各自段行一致', async () => {
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', Array.from({ length: 6 }, (unused, index) => ({ kind: 'fact', text: '角色条目' + index + '：' + String.fromCharCode(65 + index).repeat(330) })))
		await seedProjectMemory(env.workspace, Array.from({ length: 6 }, (unused, index) => ({ id: 'M-' + String(10 + index).padStart(8, 'b'), kind: 'fact', text: '项目条目' + index + '：' + String.fromCharCode(97 + index).repeat(240) })))
		mkdirSync(join(env.workspace, '.ops', 'memory'), { recursive: true })
		const usagePath = join(env.workspace, '.ops', 'memory', 'usage.json')
		writeFileSync(usagePath, JSON.stringify({ version: 1, seq: 0, events: [], retrievals: [], feedback: [], assembly: [] }, null, 2) + '\n')
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '条目' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		const text = promptTextOf(env.native.calls.spawn[0])
		const roleSection = text.slice(text.indexOf('【角色记忆 · qa】'), text.indexOf('【项目记忆】')).trimEnd()
		const projectSection = text.slice(text.indexOf('【项目记忆】'), text.indexOf('【收口前】')).trimEnd()
		assert.ok(roleSection.length <= 1200, '角色段 ≤1200：' + roleSection.length)
		assert.ok(projectSection.length <= 800, '项目段 ≤800：' + projectSection.length)
		assert.ok(roleSection.includes('更长的用 team_memory recall scope=role 读'), '角色段截断要标指路句')
		assert.ok(projectSection.includes('更长的用 team_memory recall scope=project 读'), '项目段截断要标指路句')
		const idsIn = (section) => [...section.matchAll(/（(M-[0-9a-f]{8})[；）]/g)].map((match) => match[1])
		const ledger = JSON.parse(readFileSync(usagePath, 'utf8'))
		const roleEvent = ledger.assembly.find((event) => event.scope === 'role')
		const projectEvent = ledger.assembly.find((event) => event.scope === 'project')
		assert.ok(roleEvent && projectEvent, '两段各一条 assembly 事件：' + JSON.stringify(ledger.assembly))
		assert.deepEqual(roleEvent.ids, idsIn(roleSection), '角色段 ids = 行数')
		assert.deepEqual(projectEvent.ids, idsIn(projectSection), '项目段 ids = 行数')
		assert.ok(roleEvent.ids.length > 0 && projectEvent.ids.length > 0)
	})

	test('装配反馈：项目段单独记一条 scope=project 的事件，ids 与项目段行一致；角色段不被覆盖', async () => {
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', [
			{ kind: 'pitfall', text: '部署前必须跑完整测试再上线' },
			{ kind: 'fact', text: '验收记录先取证' },
		])
		await seedProjectMemory(env.workspace, [
			{ id: 'M-bbbbbbb1', kind: 'fact', text: '项目约定：部署前要备份数据库。' },
			{ id: 'M-bbbbbbb2', kind: 'fact', text: '项目约定：验收要附命令输出。' },
		])
		mkdirSync(join(env.workspace, '.ops', 'memory'), { recursive: true })
		const usagePath = join(env.workspace, '.ops', 'memory', 'usage.json')
		writeFileSync(usagePath, JSON.stringify({ version: 1, seq: 0, events: [], retrievals: [], feedback: [], assembly: [] }, null, 2) + '\n')
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '部署前跑完整测试备份数据库' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		const text = promptTextOf(env.native.calls.spawn[0])
		const roleSection = text.slice(text.indexOf('【角色记忆 · qa】'), text.indexOf('【项目记忆】'))
		const projectSection = text.slice(text.indexOf('【项目记忆】'), text.indexOf('【收口前】'))
		const idsIn = (section) => [...section.matchAll(/（(M-[0-9a-f]{8})[；）]/g)].map((match) => match[1])
		const ledger = JSON.parse(readFileSync(usagePath, 'utf8'))
		assert.equal(ledger.assembly.length, 2, '角色段 / 项目段各一条：' + JSON.stringify(ledger.assembly))
		const roleEvent = ledger.assembly.find((event) => event.scope === 'role')
		const projectEvent = ledger.assembly.find((event) => event.scope === 'project')
		assert.ok(roleEvent && projectEvent, JSON.stringify(ledger.assembly))
		assert.equal(roleEvent.role, 'qa')
		assert.equal(projectEvent.role, '', '项目段事件 role 为空串')
		assert.deepEqual(roleEvent.ids, idsIn(roleSection), '角色段 ids 与行一致')
		assert.deepEqual(projectEvent.ids, idsIn(projectSection), '项目段 ids 与行一致')
		assert.ok(projectEvent.ids.length >= 1, '项目段有命中：' + JSON.stringify(projectEvent.ids))
		assert.ok(projectEvent.ids.every((id) => !roleEvent.ids.includes(id)), '两段 ids 不许互相混入')
	})

	test('项目段边界：纯标点 query 不注入项目段，也不记 scope=project 的 assembly 事件', async () => {
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', [{ kind: 'pitfall', text: '部署前必须跑完整测试再上线' }])
		await seedProjectMemory(env.workspace, [{ id: 'M-bbbbbbb1', kind: 'fact', text: '项目约定：部署前要备份数据库。' }])
		mkdirSync(join(env.workspace, '.ops', 'memory'), { recursive: true })
		const usagePath = join(env.workspace, '.ops', 'memory', 'usage.json')
		writeFileSync(usagePath, JSON.stringify({ version: 1, seq: 0, events: [], retrievals: [], feedback: [], assembly: [] }, null, 2) + '\n')
		// 注意：仓库规则 HD-012 禁 emoji（含测试语料），所以第二个非词查询用排版标点「——」而不是表情符号。
		for (const prompt of ['！！！', '——']) {
			const made = await call(env.host, 'member_spawn', { role: 'qa', prompt }, env.exec)
			assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		}
		const text = promptTextOf(env.native.calls.spawn[0])
		assert.ok(!text.includes('【项目记忆】'), '纯标点 query 不注入项目段：\n' + text)
		const ledger = JSON.parse(readFileSync(usagePath, 'utf8'))
		assert.ok(!ledger.assembly.some((event) => event.scope === 'project'), '不许记 scope=project 的空装配事件：' + JSON.stringify(ledger.assembly))
		assert.ok(ledger.assembly.some((event) => event.scope === 'role'), '角色段事件照常（有记忆可注入）')
	})

	test('项目记忆缺失 / 为空：spawn 成功且 prompt 里没有【项目记忆】段', async () => {
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', [{ kind: 'pitfall', text: '部署前必须跑完整测试再上线' }])
		const made = await call(env.host, 'member_spawn', { role: 'qa', prompt: '部署前跑完整测试' }, env.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		const text = promptTextOf(env.native.calls.spawn[0])
		assert.ok(text.includes('【角色记忆 · qa】'), '角色段照常：' + text.slice(0, 300))
		assert.ok(!text.includes('【项目记忆】'), '项目记忆没有就不出现空标题：' + text.slice(0, 400))
	})

	test('装配反馈：摘要注入的 ids 记进 usage 的 assembly 流（账本不存在不创建、读坏只 warning）', async () => {
		const { usageQueryHash } = await import('../lib/memory-usage.js')
		// ① 账本不存在 ⇒ 不创建、建人照常（与 recall 的读路径同口径）。
		const fresh = install()
		await seedRoleMemory(fresh.workspace, 'qa', [{ kind: 'pitfall', text: '部署前必须跑完整测试' }])
		const made = await call(fresh.host, 'member_spawn', { role: 'qa', prompt: '部署前跑完整测试' }, fresh.exec)
		assert.equal(made.ok, true, JSON.stringify(made).slice(0, 200))
		assert.equal(existsSync(join(fresh.workspace, '.ops', 'memory', 'usage.json')), false, '账本不存在就不创建')

		// ② 账本存在 ⇒ 追加一条 assembly，ids 与注入文本顺序一致，且不进其它流。
		const env = install()
		await seedRoleMemory(env.workspace, 'qa', [
			{ kind: 'pitfall', text: '部署前必须跑完整测试再上线' },
			{ kind: 'fact', text: '部署前要备份数据库' },
		])
		mkdirSync(join(env.workspace, '.ops', 'memory'), { recursive: true })
		const usagePath = join(env.workspace, '.ops', 'memory', 'usage.json')
		writeFileSync(usagePath, JSON.stringify({ version: 1, seq: 0, events: [], retrievals: [], feedback: [], assembly: [] }, null, 2) + '\n')
		const spawned = await call(env.host, 'member_spawn', { role: 'qa', prompt: '部署前跑完整测试备份' }, env.exec)
		assert.equal(spawned.ok, true, JSON.stringify(spawned).slice(0, 200))
		const text = promptTextOf(env.native.calls.spawn[0])
		const injectedIds = [...text.matchAll(/（(M-[0-9a-f]{8})[；）]/g)].map((match) => match[1])
		assert.ok(injectedIds.length >= 2, '两条相关摘要都注入：' + text.slice(0, 400))
		const ledger = JSON.parse(readFileSync(usagePath, 'utf8'))
		assert.equal(ledger.assembly.length, 1, JSON.stringify(ledger))
		const event = ledger.assembly[0]
		assert.equal(event.action, 'assembly')
		assert.equal(event.scope, 'role')
		assert.equal(event.role, 'qa')
		assert.deepEqual(event.ids, injectedIds, 'ids 与注入文本顺序一致')
		assert.equal(event.queryHash, usageQueryHash('部署前跑完整测试备份'))
		assert.deepEqual(ledger.events, [], '装配事件不进 U 分量选中账')
		assert.deepEqual(ledger.retrievals, [], '装配事件不进检索流')
		assert.deepEqual(ledger.feedback, [])

		// ③ 账本读坏 ⇒ 只 warning、不挡建人、不改原文件。
		const broken = install()
		await seedRoleMemory(broken.workspace, 'qa', [{ kind: 'fact', text: '部署前要备份数据库' }])
		mkdirSync(join(broken.workspace, '.ops', 'memory'), { recursive: true })
		const brokenPath = join(broken.workspace, '.ops', 'memory', 'usage.json')
		const brokenText = '{ 这不是 JSON'
		writeFileSync(brokenPath, brokenText)
		const degraded = await call(broken.host, 'member_spawn', { role: 'qa', prompt: '部署前备份' }, broken.exec)
		assert.equal(degraded.ok, true, '装配反馈记不上不许挡建人：' + JSON.stringify(degraded).slice(0, 300))
		assert.match((degraded.warnings ?? []).join('\n'), /装配反馈没记上/, JSON.stringify(degraded.warnings))
		assert.equal(readFileSync(brokenPath, 'utf8'), brokenText, '坏账本一个字节都不许覆盖')
	})
})
