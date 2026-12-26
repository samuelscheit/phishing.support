import { describe, expect, test } from "bun:test";

import type { AbuseMailClassification } from "../abuse/schema";
import { outcomeBeforeWithdrawal, routeOutcomeOf, wasDelivered, type RouteFacts, type RouteMessageFact } from "./route_outcome";
import { at } from "./test_helpers";

const sent = (hours: number, correlationKey: string | null = "email-run:1"): RouteMessageFact => ({ direction: "outbound", kind: "report", status: "sent", classification: null, correlationKey, occurredAt: at(hours) });
const reply = (hours: number, classification: AbuseMailClassification | null, kind = "reply"): RouteMessageFact => ({ direction: "inbound", kind, status: "received", classification, correlationKey: null, occurredAt: at(hours) });
const facts = (overrides: Partial<RouteFacts>): RouteFacts => ({ routeType: "email", status: "awaiting_provider_reply", createdAt: at(-1), statusChanges: [], messages: [], unansweredDecisions: 0, ...overrides });

describe("routeOutcomeOf", () => {
	test("a delivered mail report without an answer is no reply, sent when the mail went out", () => {
		const outcome = routeOutcomeOf(facts({ messages: [sent(0)], statusChanges: [{ to: "awaiting_provider_reply", at: at(0.1) }] }));
		expect(outcome).toMatchObject({ verdict: "no_reply", sentAt: at(0), followUps: 0, outbound: 1, inbound: 0 });
		expect(outcome.firstReplyAt).toBeUndefined();
		expect(outcome.decisionAt).toBeUndefined();
	});

	test("an automatic receipt is the first reply; the later decision is the decision", () => {
		const outcome = routeOutcomeOf(facts({ status: "acknowledged", messages: [sent(0), reply(0.05, "ambiguous"), reply(30, "acknowledged")], statusChanges: [{ to: "awaiting_provider_reply", at: at(0) }] }));
		expect(outcome).toMatchObject({ verdict: "acknowledged", firstReplyAt: at(0.05), decisionAt: at(30), inbound: 2 });
	});

	test("the latest decisive answer wins, and a refusal turned into acceptance after a follow-up is overturned", () => {
		const outcome = routeOutcomeOf(facts({
			status: "provider_rejected",
			messages: [sent(0), reply(5, "rejected"), sent(6, "decision-follow-up:1:denied"), reply(20, "acknowledged")],
		}));
		expect(outcome).toMatchObject({ verdict: "acknowledged", decisionAt: at(5), followUps: 1, overturnedByFollowUp: true });
	});

	test("a stated action is its own verdict, and the receipts that follow it do not undo it", () => {
		const acted = routeOutcomeOf(facts({
			routeType: "provider_submission",
			status: "submitted",
			statusChanges: [{ to: "submitted", at: at(0) }],
			messages: [reply(0.1, "acknowledged", "notification"), reply(4, "action_taken", "provider_api"), reply(5, "acknowledged", "provider_api"), reply(6, "acknowledged", "notification")],
		}));
		expect(acted).toMatchObject({ verdict: "action_taken", firstReplyAt: at(0.1), decisionAt: at(4) });
		// A refusal after the action is a change of mind and wins, like any later decision.
		expect(routeOutcomeOf(facts({ messages: [sent(0), reply(2, "action_taken"), reply(9, "rejected")] })).verdict).toBe("rejected");
		// An action after a follow-up to a refusal turns it around.
		expect(routeOutcomeOf(facts({ messages: [sent(0), reply(5, "rejected"), sent(6, "decision-follow-up:1:x"), reply(6.05, "action_taken")] }))).toMatchObject({ verdict: "action_taken", overturnedByFollowUp: true });
	});

	test("a follow-up that changed nothing is not an overturn", () => {
		const outcome = routeOutcomeOf(facts({ messages: [sent(0), reply(5, "rejected"), sent(6, "decision-follow-up:1:x"), reply(9, "rejected")] }));
		expect(outcome).toMatchObject({ verdict: "rejected", followUps: 1, overturnedByFollowUp: false });
	});

	test("an acceptance before any follow-up is not an overturn", () => {
		expect(routeOutcomeOf(facts({ messages: [sent(0), reply(1, "acknowledged"), sent(2, "decision-follow-up:1:x")] })).overturnedByFollowUp).toBe(false);
	});

	test("a direct submission's report is its API call: every message we send is a follow-up", () => {
		const outcome = routeOutcomeOf(facts({
			routeType: "provider_submission",
			status: "submitted",
			statusChanges: [{ to: "running", at: at(-0.5) }, { to: "submitted", at: at(0) }],
			messages: [reply(48, "rejected", "provider_api"), { ...sent(50, "decision-follow-up:1:denied"), kind: "provider_form" }],
			unansweredDecisions: 1,
		}));
		expect(outcome).toMatchObject({ verdict: "rejected", sentAt: at(0), decisionAt: at(48), followUps: 1, unansweredDecisions: 1 });
	});

	test("a review state our poll read without a verdict is no answer; one with a verdict is", () => {
		const status = (hours: number, state: string, classification: AbuseMailClassification | null) => ({ ...reply(hours, classification, "provider_api"), correlationKey: `provider-api:netcraft:status:7:${state}` });
		const polled = routeOutcomeOf(facts({ routeType: "provider_submission", status: "submitted", statusChanges: [{ to: "submitted", at: at(0) }], messages: [status(0.02, "processing", null)] }));
		expect(polled).toMatchObject({ verdict: "no_reply", inbound: 0 });
		expect(polled.firstReplyAt).toBeUndefined();
		const decided = routeOutcomeOf(facts({ routeType: "provider_submission", status: "submitted", statusChanges: [{ to: "submitted", at: at(0) }], messages: [status(0.02, "processing", null), status(3, "malicious", "acknowledged")] }));
		expect(decided).toMatchObject({ verdict: "acknowledged", firstReplyAt: at(3), decisionAt: at(3) });
		// A provider's own message without a classification is still an answer.
		expect(routeOutcomeOf(facts({ routeType: "provider_submission", status: "submitted", statusChanges: [{ to: "submitted", at: at(0) }], messages: [reply(2, null, "provider_api")] })).verdict).toBe("no_decision");
	});

	test("a later status change does not hide a delivered report or its answer", () => {
		// not_monitored reply → escalation to the provider's form, which then failed.
		for (const status of ["escalating_to_portal", "needs_human", "failed"] as const) {
			expect(routeOutcomeOf(facts({ status, messages: [sent(0), reply(0.1, "not_monitored")], statusChanges: [{ to: "awaiting_provider_reply", at: at(0) }, { to: "escalating_to_portal", at: at(0.1) }] })))
				.toMatchObject({ verdict: "not_monitored", sentAt: at(0) });
		}
		// Retries exhausted while waiting for a reply: delivered, unanswered.
		expect(routeOutcomeOf(facts({ status: "failed", messages: [sent(0)], statusChanges: [{ to: "awaiting_provider_reply", at: at(0) }, { to: "failed", at: at(200) }] })).verdict).toBe("no_reply");
	});

	test("delivery_failed is a bounce only when a bounce came back; otherwise the mail never left", () => {
		expect(routeOutcomeOf(facts({ status: "delivery_failed", messages: [{ ...sent(0), status: "failed" }], statusChanges: [{ to: "delivery_failed", at: at(0) }] })).verdict).toBe("not_delivered");
		expect(routeOutcomeOf(facts({ status: "delivery_failed", messages: [sent(0), reply(0.01, "bounce", "bounce")], statusChanges: [{ to: "delivery_failed", at: at(0.01) }] })).verdict).toBe("bounced");
		// An uncorrelated bounce makes the route provider_rejected; it is still a bounce.
		expect(routeOutcomeOf(facts({ status: "provider_rejected", messages: [sent(0), reply(0.01, "bounce", "bounce")], statusChanges: [{ to: "provider_rejected", at: at(0.01) }] })).verdict).toBe("bounced");
	});

	test("the automatic receipt of a follow-up does not overturn a refusal; a later acknowledgement does", () => {
		const receipt = routeOutcomeOf(facts({ messages: [sent(0), reply(5, "rejected"), sent(6, "decision-follow-up:1:x"), reply(6.05, "acknowledged")] }));
		expect(receipt).toMatchObject({ verdict: "rejected", decisionAt: at(5), overturnedByFollowUp: false });
		const real = routeOutcomeOf(facts({ messages: [sent(0), reply(5, "rejected"), sent(6, "decision-follow-up:1:x"), reply(6.05, "acknowledged"), reply(30, "acknowledged")] }));
		expect(real).toMatchObject({ verdict: "acknowledged", decisionAt: at(30), overturnedByFollowUp: true });
	});

	test("a report our own relay refused never reached the provider, whatever its route status said meanwhile", () => {
		const refused = { ...reply(0.01, "relay_refused", "bounce") };
		const outcome = routeOutcomeOf(facts({
			status: "delivery_failed",
			messages: [{ ...sent(0), status: "failed" }, refused],
			statusChanges: [{ to: "awaiting_provider_reply", at: at(0) }, { to: "delivery_failed", at: at(0.01) }],
		}));
		expect(outcome).toMatchObject({ verdict: "not_delivered", inbound: 0 });
		// Its resend went out: delivered from then on, unanswered.
		const resent = routeOutcomeOf(facts({
			status: "awaiting_provider_reply",
			messages: [{ ...sent(0), status: "failed" }, refused, sent(1, "email-run:1")],
			statusChanges: [{ to: "awaiting_provider_reply", at: at(0) }, { to: "delivery_failed", at: at(0.01) }, { to: "awaiting_provider_reply", at: at(1) }],
		}));
		expect(resent).toMatchObject({ verdict: "no_reply", sentAt: at(1), followUps: 0 });
	});

	test("a mail route without any outbound record is taken at its status history", () => {
		expect(routeOutcomeOf(facts({ status: "awaiting_provider_reply", statusChanges: [{ to: "awaiting_provider_reply", at: at(2) }] }))).toMatchObject({ verdict: "no_reply", sentAt: at(2) });
	});

	test("the decision is when the final verdict first stood", () => {
		expect(routeOutcomeOf(facts({ messages: [sent(0), reply(1, "acknowledged"), reply(2, "rejected"), reply(3, "rejected")] })).decisionAt).toEqual(at(2));
	});

	test("a submission the provider's form refused before filing was never delivered", () => {
		// Production: Safe Browsing's "Ein Fehler ist aufgetreten", Netcraft's "Duplicate of a recent submission".
		const refused = routeOutcomeOf(facts({ routeType: "provider_submission", status: "provider_rejected", statusChanges: [{ to: "running", at: at(0) }, { to: "provider_rejected", at: at(0.1) }] }));
		expect(refused).toMatchObject({ verdict: "not_delivered" });
		expect(refused.sentAt).toBeUndefined();
		// A mail route the provider refused by reply was delivered: the reply decides.
		expect(routeOutcomeOf(facts({ status: "provider_rejected", messages: [reply(1, "not_monitored")], statusChanges: [{ to: "provider_rejected", at: at(1) }] })).verdict).toBe("not_monitored");
	});

	test("a route status without a classified message still decides", () => {
		expect(routeOutcomeOf(facts({ routeType: "provider_submission", status: "provider_rejected", statusChanges: [{ to: "submitted", at: at(0) }, { to: "provider_rejected", at: at(3) }] })))
			.toMatchObject({ verdict: "rejected", decisionAt: at(3) });
		expect(routeOutcomeOf(facts({ status: "acknowledged", messages: [sent(0)], statusChanges: [{ to: "acknowledged", at: at(4) }] })))
			.toMatchObject({ verdict: "acknowledged", decisionAt: at(4) });
	});

	test("a mailbox nobody reads and a request for more are their own verdicts", () => {
		expect(routeOutcomeOf(facts({ status: "provider_rejected", messages: [sent(0), reply(0.1, "not_monitored")] })).verdict).toBe("not_monitored");
		expect(routeOutcomeOf(facts({ messages: [sent(0), reply(3, "needs_more_information")] })).verdict).toBe("needs_more_information");
	});

	test("a resend that went out after a bounce reached the provider; one that bounced again did not", () => {
		// abuse@as210558.net refused the report as spam; its unlinked resend went out the next morning (case 387677458209443842).
		const refused = [{ ...sent(0), status: "failed" }, reply(0.01, "bounce", "bounce")];
		expect(routeOutcomeOf(facts({ messages: [...refused, sent(13)] }))).toMatchObject({ verdict: "no_reply", sentAt: at(13), outbound: 1 });
		expect(routeOutcomeOf(facts({ status: "delivery_failed", messages: [...refused, { ...sent(13), status: "failed" }, reply(13.01, "bounce", "bounce")] })))
			.toMatchObject({ verdict: "bounced", sentAt: at(0.01) });
		// A late second notice about the refused send changes nothing.
		expect(routeOutcomeOf(facts({ messages: [...refused, sent(13), reply(16, "bounce", "bounce")] })).verdict).toBe("no_reply");
	});

	test("an uncorrelated bounce is a bounce whatever its Date header says, also after a later notice", () => {
		// The DSN's Date: header can be a second before our send record settled; the send stays sent, the route ends.
		const early = [sent(0.0003), reply(0, "bounce", "bounce")];
		expect(routeOutcomeOf(facts({ status: "provider_rejected", messages: early })).verdict).toBe("bounced");
		expect(routeOutcomeOf(facts({ status: "provider_rejected", messages: [...early, sent(24, "follow-up:1:x")] })).verdict).toBe("bounced");
	});

	test("a bounce is not a reply", () => {
		const outcome = routeOutcomeOf(facts({ status: "delivery_failed", messages: [sent(0), reply(0.01, "bounce", "bounce")] }));
		expect(outcome).toMatchObject({ verdict: "bounced", sentAt: at(0), inbound: 1 });
		expect(outcome.firstReplyAt).toBeUndefined();
	});

	test("a failed send is not the report, and our own failures are not the provider's", () => {
		const failedSend = { ...sent(0), status: "failed" };
		for (const status of ["failed", "unknown_external_state", "insufficient_evidence", "needs_human", "no_route", "discarded"] as const) {
			const outcome = routeOutcomeOf(facts({ status, messages: [failedSend] }));
			expect(outcome).toMatchObject({ verdict: "not_delivered", outbound: 0 });
			expect(outcome.sentAt).toBeUndefined();
		}
	});

	test("work still in flight is pending", () => {
		for (const status of ["awaiting_approval", "resolving", "verified", "queued", "running", "escalating_to_portal"] as const) {
			expect(routeOutcomeOf(facts({ status })).verdict).toBe("pending");
		}
	});

	test("messages are read in time order whatever order they were stored in", () => {
		const outcome = routeOutcomeOf(facts({ messages: [reply(20, "acknowledged"), reply(5, "rejected"), sent(0)] }));
		expect(outcome).toMatchObject({ verdict: "acknowledged", decisionAt: at(5), firstReplyAt: at(5), sentAt: at(0) });
	});
});

