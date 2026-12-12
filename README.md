# dsh-team-ops

> English overview: [README.en.md](README.en.md) — a condensed summary; this file stays canonical.

给 **DeepSeek Harness** 装一支**可叫、可查、可收口**的团队：19 个具名角色共享一块任务看板，你说一件事，协调器决定拆不拆、谁来干、什么时候问你。跟"多开几个对话框"的差别是**状态可读可追**：看板与邮箱在原生 Agent Teams 里，谁在干什么、卡在哪、谁接手，问一句就有答案。

## 装

```bash
# 装（profile 名自取；现有 profile：ls ~/.dsh/profiles/）
pnpm --dir ~/.dsh/profiles/desktop add 'git+https://github.com/TinTongogo/dsh-team-ops.git'

# 以后更新就这一条（push 完不 update，DSH 用的是旧那份）
pnpm --dir ~/.dsh/profiles/desktop update dsh-team-ops
```

确认 `~/.dsh/profiles/desktop/package.json` 里两处都有 `dsh-team-ops`：`dependencies` 与 `dsh.profile.bundles`。然后**重启 DSH**；只有前端改动的版本刷新页面即可。

<details>
<summary>本机调试：用本地 tarball 临时装（非安装方式）</summary>

正式安装与升级走上面的 git 源；这一节只是改包时不想先 push 的捷径：

```bash
npm pack --pack-destination ~/.dsh/team-ops   # 1) 打包
# 2) 把 profile 里 dsh-team-ops 的依赖临时指到 file:/…/dsh-team-ops-<版本>.tgz
# 3) 用 DSH 自带的 pnpm 11 安装（系统 pnpm 10 的 store 版本不匹配）
/Users/yao/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node \
  /Users/yao/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs \
  --dir ~/.dsh/profiles/desktop install
# 4) 重启 DSH
```

装出来的版本必须等于仓库 `package.json`：`node -e "console.log(require(process.env.HOME + '/.dsh/profiles/desktop/node_modules/dsh-team-ops/package.json').version)"`。固化脚本 `npm run release:local`（`--dry-run` 只打印计划）做同样四步。
</details>

## 装完你会看到什么

- 对话页多一栏 **「团队状态」**：成员 / 角色 / 技能 / 任务看板 / 记忆五块；
- 输入框左边多一枚 **「角色」** 按钮：选一个角色插进 `@角色名` 就是**点名**，那件事交给那个角色；
- 输入框右边多一枚 **「润色」**：一次**无工具**的模型调用，把草稿改写成更具体、可直接执行的请求（只改写、不替你作答，不注入项目上下文、与原文同语言、约 800 字符以内），**直接替换输入框文字**；按钮变成「撤回」，撤回后点润色会绕过 3 分钟缓存强制重写。失败弹按原因给文案的浮窗（可重试的给「重试」）；代码 / 链接 / 路径 / `@引用` 逐字保留；
  - 会话模型是 CLI 桥（`cli-*`）这类拒绝辅助调用的路由时，可给插件配一条**专用润色路由**：profile 的 `cordis.patch.yml` 里 `- id: company-board` 下加 `config: { polish: { provider: deepseek-account, model: deepseek-flash } }`。配了就优先用它（不再先试会话模型），形状不对只告警并忽略，运行期不可用时回落会话模型；会话里选模型不受影响。
- 成员卡上的**上下文占用**可点开**详情页**：按类看上下文构成、逐项明细；工具定义可点击行内展开（描述 + 参数表，深嵌套只展开一层）；
- 任务卡显示负责人 / 锁定、交接单（谁 → 谁）、任务包徽标（优先级 + 验收条数）、依赖阻塞、写盘面重叠与字段截断标记；
- 团队工具（`member_*` / `board_task` / `team_status` / `human_words` …）出现在工具列表 ⇒ 宿主半边也起来了；完整 13 个见下方「团队工具」。

