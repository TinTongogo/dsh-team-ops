# dsh-team-ops

> English overview of the plugin. The Chinese [README.md](README.md) is the full document; this file
> mirrors it and is kept in sync with the same facts.

Installs a named role team into **DeepSeek Harness**: 19 built-in roles sharing one task board, plus
tools to spawn, message, inspect and remember teammates. What separates it from "open a few more chats":
team state is readable and traceable. The board and the roster are the host's own Agent Teams objects
(panel and tools read the same source); roles, the human's words and per-role switches are plain files
inside the workspace, and role memory persists per role. Who is doing what, what is blocked, who picks
it up — one question, one answer.

## Requirements

- DSH `^0.2.2-rc.2`, declared as `engines.dsh`. Older hosts report the member layer as incomplete instead
  of pretending it works.
- Node `^22.19.0 || >=24.0.0`.
- Installed as a bundle: `package.json` declares `dsh.bundle` and ships `cordis.patch.yml` next to it.

## Install

```bash
pnpm --dir ~/.dsh/profiles/desktop add 'git+https://github.com/TinTongogo/dsh-team-ops.git'
pnpm --dir ~/.dsh/profiles/desktop update dsh-team-ops   # update
```

Check that the profile's `package.json` lists `dsh-team-ops` in both `dependencies` and
`dsh.profile.bundles`, then restart DSH; a client-only change needs a page reload instead. For local
debugging there is a tarball shortcut (`npm run release:local -- --dry-run` prints the plan); the
installed version must equal the repository `package.json`.

Uninstall: remove the dependency and drop `dsh-team-ops` from `dsh.profile.bundles`. Details in the
Chinese README.

## What appears in the UI

- A **Team status** panel in the conversation page with five tabs: **Members / Roles / Skills / Task board / Memory**.
- A **Role** button at the left of the composer: pick a role and it inserts `@role` into the draft; that
  mention is a directive and the work is handed to that role.
- A **Polish** button next to send: one tool-less model call rewrites the draft into a more concrete,
  directly actionable request (same language as the draft, about 800 characters, code / links / paths /
  `@mentions` kept verbatim) and replaces the draft in place; one click undoes it.
  - When the session model is a CLI bridge (`cli-*`, which refuses auxiliary calls), configure a dedicated
    polish route in the profile's `cordis.patch.yml` under `- id: company-board`, e.g.
    `config: { polish: { provider: deepseek-account, model: deepseek-flash } }`. It is used first (no CLI
    attempt), a malformed value is ignored with a warning, and an unusable route falls back to the session
    model; the session's own model selection is untouched.
- Members tab: member cards show context usage; click it to open the **context detail page** — composition
  by category and per-item details, while tool definitions expand inline with the description and a
  parameter table (nested objects expand one level only).
- Task board cards show the owner and lock state, handoff (who → who), task-package chips (priority and
  acceptance count), blocked dependencies, overlapping write scopes and field-truncation markers.

## Usage

1. Ask for something; the coordinator decides whether to split it, registers cards and spawns roles,
   then reports the outcome.
2. `@architect review this` dispatches to that role; each `@` gets its own share.
3. "Where are we?" returns one status line plus what is blocked.
4. Add a role: `npm run role:new -- <id>` then `npm run roster:write`; the Roles tab can create / edit /
   delist roles too.
5. Add a skill in the Skills tab (import or create); user-level skills serve every workspace, project-level
   ones only this workspace.
6. Manage people: each member card offers **Disable / Restore** (one of the two, by state) and **Interrupt**.

## Tools (13)

