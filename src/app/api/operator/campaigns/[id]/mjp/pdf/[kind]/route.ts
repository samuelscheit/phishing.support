import { abuseCaseTag } from "@/lib/abuse/mail/correlation";
import { AbuseRepository } from "@/lib/abuse/repository";
import { ensureCampaignReport } from "@/lib/campaign/mail";
import { CampaignRepository } from "@/lib/campaign/repository";
import { ArtifactsEntity } from "@/lib/db/entities/artifacts";
import { operatorHandler, parseId } from "@/lib/http/operator_handler";
import { authorityById, suggestGermanAuthorities } from "@/lib/referral/authorities";
import { configuredComplainant } from "@/lib/referral/complainant";
import { buildReferralDossier } from "@/lib/referral/dossier";
import { MjpRepository } from "@/lib/referral/mjp/repository";
import { generateCampaignMjpPdf, type MjpPdfKind } from "@/lib/referral/pdf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_KINDS = new Set<MjpPdfKind>(["complaint", "sites_indicators", "providers_preservation"]);

export async function GET(
	request: Request,
	{ params }: { params: Promise<{ id: string; kind: string }> },
) {
	return operatorHandler(request, async () => {
		const { id, kind } = await params;
		const campaignId = parseId(id);
		if (campaignId === undefined || !ALLOWED_KINDS.has(kind as MjpPdfKind)) {
			return Response.json({ error: "Ungültige Kampagne oder PDF-Art." }, { status: 400 });
		}
		const current = await CampaignRepository.currentCampaignId(campaignId);
		if (current === undefined) return Response.json({ error: "Kampagne nicht gefunden." }, { status: 404 });

		const url = new URL(request.url);
		const authorityParam = url.searchParams.get("authorityId")?.trim();
		const modeParam = url.searchParams.get("mode") === "supplement" ? "supplement" : "complaint";
		const caseRefParam = url.searchParams.get("caseReference")?.trim() || undefined;
		const download = url.searchParams.get("download") === "1";

		const complainant = configuredComplainant();
		const dossier = await buildReferralDossier(current);
		if (!dossier.sites.length) return Response.json({ error: "Die Kampagne enthält keine Websites." }, { status: 409 });

		const defaultAuthorityId = suggestGermanAuthorities(dossier.infrastructure)[0]?.authorityId ?? "by-zcb";
		const authority = authorityById(authorityParam || defaultAuthorityId);
		if (!authority) return Response.json({ error: "Unbekannte Behörde." }, { status: 400 });

		const { reportId } = await ensureCampaignReport(current);
		const previous = await MjpRepository.listSubmissionsForCampaign(current);
		const existingCaseRef = caseRefParam ?? previous.find((sub) => sub.authorityId === authority.id && sub.caseReference)?.caseReference ?? undefined;
		const reportedKeys = new Set(
			previous
				.filter((sub) => sub.authorityId === authority.id && sub.status === "sent")
				.flatMap((sub) => sub.memberKeys ?? []),
		);
		const newSites = modeParam === "supplement" ? dossier.sites.filter((s) => !reportedKeys.has(s.key)) : dossier.sites;
		const firstSent = previous.find((sub) => sub.authorityId === authority.id && sub.kind === "complaint" && sub.sentAt);

		const pdf = await generateCampaignMjpPdf(kind as MjpPdfKind, {
			dossier,
			complainant,
			authority,
			caseTag: abuseCaseTag(reportId),
			mode: modeParam,
			loadArtifact: async (artifactId) => {
				const artifact = await ArtifactsEntity.get(artifactId);
				return artifact ? new Uint8Array(artifact.blob) : undefined;
			},
			loadMail: async (reportIdParam, artifactId) => {
				const artifact = await AbuseRepository.getArtifact(reportIdParam, artifactId);
				return artifact ? new Uint8Array(artifact.blob) : undefined;
			},
			...(existingCaseRef ? { caseReference: existingCaseRef } : {}),
			...(modeParam === "supplement" ? { newSites: newSites.length ? newSites : dossier.sites } : {}),
			...(firstSent?.sentAt ? { complaintSentAt: firstSent.sentAt.toISOString() } : {}),
		});

		return new Response(Buffer.from(pdf.bytes), {
			headers: {
				"content-type": "application/pdf",
				"content-disposition": `${download ? "attachment" : "inline"}; filename="${pdf.fileName}"`,
				"cache-control": "private, no-store",
				"x-content-type-options": "nosniff",
			},
		});
	});
}