工作区根会按需出现 `.ops/`（纯文本、可读可备份）：

| 文件 | 是什么 |
| --- | --- |
| `.ops/human.json` | 你说过的判断（真源） |
| `.ops/roles.json` | 角色开关（真源） |
| `.ops/roster.json` | 角色下架（真源；下架后 `member_defaults` 不列、`member_spawn` 拒） |
| `.ops/member-flags.json` | 成员停用（本插件的视图状态，按会话隔离；不是原生名册） |
| `.ops/handoff.json` | 交接快照（派生物，见「跨会话续接」） |
| `.ops/handoffs.json` | 结构化交接单（只增，最近 200 条；`handoff` 工具写） |
| `.ops/checkpoints/` | 自动压缩的原始转储（派生、可删） |
| `.ops/memory/` | 记忆的派生账（检索 / 反馈 usage；派生、可重建） |
| `.ops/mandates.json` | 低风险免批使用账（派生，可重建） |

看板、名册、邮箱的读数都归**原生 Agent Teams**。

## 怎么用

1. **要一件事**：直接说。协调器判断拆不拆、登记看板、按角色叫人，然后回结论。
2. **点名**：`@architect 看一下这个方案` ⇒ 派给架构师（多个 `@` 各派一份）。
3. **问进度**：「现在到哪了」⇒ 一句状态行 + 卡在哪。
4. **加角色**：`npm run role:new -- <角色 id>` 生成骨架，改完跑 `npm run roster:write`；面板「角色」也能加 / 改 / 下架；「专属技能」从技能目录多选（「(本机没有)」的会标出来）。
5. **加技能**：「技能」块上的 **导入技能** / **新建技能**；用户级技能给所有会话用，项目级只给这个工作区。
6. **管人**：成员卡上只有 **停用/恢复（按状态二选一）** 与 **中止**。

### 团队工具（13 个）

<!-- TOOLS:BEGIN —— 本段由 `scripts/tool-index.mjs` 生成，别手改；改工具描述请改注册面再跑 `npm run docs:write` -->
共 **13** 个工具（行序 = 注册顺序；摘要由注册面派生，别手改）：

| 工具 | 何时用（做什么） | 权限 | 边界（不做什么 / 写盘面） |
| --- | --- | --- | --- |
| `human_words` | 记一条人的话 / 列出人说过的话（目标 / 约束 / 偏好 / 否决理由）—— 人的决定与约束，一等对象。 | 按 action 分（见描述） | 只写工作区内 .ops/human.json 一份文件 |
| `team_status` | 一条命令回答「现在到哪了」：最多两行，给人看的。 | 都可用（只读） | 只读工作区内产物 |
| `board_task` | 共享任务看板，建在 DSH 原生 Agent Teams 里（ctx.agentTeams）。 | 都可用 | 任务本体在 DSH 原生 Agent Teams 的队伍日志里，本插件不写看板 / 名册 / 邮箱文件 |
| `team_checkpoint` | 把一个任务的关键结论落成检查点（append-only）：收口 / 压缩前写事实 / 决定 / 产物路径 / 未决 / 下一步到 docs/te… | 都可用 | 只写工作区内 docs/team/checkpoints/<task>.md（append-only，超上限轮转） |
| `check_artifact` | 校验一个产物文件是否合规，返回 violations（阻断）与 warnings（提示）。 | 都可用（只读） | 只读工作区内产物 |
| `member_defaults` | 列出默认队友清单：现场枚举 roles/（工作区角色根 > 用户级角色根 > 包内）里除 ontology 及已下架 / 已停用角色外的每个角色… | 都可用（只读） | 只读工作区内产物 |
| `member_spawn` | 生一个具名、可续聊、戴角色的队友（原生 Agent Teams）。 | 协调器专用 | 不写任何状态文件（成员与消息都在原生 Agent Teams） |
| `member_send` | 给团队里的某位成员发一条持久消息（走原生 Agent Teams，先落队伍日志）。 | 都可用 | 不写任何状态文件（成员与消息都在原生 Agent Teams） |
| `role_admin` | 管理当前团队的角色：职责契约（contracts，只读）与开关（enable / disable，仅协调器写）。 | 按 action 分（见描述） | 只写工作区内 .ops/roles.json 一份文件（角色启用开关） |
| `handoff` | 写一条结构化交接单（跨角色传递产物）：to / artifact / path / need 四项必填。 | 协调器专用 | 只写工作区内 .ops/handoffs.json 一份文件（只增，保留最近 200 条） |
| `define` | 把对话里定下来的能力沉淀成角色（kind=role ⇒ <角色根>/<id>/ROLE.md）或技能（kind=skill ⇒ <技能根>/<n… | 协调器专用 | 只写角色根 / 技能根里的一份 roles/<id>/ROLE.md 或 <name>/SKILL.md —— 缺省本工作区，显式 scope:… |
| `project_plan` | 项目计划：跨轮 / 跨会话的活才建；单轮小任务直接做（L0）。 | 协调器专用 | 只写 docs/team/plans/ 与计划文件 |
| `team_memory` | 项目记忆 / 角色经验 / 用户级记忆（只有 active）：写、查、状态、永久删除。 | 都可用（成员只能写自己的） | 只写工作区内的 .dsh/team-ops/memory/ 与用户级记忆根 |
<!-- TOOLS:END -->