| Tool | What it does |
| --- | --- |
| `human_words` | `record` something the human said (goal, constraint, preference, veto; lead-only) or `list` it back (members see global + their own role scope). |
| `team_status` | "Where are we" in two lines: the three counters plus what is blocked. |
| `board_task` | Register, query, claim, complete, reopen, reassign and edit tasks on the native team board (three states, `expected_revision` on state changes). |
| `team_checkpoint` | Append a structured checkpoint (facts, decisions, artifacts, open questions, next steps) for a task before compaction or close. |
| `check_artifact` | Validate an artifact file (user story, test case, ADR, generic) — unique id, traceability, required sections. |
| `member_defaults` | The only entry point for "who can I call": every role with a one-line positioning, its definition path, and who is on stage for that role. |
| `member_spawn` | Spawn a named teammate for a role, or hand the work to one already on stage. |
| `member_send` | Durable message to a teammate (or to `lead`). |
| `role_admin` | Role directory: `contracts` parses artifact-path ownership and conflicts (read-only); `enable` / `disable` flip a role switch in the lead-only `.ops/roles.json`. |
| `handoff` | Structured handoff pointer between roles: task, artifact, path, what the receiver must do. |
| `define` | Turn a settled capability into a role definition (`kind: role`) or a skill (`kind: skill`), in the workspace by default or in the user root with `scope: "user"`. |
| `project_plan` | Create, approve, start, pause, block, resume and track a multi-step project plan in `docs/team/plans/`; one active plan per workspace, evidence required per step. |
| `team_memory` | Write, recall, inspect, tree, inject, link and permanently delete project / role / user memory in Markdown; members can only write their own role memory. |

**Task package (for `board_task`)**: put a `<!-- team-task:v1 {json} -->` block in the task
`description` (priority / acceptance / artifact / evidence required; a broken block is not written). The
real block goes at the end of the description; `query` / `get` receipts carry the parsed `package` and
`packageMissing`.

## Disabled members, interruption and limits

- **Disabling is a per-session view state of this plugin**: the flag belongs to the current session only.
  A same-named member in a new session (for example another `qa-1`) is a different member and is not
  affected; every session's members derive from roles independently, and an old session's disable does
  not leak into a new one.
- It takes effect in this plugin's scheduling layer only: the host can still open that member's
  conversation, the native roster only grows, and this plugin has no tool to remove a member. The disabled member does not occupy a role slot and is not reused automatically; restore it any
  time.
- **Interrupt** ends the current turn only; the inbox is kept.
- One staffing cap only: at most **3 role slots per role** (not disabled, not `failed`; a new member over the cap requires `line_reason`).
  There is no longer a 24-member roster cap: the native roster only grows, and how many members can run at once
  is governed by the host's subagent concurrency limit (default 8), not by this plugin.

## Cross-session continuity

The native board is per session (`TeamId = SessionId`), so a new session starts with an empty board. The
plugin keeps a handoff snapshot at `.ops/handoff.json`, updated whenever the board changes (debounced);
a new session can read it with `node lib/ledger-digest.js --text`, and the summary is never injected
automatically.

Checkpoints come in two forms: `team_checkpoint` appends facts / decisions / artifacts / open questions /
next steps to `docs/team/checkpoints/<task>--<session>.md` (append-only, meant to be committed), and the
host's compaction dumps go to `.ops/checkpoints/` (derived, safe to delete).

Members do not carry across sessions: the snapshot remembers which roles were used, and the new session
spawns them again by role.

## Memory and plans

**Project memory** lives in `.dsh/team-ops/memory/` (plain Markdown, diffable); **user-level memory** lives
in `~/.dsh/team-ops/memory/` and is written only by the lead with an explicit `scope: "user"`. One entry
per line: `id · kind · at · confidence · tags · evidence · source · supersedes · text`; only active entries
exist (no status / reviewed columns). `team_memory` handles write / recall / status / delete / tree /
inject / link / feedback; evidence for files inside the workspace should use a **workspace-relative path**.

**Role memory** is stored per role at `.dsh/team-ops/memory/roles/<role-id>.md` (`scope=role`; members can
only write their own role). When `member_spawn` creates or reuses a member, it runs a local BM25 lexical
retrieval scoped to that role using the handoff text as the query, and adds the matching active entries
to the prompt: a role section of at most 1200 characters (20 entries) and a project section of at most
800 characters, each line carrying its kind, memory id and evidence pointer. The member starts with them
and does not need to be told again.

**Learning at close**: when a task completes, reusable experience is distilled into that role's memory
(review rejections → pitfall, repeated conventions → convention, stable steps → workflow, conclusions →
fact). Evidence is required, duplicates are skipped across kinds, and re-completing the same task writes
nothing new. Skill/role changes are only produced as candidates in `docs/team/role-candidates/`; a human
promotes them with `define`, and the plugin never rewrites ROLE.md / SKILL.md automatically.

**Auto-extraction**: checkpoint summary / facts / decisions (and up to two referenced documents) are the
source; an optional host LLM classifies them into fact / decision / pitfall / convention / workflow, with a
rule-based fallback when the LLM is missing, times out or returns bad JSON. There is no review queue:
entries that pass the gate go straight to active, low scores are not written. Per role × kind only 5
entries are kept; over the cap the lowest score is **permanently deleted**. Human words and
coordinator-written entries bypass the score gate (warning only).

