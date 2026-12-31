import { z } from "zod";

import type { ProviderSubmissionContext, ProviderSubmissionPreflight, ProviderSubmissionSuccess } from "../submission_contracts";
import { CLEANDNS_TYPES, cleanDnsForm, cleanDnsFormUrl, cleanDnsReportIdsIn, cleanDnsTypeOf, fileCleanDnsReport, prepareCleanDnsFiling, type CleanDnsFiling, type CleanDnsReport, type CleanDnsSession } from "./cleandns";
import { createDraft, reportInputOf, type ReportInput, type RouteData, type RouteDeps, type VerifiedOf } from "./draft";
import { evidenceContract, evidenceFileOf, evidenceReferenceOf, type EvidenceDependencies, type ProviderEvidenceImageReference } from "./evidence";
import { definePinned, serviceReporter } from "./pin";
import { defineProvider, registrarPreview } from "./provider";
import { impersonatedBrand, type ProviderReportProfile } from "./report_payload";
import { isReportReference, reportReferencesIn } from "./report_reference";
import { formOpener, preparedState, withPreflight } from "./session";
import { field, leadsWithReference, payloadEnvelope, registrarTargetOf, storedReader } from "./stored";
import { listedFreeText } from "./text";

/**
 * A registrar or registry whose abuse form is CleanDNS's hosted one
 * (`cleandns.ts`): its own abuse page only embeds the form, and its mailbox
 * answers that reports go there. A provider is its definition and the
 * domains its mail comes from; the draft, the filing and the replies are the
 * same for every CleanDNS client.
 */

/** The code-owned contract of one CleanDNS client's form. */
export function cleanDnsDefinition<const Key extends ProviderReportProfile>(client: {
	key: Key;
	displayName: string;
	version: string;
	exactMailboxes: readonly string[];
	registrarIds: readonly number[];
	/** The client's `code` and `name` in CleanDNS's configuration (`abuseForm_getClientConfig`), which the report names. */
	client: string;
	clientName: string;
}) {
	return definePinned({
		key: client.key,
		displayName: client.displayName,
		version: client.version,
		exactMailboxes: client.exactMailboxes,
		registrarIds: client.registrarIds,
		supplemental: false,
		form: cleanDnsForm(client.client, client.clientName),
		descriptionMaximumLength: 2_000,
		urlsMaximumLength: 700,
		urlMaximumLength: 500,
		maximumUrls: 10,
		hostingLineMaximumLength: 400,
		/** Below this the narrative has no room and the report is not drafted. */
		narrativeMinimumLength: 300,
		/** "Brand or Company Being Imitated", which a phishing report needs. */
		brandMaximumLength: 100,
		/** The form requires a screenshot ("You must provide evidence"); it takes files up to 32 MiB. */
		evidence: { acceptedMimeTypes: ["image/png", "image/jpeg"], maximumBytes: 32 * 1024 * 1024 },
		reporter: serviceReporter,
	});
}

export type CleanDnsDefinition = ReturnType<typeof cleanDnsDefinition>;

export type CleanDnsReportInput = ReportInput & {
	evidence: ProviderEvidenceImageReference<CleanDnsDefinition["evidence"]["acceptedMimeTypes"][number]> | null;
	/** When the report's target was taken in. */
	foundAt: Date;
};

export type CleanDnsDependencies = RouteDeps & {
	/** The browser on CleanDNS's form page `url`; tests inject a fake. */
	openForm?: (url: string, signal: AbortSignal | undefined) => Promise<CleanDnsSession>;
	getArtifact?: EvidenceDependencies["getArtifact"];
	now?: () => number;
};

/** What the preflight leaves for the one request after the marker. */
export type CleanDnsPreflightState = { session: CleanDnsSession; filing: CleanDnsFiling };

const isoInstant = z.string().refine((value) => !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value);

