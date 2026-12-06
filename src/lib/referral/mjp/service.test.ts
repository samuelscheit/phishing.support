import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../../db/test_helpers";
import { campaignFixtures, kit, telegram } from "../../campaign/mail_testing";
import { CampaignRepository } from "../../campaign/repository";
import type { FetchLike } from "../../http/fetch";
import { getCampaignOverview } from "../overview";
import { preparePreservationNotices } from "../service";
import { generateTestRsaCert } from "./test_certs";
import { decryptCompactJwe, fromBase64 } from "./crypto";
import { MjpRepository } from "./repository";
import {
	connectMjpSession,
	disconnectMjpSession,
	recordManualMjpSubmission,
	retryFailedMjpSubmission,
	searchMjpRecipients,
	setMjpCaseReference,
	submitCampaignViaMjp,
	type MjpServiceDependencies,
} from "./service";
import { runMjpWorkerTick } from "./worker";

useTemporaryDatabase();

const envNames = ["SMTP_FROM", "REPLY_DOMAIN", "OPENAI_API_KEY"] as const;
const savedEnv = Object.fromEntries(envNames.map((n) => [n, process.env[n]]));

beforeEach(() => {
	process.env.SMTP_FROM = "support@phishing.support";
	process.env.REPLY_DOMAIN = "phishing.support";
	delete process.env.OPENAI_API_KEY;
});