**Scoring** (`activeScoreOf`): evidence 35 / confidence 20 / source 20 / kind 15 / freshness 10; admission
≥60, and automatic entries additionally need strong evidence (command / `#anchor` / `HD-xxx` / `docs/`
path) and a confidence above `low`. Tags are retrieval and conflict signals only and do not score.

**Deletion is permanent**: there is no retire, archive, trash or restore path. `team_memory delete` and the
panel's batch delete remove the main-file line plus tree nodes / edges and scores / usage / extract
references, keeping no copy.

**Memory panel**: active entries only; role cards show a five-dimension radar (quality / freshness / reuse
/ relevance / human) plus a total score; source, kind and role filters are kept; checkboxes are always
visible and the type bar's right side offers "selected N / select all / delete"; the list auto-loads 5
more when you reach the bottom. 

**Plans** live in `docs/team/plans/<plan-id>.md` (meant to be committed). Only work spanning turns or
sessions needs a plan. `project_plan` handles create / approve / start / status / next / step_done /
pause / block / finish / abandon / resume:

- approval must carry an `HD-xxx` that exists in `.ops/human.json` with `ref === plan.id`;
- one active plan per workspace;
- one step, one acceptance; `step_done` requires evidence;
- the native `goals` service is used when present; otherwise the result says `mode: "manual"`;
- low-risk A-class docs/tests plans may use a standing mandate (`ref: "policy:low-risk"`), with usage /
  expiry / revocation recorded in the human ledger and `.ops/mandates.json`.

## Roles

<!-- ROSTER:BEGIN —— 本段由 `lib/roster.js` 生成，别手改；改角色请加/删 `roles/<id>/ROLE.md` 再跑 `npm run roster:write` -->
**19** roles ship with the package (enumerated from `team/roles/*/ROLE.md`):

`ai-engineer` · `analyst` · `architect` · `backend-engineer` · `ceo` · `content-editor` · `customer-success-manager` · `data-engineer` · `devops-engineer` · `finance` · `frontend-engineer` · `legal` · `marketer` · `product-owner` · `qa` · `reviewer` · `sales` · `security` · `ux-designer`

(Package release surface only. Roles in your user root are not listed here — the panel's Members tab shows all of them.)
<!-- ROSTER:END -->

Each role's instructions live in its own `team/roles/<id>/ROLE.md` — that file is the single source of
truth, this page does not restate it. Built-in roles ship without bound skills; binding is done in the
panel's Roles tab, which writes a copy into the workspace or user role root (the bundled files stay
read-only).

## Where roles and skills are written

The higher root wins for the same id: workspace > user > package.

| What | Default (this project only) | Cross-project (explicit `scope: "user"`) |
| --- | --- | --- |
| Skills | `<workspace>/.dsh/skills` | `~/.dsh/skills` (all workspaces) |
| Roles | `<workspace>/.dsh/team-ops/roles/<id>/ROLE.md` | `~/.dsh/team-ops/roles/<id>/ROLE.md` |

Rule of thumb: project-specific pitfalls and constraints stay in the workspace; reusable procedures and
roles go to the user root. Only the panel and the lead's `define` can write skills and roles; the plugin
does not record who wrote them (inspect timestamps and `.bak` files).

## Role packs

Bundled roles ship with the plugin; you can pack your own roles (workspace and user roots).

- **Export**: the Roles tab's export packs every custom role into `.dshroles.json` (a single card's
  export packs just that one), together with the custom skills their `skills:` line points at. No custom
  roles means no empty file.
- **Import**: preview shows whether each role is new, already present, or shadows a bundled role; choose
  the workspace or the user root; **no overwrite by default** (same-id roles are skipped unless you
  explicitly tick overwrite in the preview, and the replaced file keeps a `.bak`).
- CLI uses the same decisions:

```bash
npm run role:list
npm run role:export -- --out roles.dshroles.json
npm run role:import -- --in roles.dshroles.json --dry-run
npm run role:import -- --in roles.dshroles.json --scope user
```

Format, allowlist and import decisions live in `lib/role-pack.js`; the panel and the CLI are two callers.

## State on disk