**任务包（`board_task` 用）**：任务的 `description` 里放一个 `<!-- team-task:v1 {json} -->` 块（priority / acceptance / artifact / evidence 必填；块有错不写盘，无块的任务只告警）。**真块放 description 末尾** —— 正文里引用的示例块即使恰好是合法 JSON，也不会被当成真块；出现多个块时只认**最后一个可解析块**并给 warning。`board_task query` / `get` 回执带解析后的 `package` 与 `packageMissing`。

### 停用、中止与编制上限

- **「停用」只在本插件的调度层生效**：被停用的人在**宿主原生界面里仍然可以打开对话**（宿主没有移除 / 停用成员的接口，**原生名册行只增不减**）—— 要把一个人从会话里彻底隔离，只能**开新会话**。它只是**本插件不再派活给它**、**不占角色槽位**（同一档至少留 1 位未停用，随时可恢复）。
- **停用状态按会话隔离**：这条记录只属于当前会话；新会话里的同名成员（例如又一个 `qa-1`）是新的成员，不会被旧会话的停用命中。各会话的成员都独立从角色派生，旧会话的停用也不影响新会话。
- **中止** = 只断它当前那一轮（收件箱保留）。
- **唯一编制上限**：角色槽位 ≤3 位（同角色未停用且非 `failed`；到顶拒新建，除非带 `line_reason`）。不再有「在场总人数 ≤24」这条：名册只增不减，同时能跑几位由宿主的子智能体并发上限管（默认 8），与本插件无关。

## 跨会话续接（上下文到极限之后）

原生队伍按会话（`TeamId = SessionId`），新会话的原生看板从零开始。插件因此在工作区留一份 `.ops/handoff.json`：由 `board_task` 改动与原生 `team/task` 事件自动更新（250ms 防抖），记时刻、来源会话、三态任务清单与用过的角色。新会话开局跑 `node lib/ledger-digest.js --text` 就能读到（形如 `快照@<时刻>（非实时）：…`）。插件**不自动注入**交接摘要。

**检查点**（压缩 / 收口前的落点）有两处：

- **结构化**：`team_checkpoint` 工具把「事实 / 决定 / 产物 / 未决 / 下一步」追加到 `docs/team/checkpoints/<task>--<会话短标签>.md`（append-only，收口前写一次；按会话隔离）；
- **自动**：压缩提交时 `lib/session-watch.js` 把摘要与被压原文写到 `.ops/checkpoints/compaction/`（派生、可删）。

