import { describe, expect, test } from "bun:test";
import { serviceUserAgent } from "../../../network/service_identity";

import { useTemporaryDatabase } from "../../../db/test_helpers";
import { validateAbuseReportRequest } from "../../contracts";
import { AbuseRepository } from "../../repository";
import { ProviderSubmissionDuplicateError, ProviderSubmissionRejectedError, ProviderSubmissionRetryLaterError } from "../submission_contracts";
import { executeProviderSubmission } from "../submission_execution";
import type { ProviderSubmissionProvider } from "../submission_contracts";
import { NETCRAFT_PROVIDER } from "./definition";
import { buildNetcraftSubmissionPayload } from "./payload";
import { netcraftDuplicateOfRejection, netcraftSubmissionUrl, parseNetcraftSubmissionResponse, netcraftDraft, submitNetcraftSubmission } from "./submission";
import { defineProvider } from "../kit/provider";

useTemporaryDatabase();

function payload() {
	const result = buildNetcraftSubmissionPayload({
		target: "phishing.example.com",
		observedUrls: ["https://login.phishing.example.com/collect"],
		description: "The page harvests credentials.",
		reporterEmail: "reports@phishing.support",
	});
	if (!result) throw new Error("Expected a Netcraft payload.");
	return result;
}

describe("Netcraft v3 submission response", () => {
	test("retains the provider UUID and status endpoint after explicit acceptance", async () => {
		await expect(parseNetcraftSubmissionResponse(
			new Response(JSON.stringify({ message: "Successfully reported", uuid: "AaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa" })),
			payload(),
		)).resolves.toEqual({
			confirmationId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			confirmationText: "Successfully reported",
			finalUrl: "https://report.netcraft.com/api/v3/submission/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			submittedTargets: ["phishing.example.com"],
		});
	});

	test("treats explicit non-429 client errors as rejections and HTTP 429 as retry-later", async () => {
		await expect(parseNetcraftSubmissionResponse(
			new Response(JSON.stringify({ error: "Invalid URLs" }), { status: 400 }),
			payload(),
		)).rejects.toBeInstanceOf(ProviderSubmissionRejectedError);
		const limited = await parseNetcraftSubmissionResponse(
			new Response("Too many URLs", { status: 429, headers: { "retry-after": "120" } }),
			payload(),
		).catch((error: unknown) => error);
		expect(limited).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((limited as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(120_000);
		const limitedDefault = await parseNetcraftSubmissionResponse(
			new Response("Too many URLs", { status: 429 }),
			payload(),
		).catch((error: unknown) => error);
		expect(limitedDefault).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((limitedDefault as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(15 * 60_000);
	});

	test("reads exactly Netcraft's duplicate answer as already reported, every other 4xx as a rejection", async () => {
		const duplicate = '{"details":[{"message":"Duplicate of a recent submission"}],"error":"Bad Request","status":400}';
		const error = await parseNetcraftSubmissionResponse(new Response(duplicate, { status: 400 }), payload()).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(ProviderSubmissionDuplicateError);
		expect(error).toMatchObject({
			urls: ["https://login.phishing.example.com/collect"],
			receipt: { confirmationText: "Netcraft already had a recent submission for https://login.phishing.example.com/collect.", submittedTargets: ["phishing.example.com"] },
		});
		for (const [status, body] of [
			[409, duplicate],
			[400, '{"details":[{"message":"Duplicate of a recent submission"},{"message":"Invalid URL"}]}'],
			[400, '{"details":[]}'],
			[400, '{"details":[{"message":"duplicate of a recent submission"}]}'],
			[400, '{"message":"Duplicate of a recent submission"}'],
			[400, "Duplicate of a recent submission"],
		] as const) {
			const rejected = await parseNetcraftSubmissionResponse(new Response(body, { status }), payload()).catch((caught: unknown) => caught);
			expect(rejected).toBeInstanceOf(ProviderSubmissionRejectedError);
			expect(rejected).not.toBeInstanceOf(ProviderSubmissionDuplicateError);
		}
		// A run rejected before duplicates were recognised, exactly as production recorded it.
		expect(netcraftDuplicateOfRejection(`Netcraft report was rejected with HTTP 400: ${duplicate}`, payload())?.urls).toEqual(["https://login.phishing.example.com/collect"]);
		expect(netcraftDuplicateOfRejection(`Netcraft report was rejected with HTTP 409: ${duplicate}`, payload())).toBeUndefined();
		expect(netcraftDuplicateOfRejection('Netcraft report was rejected with HTTP 400: {"error":"Invalid URLs"}', payload())).toBeUndefined();
	});

	test("fails closed for malformed success evidence and upstream failures", async () => {
		await expect(parseNetcraftSubmissionResponse(
			new Response("not json"),
			payload(),
		)).rejects.toThrow("valid JSON confirmation");
		await expect(parseNetcraftSubmissionResponse(
			new Response(JSON.stringify({ message: "Accepted" })),
			payload(),
		)).rejects.toThrow("valid submission UUID");
		await expect(parseNetcraftSubmissionResponse(
			new Response("upstream unavailable", { status: 502 }),
			payload(),
		)).rejects.toThrow("submission failed with HTTP 502");
	});

	test("constructs a fixed API status URL only from an exact Netcraft identifier", () => {
		expect(netcraftSubmissionUrl("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(
			"https://report.netcraft.com/api/v3/submission/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		);
		expect(() => netcraftSubmissionUrl("https://attacker.example/")).toThrow("invalid submission UUID");
	});

	test("executes one durable API submission with every observed URL", async () => {
		const request = await validateAbuseReportRequest({
			targets: ["phishing.example.com"],
			allegationCategory: "phishing",
			reporterName: "Test Reporter",
			reporterContactEmail: "reporter@example.org",
			description: "The URLs host credential-harvesting pages.",
			observedUrls: [{
				target: "phishing.example.com",
				urls: [
					"https://login.phishing.example.com/collect",
					"https://phishing.example.com/alternate",
				],
			}],
		});
		const created = await AbuseRepository.createReport({ request, reporter: { reporterIp: "8.8.8.8" } });
		const [target] = await AbuseRepository.listTargets(created.reportId);
		if (!target) throw new Error("Expected a report target.");
		const route = await AbuseRepository.upsertResolvedRoute(target.id, {
			routeKey: "provider_submission:netcraft:supplemental",
			providerRegistryKey: NETCRAFT_PROVIDER.key,
			providerDisplayName: NETCRAFT_PROVIDER.displayName,
			routeType: "provider_submission",
			providerDefinitionVersion: NETCRAFT_PROVIDER.version,
			providerDefinitionHash: NETCRAFT_PROVIDER.contentHash,
			resolverProvenance: { source: "netcraft_submission_test" },
			resolutionSnapshot: { source: "netcraft_submission_test" },
			status: "verified",
		});

		let requestUrl: string | undefined;
		let requestBody: Record<string, unknown> | undefined;
		let requestInit: RequestInit | undefined;
		const provider = defineProvider({
			definition: NETCRAFT_PROVIDER,
			draft: netcraftDraft,
			submit: async (context) => submitNetcraftSubmission(context, {
				fetch: async (input, init) => {
					requestUrl = String(input);
					requestInit = init;
					requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
					expect(await AbuseRepository.getProviderRun(context.runId!)).toMatchObject({
						executionStatus: "submission_started",
					});
					return new Response(JSON.stringify({
						message: "Successfully reported",
						uuid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					}));
				},
			}),
		});

		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toEqual({
			outcome: "submitted",
			runId: expect.any(BigInt),
		});
		expect(requestUrl).toBe(NETCRAFT_PROVIDER.reportUrlsUrl);
		expect(requestInit?.method).toBe("POST");
		expect(requestInit?.redirect).toBe("error");
		expect(new Headers(requestInit?.headers).get("content-type")).toBe("application/json");
		expect(new Headers(requestInit?.headers).get("accept")).toBe("application/json");
		expect(new Headers(requestInit?.headers).get("user-agent")).toBe(serviceUserAgent);
		expect(requestBody).toMatchObject({
			email: "support@phishing.support",
			urls: [
				{ url: "https://login.phishing.example.com/collect" },
				{ url: "https://phishing.example.com/alternate" },
			],
		});
		expect(requestBody?.reason).toContain("Netcraft");
		expect(requestBody?.reason).toContain("credential");
		expect(requestBody?.reason).not.toContain("The URLs host credential-harvesting pages.");
		const [run] = await AbuseRepository.listProviderRunsForReport(created.reportId);
		expect(run).toMatchObject({
			executionStatus: "completed",
			confirmationId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			finalUrl: "https://report.netcraft.com/api/v3/submission/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			submittedTargets: ["phishing.example.com"],
		});
	});

	test("HTTP 429 releases the submission marker so the same run files on retry instead of dying as provider_rejected", async () => {
		const request = await validateAbuseReportRequest({
			targets: ["rate-limited.example.com"],
			allegationCategory: "phishing",
			reporterName: "Test Reporter",
			reporterContactEmail: "reporter@example.org",
			description: "The URL hosts a credential-harvesting page.",
			observedUrls: [{ target: "rate-limited.example.com", urls: ["https://rate-limited.example.com/login"] }],
		});
		const created = await AbuseRepository.createReport({ request, reporter: { reporterIp: "8.8.8.8" } });
		const [target] = await AbuseRepository.listTargets(created.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "provider_submission:netcraft:supplemental",
			providerRegistryKey: NETCRAFT_PROVIDER.key,
			providerDisplayName: NETCRAFT_PROVIDER.displayName,
			routeType: "provider_submission",
			providerDefinitionVersion: NETCRAFT_PROVIDER.version,
			providerDefinitionHash: NETCRAFT_PROVIDER.contentHash,
			resolverProvenance: { source: "netcraft_submission_test" },
			resolutionSnapshot: { source: "netcraft_submission_test" },
			status: "verified",
		});

		let attempts = 0;
		const provider = defineProvider({
			definition: NETCRAFT_PROVIDER,
			draft: netcraftDraft,
			submit: (context) => submitNetcraftSubmission(context, {
				fetch: async () => {
					attempts += 1;
					if (attempts === 1) return new Response("Rate limit exceeded", { status: 429, headers: { "retry-after": "60" } });
					return new Response(JSON.stringify({ message: "Successfully reported", uuid: "cccccccccccccccccccccccccccccccc" }));
				},
			}),
		});

		const first = await executeProviderSubmission({ routeId: route.id, provider }).catch((error: unknown) => error);
		expect(first).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect((first as ProviderSubmissionRetryLaterError).retryAfterMs).toBe(60_000);
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("running");
		expect((await AbuseRepository.getLatestProviderRunForRoute(route.id))?.executionStatus).toBe("starting");

		await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toMatchObject({ outcome: "submitted" });
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("submitted");
		expect(attempts).toBe(2);
	});
});