The workspace grows an `.ops/` directory; every file there is plain text.

| Path | Kind |
| --- | --- |
| `.ops/human.json` | source of truth — what the human said (goals / constraints / preferences / vetoes) |
| `.ops/roles.json` | source of truth — role enable/disable switches |
| `.ops/roster.json` | source of truth — delisted roles (hidden from `member_defaults`, rejected by `member_spawn`) |
| `.ops/member-flags.json` | per-session view state — disabled members (not part of the native roster) |
| `.ops/handoff.json` | derived snapshot — board handoff for the next session |
| `.ops/handoffs.json` | structured handoffs written by the `handoff` tool (append-only, last 200) |
| `.ops/checkpoints/` | derived — raw dumps written when the host compacts a session (safe to delete) |
| `.ops/memory/` | memory derived ledgers (retrieval / feedback usage; derived, rebuildable) |
| `.ops/mandates.json` | low-risk mandate usage ledger (derived, rebuildable) |
| `docs/team/checkpoints/<task>--<session>.md` | structured checkpoints written by `team_checkpoint` (append-only, meant to be committed) |

The board, the roster and the mailbox are **not** stored here: they belong to the host's Agent Teams.

## What it does not do

- It does **not** register agent presets or add anything to the skill registry — team capability follows
  the plugin, whichever preset runs.
- It does **not** touch the host or other plugins; every write stays inside this package and the workspace.
- It does **not** decide for the human: external commitments, spending or receiving money, anything with
  legal effect, or changing an agreed direction all stop and ask.
- It does **not** destroy sessions, and it stops giving work to a teammate without removing it from the
  native roster.

## Uninstall

```bash
pnpm --dir ~/.dsh/profiles/desktop remove dsh-team-ops   # then drop the bundle line
```

Four source-of-truth files in `.ops/` (`human.json` / `roles.json` / `roster.json` /
`member-flags.json`) lose their state when deleted; `member-flags.json` is per-session, so removing it
resets every session's disable records. `handoff.json` and `checkpoints/` are derived and do not affect
live readings.

## Version and host compatibility

**Official releases start at 0.29.0**; earlier development iterations are not recorded as public
versions. The current version is **0.34.3** (release notes: `docs/team/reports/release-0.34.3.md`; earlier versions in the same directory).

Official release requirements: DSH ≥ `0.2.2-rc.2` (per `engines.dsh` in `package.json`) and Node
`^22.19.0 || >=24.0.0`. The host disables plugins whose requirement is not met and reports
`incompatible-version` on install; a per-plugin / exact-host-version exemption can be granted. Upgrades
re-resolve the git dependency:

```bash
cd ~/.dsh/profiles/desktop
pnpm update dsh-team-ops
```

The startup log prints the loaded version; restart DSH after an upgrade (tools and injected policy are
assembled at load time).

## Code structure (for contributors)

- **Host half**: `lib/board-view.host.js` is the only loader entry in `cordis.patch.yml`; endpoints live
  in `lib/*-routes.js`, shared helpers in `lib/http-tools.js` / `lib/ledger-store.js` /
  `lib/panel-shaping.js`; polish, checkpoints, session events and the handoff digest in `lib/polish.js`,
  `lib/checkpoint.js`, `lib/session-watch.js`, `lib/ledger-digest.js`.
- **Engine half**: `team/company-gate.js` (policy layer) and `team/team-runtime.js` (member / role /
  skill tools and injected sections).
- **Browser half**: sources are the 18 parts in `client-src/*.part`; `scripts/build-client.mjs` concatenates
  them byte-exactly into the published bundle — change a part, then `npm run build:client`.
- **Common commands**: `npm test`, `npm run verify`, `npm run docs`, `npm run build:client`,
  `npm run bench`, `npm run publish:github`, `npm run release:local`.

## Where the details are

| Looking for | Where |
| --- | --- |
| Full documentation (Chinese) | [README.md](README.md) |
| Team rules: how work is dispatched, when to ask the human, what counts as done | `team/BASELINE.md` |
| A single role's duties and procedure | `team/roles/<id>/ROLE.md` |
| Whether something actually works | `npm test` — assertions, not prose |
| Why it is built this way | comments in `lib/*.js` and `team/*.js` |
| What changed and when | `git log` and `docs/team/reports/` |

## License

MIT — see [LICENSE](LICENSE).
