import { z } from "zod";

import { operatorHandler, parseId } from "@/lib/http/operator_handler";
import {
	recordManualMjpSubmission,
	retryFailedMjpSubmission,
	setMjpCaseReference,
	submitCampaignViaMjp,
} from "@/lib/referral/mjp/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("send"),
		authorityId: z.string().min(1).max(60),
		readerSafeId: z.string().min(1).max(160),
		kind: z.enum(["complaint", "supplement"]),
		caseReference: z.string().max(60).optional(),
		queueIfOffline: z.boolean().optional(),
	}),
	z.object({
		action: z.literal("manual"),
		authorityId: z.string().min(1).max(60),
		readerSafeId: z.string().max(160).optional(),
		kind: z.enum(["complaint", "supplement"]),
		caseReference: z.string().max(60).optional(),
	}),
	z.object({
		action: z.literal("case_reference"),
		submissionId: z.string().min(1).max(20),
		caseReference: z.string().max(60).nullable(),
	}),
	z.object({
		action: z.literal("retry"),
		submissionId: z.string().min(1).max(20),
	}),
]);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	return operatorHandler(request, async () => {
		const campaignId = parseId((await params).id);
		const parsed = bodySchema.safeParse(await request.json().catch(() => undefined));
		if (campaignId === undefined || !parsed.success) {
			return Response.json({ error: "Ungültige Anfrage." }, { status: 400 });
		}
		const data = parsed.data;
		if (data.action === "send") {
			const submission = await submitCampaignViaMjp({
				campaignId,
				authorityId: data.authorityId,
				readerSafeId: data.readerSafeId,
				kind: data.kind,
				caseReference: data.caseReference,
				queueIfOffline: data.queueIfOffline ?? true,
			});
			return Response.json({ submission }, { status: 201 });
		}
		if (data.action === "manual") {
			const submission = await recordManualMjpSubmission({
				campaignId,
				authorityId: data.authorityId,
				readerSafeId: data.readerSafeId,
				kind: data.kind,
				caseReference: data.caseReference,
			});
			return Response.json({ submission }, { status: 201 });
		}
		if (data.action === "case_reference") {
			const subId = parseId(data.submissionId);
			if (subId === undefined) return Response.json({ error: "Ungültige Übermittlungs-ID." }, { status: 400 });
			const submission = await setMjpCaseReference(subId, data.caseReference);
			return Response.json({ submission });
		}
		const subId = parseId(data.submissionId);
		if (subId === undefined) return Response.json({ error: "Ungültige Übermittlungs-ID." }, { status: 400 });
		const submission = await retryFailedMjpSubmission(subId);
		return Response.json({ submission });
	});
}
