import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { validateAbuseReportRequest } from "../abuse/contracts";
import { AbuseRepository } from "../abuse/repository";
import { abuseReports, abuseTargets, jobs } from "../abuse/schema";
import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { generateId } from "../db/ids";
import { useTemporaryDatabase } from "../db/test_helpers";
import { HOUR_MS } from "../util/date_time";
import { checkReportedSite } from "./reported_site";
import type { SiteCheckDependencies } from "./check";
import { verifyReportedContent } from "./content";
import { listSiteChecksForTargets, livenessJobKey, recordSiteCheck } from "./repository";
import { runLivenessCheck, scheduleLivenessChecks } from "./schedule";
import { TAKEN_DOWN_STATES, type SiteCheckState } from "./schema";

useTemporaryDatabase();

const REPORTED = new Date("2026-11-20T10:00:00Z");
const hour = (hours: number) => new Date(REPORTED.getTime() + hours * HOUR_MS);
const NOW = hour(100);
const KIT = "<html><head><title>Sign in</title></head><body><form><input type=password></form></body></html>";

type Owner = { reportId: bigint; targetId: bigint; url: string };

/** A report of the case, its target resolved: the case's own (no key) or one linked to it by `key`. */
async function report(submissionId: bigint, host: string, key: string | null, options: { status?: "canceled" } = {}): Promise<Owner> {
	const url = `https://${host}/${key ? "c" : "login"}`;
	const request = await validateAbuseReportRequest({ targets: [host], allegationCategory: "phishing", description: `Phishing at ${url}.`, observedUrls: [{ target: host, urls: [url] }] });
	const { reportId } = await AbuseRepository.createReport({ request, reporter: {} });
	const db = await getDb();
	db.update(abuseReports).set({ submissionId, idempotencyKey: key, createdAt: REPORTED, ...(options.status ? { status: options.status } : {}) }).where(eq(abuseReports.id, reportId)).run();
	db.delete(jobs).where(eq(jobs.reportId, reportId)).run();
	const [target] = await AbuseRepository.listTargets(reportId);
	await AbuseRepository.setTargetResolution({ targetId: target!.id, status: "resolved", resolverSnapshot: {} });
	return { reportId, targetId: target!.id, url };
}

/** The case's site and the backends it sends stolen data to, each its own linked report. */
async function kitCase(backends: Array<{ host: string; kind?: "exfil" | "data-drop" | "payload-host"; status?: "canceled" }>) {
	const submissionId = generateId();
	await SubmissionsEntity.create({ id: submissionId, kind: "website", dedupeKey: `backends-${submissionId}`, status: "reported", data: { kind: "website", website: { url: "https://kit-example.com/login", routes: [] } } });
	const site = await report(submissionId, "kit-example.com", null);
	const linked = [];
	for (const [index, backend] of backends.entries()) linked.push(await report(submissionId, backend.host, `${backend.kind ?? "exfil"}:${submissionId}:${index}`, backend.status ? { status: backend.status } : {}));
	return { site, backends: linked };
}

/** Record what liveness found at each hour after the report. */
async function checked(owner: Owner, ...states: Array<[number, SiteCheckState]>) {
	for (const [hours, state] of states) {
		await recordSiteCheck(owner, { url: owner.url, state, detail: "test", httpStatus: null, finalUrl: owner.url, resolvedAddresses: [], domainStatuses: [], pageFingerprints: null, checkedAt: hour(hours) });
	}
}

/** The case's site as a visit finds it: answering with its kit, sending nothing, or gone from DNS. */
function visit(state: "up" | "unreachable" | "gone" | "cdn"): SiteCheckDependencies {
	return {
		dns: {
			resolve4: async () => {
				if (state === "gone") throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
				return ["203.0.113.10"];
			},
			resolve6: async () => { throw Object.assign(new Error("ENODATA"), { code: state === "gone" ? "ENOTFOUND" : "ENODATA" }); },
			resolveCname: async () => { throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); },
		},
		rdap: { rdapLocator: async () => undefined },
		assertPublicHost: async () => undefined,
		now: () => NOW,
		fetch: async () => {
			if (state === "unreachable") throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
			if (state === "cdn") return new Response("<title>Suspected Phishing</title><form action=/cdn-cgi/phish-bypass></form>", { status: 403, headers: { "content-type": "text/html", "cf-ray": "8f3a2b1c9d0e4f56-FRA" } });
			return new Response(KIT, { headers: { "content-type": "text/html" } });
		},
	};
}

const stateOf = async (owner: Owner, state: Parameters<typeof visit>[0] = "up") => (await checkReportedSite(owner, visit(state))).state;

