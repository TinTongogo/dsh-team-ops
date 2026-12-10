/**
 * **成员面注册块**（U-13 S6：从 `team/team-runtime.js` 抽出；工具序号 7–10）。
 *
 * 只注册成员面的三个工具（`member_defaults` / `member_spawn` / `member_send`），
 * 判据与落点都在 `lib/member-engine.js` 与 `team/native-layer.js`（本模块不实现业务）。
 * 名册只在原生 `list_agents` 里读（本插件不再注册名册工具）。
 * `rememberMemberIdentity` 由门面的身份运行机给（spawn 后的空窗兜底缓存）。
 */
import { DEFAULT_ROSTER_EXCLUDED, nativeDefaults, nativeSendMember, nativeSpawnMember } from '../../lib/member-engine.js'
import { NO_REMOVAL_NOTE } from '../../lib/role-persona.js'
import { runtimeBridge as B } from '../company-gate.js'

/** 登记成员面三个工具；**不幂等**（只由门面的 `apply` 调一次），顺序与拆分前一致。 */
export function registerMemberTools(ctx, { rosterSource, resolved, rememberMemberIdentity }) {
	ctx.tools.register(
		B.textTool({
			name: 'member_defaults',
			description: [
				'列出默认队友清单：现场枚举 roles/（工作区角色根 > 用户级角色根 > 包内）里除 ' + DEFAULT_ROSTER_EXCLUDED.map((id) => `\`${id}\``).join(' / ') + ' 及已下架 / 已停用角色外的每个角色，每条只给一句话定位（显示名 / 分类 / 定位句 / 定义文件路径）与本档现在有谁（原生名册：名字 + 状态）。',
				'「能叫谁」的唯一入口：角色正文在本人文件里；已下架 / 已停用角色不列出（hidden / disabled 单列），`member_spawn` 也会拒。',
				'怎么叫人：`member_spawn role=<id>`，名字按 <角色>-<序号> 现算，同角色先复用（复用时 prompt 直接当活派给它），prompt 省了就是到场待命。',
				NO_REMOVAL_NOTE,
				'只读：不改文件、不叫人。',
				B.READ_BOUNDARY,
			].join('\n'),
			parameters: { type: 'object', properties: {}, additionalProperties: false },
			run: (_args, exec) => nativeDefaults(ctx, exec, rosterSource),
		}),
	)

	ctx.tools.register(
		B.textTool({
			name: 'member_spawn',
			description: [
				'生一个具名、可续聊、戴角色的队友（原生 Agent Teams）。只有协调者能调。',
				'role 必填（现场角色 id，`member_defaults` 查）；名字按 <角色>-<序号> 现算、已用号不重用；prompt 省了就是到场待命。同角色先复用；要明确新建才带 reuse: false。',
				`同角色上限：同一角色最多 ${B.MEMBER_ROLE_MAX} 位（failed 不算）；到顶就拒，除非带 \`line_reason\` 写清为什么。同时能跑几个由宿主的子智能体并发上限管，与本插件无关。`,
				`建出来就收不回去：${NO_REMOVAL_NOTE}`,
				B.WRITE_BOUNDARY_MEMBERS,
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					name: { type: 'string', description: '成员名；省了按 <角色>-<序号> 派生。' },
					role: { type: 'string', description: '角色 id（现场枚举）。' },
					description: { type: 'string', description: '一句话职责；省了取定位句。' },
					prompt: { type: 'string', description: '首活；省了＝到场待命。' },
					context: { type: 'string', enum: ['fresh', 'fork'], description: 'fresh（缺省）/ fork。' },
					reuse: { type: 'boolean', default: true, description: 'true（缺省）＝先复用已存在且未停用的同角色成员；要新建才传 false。' },
					provider: { type: 'string', description: '子代理提供方（可选）。' },
					line_reason: { type: 'string', description: `越过同角色 ${B.MEMBER_ROLE_MAX} 位时写清为什么。` },
				},
				required: ['role'],
				additionalProperties: false,
			},
			run: (args, exec) => nativeSpawnMember(ctx, exec, args, rosterSource, { ...resolved, rememberMemberIdentity }),
		}),
	)

	ctx.tools.register(
		B.textTool({
			name: 'member_send',
			description: [
				'给团队里的某位成员发一条持久消息（走原生 Agent Teams，先落队伍日志）。对方在跑就在步边界收到；空闲会唤醒或冷恢复；落盘即成功，不要重发。',
				'正文自包含（长内容落文件，只放指针）；收件人是成员名（原生 list_agents 可查）或 lead。',
				B.WRITE_BOUNDARY_MEMBERS,
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					target: { type: 'string', description: '成员名或 lead。' },
					message: { type: 'string', description: '正文；长内容落文件。' },
				},
				required: ['target', 'message'],
				additionalProperties: false,
			},
			run: (args, exec) => nativeSendMember(ctx, exec, args),
		}),
	)
}
