import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { simpleParser } from "mailparser";

import { getDb } from "../../../db";
import { useTemporaryDatabase } from "../../../db/test_helpers";
import { followUpProviderDecision } from "../../followup/decision";
import { planRouteNotice } from "../../followup/route_notice";
import { matchProviderReply } from "../../reply_ingest";
import { AbuseRepository } from "../../repository";
import { jobs } from "../../schema";
import { ensureDecisionFollowUps } from "../../worker/mail";
import { routeFixture } from "../kit/testing";
import {
	hasPublicDomainRegistryCaseThread,
	publicDomainRegistryReportedDomains,
	publicDomainRegistryThreadToken,
} from "./inbound";
import { PUBLIC_DOMAIN_REGISTRY_PROVIDER } from "./definition";

useTemporaryDatabase();

async function createSubmittedPdrRoute(params: {
	host: string;
	trackingId: string;
	url?: string;
}) {
	const { created, route } = await routeFixture({
		mailbox: "abuse@publicdomainregistry.com",
		providerName: "PublicDomainRegistry",
		target: params.host,
		observedUrls: [params.url ?? `https://${params.host}/e`],
	});
	const execution = await AbuseRepository.beginProviderExecution({
		routeId: route.id,
		correlationKey: `pdr-run:${route.id.toString()}`,
		providerPayload: { adapter: "publicdomainregistry_report_v1" },
		expectedStatus: "verified",
	});
	await AbuseRepository.settleProviderRun({
		runId: execution!.run.id,
		executionStatus: "completed",
		routeStatus: "submitted",
		confirmationId: params.trackingId,
		confirmationText: "PublicDomainRegistry accepted the report",
		finalUrl: PUBLIC_DOMAIN_REGISTRY_PROVIDER.formUrl,
		submittedTargets: [params.host],
	});
	return { reportId: created.reportId, route: (await AbuseRepository.getRoute(route.id))!, run: execution!.run };
}

function pdrAutoResponseMime(domain: string, caseNumber: string): Buffer {
	return Buffer.from([
		`Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=publicdomainregistry.com`,
		`From: "PublicDomainRegistry.com" <donotreply@publicdomainregistry.com>`,
		`To: "support@phishing.support" <support@phishing.support>`,
		`Message-ID: <auto-${caseNumber}@sfdc.net>`,
		`In-Reply-To: <cf7-${caseNumber}@publicdomainregistry.com>`,
		`Subject: Thank you for contacting us - Subject: Website - Phishing - ${domain}`,
		`Auto-Submitted: auto-generated`,
		``,
		`Thank you for reaching out to us. Our Team is working on your request and will get back to you within 48 hours.`,
		``,
		`Subject: Website - Phishing - ${domain}`,
		``,
		`Case Number : ${caseNumber}`,
	].join("\r\n"), "utf8");
}

function pdrCaseReplyMime(params: { domain: string; caseNumber: string; trackingId: string; threadToken: string }): Buffer {
	return Buffer.from([
		`Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=publicdomainregistry.com`,
		`From: "PublicDomainRegistry.com" <abuse@publicdomainregistry.com>`,
		`To: "support@phishing.support" <support@phishing.support>`,
		`Message-ID: <reply-${params.caseNumber}@sfdc.net>`,
		`In-Reply-To: <cf7-${params.caseNumber}@publicdomainregistry.com>`,
		`References: <cf7-${params.caseNumber}@publicdomainregistry.com>`,
		`Subject: Website - Phishing - ${params.domain} - Case #: ${params.caseNumber}`,
		``,
		`Hello Team,`,
		`Kindly note, the reported URL is currently not resolving to any malicious or phishing content.`,
		`However, if you believe this to be incorrect, kindly send us a time-stamped screenshot and exact URL.`,
		``,
		`--------------- Original Message ---------------`,
		`Domain Name: ${params.domain}`,
		`Reference: ${params.trackingId}`,
		``,
		params.threadToken,
	].join("\r\n"), "utf8");
}