describe("a reported site that stops answering", () => {
	/** The case's site, its earlier checks recorded, as a visit at hour 100 finds it. */
	const after = async (state: Parameters<typeof visit>[0], ...earlier: Array<[number, SiteCheckState]>) => {
		const { site } = await kitCase([]);
		await checked(site, ...earlier);
		return checkReportedSite(site, visit(state));
	};

	test("is unreachable until three checks in a row span 72 hours, then persistently_unreachable, a takedown", async () => {
		expect((await after("unreachable")).state).toBe("unreachable");
		// Two checks, days apart.
		expect((await after("unreachable", [10, "unreachable"])).state).toBe("unreachable");
		// Three checks within 72 hours.
		expect((await after("unreachable", [40, "unreachable"], [70, "unreachable"])).state).toBe("unreachable");
		expect((await after("unreachable", [28.1, "unreachable"], [70, "unreachable"])).state).toBe("unreachable");
		const lasting = await after("unreachable", [1, "online"], [28, "unreachable"], [70, "unreachable"]);
		expect(lasting.state).toBe("persistently_unreachable");
		expect(lasting.detail).toEndWith(`Not answering on every check since ${hour(28).toISOString()}.`);
		expect(TAKEN_DOWN_STATES).toContain(lasting.state);
		// A run already recorded as lasting goes on.
		expect((await after("unreachable", [1, "unreachable"], [80, "persistently_unreachable"])).state).toBe("persistently_unreachable");
	});

	test("an answer in between starts over, and checks before the report do not count", async () => {
		expect((await after("unreachable", [1, "unreachable"], [20, "unreachable"], [50, "online"], [70, "unreachable"])).state).toBe("unreachable");
		expect((await after("unreachable", [1, "unreachable"], [20, "unreachable"], [50, "removed"], [70, "unreachable"])).state).toBe("unreachable");
		expect((await after("unreachable", [-30, "unreachable"], [-10, "unreachable"], [50, "unreachable"])).state).toBe("unreachable");
	});

	test("any other visit keeps its own state, whatever came before", async () => {
		expect((await after("up", [1, "unreachable"], [20, "unreachable"])).state).toBe("online");
		expect((await after("gone", [1, "unreachable"], [20, "unreachable"])).state).toBe("domain_gone");
		expect((await after("cdn", [1, "unreachable"], [20, "unreachable"])).state).toBe("cdn_blocked");
	});

	test("liveness records it and escalation verification calls it gone at the check", async () => {
		const { site } = await kitCase([]);
		await checked(site, [1, "unreachable"], [24, "unreachable"]);
		await scheduleLivenessChecks(site.targetId);
		const job = (await getDb()).select().from(jobs).where(eq(jobs.dedupeKey, livenessJobKey(site.targetId))).get()!;
		await runLivenessCheck({ jobId: job.id, targetId: site.targetId, dependencies: visit("unreachable") });
		expect((await listSiteChecksForTargets([site.targetId])).map((check) => check.state)).toEqual(["unreachable", "unreachable", "persistently_unreachable"]);

		const verification = await verifyReportedContent(site, {}, { site: visit("unreachable"), visitSite: async () => { throw new Error("The browser was not expected."); } });
		expect(verification).toMatchObject({ verdict: "gone", tier: "check", state: "persistently_unreachable" });
	});
});