afterAll(() => {
	for (const name of envNames) {
		const value = savedEnv[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const { memberOf, reportedSite, campaignOf } = campaignFixtures();

async function createGermanHostedCampaign() {
	await reportedSite(21n, "sparkasse-tan-verify.de", "abuse@hetzner.com");
	await reportedSite(22n, "sparkasse-login-check.de", "abuse@hetzner.com");
	await CampaignRepository.recordIndicators(memberOf(21n), [
		telegram("8001"),
		{ kind: "origin_ip", value: "116.202.10.20", links: false, evidence: { country: "DE", asns: [{ asn: 24940, name: "HETZNER-AS" }] } },
	]);
	await CampaignRepository.recordIndicators(memberOf(22n), [
		telegram("8001"),
		kit("d".repeat(64)),
		{ kind: "origin_ip", value: "116.202.10.20", links: false, evidence: { country: "DE", asns: [{ asn: 24940, name: "HETZNER-AS" }] } },
	]);
	return campaignOf(21n);
}

type RecordedRequest = {
	method: string;
	path: string;
	headers: Headers;
	jsonBody?: Record<string, unknown>;
	formFields?: Record<string, unknown>;
};

function createMockMjpServer(options: {
	senderCertPem: string;
	recipientCertPem: string;
	nowMs: () => number;
	failAuth?: () => boolean;
	failOnSend?: () => boolean;
	rotateCookiesOnKeepAlive?: boolean;
	outgoingStatus?: () => "SENDING" | "SENT" | "FAILED";
}) {
	const requests: RecordedRequest[] = [];
	const sentMessages: Array<{ messageUuid: string; payload: Record<string, unknown> }> = [];
	const uploadedAttachments: Array<{ uuid: string; fileName: string; hashAlgorithm: string; hashValue: string; size: number }> = [];

	const fetchMock: FetchLike = async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input.toString());
		const method = init?.method ?? "GET";
		const headers = new Headers(init?.headers);
		const path = url.pathname.replace(/^\/api\/v1\/public/, "");

		const rec: RecordedRequest = { method, path, headers };
		if (init?.body instanceof FormData) {
			const fields: Record<string, unknown> = {};
			for (const [k, v] of init.body.entries()) {
				fields[k] = typeof v === "string" ? v : { size: v.size, type: v.type };
			}
			rec.formFields = fields;
		} else if (typeof init?.body === "string" && init.body) {
			rec.jsonBody = JSON.parse(init.body) as Record<string, unknown>;
		}
		requests.push(rec);

		if (options.failAuth?.()) {
			return new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });
		}

		if (method === "POST" && path === "/session/keep-alive") {
			const resHeaders = new Headers({ "content-type": "application/json" });
			if (options.rotateCookiesOnKeepAlive) {
				resHeaders.append("set-cookie", "JSESSIONID=ROTATED_JSESS_99; Path=/; HttpOnly");
				resHeaders.append("set-cookie", "XSRF-TOKEN=ROTATED_XSRF_99; Path=/");
			}
			return new Response(
				JSON.stringify({
					inactivityTimeout: options.nowMs() + 30 * 60_000,
					absoluteTimeout: options.nowMs() + 120 * 60_000,
				}),
				{ status: 200, headers: resHeaders },
			);
		}
		if (method === "GET" && path === "/user/baseInfo") {
			return Response.json({ firstName: "Samuel", lastName: "Scheit", hasAccount: true });
		}
		if (method === "GET" && path === "/user/extendedInfo") {
			return Response.json({ safeId: "DE.BundID.Sender.0001", firstName: "Samuel", lastName: "Scheit" });
		}
		if (method === "POST" && path === "/safe/accounts") {
			return Response.json({
				listState: "OK",
				results: [
					{
						safeId: "DE.Justiz.HE.ZIT.9999",
						surname: "Generalstaatsanwaltschaft Frankfurt am Main",
						organization: "ZIT",
						city: "Frankfurt am Main",
						egvpRoles: ["Staatsanwaltschaft"],
					},
				],
			});
		}
		if (method === "POST" && path === "/safe/account") {
			const safeId = String(rec.jsonBody?.safeId ?? "");
			if (safeId === "DE.BundID.Sender.0001") {
				return Response.json({
					safeAccount: { safeId, surname: "Scheit", firstName: "Samuel" },
					readerCertificate: options.senderCertPem,
				});
			}
			return Response.json({
				safeAccount: {
					safeId,
					surname: "Generalstaatsanwaltschaft Frankfurt am Main",
					organization: "ZIT",
					city: "Frankfurt am Main",
					egvpRoles: ["Staatsanwaltschaft"],
					externalId: "M1201S",
				},
				readerCertificate: options.recipientCertPem,
			});
		}
		if (method === "POST" && path === "/messages/ebo/outgoing/attachment") {
			uploadedAttachments.push({
				uuid: String(rec.formFields?.attachmentUuid ?? ""),
				fileName: String(rec.formFields?.fileName ?? ""),
				hashAlgorithm: String(rec.formFields?.hashAlgorithm ?? ""),
				hashValue: String(rec.formFields?.hashValue ?? ""),
				size: (rec.formFields?.encryptedFileData as { size?: number })?.size ?? 0,
			});
			return new Response(null, { status: 204 });
		}
		if (method === "POST" && path === "/messages/ebo/outgoing/message") {
			if (options.failOnSend?.()) {
				return Response.json({ message: "Temporary gateway error" }, { status: 502 });
			}
			const payload = rec.jsonBody ?? {};
			sentMessages.push({ messageUuid: String(payload.messageUuid ?? ""), payload });
			return new Response(null, { status: 204 });
		}
		if (method === "GET" && path === "/messages/ebo/outgoing") {
			const st = options.outgoingStatus?.() ?? "SENT";
			return Response.json({
				total: sentMessages.length,
				eboMessages: sentMessages.map((m) => ({
					messageUuid: m.messageUuid,
					ozgppCreationTime: options.nowMs(),
					sentStatus: st,
				})),
			});
		}
		if (method === "GET" && path.startsWith("/messages/ebo/outgoing/message/")) {
			const uuid = decodeURIComponent(path.slice("/messages/ebo/outgoing/message/".length));
			const st = options.outgoingStatus?.() ?? "SENT";
			return Response.json({
				messageUuid: uuid,
				sentStatus: st,
				vhnSignatureCheck: "VALID",
				deliveryTimestamp: options.nowMs(),
			});
		}
		if (method === "GET" && path === "/messages/ebo/incoming") {
			return Response.json({
				total: 2,
				eboMessages: [
					{ messageUuid: "in-1", ozgppCreationTime: options.nowMs() - 60_000, read: false },
					{ messageUuid: "in-2", ozgppCreationTime: options.nowMs() - 3600_000, read: true },
				],
			});
		}
		return Response.json({ error: `Unhandled mock route ${method} ${path}` }, { status: 404 });
	};

	return { fetchMock, requests, sentMessages, uploadedAttachments };
}

