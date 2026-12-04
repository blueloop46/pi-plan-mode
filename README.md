# Plan mode

Local Pi extension for ongoing brainstorming and design with the user, a saved Markdown plan, and explicit implementation approval.

## Installation and reload

This is a local extension, not an npm package. Place it at `$PI_CODING_AGENT_DIR/extensions/plan-mode` (defaulting to `~/.pi/agent/extensions/plan-mode`) by copying `extensions/` or symlinking it from this repository root:

```sh
ln -s "$PWD/extensions" ~/.pi/agent/extensions/plan-mode
```

Pi auto-loads extensions found under that directory; no `settings.json` `packages` entry is needed. These files are the source checkout: editing them does not update a separately copied installed extension. Update that copy (or use a symlink) and run `/reload` in Pi when you want to activate changes. No install, settings change, or activation is performed by editing this checkout. Existing saved plans are preserved across reloads.

## Commands

- `/plan` — toggle Plan mode (or start Pi with `--plan`).
- `/plan new <name>` — reserve a new uniquely named canonical plan path without overwriting an existing one.
- `/plan status` — read-only snapshot of the current state (see below). It never changes mode, approval, plan contents, or thinking level.
- **`/build` — the primary exit command: leaves Plan mode explicitly and restores the previous thinking level (reasoning effort, not router tier). Use this when you want to exit Plan mode without waiting for approval, or after `plan_exit` is blocked or the session is stuck.**
- **Explicit chat approval** — after the saved plan has been presented, reply with one of the exact trigger phrases: `approved`, `approve`, `approve the plan`, `approve and build`, `build it`, `go build`, `ship it`, `lgtm`, `execute the plan`, `implement the plan`. The extension validates that a non-empty canonical plan exists, then leaves Plan mode and rewrites the message to the implementation instruction in the current session. This is equivalent to choosing **Implement here** in the approval menu; it never selects **Implement in a new session**. Only interactive input is matched; ambiguous fragments and longer messages do not trigger this behavior.
- `/plan-handoff` — after an approved **Implement in a new session**, start the fresh Build session. The extra command is required because Pi session replacement is command-only.
- `plan_exit` — model-only tool that validates the saved file and presents the approval selector. Its instructions require discussion-based readiness, but the tool does not machine-prove semantic completeness.

## Workflow

1. Enter `/plan` (or start Pi with `--plan`). The extension reserves a unique canonical plan path under `$PI_CODING_AGENT_DIR/plans`, defaulting to `~/.pi/agent/plans`, and creates its parent directory. The exact path is included in the agent's instructions.
2. **Ongoing brainstorming dialogue.** The agent investigates read-only and discusses the solution with you—not a fixed questionnaire or race to a saved plan. It confirms unresolved boundaries before adopting architecture or scope assumptions, challenges and revisits material blind spots (goals/non-goals/constraints, integration/dependencies, behavior/failure/edge cases, feasibility/security/compatibility/operations/testing where relevant), and reuses confirmed decisions. Meaningful alternatives and trade-offs are discussed only when genuine choices exist; there is no question-count, round-count, or option quota. A local correction is not approval of the whole scope. Scratch/design notes and canonical drafts are allowed, but are not a proposed plan or evidence of readiness.
3. **Complete the plan after the discussion.** Transition only when the actual conversation has addressed and settled material questions, or you explicitly accept bounded deferrals—not because a draft exists or a number of answers was received. The plan covers: Goal; Context and constraints; Assumptions and open questions; Options considered; Recommended architecture and data/control flow; Affected files and changes; Implementation Steps; Edge cases and test strategy; Risks and rollback; Verification; and Handover. Architectural study, option evaluation, requirements clarification, and consequential design decisions are normally completed during planning—not deferred as implementation steps. A genuinely unresolvable unknown, or one you explicitly ask to defer, needs your explicit acceptance of a bounded deferral with its reason, evidence/owner, safe default, decision criteria, possible outcomes, and a stop/go gate. The chosen architecture, component responsibilities, concrete interfaces and data/control flows, applicable implementation details/files/functions/steps, exact test commands and acceptance checks, risks and bounded deferrals must be explained concretely, with detail scaled to the task.
4. **Request approval only when discussion has resolved material blind spots.** An assistant self-answering a checklist is not enough: the actual conversation with you must have addressed and settled material requirements, boundaries, design choices and trade-offs, or you must have explicitly accepted bounded deferrals. Relevant edge cases, security/privacy, performance, observability, compatibility, operations, rollout/rollback, tests and verification must be covered. While material gaps remain, the agent continues brainstorming/investigating or asks and waits; it must not suggest a final/proposed plan, announce readiness, offer implementation or call `plan_exit`. Once ready, the conversational summary explains the chosen architecture, responsibilities, concrete interfaces and flows, affected files/functions, implementation sequence, test commands/acceptance checks, risks and deferrals in task-scaled detail. It must enable informed approval without opening the internal plan path, not substitute generic bullets. Then `plan_exit` opens an interactive approval menu selected with the arrow keys and Enter:
   - **Implement here:** switch to Build mode and implement the initial approved tranche in the current session.
   - **Implement in a new session:** approve the current plan version and start a fresh Build session through `/plan-handoff`.
   - **Keep refining the plan:** remain in Plan mode without approving implementation.
   - **Save plan and stop:** keep the saved plan without starting implementation.

   Before calling `plan_exit`, tell the user: **"The plan is ready. I'll show an approval menu where you can choose Implement here or Implement in a new session. Alternatively, reply `approve` to implement here immediately, or type `/build` to leave Plan mode manually."**

   The chat shortcut `approve` is equivalent to **Implement here** only. It does not open the menu or select the fresh-session option. `/build` exits Plan mode manually without formal approval; it is a fallback, not a replacement for the approval menu.

