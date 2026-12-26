import { describe, expect, test } from "bun:test";

import type { OpenEscalationStep, UpcomingEscalationStep } from "./manual";
import { groupOpenSteps, groupUpcomingSteps, groupWindow, upcomingRecipient, upcomingStepId, upcomingWindow } from "./step_groups";

const NOW = "2026-12-01T10:00:00.000Z";
const hours = (h: number) => new Date(Date.parse(NOW) + h * 3_600_000).toISOString();
const REGISTRAR = { name: "Global Domain Group", address: "abuse@globaldomaingroup.com" };

let next = 0;
function step(overrides: Partial<UpcomingEscalationStep> = {}): UpcomingEscalationStep {
	next += 1;
	return { key: `route:${next}:1`, step: "follow_up", advanced: false, due: false, to: REGISTRAR, targetId: String(next), at: hours(8), target: `panel.site${next}.xyz`, provider: "Global Domain Group", caseHref: `/reports/${next}`, ...overrides };
}
const shape = (groups: ReturnType<typeof groupUpcomingSteps>) => groups.map((group) => group.steps.map((member) => member.target));

describe("grouping the upcoming escalation steps", () => {
	test("follow-ups of many sites to one mailbox on one day are one group, in the order of their soonest step", () => {
		const steps = [step({ at: hours(2) }), step({ at: hours(8) }), step({ at: hours(13.9) })];
		const [group] = groupUpcomingSteps(steps);
		expect(shape(groupUpcomingSteps(steps))).toEqual([steps.map((member) => member.target)]);
		expect(groupWindow(group!.steps, NOW)).toBe("in 2h – 14h");
		expect(groupWindow([steps[1]!], NOW)).toBe("in 8h");
	});

	test("a group's key comes from the steps alone: the clock moving keeps the group, and the row with its state", () => {
		const steps = [step({ at: hours(8) }), step({ at: hours(8.6) })];
		const keys = (now: string) => groupUpcomingSteps(steps).map((group) => [group.key, groupWindow(group.steps, now)]);
		const later = new Date(Date.parse(NOW) + 37 * 60_000).toISOString();
		expect(keys(NOW)[0]![0]).toBe(keys(later)[0]![0]);
		expect(keys(NOW)[0]![1]).not.toBe(keys(later)[0]![1]);
	});

	test("the same mailbox on different days splits; due steps group apart from those not due yet", () => {
		const today = step({ at: hours(8) });
		const tomorrow = step({ at: hours(20) });
		const later = [step({ at: hours(60) }), step({ at: hours(61) })];
		const due = [step({ at: hours(-1), due: true }), step({ at: hours(-30), due: true })];
		const groups = groupUpcomingSteps([...due, today, tomorrow, ...later]);
		expect(shape(groups)).toEqual([due.map((member) => member.target), [today.target], [tomorrow.target], later.map((member) => member.target)]);
		expect(groups.map((group) => groupWindow(group.steps, NOW))).toEqual(["due", "in 8h", "in 20h", "in 3d"]);
	});

	test("different mailboxes, and different step kinds to one mailbox, split", () => {
		const registrar = step();
		const host = step({ to: { name: "Host", address: "abuse@host.example" }, provider: "Host" });
		const nextContact = step({ step: "next_contact" });
		const second = step();
		expect(shape(groupUpcomingSteps([registrar, host, nextContact, second]))).toEqual([[registrar.target, second.target], [host.target], [nextContact.target]]);
	});

	test("steps of the whole site group by kind and day; a form channel is its own recipient", () => {
		const oversight = [step({ step: "oversight", to: undefined, provider: undefined }), step({ step: "oversight", to: undefined, provider: undefined })];
		const exhausted = step({ step: "exhausted", to: undefined, provider: undefined });
		const form = step({ to: { name: "Registrar form", address: "https://registrar.example/abuse" } });
		const noChannel = step({ to: undefined });
		expect(shape(groupUpcomingSteps([...oversight, exhausted, form, noChannel]))).toEqual([oversight.map((member) => member.target), [exhausted.target], [form.target], [noChannel.target]]);
		expect(upcomingRecipient(form)).toBe("https://registrar.example/abuse");
		expect(upcomingRecipient(noChannel)).toBe("Global Domain Group");
		expect(upcomingRecipient(oversight[0]!)).toBeUndefined();
	});

	test("held and brought-forward steps group by when they go out, keeping their own state; a step's id is its target and key", () => {
		const held = step({ at: hours(8), heldUntil: hours(8) });
		const advanced = step({ at: hours(8.2), advanced: true });
		const [group] = groupUpcomingSteps([held, advanced]);
		expect(group!.steps).toEqual([held, advanced]);
		expect(upcomingStepId(held)).toBe(`${held.targetId}:${held.key}`);
		expect(upcomingWindow(held, NOW)).toBe("in 8h");
	});
});

describe("grouping the steps only the operator can take", () => {
	const open = (kind: OpenEscalationStep["kind"], id: number): OpenEscalationStep => ({ eventId: String(id), kind, reportId: String(id), target: `site${id}.example`, at: hours(-id), caseHref: `/reports/${id}` });

	test("only exhausted decisions in the same live campaign form a group", () => {
		const steps = [
			open("icann_complaint", 1), { ...open("decision", 2), campaignId: "123" }, open("retraction", 3),
			{ ...open("decision", 4), campaignId: "456" }, { ...open("decision", 5), campaignId: "123" },
			open("decision", 6), open("decision", 7), { ...open("icann_complaint", 8), campaignId: "456" },
		];
		expect(groupOpenSteps(steps).map((group) => group.steps.map((member) => member.eventId))).toEqual([["1"], ["2", "5"], ["3"], ["4"], ["6"], ["7"], ["8"]]);
	});
});
