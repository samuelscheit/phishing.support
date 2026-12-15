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
function xFormHtml(mode: "normal" | "drop-send" | "refuse-straight-apostrophe" = "normal"): string {
	return `<main>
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
	<input name="f-reported-screen-name@Reported_Screen_Name__c">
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
			expect(await session.submit()).toContain("We’ve received your report");
		} finally {
			await page.close();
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
