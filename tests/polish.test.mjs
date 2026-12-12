/**
 * 输入框「提示词增强」自检（A 层严格对齐 WorkBuddy `enhance-prompt`）：
 *   · 双提示词模板 Ur / Wr 与 renderUserPrompt、stripWrappingQuotes 清洗；
 *   · 占位符保护 / 还原 / 机械校验（纯函数）；
 *   · `createPolishService` 的模型调用（注入假 LLM）；
 *   · `/polish` 端点的错误契约。
 *
 * 这里钉的是**行为**：把 Ur/Wr 换回中文分区、重新注入项目上下文、恢复围栏/前缀清洗、
 * 把 409/429/504 写成 200，对应用例当场红。
 * `lib/prompt-context.js` 已移除：A 层严格对齐 WorkBuddy，无项目上下文。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	buildSystemPrompt,
	cleanEnhancedText,
	createPolishService,
	effectiveDraftContentOf,
	languageFindingsOf,
	leakFindingsOf,
	mechanicalFindingsOf,
	missingNumbersOf,
	protectSegmentsOf,
	protectedTagsIntactOf,
	renderUserPrompt,
	restoreProtected,
	sessionRouteOf,
	polishRouteConfigOf,
	stripTrailingMetaAskOf,
	stripZeroWidthOf,
	ENHANCE_SYSTEM_PROMPT,
	ENHANCE_TAIL_RULE,
	ENHANCE_USER_TEMPLATE,
	POLISH_MAX_CHARS,
	POLISH_TARGET_CHARS,
	POLISH_TEMPERATURE,
} from '../lib/polish.js'
import { createPolishRoutes } from '../lib/polish-routes.js'

/* ── 纯函数：占位符保护 ──────────────────────────────────────────────── */

test('预处理：代码 / 链接 / 路径 / @引用 / 命令都被换成占位符，还原后逐字一致', () => {
	const original = '看 @architect 的 `npm run verify`，链接 https://example.com/a/b，路径 /usr/local/bin/x 和 C:\\tmp\\a.txt，命令 /help'
	const { masked, tokens } = protectSegmentsOf(original)
	assert.ok(!masked.includes('@architect'), '引用要换成占位符')
	assert.ok(!masked.includes('npm run verify'), '行内代码要换成占位符')
	assert.ok(!masked.includes('https://example.com'), '链接要换成占位符')
	assert.ok(tokens.length >= 5, '至少 5 个不可改写片段（实际 ' + tokens.length + '）')
	const restored = restoreProtected(masked, tokens)
	assert.equal(restored.text, original, '原样还原')
	assert.deepEqual(restored.missing, [], '没有丢失的占位符')
})

test('占位符完整性：数量一致且顺序不变才算保留（防挪位 / 重复 / 丢一个）', () => {
	const tokens = [{ id: '[[P0]]' }, { id: '[[P1]]' }]
	assert.equal(protectedTagsIntactOf('[[P0]] 用 [[P1]]', tokens), true)
	assert.equal(protectedTagsIntactOf('[[P1]] 用 [[P0]]', tokens), false, '顺序变了不算保留')
	assert.equal(protectedTagsIntactOf('[[P0]] 用', tokens), false, '少一个不算保留')
	assert.equal(protectedTagsIntactOf('[[P0]] [[P0]]', tokens), false, '重复不算保留')
})

test('还原：模型弄丢占位符时如实报告，不静默吞掉', () => {
	const { tokens } = protectSegmentsOf('用 @qa 跑一下')
	const restored = restoreProtected('用一下', tokens)
	assert.equal(restored.text, '用一下')
	assert.deepEqual(restored.missing, ['[[P0]]'])
})

test('服务：模型第一次漏 @提及 ⇒ 带保护约束重试一次，结果保留原位置', async () => {
	const prepared = []
	const replies = ['使用技能设计一个现代化图标', '[[P0]] 使用技能设计一个现代化图标']
	let callIndex = 0
	const sequence = {
		createUserMessage: (input) => ({ role: 'user', content: input.content, source: input.source }),
		BlockAssembler: class {
			push() {}
			blocks() {
				const text = replies[Math.min(callIndex, replies.length - 1)]
				callIndex += 1
				return [{ type: 'text', text }]
			}
		},
	}
	const service = createPolishService({ importLlm: async () => sequence })
	const result = await service.polish({ ctx: fakeCtx({ prepared }), sessionId: 's-1', text: '@ux-designer 使用技能设计一个现代化图标' })
	assert.equal(prepared.length, 2, '第一次漏占位符要重试一次')
	assert.equal(result.enhanced, '@ux-designer 使用技能设计一个现代化图标', '第二次必须原样还原，不能补到开头')
	assert.equal(result.checks.ok, true)
})

test('服务：重试后仍漏受保护片段 ⇒ 拒绝结果，不静默丢失', async () => {
	const service = createPolishService({ importLlm: async () => fakeLlmModule('看这里') })
	await assert.rejects(
		() => service.polish({ ctx: fakeCtx(), sessionId: 's-1', text: '看 `npm run verify`' }),
		(error) => error?.code === 'POLISH_LOST_SEGMENT',
	)
})

/* ── 提示词：逐字对齐 WorkBuddy Ur / Wr ─────────────────────────────── */

