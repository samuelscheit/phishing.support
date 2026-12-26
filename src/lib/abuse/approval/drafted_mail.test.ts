import { expect, test } from "bun:test";

import { POST } from "@/app/api/operator/drafted-mails/[routeId]/route";
import { campaignFixtures, sendJobs } from "../../campaign/mail_testing";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { approvalDraftOf } from "../persistence/approvals";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { useOperatorRequest } from "../../http/operator_testing";
import { AbuseRepository } from "../repository";
import { draftMailRoute, listDraftedMails } from "./drafted_mail";

useTemporaryDatabase();
const request = useOperatorRequest();

const text = { subject: "Case 090", body: "Original draft for review." };

async function openDraft() {
	const { reportedSite, memberOf } = campaignFixtures();
	await reportedSite(210n, "many.example.org");
	const [target] = await AbuseRepository.listTargets(memberOf(210n).reportId);
	const route = await draftMailRoute({
		targetId: target!.id,
		routeKey: "email:test@example.com",
		registryKey: "email:example.com",
		recipient: "test@example.com",
		recipientLabel: "Example",
		draft: text,
		provenance: { source: "test" },
		snapshot: {},
	});
	const routeId = route.id.toString();
	const send = (body: object) => POST(request(`drafted-mails/${routeId}`, body), { params: Promise.resolve({ routeId }) });
	return { route, send };
}

test("a stale approval cannot overwrite the saved revision or schedule delivery", async () => {
	const { route, send } = await openDraft();
	const saved = { ...text, body: "Revised by a different tab." };
	expect((await send({ action: "save", revision: 0, ...saved })).status).toBe(200);
	const stale = await send({ action: "approve", revision: 0, ...text });
	expect(stale.status).toBe(409);
	expect(await stale.json()).toMatchObject({ current: { revision: 1, ...saved } });
	expect(await listDraftedMails()).toMatchObject([{ ...saved, draftRevision: 1 }]);
	expect(await sendJobs(route.id)).toHaveLength(0);
});

test("every decision names a revision, including save and discard, and changed-back text does not restore an older revision", async () => {
	const { route, send } = await openDraft();
	for (const action of ["save", "approve", "discard"]) {
		for (const revision of [undefined, -1, 0.1, "0", Number.MAX_SAFE_INTEGER + 1]) {
			expect((await send({ action, revision, ...text })).status).toBe(400);
		}
	}
	const edited = { subject: "Revised", body: "First line.\r\nLast line." };
	const saved = await send({ action: "save", ...edited, revision: 0 });
	expect(await saved.json()).toMatchObject({ current: { revision: 1, subject: "Revised", body: "First line.\nLast line." } });
	expect((await send({ action: "save", ...text, revision: 1 })).status).toBe(200);
	for (const action of ["save", "approve", "discard"]) {
		const response = await send({ action, revision: 0, ...edited });
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ current: { ...text, revision: 2 } });
	}
	expect((await send({ action: "discard", revision: 2 })).status).toBe(200);
	expect((await send({ action: "approve", revision: 2, ...text })).status).toBe(409);
	expect(await listDraftedMails()).toEqual([]);
	expect(await sendJobs(route.id)).toHaveLength(0);
});

test("approval after reviewing both versions commits one delivery even when submitted concurrently", async () => {
	const { route, send } = await openDraft();
	const saved = await send({ action: "save", revision: 0, ...text, body: "Newest saved information." });
	const { current } = await saved.json() as { current: { revision: number } };
	const approve = () => send({ action: "approve", ...current, body: "Reviewed both versions before approval." });
	const results = await Promise.all([approve(), approve()]);
	expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
	expect(await sendJobs(route.id)).toHaveLength(1);
	expect((await AbuseRepository.getRoute(route.id))?.resolutionSnapshot.approvalDraft).toMatchObject({ body: "Reviewed both versions before approval." });
	expect(await listDraftedMails()).toEqual([]);
});

test("delivery cannot commit once the case has been withdrawn, even if the draft revision is still current", async () => {
	const { route } = await openDraft();
	const saved = approvalDraftOf(route)!;
	await SubmissionsEntity.update(210n, { status: "retracted" });
	await expect(AbuseRepository.reviewDraftedRoute(route.id, route.draftRevision, { action: "approve", draft: saved })).rejects.toThrow(/no longer available/i);
	expect(await sendJobs(route.id)).toHaveLength(0);
	expect(await listDraftedMails()).toEqual([]);
});
