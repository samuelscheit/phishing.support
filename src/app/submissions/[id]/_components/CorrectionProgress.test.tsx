import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CorrectionProgressList } from "./CorrectionProgress";

test("the public correction list distinguishes sending, unresolved delivery, manual work and a dismissed step", () => {
	expect(renderToStaticMarkup(<CorrectionProgressList />)).toBe("");
	const route = { reportId: "2", provider: "Example Provider", target: "bank.example", at: "2026-12-26T14:35:00Z" };
	const html = renderToStaticMarkup(<CorrectionProgressList corrections={[
		{ ...route, routeId: "1", status: "sent" },
		{ ...route, routeId: "2", status: "failed" },
		{ ...route, routeId: "3", status: "manual" },
		{ ...route, routeId: "4", status: "in_flight" },
		{ ...route, routeId: "5", status: "resolved", resolution: "dismissed" },
		{ ...route, routeId: "6", status: "canceled" },
	]} />);
	expect(html).toContain("Correction sent");
	expect(html).toContain("Delivery failed");
	expect(html).toContain("Manual correction needed");
	expect(html).toContain("Delivery unconfirmed");
	expect(html).toContain("Closed without sending");
	expect(html).toContain("Original report canceled before sending");
	expect(html).toContain("2026-12-26 14:35 UTC");
});