test('提示词：Ur 逐字（TASK / ANALYSIS / CONSTRAINTS / FORMAT / Examples，无 NEGATIVE 分区）', () => {
	const prompt = buildSystemPrompt()
	assert.ok(prompt.startsWith(ENHANCE_SYSTEM_PROMPT), 'buildSystemPrompt 必须以 Ur 逐字开头')
	assert.ok(prompt.includes('FINAL SENTENCE RULE'), 'buildSystemPrompt 必须含结尾句规则')
	for (const section of ['TASK:', 'ANALYSIS PROCESS:', 'IMPORTANT CONSTRAINTS:', 'FORMAT:', 'Example:']) {
		assert.ok(prompt.includes(section), '缺段：' + section)
	}
	assert.ok(!prompt.includes('[NEGATIVE RULES]'), '真实 Ur 没有 NEGATIVE RULES 分区')
	assert.ok(!prompt.includes('PLUGIN RULE'), '不得夹带本插件自有规则')
	assert.ok(prompt.includes('Language matching is the highest priority'), '语言一致最高优先级')
	assert.ok(prompt.includes('around 800 characters'), '~800 字符目标由 Ur 给出')
	assert.ok(prompt.includes('Do NOT answer questions'), '不回答原问题')
	assert.ok(prompt.includes('focus on WHAT'), '只描述 WHAT、不解释 HOW')
	assert.ok(prompt.includes('Do NOT suggest specific technologies'), '不主动指定技术栈')
	assert.ok(prompt.includes('A website for my dog') && prompt.includes('genie router'), '两组 few-shot 都在')
	assert.ok(!prompt.includes('project-context') && !prompt.includes('<draft>'), 'system 侧不得有上下文标签')
})

test('提示词：ENHANCE_TAIL_RULE 只追加结尾句规则，Ur/Wr 模板逐字不变（v22）', () => {
	assert.equal(buildSystemPrompt(), ENHANCE_SYSTEM_PROMPT + ENHANCE_TAIL_RULE, 'system = Ur + 追加规则')
	assert.ok(buildSystemPrompt().startsWith(ENHANCE_SYSTEM_PROMPT), 'Ur 原样在前')
	assert.ok(ENHANCE_TAIL_RULE.includes('FINAL SENTENCE RULE'), '规则段名在')
	assert.ok(ENHANCE_TAIL_RULE.includes('End with the last substantive, actionable requirement'), '只掐结尾一句')
	assert.ok(!ENHANCE_SYSTEM_PROMPT.includes('FINAL SENTENCE RULE'), 'Ur 常量本身逐字不变')
	assert.ok(!ENHANCE_USER_TEMPLATE.includes('FINAL SENTENCE RULE'), 'Wr 模板不变（规则只进 system）')
})

test('提示词：Wr 逐字（USER INPUT {input} / 语言一致 6 条 / ENHANCEMENT REQUIREMENTS / BAD-GOOD）', () => {
	const tpl = ENHANCE_USER_TEMPLATE
	assert.ok(tpl.includes('{input}'), 'user 模板必须有 {input} 占位')
	assert.ok(tpl.includes('CRITICAL PRIORITY - LANGUAGE CONSISTENCY'), 'user 侧二次强调语言一致')
	assert.ok(tpl.includes('ENHANCEMENT REQUIREMENTS'), 'user 侧增强要求')
	assert.ok(tpl.includes('BAD OUTPUT EXAMPLE') && tpl.includes('GOOD OUTPUT EXAMPLE'), 'BAD/GOOD 输出示例')
	assert.ok(tpl.includes('markdown fences'), '要求不输出 markdown 围栏')
	assert.ok(!tpl.includes('project-context'), 'user 侧不得注入项目上下文')
	const rendered = renderUserPrompt('写个贪吃蛇')
	assert.ok(rendered.includes('写个贪吃蛇'), '草稿替换进 {input}')
	assert.ok(!rendered.includes('{input}'), '{input} 已替换')
	assert.ok(rendered.startsWith('You are a prompt enhancement assistant'), '前缀保持 Wr 原文')
	// 函数式 replace：草稿里的 $& 不能被当成替换语法解释（字符串 replace 会把它换成 {input}）。
	assert.ok(renderUserPrompt('$&').includes('$&'), '$ 模式不被解释')
})

test('输出清洗：逐字对齐 stripWrappingQuotes —— 只剥首尾引号字符，不动围栏 / 前缀', () => {
	assert.equal(cleanEnhancedText('  请实现 A。  '), '请实现 A。')
	assert.equal(cleanEnhancedText('"请实现 A。"'), '请实现 A。', '成对直双引号')
	assert.equal(cleanEnhancedText('“请实现 A。”'), '请实现 A。', '成对弯引号')
	// 真实实现首尾各自独立剥、不要求成对。
	assert.equal(cleanEnhancedText('"请实现 A。'), '请实现 A。', '单边开头引号也剥')
	assert.equal(cleanEnhancedText('请实现 A。"'), '请实现 A。', '单边结尾引号也剥')
	// 不碰代码围栏、不碰前缀、不剥直角引号（这些都不是 WorkBuddy 的清洗逻辑）。
	assert.equal(cleanEnhancedText('```text\n请实现 A。\n```'), '```text\n请实现 A。\n```', '代码围栏保持原样')
	assert.equal(cleanEnhancedText('Enhanced prompt: 请实现 A。'), 'Enhanced prompt: 请实现 A。', '前缀保持原样')
	assert.equal(cleanEnhancedText('「请实现 A。」'), '「请实现 A。」', '直角引号不剥')
	assert.equal(cleanEnhancedText('请保留 `code` 与 12 个数字。'), '请保留 `code` 与 12 个数字。', '正文里的引号 / 数字不许动')
})