两句必须记住：① 它是**快照**、**不是**实时看板，实时读数以 `team_status` / `board_task query` 为准；② **成员不能跨会话接手** —— 快照只记该叫哪些角色，新会话要**重新叫人**（`member_spawn role=<id>`）。

## 记忆与计划

**项目记忆**在 `.dsh/team-ops/memory/`（纯 Markdown，可读可 diff）；**用户级记忆**在 `~/.dsh/team-ops/memory/`，只有协调器显式 `scope: "user"` 才写。记忆条目一行一条：`id · kind · at · confidence · tags · evidence · source · supersedes · text`；**只有 active**，不写 status / reviewed。`team_memory` 负责写 / 查 / 状态 / 永久删除 / 检索反馈；证据里的工作区文件优先用**工作区相对路径**。

**角色记忆**按角色单独落盘在 `.dsh/team-ops/memory/roles/<角色 id>.md`（`scope=role` 写入，成员只能写自己的角色）；`member_spawn` 创建或复用成员时，会用派活文本做按角色的词面检索（BM25，本地、无向量依赖），把与这次任务相关的 active 条目放进提示：角色段 ≤1200 字符（≤20 条）、项目段 ≤800 字符，每条带类别、记忆 id 与证据指针——成员开工即生效，不必重复交代。

**任务收口学习**：任务完成后，会把这次的可复用经验（复核打回 → 坑、重复约定 → 约定、稳定步骤 → 流程、结论 → 事实）自动沉淀为该角色的记忆；证据必填、与既有条目跨类别去重、同任务重复收口不重复写。技能与角色定义的变更只生成候选（`docs/team/role-candidates/`），由人用 `define` 晋升，插件不自动改 ROLE.md / SKILL.md。

**自动提取**：检查点的 `summary` / `facts` / `decisions`（对话蒸馏）与引用文档（≤2 份 × 4KB）为源；可选宿主 LLM 分五类（fact / decision / pitfall / convention / workflow），无 LLM、超时或坏 JSON 走规则版；过门槛直落 active（无需人工复核），低分不落盘。同角色 × kind 只留 5 条，超额按分数**永久删除**最低分；人的话 / 协调者写入绕过分数门槛（只警告）。

**评分**（activeScoreOf）：证据 35 / 置信度 20 / 来源 20 / kind 15 / 新鲜度 10；准入 ≥60，自动项还要求强证据、confidence 不为 low、证据含命令 / `#锚点` / `HD-xxx` / `docs/` 路径。tags 只作检索与冲突信号，不计分。

**删除不可恢复**：`team_memory delete` 与面板批量删除直接删除主文件行、树节点/边、scores / usage / extract 里的引用，不保留任何副本。

**面板**：只列 active；角色卡给五维雷达（质量 / 新鲜 / 复用 / 相关 / 人工）与综合分；保留来源 / 类型 / 角色筛选；勾选框常驻，类型栏右端「已选 N 条 / 全选 / 删除」批量删除；列表滚到底自动加载 5 条。

**计划**在 `docs/team/plans/<plan-id>.md`（可提交）。只有跨轮 / 跨会话的活才建计划；单轮小任务直接做。`project_plan` 管 create / approve / start / status / next / step_done / pause / block / finish / abandon / resume：

- 批准必须带 `.ops/human.json` 里真实存在、且 `ref === plan.id` 的 `HD-xxx`；
- 一个工作区同时只允许一份活跃计划；
- 一步一验收，`step_done` 必须带证据；
- 有原生 `goals` 服务时接原生 goal，没有时如实 `mode: "manual"`；
- A 级文档/测试计划可由 `ref: "policy:low-risk"` 的长期 mandate 免批，次数/有效期/撤销都记在人的话与 `.ops/mandates.json` 里。


## 角色（现场枚举 `roles/`）

