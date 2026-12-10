/**
 * **成员的停用名单**（本插件这一层的视图状态，不是原生名册的一部分）。
 *
 * 为什么要有它：原生名册**只有**"成员在不在"与 `failed` 两种事实（`TeamService` 没有移除 / 停用的接口），
 * 而 HD-006 要的是"停用旧的、建新的换一个干净上下文"这条路。所以我们**自己**在工作区里记一份
 * "名单个成员算停用"，语义全在本文件与 `team/native-layer.js`：
 *   · 停用者**不占**同角色 ≤3 的**角色槽位**（于是"停一档里的一位 + 再建一位"能走通）；
 *   · 停用后**同角色至少留 1 位**未停用（把一档全停 ⇒ 拒）—— 判据 `disableFindings` 在下面；
 *   · **自动复用跳过**停用者、**`member_send` 给停用者拒绝**、**可恢复**（恢复不设任何上限）。
 *
 * **两件事要如实说**（面板与工具回执都不许含糊）：① 停用的成员**在原生名册里仍然在**（宿主没有移除接口）；
 * ② 这份文件是**本插件的视图状态**，不是原生名册的副本 —— 所以文件里自带 `note` 那句话。
 *
 * **按会话隔离（HD-055 的修复）**：成员名每个会话都从 `<角色>-1` 重新编号，同一个字符串会在不同会话里
 * 重复出现；从前那份**工作区级扁平名单**于是把旧会话的停用按名字命中了新会话的同名成员（泄漏）。
 * v2 起名单按 `sessions["<sessionId>"]` 分桶：只读 / 只写当前会话那一桶；会话 id 拿不到时落 `''` 桶
 * （**不回成全局**）。旧 v1 扁平名单（新文件与 legacy 文件）**一律按空读** —— 它就是泄漏源，
 * 迁移只发生在下一次写：写后文件即 v2、桶里只有本次会话这一条。
 *
 * 读法：`readDisabledNames(workspace, sessionId)` 走 Node 文件系统（与 `lib/roster.js` 读角色定义同一条路：
 * 文件是事实，读不到就是读不到，不编）。**写**不走这里 —— 写要过引擎那条账本管道（`transact` /
 * `commitLedger`），入口是 `lib/member-engine.js` 的 `setMemberDisabled`（只改当前会话的桶）。
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { opsFileOf } from './ops-files.js'

/**
 * 成员状态：只保留仍对外的两档（在场 / 退役）。
 * U-17 起这两个**数据常量**放共享层 `lib/`（`team/gate/state.js` 转手 re-export，值不变）。
 */
export const MEMBER_PRESENT_STATUS = '在场'
export const MEMBER_RETIRED_STATUS = '退役'

/** 账名：与引擎 `LEDGER_FILE.memberFlags` 同一个来源（{@link opsFileOf}），不再两边各拼一份。 */
export const MEMBER_FLAGS_FILE = opsFileOf('memberFlags')

/** 这份白名单文件的**格式版本**：v2 = 按会话分桶；v1（扁平 `disabled`）按空读。 */
export const MEMBER_FLAGS_VERSION = 2

/** 文件里自带的那句如实标注（人直接打开也读得懂）。 */
export const MEMBER_FLAGS_NOTE =
	'这是**本插件的视图状态**（哪些成员被停用），**不是** DSH 原生名册的一部分：原生名册只有"成员在不在"与 `failed`，' +
	'没有停用/移除接口 —— 所以被停用的人在**原生名册里仍然在**，只是本插件不再自动复用、不再给它派活，也不让它占同角色的**角色槽位**。' +
	'名单**按会话隔离**（`sessions["<sessionId>"]`）：成员名每个会话从 1 重新编号，旧版扁平名单会把旧会话的停用命中新会话的同名成员，' +
	'所以 v1 一律按空读，下一次写时自然迁到 v2。'

/** 会话 id 归一：非字符串 / 空白一律落 `''` 桶（**不回成全局**）。 */
export function normalizeSessionId(value) {
	return typeof value === 'string' ? value.trim() : ''
}

/** 空名单。只在本文件确实不在（或旧版按空读）时使用。 */
export function emptyMemberFlags() {
	return { version: MEMBER_FLAGS_VERSION, seq: 0, note: MEMBER_FLAGS_NOTE, sessions: {}, updated_at: '' }
}

