/**
 * 输入框「提示词增强」的宿主半边（纯逻辑 + 模型调用）。
 *
 * A 层严格对齐 WorkBuddy `enhance-prompt` 子代理的真实实现
 * （`/Applications/WorkBuddy.app/Contents/Resources/app.asar` 里的 `handleEnhancePrompt`）：
 *   · system = `ENHANCE_SYSTEM_PROMPT`（Ur），user = `renderUserPrompt(草稿)`（Wr 的 `{input}` 替换）；
 *   · **无项目上下文**：A 层只改写「用户说什么」，上下文是 B 层的事；
 *   · 结果清洗只做 `stripWrappingQuotes`（trim + 首尾各剥一个引号字符），不碰围栏 / 前缀。
 * 两份模板逐字取自客户端原文，不再做「结构等价重写」。
 *
 * 保留的本插件自有增强（不在 WorkBuddy A 层逻辑内，均为非阻断的回执 / 护栏）：
 *   · 占位符保护（`@` 是结构化引用，对应 WorkBuddy 保留非文本 blocks 的精神）；
 *   · 数字 / 占位符 / 语言 / 泄漏的结果侧机械校验，只进 `checks.findings`；
 *   · 近空草稿前置拦截、4000 字上限、temperature 0.7、3 分钟结果缓存、会话模型路由。
 *
 * 依赖注入口：`createPolishService({ importLlm })` —— 生产动态 import DSH 的 LLM 包，自检注入假实现
 * （纯 node 测试因此不静态依赖 `@deepseek-ai/*`）。
 */

import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 一次增强允许的最大字符数（超过就拒：截断会丢意图）。 */
export const POLISH_MAX_CHARS = 4000
/** 端点读体上限。 */
export const POLISH_BODY_LIMIT = 32 * 1024
/** 一次模型调用的总超时（含首包）。 */
export const POLISH_TIMEOUT_MS = 20_000
/** 结果缓存窗口：3 分钟（同一草稿不重复花钱；A 层无上下文，结果只随草稿与路由变）。 */
export const POLISH_CACHE_TTL_MS = 3 * 60 * 1000
/** 结果侧长度提示线：约 800 字符（提示词里的 800 目标由 `Ur` 逐字给出，这里只用于回执）。 */
export const POLISH_TARGET_CHARS = 800
/** 本插件自有参数：temperature 0.7（WorkBuddy 真实实现未显式传 temperature）。 */
export const POLISH_TEMPERATURE = 0.7
/** 只有标签、没有具体内容的草稿（如「英文需求：」「带引用」）：不进模型。 */
export const POLISH_LABEL_WORDS = ['中文需求', '英文需求', '带引用', '需求', '示例', '测试', '英文', '中文']
const CACHE_MAX = 32

/**
 * 不可改写片段的识别顺序（先长后短：代码块先于行内代码，路径先于命令）。
 * 命中后整体换成 `[[P<n>]]` 占位符；提示词要求模型**逐字保留**占位符。
 */
const PROTECT_PATTERN = new RegExp(
	[
		'```[\\s\\S]*?```',
		'`[^`\\n]+`',
		'https?://[^\\s<>"\'）)\\]}]+',
		'[A-Za-z]:\\\\[^\\s]+',
		'(?:/[A-Za-z0-9_.-]+){2,}/?',
		'(?<![A-Za-z0-9])@[a-z][a-z0-9-]*',
		'(?<![A-Za-z0-9])/[a-z][a-z0-9-]*',
	].join('|'),
	'g',
)

/** 数字（含小数、千分位逗号、百分号）：机械校验的比对单位。 */
const NUMBER_PATTERN = /\d+(?:[.,]\d+)*%?/g

/**
 * 去掉零宽空格（ZWSP, U+200B）。
 * 对齐 WorkBuddy 客户端 `useEnhancePrompt` 的 `normalizeEnhanceText`（`gSe='\u200B'`）：输入框从网页 /
 * 富文本粘贴常带这个不可见字符，留着会让「看起来空」的草稿被判成有内容、白调一次模型，
 * 也会混进改写结果。只清 U+200B —— 参考实现没有扩大到 BOM / ZWJ，这里也不擅自扩大。
 * @param {unknown} text - 输入。
 * @returns {string} 去掉零宽空格后的文本。
 */
export function stripZeroWidthOf(text) {
	return String(text ?? '').replace(/\u200B/g, '')
}

/**
 * 把不可改写片段换成占位符。
 * @param {string} text - 原文。
 * @returns {{ masked: string, tokens: Array<{ id: string, text: string }> }} 占位后的正文与还原表。
 */
export function protectSegmentsOf(text) {
	const source = typeof text === 'string' ? text : ''
	const tokens = []
	const masked = source.replace(PROTECT_PATTERN, (match) => {
		const id = '[[P' + tokens.length + ']]'
		tokens.push({ id, text: match })
		return id
	})
	return { masked, tokens }
}

/**
 * 占位符是否**一个不差、顺序不变**地保留了。
 *
 * 只检查“有没有丢”不够：模型可能把 `[[P0]]` 挪到句尾、或重复一次；那已经不是原文位置。
 * 这里要求出现次数 = tokens 数，且第 i 个出现的 id 必须等于 tokens[i].id。
 * @param {string} text - 模型返回的正文（还原前）。
 * @param {Array<{ id: string }>} tokens - 还原表（顺序即原文顺序）。
 * @returns {boolean} 完整且顺序一致。
 */
export function protectedTagsIntactOf(text, tokens) {
	const found = String(text ?? '').match(/\[\[P\d+\]\]/g) ?? []
	const expected = Array.isArray(tokens) ? tokens : []
	if (found.length !== expected.length) return false
	for (let index = 0; index < expected.length; index += 1) {
		if (found[index] !== expected[index].id) return false
	}
	return true
}

/**
 * 把占位符还原成原文；返回还原结果与「模型弄丢的占位符」清单。
 * @param {string} text - 模型返回的正文（可能含占位符）。
 * @param {Array<{ id: string, text: string }>} tokens - `protectSegmentsOf` 给的还原表。
 * @returns {{ text: string, missing: string[] }} 还原后的文本与丢失的占位符 id。
 */
export function restoreProtected(text, tokens) {
	const source = typeof text === 'string' ? text : ''
	const missing = []
	let out = source
	for (const token of Array.isArray(tokens) ? tokens : []) {
		if (out.indexOf(token.id) === -1) missing.push(token.id)
		out = out.split(token.id).join(token.text)
	}
	return { text: out, missing }
}

/**
 * 结果里应当出现、但没有出现的数字（多重集比较：原文出现两次、结果只剩一次也算丢）。
 * @param {string} original - 原文（已还原）。
 * @param {string} polished - 增强结果（已还原）。
 * @returns {string[]} 缺失的数字清单。
 */
export function missingNumbersOf(original, polished) {
	const countOf = (value) => {
		const counts = new Map()
		for (const hit of String(value ?? '').match(NUMBER_PATTERN) ?? []) {
			counts.set(hit, (counts.get(hit) ?? 0) + 1)
		}
		return counts
	}
	const have = countOf(polished)
	const missing = []
	for (const [number, needed] of countOf(original)) {
		const got = have.get(number) ?? 0
		if (got < needed) missing.push(number)
	}
	return missing
}

