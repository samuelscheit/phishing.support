import { abuseArtifacts, abuseEvents, abuseMailMessages, abuseProviderRoutes, abuseReports, abuseTargets, type AbuseMailMessage, type AbuseRouteStatus, type AbuseTargetType } from "../../abuse/schema";
import { getDb } from "../../db";
import { generateId } from "../../db/ids";
import { siteChecks, type SiteCheckState } from "../../liveness/schema";
import { at } from "../test_helpers";

export async function contact(options: {
	provider?: string; source?: string; status?: AbuseRouteStatus; form?: boolean; canceled?: boolean;
	targetType?: AbuseTargetType; allegation?: string;
	owner?: { reportId: bigint; targetId: bigint };
} = {}) {
	const db = await getDb();
	const reportId = options.owner?.reportId ?? generateId(), targetId = options.owner?.targetId ?? generateId(), routeId = generateId();
	const provider = options.provider ?? "synthetic.example";
	const target = options.targetType === "email" ? "private-user@case.example" : "case.example";
	if (!options.owner) {
		db.insert(abuseReports).values({
			id: reportId, requestPayloadHash: "fixture",
			allegationCategory: options.allegation ?? "phishing", description: "Synthetic report", createdAt: at(0), status: options.canceled ? "canceled" : "submitted",
		}).run();
		db.insert(abuseTargets).values({
			id: targetId, reportId, ordinal: 0, targetType: options.targetType ?? "domain", normalizedTarget: target, originalInput: target, originalInputs: [target],
			observedUrls: options.targetType === "email" ? [] : ["https://case.example/exact"],
		}).run();
	}
	db.insert(abuseProviderRoutes).values({
		id: routeId, targetId, reportId, routeType: options.form ? "provider_submission" : "email", routeKey: String(routeId),
		providerRegistryKey: `email:${provider}`, providerDisplayName: "Abuse team", verifiedEmail: `abuse@${provider}`,
		resolverProvenance: { source: options.source ?? "ip_rdap" }, resolutionSnapshot: {}, status: options.status ?? "awaiting_provider_reply", createdAt: at(0),
	}).run();
	const mail = (hour: number, message: Partial<AbuseMailMessage>) => {
		db.insert(abuseMailMessages).values({
			id: generateId(), routeId, reportId, kind: "reply", direction: "inbound", status: "received", occurredAt: at(hour), ...message,
		}).run();
	};
	return {
		reportId, routeId, targetId, mail,
		attachment: (mimeType: string, kind = "outbound_mail_attachment") => {
			const id = generateId();
			db.insert(abuseArtifacts).values({
				id, reportId, routeId, kind, mimeType, name: "private-name", sha256: "fixture", size: 10, createdAt: at(0),
			}).run();
			return String(id);
		},
		check: (hour: number, state: SiteCheckState) => db.insert(siteChecks).values({
			id: generateId(), reportId, targetId, state, checkedAt: at(hour), url: "https://case.example/",
		}).run(),
		withdraw: (hour: number, eventType = "report.retracted") => db.insert(abuseEvents).values({
			id: generateId(), reportId, eventType, createdAt: at(hour),
		}).run(),
		file: (hour: number) => db.insert(abuseEvents).values({
			id: generateId(), reportId, routeId, eventType: "route.status_changed", data: { to: "submitted" }, createdAt: at(hour),
		}).run(),
		send: (hour: number) => mail(hour, { direction: "outbound", kind: "report", status: "sent" }),
		ask: (hour: number, textBody: string) => mail(hour, { classification: "needs_more_information", textBody }),
	};
}
