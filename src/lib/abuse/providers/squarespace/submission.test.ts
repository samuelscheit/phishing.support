import { describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../../../db/test_helpers";
import type { BrowserFormField, BrowserFormResponse } from "../kit/browser_form";
import { PNG, readyDraftOf, routeFixture, TARGET, verifiedPrepare } from "../kit/testing";
import {
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionRejectedError,
} from "../submission_contracts";
import {
	getProviderSubmissionProvider,
	getProviderSubmissionProviderForMailbox,
	getProviderSubmissionProviderForRegistrarId,
} from "../submission_registry_default";
import { SQUARESPACE_PROVIDER } from "./definition";
import { squarespaceConfirmationIds, squarespaceProvider } from "./index";
import { storedSquarespaceSubmissionPayload, type SquarespaceFormKind } from "./payload";
import {
	parseZendeskFormErrors,
	prepareSquarespaceExternalSubmission as rawPrepareSquarespaceExternalSubmission,
	requestFields,
	squarespaceDraft,
	submitSquarespaceSubmission,
	type SquarespaceFormSession,
} from "./submission";

useTemporaryDatabase();

const prepareSquarespaceExternalSubmission = verifiedPrepare(squarespaceDraft, rawPrepareSquarespaceExternalSubmission);

type RequestCall = Parameters<SquarespaceFormSession["request"]>[0];
type PostCall = { url: string; fields: readonly BrowserFormField[]; headers?: Readonly<Record<string, string>> };

function renderedFieldsFor(form: SquarespaceFormKind): BrowserFormField[] {
	const { fields, forms } = SQUARESPACE_PROVIDER;
	return [
		[fields.ticketFormId, forms[form].ticketFormId],
		[fields.requesterEmail, ""],
		...(form === "malware" ? [[fields.malwareSenderEmail, ""] as BrowserFormField] : []),
		[fields.offendingDomain, ""],
		[fields.subject, ""],
		[fields.description, ""],
		[fields.descriptionMimeType, "text/html"],
		[fields.locale, "la-en"],
	];
}

function fakeSession(options: {
	form?: SquarespaceFormKind;
	rendered?: BrowserFormField[];
	onRequest?: (call: RequestCall) => Promise<BrowserFormResponse & { headers: Record<string, string> }> | (BrowserFormResponse & { headers: Record<string, string> });
	postAnswer?: BrowserFormResponse;
} = {}) {
	const form = options.form ?? "phishing";
	const requests: RequestCall[] = [];
	const posts: PostCall[] = [];
	let closed = false;

	const defaultRequest = (call: RequestCall): BrowserFormResponse & { headers: Record<string, string> } => {
		if (call.url === SQUARESPACE_PROVIDER.uploadCsrfUrl) {
			return { status: 200, text: '{"user":{"authenticity_token":"upload-csrf-1"}}', json: { user: { authenticity_token: "upload-csrf-1" } }, headers: {} };
		}
		if (call.url.startsWith(SQUARESPACE_PROVIDER.uploadUrl)) {
			return {
				status: 201,
				text: '{"upload":{"token":"tok-abc","attachment":{"file_name":"shot.png","content_url":"https://support.squarespace.com/attachments/token/tok-abc/?name=shot.png"}}}',
				json: {
					upload: {
						token: "tok-abc",
						attachment: {
							file_name: "shot.png",
							content_url: "https://support.squarespace.com/attachments/token/tok-abc/?name=shot.png",
						},
					},
				},
				headers: {},
			};
		}
		if (call.url === SQUARESPACE_PROVIDER.sessionCsrfUrl) {
			return { status: 200, text: '{"current_session":{"csrf_token":"hc-csrf-2"}}', json: { current_session: { csrf_token: "hc-csrf-2" } }, headers: {} };
		}
		throw new Error(`Unexpected request to ${call.url}`);
	};

	const session: SquarespaceFormSession = {
		readFormFields: async () => options.rendered ?? renderedFieldsFor(form),
		readGlobal: async () => undefined,
		waitForCaptchaToken: async () => { throw new Error("Squarespace form has no captcha widget"); },
		clickAll: async () => 0,
		request: async (call) => {
			requests.push(call);
			return options.onRequest ? options.onRequest(call) : defaultRequest(call);
		},
		postForm: async (url, fields, _timeoutMs, headers) => {
			posts.push({ url, fields, headers });
			return options.postAnswer ?? { status: 200, text: "<html><body>Squarespace Help Center</body></html>", json: undefined, url: "https://support.squarespace.com/hc/en-us?return_to=%2Fhc%2Frequests" };
		},
		close: async () => { closed = true; },
	};

	return { session, requests, posts, isClosed: () => closed };
}

describe("squarespace registration and inbound matching", () => {
	test("registers by key, abuse mailboxes, and both Squarespace IANA registrar IDs", () => {
		expect(getProviderSubmissionProvider("squarespace")).toBe(squarespaceProvider);
		expect(getProviderSubmissionProviderForMailbox("abuse-complaints@squarespace.com")).toBe(squarespaceProvider);
		expect(getProviderSubmissionProviderForMailbox("abuse-network@squarespace.com")).toBe(squarespaceProvider);
		expect(getProviderSubmissionProviderForMailbox("abuse@squarespace.com")).toBe(squarespaceProvider);
		expect(getProviderSubmissionProviderForRegistrarId(895)).toBe(squarespaceProvider);
		expect(getProviderSubmissionProviderForRegistrarId(3827)).toBe(squarespaceProvider);
	});

	test("extracts tracking references and Zendesk request numbers from replies", () => {
		expect(squarespaceConfirmationIds("Re: Phishing report: example.com [PS-abcdef012345-R99] — Request #12345678")).toEqual(["PS-abcdef012345-R99", "12345678"]);
		expect(squarespaceConfirmationIds("Your Ticket #987654 has been updated. Reference: PS-abcdef012345-R99")).toEqual(["PS-abcdef012345-R99", "987654"]);
	});
});

describe("squarespace draft and submission", () => {
	test("refuses to draft when no screenshot evidence exists", async () => {
		const fixture = await routeFixture({ mailbox: "abuse-complaints@squarespace.com", providerName: "Squarespace" });
		const prepared = await squarespaceDraft.prepare({ routeId: fixture.route.id, payload: {} });
		expect(prepared).toEqual({ outcome: "insufficient_evidence", reason: "squarespace_requires_a_screenshot" });
	});

	test("uploads screenshot with users/me CSRF, submits phishing form with sessions CSRF, and accepts Help Center redirect", async () => {
		const fixture = await routeFixture({
			mailbox: "abuse-complaints@squarespace.com",
			providerName: "Squarespace",
			screenshot: PNG,
			legalBrandUrl: "https://examplebank.com",
		});
		const { context, payload } = await readyDraftOf(fixture, squarespaceDraft.prepare, storedSquarespaceSubmissionPayload);
		const openedForms: SquarespaceFormKind[] = [];
		const mock = fakeSession({ form: "phishing" });

		const preflight = await prepareSquarespaceExternalSubmission(context, {
			openForm: async (form) => {
				openedForms.push(form);
				return mock.session;
			},
		});
		expect(openedForms).toEqual(["phishing"]);
		expect(mock.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
			"GET /api/v2/users/me.json",
			"POST /api/v2/uploads.json",
			"GET /api/v2/help_center/sessions.json",
		]);
		const uploadCall = mock.requests[1]!;
		expect(new URL(uploadCall.url).searchParams.get("locale")).toBe("en-us");
		expect(new URL(uploadCall.url).searchParams.get("filename")).toBe(payload.evidence.filename);
		expect(uploadCall.headers).toEqual({ "x-csrf-token": "upload-csrf-1" });
		expect(uploadCall.binary).toEqual({ base64: PNG.toString("base64"), mimeType: "image/png" });

		const result = await submitSquarespaceSubmission(context, preflight);
		expect(result).toMatchObject({
			confirmationId: payload.report.trackingId,
			finalUrl: "https://support.squarespace.com/hc/en-us?return_to=%2Fhc%2Frequests",
			submittedTargets: [TARGET],
		});

		expect(mock.posts).toHaveLength(1);
		expect(mock.posts[0]!.url).toBe(SQUARESPACE_PROVIDER.submitUrl);
		const sent = mock.posts[0]!.fields;
		expect(sent).toContainEqual(["authenticity_token", "hc-csrf-2"]);
		expect(sent).toContainEqual(["request[ticket_form_id]", "23532118441357"]);
		expect(sent).toContainEqual(["request[anonymous_requester_email]", SQUARESPACE_PROVIDER.reporter.email]);
		expect(sent).toContainEqual(["request[custom_fields][30507547584653]", payload.report.offendingUrl]);
		expect(sent).toContainEqual(["request[subject]", payload.report.subject]);
		expect(sent).toContainEqual(["request[description]", payload.report.description]);
		expect(sent).toContainEqual(["request[description_mimetype]", "text/plain"]);
		expect(sent).toContainEqual(["request[custom_fields][25191291182349]", "off"]);
		expect(sent).toContainEqual(["request[custom_fields][25191291182349]", "on"]);
		expect(sent).toContainEqual(["request[custom_fields][21360278487053]", "la-en"]);
		expect(sent).toContainEqual([
			"request[attachments][]",
			JSON.stringify({
				id: "tok-abc",
				file_name: "shot.png",
				url: "https://support.squarespace.com/attachments/token/tok-abc/?name=shot.png",
			}),
		]);
		await preflight.dispose?.();
		expect(mock.isClosed()).toBeTrue();
	});

	test("submits malware form with required sender-email field set to N/A and extracts ticket ID when redirected to /requests/<id>", async () => {
		const fixture = await routeFixture({
			mailbox: "abuse-complaints@squarespace.com",
			providerName: "Squarespace",
			screenshot: PNG,
			allegationCategory: "malware",
		});
		const { context, payload } = await readyDraftOf(fixture, squarespaceDraft.prepare, storedSquarespaceSubmissionPayload);
		const mock = fakeSession({
			form: "malware",
			postAnswer: { status: 200, text: "<html><body>Request #99887766</body></html>", json: undefined, url: "https://support.squarespace.com/hc/en-us/requests/99887766" },
		});

		const preflight = await prepareSquarespaceExternalSubmission(context, {
			openForm: async () => mock.session,
		});
		const result = await submitSquarespaceSubmission(context, preflight);
		expect(result).toMatchObject({
			confirmationId: "99887766",
			finalUrl: "https://support.squarespace.com/hc/en-us/requests/99887766",
			submittedTargets: [TARGET],
		});
		const fields = requestFields(payload, {
			csrfToken: "hc-csrf-2",
			attachment: { id: "tok-abc", file_name: "shot.png", url: "https://support.squarespace.com/attachments/token/tok-abc/?name=shot.png" },
		});
		expect(fields).toContainEqual(["request[ticket_form_id]", "23533543321357"]);
		expect(fields).toContainEqual(["request[custom_fields][23533822507149]", "N/A"]);
		expect(fields.find(([name]) => name === "request[custom_fields][23533019222541]")).toBeUndefined();
	});

	test("fails preflight and closes browser when form schema drifts or upload is rejected", async () => {
		const fixture = await routeFixture({ mailbox: "abuse-complaints@squarespace.com", providerName: "Squarespace", screenshot: PNG });
		const { context } = await readyDraftOf(fixture, squarespaceDraft.prepare, storedSquarespaceSubmissionPayload);

		const drifted = fakeSession({ rendered: [["request[ticket_form_id]", "23532118441357"]] });
		await expect(prepareSquarespaceExternalSubmission(context, { openForm: async () => drifted.session }))
			.rejects.toThrow("no longer renders request[anonymous_requester_email]");
		expect(drifted.isClosed()).toBeTrue();

		const uploadRejected = fakeSession({
			onRequest: (call) => {
				if (call.url === SQUARESPACE_PROVIDER.uploadCsrfUrl) {
					return { status: 200, text: '{"user":{"authenticity_token":"u1"}}', json: { user: { authenticity_token: "u1" } }, headers: {} };
				}
				return {
					status: 422,
					text: '{"error":"AttachmentTooLarge","description":"Attachment exceeds 20 MB"}',
					json: { error: "AttachmentTooLarge", description: "Attachment exceeds 20 MB" },
					headers: {},
				};
			},
		});
		await expect(prepareSquarespaceExternalSubmission(context, { openForm: async () => uploadRejected.session }))
			.rejects.toThrow(ProviderSubmissionRejectedError);
		expect(uploadRejected.isClosed()).toBeTrue();
	});

	test("classifies Zendesk validation re-renders as ProviderSubmissionRejectedError and Cloudflare 403 as ProviderSubmissionNeedsHumanError", async () => {
		const fixture = await routeFixture({ mailbox: "abuse-complaints@squarespace.com", providerName: "Squarespace", screenshot: PNG });
		const { context } = await readyDraftOf(fixture, squarespaceDraft.prepare, storedSquarespaceSubmissionPayload);

		const validationHtml = `<script>window.newRequestForm = {"errors":null,"email_field":{"error":null},"attachments_field":{"error":null},"ticket_fields":[{"name":"request[custom_fields][30507547584653]","error":"Offending domain name(s): is invalid"}]};</script>`;
		expect(parseZendeskFormErrors(validationHtml)).toEqual(["Offending domain name(s): is invalid"]);

		const invalidMock = fakeSession({
			postAnswer: { status: 200, text: validationHtml, json: undefined, url: "https://support.squarespace.com/hc/en-us/requests" },
		});
		const preflight1 = await prepareSquarespaceExternalSubmission(context, { openForm: async () => invalidMock.session });
		await expect(submitSquarespaceSubmission(context, preflight1))
			.rejects.toThrow("Squarespace rejected the report: Offending domain name(s): is invalid");

		const cfMock = fakeSession({
			postAnswer: { status: 403, text: "<title>Just a moment...</title>", json: undefined, url: "https://support.squarespace.com/hc/en-us/requests" },
		});
		const preflight2 = await prepareSquarespaceExternalSubmission(context, { openForm: async () => cfMock.session });
		await expect(submitSquarespaceSubmission(context, preflight2))
			.rejects.toThrow(ProviderSubmissionNeedsHumanError);

		const ambiguousMock = fakeSession({
			postAnswer: { status: 502, text: "Bad Gateway", json: undefined, url: "https://support.squarespace.com/hc/en-us/requests" },
		});
		const preflight3 = await prepareSquarespaceExternalSubmission(context, { openForm: async () => ambiguousMock.session });
		const err = await submitSquarespaceSubmission(context, preflight3).catch((error: unknown) => error);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(ProviderSubmissionRejectedError);
		expect(err).not.toBeInstanceOf(ProviderSubmissionNeedsHumanError);
	});
});