<!-- ROSTER:BEGIN —— 本段由 `lib/roster.js` 生成，别手改；改角色请加/删 `roles/<id>/ROLE.md` 再跑 `npm run roster:write` -->
共 **19** 个角色（现场枚举 `roles/` 下每个目录的 `ROLE.md`；定位取标题后第一段，何时找它取 front-matter `description` 去掉 `Use when`）：

| 角色 | 一句话定位（对什么负责） | 何时找它 |
| --- | --- | --- |
| `ai-engineer` | 对模型效果与代价负责：选型、训练与微调、RAG 与提示词、评测基线。 | AI 模型选型、模型训练/微调、推理服务化与加速、RAG 链路设计、提示词优化、效果评测、向量检索设计、Text2Metrics 评测集标注协作。 |
| `analyst` | 对指标口径与业务结论负责：口径卡、漏斗与留存、报表与异常解释。 | 业务数据分析、北极星指标定义、增长漏斗、CAC/LTV、留存分析、业务报表、数据驱动决策建议。 |
| `architect` | 对技术方向负责：选型、系统设计、容量与阈值，把决策落成 ADR。 | 技术选型、ADR 编写或评审、系统设计、容量规划、阈值确认、架构变更评估。 |
| `backend-engineer` | 实现服务侧能力：接口契约、业务逻辑、鉴权与审计、服务性能。 | 后端 API 设计与实现、业务逻辑、数据库设计与迁移、性能优化、接口契约定义、鉴权与审计。 |
| `ceo` | 对方向与假设负责：商业模式推演、红队质询、机会评估、待验证假设清单。 | 商业模式推演、战略方向质询、机会评估、关键决策红队挑战、优先级仲裁前的独立审问。 |
| `content-editor` | 对表述的准确与一致负责：成稿、品牌调性、按渠道改写、事实核对。 | 内容创作与文案、官网/博客/社媒写作、产品文案、品牌调性、内容改写与润色。 |
| `customer-success-manager` | 对客户侧闭环负责：工单、FAQ、反馈回流、使用引导与健康度。 | 客户支持、工单处理、FAQ 沉淀、用户反馈闭环、使用引导、客户健康度与续费。 |
| `data-engineer` | 对数据底座负责：接入与管道、数据模型与血缘、质量治理、同步与调度。 | 多源数据接入、ETL/数据管道、数据质量治理、血缘数据底座、同步与调度、数据模型落地。 |
| `devops-engineer` | 对可重复交付负责：流水线、环境与配置、监控告警、发布执行与回滚。 | CI/CD 流水线搭建与维护、容器编排（Docker/K8s）、监控告警配置、基础设施代码（IaC）、发布与回滚、环境管理。 |
| `finance` | 对钱的可核对负责：记账、成本与测算、预算执行、现金流与跑道、发票与税务。 | 记账、现金流管理、定价与成本核算、税务与发票、财务预算与报表、跑道分析。 |
| `frontend-engineer` | 实现界面侧能力：页面与组件、适配与动效、前端性能、组件库。 | 前端 UI 实现、页面与组件开发、响应式适配、动画动效、大屏可视化、前端性能优化、组件库维护。 |
| `legal` | 对法律风险负责：合同、条款、知识产权与合规。 | 合同起草与审阅、条款与隐私政策、知识产权、合规检查、公司注册/架构初稿、风险前置。 |
| `marketer` | 对获客与市场结论负责：定位与人群、渠道与投放、增长实验、竞品情报。 | 市场定位、获客渠道、SEO、内容分发、投放策略、增长实验、活动策划、市场与竞品分析。 |
| `product-owner` | 对需求口径负责：用户故事与验收标准、需求池与优先级、范围与待确认项。 | 拆解用户故事、编写或评审验收标准、管理需求池与优先级、澄清需求口径、整理回传业务方的待确认事项。 |
| `qa` | 对质量结论负责：测试计划与用例、缺陷分级，并行使验收权。 | 测试计划编写、测试用例设计、缺陷管理与分级、自动化测试、AI 评测集设计、验收标准可测性评审。 |
| `reviewer` | 对产物内部质量负责：独立评审与门禁判定，结论附具体定位。 | 代码评审、产物评审（需求/设计/用例/文档）、测试质量审查、评审意见汇总、门禁判定（通过/打回）。 |
| `sales` | 对线索到成交的过程负责：漏斗、挖掘与演示、报价与谈判、异议与伙伴关系。 | 销售漏斗、线索跟进、需求挖掘、Pitch/演示、报价与谈判、异议处理、合作伙伴关系。 |
| `security` | 对安全与合规结论负责：威胁建模、设计评审、审计与渗透、数据合规。 | 安全设计评审、威胁建模、渗透测试、数据合规（分级/脱敏/出境）、安全审计、依赖漏洞排查。 |
| `ux-designer` | 对交互与视觉负责：设计交付物、规范与令牌、原型、可用性验证。 | 交互设计、视觉设计、设计规范与设计令牌、原型设计、可用性验证、设计评审。 |