/** Our reference and CleanDNS's report IDs (24 hex digits) a mail quotes. */
export function cleanDnsConfirmationIds(text: string): string[] {
	return [...new Set([...reportReferencesIn(text), ...cleanDnsReportIdsIn(text)])];
}

export function cleanDnsProvider(definition: CleanDnsDefinition, senderDomains: readonly string[]) {
	const { key, displayName, form } = definition;
	const evidence = evidenceContract(`${key}_report`, definition.evidence);
	const envelope = payloadEnvelope(definition, `${key}_cleandns_v1`);

	/**
	 * The form's "Description of the Abusive Activity" takes links and the
	 * narrative together, at most 2000 characters (our limit; the form has none).
	 */
	const { urls: reportUrls, make: makeDescription } = listedFreeText(key, definition, { limit: definition.descriptionMaximumLength, urlMaximumLength: definition.urlMaximumLength });

	/**
	 * The durable, secret-free draft: the report CleanDNS's form files, besides
	 * the session, the report ID, the uploaded screenshot's URL and the
	 * reCAPTCHA token the preflight takes.
	 */
	const payloadSchema = z.object({
		...envelope.shape,
		/** The offending URL ("Offending URL"), one of the target's own. */
		target: field.registrarTargetWithUrl,
		report: z.object({
			/** The reference CleanDNS's and the provider's mail may quote. */
			trackingId: field.reference,
			type: z.enum(CLEANDNS_TYPES),
			/** "Brand or Company Being Imitated": a phishing report's, never a malware report's. */
			brand: z.string().min(2).max(definition.brandMaximumLength).nullable(),
			/** "Date of Abuse": when we took the report's target in. */
			foundAt: isoInstant,
			description: field.text(definition.descriptionMaximumLength),
		}),
		/** The screenshot the form requires. */
		evidence: field.evidence(evidence),
	})
		.refine((payload) => leadsWithReference(payload.report.description, payload.report.trackingId))
		.refine((payload) => (payload.report.type === "phishing") === (payload.report.brand !== null))
		.refine((payload) => reportUrls(payload.target.host, [payload.target.observedUrl])[0] === payload.target.observedUrl);
	type Payload = z.infer<typeof payloadSchema>;

	/** Read a stored draft: only the exact shape this provider writes, for the pinned definition. */
	const stored = storedReader(payloadSchema);

	/** The brand a phishing report names, or null for a malware report; undefined when a phishing report has none. */
	function brandOf(input: Pick<ReportInput, "allegationCategory" | "description" | "legalBrandUrl">): string | null | undefined {
		if (cleanDnsTypeOf(input.allegationCategory) === "malware") return null;
		const name = impersonatedBrand(input.description, input.legalBrandUrl)?.name.slice(0, definition.brandMaximumLength).trim();
		return name && name.length >= 2 ? name : undefined;
	}

	function build(input: CleanDnsReportInput): Payload | undefined {
		const target = registrarTargetOf(input.target);
		if (!target || !isReportReference(input.trackingId) || !input.evidence || Number.isNaN(input.foundAt.getTime())) return undefined;
		const urls = reportUrls(target.host, input.observedUrls);
		const brand = brandOf(input);
		if (urls.length === 0 || brand === undefined) return undefined;
		const description = makeDescription({ ...input, target: target.host }, urls);
		if (!description) return undefined;
		return {
			...envelope.stamp,
			target: { ...target, observedUrl: urls[0]! },
			report: { trackingId: input.trackingId, type: cleanDnsTypeOf(input.allegationCategory), brand, foundAt: input.foundAt.toISOString(), description },
			evidence: input.evidence,
		};
	}

	const draft = createDraft({
		definition,
		reasonPrefix: key,
		targetTypes: ["domain"],
		targetReason: `${key}_requires_a_domain_target`,
		read: stored,
		input: (data: RouteData, payload?: Payload) => ({
			...reportInputOf(data),
			evidence: evidenceReferenceOf(evidence, data.evidenceArtifacts, payload),
			foundAt: data.target.createdAt,
		}),
		admit: (_data, input) => brandOf(input) === undefined ? `${key}_requires_a_brand`
			: !input.evidence ? `${key}_requires_a_screenshot`
			: undefined,
		build,
		targetOf: (payload) => payload.target.host,
	});

	/** The draft as CleanDNS's report. */
	const reportOf = (payload: Payload): CleanDnsReport => ({
		type: payload.report.type,
		actor: { url: payload.target.observedUrl, host: payload.target.host, domain: payload.target.domain },
		foundAt: payload.report.foundAt,
		description: payload.report.description,
		brand: payload.report.brand,
		reporter: definition.reporter,
	});

	const openForm = (url: string, signal: AbortSignal | undefined) => formOpener(definition, `${key.replaceAll("_", "-")}-report`, { url, formSelector: form.formSelector })(signal);

	/**
	 * Before the marker: open CleanDNS's form page of the report's type, take a
	 * fresh anonymous session, upload the screenshot, read the address and take
	 * the reCAPTCHA Enterprise token. None of it files a report, so every
	 * failure is a safe retry (the browser is closed first).
	 */
	async function prepare(context: ProviderSubmissionContext, { payload, data }: VerifiedOf<typeof draft>, dependencies: CleanDnsDependencies = {}): Promise<ProviderSubmissionPreflight> {
		const { file } = await evidenceFileOf(evidence, displayName, payload.evidence, data, dependencies);
		const now = dependencies.now ?? Date.now;
		return withPreflight(
			() => (dependencies.openForm ?? openForm)(cleanDnsFormUrl(form, payload.report.type), context.signal),
			async (session): Promise<CleanDnsPreflightState> => ({ session, filing: await prepareCleanDnsFiling(session, form, { host: payload.target.host, file, now: now() }) }),
		);
	}

	/**
	 * The one irreversible request: the report with the pinned draft and the
	 * preflight's session. Only CleanDNS's plain refusal proves nothing was
	 * filed; anything else may have filed it.
	 */
	async function submit(context: ProviderSubmissionContext, preflight: ProviderSubmissionPreflight, dependencies: Pick<CleanDnsDependencies, "now"> = {}): Promise<ProviderSubmissionSuccess> {
		const payload = stored(context.payload);
		if (!payload) throw new Error(`The persisted ${displayName} submission payload is malformed.`);
		const state = preparedState<CleanDnsPreflightState>(
			preflight,
			(prepared) => !!prepared.session && typeof prepared.filing?.reportId === "string" && typeof prepared.filing.captcha === "string" && !!prepared.filing.captcha && prepared.filing.evidence?.length > 0,
			`${displayName} submission requires its prepared browser session and CleanDNS filing.`,
		);
		const { reportId } = await fileCleanDnsReport(state.session, form, displayName, reportOf(payload), state.filing, (dependencies.now ?? Date.now)());
		return {
			confirmationId: reportId,
			confirmationText: `${displayName}'s abuse form (CleanDNS) accepted the report as report ID ${reportId} (our reference ${payload.report.trackingId}).`,
			finalUrl: cleanDnsFormUrl(form, payload.report.type),
			submittedTargets: [payload.target.host],
		};
	}

	/**
	 * The report ID the form's client chooses becomes the confirmation id; mail
	 * from the provider or CleanDNS to the reporter address is read as replies,
	 * matched by that ID or our reference.
	 */
	const provider = defineProvider({
		definition,
		draft,
		preview: registrarPreview({ urls: reportUrls, make: makeDescription }),
		external: { prepare, submit },
		inbound: { messageKind: "reply", senderDomains: [...senderDomains, "cleandns.com"], confirmationIds: cleanDnsConfirmationIds },
	});

	return { definition, provider, draft, prepare, submit, build, stored, brandOf, reportOf, reportUrls, evidence };
}

export type CleanDnsProvider = ReturnType<typeof cleanDnsProvider>;
