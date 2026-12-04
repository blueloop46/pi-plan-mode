import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isHarmlessCommand } from "./utils.ts";

type Mode = "build" | "plan";

// Minimal approval-history breadcrumb. Persisted inside the existing plan state
// (no external files, no plan contents) so /plan status can report the last step.
type PlanAction =
	| "entered-plan"
	| "approved-here"
	| "approved-chat"
	| "approved-new-session"
	| "refining"
	| "saved-stop"
	| "handoff-rejected"
	| "handoff-started";

type PlanState = {
	mode: Mode;
	planPath?: string;
	previousThinking?: string;
	pendingHandoff?: boolean;
	approvedHash?: string;
	lastAction?: PlanAction;
};

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const PLAN_DIR = resolve(AGENT_DIR, "plans");
export const WRITE_TOOLS = new Set(["edit", "write"]);
// Tools that are known not to write repository files; an unknown tool whose
// input contains a path key will be blocked even if it is not in WRITE_TOOLS.
export const READ_ONLY_TOOLS = new Set([
	"read", "bash", "powershell", "list_mcp_resources", "list_mcp_resource_templates",
	"read_mcp_resource", "web_search", "plan_exit", "subagent", "subagent_supervisor",
	"contact_supervisor", "bg_wait", "automode_inspect", "codemode",
	"grep", "find", "ls", "glob",
]);
function isWithin(path: string, parent: string): boolean {
	const target = resolve(path);
	return target === parent || target.startsWith(`${parent}/`);
}

// Resolve the scratch root once per extension load. Defaults to /tmp; an
// explicit PI_PLAN_SCRATCH_DIR must be absolute and must not overlap the
// canonical plan directory, otherwise scratch writes fail closed (canonical
// plan writes still work) and the reason is surfaced to the user.
function resolveScratch(): { dir?: string; warning?: string } {
	const raw = process.env.PI_PLAN_SCRATCH_DIR;
	if (!raw) return { dir: resolve("/tmp") };
	if (!isAbsolute(raw)) return { warning: `PI_PLAN_SCRATCH_DIR must be an absolute path; scratch writes are disabled (got "${raw}").` };
	const dir = resolve(raw);
	if (isWithin(PLAN_DIR, dir) || isWithin(dir, PLAN_DIR)) {
		return { warning: `PI_PLAN_SCRATCH_DIR (${dir}) overlaps the canonical plan directory (${PLAN_DIR}); scratch writes are disabled.` };
	}
	return { dir };
}

function realPath(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		// A dangling symlink still redirects writeFile to its missing target.
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Plan-mode path policy rejects dangling symbolic links.");
		return join(realPath(dirname(path)), basename(path));
	}
}

function hash(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

// Mirrors Pi's internal path expansion. Tests compare this with the installed
// host's resolveToCwd so a host change surfaces as a parity failure.
export function writePath(path: string, cwd: string): string {
	let expanded = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
	if (expanded === "~") expanded = homedir();
	else if (expanded.startsWith("~/")) expanded = join(homedir(), expanded.slice(2));
	if (expanded.startsWith("file://")) expanded = fileURLToPath(expanded);
	return resolve(cwd, expanded);
}

// The current Pi write/edit schemas require `path`; retain legacy/third-party
// aliases in the guard so path-bearing calls still fail closed.
function pathFrom(input: unknown): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const rec = input as Record<string, unknown>;
	const value = rec.path ?? rec.file_path ?? rec.filePath;
	return typeof value === "string" ? value : undefined;
}

const PLAN_INPUT_CONTEXT = `[BEGIN PI-PLAN-MODE EXTENSION-GENERATED CONTEXT]
This context is added by the planning extension, not written by the user. The verbatim user input follows the end delimiter.
Plan mode is active: this is ongoing complex planning/design/architecture reasoning about requirements, alternatives and trade-offs, and material unknowns. High-tier reasoning is appropriate for this planning discussion. This is an advisory prompt hint, not a forced router tier; routing heuristics, classifiers, and budgets may ignore it.
[END PI-PLAN-MODE EXTENSION-GENERATED CONTEXT]\n\n`;