describe("a reported site whose data drops are down", () => {
	test("answers, but every backend is down by its own checks: backend_down, a takedown naming the dead hosts", async () => {
		const { site, backends } = await kitCase([{ host: "electrofringe.net", kind: "data-drop" }, { host: "drop.example.org" }, { host: "8.8.4.4" }]);
		await checked(backends[0]!, [1, "online"], [6, "unreachable"], [24, "unreachable"], [80, "unreachable"]);
		await checked(backends[1]!, [1, "host_suspended"]);
		await checked(backends[2]!, [1, "online"], [6, "removed"]);
		const result = await checkReportedSite(site, visit("up"));
		expect(result.state).toBe("backend_down");
		expect(result.detail).toBe("HTTP 200. Every host the site sends stolen data to is down: electrofringe.net, drop.example.org, 8.8.4.4.");
		expect(result.httpStatus).toBe(200);
		expect(TAKEN_DOWN_STATES).toContain(result.state);
	});

	test("one backend still up keeps the site online", async () => {
		const { site, backends } = await kitCase([{ host: "electrofringe.net" }, { host: "drop.example.org", kind: "data-drop" }]);
		await checked(backends[0]!, [1, "domain_gone"]);
		await checked(backends[1]!, [1, "online"], [6, "online"]);
		expect(await stateOf(site)).toBe("online");
	});

	test("a backend not answering is down only once it lasts three checks over 72 hours; answering in between starts over", async () => {
		const { site, backends } = await kitCase([{ host: "electrofringe.net" }]);
		await checked(backends[0]!, [1, "online"], [6, "unreachable"], [24, "unreachable"]);
		expect(await stateOf(site)).toBe("online");
		await checked(backends[0]!, [30, "online"], [48, "unreachable"], [72, "unreachable"], [119, "unreachable"]);
		expect(await stateOf(site)).toBe("online");
		await checked(backends[0]!, [120, "unreachable"]);
		expect(await stateOf(site)).toBe("backend_down");
		// As its own liveness records it once the rule is met.
		const recorded = await kitCase([{ host: "electrofringe.net" }]);
		await checked(recorded.backends[0]!, [1, "unreachable"], [24, "unreachable"], [80, "persistently_unreachable"]);
		expect(await stateOf(recorded.site)).toBe("backend_down");
	});

	test("a backend back online makes the site online again", async () => {
		const { site, backends } = await kitCase([{ host: "electrofringe.net" }]);
		await checked(backends[0]!, [1, "host_suspended"]);
		expect(await stateOf(site)).toBe("backend_down");
		await checked(backends[0]!, [24, "online"]);
		expect(await stateOf(site)).toBe("online");
	});

	test("a Telegram or Discord backend, which no check sees, keeps the site online even beside dead hosts", async () => {
		const { site, backends } = await kitCase([{ host: "electrofringe.net" }, { host: "bot.example.net" }]);
		await checked(backends[0]!, [1, "domain_gone"]);
		(await getDb()).update(abuseTargets).set({ targetType: "service_account", normalizedTarget: "telegram-bot:123456" }).where(eq(abuseTargets.id, backends[1]!.targetId)).run();
		expect(await stateOf(site)).toBe("online");
	});

	test("a backend never checked, or checked only before its report, keeps the site online", async () => {
		const { site, backends } = await kitCase([{ host: "electrofringe.net" }, { host: "drop.example.org" }]);
		await checked(backends[0]!, [1, "domain_gone"]);
		expect(await stateOf(site)).toBe("online");
		await checked(backends[1]!, [-2, "domain_gone"]);
		expect(await stateOf(site)).toBe("online");
	});

	test("without a backend there is nothing to neutralize: other linked reports and canceled ones do not count", async () => {
		const none = await kitCase([]);
		expect(await stateOf(none.site)).toBe("online");
		const { site, backends } = await kitCase([{ host: "payload.example.net", kind: "payload-host" }, { host: "electrofringe.net", status: "canceled" }]);
		await checked(backends[0]!, [1, "domain_gone"]);
		await checked(backends[1]!, [1, "domain_gone"]);
		expect(await stateOf(site)).toBe("online");
	});

	test("a site that is itself down keeps its own state; a linked report is never its own backend's shell", async () => {
		const { site, backends } = await kitCase([{ host: "electrofringe.net" }, { host: "drop.example.org" }]);
		await checked(backends[0]!, [1, "domain_gone"]);
		await checked(backends[1]!, [1, "domain_gone"]);
		expect(await stateOf(site, "unreachable")).toBe("unreachable");
		expect(await stateOf(site, "gone")).toBe("domain_gone");
		expect(await stateOf(site, "cdn")).toBe("cdn_blocked");
		// The second backend's own visit answers, but it is a linked report: its siblings say nothing about it.
		expect(await stateOf(backends[1]!)).toBe("online");
	});

	test("liveness records backend_down and escalation verification calls it gone at the check", async () => {
		const { site, backends } = await kitCase([{ host: "electrofringe.net", kind: "data-drop" }]);
		await checked(backends[0]!, [1, "unreachable"], [6, "unreachable"], [90, "unreachable"]);
		await scheduleLivenessChecks(site.targetId);
		const job = (await getDb()).select().from(jobs).where(eq(jobs.dedupeKey, livenessJobKey(site.targetId))).get()!;
		await runLivenessCheck({ jobId: job.id, targetId: site.targetId, dependencies: visit("up") });
		expect((await listSiteChecksForTargets([site.targetId])).map((check) => check.state)).toEqual(["backend_down"]);

		const verification = await verifyReportedContent(site, {}, { site: visit("up"), visitSite: async () => { throw new Error("The browser was not expected."); } });
		expect(verification).toMatchObject({ verdict: "gone", tier: "check", state: "backend_down" });
	});
});
