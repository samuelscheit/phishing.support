import { expect, test } from "bun:test";

import { POST } from "@/app/api/operator/escalation-steps/route";
import { campaignFixtures, kit } from "../../campaign/mail_testing";
import { CampaignRepository } from "../../campaign/repository";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { useOperatorRequest } from "../../http/operator_testing";
import { ESCALATION_EVENT } from "../escalation/ladder";
import { openEscalationSteps } from "../escalation/manual";
import { groupOpenSteps } from "../escalation/step_groups";
import { operatorInbox } from "./inbox";
import { AbuseRepository } from "../repository";

useTemporaryDatabase();
const request = useOperatorRequest();
const settle = (eventIds: string[], campaignId?: string) => POST(request("escalation-steps", { eventIds, campaignId, resolution: "dismissed" }));

async function sites() {
	const { reportedSite, memberOf, campaignOf } = campaignFixtures();
	// The destination campaign is older, so it retains its id during the move.
	for (const id of [3n, 1n, 2n]) {
		await reportedSite(id, `case${id}.example.org`);
		const member = memberOf(id);
		const [target] = await AbuseRepository.listTargets(member.reportId);
		await CampaignRepository.recordIndicators(member, [kit((id === 3n ? "c" : "a").repeat(64))]);
		await AbuseRepository.appendEvent({ reportId: member.reportId, targetId: target!.id, eventType: ESCALATION_EVENT, data: { step: "exhausted", action: "needs_human" } });
	}
	return { memberOf, campaignOf };
}

test("a reviewed campaign cannot dismiss a moved site or an unrelated campaign", async () => {
	const { memberOf, campaignOf } = await sites();
	const decisions = await openEscalationSteps();
	const group = groupOpenSteps(decisions).find((item) => item.steps.length === 2)!;
	expect(group.steps.map((step) => step.target)).toEqual(["case1.example.org", "case2.example.org"]);
	const originalId = String(await campaignOf(1n));
	expect(group.steps[0]!.campaignId).toBe(originalId);
	const eventIds = group.steps.map((step) => step.eventId);
	expect((await settle(eventIds)).status).toBe(400);
	await CampaignRepository.recordIndicators(memberOf(2n), [kit("c".repeat(64))]);
	expect(await campaignOf(2n)).toBe(await campaignOf(3n));
	const response = await settle(eventIds, originalId);
	expect(await response.json()).toMatchObject({ done: 1, failures: [{ id: eventIds[1] }] });
	expect((await openEscalationSteps()).map((step) => step.target).sort()).toEqual(["case2.example.org", "case3.example.org"]);
});

test("the inbox counts one decision per campaign and lists each authority’s actual coverage", async () => {
	const { campaignOf } = await sites();
	const inbox = await operatorInbox();
	const campaignId = String(await campaignOf(1n));
	expect(inbox.tasks.map((task) => task.kind)).toEqual(["referral", "referral"]);
	const campaign = inbox.tasks.find((task) => task.key === `campaign:${campaignId}`);
	if (campaign?.kind !== "referral") throw new Error("Missing campaign decision.");
	expect(campaign.steps).toHaveLength(2);
	expect(campaign.authorities.find((item) => item.id === "by-zcb")).toMatchObject({
		id: "by-zcb", reported: 0, newSites: 2, pending: false, href: `/operator/campaigns/${campaignId}#mail-authority-by-zcb`,
	});
	expect(new Set(campaign.authorities.map((item) => item.id)).size).toBe(campaign.authorities.length);
});