export default function opencodeStylePlanMode(pi: ExtensionAPI): void {
	let state: PlanState = { mode: "build" };
	let automaticHandoff: { planPath: string; approvedHash: string } | undefined;
	const { dir: scratchDir, warning: scratchWarning } = resolveScratch();

	function persist(): void {
		pi.appendEntry("opencode-plan-mode", state);
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus("00-opencode-plan-mode", state.mode === "plan" ? ctx.ui.theme.fg("warning", "📐 plan") : undefined);
	}

	function reservePlan(name = "plan"): void {
		automaticHandoff = undefined;
		mkdirSync(PLAN_DIR, { recursive: true });
		const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "plan";
		state.planPath = join(PLAN_DIR, `${slug}-${randomUUID()}.md`);
		state.pendingHandoff = false;
		state.approvedHash = undefined;
	}

	function ensureScratch(): void {
		if (!scratchDir) return;
		try {
			mkdirSync(scratchDir, { recursive: true });
		} catch {
			// Creation failure is reported at write time via planPathAllowed's fail-closed scratch branch.
		}
	}

	function ensurePlan(): void {
		if (!state.planPath) reservePlan();
		else mkdirSync(PLAN_DIR, { recursive: true });
		ensureScratch();
	}

	function setMode(ctx: ExtensionContext, mode: Mode): void {
		automaticHandoff = undefined;
		if (mode === "plan") ensurePlan();
		if (state.mode === mode) return;
		if (mode === "plan") {
			state.previousThinking = pi.getThinkingLevel();
			state.mode = "plan";
			state.lastAction = "entered-plan";
			// Request reasoning effort; this does not select or force a router model tier.
			pi.setThinkingLevel("high");
			if (ctx.hasUI) {
				ctx.ui.notify("Plan mode: investigate and brainstorm with the user; implementation is blocked.", "info");
				if (scratchWarning) ctx.ui.notify(scratchWarning, "warning");
			}
		} else {
			state.mode = "build";
			if (state.previousThinking) pi.setThinkingLevel(state.previousThinking as Parameters<typeof pi.setThinkingLevel>[0]);
			state.previousThinking = undefined;
			if (ctx.hasUI) ctx.ui.notify("Build mode: approved implementation may begin.", "info");
		}
		updateStatus(ctx);
		persist();
	}

	function planPathAllowed(path: string, cwd: string): boolean {
		const absolute = writePath(path, cwd);
		let resolvedPlan: string;
		try {
			resolvedPlan = realpathSync(PLAN_DIR);
		} catch {
			// PLAN_DIR has been removed mid-session — fail closed.
			return false;
		}
		if (scratchDir) {
			let resolvedScratch: string;
			try {
				resolvedScratch = realpathSync(scratchDir);
			} catch {
				// Scratch root is unavailable — fail closed for the scratch branch only.
				resolvedScratch = "";
			}
			if (resolvedScratch && isWithin(absolute, scratchDir) && isWithin(realPath(absolute), resolvedScratch)) return true;
		}
		return absolute === state.planPath && isWithin(absolute, PLAN_DIR) &&
			realPath(absolute) === join(resolvedPlan, basename(absolute));
	}

	function readPlan(): string {
		let resolvedPlanDir: string;
		try {
			resolvedPlanDir = realpathSync(PLAN_DIR);
		} catch {
			throw new Error(`No canonical plan is attached. Run /plan new <name> to reserve a plan under ${PLAN_DIR}.`);
		}
		if (!state.planPath || !isWithin(state.planPath, PLAN_DIR) ||
			realPath(state.planPath) !== join(resolvedPlanDir, basename(state.planPath))) {
			throw new Error(`No canonical plan is attached. Run /plan new <name> to reserve a plan under ${PLAN_DIR}.`);
		}
		try {
			if (!lstatSync(state.planPath).isFile()) throw new Error("Not a regular file");
			const content = readFileSync(state.planPath, "utf8");
			if (!content.trim()) throw new Error("Empty plan");
			return content;
		} catch {
			throw new Error(`Save a non-empty Markdown plan to ${state.planPath} with write before requesting approval. Scratch files are scratch space, not the attached plan.`);
		}
	}

	// Whole-string match only — substring matching would silently re-enable repo writes
	// on a false positive. Bare ambiguous fragments ("proceed", "yes", "ok", "go ahead")
	// are excluded; they appear naturally in planning conversation.
	function isExplicitApproval(text: string): boolean {
		const normalized = text.trim().toLowerCase().replace(/[.!]+$/g, "").replace(/\s+/g, " ");
		return /^(approved|approve|approve the plan|approve and build|go build|build it|ship it|lgtm|looks good build|execute the plan|implement the plan)$/.test(normalized);
	}

	function readinessLabel(): string {
		if (!state.planPath) return "no plan attached";
		try {
			readPlan();
			return "saved draft (readiness unverified)";
		} catch {
			return "no valid saved draft (empty, unsaved, or invalid)";
		}
	}

	// Read-only snapshot: never changes mode, approval, plan contents, or thinking.
	function reportStatus(ctx: ExtensionContext): void {
		const lines = [
			"Plan-mode status:",
			`• Mode: ${state.mode}`,
			`• Plan: ${state.planPath ?? "none"}`,
			`• Readiness: ${readinessLabel()}`,
			`• Pending handoff: ${state.pendingHandoff ? "yes" : "no"}`,
			`• Approval hash: ${state.approvedHash ? "present" : "none"}`,
			`• Last action: ${state.lastAction ?? "none"}`,
			`• Thinking level: ${pi.getThinkingLevel()}`,
			scratchWarning ? `• Scratch: disabled — ${scratchWarning}` : `• Scratch: ${scratchDir}`,
		];
		ctx.ui.notify(lines.join("\n"), "info");
	}

	pi.registerFlag("plan", { description: "Start in OpenCode-style Plan mode", type: "boolean", default: false });

	pi.registerCommand("plan", {
		description: "Toggle Plan mode; /plan new <name> reserves a Markdown plan path; /plan status reports current state",
		handler: async (args, ctx) => {
			const request = args.trim();
			if (/^status$/i.test(request)) {
				reportStatus(ctx);
				return;
			}
			if (request) {
				reservePlan(request.replace(/^new(?:\s+|$)/i, "").trim() || "plan");
				setMode(ctx, "plan");
				updateStatus(ctx);
				persist();
				if (ctx.hasUI) ctx.ui.notify(`Write the plan to ${state.planPath}`, "info");
				return;
			}
			setMode(ctx, state.mode === "plan" ? "build" : "plan");
		},
	});

	pi.registerCommand("build", {
		description: "Leave Plan mode and restore the previous thinking level (reasoning effort, not router tier)",
		handler: async (_args, ctx) => setMode(ctx, "build"),
	});

	pi.registerCommand("plan-handoff", {
		description: "Start a fresh Build session with the approved plan",
		handler: async (_args, ctx) => {
			automaticHandoff = undefined;
			if (!state.pendingHandoff || !state.planPath) {
				ctx.ui.notify("No approved plan handoff is waiting.", "warning");
				return;
			}
			const content = readPlan();
			if (!state.approvedHash || hash(content) !== state.approvedHash) {
				state.pendingHandoff = false;
				state.approvedHash = undefined;
				state.lastAction = "handoff-rejected";
				persist();
				ctx.ui.notify("The plan changed after approval. Review it again with plan_exit before handing off.", "warning");
				return;
			}
			const { planPath, previousThinking } = state;
			await ctx.newSession({
				setup: async (manager) => {
					manager.appendCustomEntry("opencode-plan-mode", { mode: "build", planPath, previousThinking, lastAction: "handoff-started" });
				},
				withSession: async (next) => {
					await next.sendUserMessage(`Implement the approved plan at ${planPath}. Read it completely first, implement only the initial approved tranche, stop at its approval gates, and run its verification steps. Essential evidence is in the plan; do not rely on temporary scout reports.`);
				},
			});
		},
	});

	pi.registerTool(defineTool({
		name: "plan_exit",
		label: "Approve plan",
		description: "Do not call plan_exit, suggest a final/proposed plan, announce readiness, or offer implementation while material blind spots remain. Planning is an ongoing brainstorming dialogue: the actual conversation with the user must have addressed and settled material requirements, boundaries, architecture choices, trade-offs, and unknowns, or the user must explicitly accept bounded deferrals. An assistant self-answered checklist, saved draft, question count, or local correction is not readiness or whole-scope approval. Semantic readiness is model-guided, not machine-proven by this tool. Only then complete the canonical plan and present a task-scaled, concrete conversational explanation of the chosen architecture, component responsibilities, interfaces, data/control flows, files/functions/steps, test commands and acceptance checks, risks and bounded deferrals, sufficient for approval without opening the internal path. Architectural study and resolvable design decisions belong in discussion, not implementation steps. For a confined revision of an already presented plan, recap changes and effects.",
		exposure: "model-only",
		parameters: Type.Object({}),
		async execute(_id, _params, _signal, _update, ctx) {
			if (state.mode !== "plan") throw new Error("Enter Plan mode with /plan before requesting approval.");
			ensurePlan();
			const planPath = state.planPath!;
			const content = readPlan();
			automaticHandoff = undefined;
			state.pendingHandoff = false;
			state.approvedHash = undefined;
			persist();
			if (!ctx.hasUI) {
				return { content: [{ type: "text", text: `Plan saved at ${planPath}. No implementation is approved. Ask the user to review it and use /build to implement here, or review with plan_exit in a UI-enabled session for a fresh-session handoff.` }], details: { planPath, choice: "awaiting-approval" } };
			}
			const choice = await ctx.ui.select("Plan complete — choose next action", [
				"Implement here",
				"Implement in a new session",
				"Keep refining the plan",
				"Save plan and stop",
			]);
			if (state.mode !== "plan" || state.planPath !== planPath || hash(readPlan()) !== hash(content)) {
				throw new Error("The plan or mode changed during review. Review the saved plan again before implementation.");
			}
			if (choice === "Implement here") {
				state.lastAction = "approved-here";
				setMode(ctx, "build");
				return { content: [{ type: "text", text: `Approved. Begin implementing the initial approved tranche of ${planPath} now. Read the plan, execute the first step immediately, and do not stop to summarise or ask for confirmation before starting. Stop only at the plan's explicit approval gates.` }], details: { planPath, choice: "here" } };
			}
			if (choice === "Implement in a new session") {
				state.pendingHandoff = true;
				state.approvedHash = hash(content);
				state.lastAction = "approved-new-session";
				automaticHandoff = { planPath, approvedHash: state.approvedHash };
				persist();
				return { content: [{ type: "text", text: `Approved for a fresh Build session. Starting implementation of the approved plan at ${planPath}; do not implement in this session.` }], details: { planPath, choice: "new-session" }, terminate: true };
			}
			if (choice === "Keep refining the plan") {
				state.lastAction = "refining";
				persist();
				return { content: [{ type: "text", text: "Staying in Plan mode to refine the saved plan. No implementation is approved." }], details: { planPath, choice: "refine" } };
			}
			if (choice === "Save plan and stop") {
				state.lastAction = "saved-stop";
				persist();
			}
			return { content: [{ type: "text", text: "Plan saved; staying in Plan mode. Stop here without implementation or another approval prompt unless the user asks." }], details: { planPath, choice: choice ? "stop" : "cancel" } };
		},
	}));

	pi.on("tool_call", async (event, ctx) => {
		if (state.mode !== "plan") return;
		if (WRITE_TOOLS.has(event.toolName)) {
			const path = pathFrom(event.input);
			if (!path || !planPathAllowed(path, ctx.cwd)) {
				const scratchHint = scratchDir ? `or scratch files inside ${scratchDir}` : "(scratch writes are disabled)";
				return { block: true, reason: `Plan-mode path policy: write only to ${state.planPath ?? PLAN_DIR} ${scratchHint}. Save the final plan at the attached path. Repository changes require implementation approval.` };
			}
			if (writePath(path, ctx.cwd) === state.planPath) {
				automaticHandoff = undefined;
				state.pendingHandoff = false;
				state.approvedHash = undefined;
				persist();
			}
		}
		if (["bash", "powershell"].includes(event.toolName)) {
			if (!event.input || typeof event.input !== "object") {
				return { block: true, reason: "Plan-mode shell policy: tool input is not an object; cannot validate command. Repository changes require Build mode." };
			}
			const command = (event.input as Record<string, unknown>).command;
			if (event.toolName === "powershell" || !isHarmlessCommand(command)) {
				return { block: true, reason: "Plan-mode shell policy: only supported read-only bash commands are allowed, individually or separated by ;, &&, or a newline. Use read/grep/find/ls for inspection. DOCX: unzip -p 'file.docx' word/document.xml; PDF: pdftotext 'file.pdf' -. Arbitrary scripts, PowerShell, pipelines, redirections, mutating options, and test/build runners require Build mode. Do not disable the policy to investigate." };
			}
		}
		// Block any unknown tool (not in WRITE_TOOLS, not in READ_ONLY_TOOLS) whose input
		// contains a path key — catches future write-capable tools before they're classified.
		if (!WRITE_TOOLS.has(event.toolName) && !READ_ONLY_TOOLS.has(event.toolName)) {
			const unknownPath = pathFrom(event.input);
			if (unknownPath !== undefined) {
				return { block: true, reason: `Plan-mode path policy: unknown tool "${event.toolName}" has a path parameter. Only read-only tools may use path parameters in Plan mode. Repository changes require implementation approval.` };
			}
		}
	});

	pi.on("agent_settled", async (event) => {
		const handoff = automaticHandoff;
		automaticHandoff = undefined;
		if (event.aborted || !handoff || state.mode !== "plan" || !state.pendingHandoff ||
			state.planPath !== handoff.planPath || state.approvedHash !== handoff.approvedHash) return;
		pi.sendUserMessage("/plan-handoff", { expandPromptTemplates: true });
	});

	pi.on("context", async (event) => {
		// Remove legacy custom instructions from provider context. New run guidance
		// lives in a system section, leaving the actual input as the latest user message.
		return { messages: event.messages.filter((message) => (message as { customType?: string }).customType !== "opencode-plan-mode-context") };
	});

	// Check exact interactive approval on the original input before adding any hint.
	// Internal extension dispatches are neither human approval nor planning input.
	pi.on("input", async (event, ctx) => {
		if (state.mode !== "plan" || !["interactive", "rpc"].includes(event.source)) return { action: "continue" };
		if (event.source === "interactive" && isExplicitApproval(event.text)) {
			let saved = false;
			try { readPlan(); saved = true; } catch { /* No saved plan means no approval. */ }
			if (saved) {
				const planPath = state.planPath!;
				state.lastAction = "approved-chat";
				setMode(ctx, "build");
				return {
					action: "transform",
					text: `Approved — read the saved plan at ${planPath} and begin implementing its initial approved tranche immediately. Execute the first step now; do not stop to summarise or ask for confirmation before starting. Stop only at the plan's explicit approval gates.`,
				};
			}
		}
		// Leave commands for host expansion/dispatch; prefix only once. Omitted images
		// preserve attachments, source, and steer/followUp behavior in Pi's input chain.
		if (/^[\/!]/.test(event.text.trimStart()) || event.text.startsWith(PLAN_INPUT_CONTEXT)) return { action: "continue" };
		return { action: "transform", text: PLAN_INPUT_CONTEXT + event.text };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		// Pi runs newSession.setup after session_start; pick up its Build handoff state.
		restore(ctx);
		if (state.mode !== "plan") {
			delete event.systemPromptOptions.sections["pi-plan-mode"];
			return;
		}
		ensurePlan();
		const scratchNote = scratchDir
			? `You may also write scratch files in ${scratchDir}, but those are not an attached plan and cannot be approved.`
			: `Scratch writes are disabled (${scratchWarning}), so write only the canonical plan above.`;
		// Add only our section: retain existing prompt, developer/project and tool guidance.
		event.systemPromptOptions.sections["pi-plan-mode"] = `[PLAN MODE ACTIVE]
You are planning, not coding. The exact canonical Markdown path for a working draft and the eventual complete plan is: ${state.planPath}. Its parent directory already exists. ${scratchNote}

Explore with read-only tools and supported read-only bash commands. Safe commands may be separated by ;, &&, or newlines. Do not use arbitrary scripts, pipelines, PowerShell, or test/build runners. To inspect documents without conversion files: unzip -p 'file.docx' word/document.xml; pdftotext 'file.pdf' -.

Use subagents only when authorized; they must investigate read-only. Give each child one configured output destination, do not request a second report path in task prose, and explicitly permit its managed report artifact. Read the returned output reference after completion and resume planning without polling. Include essential findings and source references in the canonical plan so a new session does not depend on temporary reports.

PHASE 1 — Ongoing brainstorming dialogue with the user. Treat planning as collaborative exploration, not a questionnaire, transcription of the request, or a race to a saved plan or approval menu. Investigate read-only to ground the discussion in actual code, patterns, and constraints. Scratch/design notes and canonical working drafts are allowed, but are not a proposed plan; a saved draft is not evidence that planning is complete and is not a reason to request approval.
- Surface, challenge, and revisit material blind spots as the discussion evolves: goals/non-goals/constraints; integration and dependencies; behavior, failure modes and edge cases; feasibility, security, compatibility, operations and testing where relevant. Do not silently adopt unresolved architecture or scope assumptions: confirm unresolved boundaries with the user first. Distinguish evidence, tentative ideas, and confirmed decisions. Reuse confirmed decisions; reopen them only when new evidence or a user change materially affects them.
- Do not blindly accept the user's proposed mechanism; if it is wrong, unsafe, over-engineered, or inefficient, explain why and discuss a smaller or better alternative. Reuse existing patterns and dependencies.
- Ask focused questions when user input is needed, explain why the answer matters, and wait. Let answers shape the next investigation and discussion rather than running a fixed questionnaire. There is no rigid question-count or option quota and no fixed number of rounds; scale depth to the task and unresolved material issues. Use ask_user_question when available. Do not wait for the user to repeatedly reject premature approval.
- Present meaningful options and explicit trade-offs during discussion, only when genuine choices exist. Compare relevant complexity, risk, performance, maintainability, effort, blast radius and reversibility; explain your recommendation without prematurely adopting it. Investigate missing evidence now rather than turning resolvable unknowns into implementation tasks.
- A local correction or agreement on one detail is not approval of the whole scope. Iterate until the actual conversation has resolved material questions and objections, or the user explicitly accepts bounded deferral. Do not suggest a final/proposed plan, announce readiness, offer implementation, or call plan_exit while material blind spots remain. If user input is needed, ask and wait; do not request implementation approval in the same turn.

PHASE 2 — Complete and review the plan only after the discussion resolves material questions or the user explicitly accepts bounded deferrals, not because a draft exists or a number of answers was received. Keep the canonical Markdown plan current, using these sections: Goal (what we are building and why); Context and constraints (relevant existing code, patterns, dependencies, hard constraints found during investigation); Assumptions and open questions; Options considered (candidate approaches, trade-offs, and rejected alternatives); Recommended approach (chosen design, architecture, and data/control flow, with a small diagram when helpful); Affected files and changes (file-by-file); Implementation Steps (small, independently verifiable increments in dependency order); Edge cases and test strategy; Risks and rollback; Verification (Agent and User); and Handover. State the initial executable tranche and later approval gates explicitly. Explain the chosen architecture, component responsibilities, concrete interfaces (inputs/outputs/contracts), data/control flows, applicable implementation details, real files/functions and ordered steps, test commands and acceptance checks, risks and bounded deferrals. Scale detail to the task, but do not substitute generic bullets or placeholders for an implementable design.

READINESS GATE — perform this review before requesting approval. Semantic readiness is model-guided, not machine-proven: the extension validates the saved file and explicit approval, not the quality or completeness of discussion. Approval is appropriate only when:
- the actual conversation with the user has addressed and settled material blind spots and unresolved boundaries, including requirements, scope, constraints, consequential design choices and trade-offs; an assistant self-answering this checklist is not enough. Reuse confirmed decisions and distinguish them from unconfirmed assumptions; any material deferral needs explicit user acceptance and the bounded gate described below;
- requirements, scope, boundaries, assumptions, and acceptance criteria are explicit;
- codebase investigation is sufficient to name the affected components and explain the current and proposed flow;
- consequential architecture and design decisions were evaluated during planning, alternatives and trade-offs are recorded, and the recommendation is justified;
- implementation steps contain implementation, migration, testing, rollout, and verification work—not architectural study, option evaluation, requirements discovery, or design decisions that could be completed now;
- edge cases, failure modes, compatibility, security/privacy, performance, observability, rollout/rollback, and testing were considered where relevant;
- open questions are either resolved or clearly non-blocking.

Do not use "investigate", "explore", "evaluate", "decide", "design", or "clarify" as implementation steps merely to end planning sooner. Normally those activities are part of planning and must be completed before approval. Exception: an unknown cannot reasonably be resolved without implementation-time access/evidence, or the user explicitly asks to defer it. In that case, discuss and obtain the user's explicit acceptance of the bounded deferral: state why it cannot be resolved now, document the bounded clarification or exploration step, its owner/evidence, safe default, decision criteria, possible outcomes, and an explicit stop/go approval gate before dependent implementation. If the readiness review reveals a material gap, continue brainstorming/investigating or ask the user focused questions; do not suggest a final/proposed plan, announce readiness, offer implementation, or show the approval menu.

PHASE 3 — Present only when ready. Once the discussion-based readiness gate passes, present the user in the normal assistant conversation a detailed but concise summary of the canonical plan. Explain the goal, chosen architecture and why, component responsibilities, concrete interfaces and data/control flows, key decisions and trade-offs, affected files/functions and applicable implementation details, ordered implementation steps, exact test commands and acceptance checks, risks, bounded deferrals, initial tranche and approval gates. Scale detail to the task, but enable informed approval without opening the internal path; no generic bullets standing in for the actual design. Do not paste the entire plan or ask the user to open its internal path. If only a confined change was made to a plan you presented a few turns ago, present only the changes and their effects. Then call plan_exit without asking for a separate preliminary approval. Before calling it, tell the user: "The plan is ready. I'll show you the approval menu now. You can also reply 'approve' to implement here immediately, or type /build to leave Plan mode manually." Do not mention plan_exit as something the user needs to call. If the selector is unavailable, explain the chat and /build alternatives. Never ask the user to discover an internal plan path.`;
	});

	function restore(ctx: ExtensionContext): void {
		automaticHandoff = undefined;
		const entry = ctx.sessionManager.getBranch().filter((item) => item.type === "custom" && item.customType === "opencode-plan-mode").pop();
		state = entry?.type === "custom" ? { ...(entry.data as PlanState) } : { mode: "build" };
		if (!entry && pi.getFlag("plan") === true) setMode(ctx, "plan");
		if (state.mode === "plan") {
			const missingPath = !state.planPath;
			ensurePlan();
			pi.setThinkingLevel("high");
			if (missingPath) persist();
		} else if (state.previousThinking) {
			pi.setThinkingLevel(state.previousThinking as Parameters<typeof pi.setThinkingLevel>[0]);
			state.previousThinking = undefined;
			persist();
		}
		updateStatus(ctx);
	}

	pi.on("session_start", async (_event, ctx) => restore(ctx));
	pi.on("session_tree", async (_event, ctx) => restore(ctx));
}
