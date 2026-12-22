import { agentGaveUp, browserTaskModel, runTask, type ChatModel, type StepLog, type TaskResult, type TaskSteering } from "../browser/task/agent";
import { redactedErrorText } from "../util/error_text";
import type { ExfiltrationCanaries } from "../exfiltration/types";
import type { SiteVisitTask } from "./visit_task";
import { DAY_MS } from "../util/date_time";
import { squash } from "../util/text";
import { isBrowserSessionFailure } from "../website/archive/errors";

/**
 * One thing the agent or a person who took the browser over did or
 * concluded, as the live log and the visit record show it. `actor` says
 * which; `selector` is the element acted on as a reader names it (the
 * agent's: its role and accessible name, `textbox "Email"`; a person's: the
 * element's description), `value` what was typed or chosen (the agent
 * enters synthetic values only; a person may type anything), `typedAs` the
 * `{{secret:NAME}}` placeholder (or made-up field) a value was entered as,
 * `page` the URL of the page the agent acted on, `failed` an agent action
 * the page refused (it changed nothing), `at` when it happened.
 */
export type VisitAgentAction = { id: string; kind: string; text: string; actor: "agent" | "human"; selector?: string; value?: string; typedAs?: string; page?: string; failed?: true; at?: string };

const SECRET_PLACEHOLDER = /^\{\{secret:(\w+)\}\}$/;

/**
 * The action with the synthetic value it put into the page. The agent's log
 * is redacted: a secret is its `{{secret:NAME}}` placeholder and the text says
 * "(secret entered)". The browser typed this visit's synthetic value of that
 * name, which belongs to no one, so the record and the live log state it.
 */
export function revealSyntheticSecret(action: VisitAgentAction, values: ExfiltrationCanaries): VisitAgentAction {
	const name = action.value?.match(SECRET_PLACEHOLDER)?.[1];
	const value = name && Object.hasOwn(values, name) ? values[name as keyof ExfiltrationCanaries] : undefined;
	if (!value) return action;
	return { ...action, text: action.text.replace("(secret entered)", JSON.stringify(value)), value, typedAs: action.value };
}

export type VisitAgentState =
	| { state: "completed"; output: unknown }
	| { state: "failed"; reason: string };

type VisitAgentRun = {
	task: SiteVisitTask;
	/** Browser-level CDP endpoint of the capture's browser (its second relay connection). */
	cdpEndpoint: string;
	/** The capture's tab: the agent continues there and never closes it. */
	targetId: string;
	/** Ends the walk (the visit's budget, or a cancelled job). */
	signal: AbortSignal;
	/** Pauses the walk while a person drives, and gives it their notes. */
	steering?: TaskSteering;
	onAction(action: VisitAgentAction): void;
};

/**
 * The agent that walks the site: started on the capture's own browser and
 * tab, so the recording sees every step it takes. It resolves when the walk
 * ends and never throws for what happens on the site.
 */
export type VisitAgent = (run: VisitAgentRun) => Promise<VisitAgentState>;

const MAX_ACTION_TEXT = 300;
const MAX_ACTION_VALUE = 2_000;

/**
 * What an action typed (`type`'s text) or chose (`select`'s values), as the
 * agent's log keeps it: the log is redacted, so a secret is its placeholder.
 */
function actionValue(args: Record<string, unknown>): string | undefined {
	const chosen = args.values ?? args.value;
	const value = typeof args.text === "string" ? args.text
		: Array.isArray(chosen) ? chosen.map(String).join(", ")
		: typeof chosen === "string" ? chosen
		: undefined;
	return value ? value.slice(0, MAX_ACTION_VALUE) : undefined;
}

/**
 * The step as the live log and the evidence read it: what the model
 * concluded, then each action's outcome with the element (as the agent's
 * observation named it, else its ref), the page and the value it acted
 * with. `at` is when the step's actions ended (the agent reports a step once
 * it acted).
 */
