import { and, asc, eq, inArray, lte } from "drizzle-orm";

import { isImageAttachment } from "../../abuse/mail/attachment_policy";
import { abuseArtifacts as files, abuseMailMessages as mail, abuseProviderRoutes as routes, abuseTargets as targets } from "../../abuse/schema";
import type { DbExecutor } from "../../db";
import { getMailWebsiteUrls } from "../../mail/parse";
import type { withObservations } from "./observations";

function fileType(file: { filename: string; mimeType: string }) {
	if (isImageAttachment(file)) return "Image";
	switch (file.mimeType.toLowerCase()) {
		case "message/rfc822": return "Email message";
		case "application/pdf": return "PDF";
		case "application/json": return "JSON";
		case "text/plain": return "Text file";
		default: return "Other file";
	}
}

/** Project only sent evidence for the visible cases. Drafts and case uploads do not establish what was sent. */
export function withEvidence(db: DbExecutor, cases: ReturnType<typeof withObservations>, now: Date) {
	const sent = db.select({
		routeId: mail.routeId, kind: mail.kind, key: mail.correlationKey, at: mail.occurredAt, ids: mail.attachmentArtifactIds,
		textBody: mail.textBody, observedUrls: targets.observedUrls,
	}).from(mail).innerJoin(routes, eq(routes.id, mail.routeId)).innerJoin(targets, eq(targets.id, routes.targetId))
		.where(and(inArray(mail.routeId, cases.map((entry) => entry.routeId)), eq(mail.direction, "outbound"), eq(mail.status, "sent"), lte(mail.occurredAt, now)))
		.orderBy(asc(mail.occurredAt), asc(mail.id)).all();
	const attachments = db.select({ id: files.id, routeId: files.routeId, kind: files.kind, filename: files.name, mimeType: files.mimeType })
		.from(files).where(and(inArray(files.reportId, cases.map((entry) => entry.reportId)), lte(files.createdAt, now),
			inArray(files.kind, ["outbound_mail_attachment", "outbound_provider_attachment", "provider_submission_attachment"]))).all();
	const formFiles = Map.groupBy(attachments.filter((file) => file.kind === "provider_submission_attachment"), (file) => file.routeId);
	const byId = new Map(attachments.filter((file) => file.kind !== "provider_submission_attachment").map((file) => [String(file.id), file]));
	const byRoute = Map.groupBy(sent, (message) => message.routeId);
	const describe = (message: typeof sent[number]) => ({
		text: Boolean(message.textBody?.trim()),
		exactUrl: getMailWebsiteUrls({ text: message.textBody ?? "", html: "" }).some((url) => message.observedUrls.includes(url)),
		files: message.ids.map((id) => {
			const attachment = byId.get(id);
			return attachment?.routeId === message.routeId ? fileType(attachment) : "Unknown file";
		}),
	});

	return cases.map((entry) => {
		const thread = byRoute.get(entry.routeId) ?? [];
		const report = entry.group.channel === "email" && thread.find((row) => row.kind === "report" && row.at.getTime() === entry.sentAt.getTime());
		const uploaded = entry.group.channel === "provider_submission" && formFiles.get(entry.routeId);
		const answers = thread.filter((row) => entry.requestedAt && row.at > entry.requestedAt
			&& (!entry.withdrawnAt || row.at < entry.withdrawnAt) && /^(?:decision-)?follow-up:/.test(row.key ?? ""));
		return {
			...entry, initial: report ? describe(report) : uploaded ? { files: uploaded.map(fileType) } : undefined,
			answers: answers.map((row) => ({ sentAt: row.at, ...describe(row) })),
		};
	});
}