describe("outcomeBeforeWithdrawal", () => {
	test("preserves an uncorrelated bounce before withdrawal instead of reclassifying it as delivered", () => {
		const route = facts({
			status: "canceled",
			statusChanges: [
				{ to: "awaiting_provider_reply", at: at(1) },
				{ to: "provider_rejected", at: at(2) },
				{ to: "canceled", at: at(5) },
			],
			messages: [sent(1), reply(2, "bounce", "bounce")],
		});
		for (const withdrawnAt of [at(4), at(5)]) {
			const outcome = outcomeBeforeWithdrawal(route, withdrawnAt);
			expect(outcome.verdict).toBe("bounced");
			expect(wasDelivered(outcome.verdict)).toBe(false);
		}
	});

	test("preserves status-only pre-withdrawal acknowledged and rejected verdicts for provider submissions", () => {
		const acknowledged = outcomeBeforeWithdrawal(facts({
			routeType: "provider_submission",
			status: "canceled",
			statusChanges: [
				{ to: "canceled", at: at(5) },
				{ to: "acknowledged", at: at(2) },
				{ to: "submitted", at: at(1) },
			],
		}), at(5));
		expect(acknowledged).toMatchObject({ verdict: "acknowledged", sentAt: at(1), decisionAt: at(2) });

		const rejected = outcomeBeforeWithdrawal(facts({
			routeType: "provider_submission",
			status: "canceled",
			statusChanges: [
				{ to: "submitted", at: at(1) },
				{ to: "provider_rejected", at: at(3) },
				{ to: "canceled", at: at(5) },
			],
		}), at(4));
		expect(rejected).toMatchObject({ verdict: "rejected", sentAt: at(1), decisionAt: at(3) });
	});

	test("still falls back to canceled when a stale submitted route has no pre-withdrawal status history", () => {
		const stale = outcomeBeforeWithdrawal(facts({
			routeType: "provider_submission",
			status: "submitted",
			statusChanges: [{ to: "submitted", at: at(5) }],
		}), at(4));
		expect(stale.verdict).toBe("not_delivered");
		expect(stale.sentAt).toBeUndefined();
		expect(wasDelivered(stale.verdict)).toBe(false);
	});
});
