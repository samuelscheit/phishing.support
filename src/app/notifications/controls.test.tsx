import { expect, test } from "bun:test";
import { parse } from "node-html-parser";
import { renderToStaticMarkup } from "react-dom/server";

import { CaseUpdates } from "@/components/CaseUpdates";

test("the receipt offers an optional, labelled form with no default recipient or preselected consent", () => {
	for (const locale of ["en", "de"] as const) {
		const root = parse(renderToStaticMarkup(<CaseUpdates submissionId="901" locale={locale} />));
		const form = root.querySelector("form")!;
		expect(form.getAttribute("method")?.toLowerCase()).toBe("post");
		const address = form.querySelector('input[type="email"]')!;
		expect(address.hasAttribute("required")).toBeTrue();
		expect(address.getAttribute("value") || "").toBe("");
		expect(form.querySelector(`label[for="${address.id}"]`)?.text).toContain(locale === "en" ? "Email address" : "E-Mail-Adresse");
		const consent = form.querySelector('input[type="checkbox"]')!;
		expect(consent.hasAttribute("required")).toBeTrue();
		expect(consent.hasAttribute("checked")).toBeFalse();
		expect(form.querySelector(`label[for="${consent.id}"]`)?.text).toBeTruthy();
		expect(form.querySelector('button[type="submit"]')?.text).toContain(locale === "en" ? "Send verification" : "Bestätigungslink");
		expect(root.querySelector('[role="status"]')).not.toBeNull();
		expect(root.text.toLowerCase()).toContain(locale === "en" ? "private" : "privat");
	}
});