（这一份是**包内发布面**；本机用户角色根里的角色不列在这里 —— 面板「成员」块里能看到全部）
<!-- ROSTER:END -->

每个角色干什么，读它自己那份 `team/roles/<id>/ROLE.md`（唯一正文，这里不复述）。包内角色**不绑定技能**；要绑就在面板「角色」的编辑里多选（写进工作区 / 用户那份副本，包内只读）。

## 角色与技能写在哪

同名时**高处赢**：工作区根 > 用户根 > 包内（枚举顺序的唯一正文是 `lib/roster.js`）。

| 写的东西 | 缺省落点（只影响本项目） | 跨项目要显式 `scope: "user"` |
| --- | --- | --- |
| 技能 | `<项目根>/.dsh/skills` | `~/.dsh/skills`（所有工作区可见） |
| 角色 | `<工作区>/.dsh/team-ops/roles/<id>/ROLE.md` | `~/.dsh/team-ops/roles/<id>/ROLE.md` |

判据：**项目内的踩坑总结 / 行为约束 ⇒ 缺省**；**跨项目可复用的作业程序 / 角色 ⇒ 显式 `user`**。能写技能与角色的只有两条路：**面板**与协调器的 `define`（插件不记录写入者，要查只能靠时间戳与 `.bak` 反推）。

## 角色包：把自建角色打成一个文件带走

包内角色随插件发布，能打包的是**你自己建的那部分**（工作区根 + 用户根）。

- **导出**：面板「成员 → 角色」节头的「导出」打包全部自建角色为 `.dshroles.json`（单卡「导出」只打这一个），一并带上它们 `skills:` 指向的**自建技能**；没有自建角色时不产空包。
- **导入**：先预览每个角色是新的、已存在、还是会遮蔽包内同名角色，再选本工作区 / 全局；**默认不覆盖**（同名跳过，要覆盖得在预览里显式勾，覆盖前留 `.bak`）。
- 命令行同一判定：

```bash
npm run role:list
npm run role:export -- --out roles.dshroles.json
npm run role:import -- --in roles.dshroles.json --dry-run
npm run role:import -- --in roles.dshroles.json --scope user
```

格式、白名单与导入判定都在 `lib/role-pack.js`（面板与命令行只是两个调用方）。

## 它不做什么

- **不注册预设、不往技能注册表里加东西**：团队能力随插件装载，跑哪个预设都一样。
- **不碰 DSH 本体，也不动别人的插件**：落盘都在本包与工作区范围内。
- **不替人做决定**：对外承诺 / 花钱收钱 / 涉及法律效力 / 改变既定方向 —— 一律停下来问人。
- **不销毁任何会话**：原生名册只增不减，不用的**不再派活**即可，宿主侧那个子会话仍在。

## 卸载