describe("publicdomainregistry inbound helpers", () => {
	test("extracts reported domains from auto-responses and case replies", () => {
		expect(publicDomainRegistryReportedDomains(
			"Thank you for contacting us - Subject: Website - Phishing - bigelephant009.com\n\nSubject: Website - Phishing - bigelephant009.com\nCase Number : 53771629",
		)).toEqual(["bigelephant009.com"]);
		expect(publicDomainRegistryReportedDomains(
			"Website - Phishing - water-wares.com - Case #: 53765953\nDomain Name: water-wares.com",
		)).toEqual(["water-wares.com"]);
		expect(publicDomainRegistryReportedDomains("Subject: Website - Malware - Example.ORG")).toEqual(["example.org"]);
		expect(publicDomainRegistryReportedDomains("Unrelated email body")).toEqual([]);
	});

	test("extracts the latest Salesforce thread token and detects open case threads", () => {
		expect(publicDomainRegistryThreadToken([
			"Case Number : 53771629",
			"Reply 1\nthread::OLDTOKEN123456::",
			"Reply 2\nthread::JDd5AkoHewy7AKj8qhp7T2E::",
		])).toBe("thread::JDd5AkoHewy7AKj8qhp7T2E::");
		expect(publicDomainRegistryThreadToken(["Case Number : 53771629"])).toBeUndefined();
		expect(hasPublicDomainRegistryCaseThread(["Case Number : 53771629"])).toBeTrue();
		expect(hasPublicDomainRegistryCaseThread(["thread::JDd5AkoHewy7AKj8qhp7T2E::"])).toBeTrue();
		expect(hasPublicDomainRegistryCaseThread(["No action will be taken until you use our form."])).toBeFalse();
	});
});

