import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Browser, Page } from "rebrowser-puppeteer-core";

import { chromiumAvailable, html, launchTestChromium } from "../../../browser/task/test_helpers";
import { ProviderSubmissionRetryLaterError } from "../submission_contracts";
import type { XDsaReport } from "./payload";
import { createXDsaSession } from "./session";

const REPORT: XDsaReport = {
	handle: "joshraymond",
	contentType: "ad",
	postUrls: ["https://x.com/joshraymond/status/2131440808431858085"],
	country: "Germany",
	subcategory: "Other",
	details: "Malware advertising leading to a confirmed phishing site.",
	reporter: { name: "Samuel Scheit", email: "support@phishing.support" },
};

/**
 * A minimal reproduction of X's DSA form with realistic failure modes:
 * - "Send Code" starts disabled until email blur settles, and drops its first click (mode=drop-send)
 * - A hidden [role=checkbox] sits before the visible good-faith declaration checkbox
 * - The good-faith declaration drops its first click while the details field settles
 */
function xFormHtml(mode: "normal" | "drop-send" | "refuse-straight-apostrophe" | "submit-toast" | "submit-refused" | "submit-timeout" | "submit-progress-then-confirm" | "submit-hidden-and-preexisting-alerts" = "normal"): string {
	const preExistingAlert = mode === "submit-hidden-and-preexisting-alerts"
		? `<div id="preexisting-banner" role="alert">EU DSA notice: all fields are required.</div>
<div id="hidden-alert-display" role="alert" style="display:none">Hidden display-none error</div>
<div id="hidden-alert-vis" role="alert" style="visibility:hidden">Hidden visibility error</div>
<div id="hidden-alert-opacity" role="alert" style="opacity:0">Hidden opacity error</div>
<div style="opacity:0"><div id="hidden-alert-ancestor-opacity" role="alert">Hidden ancestor opacity error</div></div>
<div id="hidden-alert-sr-only" role="alert" style="position:absolute;width:1px;height:1px;overflow:hidden">Hidden screen-reader announcer error</div>
<div id="visible-alert-hidden-child" role="alert" style="min-height:16px"><span hidden>hidden child text</span><span style="display:none">display none child</span><span style="opacity:0">opacity zero child</span></div>
<div id="hidden-toast-attr" data-sonner-toast hidden>Hidden attribute toast</div>`
		: `<div role="alert" aria-live="assertive"></div>`;
	return `<header><nav>Skip to main content Help Center Home Using X Managing your account Safety and security Rules and policies Resources ${"Navigation menu link ".repeat(20)}</nav></header>
${preExistingAlert}
<main>
<h1>European Union (EU) Reporting</h1>
<div id="email-step">
	<input name="f-email@Form_Email__c" type="email">
	<button id="send-code" type="button" disabled>Send Code</button>
	<p id="send-status"></p>
</div>
<div id="code-step" style="display:none">
	<p>Enter the code we sent</p>
	<input autocomplete="one-time-code">
	<button id="verify" type="button">Verify</button>
</div>
<div id="form-step" style="display:none">
	<p>Email address verified</p>
	<input name="f-name@name">
	<div><span role="radio" aria-checked="false" style="display:inline-block;width:16px;height:16px;border:1px solid #000"></span>Ad</div>
	<div><span role="radio" aria-checked="false" style="display:inline-block;width:16px;height:16px;border:1px solid #000"></span>Post</div>
	<label for="acct-input">Username of the account you are reporting</label>
	<input id="acct-input" name="f-reported-screen-name@Reported_Screen_Name__c" aria-describedby="acct-err">
	<span id="acct-err"></span>
	<textarea name="f-reported-content@DSA_Report_reported_content__c"></textarea>
	<button id="x-f-countries@DSA_Report_Countries__c" type="button">Select country</button>
	<div id="country-popup" style="display:none"><div role="option">Germany</div></div>
	<button id="x-f-reason@DSA_Report_reported_reason__c" type="button">Select reason</button>
	<div id="reason-popup" style="display:none"><div role="option">Scams and fraud</div></div>
	<div id="subcategory-step" style="display:none">
		<p>Subcategory</p>
		<div><span role="radio" aria-checked="false" style="display:inline-block;width:16px;height:16px;border:1px solid #000"></span>Phishing</div>
		<div><span role="radio" aria-checked="false" style="display:inline-block;width:16px;height:16px;border:1px solid #000"></span>Other</div>
	</div>
	<textarea name="f-details@DSA_Report_details__c"></textarea>
	<span role="checkbox" aria-checked="false" style="display:none"></span>
	<label><span id="decl" role="checkbox" aria-checked="false" style="display:inline-block;width:16px;height:16px;border:1px solid #000"></span> I declare in good faith that the information is accurate and complete.</label>
	<button id="submit" type="button">Submit</button>
	<p id="result"></p>
</div>
</main>
<div id="toast-root"></div>
<script>
const mode = ${JSON.stringify(mode)};
const email = document.querySelector('input[name="f-email@Form_Email__c"]');
const sendBtn = document.getElementById('send-code');
email.addEventListener('blur', () => {
	setTimeout(() => { sendBtn.disabled = false; }, 120);
});
let sendClicks = 0;
sendBtn.addEventListener('click', () => {
	sendClicks++;
	if (mode === 'drop-send' && sendClicks === 1) return;
	sendBtn.disabled = true;
	if (mode === 'refuse-straight-apostrophe') {
		document.getElementById('send-status').textContent = "We couldn't send a code to that email address";
		return;
	}
	setTimeout(() => { document.getElementById('code-step').style.display = 'block'; }, 80);
});
document.getElementById('verify').addEventListener('click', () => {
	document.getElementById('form-step').style.display = 'block';
});
for (const radio of document.querySelectorAll('[role=radio]')) {
	radio.addEventListener('click', () => { radio.setAttribute('aria-checked', 'true'); });
}
const countryBtn = document.getElementById('x-f-countries@DSA_Report_Countries__c');
const countryPopup = document.getElementById('country-popup');
countryBtn.addEventListener('click', () => { countryPopup.style.display = 'block'; });
countryPopup.querySelector('[role=option]').addEventListener('click', (e) => {
	countryBtn.textContent = e.target.textContent;
	countryPopup.style.display = 'none';
});
const reasonBtn = document.getElementById('x-f-reason@DSA_Report_reported_reason__c');
const reasonPopup = document.getElementById('reason-popup');
reasonBtn.addEventListener('click', () => { reasonPopup.style.display = 'block'; });
reasonPopup.querySelector('[role=option]').addEventListener('click', (e) => {
	reasonBtn.textContent = e.target.textContent;
	reasonPopup.style.display = 'none';
	document.getElementById('subcategory-step').style.display = 'block';
});
let declClicks = 0;
const decl = document.getElementById('decl');
decl.addEventListener('click', () => {
	declClicks++;
	if (declClicks === 1) return; // Simulate first click lost while details settles.
	decl.setAttribute('aria-checked', 'true');
});
document.getElementById('submit').addEventListener('click', () => {
	if (mode === 'submit-toast') {
		document.getElementById('toast-root').innerHTML = '<div data-sonner-toast><div role="alert">Too many requests. Please try again later.<span hidden>hidden internal detail</span><span style="display:none">display none detail</span></div></div>';
		return;
	}
	if (mode === 'submit-refused') {
		document.getElementById('acct-input').setAttribute('aria-invalid', 'true');
		document.getElementById('acct-err').textContent = 'Account could not be found';
		return;
	}
	if (mode === 'submit-timeout') return;
	if (mode === 'submit-progress-then-confirm') {
		document.getElementById('toast-root').innerHTML = '<div data-sonner-toast role="alert">Please wait, submitting your report...</div>';
		setTimeout(() => {
			document.getElementById('toast-root').innerHTML = '';
			document.getElementById('result').textContent = "We’ve received your report";
		}, 150);
		return;
	}
	if (mode === 'submit-hidden-and-preexisting-alerts') {
		setTimeout(() => {
			document.getElementById('result').textContent = "We’ve received your report";
		}, 150);
		return;
	}
	document.getElementById('result').textContent = "We’ve received your report";
});
</script>`;
}

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	if (!chromiumAvailable) return;
	server = Bun.serve({
		port: 0,
		fetch: (request) => {
			const { pathname } = new URL(request.url);
			if (pathname === "/drop-send") return html(xFormHtml("drop-send"), "Report Illegal Content");
			if (pathname === "/refuse") return html(xFormHtml("refuse-straight-apostrophe"), "Report Illegal Content");
			if (pathname === "/submit-toast") return html(xFormHtml("submit-toast"), "Report Illegal Content");
			if (pathname === "/submit-refused") return html(xFormHtml("submit-refused"), "Report Illegal Content");
			if (pathname === "/submit-timeout") return html(xFormHtml("submit-timeout"), "Report Illegal Content");
			if (pathname === "/submit-progress-then-confirm") return html(xFormHtml("submit-progress-then-confirm"), "Report Illegal Content");
			if (pathname === "/submit-hidden-and-preexisting-alerts") return html(xFormHtml("submit-hidden-and-preexisting-alerts"), "Report Illegal Content");
			return html(xFormHtml("normal"), "Report Illegal Content");
		},
	});
	browser = await launchTestChromium();
});

afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});

describe("X DSA session unit behavior (no browser required)", () => {
	test("retries ERR_TUNNEL_CONNECTION_FAILED once and defers with ProviderSubmissionRetryLaterError when the tunnel stays down", async () => {
		let attempts = 0;
		const flakyPage = {
			goto: async () => {
				attempts++;
				throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED at https://help.x.com/en/forms/dsa/report");
			},
		} as unknown as Page;
		const session = createXDsaSession(flakyPage, async () => {}, { gotoRetryDelayMs: 5 });
		await expect(session.requestCode("support@phishing.support")).rejects.toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect(attempts).toBe(2);
	});

	test("rethrows non-tunnel navigation errors immediately without retrying", async () => {
		let attempts = 0;
		const brokenPage = {
			goto: async () => {
				attempts++;
				throw new Error("net::ERR_NAME_NOT_RESOLVED at https://help.x.com/en/forms/dsa/report");
			},
		} as unknown as Page;
		const session = createXDsaSession(brokenPage, async () => {}, { gotoRetryDelayMs: 5 });
		await expect(session.requestCode("support@phishing.support")).rejects.toThrow("ERR_NAME_NOT_RESOLVED");
		expect(attempts).toBe(1);
	});

	test("recovers from a single transient tunnel error and retries a dropped Send Code click", async () => {
		let gotoCalls = 0;
		let sendClicks = 0;
		let bodyText = "European Union (EU) Reporting Send Code";
		const handle = {
			evaluate: async () => {},
			click: async () => {},
			type: async () => {},
		};
		const fakePage = {
			goto: async () => {
				gotoCalls++;
				if (gotoCalls === 1) throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED at https://help.x.com/en/forms/dsa/report");
			},
			waitForSelector: async () => handle,
			$: async () => handle,
			keyboard: { press: async () => {} },
			evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
				const source = fn.toString();
				if (source.includes("document.body.innerText.replace")) return bodyText;
				if (source.includes("data-ps-click")) return true;
				return fn(...args);
			},
			click: async (selector: string) => {
				if (selector === "[data-ps-click]") {
					sendClicks++;
					if (sendClicks >= 2) bodyText = "Enter the code we sent";
				}
			},
			waitForFunction: async (fn: (...args: unknown[]) => unknown, _opts?: unknown, ...args: unknown[]) => {
				const source = fn.toString();
				if (source.includes("Enter the code we sent") && source.includes("querySelectorAll")) {
					if (bodyText.includes("Enter the code we sent")) return true;
					throw new Error("timeout");
				}
				if (source.includes("document.body.innerText.includes")) {
					const wanted = String(args[0] ?? "");
					if (bodyText.includes(wanted)) return true;
					throw new Error("timeout");
				}
				return true;
			},
		} as unknown as Page;

		const session = createXDsaSession(fakePage, async () => {}, {
			gotoRetryDelayMs: 5,
			sendCodeReactionMs: 20,
			codeResponseTimeoutMs: 50,
		});
		await session.requestCode("support@phishing.support");
		expect(gotoCalls).toBe(2);
		expect(sendClicks).toBe(2);
	});

	test("recognizes straight-apostrophe code refusals as ProviderSubmissionRetryLaterError", async () => {
		const bodyText = "We couldn't send a code to that email address";
		const handle = { evaluate: async () => {}, click: async () => {}, type: async () => {} };
		const fakePage = {
			goto: async () => {},
			waitForSelector: async () => handle,
			$: async () => handle,
			keyboard: { press: async () => {} },
			evaluate: async (fn: (...args: unknown[]) => unknown) => {
				const source = fn.toString();
				if (source.includes("document.body.innerText.replace")) return bodyText;
				if (source.includes("data-ps-click")) return true;
				return true;
			},
			click: async () => {},
			waitForFunction: async () => true,
		} as unknown as Page;

		const session = createXDsaSession(fakePage, async () => {}, {
			gotoRetryDelayMs: 5,
			sendCodeReactionMs: 20,
			codeResponseTimeoutMs: 50,
		});
		await expect(session.requestCode("support@phishing.support")).rejects.toBeInstanceOf(ProviderSubmissionRetryLaterError);
	});

	test("retries a dropped good-faith declaration click in fill() and falls back to DOM click", async () => {
		let declClicks = 0;
		let domDeclClicks = 0;
		let declChecked = false;
		const handle = { evaluate: async () => {}, click: async () => {}, type: async () => {} };
		const fakePage = {
			waitForSelector: async () => handle,
			$: async () => handle,
			keyboard: { press: async () => {} },
			evaluate: async (fn: (...args: unknown[]) => unknown) => {
				const source = fn.toString();
				if (source.includes("data-ps-declaration") && source.includes("?.click()")) {
					domDeclClicks++;
					declChecked = true;
					return undefined;
				}
				if (source.includes("data-ps-declaration") && source.includes("aria-checked")) return declChecked;
				if (source.includes("data-ps-declaration") && source.includes("scrollIntoView")) return true;
				if (source.includes("data-ps-radio") || source.includes("data-ps-click")) return true;
				if (source.includes("document.body.innerText.replace")) return "Email address verified Subcategory";
				return true;
			},
			click: async (selector: string) => {
				if (selector === "[data-ps-declaration]") declClicks++;
			},
			waitForFunction: async (fn: (...args: unknown[]) => unknown) => {
				const source = fn.toString();
				if (source.includes("data-ps-declaration")) {
					if (declChecked) return true;
					throw new Error("timeout");
				}
				return true;
			},
		} as unknown as Page;

		const session = createXDsaSession(fakePage, async () => {}, { declarationAttemptTimeoutMs: 20 });
		await session.fill("594136", REPORT);
		expect(declClicks).toBe(2);
		expect(domDeclClicks).toBe(1);
	});

	test("submit() extracts structured toasts, refused fields, and main text while ignoring hidden, pre-existing, and progress alerts (#80)", async () => {
		type MockToast = {
			text: string;
			textContent?: string;
			nested?: boolean;
			hidden?: boolean;
			ariaHidden?: boolean;
			display?: string;
			visibility?: string;
			opacity?: string;
			width?: number;
			height?: number;
		};
		const runSubmit = async (dom: {
			bodyText: string;
			mainText: string;
			preToasts?: MockToast[];
			toasts?: MockToast[];
			invalid?: Array<{ id?: string; label?: string; name?: string; ariaLabel?: string; describedBy?: Record<string, string>; hidden?: boolean }>;
		}) => {
			let submitted = false;
			const makeToastNode = (toast: MockToast) => ({
				innerText: toast.text,
				textContent: toast.textContent ?? toast.text,
				hidden: Boolean(toast.hidden),
				getAttribute: (attr: string) => (attr === "aria-hidden" && toast.ariaHidden ? "true" : null),
				closest: () => null,
				parentElement: toast.nested ? { closest: () => ({}) } : { closest: () => null },
				getBoundingClientRect: () => ({ width: toast.width ?? 200, height: toast.height ?? 32 }),
				__style: {
					display: toast.display ?? "block",
					visibility: toast.visibility ?? "visible",
					opacity: toast.opacity ?? "1",
					clip: "auto",
					clipPath: "none",
				},
			});
			const makeInvalidNode = (field: NonNullable<typeof dom.invalid>[number]) => ({
				id: field.id ?? "",
				hidden: Boolean(field.hidden),
				closest: () => null,
				getBoundingClientRect: () => ({ width: field.hidden ? 0 : 200, height: field.hidden ? 0 : 32 }),
				getAttribute: (attr: string) => {
					if (attr === "name") return field.name ?? null;
					if (attr === "aria-label") return field.ariaLabel ?? null;
					if (attr === "aria-describedby") return field.describedBy ? Object.keys(field.describedBy).join(" ") : null;
					return null;
				},
				__style: { display: field.hidden ? "none" : "block", visibility: "visible", opacity: "1", clip: "auto", clipPath: "none" },
			});
			const fakePage = {
				click: async () => { submitted = true; },
				waitForFunction: async () => true,
				evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
					const source = fn.toString();
					if (source.includes("data-ps-click")) return true;
					const scoped = globalThis as unknown as Record<string, unknown>;
					const saved = { document: scoped.document, CSS: scoped.CSS, getComputedStyle: scoped.getComputedStyle };
					const activeToasts = submitted ? [...(dom.preToasts ?? []), ...(dom.toasts ?? [])] : (dom.preToasts ?? []);
					const toastNodes = activeToasts.map(makeToastNode);
					const invalidNodes = submitted ? (dom.invalid ?? []).map(makeInvalidNode) : [];
					const describedByMap = Object.assign({}, ...(dom.invalid ?? []).map((field) => field.describedBy ?? {}));
					scoped.CSS = { escape: (value: string) => value };
					scoped.getComputedStyle = (el: { __style?: Record<string, string> }) => el.__style ?? { display: "block", visibility: "visible", opacity: "1", clip: "auto", clipPath: "none" };
					scoped.document = {
						body: { innerText: dom.bodyText },
						querySelector: (selector: string) => {
							if (selector === "main") return { innerText: dom.mainText, textContent: dom.mainText };
							const match = /^label\[for="(.+)"\]$/.exec(selector);
							if (match) {
								const found = (dom.invalid ?? []).find((field) => field.id === match[1]);
								return found?.label ? { textContent: found.label } : null;
							}
							return null;
						},
						querySelectorAll: (selector: string) => {
							if (selector.includes("data-sonner-toast")) return toastNodes;
							if (selector.includes("aria-invalid")) return invalidNodes;
							return [];
						},
						getElementById: (id: string) => (describedByMap[id] ? { textContent: describedByMap[id] } : null),
					};
					try {
						return fn(...args);
					} finally {
						scoped.document = saved.document;
						scoped.CSS = saved.CSS;
						scoped.getComputedStyle = saved.getComputedStyle;
					}
				},
			} as unknown as Page;
			const session = createXDsaSession(fakePage, async () => {}, { submitTimeoutMs: 20 });
			return session.submit();
		};

		expect(await runSubmit({
			bodyText: "Skip to main content Help Center Home Too many requests.",
			mainText: "European Union (EU) Reporting Submit",
			preToasts: [
				{ text: "Pre-existing form banner" },
				{ text: "Hidden stale error", display: "none" },
			],
			toasts: [
				{ text: "Please wait, submitting..." },
				{ text: "Hidden visibility error", visibility: "hidden" },
				{ text: "Zero-box alert", width: 0, height: 0 },
				{ text: "", textContent: "Hidden descendant text inside visible alert" },
				{ text: "Too many requests." },
				{ text: "Too many requests.", nested: true },
			],
			invalid: [
				{ id: "hidden-f", label: "Hidden field", hidden: true },
				{ id: "acct", label: "Username", describedBy: { "acct-err": "Invalid account" } },
			],
		})).toEqual({
			confirmed: false,
			toasts: ["Too many requests."],
			refusedFields: ["Username (Invalid account)"],
			mainText: "European Union (EU) Reporting Submit",
		});

		expect(await runSubmit({
			bodyText: "We've received your report",
			mainText: "We've received your report",
		})).toEqual({
			confirmed: true,
			toasts: [],
			refusedFields: [],
			mainText: "We've received your report",
		});
	});

	test("submit() propagates pre-submit alert snapshot failure without clicking Submit", async () => {
		let submitClicked = false;
		const brokenSnapshotPage = {
			evaluate: async () => {
				throw new Error("Execution context was destroyed");
			},
			click: async () => {
				submitClicked = true;
			},
		} as unknown as Page;
		const session = createXDsaSession(brokenSnapshotPage, async () => {}, { submitTimeoutMs: 20 });
		await expect(session.submit()).rejects.toThrow("Execution context was destroyed");
		expect(submitClicked).toBe(false);
	});
});