export function stepActions(step: StepLog, at: string): VisitAgentAction[] {
	const actions: VisitAgentAction[] = [];
	const thought = squash(step.thought);
	if (thought) actions.push({ id: `${step.step}`, kind: "thought", text: thought.slice(0, MAX_ACTION_TEXT), actor: "agent", at });
	step.actions.forEach((action, index) => {
		const ref = typeof action.args.ref === "string" && action.args.ref ? action.args.ref : undefined;
		// The outcome names the element by its ref (`clicked f3e4`), which means nothing outside the observation: a reader reads its name.
		const said = action.output.split("\n")[0]!.trim();
		const outcome = ref && action.target ? said.replace(new RegExp(`(?<![\\w-])${ref.replace(/[^\w]/g, "\\$&")}(?![\\w-])`), action.target) : said;
		const selector = action.target ?? ref;
		const value = actionValue(action.args);
		actions.push({
			id: `${step.step}.${index + 1}`, kind: action.tool, text: (outcome || action.tool).slice(0, MAX_ACTION_TEXT), actor: "agent",
			...(selector ? { selector } : {}), ...(value ? { value } : {}), ...(step.url ? { page: step.url } : {}), ...(action.ok ? {} : { failed: true as const }), at,
		});
	});
	return actions;
}

const TERMINAL_AGENT_TOOLS = new Set(["done", "fail", "needs_input"]);

/**
 * Returns the failure text if the task ended because the browser/CDP session
 * died underneath the agent (either named in the agent's final summary/report
 * or as the last non-terminal browser action with no later recovery).
 */
function browserSessionDeathReason(result: Pick<TaskResult, "result" | "summary" | "question" | "steps">): string | undefined {
	const stoppedReason = typeof (result.result as { stoppedReason?: unknown } | undefined)?.stoppedReason === "string"
		? (result.result as { stoppedReason: string }).stoppedReason
		: undefined;
	for (const candidate of [result.summary, result.question, stoppedReason]) {
		if (candidate && isBrowserSessionFailure(candidate)) return candidate;
	}
	const nonTerminal = result.steps.flatMap((step) => step.actions).filter((action) => !TERMINAL_AGENT_TOOLS.has(action.tool));
	const lastAction = nonTerminal.at(-1);
	if (lastAction && !lastAction.ok && isBrowserSessionFailure(lastAction.output)) {
		return lastAction.output;
	}
	return undefined;
}

/** Translates a browser task-agent result into a `VisitAgentState`. Dead CDP/browser sessions always fail instead of completing. */
export function interpretTaskResult(result: Pick<TaskResult, "status" | "result" | "summary" | "question" | "steps">): VisitAgentState {
	const sessionDeath = browserSessionDeathReason(result);
	if (sessionDeath) {
		return { state: "failed", reason: redactedErrorText(sessionDeath).slice(0, 500) };
	}
	if (result.status === "done") return { state: "completed", output: result.result };
	// The agent ending the walk itself (the flow ended, blocked the synthetic data, or asked
	// for something it could not give) is a finished visit; its reason is its report.
	if (agentGaveUp(result) || result.status === "needs_input") {
		return { state: "completed", output: { asksForPhone: false, blockedByChallenge: false, stoppedReason: (result.question ?? result.summary).slice(0, 300) } };
	}
	return { state: "failed", reason: redactedErrorText(`${result.status}: ${result.summary}`).slice(0, 500) };
}

/**
 * The browser task agent, attached to the capture's browser. Its model is
 * made on the first walk, so a capture that never visits never needs one.
 */
export function taskAgentVisit(model: () => ChatModel = () => browserTaskModel()): VisitAgent {
	return async (run) => {
		let result;
		try {
			result = await runTask({
				cdpEndpoint: run.cdpEndpoint,
				targetId: run.targetId,
				goal: run.task.goal,
				resultSchema: run.task.resultSchema,
				maxSteps: run.task.maxSteps,
				secrets: run.task.secrets,
				// The agent reads what the page only draws (a CAPTCHA's distorted text, an image puzzle, a canvas form).
				screenshots: true,
				// The tabs the site opened stay: the visit records the page the walk ended on after it ends.
				keepTab: true,
				// The visit's own budget ends the walk through `signal`.
				timeoutMs: DAY_MS,
				signal: run.signal,
				...(run.steering ? { steering: run.steering } : {}),
				model: model(),
				onStep: (step) => { for (const action of stepActions(step, new Date().toISOString())) run.onAction(action); },
			});
		} catch (error) {
			return { state: "failed", reason: redactedErrorText(error).slice(0, 500) };
		}
		return interpretTaskResult(result);
	};
}