test('近空判断：只有标签 / 标点 / 数字的草稿算空；短但具体的草稿放行', () => {
	assert.equal(effectiveDraftContentOf('英文需求：'), '')
	assert.equal(effectiveDraftContentOf('带引用'), '')
	assert.equal(effectiveDraftContentOf('3、英文需求：'), '')
	assert.equal(effectiveDraftContentOf('？？？'), '')
	assert.equal(effectiveDraftContentOf('123'), '')
	assert.equal(effectiveDraftContentOf('写个贪吃蛇'), '写个贪吃蛇', '短但具体，不许误杀')
	assert.equal(effectiveDraftContentOf('英文需求：make it faster'), 'makeitfaster')
})

test('语言 / 泄漏发现：中文进英文出、英文进中文出、占位符与上下文编号都要报', () => {
	assert.ok(languageFindingsOf('英文需求：', 'A long English request with many words and one 待确认: tail. ' + 'x '.repeat(300)).some((line) => line.includes('语言不一致')))
	assert.ok(languageFindingsOf('请把按钮改快一点', 'Make the button faster.').some((line) => line.includes('语言不一致')))
	assert.deepEqual(languageFindingsOf('把按钮改快一点', '请把按钮改快一点，并补上验收口径。'), [], '中文进中文出不报')
	assert.deepEqual(languageFindingsOf('make it faster', 'Make it faster and add a test.'), [], '英文进英文出不报')
	assert.ok(leakFindingsOf({ original: '把结果给我', polished: '结果见 [[P0]]。' }).some((line) => line.includes('占位符')))
	assert.ok(leakFindingsOf({ original: '带引用', polished: '原样保留 @qa 占位符。' }).some((line) => line.includes('保护规则')))
	assert.ok(leakFindingsOf({ original: '改一下', polished: '请处理 task-19 的收尾。' }).some((line) => line.includes('task-19')))
	assert.deepEqual(leakFindingsOf({ original: '看 task-19', polished: '请处理 task-19 的收尾。' }), [], '输入里本来就有的编号不算泄漏')
})

test('结尾剥离：A 形态 ⇒ 只删末句、前缀完整（v22）', () => {
	const prefix = '请优化插件的润色功能：当前结果无法准确表达原始意图，请在保留原意的前提下提升准确性、清晰度和自然度。'
	const tail = '请明确润色的处理范围、约束条件与预期效果，并说明如何验证润色后的内容与用户意图保持一致。'
	const result = stripTrailingMetaAskOf({ original: '请优化插件的润色功能。', polished: prefix + tail })
	assert.equal(result.text, prefix, '前缀逐字保留')
	assert.equal(result.removed, tail, '只删结尾那一句')
})

test('结尾剥离：短前缀 + 长尾巴也剥（比例不设门槛；2026-12-10 人反馈 A 的尾巴就该删）', () => {
	const result = stripTrailingMetaAskOf({ original: '把按钮改蓝', polished: '请把按钮改成蓝色。请明确范围与验收标准。' })
	assert.equal(result.text, '请把按钮改成蓝色。')
	assert.equal(result.removed, '请明确范围与验收标准。')
})

test('单句子句剥离（v23）：B 形态只删最后子句、剩余以「。」收尾', () => {
	const polished = '请修改当前面板：说明要调整的具体方面（如布局、样式、交互、文案或数据展示），列出需要保留的部分和期望达到的效果，并给出改动后应满足的验收标准。'
	const result = stripTrailingMetaAskOf({ original: '把那个面板改一下', polished })
	assert.equal(result.text, '请修改当前面板：说明要调整的具体方面（如布局、样式、交互、文案或数据展示），列出需要保留的部分和期望达到的效果。')
	assert.equal(result.removed, '并给出改动后应满足的验收标准。')
})

test('单句子句剥离（v23）：最后子句是正常要求 / 带引号 / 原文同一句 / 多句输出都不误剥', () => {
	const normal = stripTrailingMetaAskOf({ original: '把面板改一下', polished: '请修改当前面板，保持按钮尺寸、位置和文案不变。' })
	assert.equal(normal.text, '请修改当前面板，保持按钮尺寸、位置和文案不变。')
	assert.equal(normal.removed, '')

	const quoted = stripTrailingMetaAskOf({ original: '把面板改一下', polished: '请修改当前面板，并明确「范围与验收标准」。' })
	assert.equal(quoted.removed, '', '末子句含引号不剥')

	const bForm = '请修改当前面板：说明要调整的具体方面（如布局、样式、交互、文案或数据展示），列出需要保留的部分和期望达到的效果，并给出改动后应满足的验收标准。'
	const grounded = stripTrailingMetaAskOf({ original: bForm, polished: bForm })
	assert.equal(grounded.removed, '', '原文自己写了同形状子句 ⇒ 不剥')

	// 多句输出仍走原路径：只删最后一句。
	const prefix = '请优化插件的润色功能：当前结果无法准确表达原始意图，请在保留原意的前提下提升准确性、清晰度和自然度。'
	const tail = '请明确润色的处理范围、约束条件与预期效果，并说明如何验证润色后的内容与用户意图保持一致。'
	const multi = stripTrailingMetaAskOf({ original: '请优化插件的润色功能。', polished: prefix + tail })
	assert.equal(multi.text, prefix)
	assert.equal(multi.removed, tail)
})