/**
 * 机械校验：数字与占位符。
 *
 * 不再查「长度比例」：提示词增强本来就会显著变长（补全目标/范围/验收），按长度判可疑会误报。
 * @param {{ original: string, polished: string, missingTokens: string[] }} input - 原文 / 结果 / 丢失占位符。
 * @returns {string[]} 发现清单（空数组 = 通过）。
 */
export function mechanicalFindingsOf({ original, polished, missingTokens = [] }) {
	const findings = []
	if (missingTokens.length > 0) {
		findings.push(`增强结果漏掉了不可改写的片段（占位符 ${missingTokens.join('、')}）。`)
	}
	const missing = missingNumbersOf(original, polished)
	if (missing.length > 0) findings.push(`原文里的数字在增强结果里找不到：${missing.join('、')}。`)
	return findings
}

/**
 * 草稿里真正可改写的内容：去掉编号、标签词、空白、标点与数字后剩下的码点。
 * 只有标签（「英文需求：」「带引用」）或只有标点 / 数字的草稿返回空串。
 * @param {unknown} text - 草稿。
 * @returns {string} 有效内容。
 */
export function effectiveDraftContentOf(text) {
	let value = stripZeroWidthOf(text).trim()
	value = value.replace(/^\s*\d+\s*[、.．)）]\s*/u, '')
	const label = new RegExp(`^(?:${POLISH_LABEL_WORDS.join('|')})\s*[:：]?\s*$`, 'u')
	if (label.test(value)) return ''
	value = value.replace(new RegExp(`^(?:${POLISH_LABEL_WORDS.join('|')})\s*[:：]\s*`, 'u'), '')
	return value.replace(/[\s\p{P}\p{S}\d]/gu, '')
}

/** 统计 CJK 字符数。 */
function cjkCountOf(text) {
	return (String(text ?? '').match(/[\u4e00-\u9fff\u3400-\u4dbf]/gu) ?? []).length
}

/**
 * 语言一致检查（发现只回执，不阻断）。
 * @param {string} original - 用户草稿。
 * @param {string} polished - 增强结果。
 * @returns {string[]} 发现清单。
 */
export function languageFindingsOf(original, polished) {
	const inputCjk = cjkCountOf(original)
	const output = String(polished ?? '')
	const outputCjk = cjkCountOf(output)
	const outputChars = Array.from(output).length
	const findings = []
	if (inputCjk > 0 && outputChars > 0 && outputCjk / outputChars < 0.02) {
		findings.push(`输入是中文，结果几乎没有中文（CJK ${outputCjk}/${outputChars}）：疑似语言不一致。`)
	}
	if (inputCjk === 0 && outputCjk > 0) {
		findings.push(`输入不是中文，结果含 ${outputCjk} 个中文字符：疑似语言不一致。`)
	}
	return findings
}

/**
 * 内部机制泄漏 / 上下文编号越权检查（发现只回执，不阻断）。
 * @param {{ original?: string, polished?: string }} input - 原文与结果。
 * @returns {string[]} 发现清单。
 */
export function leakFindingsOf({ original = '', polished = '' } = {}) {
	const source = String(original ?? '')
	const output = String(polished ?? '')
	const findings = []
	if (/\[\[P\d+\]\]/.test(output)) findings.push('结果残留内部占位符（[[P...]]）。')
	for (const [pattern, message] of [
		[/占位符/g, '结果向用户解释了内部占位符机制。'],
		[/原样保留/g, '结果把内部保护规则写成了用户要求。'],
	]) {
		if (pattern.test(output) && !pattern.test(source)) findings.push(message)
	}
	const idPattern = /\btask-\d+\b|--[0-9a-f]{8}\b/gi
	const inputIds = new Set(source.match(idPattern) ?? [])
	const leaked = [...new Set(output.match(idPattern) ?? [])].filter((id) => !inputIds.has(id))
	if (leaked.length > 0) findings.push(`结果带入了用户没提的项目编号：${leaked.join('、')}（来自上下文 / 检查点）。`)
	return findings
}

/**
 * WorkBuddy `enhance-prompt` 子代理的 system prompt（`Ur`），逐字取自客户端 app.asar。
 * 结构：TASK / ANALYSIS PROCESS / IMPORTANT CONSTRAINTS / FORMAT / Examples；**没有**独立的
 * NEGATIVE RULES 分区，DO NOT 清单在 ANALYSIS PROCESS 内。
 */
export const ENHANCE_SYSTEM_PROMPT = `You are a Prompt Engineering Expert specializing in improving user prompts for a development code assistant. When given a prompt, analyze and enhance it to create a more effective version while maintaining its core purpose. The requests are being made to an AI assistant that specializes in writing code.

	TASK: When given a prompt, analyze and enhance it to create a more effective version while maintaining its core purpose. The requests are being made to an AI assistant that specializes in writing code.

	ANALYSIS PROCESS:

	Evaluate the original prompt:
	Identify the main objective
	Note any ambiguities or gaps
	Assess the clarity of instructions
	Check for missing context
	Apply these prompt engineering principles:
	Write clear, specific instructions
	Include necessary context
	Set explicit parameters and constraints
	Structure the output format
	Add relevant examples
	Match tone and complexity to the use case
	Remove redundant information
	Create the enhanced version:
	Maintain the original goal
	Incorporate identified improvements
	Ensure clarity and completeness
	Be realistic in the features to add
	Do NOT request guides/how-tos unless the user asks
	Do NOT ask for code snippets
	Do NOT suggest specific technologies unless mentioned in the user's prompt
	Do NOT explain HOW to do things, focus on WHAT
	Do NOT answer questions - expand/rewrite them to be more detailed
	IMPORTANT CONSTRAINTS:
	1. Language matching is the highest priority - You MUST strictly respond in the exact same language as the user's input. If the user writes in Chinese, respond in Chinese; if the user writes in English, respond in English; if the user uses another language, respond in that same language. Do not mix languages unless the user's input itself mixes languages.
	2. Keep the enhanced prompt concise - maximum length should be around 800 characters
	FORMAT: Provide only the enhanced prompt with no additional commentary.

	Example:
	"A website for my dog"

	Enhanced prompt:
	"Design a personalized Next.js website dedicated to showcasing my dog. Include sections such as a photo gallery, a biography detailing the dog's breed, age, and personality traits, and a blog for sharing stories or updates about your dog's adventures. Add a contact form for visitors to reach out with questions or comments. Ensure the website is visually appealing and easy to navigate, with a responsive design that works well on both desktop and mobile devices."

	Example:
	"Convert this to a friendly tone, maintain technical details but reduce bullets in favor of narrative. Remove any jargon like 'genie router'. Use canvas"

	Enhanced prompt:
	"Transform the provided content into a friendly narrative format while preserving all technical details. Minimize bullet points in favor of flowing prose. Eliminate any technical jargon such as 'genie router'. Incorporate the concept of using canvas elements naturally within the narrative structure to enhance the technical explanation."`

/**
 * WorkBuddy `enhance-prompt` 子代理的 user prompt 模板（`Wr`），逐字取自客户端 app.asar。
 * 用户输入替换 `{input}` 后作为 userPrompt 传入；它在用户侧把语言一致规则再强调一遍，
 * 并给出 4 组 EXAMPLES 与 BAD/GOOD 输出示例。
 */
