import { describe, expect, test } from "bun:test";

import type { OpenEscalationStep, UpcomingEscalationStep } from "./manual";
import { groupOpenSteps, groupUpcomingSteps, upcomingRecipient, upcomingWindow } from "./step_groups";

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
	test("follow-ups of many sites to one mailbox in one window are one group, in the order of their soonest step", () => {
		const steps = [step({ at: hours(7.6) }), step({ at: hours(8) }), step({ at: hours(8.4) })];
		const groups = groupUpcomingSteps(steps, NOW);
		expect(shape(groups)).toEqual([steps.map((member) => member.target)]);
		expect(upcomingWindow(steps[0]!, NOW)).toBe("in 8h");
	});

	test("the same mailbox in different windows splits; due steps group apart from those not due yet", () => {
		const soon = step({ at: hours(8) });
		const later = step({ at: hours(9) });
		const days = [step({ at: hours(60) }), step({ at: hours(61) })];
		const due = [step({ at: hours(-1), due: true }), step({ at: hours(-5), due: true })];
		const groups = groupUpcomingSteps([...due, soon, later, ...days], NOW);
		expect(shape(groups)).toEqual([due.map((member) => member.target), [soon.target], [later.target], days.map((member) => member.target)]);
		expect(groups.map((group) => upcomingWindow(group.steps[0]!, NOW))).toEqual(["due", "in 8h", "in 9h", "in 3d"]);
	});

	test("different mailboxes, and different step kinds to one mailbox, split", () => {
		const registrar = step();
		const host = step({ to: { name: "Host", address: "abuse@host.example" }, provider: "Host" });
		const nextContact = step({ step: "next_contact" });
		const groups = groupUpcomingSteps([registrar, host, nextContact, step()], NOW);
		expect(shape(groups)).toEqual([[registrar.target, `panel.site${next}.xyz`], [host.target], [nextContact.target]]);
	});

	test("steps of the whole site group by kind and window; a form channel is its own recipient", () => {
		const oversight = [step({ step: "oversight", to: undefined, provider: undefined }), step({ step: "oversight", to: undefined, provider: undefined })];
		const exhausted = step({ step: "exhausted", to: undefined, provider: undefined });
		const form = step({ to: { name: "Registrar form", address: "https://registrar.example/abuse" } });
		const noChannel = step({ to: undefined });
		expect(shape(groupUpcomingSteps([...oversight, exhausted, form, noChannel], NOW))).toEqual([oversight.map((member) => member.target), [exhausted.target], [form.target], [noChannel.target]]);
		expect(upcomingRecipient(form)).toBe("https://registrar.example/abuse");
		expect(upcomingRecipient(noChannel)).toBe("Global Domain Group");
		expect(upcomingRecipient(oversight[0]!)).toBeUndefined();
	});

	test("held and brought-forward steps group by when they go out, keeping their own state", () => {
		const held = step({ at: hours(8), heldUntil: hours(8) });
		const advanced = step({ at: hours(8.2), advanced: true });
		const [group] = groupUpcomingSteps([held, advanced], NOW);
		expect(group!.steps).toEqual([held, advanced]);
	});
});

describe("grouping the steps only the operator can take", () => {
	const open = (kind: OpenEscalationStep["kind"], id: number): OpenEscalationStep => ({ eventId: String(id), kind, reportId: String(id), target: `site${id}.example`, at: hours(-id), caseHref: `/reports/${id}` });

	test("every decision is one group; each ICANN complaint stands alone", () => {
		const steps = [open("icann_complaint", 1), open("decision", 2), open("icann_complaint", 3), open("decision", 4)];
		expect(groupOpenSteps(steps).map((group) => group.steps.map((member) => member.eventId))).toEqual([["1"], ["2", "4"], ["3"]]);
	});
});
