/**
 * **沉淀面注册块**（U-13 S7 抽出；S1 合并为 `define`）。
 *
 * `define`（kind: role / skill）：把对话里定下来的能力沉淀成角色定义或技能。
 * 校验、写盘与回读都在 `lib/role-skill-tools.js`；协调者门在该文件的 `roleDefine` / `skillDefine`
 * （工具名统一报 `define`）。两档共用一个工具名，按 `kind` 分流。
 */
import { WRITE_BOUNDARY_DEFINE, roleDefine, skillDefine } from '../../lib/role-skill-tools.js'
import { runtimeBridge as B } from '../company-gate.js'

/** 登记沉淀面工具；**不幂等**（只由门面的 `apply` 调一次）。 */
export function registerDefineTools(ctx) {
	ctx.tools.register(
		B.textTool({
			name: 'define',
			description: [
				'把对话里定下来的能力沉淀成角色（kind=role ⇒ <角色根>/<id>/ROLE.md）或技能（kind=skill ⇒ <技能根>/<name>/SKILL.md）。只有协调者能调。',
				'role：id lower-kebab-case；positioning / boundaries / checklist / deliverables 四段齐；skills 须在本机技能目录里；写盘后回读。',
				'skill：name lower-kebab-case；description 与 body 非空；写盘后回读；按变更即时刷新（不需重启）；不解压、不导入。',
				'同名已存在必须显式 mode: update，覆盖前留 ROLE.md.bak / SKILL.md.bak，不带 update 当场拒。',
				'作用域：缺省本工作区（`<工作区>/.dsh/team-ops/roles/`、`<工作区>/.dsh/skills/`）；显式 `scope: "user"` 才写用户根（所有工作区可见）。',
				WRITE_BOUNDARY_DEFINE,
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					kind: { type: 'string', enum: ['role', 'skill'], description: 'role 角色 / skill 技能。' },
					id: { type: 'string', description: '角色 id，lower-kebab-case；role 必填。' },
					name: { type: 'string', description: '技能名，lower-kebab-case；skill 必填。' },
					mode: { type: 'string', enum: ['create', 'update'], description: 'create（缺省）/ update；同名必须 update。' },
					title: { type: 'string', description: '显示名（缺省取 id）。' },
					category: { type: 'string', description: '分类（缺省「其他」）。' },
					positioning: { type: 'string', description: '一句话定位；role 必填。' },
					when: { type: 'string', description: '何时派它；缺省用 positioning。' },
					scope: { type: 'string', enum: ['workspace', 'user'], description: 'workspace（缺省）/ user。' },
					boundaries: { type: 'array', items: { type: 'string' }, description: '职责边界数组；role 必填。' },
					checklist: { type: 'array', items: { type: 'string' }, description: '检查表数组；role 必填。' },
					deliverables: { type: 'array', items: { type: 'string' }, description: '落点数组；role 必填。' },
					skills: { type: 'array', items: { type: 'string' }, description: '专属技能名数组（须在 available_skills）。' },
					description: { type: 'string', description: '技能目录那句；skill 必填。' },
					body: { type: 'string', description: '技能正文 Markdown；skill 必填。' },
				},
				// 两档 field 集合不同（role 要四段、skill 要 description+body）⇒ required 只列 kind，其余由 handler 按 kind 校验。
				required: ['kind'],
				additionalProperties: false,
			},
			run: (args, exec) => {
				const kind = args?.kind
				if (kind === 'role') return roleDefine(ctx, exec, args)
				if (kind === 'skill') return skillDefine(ctx, exec, args)
				return { ok: false, error: `kind 只能是 role / skill，收到 ${JSON.stringify(kind)}。` }
			},
		}),
	)
}