test('结尾剥离：无此类末句 / 末句带引号 / 原文有同形状句 / 只有这一句 ⇒ 都不剥（v22）', () => {
	const noTail = stripTrailingMetaAskOf({ original: '把面板改一下', polished: '导出按钮加载时显示骨架屏，其它交互保持不变。' })
	assert.equal(noTail.text, '导出按钮加载时显示骨架屏，其它交互保持不变。')
	assert.equal(noTail.removed, '')

	const quoted = stripTrailingMetaAskOf({ original: '把面板改一下', polished: '请把按钮改成蓝色。请明确「范围与验收标准」。' })
	assert.equal(quoted.removed, '', '末句含引号不剥')

	const grounded = stripTrailingMetaAskOf({
		original: '请优化润色功能。请明确润色的处理范围、约束条件与预期效果，并说明如何验证。',
		polished: '请优化润色功能。请明确润色的处理范围、约束条件与预期效果，并说明如何验证。',
	})
	assert.equal(grounded.removed, '', '原文自己写了同形状句 ⇒ 不剥')

	const onlyTail = stripTrailingMetaAskOf({ original: '把面板改一下', polished: '请明确范围与验收标准。' })
	assert.equal(onlyTail.text, '请明确范围与验收标准。')
	assert.equal(onlyTail.removed, '', '只剩这一句 ⇒ 不为空而剥')
})

/* ── 会话夹具：`fakeCtx` 取路由用 ──────────────────────────────────── */

/** 假会话：只给 requestHeader（`sessionRouteOf` 取 provider / model 用）。 */
function fakeSession() {
	return {
		requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash' } }),
	}
}

/* ── 路由解析 ──────────────────────────────────────────────────────── */

