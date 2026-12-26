import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";

describeInChromium("MJP filing review", () => {
	const fixture = useBrowserFixture(import.meta.dir, `
		import { MjpReferralSection } from "./MjpReferralSection";
		const authority = {
			kind: "prosecutor", land: "DE", mjpSearchQuery: {}, scope: "Example", source: "https://example.test",
			reportedSiteCount: 0, unreportedSiteCount: 1, hasComplaint: false, filingPending: false,
		};
		export default function Fixture() {
			const sessionStatus = new URLSearchParams(window.location.search).get("session") === "active" ? "active" : "disconnected";
			return <MjpReferralSection overview={{
				campaignId: "123", mjpSession: { status: sessionStatus, incomingCount: 0, incomingUnreadCount: 0 },
				suggestedAuthorities: [], mjpSubmissions: [],
				authorities: [
					{ ...authority, id: "first", name: "First authority", unreportedSiteCount: 0, hasComplaint: true },
					{ ...authority, id: "second", name: "Second authority", hasComplaint: true, reportedSiteCount: 2 },
					{ ...authority, id: "third", name: "Third authority", filingPending: true },
				],
			}} />;
		}
	`);

	test("the review names the new site and approval binds the displayed PDF set", () => fixture(async (page) => {
		const requests: Record<string, unknown>[] = [];
		const approvalHash = "9".repeat(64);
		await page.route("**/mjp", (route) => {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ json: { submission: {
				id: "456", campaignId: "123", authorityId: "second", authorityName: "Second authority",
				readerSafeId: "TEST.ID", kind: "supplement", subject: "Supplement with one new site",
				status: requests.length === 1 ? "prepared" : "queued", approvalHash,
				newSites: ["https://example.org/c"], siteCount: 1,
				documents: ["complaint", "sites_indicators", "providers_preservation"].map((kind) => ({
					kind, fileName: kind + ".pdf", sha256: "1".repeat(64),
				})),
			} } });
		});
		const select = page.getByRole("combobox");
		await page.getByText("2 sites filed", { exact: false }).waitFor();
		expect(await select.inputValue()).toBe("second");
		expect(await page.getByRole("button", { name: "Queue for MJP dispatch" }).count()).toBe(0);
		const address = page.getByRole("textbox", { name: "Recipient SAFE-ID" });
		await address.fill("TEST.ID");
		const prepare = page.getByRole("button", { name: "Prepare PDFs for review" });
		await prepare.click();
		await page.getByText("https://example.org/c", { exact: true }).waitFor();
		expect(await page.getByRole("link", { name: "Preview complaint.pdf" }).getAttribute("href")).toBe(
			"/api/operator/campaigns/123/mjp/pdf/complaint?submissionId=456",
		);
		const queue = page.getByRole("button", { name: "Queue for MJP dispatch" });
		expect(await queue.isEnabled()).toBe(true);
		await queue.click();
		await page.getByRole("button", { name: "Approve and queue" }).click();
		await page.getByText("Queued for MJP dispatch.", { exact: true }).waitFor();
		expect(requests).toEqual([
			{ action: "prepare", authorityId: "second", kind: "supplement", readerSafeId: "TEST.ID" },
			{ action: "send", submissionId: "456", approvalHash },
		]);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	}, "/operator/campaigns/123#authority-second"), 20_000);

	test("a completed or pending filing cannot prepare another submission", () => fixture(async (page) => {
		const prepare = page.getByRole("button", { name: "Prepare PDFs for review" });
		expect(await prepare.isDisabled()).toBe(true);
		await page.getByRole("combobox").selectOption("third");
		expect(await prepare.isDisabled()).toBe(true);
		await page.getByRole("combobox").selectOption("second");
		expect(await prepare.isEnabled()).toBe(true);
	}), 15_000);

	test("changing the SAFE-ID invalidates a prepared review and never carries an approval over", () => fixture(async (page) => {
		const requests: Record<string, unknown>[] = [];
		await page.route("**/mjp", (route) => {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ json: { submission: {
				id: "123", campaignId: "123", authorityId: "second", authorityName: "Second authority",
				readerSafeId: "ORIGINAL", kind: "supplement", subject: "Supplement with one new site",
				status: "prepared", approvalHash: "9".repeat(64), newSites: ["https://example.net/site"],
				documents: [{ kind: "complaint", fileName: "complaint.pdf", sha256: "1".repeat(64) }],
			} } });
		});
		await page.getByRole("combobox").selectOption("second");
		const address = page.getByRole("textbox", { name: "Recipient SAFE-ID", exact: true });
		await address.fill("ORIGINAL");
		await page.getByRole("button", { name: "Prepare PDFs for review" }).click();
		const queue = page.getByRole("button", { name: "Queue for MJP dispatch" });
		await queue.waitFor();
		await address.fill("UPDATED");
		expect(await queue.count()).toBe(0);
		expect(await page.getByRole("button", { name: "Prepare PDFs for review" }).isEnabled()).toBe(true);
		expect(requests).toHaveLength(1);
	}), 15_000);

	test("stale SAFE-ID verification response never overwrites a newer input or prepare request", () => fixture(async (page) => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const prepareRequests: Record<string, unknown>[] = [];
		const lookupRequests: string[] = [];

		await page.route("**/api/operator/mjp/recipients", async (route) => {
			const payload = route.request().postDataJSON() as { action: string; safeId?: string };
			if (payload.action === "lookup" && payload.safeId) {
				lookupRequests.push(payload.safeId);
				if (payload.safeId === "TEST.FIRST") {
					firstStarted.resolve();
					await releaseFirst.promise;
					return route.fulfill({ json: { safeAccount: { safeId: "TEST.FIRST", surname: "First Authority" }, hasValidCertificate: true } });
				}
				return route.fulfill({ json: { safeAccount: { safeId: payload.safeId, surname: "Second Authority" }, hasValidCertificate: true } });
			}
			return route.fulfill({ json: { results: [] } });
		});
		await page.route("**/mjp", (route) => {
			const payload = route.request().postDataJSON() as Record<string, unknown>;
			prepareRequests.push(payload);
			return route.fulfill({ json: { submission: {
				id: "789", campaignId: "123", authorityId: "second", authorityName: "Second authority",
				readerSafeId: String(payload.readerSafeId ?? ""), kind: "supplement", subject: "Supplement",
				status: "prepared", approvalHash: "9".repeat(64), newSites: ["https://example.org/c"], siteCount: 1,
				documents: [{ kind: "complaint", fileName: "complaint.pdf", sha256: "1".repeat(64) }],
			} } });
		});

		const address = page.getByRole("textbox", { name: "Recipient SAFE-ID", exact: true });
		await address.fill("TEST.FIRST");
		const verifyButton = page.getByRole("button", { name: "Verify SAFE-ID" });
		await verifyButton.click();
		await firstStarted.promise;

		// While TEST.FIRST lookup is still in flight, edit input to TEST.SECOND, then resolve TEST.FIRST.
		await address.fill("TEST.SECOND");
		releaseFirst.resolve();
		await page.waitForTimeout(150);

		expect(await address.inputValue()).toBe("TEST.SECOND");
		expect(await page.getByText("Verified: First Authority").count()).toBe(0);

		await page.getByRole("button", { name: "Prepare PDFs for review" }).click();
		await page.getByText("https://example.org/c", { exact: true }).waitFor();
		expect(prepareRequests).toEqual([
			{ action: "prepare", authorityId: "second", kind: "supplement", readerSafeId: "TEST.SECOND" },
		]);

		// Verifying TEST.SECOND afterwards succeeds cleanly.
		await verifyButton.click();
		await page.getByText("Verified: Second Authority", { exact: true }).waitFor();
		expect(await address.inputValue()).toBe("TEST.SECOND");
		expect(lookupRequests).toEqual(["TEST.FIRST", "TEST.SECOND"]);

		// Switching authority while a delayed lookup is in flight also ignores the stale response.
		const authoritySwitchStarted = Promise.withResolvers<void>();
		const releaseAuthoritySwitch = Promise.withResolvers<void>();
		await page.route("**/api/operator/mjp/recipients", async (route) => {
			const payload = route.request().postDataJSON() as { action: string; safeId?: string };
			if (payload.action === "lookup" && payload.safeId === "TEST.STALE") {
				authoritySwitchStarted.resolve();
				await releaseAuthoritySwitch.promise;
				return route.fulfill({ json: { safeAccount: { safeId: "TEST.STALE", surname: "Stale Authority" }, hasValidCertificate: true } });
			}
			return route.fulfill({ json: { results: [] } });
		});
		await address.fill("TEST.STALE");
		await verifyButton.click();
		await authoritySwitchStarted.promise;
		await page.getByRole("combobox").selectOption("first");
		releaseAuthoritySwitch.resolve();
		await page.waitForTimeout(150);
		expect(await page.getByRole("combobox").inputValue()).toBe("first");
		expect(await address.inputValue()).toBe("");
		expect(await page.getByText("Verified: Stale Authority").count()).toBe(0);
	}, "/operator/campaigns/123?session=active#authority-second"), 20_000);
});
