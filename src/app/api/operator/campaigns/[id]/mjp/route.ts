import { z } from "zod";

import { operatorHandler, parseId } from "@/lib/http/operator_handler";
import { MjpRepository, toSubmissionView } from "@/lib/referral/mjp/repository";
import { approveMjpFiling, prepareMjpFiling, retryFailedMjpSubmission, setMjpCaseReference } from "@/lib/referral/mjp/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const submissionId = z.string().regex(/^\d{1,19}$/);
const bodySchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("prepare"),
		authorityId: z.string().min(1).max(60),
		readerSafeId: z.string().max(160).optional(),
		kind: z.enum(["complaint", "supplement"]),
		caseReference: z.string().max(60).optional(),
	}),
	z.strictObject({
		action: z.enum(["send", "manual", "cancel"]),
		submissionId,
		approvalHash: z.string().regex(/^[0-9a-f]{64}$/),
	}),
	z.strictObject({ action: z.literal("case_reference"), submissionId, caseReference: z.string().max(60).nullable() }),
	z.strictObject({ action: z.literal("retry"), submissionId }),
]);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const campaignId = parseId((await params).id);
		const parsed = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (campaignId === undefined || !parsed.success) return Response.json({ error: "Invalid filing request." }, { status: 400 });
		const data = parsed.data;
		if (data.action === "prepare") {
			const submission = await prepareMjpFiling({ campaignId, ...data });
			return Response.json({ submission }, { status: 201 });
		}
		const id = parseId(data.submissionId);
		if (id === undefined) return Response.json({ error: "Invalid filing ID." }, { status: 400 });
		const row = await MjpRepository.getSubmission(id);
		if (!row || row.campaignId !== campaignId) return Response.json({ error: "Filing not found." }, { status: 404 });
		if (data.action === "case_reference") return Response.json({ submission: await setMjpCaseReference(id, data.caseReference) });
		if (data.action === "retry") return Response.json({ submission: await retryFailedMjpSubmission(id) });
		if (data.action === "cancel") return Response.json({ submission: toSubmissionView(await MjpRepository.cancelQueued(id, data.approvalHash)) });
		const submission = await approveMjpFiling({ campaignId, id, approvalHash: data.approvalHash, manual: data.action === "manual" });
		return Response.json({ submission }, { status: 201 });
	});
}