The bottom status line shows `📐 plan` while Plan mode is active and clears when Build mode is restored. Cancelling the action selector also leaves implementation unapproved. A missing, empty, symlinked, or changed plan cannot be approved. Editing an approved plan invalidates its pending handoff. A cancelled session switch keeps the pending handoff available.

Session resume and tree navigation restore the active branch's plan state including plan path, thinking level, pending handoff, and `lastAction` breadcrumb. In non-UI mode, `plan_exit` reports the saved path but does not grant approval; the user can use `/build` explicitly or return to a UI-enabled session for review/handoff. Explicit chat approval is intentionally limited to exact short approval phrases and only works when a valid saved canonical plan exists.

## Reasoning effort and advisory routing context

Plan mode requests Pi's `high` thinking level and restores the previous level on exit. For physical models, this is reasoning effort (clamped to model capabilities), not a choice of model. Virtual routers define their own meaning for that level: **thinking-high does not guarantee router-high**.

For ordinary interactive and RPC Plan-mode input, the supported `input` transform prepends a clearly delimited **extension-generated** semantic context: this is ongoing complex planning/design/architecture reasoning about requirements, alternatives/trade-offs and material unknowns, for which high-tier reasoning is appropriate. The user's verbatim text follows the end delimiter; image attachments and source/steering/follow-up behavior are preserved. The prefix is idempotent. Slash/bang commands and internal extension dispatches are left untouched. Exact chat approval is checked on the original interactive input **before** adding context; RPC input does not gain the chat approval shortcut. Build input is unhinted.

The installed router 0.5.6 evaluates the latest user message, not `systemPrompt`, so the hint belongs in that actual input. Detailed planning instructions are added as a separate system-prompt section, preserving existing guidance without creating another synthetic user turn that would obscure the latest input. Legacy custom planning instructions are filtered from provider context in both modes; old history may still be visible to routers that inspect it.

This is a **best-effort prompt hint**, not a forced tier or budget exemption. Router heuristics, classifier decisions, pins, profile availability and session budget limits can ignore or override it (including a high-to-medium budget downgrade). The extension does not change router source/configuration/pins or select a hardcoded model. Semantic readiness is likewise model-guided, not machine-proven: file validation and explicit approval guards remain enforced, but a non-empty draft does not prove the conversation or design is complete.

## /plan status

`/plan status` is a read-only snapshot. It never enters Plan mode, allocates a plan path, changes the approval state, modifies plan contents, or adjusts the thinking level. It reports via `ctx.ui.notify`, which works in both TUI and RPC modes. The notification shows:

- Current mode (build / plan)
- Canonical plan path (or `none`)
- Readiness: saved draft (readiness unverified), no valid saved draft (empty/unsaved/invalid), or no plan attached—not a semantic approval-ready claim
- Pending handoff state (yes/no)
- Approval hash presence (present / none)
- Last action (breadcrumb — see `lastAction` in the state section below)
- Current thinking level
- Scratch root (configured path, or disabled with reason)

## Scratch space

During Plan mode the agent may write scratch files to the scratch root (default `/tmp`). These are not an attached plan and cannot be approved. The scratch root is resolved once at extension load:

- If `PI_PLAN_SCRATCH_DIR` is **not set**, the scratch root is `/tmp` (the previous default).
- If `PI_PLAN_SCRATCH_DIR` **is set**, it must be an absolute path. A relative value disables scratch writes and shows a clear warning in `/plan status` and on entering Plan mode.
- If the configured scratch root overlaps the canonical plan directory (`$PI_CODING_AGENT_DIR/plans`), scratch writes are also disabled.
- The same realpath/symlink containment checks that apply to `/tmp` apply to the configured scratch root.
- A disabled scratch root does **not** affect canonical plan writes; those continue to work.

```sh
export PI_PLAN_SCRATCH_DIR=/Users/me/scratch/pi
```

## Approval history (lastAction)

The existing `PlanState` entry carries a small `lastAction` breadcrumb (one of `entered-plan`, `approved-here`, `approved-new-session`, `refining`, `saved-stop`, `handoff-rejected`, `handoff-started`). It is set by commands and `plan_exit` and persisted with the rest of state. No plan contents are stored and no external files are added. It is readable via `/plan status` and survives session resume.

## AGENTS.md interaction

