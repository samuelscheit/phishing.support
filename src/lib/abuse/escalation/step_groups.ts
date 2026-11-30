import { untilText } from "../../submissions/report_view";
import type { OpenEscalationStep, UpcomingEscalationStep } from "./manual";

/** Steps the operator's queue shows, and acts on, as one row. */
export type StepGroup<T> = { key: string; steps: T[] };

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): StepGroup<T>[] {
	return [...Map.groupBy(items, keyOf)].map(([key, steps]) => ({ key, steps }));
}

/** When an upcoming step goes out, as its row says it: due, or in how long (`untilText`: minutes, hours, then days). */
export function upcomingWindow(step: Pick<UpcomingEscalationStep, "due" | "at">, now: Date | string): string {
	return step.due ? "due" : untilText(step.at, now);
}

/** Whom an upcoming step reaches: its mailbox or channel, else its provider; a step of the whole site reaches no one yet. */
export function upcomingRecipient(step: Pick<UpcomingEscalationStep, "to" | "provider">): string | undefined {
	return step.to?.address ?? step.provider;
}

/**
 * The upcoming steps as the operator's queue lists them: the steps of one
 * kind that reach the same recipient in the same window as one group (the
 * follow-ups of many sites reported to one registrar mailbox), in the order
 * of each group's soonest step.
 */
export function groupUpcomingSteps<T extends UpcomingEscalationStep>(steps: readonly T[], now: Date | string): StepGroup<T>[] {
	return groupBy(steps, (step) => [step.step, upcomingRecipient(step) ?? "", upcomingWindow(step, now)].join("\u0000"));
}

/**
 * The steps only the operator can take, as the queue lists them: every site
 * still online after its whole ladder as one decision; each ICANN complaint
 * alone, as each is filed through its own form with its own text.
 */
export function groupOpenSteps<T extends OpenEscalationStep>(steps: readonly T[]): StepGroup<T>[] {
	return groupBy(steps, (step) => (step.kind === "decision" ? "decision" : `${step.kind}:${step.eventId}`));
}