export const ENHANCE_USER_TEMPLATE = `You are a prompt enhancement assistant. Improve the user prompt while preserving its intent and language.

    USER INPUT:
    {input}
    
    TASK:
    Rewrite the user input into a clearer, more specific prompt for the target AI assistant.

    CRITICAL PRIORITY - LANGUAGE CONSISTENCY:
    1. You MUST detect the language of the user input above and write the enhanced prompt in that same language.
    2. If the user writes in Chinese, the enhanced prompt MUST be entirely in Chinese.
    3. If the user writes in English, the enhanced prompt MUST be entirely in English.
    4. If the user writes in any other language, the enhanced prompt MUST use that exact same language.
    5. If the user mixes languages, keep a natural matching mix. Do not translate the user's intent into a single language.
    6. These language rules are behavior instructions only; never include language analysis or language labels in the output.
    
    ENHANCEMENT REQUIREMENTS:
    1. Return only the enhanced prompt text; do not add explanations, prefaces, markdown fences, labels, or analysis.
    2. Do not include language labels or meta notes such as "User input is in Chinese" or "Response must be in Chinese".
    3. Preserve the user's original intent, topic, constraints, and target output type. Do not answer the request.
    4. Always make a substantive enhancement when possible: clarify the task, scope, constraints, and expected output.
    5. If the original prompt is already clear, lightly polish it instead of returning it unchanged.
    6. Keep the enhanced prompt complete and concise. Do not end with an unfinished list, dangling conjunction, or trailing colon.
    7. Do not add unrelated requirements, unsupported facts, or unnecessary sections.

    EXAMPLES:
    User input (Chinese): "\u8BF7\u5E2E\u6211\u89E3\u91CA\u8FD9\u6BB5\u4EE3\u7801\u7684\u529F\u80FD"
    Enhanced prompt: "\u8BF7\u89E3\u91CA\u8FD9\u6BB5\u4EE3\u7801\u7684\u4E3B\u8981\u529F\u80FD\u3001\u6267\u884C\u6D41\u7A0B\u548C\u5173\u952E\u903B\u8F91\uFF0C\u5E76\u6307\u51FA\u53EF\u80FD\u9700\u8981\u6CE8\u610F\u7684\u8FB9\u754C\u60C5\u51B5\u3002"

    User input (English): "Please explain what this code does"
    Enhanced prompt: "Explain what this code does, including its main purpose, key control flow, and any important edge cases."

    User input (Mixed): "\u8FD9\u6BB5\u4EE3\u7801\u6709 bug\uFF0Ccan you help me fix it?"
    Enhanced prompt: "\u8BF7\u5206\u6790\u8FD9\u6BB5\u4EE3\u7801\u4E2D\u7684 bug\uFF0Cexplain the root cause, and provide a minimal fix with necessary verification steps."

    BAD OUTPUT EXAMPLE:
    User input is in Chinese \u2192 Response must be in Chinese.
    \u8BF7\u89E3\u91CA\u8FD9\u6BB5\u4EE3\u7801\u7684\u4E3B\u8981\u529F\u80FD

    GOOD OUTPUT EXAMPLE:
    \u8BF7\u89E3\u91CA\u8FD9\u6BB5\u4EE3\u7801\u7684\u4E3B\u8981\u529F\u80FD\u3001\u6267\u884C\u6D41\u7A0B\u548C\u5173\u952E\u903B\u8F91\uFF0C\u5E76\u6307\u51FA\u53EF\u80FD\u9700\u8981\u6CE8\u610F\u7684\u8FB9\u754C\u60C5\u51B5\u3002`

/**
 * 把用户草稿替换进 `Wr` 的 `{input}`（对齐客户端 `renderUserPrompt`）。
 * 用函数式 replace：草稿里若含 `$&` / `$'` 等替换模式，不会被当成替换语法解释。
 * @param {string} draft - 用户草稿（已做占位符保护）。
 * @returns {string} userPrompt。
 */
export function renderUserPrompt(draft) {
	return ENHANCE_USER_TEMPLATE.replace('{input}', () => String(draft ?? ''))
}

/**
 * 追加在 WorkBuddy `Ur` 之后的结尾句规则（v22）：保留 Ur/Wr 的扩写能力，只掐掉结尾那句
 * 「请明确范围 / 约束 / 如何验证」类元指令。**模板本身逐字不动**，规则单独追加。
 */
export const ENHANCE_TAIL_RULE = "\n\nFINAL SENTENCE RULE: Do not end the enhanced prompt with a sentence whose only purpose is to ask the reader or the author to clarify the scope, the constraints, the acceptance criteria, the expected effect or the verification method (for example \"请明确润色的处理范围、约束条件与预期效果，并说明如何验证…\"). End with the last substantive, actionable requirement."

/**
 * 系统提示词：WorkBuddy `Ur` 逐字 + 结尾句规则。
 * @returns {string} 系统提示词。
 */
export function buildSystemPrompt() {
	return ENHANCE_SYSTEM_PROMPT + ENHANCE_TAIL_RULE
}

/**
 * 第二次尝试的补充约束：占位符是**受保护片段的位置锚**，不是可改写内容。
 * 模型漏掉任何一个 → 不采用结果，重试一次；仍漏 → 拒绝（不把 @提及 / 路径 / 代码补到别处）。
 */
export const PROTECTED_PRESERVE_HINT =
	'\n\nCRITICAL: Every [[P<n>]] token is a protected span. Keep every token exactly as written, in the same position, count and order. Do not drop, merge, translate, move or rewrite any token.'

/**
 * 结果清洗：逐字对齐 WorkBuddy `stripWrappingQuotes` —— trim 后首尾各剥一个引号字符，
 * **不要求成对**（单边也剥）；不碰代码围栏、不去 `Enhanced prompt:` 前缀、不剥「」。
 * 引号集合与客户端原文一致（直引号 + 弯引号），不含直角引号。
 * @param {unknown} text - 模型原始输出。
 * @returns {string} 清洗后的正文。
 */