/** 一个会话的桶（旧版 / 没这个会话 ⇒ `null`，调用方不用猜）。 */
export function sessionBucketOf(value, sessionId) {
	if (value === null || typeof value !== 'object' || value.version !== MEMBER_FLAGS_VERSION) return null
	const sessions = value.sessions
	if (sessions === null || typeof sessions !== 'object' || Array.isArray(sessions)) return null
	const bucket = sessions[normalizeSessionId(sessionId)]
	return bucket !== null && typeof bucket === 'object' && !Array.isArray(bucket) ? bucket : null
}

/** 归一化名单：只留非空字符串，去重（回执与判定都用同一形状）。 */
export function disabledNamesOf(value, sessionId = '') {
	const bucket = sessionBucketOf(value, sessionId)
	const raw = bucket !== null && Array.isArray(bucket.disabled) ? bucket.disabled : []
	const out = []
	for (const name of raw) {
		if (typeof name === 'string' && name !== '' && !out.includes(name)) out.push(name)
	}
	return out
}

/**
 * 读**当前会话**的停用名单。
 *
 * 三条口径（与旧版不同，改动这里之前先读 `MEMBER_FLAGS_NOTE`）：
 *   · 文件不在 ⇒ `[]`（从未停用过任何人）；
 *   · 文件在且是 v2 ⇒ 只回 `sessions[sessionId].disabled`；没有这个会话的桶 ⇒ `[]`；
 *   · 文件在但是 v1（扁平 `disabled`）⇒ **一律 `[]`**（旧版是跨会话泄漏源，不能继续生效）。
 * 文件在但 JSON 坏 ⇒ `[]`（既有行为：损坏的名单按空处理，不把它当成"停用了谁"）。
 * legacy 旧布局文件（`.company-gate.member-flags.json`）**不读**：它同样是 v1 扁平口径。
 * @param workspace - 工作区根。
 * @param sessionId - 当前会话 id（拿不到给 `''`，落 `''` 桶，不回成全局）。
 * @returns `string[]`。
 */
export function readDisabledNames(workspace, sessionId = '') {
	if (typeof workspace !== 'string' || workspace === '') return []
	let text
	try {
		text = readFileSync(join(workspace, MEMBER_FLAGS_FILE), 'utf8')
	} catch {
		return []
	}
	try {
		return disabledNamesOf(JSON.parse(text), sessionId)
	} catch {
		return []
	}
}

/** 名字 → 这一档（读不出角色时按名字各自算一档，与编制判定同一口径）。 */
function kindOf(name, roleOfName) {
	const role = roleOfName(name)
	return role !== '' ? role : `(名字读不出角色) ${name}`
}

/**
 * 停用一位成员前的判定（**一条**）：停用之后，同一档必须**至少还剩 1 位**未停用。
 *
 * 为什么是硬拒：把一档全停掉之后，那一档的活就没人接了 —— 而"停用"看起来像无害的开关，
 * 不拦的话人会在同一档里连点两次，然后困惑"为什么它不干活了"。
 * @param args - `{ name, members, disabledNames, roleOfName }`；`disabledNames` 必须是**当前会话**那一桶。
 * @returns `null` 放行；否则一句可读的拒绝理由。
 */
export function disableFindings({ name, members, disabledNames, roleOfName }) {
	const disabled = Array.isArray(disabledNames) ? disabledNames : []
	const live = (Array.isArray(members) ? members : []).filter((row) => row?.role === 'teammate' && row?.status !== 'failed' && !disabled.includes(row?.name))
	const mine = kindOf(name, roleOfName)
	const sameKind = live.filter((row) => kindOf(row?.name, roleOfName) === mine)
	if (sameKind.length <= 1) {
		const others = live.filter((row) => row?.name !== name).map((row) => row.name)
		return (
			`停用「${name}」之后，「${mine}」这一档就没有能干活的人了（**同角色至少留 1 位未停用**）。\n` +
			`要腾角色槽位就先给这一档**再建一位**（\`member_spawn role=…\` 或面板上的「新建」），或者停用别的角色的人。` +
			(others.length === 0 ? '' : `\n（现在还能干活的：${others.join('、')}）`)
		)
	}
	return null
}
