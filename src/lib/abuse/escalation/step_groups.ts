import { untilText } from "../../submissions/report_view";
import type { OpenEscalationStep, UpcomingEscalationStep } from "./manual";

/** Steps the operator's queue shows, and acts on, as one row. */
export type StepGroup<T> = { key: string; steps: T[] };

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): StepGroup<T>[] {
	return [...Map.groupBy(items, keyOf)].map(([key, steps]) => ({ key, steps }));
}

/** An upcoming step's id, the same on the page and in the batch API's answer: its target and its key on the target's ladder. */
export function upcomingStepId(step: Pick<UpcomingEscalationStep, "targetId" | "key">): string {
	return `${step.targetId}:${step.key}`;
}

/** When an upcoming step goes out, as its row says it: due, or in how long (`untilText`: minutes, hours, then days). */
export function upcomingWindow(step: Pick<UpcomingEscalationStep, "due" | "at">, now: Date | string): string {
	return step.due ? "due" : untilText(step.at, now);
}

/** When a group of steps goes out: the window of its soonest step, to that of its latest when they differ. */
export function groupWindow(steps: ReadonlyArray<Pick<UpcomingEscalationStep, "due" | "at">>, now: Date | string): string {
	const first = upcomingWindow(steps[0]!, now);
	const last = upcomingWindow(steps.at(-1)!, now);
	return first === last ? first : `${first} – ${last.replace(/^in /, "")}`;
}

/** Whom an upcoming step reaches: its mailbox or channel, else its provider; a step of the whole site reaches no one yet. */
export function upcomingRecipient(step: Pick<UpcomingEscalationStep, "to" | "provider">): string | undefined {
	return step.to?.address ?? step.provider;
}

/**
 * The bucket of time a step falls in, from the step alone so a group keeps
 * its key, and the row its state, while the clock moves: due, else the UTC
 * calendar day it goes out.
 */
function dueBucket(step: Pick<UpcomingEscalationStep, "due" | "at">): string {
	return step.due ? "due" : step.at.slice(0, 10);
}

/**
 * The upcoming steps as the operator's queue lists them: the steps of one
 * kind that reach the same recipient on the same day (or are due) as one
 * group (the follow-ups of many sites reported to one registrar mailbox),
 * in the order of each group's soonest step.
 */
export function groupUpcomingSteps<T extends UpcomingEscalationStep>(steps: readonly T[]): StepGroup<T>[] {
	return groupBy(steps, (step) => [step.step, upcomingRecipient(step) ?? "", dueBucket(step)].join("\u0000"));
}

/**
 * The steps only the operator can take, as the queue lists them: every site
 * still online after its whole ladder as one decision; each ICANN complaint
 * and each retraction alone, as each has its own form or text.
 */
export function groupOpenSteps<T extends OpenEscalationStep>(steps: readonly T[]): StepGroup<T>[] {
	return groupBy(steps, (step) => (step.kind === "decision" ? "decision" : `${step.kind}:${step.eventId}`));
}
