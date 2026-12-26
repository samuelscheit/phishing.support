import { expect, test } from "bun:test";
import { describeInChromium, useBrowserFixture } from "@/lib/browser/ui_testing";

describeInChromium("website receipt", () => {
	const render = useBrowserFixture(import.meta.dir, `
		import { CaseReceipt } from "./CaseReceipt";
		export default function Fixture() {
			const url = "https://shop.example/login";
			const requestedUrl = "https://shop.example/other?step=2";
			const website = {
				url, routes: [{ hops: [{ index: 0, url, status: 200, contentCaptured: true, receivedAt: "2026-12-02T08:45:00Z" }], analyzedHopIndex: 0 }],
			};
			const receipt = { id: "receipt-84", submissionId: 84n, requestedUrl, createdAt: new Date("2026-12-02T09:00:00Z") };
			const submission = { id: 84n, status: "reported", data: { kind: "website", website }, artifacts: [] };
			if (location.pathname === "/redirect") {
				website.routes[0] = {
					hops: [
						{ index: 0, url, status: 302, receivedAt: "2026-12-02T09:10:01Z", redirectTo: requestedUrl, contentCaptured: false },
						{ index: 1, url: requestedUrl, status: 302, receivedAt: "2026-12-02T09:11:01Z", redirectTo: "https://landing.example/", contentCaptured: false },
						{ index: 2, url: "https://landing.example/", status: 200, receivedAt: "2026-12-02T09:12:01Z", contentCaptured: true },
					],
					analyzedHopIndex: 2,
				};
			}
			if (location.pathname === "/claimed") {
				const summary = {
					protection: "pending",
					best: { route: { organisation: "Example Host" }, standing: { bucket: "action_taken", label: "Access restricted", at: new Date("2026-12-02T09:10:00Z") } },
					latestCheck: { state: "online", checkedAt: new Date("2026-12-02T08:55:00Z") },
					nextCheckAt: new Date("2026-12-02T09:30:00Z"),
				};
				return <CaseReceipt receipt={{ ...receipt, requestedUrl: url }} submission={submission} locale="en" summary={summary} />;
			}
			if (location.pathname === "/visit") {
				return (
					<CaseReceipt
						receipt={{ ...receipt, visitSubmissionId: 91n }}
						submission={{ ...submission, id: 91n }}
						locale="en"
					/>
				);
			}
			return <CaseReceipt receipt={receipt} submission={submission} locale="en" />;
		}
	`);

	test("the exact URL, time of the earlier check and case link stay distinct from a new path", () => render(async (page) => {
		const requests: unknown[] = [];
		await page.route("**/api/submissions/website", (route) => {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ json: { stream_id: "84", receipt_id: "receipt-84", status: "queued" } });
		});
		const receipt = page.getByRole("region", { name: "Case receipt" });
		expect(await receipt.innerText()).toContain("https://shop.example/other?step=2");
		expect(await receipt.innerText()).toContain("https://shop.example/login");
		expect(await receipt.innerText()).toContain("2026-12-02 08:45 UTC");
		expect(await receipt.innerText()).toContain("This exact link hasn’t been checked");
		expect(await receipt.getByRole("link", { name: "Case #84" }).getAttribute("href")).toBe("/submissions/84");
		expect(await receipt.getByRole("link").count()).toBe(1);
		expect(requests).toEqual([]);
		await receipt.getByRole("button", { name: "Check this exact link" }).tap();
		await receipt.getByText("Check requested", { exact: true }).waitFor();
		expect(requests).toEqual([{ receipt_id: "receipt-84", stream_id: "84", recheck: true }]);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	}));

	test("provider response, independent observation and the next check each keep their own time", () => render(async (page) => {
		const receipt = page.getByRole("region", { name: "Case receipt" });
		const text = await receipt.innerText();
		expect(text).toContain("awaiting verification");
		expect(text).toContain("Example Host · Access restricted");
		expect(text).toContain("2026-12-02 09:10 UTC");
		expect(text).toContain("Last site check");
		expect(text).toContain("Site responded");
		expect(text).toContain("2026-12-02 08:55 UTC");
		expect(text).toContain("2026-12-02 09:30 UTC");
		expect(text).not.toContain("Taken down");
		expect(await receipt.getByRole("button", { name: "Check this exact link" }).count()).toBe(0);
	}, "/claimed"));

	test("an exact link observed as an intermediate redirect has its own check time", () => render(async (page) => {
		const receipt = page.getByRole("region", { name: "Case receipt" });
		const text = await receipt.innerText();
		expect(text).toContain("2026-12-02 09:11 UTC");
		expect(text).toContain("https://landing.example/");
		expect(text).toContain("2026-12-02 09:12 UTC");
		expect(await receipt.getByRole("button", { name: "Check this exact link" }).count()).toBe(0);
	}, "/redirect"), 15_000);

	test("a visit-specific receipt links to the displayed visit case while recheck keeps the parent stream id", () => render(async (page) => {
		const requests: unknown[] = [];
		await page.route("**/api/submissions/website", (route) => {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ json: { stream_id: "84", receipt_id: "receipt-84", status: "queued" } });
		});
		const receipt = page.getByRole("region", { name: "Case receipt" });
		expect(await receipt.getByRole("link", { name: "Case #91" }).getAttribute("href")).toBe("/submissions/91");
		expect(await receipt.getByRole("link", { name: "Case #84" }).count()).toBe(0);
		await receipt.getByRole("button", { name: "Check this exact link" }).tap();
		await receipt.getByText("Check requested", { exact: true }).waitFor();
		expect(requests).toEqual([{ receipt_id: "receipt-84", stream_id: "84", recheck: true }]);
	}, "/visit"), 15_000);
});