describe("MJP session, queue dispatch, keep-alive worker & preservation integration", () => {
	test("connects via cURL, rotates cookies, never leaks raw cookies publicly, searches SAFE, and sends encrypted 3-PDF filing", async () => {
		const [sender, recipient] = await Promise.all([
			generateTestRsaCert("Samuel Scheit"),
			generateTestRsaCert("ZIT Frankfurt"),
		]);
		let nowMs = 1_800_000_000_000;
		const mock = createMockMjpServer({
			senderCertPem: sender.certPem,
			recipientCertPem: recipient.certPem,
			nowMs: () => nowMs,
			rotateCookiesOnKeepAlive: true,
		});
		const deps: MjpServiceDependencies = {
			fetch: mock.fetchMock,
			now: () => new Date(nowMs),
			complainant: () => ({ name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"] }),
			resolvePartner: async (extId) => ({ kind: "gericht", code: extId }),
			dossier: {
				lookupNetwork: {
					registered: async () => "DE",
					located: async () => "DE",
					resolve: async () => ["116.202.10.20"],
					asns: async () => [24940],
				},
			},
		};

		const campaignId = await createGermanHostedCampaign();

		// 1. Connect via raw curl & verify Set-Cookie rotation + cookie redaction
		const connected = await connectMjpSession(
			{ raw: `curl 'https://api.mjp.justiz.de/api/v1/public/session/keep-alive' -H 'cookie: XSRF-TOKEN=INIT_XSRF; JSESSIONID=INIT_JSESS'` },
			deps,
		);
		expect(connected.session.status).toBe("active");
		expect(connected.session.userDisplayName).toBe("Samuel Scheit");
		expect(connected.session.userSafeId).toBe("DE.BundID.Sender.0001");
		expect(connected.session.incomingCount).toBe(2);
		expect(connected.session.incomingUnreadCount).toBe(1);
		expect("jsessionId" in connected.session).toBe(false);
		expect("xsrfToken" in connected.session).toBe(false);

		const stored = await MjpRepository.getSessionRow();
		expect(stored?.jsessionId).toBe("ROTATED_JSESS_99");
		expect(stored?.xsrfToken).toBe("ROTATED_XSRF_99");

		// 2. Search SAFE directory
		const found = await searchMjpRecipients({ surname: "Generalstaatsanwaltschaft Frankfurt", city: "Frankfurt" }, deps);
		expect(found.results).toHaveLength(1);
		const targetSafeId = found.results[0]!.safeId;

		// 3. Submit campaign via MJP directly
		const submission = await submitCampaignViaMjp(
			{
				campaignId,
				authorityId: "he-zit",
				readerSafeId: targetSafeId,
				kind: "complaint",
			},
			deps,
		);
		expect(submission.status).toBe("sent");
		expect(submission.remoteStatus).toBe("SENDING");
		expect(submission.messageUuid).toBeTruthy();
		expect(submission.attachmentNames).toEqual([
			`01_Strafanzeige_${campaignId.toString()}.pdf`,
			`02_Anlage_Seiten_und_Indikatoren_${campaignId.toString()}.pdf`,
			`03_Anlage_Anbieter_und_Herausgabe_${campaignId.toString()}.pdf`,
		]);

		// Verify exact MJP headers on outgoing API calls
		const msgReq = mock.requests.find((r) => r.method === "POST" && r.path === "/messages/ebo/outgoing/message")!;
		expect(msgReq.headers.get("origin")).toBe("https://mjp.justiz.de");
		expect(msgReq.headers.get("referer")).toBe("https://mjp.justiz.de/");
		expect(msgReq.headers.get("x-xsrf-token")).toBe("ROTATED_XSRF_99");
		expect(msgReq.headers.get("cookie")).toContain("JSESSIONID=ROTATED_JSESS_99");

		// Verify 4 attachments uploaded (3 PDFs + xjustiz_nachricht.xml) & valid encrypted payload
		expect(mock.uploadedAttachments.map((a) => a.fileName)).toEqual([
			`01_Strafanzeige_${campaignId.toString()}.pdf`,
			`02_Anlage_Seiten_und_Indikatoren_${campaignId.toString()}.pdf`,
			`03_Anlage_Anbieter_und_Herausgabe_${campaignId.toString()}.pdf`,
			"xjustiz_nachricht.xml",
		]);
		expect(mock.sentMessages).toHaveLength(1);
		const sentPayload = mock.sentMessages[0]!.payload;
		const readerMetaJwe = Buffer.from(fromBase64(String(sentPayload.readerEncMetadata))).toString("utf8");
		const decodedMeta = JSON.parse(await decryptCompactJwe(readerMetaJwe, sender.privateKey));
		expect(decodedMeta.safeId).toBe(targetSafeId);
		expect(decodedMeta.organization).toBe("ZIT");

		// 4. Advance clock by 9 minutes -> worker runs keep-alive & syncs SENDING -> SENT
		nowMs += 9 * 60_000;
		const tick = await runMjpWorkerTick(deps);
		expect(tick.keepAliveRan).toBe(true);
		expect(tick.syncRan).toBe(true);
		const syncedSub = await MjpRepository.getSubmission(BigInt(submission.id));
		expect(syncedSub?.remoteStatus).toBe("SENT");
		expect(syncedSub?.receiptMeta?.vhnSignatureCheck).toBe("VALID");

		// 5. Campaign list shows DE server badge + MJP summary
		const list = await CampaignRepository.listCampaigns();
		const listed = list.find((c) => c.campaign.id === campaignId)!;
		expect(listed.hasGermanServer).toBe(true);
		expect(listed.mjpSummary?.latestStatus).toBe("sent");
		expect(listed.mjpSummary?.remoteStatus).toBe("SENT");
	});

	test("queues submission when offline, auto-dispatches on reconnect, and marks session expired at absoluteTimeout or 401", async () => {
		const [sender, recipient] = await Promise.all([
			generateTestRsaCert("Samuel Scheit"),
			generateTestRsaCert("ZCB Bamberg"),
		]);
		let nowMs = 1_800_000_000_000;
		let failAuth = false;
		const mock = createMockMjpServer({
			senderCertPem: sender.certPem,
			recipientCertPem: recipient.certPem,
			nowMs: () => nowMs,
			failAuth: () => failAuth,
		});
		const deps: MjpServiceDependencies = {
			fetch: mock.fetchMock,
			now: () => new Date(nowMs),
			complainant: () => ({ name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"] }),
			resolvePartner: async (_id, name) => ({ kind: "sonstige", label: name }),
			dossier: {
				lookupNetwork: {
					registered: async () => "DE",
					located: async () => "DE",
					resolve: async () => ["116.202.10.20"],
					asns: async () => [24940],
				},
			},
		};

		const campaignId = await createGermanHostedCampaign();

		// Offline queue
		const queued = await submitCampaignViaMjp(
			{
				campaignId,
				authorityId: "by-zcb",
				readerSafeId: "DE.Justiz.BY.ZCB.1",
				kind: "complaint",
				queueIfOffline: true,
			},
			deps,
		);
		expect(queued.status).toBe("queued");
		expect(mock.sentMessages).toHaveLength(0);

		// Reconnecting cookies automatically dispatches the queued filing once!
		const connected = await connectMjpSession({ jsessionId: "LIVE_SESS", xsrfToken: "LIVE_XSRF" }, deps);
		expect(connected.dispatchedCount).toBe(1);
		expect(mock.sentMessages).toHaveLength(1);
		expect((await MjpRepository.getSubmission(BigInt(queued.id)))?.status).toBe("sent");

		// Running another worker tick never double-sends
		await runMjpWorkerTick(deps);
		expect(mock.sentMessages).toHaveLength(1);

		// 401 during keep-alive marks session expired
		failAuth = true;
		nowMs += 10 * 60_000;
		await runMjpWorkerTick(deps);
		expect((await MjpRepository.getSessionPublic()).status).toBe("expired");

		// Reconnect, then advance past absoluteTimeout (~2h) -> worker marks expired without calling API
		failAuth = false;
		await connectMjpSession({ jsessionId: "LIVE_SESS_2", xsrfToken: "LIVE_XSRF_2" }, deps);
		const reqCountBefore = mock.requests.length;
		nowMs += 125 * 60_000;
		await runMjpWorkerTick(deps);
		expect((await MjpRepository.getSessionPublic()).status).toBe("expired");
		expect(mock.requests.length).toBe(reqCountBefore);

		// Disconnect clears credentials completely
		await disconnectMjpSession(deps);
		const disconnectedRow = await MjpRepository.getSessionRow();
		expect(disconnectedRow?.status).toBe("disconnected");
		expect(disconnectedRow?.jsessionId).toBe("");
		expect(disconnectedRow?.xsrfToken).toBe("");
	});

	test("manual Option A submission + MJP Aktenzeichen unlocks canPreparePreservation and provider preservation notices", async () => {
		const campaignId = await createGermanHostedCampaign();
		const manual = await recordManualMjpSubmission(
			{
				campaignId,
				authorityId: "he-zit",
				kind: "complaint",
			},
			{
				dossier: {
					lookupNetwork: {
						registered: async () => "DE",
						located: async () => "DE",
						resolve: async () => ["116.202.10.20"],
						asns: async () => [24940],
					},
				},
			},
		);
		expect(manual.status).toBe("sent");
		expect(manual.remoteStatus).toBe("MANUAL");

		const beforeRef = await getCampaignOverview(campaignId);
		expect(beforeRef?.canPreparePreservation).toBe(false);
		expect(beforeRef?.hasGermanInfrastructure).toBe(true);
		expect(beforeRef?.mjpSubmissions).toHaveLength(1);

		await setMjpCaseReference(BigInt(manual.id), "6110 Js 54321/26");

		const afterRef = await getCampaignOverview(campaignId);
		expect(afterRef?.canPreparePreservation).toBe(true);
		expect(afterRef?.mjpSubmissions[0]?.caseReference).toBe("6110 Js 54321/26");

		// Preservation notices now draft cleanly using the MJP authority & Aktenzeichen!
		const notices = await preparePreservationNotices(campaignId, {
			complainant: () => ({ name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"] }),
			dossier: {
				lookupNetwork: {
					registered: async () => "DE",
					located: async () => "DE",
					resolve: async () => ["116.202.10.20"],
					asns: async () => [24940],
				},
			},
		});
		expect(notices).toHaveLength(1);
		expect(notices[0]!.verifiedEmail).toBe("abuse@hetzner.com");
		const draft = notices[0]!.resolutionSnapshot.approvalDraft as { subject: string; body: string };
		expect(draft.subject).toContain("6110 Js 54321/26");
		expect(draft.body).toContain("Generalstaatsanwaltschaft Frankfurt am Main");
	});

	test("preserves messageUuid and refuses blind retry when final sendOutgoingMessage fails ambiguously", async () => {
		const [sender, recipient] = await Promise.all([
			generateTestRsaCert("Samuel Scheit"),
			generateTestRsaCert("ZIT Frankfurt"),
		]);
		const nowMs = 1_800_000_000_000;
		const mock = createMockMjpServer({
			senderCertPem: sender.certPem,
			recipientCertPem: recipient.certPem,
			nowMs: () => nowMs,
			failOnSend: () => true,
		});
		const deps: MjpServiceDependencies = {
			fetch: mock.fetchMock,
			now: () => new Date(nowMs),
			complainant: () => ({ name: "Samuel Scheit", addressLines: ["Musterstraße 1", "80331 München"] }),
			resolvePartner: async (_id, name) => ({ kind: "sonstige", label: name }),
			dossier: {
				lookupNetwork: {
					registered: async () => "DE",
					located: async () => "DE",
					resolve: async () => ["116.202.10.20"],
					asns: async () => [24940],
				},
			},
		};
		const campaignId = await createGermanHostedCampaign();
		await connectMjpSession({ jsessionId: "SESS_FAIL", xsrfToken: "XSRF_FAIL" }, deps);

		const failed = await submitCampaignViaMjp(
			{ campaignId, authorityId: "he-zit", readerSafeId: "DE.Justiz.HE.ZIT.9999", kind: "complaint" },
			deps,
		);
		expect(failed.status).toBe("failed");
		expect(failed.messageUuid).toBeTruthy();
		await expect(retryFailedMjpSubmission(BigInt(failed.id), deps)).rejects.toThrow("Nachrichten-ID");
	});
});
