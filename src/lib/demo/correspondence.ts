import { AbuseRepository } from "../abuse/repository";

const fromAddress = "support@demo.test";

/** The recorded MIME and delivery result go straight to persistence. There is no mail transport. */
async function recordOutgoing(reportId: bigint, routeId: bigint, to: string, type: "email" | "website") {
	const correlationKey = `demo-mail:${routeId}`;
	const delivery = await AbuseRepository.beginEmailDelivery({ routeId, correlationKey, providerPayload: { simulated: true } });
	if (!delivery) throw new Error("Missing demo delivery record.");
	const runId = delivery.run.id;
	const messageId = `<demo-${type}@demo.test>`;
	const subject = `[Simulation] Please review the parcel ${type}`;
	const textBody = type === "website"
		? "The recorded parcel-demo.test page asked for card details. Please review the account."
		: "A sample delivery notice requested an unexpected fee. Please review the sending account.";
	const buffer = Buffer.from([
		`From: ${fromAddress}`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: ${messageId}`,
		`Date: ${new Date().toUTCString()}`, "Content-Type: text/plain; charset=utf-8", "", textBody,
	].join("\r\n"));
	const rawArtifactId = await AbuseRepository.saveArtifact({
		reportId, routeId, runId, name: "simulated-report.eml", kind: "outbound_mail_mime", mimeType: "message/rfc822", buffer,
	});
	const id = await AbuseRepository.createOutboundMail({
		reportId, routeId, runId, fromAddress, toAddresses: [to], subject, textBody, messageId,
		replyAddress: fromAddress, correlationKey, rawArtifactId, attachmentArtifactIds: [],
	});
	await AbuseRepository.settleOutboundMail({ messageId: id, status: "sent" });
	await AbuseRepository.settleEmailDelivery({ runId, expectedRunStatus: "starting", expectedRouteStatus: "running", outcome: "sent" });
}

/** Record a past exchange from the fixture. The repository stores it without a transport, worker or provider client. */
export async function recordExchange(reportId: bigint, type: "email" | "website") {
	const [target] = await AbuseRepository.listTargets(reportId);
	if (!target) throw new Error("Missing demo report target.");
	const isWebsite = type === "website";
	const address = isWebsite ? "abuse@host-demo.test" : "abuse@mail-demo.test";
	await AbuseRepository.discardQueuedJob(`resolve:${reportId}`);
	await AbuseRepository.setTargetResolution({ targetId: target.id, status: "resolved" });
	const route = await AbuseRepository.upsertResolvedRoute(target.id, {
		routeKey: `email:${address}`,
		providerRegistryKey: `email:${address.split("@")[1]}`,
		providerDisplayName: isWebsite ? "Sample Hosting" : "Sample Mail",
		routeType: "email",
		verifiedEmail: address,
		resolverProvenance: { source: isWebsite ? "ip_rdap" : "demo" },
		resolutionSnapshot: {},
		status: "verified",
	});
	await recordOutgoing(reportId, route.id, address, type);
	await AbuseRepository.recordProviderCorrespondence({
		route,
		messages: [{
			id: `demo-${type}`,
			subject: isWebsite ? "Site disabled" : "Report received",
			body: isWebsite ? "We have disabled the website named in your report." : "We received the sample message for review.",
			classification: isWebsite ? "action_taken" : "acknowledged",
			from: address,
			recipient: fromAddress,
			sentAt: new Date(),
		}],
	});
	await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "awaiting_provider_reply", to: "acknowledged" });
	return { reportId, targetId: target.id };
}