This extension does not read or write `AGENTS.md`. If `AGENTS.md` contains project instructions relevant to a plan, the agent should include the key constraints in the canonical plan file so they are available in a fresh Build session that may not share the same working directory.

## Read-only exploration

Use built-in file tools where possible. Supported bash commands can be separated by `;`, `&&`, or a newline, provided every command passes the policy. Quotes around paths and search patterns are supported; shell expansion, pipelines, redirection, arbitrary interpreters, PowerShell, and test/build runners are not. Unquoted globs are rejected to prevent filename-to-option injection.

Document inspection without creating conversion files:

```sh
unzip -p 'example.docx' word/document.xml
pdftotext 'example.pdf' -
```

These commands require locally installed `unzip`/`pdftotext`; nothing is installed automatically. XML extraction does not verify Word layout or PDF diagrams. Run tests/builds only after implementation approval: even apparently harmless scripts can modify files.

For delegated investigation, configure one report destination rather than a second destination in task prose, allow the managed report artifact explicitly, and read the returned output reference. Put essential findings and source references in the canonical plan so a fresh session does not depend on temporary reports.

The shell/path checks are conservative guardrails, **not an OS sandbox**. They cover built-in write/edit and bash/PowerShell calls, not every third-party tool or child process; ambient tool configuration and concurrent filesystem changes are not isolated. Subagents still require a read-only task contract.

## Safety boundaries

- **Path policy:** in Plan mode, `write`/`edit` are restricted to the canonical plan path and the configured scratch root. All other paths are blocked. The realpath/symlink containment check prevents writes through symlinks that target outside allowed roots. Dangling symlinks are rejected.
- **Shell policy:** only the supported read-only bash subset is allowed in Plan mode; PowerShell, pipelines, redirections, test/build runners, and arbitrary interpreters are blocked regardless of how they are spelled.
- **Unknown tools:** an unknown tool (not in `WRITE_TOOLS` or `READ_ONLY_TOOLS`) with a `path` parameter is blocked in Plan mode.
- These are guardrails, not an OS sandbox; they cover Pi's built-in tools, not every MCP or third-party tool.

## Regression checks

Requires the installed Pi runtime and Node with TypeScript stripping. From the extension directory:

```sh
npm test
```

Or from the repo root:

```sh
node --experimental-strip-types --test extensions/utils.test.ts extensions/index.test.ts
```

Or against the installed copy:

```sh
node --experimental-strip-types --test ~/.pi/agent/extensions/plan-mode/utils.test.ts ~/.pi/agent/extensions/plan-mode/index.test.ts
```

The tests locate Pi through local package resolution, the legacy agent-profile npm path, or the `pi` executable on PATH (including a global install independent of the active Node/npm prefix). Lifecycle tests load the extension through Pi's real loader, use a disposable custom profile under `/tmp`, and mock UI/session replacement. They cover path allocation and expansion, save validation, that approval does not open a custom preview, the four action choices, approval drift, cancellation, handoff (including Pi's late setup callback), resume, `--plan`, `/plan status`, configurable scratch root (`PI_PLAN_SCRATCH_DIR` absolute/relative/overlap), and `lastAction` breadcrumbs. New regressions cover verbatim input, sources, commands, attachments, idempotence, original-input approval safety, brainstorming/no-quota instructions, conversation-based readiness and detailed presentation. A real Pi SDK session with an in-memory session and local fake response stream checks what the virtual router and provider actually receive, including image preservation, interactive/RPC input, steering/follow-ups, a read-tool continuation, preserved system/project guidance, no new synthetic planning turns, and unhinted Build input. It does not prove the installed router will choose high. Shell tests classify command strings; they never execute destructive examples.

## Manual smoke tests

The lifecycle tests fake session-entry ordering, the thinking level, session replacement, and `agent_settled` timing (see the fidelity notes in `index.test.ts`). After a Pi upgrade, run these four ordering-sensitive paths by hand in a real Pi session to confirm the fakes still match Pi's behaviour:

1. **New-session handoff ordering:** enter `/plan`, save a plan, call `plan_exit`, choose **Implement in a new session**. Expected: the status indicator shows `plan`, the thinking indicator shows high, a fresh session starts automatically (via the dispatched `/plan-handoff`) in mode `build`, and the first implementation prompt references the saved plan path.
2. **Branch/tree resume:** in a plan-mode session, navigate to a previous branch in the session tree. Expected: the status indicator updates to match the restored branch, the restored branch's plan path is reattached, the thinking level is restored (high while in plan mode), and `before_agent_start` adds the `[PLAN MODE ACTIVE]` system-prompt section without creating another user turn.
3. **`--plan` flag on startup:** start Pi with `--plan`. Expected: mode is `plan` on the first turn, the thinking indicator shows high, and the status indicator shows `plan`.
4. **Cancel during handoff selector:** call `plan_exit`, choose **Implement in a new session**, then cancel the new session (for example Esc on the session-start confirmation). Expected: `pendingHandoff` stays true, no implementation session starts, and `/plan-handoff` can be re-run manually to retry the switch.

Each outcome is concrete enough to verify directly against the on-screen status indicator, thinking indicator, and the session that is (or is not) started.