test('会话路由：从会话的 requestHeader 里取 provider / model；取不到返回 null', async () => {
	const ctx = { get: () => ({ get: () => ({ requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash' } }) }) }) }
	assert.deepEqual(await sessionRouteOf(ctx, 's-1'), { provider: 'deepseek-account', model: 'deepseek-flash' })
	assert.equal(await sessionRouteOf(ctx, ''), null)
	assert.equal(await sessionRouteOf({ get: () => undefined }, 's-1'), null)
})

test('会话路由：0.3.0 宿主只有 getProjections（没有 snapshot）也能取到会话选择', async () => {
	const ctx = {
		get: (name) => {
			if (name === 'sessions') return { get: () => ({ requestHeader: () => ({ config: { provider: 'fallback', model: 'x' } }) }) }
			if (name === 'sessionProjections') return { getProjections: (session, keys) => ({ asOfSeq: 1, values: keys.includes('modelSelection') ? { modelSelection: { lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash' } } } : {} }) }
			return undefined
		},
	}
	assert.deepEqual(await sessionRouteOf(ctx, 's-1'), { provider: 'deepseek-account', model: 'deepseek-flash' }, 'getProjections 是 0.3.0 的正门')
})

test('配置：config.polish 只认成对非空的 provider / model', () => {
	assert.deepEqual(polishRouteConfigOf({ polish: { provider: 'deepseek-account', model: 'deepseek-flash' } }), { provider: 'deepseek-account', model: 'deepseek-flash' })
	assert.deepEqual(polishRouteConfigOf({ polish: { provider: ' deepseek-account ', model: ' deepseek-flash ' } }), { provider: 'deepseek-account', model: 'deepseek-flash' })
	assert.equal(polishRouteConfigOf(null), null)
	assert.equal(polishRouteConfigOf({}), null)
	assert.equal(polishRouteConfigOf({ polish: { provider: 'deepseek-account' } }), null)
	assert.equal(polishRouteConfigOf({ polish: { provider: ' ', model: 'deepseek-flash' } }), null)
	assert.equal(polishRouteConfigOf({ polish: 'deepseek-account' }), null)
	assert.equal(polishRouteConfigOf({ polish: [] }), null)
	assert.equal(polishRouteConfigOf({ polish: { provider: 1, model: 2 } }), null)
	assert.equal(polishRouteConfigOf('deepseek-account'), null)
})

test('服务：配置了 polish 路由 ⇒ 直接用它，不去碰 CLI 会话路由', async () => {
	const calls = []
	const ctx = {
		get: (name) => {
			if (name === 'sessions') return { get: () => ({ requestHeader: () => ({ config: { provider: 'cli-codebuddy', model: 'hy4flash' } }) }) }
			if (name === 'llm') {
				return {
					prepareCall: async (config) => ({
						config,
						stream: async function* () {
							calls.push(config.provider + '/' + config.model)
							yield { type: 'chunk' }
						},
					}),
				}
			}
			return undefined
		},
	}
	const service = createPolishService({ importLlm: async () => fakeLlmModule('把按钮改快一点，并补上说明。'), routeOf: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) })
	const result = await service.polish({ ctx, sessionId: 's-cfg', text: '把按钮改快一点' })
	assert.deepEqual(calls, ['deepseek-account/deepseek-flash'], '配置路由直接命中：一次调用，不先试 CLI')
	assert.deepEqual(result.route, { provider: 'deepseek-account', model: 'deepseek-flash' })
})

test('服务：配置的路由不可用 ⇒ 回落会话路由，不报错', async () => {
	const calls = []
	const ctx = {
		get: (name) => {
			if (name === 'sessions') return { get: () => ({ requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash' } }) }) }
			if (name === 'llm') {
				return {
					resolveCallConfig: async ({ provider }) => {
						if (provider === 'gone-provider') throw new Error('unknown provider')
					},
					prepareCall: async (config) => ({
						config,
						stream: async function* () {
							calls.push(config.provider + '/' + config.model)
							yield { type: 'chunk' }
						},
					}),
				}
			}
			return undefined
		},
	}
	const service = createPolishService({ importLlm: async () => fakeLlmModule('把按钮改快一点，并补上说明。'), routeOf: () => ({ provider: 'gone-provider', model: 'gone-model' }) })
	const result = await service.polish({ ctx, sessionId: 's-cfg-gone', text: '把按钮改快一点' })
	assert.deepEqual(calls, ['deepseek-account/deepseek-flash'], '配置路由校验不过 ⇒ 回落会话路由')
	assert.deepEqual(result.route, { provider: 'deepseek-account', model: 'deepseek-flash' })
})

test('服务：请求体显式路由优先于配置', async () => {
	const calls = []
	const ctx = {
		get: (name) => {
			if (name === 'sessions') return { get: () => ({ requestHeader: () => ({ config: { provider: 'cli-codebuddy', model: 'hy4flash' } }) }) }
			if (name === 'llm') {
				return {
					prepareCall: async (config) => ({
						config,
						stream: async function* () {
							calls.push(config.provider + '/' + config.model)
							yield { type: 'chunk' }
						},
					}),
				}
			}
			return undefined
		},
	}
	const service = createPolishService({ importLlm: async () => fakeLlmModule('把按钮改快一点，并补上说明。'), routeOf: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) })
	const result = await service.polish({ ctx, sessionId: 's-cfg-explicit', text: '把按钮改快一点', provider: 'x-provider', model: 'x-model' })
	assert.deepEqual(calls, ['x-provider/x-model'], '显式路由优先')
	assert.deepEqual(result.route, { provider: 'x-provider', model: 'x-model' })
})

test('服务：配置路由不可用只告警一次，且告警不带 resolve 错误原文', async () => {
	const warnings = []
	const original = console.warn
	console.warn = (...args) => { warnings.push(args.join(' ')) }
	try {
		const ctx = {
			get: (name) => {
				if (name === 'sessions') return { get: () => ({ requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash' } }) }) }
				if (name === 'llm') {
					return {
						resolveCallConfig: async ({ provider }) => {
							if (provider === 'gone-provider') throw new Error('secret=abc')
						},
						prepareCall: async (config) => ({
							config,
							stream: async function* () {
								yield { type: 'chunk' }
							},
						}),
					}
				}
				return undefined
			},
		}
		const service = createPolishService({ importLlm: async () => fakeLlmModule('把按钮改快一点，并补上说明。'), routeOf: () => ({ provider: 'gone-provider', model: 'gone-model' }) })
		await service.polish({ ctx, sessionId: 's-warn-1', text: '把按钮改快一点' })
		await service.polish({ ctx, sessionId: 's-warn-2', text: '把按钮改快一点，再加一点' })
		assert.equal(warnings.filter((line) => line.includes('config.polish')).length, 1, '同一进程只告警一次')
		assert.ok(warnings.every((line) => !line.includes('secret=abc')), '告警里不能带 resolve 错误原文')
	} finally {
		console.warn = original
	}
})

test('宿主装配：apply 把 config.polish 写进 polishSettings（trim；再 apply 无配置即清空）', async () => {
	const host = await import('../lib/board-view.host.js')
	const bare = {
		get: () => undefined,
		effect: () => () => {},
		inject: () => () => {},
		on: () => () => {},
		logger: { warn() {}, info() {} },
	}
	const ctx = new Proxy(bare, { get: (target, key) => Reflect.get(target, key) })
	host.apply(ctx, { polish: { provider: ' deepseek-account ', model: ' deepseek-flash ' } })
	assert.deepEqual(host.polishSettings.route, { provider: 'deepseek-account', model: 'deepseek-flash' }, 'apply 要把 config.polish trim 后写进润色服务读的那一格')
	host.apply(ctx, {})
	assert.equal(host.polishSettings.route, null, '再 apply 一份没配的 config ⇒ 清空（热重载取消配置要真清）')
})

/* ── 服务：假上下文 + 假 LLM 走完整链路 ────────────────────────────── */

/** 假 LLM 模块：增强结果由测试给定。 */
function fakeLlmModule(reply) {
	return {
		createUserMessage: (input) => ({ role: 'user', content: input.content, source: input.source }),
		BlockAssembler: class {
			push() {}
			blocks() {
				return [{ type: 'text', text: reply }]
			}
		},
	}
}

/** 假 ctx：sessions（路由 + 最近对话）与 llm（假 prepareCall/stream；`chunks` 可注入流块）。 */
function fakeCtx({ route = { provider: 'deepseek-account', model: 'deepseek-flash' }, chunks = [{ type: 'chunk' }], prepared = null, onStream = null } = {}) {
	return {
		get: (name) => {
			if (name === 'sessions') return route === null ? undefined : { get: () => fakeSession() }
			if (name === 'llm') {
				return {
					prepareCall: async (config) => {
						if (Array.isArray(prepared)) prepared.push(config)
						return {
							config,
							stream: async function* (options) {
								if (typeof onStream === 'function') onStream(options)
								for (const chunk of chunks) yield chunk
							},
						}
					},
				}
			}
			return undefined
		},
	}
}

/**
 * 路由兜底夹具：初始路由 cli-bridge 抛 UNSUPPORTED_OPTION（模拟 CLI 桥），兜底路由 deepseek-account 正常。
 * `failure` 可替换为普通上游失败；`failFallback` 让兜底路由也失败；`includeAgents` 控制 Agent 当前/账号默认候选。
 * @returns {{ ctx: object, calls: string[] }} 假 ctx 与调用记录（provider/model）。
 */
function auxFallbackCtx({
	failure = { code: 'UNSUPPORTED_OPTION', message: 'CLI 会话不支持辅助模型请求（team-ops-enhance）' },
	failFallback = false,
	includeAgents = true,
	reply = '把按钮改快一点，并补上说明。',
} = {}) {
	const calls = []
	let currentProvider = ''
	let currentFails = false
	const module = {
		createUserMessage: (input) => ({ role: 'user', content: input.content, source: input.source }),
		BlockAssembler: class {
			push() {}
			blocks() {
				if (currentProvider !== 'deepseek-account' || currentFails) return []
				return [{ type: 'text', text: reply }]
			}
		},
	}
	const ctx = {
		get: (name) => {
			if (name === 'agents') return includeAgents ? { get: () => ({ model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) } }) } : undefined
			if (name === 'sessions') return { get: () => fakeSession() }
			if (name === 'agentDefaultModel') return includeAgents ? { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) } : undefined
			if (name === 'llm') {
				return {
					prepareCall: async (config) => ({
						config,
						stream: async function* () {
							calls.push(config.provider + '/' + config.model)
							currentProvider = config.provider
							currentFails = config.provider === 'cli-bridge' || failFallback
							if (currentFails) {
								yield { type: 'finish', reason: { kind: 'error', failure } }
							} else {
								yield { type: 'chunk' }
							}
						},
					}),
				}
			}
			return undefined
		},
	}
	return { ctx, calls, module }
}

test('服务：模型路由兜底 —— CLI 桥不支持辅助调用 ⇒ 换候选路由，route 正确、只多一次调用', async () => {
	const { ctx, calls, module } = auxFallbackCtx()
	const service = createPolishService({ importLlm: async () => module })
	const result = await service.polish({ ctx, sessionId: 's-aux', text: '把按钮改快一点', provider: 'cli-bridge', model: 'm-cli' })
	assert.deepEqual(calls, ['cli-bridge/m-cli', 'deepseek-account/deepseek-flash'], '失败一次后只多一次成功调用')
	assert.deepEqual(result.route, { provider: 'deepseek-account', model: 'deepseek-flash' }, 'route 如实回兜底路由')
	assert.equal(result.enhanced, '把按钮改快一点，并补上说明。')
	assert.equal(result.cached, false)
})

test('服务：模型路由兜底 —— 所有候选都失败 ⇒ POLISH_NO_AUX_ROUTE', async () => {
	const { ctx, calls, module } = auxFallbackCtx({ failFallback: true })
	const service = createPolishService({ importLlm: async () => module })
	await assert.rejects(
		() => service.polish({ ctx, sessionId: 's-aux-none', text: '把按钮改快一点', provider: 'cli-bridge', model: 'm-cli' }),
		(error) => error.code === 'POLISH_NO_AUX_ROUTE' && error.message.includes('非 CLI'),
	)
	assert.deepEqual(calls, ['cli-bridge/m-cli', 'deepseek-account/deepseek-flash'], '候选各试一次后放弃')
})

test('服务：结尾尾巴在占位符校验后、findings 前被剥离（v22）', async () => {
	const prefix = '请优化插件的润色功能：当前结果无法准确表达原始意图，请在保留原意的前提下提升准确性、清晰度和自然度。'
	const tail = '请明确润色的处理范围、约束条件与预期效果，并说明如何验证润色后的内容与用户意图保持一致。'
	const service = createPolishService({ importLlm: async () => fakeLlmModule(prefix + tail) })
	const result = await service.polish({ ctx: fakeCtx(), sessionId: 's-tail', text: '请优化插件的润色功能。' })
	assert.equal(result.enhanced, prefix, '前缀完整、尾巴消失')
	assert.equal(result.checks.ok, false, JSON.stringify(result.checks.findings))
	assert.ok(result.checks.findings.some((line) => line.includes('已删除结尾的空泛要求')), JSON.stringify(result.checks.findings))
})

test('服务：模型路由兜底 —— 普通上游失败不触发兜底，仍 POLISH_UPSTREAM', async () => {
	const { ctx, calls, module } = auxFallbackCtx({ failure: { code: 'UPSTREAM_REJECTED', message: '上游拒绝了这次请求' } })
	const service = createPolishService({ importLlm: async () => module })
	await assert.rejects(
		() => service.polish({ ctx, sessionId: 's-aux-upstream', text: '把按钮改快一点', provider: 'cli-bridge', model: 'm-cli' }),
		(error) => error.code === 'POLISH_UPSTREAM' && error.message.includes('上游拒绝了这次请求'),
	)
	assert.deepEqual(calls, ['cli-bridge/m-cli'], '不触发路由兜底')
})

test('服务：system=Ur、user=Wr({input})；无项目上下文；调用带 temperature 0.7', async () => {
	const prepared = []
	let system = ''
	let userText = ''
	const service = createPolishService({ importLlm: async () => fakeLlmModule('请实现 A。') })
	await service.polish({
		ctx: fakeCtx({ prepared, onStream: (options) => { userText = options.messages[0].content[0].text; system = options.system } }),
		sessionId: 's-1',
		text: '原句',
	})
	assert.equal(prepared.length, 1, 'prepareCall 只调一次')
	assert.equal(prepared[0].temperature, POLISH_TEMPERATURE, 'temperature 0.7 传下去')
	assert.equal(typeof prepared[0].maxTokens, 'number', 'maxTokens 仍在')
	assert.equal(system, buildSystemPrompt(), 'system 是 Ur + 结尾句规则')
	assert.equal(userText, renderUserPrompt('原句'), 'user 逐字是 Wr 把草稿替换进 {input}')
	assert.ok(!userText.includes('<project-context>') && !userText.includes('<draft>'), 'A 层无项目上下文标签')
	assert.ok(!userText.includes('版本：') && !userText.includes('【项目】'), '不再注入任何项目事实')
})

test('服务：增强结果超过 ~800 目标时在 checks 里提示（不阻断、不截断）；800 不报', async () => {
	const exact = createPolishService({ importLlm: async () => fakeLlmModule('请'.repeat(POLISH_TARGET_CHARS)) })
	const ok = await exact.polish({ ctx: fakeCtx(), sessionId: 's-1', text: '原句' })
	assert.equal(ok.enhanced.length, POLISH_TARGET_CHARS)
	assert.ok(!ok.checks.findings.some((line) => line.includes('超过')), '800 整不报：' + JSON.stringify(ok.checks.findings))

	const over = createPolishService({ importLlm: async () => fakeLlmModule('请'.repeat(POLISH_TARGET_CHARS + 1)) })
	const result = await over.polish({ ctx: fakeCtx(), sessionId: 's-1', text: '原句' })
	assert.ok(result.enhanced.length > POLISH_TARGET_CHARS)
	assert.ok(result.checks.findings.some((line) => line.includes('超过')), '801 要提示：' + JSON.stringify(result.checks.findings))
})

test('服务：返回 enhanced + checks（无 context）；@引用原样还原', async () => {
	const reply = '请基于当前进展继续推进 [[P0]] 的增强：补上验收口径与产出形式。'
	const service = createPolishService({ importLlm: async () => fakeLlmModule(reply) })
	const result = await service.polish({ ctx: fakeCtx(), sessionId: 's-1', text: '下一步做什么？@architect' })
	assert.equal(result.enhanced, '请基于当前进展继续推进 @architect 的增强：补上验收口径与产出形式。', '占位符逐字还原')
	assert.equal(result.context, undefined, 'A 层无上下文：不再回执 context')
	assert.equal(result.checks.ok, true, '检查通过：' + JSON.stringify(result.checks.findings))
	assert.deepEqual(result.route, { provider: 'deepseek-account', model: 'deepseek-flash' })
	assert.equal(result.cached, false)
})

test('服务：缓存（同输入 + 同路由）与 refresh 绕过', async () => {
	const reply = '增强后的请求。'
	let calls = 0
	const service = createPolishService({
		importLlm: async () => {
			calls += 1
			return fakeLlmModule(reply)
		},
	})
	const first = await service.polish({ ctx: fakeCtx(), sessionId: 's-1', text: '下一步做什么？' })
	const cached = await service.polish({ ctx: fakeCtx(), sessionId: 's-1', text: '下一步做什么？' })
	const refreshed = await service.polish({ ctx: fakeCtx(), sessionId: 's-1', text: '下一步做什么？', refresh: true })
	assert.equal(first.cached, false)
	assert.equal(cached.cached, true, '同输入 + 同路由命中缓存')
	assert.equal(refreshed.cached, false, 'refresh:true 跳过缓存')
	assert.equal(calls, 2, '第一次 + refresh 各调一次模型')
})

test('服务：没有路由 / 草稿超长 / 空草稿 / 标签草稿都抛带 code 的错误', async () => {
	const service = createPolishService({ importLlm: async () => fakeLlmModule('x') })
	await assert.rejects(() => service.polish({ ctx: fakeCtx({ route: null }), sessionId: 's-1', text: '原句' }), (error) => error.code === 'POLISH_NO_ROUTE')
	await assert.rejects(() => service.polish({ ctx: fakeCtx(), sessionId: 's-1', text: 'x'.repeat(POLISH_MAX_CHARS + 1) }), (error) => error.code === 'POLISH_TOO_LONG')
	await assert.rejects(() => service.polish({ ctx: fakeCtx(), sessionId: 's-1', text: '   ' }), (error) => error.code === 'POLISH_EMPTY')
	const prepared = []
	await assert.rejects(
		() => service.polish({ ctx: fakeCtx({ prepared }), sessionId: 's-1', text: '英文需求：' }),
		(error) => error.code === 'POLISH_TOO_VAGUE',
	)
	assert.equal(prepared.length, 0, '标签草稿不许调用模型')
})

test('服务：上游 finish/error 块透出原因（不再误报「模型没有返回内容」）', async () => {
	const service = createPolishService({ importLlm: async () => fakeLlmModule('') })
	const chunks = [{ type: 'finish', reason: { kind: 'error', failure: { message: '上游拒绝了这次请求', code: 'UPSTREAM_REJECTED' } } }]
	await assert.rejects(
		() => service.polish({ ctx: fakeCtx({ chunks }), sessionId: 's-1', text: '原句' }),
		(error) => error.code === 'POLISH_UPSTREAM' && error.message.includes('上游拒绝了这次请求'),
	)
})

test('零宽空格：对齐 WorkBuddy normalizeEnhanceText —— 入口清理 / 近空判定 / 服务端不调模型', async () => {
	assert.equal(stripZeroWidthOf('\u200B写个贪吃蛇\u200B'), '写个贪吃蛇')
	assert.equal(stripZeroWidthOf('\u200B\u200B'), '')
	assert.equal(effectiveDraftContentOf('\u200B\u200B'), '', '纯零宽草稿算空')
	assert.equal(effectiveDraftContentOf('\u200B？\u200B'), '', '零宽 + 标点也算空')
	assert.equal(effectiveDraftContentOf('\u200B写个贪吃蛇\u200B'), '写个贪吃蛇', '有内容不许误杀')
	const service = createPolishService({ importLlm: async () => fakeLlmModule('x') })
	const prepared = []
	await assert.rejects(
		() => service.polish({ ctx: fakeCtx({ prepared }), sessionId: 's-1', text: '\u200B\u200B' }),
		(error) => error.code === 'POLISH_EMPTY',
		'纯零宽草稿按空拒绝',
	)
	assert.equal(prepared.length, 0, '纯零宽草稿不许调用模型')
})

/* ── 端点 ──────────────────────────────────────────────────────────── */

/** 形状够 `readBody` / `writeJson` 用的假请求。 */
function fakeRequest(body, method = 'POST') {
	return {
		method,
		on(event, listener) {
			if (event === 'data') listener(Buffer.from(body))
			else if (event === 'end') listener()
			return this
		},
	}
}

/** 形状够 `writeJson` 用的假响应。 */
function fakeResponse() {
	return {
		statusCode: 0,
		body: '',
		writeHead(status) {
			this.statusCode = status
		},
		end(body) {
			this.body = body
		},
	}
}

/** 假 service：记录入参，返回契约字段。 */
function serviceWith(received, overrides = {}) {
	return {
		polish: async (args) => {
			received.push(args)
			return {
				enhanced: '增强后：' + args.text,
				checks: { ok: true, findings: [] },
				route: { provider: 'p', model: 'm' },
				elapsedMs: 1,
				cached: false,
				...overrides,
			}
		},
	}
}

test('端点：POST 成功返回 enhanced/checks；不透传 workspace；GET 405；坏 JSON 400；空草稿 400', async () => {
	const received = []
	const { handlePolish } = createPolishRoutes({ polish: serviceWith(received) })
	const res = fakeResponse()
	await handlePolish({}, fakeRequest(JSON.stringify({ session: 's-1', text: '下一步做什么？', workspace: '/w' })), res)
	assert.equal(res.statusCode, 200)
	const payload = JSON.parse(res.body)
	assert.equal(payload.ok, true)
	assert.equal(payload.enhanced, '增强后：下一步做什么？')
	assert.equal(received[0].sessionId, 's-1')
	assert.equal(received[0].text, '下一步做什么？')
	assert.equal(received[0].workspace, undefined, 'A 层无上下文：请求体里的 workspace 被忽略，不透传给服务')

	const wrongMethod = fakeResponse()
	await handlePolish({}, fakeRequest('{}', 'GET'), wrongMethod)
	assert.equal(wrongMethod.statusCode, 405)

	const badJson = fakeResponse()
	await handlePolish({}, fakeRequest('{oops'), badJson)
	assert.equal(badJson.statusCode, 400)

	const emptyText = fakeResponse()
	await handlePolish({}, fakeRequest(JSON.stringify({ session: 's-1', text: '  ' })), emptyText)
	assert.equal(emptyText.statusCode, 400)
})

test('端点：no-route 409 / timeout 504 / upstream 502 / 超大请求体 413', async () => {
	const thrower = (code) => ({
		polish: async () => {
			throw Object.assign(new Error('假失败'), { code })
		},
	})
	for (const [code, status, reason] of [
		['POLISH_NO_ROUTE', 409, 'no-route'],
		['POLISH_NO_AUX_ROUTE', 409, 'no-route'],
		['POLISH_TOO_VAGUE', 400, 'too-vague'],
		['POLISH_TIMEOUT', 504, 'timeout'],
		['POLISH_UPSTREAM', 502, 'upstream'],
		['SOMETHING_ELSE', 502, 'upstream'],
	]) {
		const res = fakeResponse()
		await createPolishRoutes({ polish: thrower(code) }).handlePolish({}, fakeRequest(JSON.stringify({ session: 's-1', text: '原句' })), res)
		assert.equal(res.statusCode, status, code + ' 要回 ' + status)
		assert.equal(JSON.parse(res.body).reason, reason)
	}
	const tooLarge = fakeResponse()
	const huge = JSON.stringify({ session: 's-1', text: 'x'.repeat(64 * 1024) })
	await createPolishRoutes({ polish: serviceWith([]) }).handlePolish({}, fakeRequest(huge), tooLarge)
	assert.equal(tooLarge.statusCode, 413)
})

test('端点：并发 1（同一会话第二次回 busy）与每分钟 6 次限流', async () => {
	let release = null
	const slowService = {
		polish: async () =>
			new Promise((resolve) => {
				release = () =>
					resolve({
						enhanced: 'x',
						checks: { ok: true, findings: [] },
						route: { provider: 'p', model: 'm' },
						elapsedMs: 1,
						cached: false,
					})
			}),
	}
	const { handlePolish } = createPolishRoutes({ polish: slowService })
	const first = handlePolish({}, fakeRequest(JSON.stringify({ session: 'busy-1', text: '原句' })), fakeResponse())
	await new Promise((resolve) => setTimeout(resolve, 5))
	const second = fakeResponse()
	await handlePolish({}, fakeRequest(JSON.stringify({ session: 'busy-1', text: '原句' })), second)
	assert.equal(second.statusCode, 409, '正在增强时再点回 409 busy')
	assert.equal(JSON.parse(second.body).reason, 'busy')
	release()
	await first

	const fast = createPolishRoutes({ polish: serviceWith([]) }).handlePolish
	let last = null
	for (let i = 0; i < 7; i += 1) {
		last = fakeResponse()
		await fast({}, fakeRequest(JSON.stringify({ session: 'rate-1', text: '第 ' + i + ' 次' })), last)
	}
	assert.equal(last.statusCode, 429, '第 7 次要被限流')
	assert.equal(JSON.parse(last.body).reason, 'rate-limited')
})

test('宿主路由表：/polish 已登记', async () => {
	const host = await import('../lib/board-view.host.js')
	const routes = host.routeTable()
	assert.ok(routes.has(host.POLISH_PATH), 'POLISH_PATH 要登记在 routeTable()')
	assert.equal(typeof routes.get(host.POLISH_PATH)[0], 'function', 'handler 是函数')
})