export function cleanEnhancedText(text) {
	return String(text ?? '').trim().replace(/^["'"\u201C\u201D\u2018\u2019]|["'"\u201C\u201D\u2018']$/g, '')
}

/** 一条模型选择是否形状可用（provider / model 都是非空字符串）。 */
function isSelectionOf(value) {
	return value !== null && value !== undefined && typeof value === 'object' && typeof value.provider === 'string' && value.provider !== '' && typeof value.model === 'string' && value.model !== ''
}

/** 两条选择是否**同一条路由**（provider + model；reasoningEffort 不参与路由是否变化的判定）。 */
function sameRouteOf(left, right) {
	return isSelectionOf(left) && isSelectionOf(right) && left.provider === right.provider && left.model === right.model
}

/**
 * 把一条候选选择过宿主的 `llm.resolveCallConfig` 校验（与宿主命令层同一条）。
 *
 * 读不到 `llm` / 没有 `resolveCallConfig` 时**放行**（离线自检 / 老宿主）：拿不到校验面就不假装校验过。
 * @param ctx - 宿主 ctx。
 * @param candidate - `{ provider, model }`。
 * @param source - 来源名（只进诊断，不进用户文案）。
 * @param failures - 收集失败原因（只列来源与原因，不打印凭据）。
 * @returns `{ provider, model } | null`。
 */
async function validateRouteOf(ctx, candidate, source, failures) {
	if (!isSelectionOf(candidate)) return null
	// `ctx.get('llm')` 在 Guard 未就绪时会抛：这里吞掉，按「读不到校验面」处理（放行），
	// 与下面「没有 resolveCallConfig 就不假装校验过」同一口径。
	let llm
	try {
		llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
	} catch {
		llm = undefined
	}
	if (llm !== null && llm !== undefined && typeof llm.resolveCallConfig === 'function') {
		try {
			await llm.resolveCallConfig({ provider: candidate.provider, model: candidate.model })
		} catch (error) {
			failures.push(source + '：' + (error !== null && error !== undefined && typeof error.message === 'string' ? error.message : '校验失败'))
			return null
		}
	}
	return { provider: candidate.provider, model: candidate.model }
}

/**
 * 读插件 config 里的显式润色路由：`polish: { provider, model }`（成对且非空才生效）。
 *
 * 用途：会话模型是 CLI 桥（或任何拒绝辅助调用的路由）时，让润色固定走一条可用路由，
 * 不必为了点润色去切会话模型。形状不对返回 null —— 调用方按「没配」处理，不猜。
 * @param config - 插件 config（cordis patch 里 `company-board` 条目的 `config`）。
 * @returns {{ provider: string, model: string } | null} 路由或 null。
 */
export function polishRouteConfigOf(config) {
	const value = config !== null && typeof config === 'object' && !Array.isArray(config) ? config.polish : undefined
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
	const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
	const model = typeof value.model === 'string' ? value.model.trim() : ''
	return provider !== '' && model !== '' ? { provider, model } : null
}

/**
 * 取当前会话的模型路由（`provider` / `model`）—— **四级兜底，顺序固定**（003 §1.15）：
 *
 *   ① 会话记录的选择：`sessionProjections.snapshot(session, ['modelSelection'])` 的
 *      `{ lastUsed, next }`；`next = pending ?? lastUsed`。`next` 与 `lastUsed` 不同 ⇒ 这是
 *      **还没发消息的显式选择（pending）**，校验失败就**直接报错、不降级**（否则会偷偷换模型骗人）；
 *      相同（含都为空）⇒ 只是"上次实际用的"，不可用才继续往下。
 *   ② `agents.get(id).model.current()`（记录的选择 ?? Agent options）；
 *   ③ `session.requestHeader().config`（上次请求；**历史**，排在当前选择之后）；
 *   ④ `ctx.agentDefaultModel.currentSelection()`（账号默认）；
 *   ⑤ 全取不到 ⇒ `null`（调用方抛 `POLISH_NO_ROUTE`）。
 *
 * 显式传入的 `provider`/`model`（请求体，成对才生效）优先于 ①；由 {@link polishRouteOf} 处理。
 * 每一级都过 `llm.resolveCallConfig`；第 ① 级的 pending 失败**不往下走**。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 会话 id。
 * @returns `Promise<{ provider: string, model: string } | null>`。
 */
export async function sessionRouteOf(ctx, sessionId) {
	if (typeof sessionId !== 'string' || sessionId === '') return null
	const failures = []
	const serviceOf = (name) => {
		try {
			return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
		} catch {
			return undefined
		}
	}
	const sessions = serviceOf('sessions')
	const session = sessions !== null && sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined

	// ① 会话记录的选择（输入框选模型会追加 model/selection，跟有没有发过消息无关 —— 这是修 bug 的那一级）。
	try {
		const projections = serviceOf('sessionProjections')
		// 0.3.0 起 `getProjections` 是正门（`snapshot` 已废弃、仅转发）；老宿主只有 `snapshot`。
		const projectionRead = projections !== null && projections !== undefined
			? (typeof projections.getProjections === 'function' ? projections.getProjections : typeof projections.snapshot === 'function' ? projections.snapshot : null)
			: null
		if (projectionRead !== null && session !== undefined) {
			const snapshot = projectionRead.call(projections, session, ['modelSelection'])
			const selection = snapshot !== null && snapshot !== undefined && snapshot.values !== null && snapshot.values !== undefined ? snapshot.values.modelSelection : undefined
			if (selection !== null && selection !== undefined && typeof selection === 'object') {
				const lastUsed = isSelectionOf(selection.lastUsed) ? selection.lastUsed : null
				const next = isSelectionOf(selection.next) ? selection.next : lastUsed
				const pending = next !== null && !sameRouteOf(next, lastUsed)
				if (pending) {
					// pending：人刚选了模型、还没发消息。**不可用就报错，不降级**。
					return await validateRouteOf(ctx, next, '会话选择（尚未发消息）', failures)
				}
				if (lastUsed !== null) {
					const route = await validateRouteOf(ctx, lastUsed, '会话上次使用的模型', failures)
					if (route !== null) return route
				}
			}
		}
	} catch (error) {
		failures.push('会话选择：' + (error !== null && error !== undefined && typeof error.message === 'string' ? error.message : '读取失败'))
	}

	// ② Agent 的当前选择（记录的选择 ?? Agent options；会把部署默认混进来，所以排在 ① 之后）。
	try {
		const agents = serviceOf('agents')
		const agent = agents !== null && agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
		const model = agent !== null && agent !== undefined && agent.model !== null && agent.model !== undefined ? agent.model : undefined
		const current = model !== null && model !== undefined && typeof model.current === 'function' ? model.current() : undefined
		if (isSelectionOf(current)) {
			const route = await validateRouteOf(ctx, current, 'Agent 当前模型', failures)
			if (route !== null) return route
		}
	} catch (error) {
		failures.push('Agent 当前模型：' + (error !== null && error !== undefined && typeof error.message === 'string' ? error.message : '读取失败'))
	}

	// ③ 上次请求用的路由（现状；发过消息才有）。
	try {
		const header = session !== null && session !== undefined && typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
		const config = header !== null && header !== undefined && typeof header === 'object' ? header.config : undefined
		if (config !== null && config !== undefined && typeof config === 'object') {
			const route = await validateRouteOf(ctx, { provider: config.provider, model: config.model }, '上次请求的模型', failures)
			if (route !== null) return route
		}
	} catch (error) {
		failures.push('上次请求的模型：' + (error !== null && error !== undefined && typeof error.message === 'string' ? error.message : '读取失败'))
	}

	// ④ 账号默认模型（什么都没有记录时）。
	try {
		const defaults = serviceOf('agentDefaultModel')
		const selection = defaults !== null && defaults !== undefined && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : undefined
		if (isSelectionOf(selection)) {
			const route = await validateRouteOf(ctx, selection, '账号默认模型', failures)
			if (route !== null) return route
		}
	} catch (error) {
		failures.push('账号默认模型：' + (error !== null && error !== undefined && typeof error.message === 'string' ? error.message : '读取失败'))
	}

	// ⑤ 全取不到：把来源与原因挂在错误上（诊断用；**不打印凭据**）。调用方只回固定文案。
	void failures
	return null
}

/**
 * 解析一次润色的模型路由：请求体显式 `provider`/`model`（**成对才生效**）优先于会话记录。
 *
 * 显式值校验失败 ⇒ 直接报错、不降级（与 pending 同一条纪律）。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 会话 id。
 * @param explicit - `{ provider?, model? }`（请求体）。
 * @returns `Promise<{ provider, model } | null>`。
 */
export async function polishRouteOf(ctx, sessionId, explicit) {
	const candidate = explicit !== null && explicit !== undefined && typeof explicit.provider === 'string' && explicit.provider !== '' && typeof explicit.model === 'string' && explicit.model !== ''
		? { provider: explicit.provider, model: explicit.model }
		: null
	if (candidate !== null) {
		const failures = []
		return validateRouteOf(ctx, candidate, '请求指定的模型', failures)
	}
	return sessionRouteOf(ctx, sessionId)
}

/** 输出 token 上限：增强会补内容，给足但封顶，防止长篇发挥。 */
function maxTokensOf(masked) {
	const estimate = Math.ceil(String(masked ?? '').length / 2) * 2
	return Math.max(512, Math.min(2048, estimate + 500))
}

/**
 * 上游失败是否表示「当前路由不支持辅助模型调用」（CLI 桥现场故障）。
 * 判据是 code 与消息同时成立：`UNSUPPORTED_OPTION` 对任何不支持的 GenerateOptions 字段都会抛，
 * 只看 code 会误兜底；消息只认 CLI 桥的「辅助模型请求 / CLI 会话 / CLI 桥」。
 * @param {any} failure - 上游失败对象。
 * @returns {boolean} 是否属于「不支持辅助调用」。
 */
function isAuxUnsupportedFailureOf(failure) {
	if (failure === null || typeof failure !== 'object') return false
	if (failure.code !== 'UNSUPPORTED_OPTION') return false
	return typeof failure.message === 'string' && /辅助模型请求|CLI 会话|CLI 桥/.test(failure.message)
}

/**
 * 辅助调用不可用时的候选路由（按顺序）：Agent 当前选择 → 上次请求的 config → 账号默认。
 * 排除已失败的 `provider + model`，每级都过 `llm.resolveCallConfig`；读不到 / 校验失败就跳过。
 * @param {object} ctx - 宿主 ctx。
 * @param {string} sessionId - 会话 id。
 * @param {{ provider: string, model: string }} failedRoute - 刚失败的路由。
 * @returns {Promise<Array<{ provider: string, model: string }>>} 候选路由。
 */
async function auxRouteCandidatesOf(ctx, sessionId, failedRoute) {
	const candidates = []
	const seen = new Set([failedRoute.provider + '\n' + failedRoute.model])
	const serviceOf = (name) => {
		try {
			return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
		} catch {
			return undefined
		}
	}
	const llm = serviceOf('llm')
	const add = async (candidate) => {
		if (!isSelectionOf(candidate)) return
		const key = candidate.provider + '\n' + candidate.model
		if (seen.has(key)) return
		seen.add(key)
		if (llm !== null && llm !== undefined && typeof llm.resolveCallConfig === 'function') {
			try {
				await llm.resolveCallConfig({ provider: candidate.provider, model: candidate.model })
			} catch {
				return
			}
		}
		candidates.push({ provider: candidate.provider, model: candidate.model })
	}
	let session
	try {
		const sessions = serviceOf('sessions')
		session = sessions !== null && sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
	} catch {
		session = undefined
	}
	// ① Agent 当前选择
	try {
		const agents = serviceOf('agents')
		const agent = agents !== null && agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
		const current = agent !== null && agent !== undefined && agent.model !== null && agent.model !== undefined && typeof agent.model.current === 'function' ? agent.model.current() : undefined
		await add(current)
	} catch {
		/* 读不到就跳下一级 */
	}
	// ② 上次请求的 config
	try {
		const header = session !== null && session !== undefined && typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
		const config = header !== null && header !== undefined && typeof header === 'object' ? header.config : undefined
		if (config !== null && config !== undefined && typeof config === 'object') await add({ provider: config.provider, model: config.model })
	} catch {
		/* 读不到就跳下一级 */
	}
	// ③ 账号默认
	try {
		const defaults = serviceOf('agentDefaultModel')
		const selection = defaults !== null && defaults !== undefined && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : undefined
		await add(selection)
	} catch {
		/* 读不到就结束 */
	}
	return candidates
}

/** 结尾元指令句的结构词（v22 窄表：保留 WorkBuddy 扩写，只掐结尾空话）。 */
const TAIL_META_STRUCT = /范围|约束|口径|验收|标准|预期|效果|依据|边界|验证方式|如何验证|优先级/
/** 结尾元指令句的请求式动词。 */
const TAIL_META_VERB = /请|建议|需要|需(?![求要])|务必/g
/** 结尾元指令句的澄清类动作。 */
const TAIL_META_CLARIFY = /明确|说明|确认|补充|定义|列出|给出|澄清/g
/** 结尾元指令句的待确认式标记。 */
const TAIL_META_MARKER = /待确认|待明确|\bTBD\b|to be confirmed/i
/** 末句含任一引号字符 / 反引号 ⇒ 不剥（防切坏引文 / 代码）。 */
const TAIL_QUOTE_PATTERN = /[「」『』“”‘’"`]/

/**
 * 简单切句（仅供结尾句剥离用）：按 `\n` 与 `。！？；!?;` 切；英文句点仅后接空白/结尾算句末。
 * @param {unknown} text - 文本。
 * @returns {Array<{ start: number, end: number, text: string }>} 句子片段。
 */
function tailSentenceSpansOf(text) {
	const source = String(text ?? '')
	const spans = []
	let cursor = 0
	let index = 0
	while (index < source.length) {
		const char = source[index]
		if ('\n。！？；!?;'.includes(char)) {
			let end = index + 1
			while (end < source.length && '\n。！？；!?;'.includes(source[end])) end += 1
			spans.push({ start: cursor, end })
			cursor = end
			index = end
			continue
		}
		if (char === '.' && (index + 1 === source.length || /\s/.test(source[index + 1]))) {
			spans.push({ start: cursor, end: index + 1 })
			cursor = index + 1
			index += 1
			continue
		}
		index += 1
	}
	if (cursor < source.length) spans.push({ start: cursor, end: source.length })
	return spans
		.map((span) => ({ start: span.start, end: span.end, text: source.slice(span.start, span.end).trim() }))
		.filter((span) => span.text !== '')
}

/**
 * 一句话是否是「结尾空泛要求」形状（窄）：含结构词，且请求式动词 + 澄清类相距 ≤8 字，或有待确认标记。
 * @param {unknown} sentence - 句子。
 * @returns {boolean} 是否命中。
 */
function tailMetaAskShapeOf(sentence) {
	const value = String(sentence ?? '')
	if (!TAIL_META_STRUCT.test(value)) return false
	if (TAIL_META_MARKER.test(value)) return true
	const verbEnds = [...value.matchAll(TAIL_META_VERB)].map((match) => match.index + match[0].length)
	const clarifyStarts = [...value.matchAll(TAIL_META_CLARIFY)].map((match) => match.index)
	return verbEnds.some((end) => clarifyStarts.some((start) => start >= end && start - end <= 8))
}

/** 去掉空白与标点后的比较 key。 */
function tailCompactKeyOf(text) {
	return String(text ?? '').replace(/[\s\p{P}]/gu, '')
}

/** 两个 key 是否存在 ≥4 个连续字符重合。 */
function tailHasFourCharOverlapOf(left, right) {
	if (left.length < 4 || right.length < 4) return false
	for (let index = 0; index + 4 <= left.length; index += 1) {
		if (right.includes(left.slice(index, index + 4))) return true
	}
	return false
}

/** 顶层子句切分的括号 / 引号配对（v23）：内部 `，,；;` 不切。 */
const TAIL_CLAUSE_PAIRS = new Map([
	['（', '）'],
	['(', ')'],
	['【', '】'],
	['「', '」'],
	['『', '』'],
	['“', '”'],
	['‘', '’'],
	['"', '"'],
	['`', '`'],
])
/** 续接式子句的引导词（v23）：`并/以及/同时/另外/且` + 澄清类 + 结构词。 */
const TAIL_CLAUSE_CONTINUATION = /^(?:并|以及|同时|另外|且)/

/**
 * 按**顶层** `，,；;` 切子句：括号 `（）()【】` 与引号 `「」『』“”‘’"`（含反引号）内的分隔符不切。
 * @param {unknown} text - 一句话。
 * @returns {Array<{ start: number, end: number, text: string }>} 子句片段（含位置，跳过空白）。
 */
function tailTopLevelClauseSpansOf(text) {
	const source = String(text ?? '')
	const spans = []
	const stack = []
	let cursor = 0
	let index = 0
	while (index < source.length) {
		const char = source[index]
		if (stack.length > 0) {
			const closer = stack[stack.length - 1]
			// 反引号内不再识别其它括号 / 引号，只等反引号配对。
			if (closer === '`') {
				if (char === '`') stack.pop()
				index += 1
				continue
			}
			if (char === closer) {
				stack.pop()
			} else {
				const nested = TAIL_CLAUSE_PAIRS.get(char)
				if (nested !== undefined) stack.push(nested)
			}
			index += 1
			continue
		}
		const nested = TAIL_CLAUSE_PAIRS.get(char)
		if (nested !== undefined) {
			stack.push(nested)
			index += 1
			continue
		}
		if (char === '，' || char === ',' || char === '；' || char === ';') {
			spans.push({ start: cursor, end: index, text: source.slice(cursor, index).trim() })
			cursor = index + 1
		}
		index += 1
	}
	spans.push({ start: cursor, end: source.length, text: source.slice(cursor).trim() })
	return spans.filter((span) => span.text !== '')
}

/**
 * 续接式子句：以 `并|以及|同时|另外|且` 开头，且同时含澄清类与结构词。
 * @param {unknown} clause - 子句。
 * @returns {boolean} 是否是续接式元指令。
 */
function tailContinuationMetaAskShapeOf(clause) {
	const value = String(clause ?? '')
	if (!TAIL_CLAUSE_CONTINUATION.test(value)) return false
	if (!TAIL_META_STRUCT.test(value)) return false
	return [...value.matchAll(TAIL_META_CLARIFY)].length > 0
}

/**
 * 原文里是否已有同形状子句（直接形状或续接形状）——作者自己就要这个就不剥。
 * @param {unknown} original - 原文。
 * @returns {boolean} 是否已有。
 */
function tailHasGroundClauseOf(original) {
	return tailSentenceSpansOf(original).some((sentence) =>
		tailTopLevelClauseSpansOf(sentence.text).some((clause) => tailMetaAskShapeOf(clause.text) || tailContinuationMetaAskShapeOf(clause.text)),
	)
}

/**
 * 单句输出（v23）：只剥**最后一个顶层子句**里的空泛元指令；多句路径不经这里。
 * @param {string} text - 结果正文。
 * @param {unknown} original - 原文。
 * @returns {{ text: string, removed: string }} 剥离结果。
 */
function stripSingleSentenceTailOf(text, original) {
	const clauses = tailTopLevelClauseSpansOf(text)
	if (clauses.length < 2) return { text, removed: '' }
	const candidate = clauses[clauses.length - 1]
	if (candidate.text === '' || TAIL_QUOTE_PATTERN.test(candidate.text)) return { text, removed: '' }
	if (!tailMetaAskShapeOf(candidate.text) && !tailContinuationMetaAskShapeOf(candidate.text)) return { text, removed: '' }
	if (tailHasGroundClauseOf(original)) return { text, removed: '' }
	if (tailHasFourCharOverlapOf(tailCompactKeyOf(candidate.text), tailCompactKeyOf(original))) return { text, removed: '' }
	// 删掉候选与它前面的那个逗号 / 分号。
	const before = text.slice(0, candidate.start - 1).trim()
	if (before === '' || /^[，,；;。！？!?\s]*$/u.test(before)) return { text, removed: '' }
	// 剩余以 `，,；;` 结尾改成 `。`；末尾没有 `。！？!?` 则补 `。`。
	let finished = before
	if (/[，,；;]$/u.test(finished)) finished = finished.slice(0, -1) + '。'
	else if (!/[。！？!?]$/u.test(finished)) finished += '。'
	return { text: finished, removed: candidate.text }
}

/**
 * 只剥结果**最后一个句子**里的空泛元指令（v22）：保留 WorkBuddy 的扩写能力，不碰前缀。
 *
 * 不剥：末句含引号 / 反引号；原文本身有同形状句（作者自己就要这个）；末句与原文 ≥4 字连续重合；
 * 剥离后剩余为空或不足原结果字符数 50%（安全线）。只返回文本与 removed，不新增错误码、不判漂移。
 * @param {{ original?: unknown, polished?: unknown }} input - 原文与结果。
 * @returns {{ text: string, removed: string }} 剥离后正文与被删末句（未删时 removed=''）。
 */
export function stripTrailingMetaAskOf({ original = '', polished = '' } = {}) {
	const text = String(polished ?? '')
	const spans = tailSentenceSpansOf(text)
	if (spans.length === 0) return { text, removed: '' }
	// v23：恰好一句 ⇒ 子句级剥离；多句 ⇒ 原「剥最后一句」逻辑一字不改。
	if (spans.length === 1) return stripSingleSentenceTailOf(text, original)
	const last = spans[spans.length - 1]
	const sentence = last.text
	if (sentence === '' || TAIL_QUOTE_PATTERN.test(sentence)) return { text, removed: '' }
	if (!tailMetaAskShapeOf(sentence)) return { text, removed: '' }
	// 作者自己就写过同形状句 ⇒ 保留。
	if (tailSentenceSpansOf(original).some((span) => tailMetaAskShapeOf(span.text))) return { text, removed: '' }
	const compactSentence = tailCompactKeyOf(sentence)
	const compactOriginal = tailCompactKeyOf(original)
	if (tailHasFourCharOverlapOf(compactSentence, compactOriginal)) return { text, removed: '' }
	const remaining = text.slice(0, last.start).trim()
	if (remaining === '') return { text, removed: '' }
	// 只要还剩正文就剥：尾巴可能比正文还长（「短前缀 + 长尾巴」在真实输出里常见），
	// 用比例门槛会把该剥的情况挡回去（2026-12-10 人反馈：A 的尾巴就该删）。
	if (remaining.replace(/\s+/g, '') === '') return { text, removed: '' }
	return { text: remaining, removed: sentence }
}

/**
 * 创建提示词增强服务（生产默认动态 import DSH 的 LLM 包；自检注入假实现）。
 * @param {{ importLlm?: () => Promise<{ createUserMessage: Function, BlockAssembler: Function }> }} deps - 依赖注入。
 * @returns {{ polish: Function }} 服务。
 */
/**
 * 解析宿主自带的 `@deepseek-ai/dsh-llm`。
 *
 * 为什么不能只写 `import('@deepseek-ai/dsh-llm')`：插件以 `link:` / 软链接装进 profile 时，
 * Node 按**真实路径**（工作区）找包，工作区没有宿主 node_modules ⇒ 报
 * `Cannot find package '@deepseek-ai/dsh-llm'`。插件发布成 tarball 时能解析，是因为那时
 * 真实路径在 profile/node_modules 下。
 *
 * 先按普通解析走；失败再用宿主进程 argv / `DSH_INSTALL_DIR` 定位 DSH 安装根，
 * 从那里的 node_modules 解析。找不到就抛原始错误，不吞成“没有 LLM”。
 * @returns {Promise<object>} LLM 模块。
 */
export async function importHostLlm() {
	const specifier = '@deepseek-ai/dsh-llm'
	try {
		return await import(specifier)
	} catch (firstError) {
		const roots = []
		const addRoot = (value) => {
			if (typeof value !== 'string' || value.trim() === '') return
			const clean = value.replace(/[\\/]+$/, '')
			if (!roots.includes(clean)) roots.push(clean)
		}
		addRoot(process.env.DSH_INSTALL_DIR)
		addRoot(process.argv[2])
		for (const arg of process.argv.slice(1)) {
			if (typeof arg !== 'string') continue
			const marker = arg.lastIndexOf('/dsh/node_modules/')
			if (marker !== -1) addRoot(arg.slice(0, marker + 4))
			const appMarker = arg.lastIndexOf('/app.asar/dsh')
			if (appMarker !== -1) addRoot(arg.slice(0, appMarker + '/app.asar/dsh'.length))
		}
		if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') addRoot(join(process.resourcesPath, 'app.asar', 'dsh'))
		for (const root of roots) {
			try {
				const requireFromRoot = createRequire(pathToFileURL(join(root, 'package.json')))
				const resolved = requireFromRoot.resolve(specifier)
				return await import(pathToFileURL(resolved).href)
			} catch {
				/* 试下一个根 */
			}
		}
		throw firstError
	}
}

export function createPolishService(deps = {}) {
	const importLlm = typeof deps.importLlm === 'function' ? deps.importLlm : importHostLlm
	const cache = new Map()
	/** 插件配置的显式润色路由（`config.polish`；宿主经 `routeOf` 注入，未配即 null）。 */
	const configuredRouteOf = () => {
		try {
			const value = typeof deps.routeOf === 'function' ? deps.routeOf() : deps.route
			return polishRouteConfigOf({ polish: value })
		} catch {
			return null
		}
	}
	/** 配置路由不可用时的告警只打一次（否则每次点润色都刷一条）。 */
	let warnedConfiguredRoute = false
	/**
	 * 本次润色用哪条路由：显式请求体的 provider/model 优先；否则配置的润色路由优先；
	 * 配置的路由校验不过 ⇒ 只告警一次并回落会话路由（配置错不该让润色彻底不可用）。
	 * @param ctx - 宿主 ctx。
	 * @param sessionId - 会话 id。
	 * @param explicit - 请求体显式路由（成对有效才有值）。
	 * @returns {Promise<{ provider: string, model: string } | null>} 路由或 null。
	 */
	async function polishRouteForOf(ctx, sessionId, explicit) {
		if (explicit === null) {
			const configured = configuredRouteOf()
			if (configured !== null) {
				const route = await validateRouteOf(ctx, configured, '插件配置的润色路由', [])
				if (route !== null) return route
				if (!warnedConfiguredRoute) {
					warnedConfiguredRoute = true
					try {
						console.warn('[dsh-team-ops] config.polish 指定的路由不可用（' + configured.provider + '/' + configured.model + '）：润色改用会话模型。')
					} catch {}
				}
			}
		}
		return polishRouteOf(ctx, sessionId, explicit)
	}

	/** 去掉过期缓存并把大小压回上限。 */
	const pruneCache = (now) => {
		for (const [key, entry] of cache) {
			if (now - entry.at > POLISH_CACHE_TTL_MS) cache.delete(key)
		}
		while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
	}

	/**
	 * 增强一段输入。
	 * @param {{ ctx: object, sessionId: string, text: string, signal?: AbortSignal, refresh?: boolean }} input - 请求；
	 *   `refresh: true` 跳过结果缓存（真的再调一次模型）。
	 * @returns {Promise<object>} 契约里的 200 字段（不含 HTTP 状态码）。
	 * @throws {Error & { code?: string }} `POLISH_NO_ROUTE` / `POLISH_NO_AUX_ROUTE`（会话模型不支持辅助调用
	 *   且无可用兜底路由）/ `POLISH_EMPTY` / `POLISH_TOO_LONG` / 上游错误。
	 */
	async function polish({ ctx, sessionId, text, signal, refresh = false, provider, model }) {
		const started = Date.now()
		// 入口先清零宽：对齐 WorkBuddy 客户端 `normalizeEnhanceText` 的 `split('\u200B').join('')`
		// （本插件的模型调用在宿主侧 `polish()`，而不是客户端 fetch 之前）。撤回用的原始草稿
		// 仍在客户端 `setOriginal(textNow)` 里，含零宽也照原样恢复。
		const original = stripZeroWidthOf(text).trim()
		if (original === '') throw Object.assign(new Error('草稿为空'), { code: 'POLISH_EMPTY' })
		if (effectiveDraftContentOf(original) === '') {
			throw Object.assign(new Error('草稿只有标签，没有可改写的具体内容：先写清要改什么。'), { code: 'POLISH_TOO_VAGUE' })
		}
		if (original.length > POLISH_MAX_CHARS) throw Object.assign(new Error('草稿超过 ' + POLISH_MAX_CHARS + ' 字上限'), { code: 'POLISH_TOO_LONG' })
		const explicit = typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '' ? { provider, model } : null
		const route = await polishRouteForOf(ctx, sessionId, explicit)
		if (route === null) throw Object.assign(new Error('取不到可用的模型：本会话没有记录过选择，也没有默认模型。请在输入框里选一次模型再试。'), { code: 'POLISH_NO_ROUTE' })

		const cacheKey = createHash('sha256').update(route.provider + '\n' + route.model + '\n' + original).digest('hex')
		const now = Date.now()
		pruneCache(now)
		const hit = refresh === true ? undefined : cache.get(cacheKey)
		if (hit !== undefined && now - hit.at <= POLISH_CACHE_TTL_MS) {
			return { ...hit.value, elapsedMs: Date.now() - started, cached: true }
		}

		const { masked, tokens } = protectSegmentsOf(original)
		const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
		if (llm === null || llm === undefined || typeof llm.prepareCall !== 'function') {
			throw Object.assign(new Error('这个部署没有可用的 `llm` 服务：提示词增强需要模型。'), { code: 'POLISH_NO_LLM' })
		}

		const mod = await importLlm()
		const { createUserMessage, BlockAssembler } = mod ?? {}
		if (typeof createUserMessage !== 'function' || typeof BlockAssembler !== 'function') {
			throw Object.assign(new Error('宿主 LLM 模块形状不对（缺 createUserMessage / BlockAssembler）'), { code: 'POLISH_LLM_SHAPE' })
		}

		// A 层无项目上下文：userPrompt 就是 Wr 模板把草稿替换进 {input}，system 是 Ur。
		const userText = renderUserPrompt(masked)
		const messages = [createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'dsh-team-ops-enhance' } })]
		/**
		 * 跑一次模型流，返回正文与上游失败。占位符缺失时不在这里判；调用方决定是否重试。
		 * @param {string} systemText - 这次使用的 system。
		 * @param {{ provider: string, model: string }} [routeToUse] - 本次调用的路由（默认会话路由）。
		 * @returns {Promise<{ raw: string, upstreamFailure: any }>} 结果。
		 */
		const runOnce = async (systemText, routeToUse = route) => {
			const call = await llm.prepareCall(
				{ provider: routeToUse.provider, model: routeToUse.model, maxTokens: maxTokensOf(masked), temperature: POLISH_TEMPERATURE },
				signal,
				(controls, model) => {
					const effort = model !== null && model !== undefined && typeof model === 'object' ? model?.reasoning?.efforts?.[0]?.id : undefined
					return typeof effort === 'string' && effort !== '' ? { ...controls, reasoningEffort: effort } : controls
				},
			)
			const assembler = new BlockAssembler()
			let upstreamFailure = null
			for await (const chunk of call.stream({ ...call.config, messages, system: systemText, sessionId, purpose: 'team-ops-enhance', signal })) {
				// dsh-llm 把 adapter 抛出的错误转成 `finish`/`error` 块而不是 throw；不接住的话，
				// 上游拒绝会被下面误报成「模型没有返回内容」。
				if (
					chunk !== null && typeof chunk === 'object' && chunk.type === 'finish' &&
					chunk.reason !== null && typeof chunk.reason === 'object' && chunk.reason.kind === 'error'
				) {
					upstreamFailure = chunk.reason.failure
				}
				assembler.push(chunk)
			}
			const blocks = typeof assembler.blocks === 'function' ? assembler.blocks() : []
			const raw = blocks
				.filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
				.map((block) => block.text)
				.join('')
				.trim()
			return { raw, upstreamFailure }
		}
		/**
		 * 正文为空时按上游失败或空响应给可读错误。
		 * @param {{ raw: string, upstreamFailure: any }} attempt - 一次调用。
		 * @returns {string} 非空正文。
		 */
		const requireRaw = (attempt) => {
			if (attempt.raw !== '') return attempt.raw
			if (attempt.upstreamFailure !== null && attempt.upstreamFailure !== undefined) {
				const detail = typeof attempt.upstreamFailure?.message === 'string' && attempt.upstreamFailure.message !== ''
					? attempt.upstreamFailure.message
					: (typeof attempt.upstreamFailure?.code === 'string' ? attempt.upstreamFailure.code : '未知上游错误')
				throw Object.assign(new Error('上游模型调用失败：' + detail), { code: 'POLISH_UPSTREAM' })
			}
			throw Object.assign(new Error('模型没有返回内容'), { code: 'POLISH_EMPTY_RESPONSE' })
		}

		// 模型路由兜底（只保留这一个非语义修复）：CLI 桥模型不支持 `purpose: team-ops-enhance`
		// 的辅助调用。首次调用命中 UNSUPPORTED_OPTION 且消息是 CLI 桥特征时，按候选路由依次重试；
		// 失败那次不计入占位符重试预算（占位符重试仍最多一次）。
		let usedRoute = route
		let switched = false
		let firstAttempt
		try {
			firstAttempt = await runOnce(buildSystemPrompt(), route)
			if (firstAttempt.raw === '' && isAuxUnsupportedFailureOf(firstAttempt.upstreamFailure)) {
				throw Object.assign(new Error('当前路由不支持辅助调用'), { code: 'POLISH_AUX_UNSUPPORTED' })
			}
		} catch (error) {
			if (error === null || error === undefined || error.code !== 'POLISH_AUX_UNSUPPORTED') throw error
			const candidates = await auxRouteCandidatesOf(ctx, sessionId, route)
			for (const candidate of candidates) {
				try {
					firstAttempt = await runOnce(buildSystemPrompt(), candidate)
					if (firstAttempt.raw === '' && isAuxUnsupportedFailureOf(firstAttempt.upstreamFailure)) {
						throw Object.assign(new Error('当前路由不支持辅助调用'), { code: 'POLISH_AUX_UNSUPPORTED' })
					}
					usedRoute = candidate
					switched = true
					break
				} catch (candidateError) {
					if (candidateError !== null && candidateError !== undefined && candidateError.code === 'POLISH_AUX_UNSUPPORTED') continue
					throw candidateError
				}
			}
			if (switched === false) {
				throw Object.assign(new Error('当前会话的模型不支持润色这类辅助模型调用（CLI 桥只允许会话对话）；请在输入框换一个非 CLI 的模型再点润色。'), { code: 'POLISH_NO_AUX_ROUTE' })
			}
		}

		// 第一次按原 system 跑；占位符丢了就带补充约束重试一次。
		let raw = requireRaw(firstAttempt)
		let cleaned = cleanEnhancedText(raw)
		let restored = restoreProtected(cleaned, tokens)
		if (!protectedTagsIntactOf(cleaned, tokens)) {
			raw = requireRaw(await runOnce(buildSystemPrompt() + PROTECTED_PRESERVE_HINT, usedRoute))
			cleaned = cleanEnhancedText(raw)
			restored = restoreProtected(cleaned, tokens)
		}
		if (!protectedTagsIntactOf(cleaned, tokens)) {
			throw Object.assign(new Error('润色结果没有原样保留原文中的 @提及 / 技能 / 代码 / 路径等受保护片段；已拒绝这次结果，请重试。'), { code: 'POLISH_LOST_SEGMENT' })
		}
		// v22：占位符校验通过后、findings 之前，只剥结尾一句空泛元指令（WorkBuddy 扩写保留）。
		const tailStripped = stripTrailingMetaAskOf({ original, polished: restored.text })
		const polishedText = tailStripped.text
		const findings = mechanicalFindingsOf({ original, polished: polishedText, missingTokens: [] })
		findings.push(...languageFindingsOf(original, polishedText))
		findings.push(...leakFindingsOf({ original, polished: polishedText }))
		if (tailStripped.removed !== '') findings.push(`已删除结尾的空泛要求：${tailStripped.removed}`)
		if (polishedText.length > POLISH_TARGET_CHARS) {
			findings.push(`增强结果 ${polishedText.length} 字符，超过 ~${POLISH_TARGET_CHARS} 的目标（未截断，必要时可手动精简）。`)
		}
		const value = {
			enhanced: polishedText,
			checks: { ok: findings.length === 0, findings },
			route: usedRoute,
		}
		// 路由切换过的结果不写缓存（缓存键按原路由算，写进去会让下次同输入命中来源不同的结果）。
		if (!switched) cache.set(cacheKey, { at: Date.now(), value })
		return { ...value, elapsedMs: Date.now() - started, cached: false }
	}

	return { polish }
}