describe.skipIf(!chromiumAvailable)("X DSA browser session", () => {
	test("waits for Send Code to enable, retries a dropped Send Code click, skips hidden checkboxes, and retries a dropped good-faith declaration click", async () => {
		const page = await browser.newPage();
		try {
			const session = createXDsaSession(page, async () => {}, {
				reportUrl: `http://127.0.0.1:${server.port}/drop-send`,
				sendCodeReactionMs: 300,
				codeResponseTimeoutMs: 5_000,
				declarationAttemptTimeoutMs: 300,
			});
			await session.requestCode("support@phishing.support");
			await session.fill("594136", REPORT);
			expect(await session.submit()).toMatchObject({ confirmed: true });
		} finally {
			await page.close();
		}
	}, 60_000);

	test("submit() captures toasts, refused fields with descriptions, and timeouts without Help Center nav chrome (#80)", async () => {
		for (const [path, expected] of [
			["/submit-toast", { confirmed: false, toasts: ["Too many requests. Please try again later."], refusedFields: [] }],
			["/submit-refused", { confirmed: false, toasts: [], refusedFields: ["Username of the account you are reporting (Account could not be found)"] }],
			["/submit-timeout", { confirmed: false, toasts: [], refusedFields: [] }],
			["/submit-progress-then-confirm", { confirmed: true, toasts: [], refusedFields: [] }],
			["/submit-hidden-and-preexisting-alerts", { confirmed: true, toasts: [], refusedFields: [] }],
		] as const) {
			const page = await browser.newPage();
			try {
				const session = createXDsaSession(page, async () => {}, {
					reportUrl: `http://127.0.0.1:${server.port}${path}`,
					sendCodeReactionMs: 300,
					codeResponseTimeoutMs: 5_000,
					declarationAttemptTimeoutMs: 300,
					submitTimeoutMs: path === "/submit-timeout" ? 250 : 2_000,
				});
				await session.requestCode("support@phishing.support");
				await session.fill("594136", REPORT);
				const outcome = await session.submit();
				expect(outcome, path).toMatchObject(expected);
				expect(outcome.mainText, path).not.toContain("Skip to main content");
				expect(outcome.mainText, path).toContain("European Union (EU) Reporting");
			} finally {
				await page.close();
			}
		}
	}, 60_000);

	test("recognizes straight-apostrophe code refusals as ProviderSubmissionRetryLaterError", async () => {
		const page = await browser.newPage();
		try {
			const session = createXDsaSession(page, async () => {}, {
				reportUrl: `http://127.0.0.1:${server.port}/refuse`,
				sendCodeReactionMs: 300,
				codeResponseTimeoutMs: 5_000,
			});
			await expect(session.requestCode("support@phishing.support")).rejects.toBeInstanceOf(ProviderSubmissionRetryLaterError);
		} finally {
			await page.close();
		}
	}, 60_000);

	test("retries a transient ERR_TUNNEL_CONNECTION_FAILED once and defers with ProviderSubmissionRetryLaterError if the residential tunnel stays down", async () => {
		let attempts = 0;
		const flakyPage = {
			goto: async () => {
				attempts++;
				throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED at https://help.x.com/en/forms/dsa/report");
			},
		} as unknown as Page;
		const session = createXDsaSession(flakyPage, async () => {}, { gotoRetryDelayMs: 10 });
		await expect(session.requestCode("support@phishing.support")).rejects.toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect(attempts).toBe(2);

		// A single transient tunnel error that clears on retry proceeds normally.
		const page = await browser.newPage();
		try {
			const realGoto = page.goto.bind(page);
			let gotoCalls = 0;
			page.goto = (async (...args: Parameters<Page["goto"]>) => {
				gotoCalls++;
				if (gotoCalls === 1) throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED at https://help.x.com/en/forms/dsa/report");
				return realGoto(...args);
			}) as Page["goto"];
			const recovering = createXDsaSession(page, async () => {}, {
				reportUrl: `http://127.0.0.1:${server.port}/normal`,
				gotoRetryDelayMs: 10,
				sendCodeReactionMs: 300,
				codeResponseTimeoutMs: 5_000,
			});
			await recovering.requestCode("support@phishing.support");
			expect(gotoCalls).toBe(2);
		} finally {
			await page.close();
		}
	}, 60_000);
});