```bash
pnpm --dir ~/.dsh/profiles/desktop remove dsh-team-ops   # 再从 dsh.profile.bundles 去掉那一行
```

`.ops/` 里四份真源（`human.json` / `roles.json` / `roster.json` / `member-flags.json`）删了会丢状态（`member-flags.json` 是按会话的停用视图状态，删了各会话的停用记录一并复位）；`handoff.json` 与 `checkpoints/` 是派生物，删了不影响实时读数。

## 版本与宿主兼容

**0.29.0 起为 dsh-team-ops 的正式版本**；此前的开发迭代不作为对外版本记录。当前版本 **0.34.3**（发布说明见 `docs/team/reports/release-0.34.3.md`；更早版本见同目录）。

正式版要求：宿主 DSH ≥ `0.2.2-rc.2`（以 `package.json` 的 `engines.dsh` 为准）、Node `^22.19.0 || >=24.0.0`。宿主启动时**禁用**不满足的插件行，安装时回 `incompatible-version`；可按「插件名@版本 + 精确宿主版本」申请豁免。

## 升级

插件按 **git 依赖**安装（不钉 sha），升级 = 让 pnpm 重新解析：

```bash
cd ~/.dsh/profiles/desktop
NODE_TLS_REJECT_UNAUTHORIZED=0 pnpm update dsh-team-ops --config.strict-ssl=false --config.minimumReleaseAge=0
# 卡在别家包元数据（自签证书代理下常见）时：先把 pnpm-lock.yaml 与 node_modules/.modules.yaml 里
# dsh-team-ops 的 commit 号换成新 HEAD，再
NODE_TLS_REJECT_UNAUTHORIZED=0 pnpm install --frozen-lockfile --config.strict-ssl=false --config.minimumReleaseAge=0
```

启动日志会印版本号（`team-ops 运行时已装载（v0.34.3）…`；读不到会如实印"读不到"）。**升级后要重启 DSH**：工具与注入策略段是装载时装配的。

## 代码结构与维护

给改这个包的人看的地图：

- **宿主半边**：`lib/board-view.host.js` 是 `cordis.patch.yml` 里唯一的 loader entry（路由常量表、`routeTable()`、两个引擎的 `apply`）；端点按族住在 `lib/*-routes.js`，写侧边界与工作区解析在 `lib/workspace-io.js`，共享正文在 `lib/http-tools.js` / `lib/ledger-store.js` / `lib/panel-shaping.js` 等；润色、检查点、会话事件、交接摘要分别在 `lib/polish.js`、`lib/checkpoint.js`、`lib/session-watch.js`、`lib/ledger-digest.js`。
- **引擎半边**：`team/company-gate.js`（制度层）与 `team/team-runtime.js`（成员 / 角色 / 技能工具与注入段），由宿主行自己 apply。
- **浏览器半边**：源码按分区在 `client-src/*.part`（18 段），`scripts/build-client.mjs` 字节级拼成发布物；**改界面要改片段再 `npm run build:client`**，`npm test` 钉住两者逐字节一致。
- **常用命令**：`npm test`（全部行为断言）/ `npm run verify`（语法 + 文档索引 + 自检）/ `npm run docs`（角色 / 工具索引机检）/ `npm run build:client` / `npm run bench` / `npm run publish:github`（发纯代码树到 GitHub `main`）/ `npm run release:local`（本机调试安装）。

## 细则在哪

| 想看什么 | 去哪 |
| --- | --- |
| 团队规则（怎么派活 / 什么时候问人 / 记账 / 交付物） | `team/BASELINE.md` |
| 某个角色的职责与作业程序 | `team/roles/<id>/ROLE.md` |
| 端点 / 状态文件 / 浏览器半边住在哪 | 上面的「代码结构与维护」 |
| 为什么这么实现 | `lib/*.js` 与 `team/*.js` 的注释 |
| 什么算合格 | `npm test`（判据是可执行断言） |
