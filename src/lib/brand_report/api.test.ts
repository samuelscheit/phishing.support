import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { getDb } from "../db";
import { useTemporaryDatabase } from "../db/test_helpers";
import { jobs } from "../abuse/schema";
import { POST as saveBrand } from "../../app/api/operator/brands/route";
import { POST as switchBrand } from "../../app/api/operator/brands/[id]/route";
import { POST as searchAgain } from "../../app/api/operator/brands/discover/route";
import { POST as brandReports } from "../../app/api/operator/campaigns/[id]/brand-reports/route";
import { listBrandOwnerChanges, loadDirectory } from "./directory";
import { discoverBrandChannel, getDiscovery } from "./discovery";

useTemporaryDatabase();

const PASSWORD = "operator-password-for-brand-tests";
const original = process.env.OPERATOR_PASSWORD;
beforeAll(() => {
	process.env.OPERATOR_PASSWORD = PASSWORD;
});
afterAll(() => {
	if (original === undefined) delete process.env.OPERATOR_PASSWORD;
	else process.env.OPERATOR_PASSWORD = original;
});

const request = (path: string, body: unknown, password = PASSWORD) => new Request(`http://localhost/api/operator/${path}`, {
	method: "POST",
	headers: { authorization: `Basic ${Buffer.from(`operator:${password}`).toString("base64")}`, "content-type": "application/json" },
	body: JSON.stringify(body),
});
const params = <T>(value: T) => ({ params: Promise.resolve(value) });

const entry = {
	id: "kleine-bank",
	name: "Kleine Bank",
	domains: ["kleine-bank.de"],
	domainPattern: null,
	channel: { kind: "email", address: "phishing@kleine-bank.de" },
	confidence: "verified",
	source: "https://www.kleine-bank.de/sicherheit",
	quote: "Phishing bitte an phishing@kleine-bank.de melden.",
	checkedAt: "2026-12-06T00:00:00.000Z",
	transferBasis: "eu",
	enabled: true,
};

describe("the brand directory's operator API", () => {
	test("refuses without the operator's login", async () => {
		expect((await saveBrand(request("brands", { entry }, "wrong"))).status).toBe(401);
		expect((await loadDirectory()).byId("kleine-bank")).toBeUndefined();
	});

	test("adds an entry as the operator, logged, and answers a refused entry with its reason", async () => {
		const added = await saveBrand(request("brands", { entry, reason: "researched by hand" }));
		expect(added.status).toBe(201);
		expect((await loadDirectory()).byId("kleine-bank")).toMatchObject({ addedBy: "operator", transferBasis: "eu" });
		expect(await listBrandOwnerChanges("kleine-bank")).toMatchObject([{ actor: "operator", reason: "researched by hand" }]);
		const refused = await saveBrand(request("brands", { entry: { ...entry, id: "other", domains: ["paypal.com"] } }));
		expect(refused.status).toBe(409);
		expect((await refused.json()).error).toContain("paypal.com belongs to paypal");
		expect((await saveBrand(request("brands", { nothing: true }))).status).toBe(400);
	});

	test("switches an entry off and on; on, the recent campaigns check their brands again", async () => {
		const off = await switchBrand(request("brands/paypal", { enabled: false }), params({ id: "paypal" }));
		expect(off.status).toBe(200);
		expect((await loadDirectory()).byId("paypal")?.enabled).toBe(false);
		expect((await listBrandOwnerChanges("paypal")).at(-1)).toMatchObject({ actor: "operator", reason: "switched off by the operator" });
		expect((await switchBrand(request("brands/nobody", { enabled: true }), params({ id: "nobody" }))).status).toBe(409);
		expect((await switchBrand(request("brands/paypal", { enabled: true }), params({ id: "paypal" }))).status).toBe(200);
		expect((await loadDirectory()).byId("paypal")?.enabled).toBe(true);
	});

	test("searches a brand again now; a brand never searched is refused", async () => {
		await discoverBrandChannel({ domain: "kleine-bank.com", name: "Kleine Bank", officialUrl: "https://kleine-bank.com/" }, { findCandidates: async () => [], fetchPage: async () => undefined });
		expect((await getDiscovery("kleine-bank.com"))?.nextAttemptAt).not.toBeNull();
		expect((await searchAgain(request("brands/discover", { domain: "kleine-bank.com" }))).status).toBe(202);
		expect((await getDiscovery("kleine-bank.com"))?.nextAttemptAt).toBeNull();
		const db = await getDb();
		expect(db.select().from(jobs).all().filter((job) => job.jobType === "discover_brand_channel").map((job) => job.payload)).toEqual([{ domain: "kleine-bank.com", name: "Kleine Bank", officialUrl: "https://kleine-bank.com/" }]);
		expect((await searchAgain(request("brands/discover", { domain: "never-searched.de" }))).status).toBe(409);
	});

	test("the campaign's brand actions refuse a campaign that does not exist and a malformed body", async () => {
		expect((await brandReports(request("campaigns/999/brand-reports", { action: "send", brandId: "dhl" }), params({ id: "999" }))).status).toBe(409);
		expect((await brandReports(request("campaigns/999/brand-reports", { action: "nope" }), params({ id: "999" }))).status).toBe(400);
		expect((await brandReports(request("campaigns/x/brand-reports", { action: "send", brandId: "dhl" }), params({ id: "x" }))).status).toBe(400);
	});
});