describe("publicdomainregistry reply matching & decision follow-up", () => {
	test("matches PDR auto-response without PS reference to a submitted subdomain route, rejecting lookalikes and ambiguous siblings", async () => {
		const { route } = await createSubmittedPdrRoute({
			host: "gold.bigelephant009.com",
			trackingId: "PS-90c468801a39-R390846449564260940",
		});
		await createSubmittedPdrRoute({
			host: "notbigelephant009.com",
			trackingId: "PS-90c468801a39-R390846449564260941",
		});

		const autoAck = await simpleParser(pdrAutoResponseMime("bigelephant009.com", "53771629"));
		const matched = await matchProviderReply(autoAck, ["support@phishing.support"]);
		expect(matched).toMatchObject({ kind: "reply", mailKind: "reply", route: { id: route.id } });

		// A second submitted subdomain under the same registrable domain makes target-only matching ambiguous...
		await createSubmittedPdrRoute({
			host: "silver.bigelephant009.com",
			trackingId: "PS-90c468801a39-R390846449564260942",
		});
		expect(await matchProviderReply(autoAck, ["support@phishing.support"])).toEqual({ kind: "ambiguous" });

		// ...while a case reply quoting our PS reference still resolves uniquely.
		const caseReply = await simpleParser(pdrCaseReplyMime({
			domain: "bigelephant009.com",
			caseNumber: "53771629",
			trackingId: "PS-90c468801a39-R390846449564260940",
			threadToken: "thread::JDd5AkoHewy7AKj8qhp7T2E::",
		}));
		expect(await matchProviderReply(caseReply, ["support@phishing.support"])).toMatchObject({
			kind: "reply",
			mailKind: "reply",
			route: { id: route.id },
		});
	});

	test("ensureDecisionFollowUps backfills classified PDR replies and followUpProviderDecision replies in-thread with Salesforce token", async () => {
		const { route } = await createSubmittedPdrRoute({
			host: "gold.bigelephant009.com",
			trackingId: "PS-90c468801a39-R390846449564260940",
		});
		const stored = await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: route.reportId,
			routeId: route.id,
			kind: "reply",
			fromAddress: "abuse@publicdomainregistry.com",
			toAddresses: ["support@phishing.support"],
			subject: "Website - Phishing - bigelephant009.com - Case #: 53771629",
			textBody: "Kindly note, the reported URL is currently not resolving.\n\nthread::JDd5AkoHewy7AKj8qhp7T2E::",
			messageId: "<reply-53771629@sfdc.net>",
			inReplyTo: "<cf7-53771629@publicdomainregistry.com>",
			references: ["<cf7-53771629@publicdomainregistry.com>"],
			mailbox: "INBOX",
			uidValidity: 1,
			uid: 101,
			rawMime: { name: "inbound-101.eml", buffer: pdrCaseReplyMime({ domain: "bigelephant009.com", caseNumber: "53771629", trackingId: "PS-90c468801a39-R390846449564260940", threadToken: "thread::JDd5AkoHewy7AKj8qhp7T2E::" }) },
			attachments: [],
			occurredAt: new Date(),
		});
		await AbuseRepository.setMailClassification(stored.id, "needs_more_information", "PDR asked for exact URL and screenshot.");

		await ensureDecisionFollowUps();
		const queued = (await getDb()).select().from(jobs).where(eq(jobs.routeId, route.id)).all().filter((job) => job.jobType === "follow_up_provider_decision");
		expect(queued).toHaveLength(1);
		expect(queued[0]?.payload).toMatchObject({ state: "needs_more_information", messageId: stored.id.toString() });

		// Route notices also plan to reply in-thread to abuse@publicdomainregistry.com.
		const plan = await planRouteNotice(route, {
			body: "Additional evidence",
			attachments: [],
			correlationKey: "notice-plan-1",
		});
		expect(plan).toEqual({
			status: "would_send",
			to: "abuse@publicdomainregistry.com",
			subject: "Re: Website - Phishing - bigelephant009.com - Case #: 53771629",
			channel: "email",
		});

		const sent: Array<Record<string, unknown>> = [];
		const outcome = await followUpProviderDecision(
			{ routeId: route.id, state: "needs_more_information", detail: "PDR asked for exact URL and screenshot.", messageId: stored.id },
			{
				model: async () => ({
					output: [{
						type: "function_call",
						call_id: "answer",
						name: "answer",
						arguments: JSON.stringify({
							summary: "Explained doorway step and attached timestamped screenshot.",
							text: "Hello PublicDomainRegistry Abuse Team,\n\nThe phishing page at https://gold.bigelephant009.com/e is reached via https://jluxecspa.com/invite.html.",
							attachments: [],
						}),
					}],
				}),
				tools: {
					assertPublicHost: async () => undefined,
					liveness: {
						fetch: async () => new Response("<html><form>Sign in</form></html>", { headers: { "content-type": "text/html" } }),
						dns: { resolve4: async () => ["203.0.113.10"], resolve6: async () => [], resolveCname: async () => [] },
						rdap: { rdapLocator: async () => undefined },
					},
				},
				send: async (params) => {
					sent.push(params as unknown as Record<string, unknown>);
					return { status: "sent", rfcMessageId: "<out-1@phishing.support>" } as never;
				},
			},
		);

		expect(outcome).toBe("sent");
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			recipient: "abuse@publicdomainregistry.com",
			subject: "Re: Website - Phishing - bigelephant009.com - Case #: 53771629",
			inReplyTo: "<reply-53771629@sfdc.net>",
			references: ["<cf7-53771629@publicdomainregistry.com>", "<reply-53771629@sfdc.net>"],
		});
		expect(sent[0]?.body).toBe(
			"Hello PublicDomainRegistry Abuse Team,\n\nThe phishing page at https://gold.bigelephant009.com/e is reached via https://jluxecspa.com/invite.html.\n\nthread::JDd5AkoHewy7AKj8qhp7T2E::",
		);
	});

	test("skips email follow-up and route notices before PDR opens a case thread", async () => {
		const { route } = await createSubmittedPdrRoute({
			host: "just.water-wares.com",
			trackingId: "PS-fd8191801c8c-R390121583328369824",
		});
		expect(await planRouteNotice(route, {
			body: "Cold notice",
			attachments: [],
			correlationKey: "notice-cold",
		})).toEqual({ status: "no_channel" });
		expect(await followUpProviderDecision({
			routeId: route.id,
			state: "needs_more_information",
		})).toBe("skipped");
	});
});
