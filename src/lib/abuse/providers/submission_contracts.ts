import type { AccountIdentifierExtractor } from "../followup/account_identifiers";
import type { AbuseMailClassification, AbuseTargetType } from "../schema";
import type { ReportAccess } from "./kit/report_payload";

/**
 * Immutable provider metadata that generic direct-submission infrastructure
 * may inspect. Submission mechanics, credentials, and request payload rules
 * remain owned by each concrete provider implementation.
 */
export type ProviderSubmissionDefinition = {
	readonly key: string;
	readonly displayName: string;
	/** Immutable provider-definition pin stored with each durable route. */
	readonly version: string;
	/** Hash of the reviewed provider definition for later pin verification. */
	readonly contentHash: string;
	/** Explicit abuse mailboxes that select this provider, never a domain rule. */
	readonly exactMailboxes: readonly string[];
	/**
	 * IANA registrar IDs whose domains this provider reports through its own
	 * form, whatever mailbox the RDAP record names (it may not exist).
	 */
	readonly registrarIds?: readonly number[];
	/** Whether this provider should run in addition to the mailbox-selected one. */
	readonly supplemental: boolean;
	/**
	 * Mail the provider's mailbox when its direct submission settles without
	 * filing anything (refused, needs a person, or nothing to draft), in the
	 * format its mailbox processes: `xarf` is an XARF v4 report
	 * (multipart/report with xarf.json) for mailboxes run by XARF tooling.
	 */
	readonly emailFallback?: { readonly format: "plain" | "xarf" };
	/**
	 * Code-owned target rules for an independent supplemental submission. This
	 * keeps provider-specific eligibility in provider definitions rather than
	 * branching on a provider name in resolver code.
	 */
	readonly supplementalTargets?: readonly {
		readonly targetType: AbuseTargetType;
		readonly requiresObservedUrl?: boolean;
		/** Regular-expression source an observed URL must match, e.g. one service's webhook URLs. */
		readonly observedUrlPattern?: string;
		/** Regular-expression source the normalized target must match, e.g. `^short-link:` for shared short-link service accounts. */
		readonly normalizedTargetPattern?: string;
		/** Report allegation categories this supplemental provider accepts for the target type. */
		readonly allegationCategories?: readonly string[];
	}[];
};

/** The durable route/run context passed to one provider-owned submission. */
export type ProviderSubmissionContext = {
	routeId: bigint;
	runId?: bigint;
	payload: Record<string, unknown>;
	/** Ephemeral worker deadline; never persisted with the provider payload. */
	signal?: AbortSignal;
};

/** Safe, provider-neutral input for a read-only draft preview. */
export type ProviderReportPreviewContext = {
	target: string;
	observedUrls: readonly string[];
	description: string;
	allegationCategory?: string;
	legalBrandUrl?: string | null;
} & ReportAccess;

/**
 * Ephemeral state prepared immediately before the durable provider-call
 * marker. It is intentionally not persisted: short-lived browser sessions,
 * CAPTCHA tokens, and similar secrets must never become part of a provider
 * run's immutable payload. The optional disposer is best-effort cleanup and
 * must never turn a provider-confirmed result into a failure.
 */
export type ProviderSubmissionPreflight = {
	readonly state: unknown;
	readonly dispose?: () => Promise<void>;
};

/** A provider can decline a report before submission without leaving external state ambiguous. */
export class ProviderSubmissionRejectedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProviderSubmissionRejectedError";
	}
}

/**
 * A form that takes one message per submission refused another: the
 * submission already has its message (Netcraft: "Only one issue report per
 * submission is permitted."). Nothing was filed, and no retry ever will be.
 */
export class ProviderNoticeChannelUsedError extends ProviderSubmissionRejectedError {
	constructor(message: string) {
		super(message);
		this.name = "ProviderNoticeChannelUsedError";
	}
}

/**
 * The provider refused the report for now and said so, explicitly, without
 * filing it: a request or submission limit. The same run files it once the
 * limit lifts (`retryAfterMs`, the provider's Retry-After when it names one);
 * the wait spends none of the job's attempts and is bounded by how long it has waited (`waitedMsOf`).
 */
export class ProviderSubmissionRetryLaterError extends Error {
	constructor(message: string, readonly retryAfterMs: number) {
		super(message);
		this.name = "ProviderSubmissionRetryLaterError";
	}
}

/**
 * Provably nothing of the submission reached the provider after the marker:
 * the provider's own observation shows the request never left (a browser
 * form whose click issued no request while the browser stayed connected and
 * watched), or the provider refused the mailed code or the captcha it carried
 * and so read none of it (`codeRefusal`, `captchaRefusal`). The executor takes the marker back and the job retries the same
 * run like a failure before the marker, spending one of its attempts. Throw
 * it only on that proof; a request that may have left stays ambiguous.
 * `retryAfterMs` is how long the next attempt should wait at least.
 */
export class ProviderSubmissionNotSentError extends Error {
	constructor(message: string, readonly retryAfterMs?: number) {
		super(message);
		this.name = "ProviderSubmissionNotSentError";
	}
}

/**
 * The provider refused the report as a duplicate of a recent one for the same
 * URLs ("You have already submitted this URL recently"): the URLs are reported,
 * usually by an earlier route of ours for the same site, so the route settles
 * as submitted, never as a rejection. Generic execution adopts the receipt of
 * an earlier run of the same provider that reported the URLs; `receipt` is
 * what it records when there is none.
 */
export class ProviderSubmissionDuplicateError extends Error {
	constructor(
		readonly urls: readonly string[],
		readonly receipt: ProviderSubmissionSuccess & { confirmationText: string },
	) {
		super(receipt.confirmationText);
		this.name = "ProviderSubmissionDuplicateError";
	}
}

/**
 * A provider cannot proceed automatically and needs a person (for example an
 * expired account session or a form that requires reauthentication). The
 * route settles terminally as `needs_human`; it is neither a provider
 * rejection nor an ambiguous external state. Throw it only when the failure
 * is explicit and known: before the durable marker nothing was submitted, and
 * after it the provider must have unambiguously refused the request.
 */
export class ProviderSubmissionNeedsHumanError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProviderSubmissionNeedsHumanError";
	}
}

/**
 * Provider-owned work that is safe to perform before the durable submission
 * marker. The ready payload becomes the only input to the irreversible
 * `submit` call.
 */
export type ProviderSubmissionPreparation =
	| { outcome: "ready"; payload: Record<string, unknown> }
	| { outcome: "insufficient_evidence"; reason: string };

/** One attachment uploaded to or generated for a provider submission or follow-up. */
export type ProviderSubmittedAttachment = {
	filename: string;
	mimeType: string;
	content: Buffer;
};

/**
 * A provider-confirmed acceptance. The provider owns interpreting its
 * response, while generic persistence retains the normalized confirmation
 * evidence together with the run/route settlement.
 */
export type ProviderSubmissionSuccess = {
	confirmationId?: string;
	confirmationText?: string;
	finalUrl?: string;
	/** Every success must name the target(s) the provider confirmed receiving. */
	submittedTargets: string[];
	/** Additional/generated files uploaded with the submission (e.g. PDF dossier, evidence cards) to persist as route artifacts. */
	attachments?: ReadonlyArray<ProviderSubmittedAttachment>;
};

/** One message the provider sent about a filed report, read from its own API. */
export type ProviderCorrespondenceMessage = {
	/** Provider-assigned ID; it deduplicates repeated fetches. */
	id: string;
	subject: string;
	body: string;
	recipient?: string;
	sentAt: Date;
};

/** The provider's current record of a filed report. */
export type ProviderCorrespondence = {
	messages: ProviderCorrespondenceMessage[];
	/** Review state, for example `accepted` or `denied`, with the provider's reason. */
	status?: { state: string; detail?: string };
	/** The provider says the review is over (Netcraft's `pending: false`) or no longer has the report (Cloudflare's 404): no further reads are needed. */
	final?: boolean;
};

/** Mail a provider sends to the service mailbox about reports it received. */
export type ProviderInboundMail = {
	/** Registrable domains of the authenticated notification senders. */
	readonly senderDomains: readonly string[];
	/**
	 * What a matched message is: a machine "notification" (the default), whose
	 * classification is the decision the provider's `decisionOf` reads in it
	 * (its known receipts included, as `received`) and otherwise the regular
	 * reply classifier's; or a human "reply", which can also move the route.
	 */
	readonly messageKind?: "notification" | "reply";
	/**
	 * The provider receipt IDs a notification names. Absent when the
	 * provider's API is the authoritative correspondence source, so its
	 * mail is not attached to a case a second time.
	 */
	confirmationIds?(text: string): string[];
	/**
	 * The reported targets (domains, as submitted) a notification names, for
	 * a provider whose form gives no receipt (NameSilo mails its result naming
	 * the domain). A message naming no receipt of ours belongs to the
	 * provider's one submitted route for such a target; several such routes
	 * make it ambiguous.
	 */
	targetsNamed?(text: string): string[];
};

/**
 * What a provider decided about a report, as one of its messages or review
 * states says it, for the case page:
 *
 * - `action_taken`: it acted on the site: restricted access, blocked or suspended it.
 * - `no_threat`: its own check of the site found nothing.
 * - `declined`: it closed the report without acting.
 * - `received`: it took the report on without deciding yet.
 */
export type ProviderDecision = {
	outcome: "action_taken" | "no_threat" | "declined" | "received";
	/** Plain words for the case page: "Access restricted", "No threat found". */
	label: string;
	/** The provider's own sentence that says it, when a message says it. */
	sentence?: string;
	/** The verbatim part of `sentence` that says it, when the sentence is long, for a one-line place. */
	excerpt?: string;
};

/** Where a provider decision is read from: a message's text, or a review state with its detail. */
export type ProviderDecisionSource = { text?: string; state?: string; detail?: string };

/** A message about a report filed through a provider (an answer to its decision, news about the site, a retraction), with its evidence files. */
export type DecisionAnswer = {
	confirmationId: string;
	/** The URLs the report named, which the message is about. */
	reportedUrls: readonly string[];
	/** Public case page URL (`https://phishing.support/submissions/...`), when the report belongs to a case. */
	caseUrl?: string;
	body: string;
	attachments: ReadonlyArray<{ filename: string; mimeType: string; content: Buffer }>;
	/** Inbound message bodies already received on this route, oldest first (e.g. a one-time supplement link). */
	inboundMessages?: readonly string[];
	signal?: AbortSignal;
};

export type DecisionAnswerChannel =
	| {
		readonly kind: "email";
		readonly replyAddress: string;
		subject(confirmationId: string): string;
		/** Reply inside the provider's inbound email thread (using its subject and Message-ID/References) instead of opening a fresh subject. */
		readonly threadInbound?: boolean;
		/** Optional provider threading marker (e.g. Salesforce `thread::...::`) extracted from inbound mail and appended to the outbound reply body. */
		threadToken?(inboundMessages: readonly string[]): string | undefined;
		/** Whether this email channel can accept a message for the route given its inbound correspondence (e.g. a registrar that only accepts replies on an open case thread). */
		available?(context: { inboundMessages: readonly string[] }): boolean;
	}
	| {
		readonly kind: "form";
		/** How the case page names where the answer went, e.g. "Eranet's supplement form". */
		readonly name: string;
		/** What the form insists on, told to whoever writes the answer. */
		readonly requirements?: string;
		/** The form refuses a message without a file: a text-only message cannot go through it. */
		readonly requiresAttachment?: boolean;
		/**
		 * The form takes one message per submission, ever (Netcraft's issue
		 * report): routes that share a submission are told in one message
		 * about all their URLs, and a second is refused
		 * (`ProviderNoticeChannelUsedError`).
		 */
		readonly onePerSubmission?: boolean;
		/**
		 * Whether this form can accept a message for the route given its
		 * inbound correspondence (e.g. GNAME's supplement form opens only
		 * through the `/abuse/token/...` link from GNAME's email).
		 */
		available?(context: { inboundMessages: readonly string[] }): boolean;
		/**
		 * Submit the answer through the provider's form. `markSending` records
		 * the answer durably (optionally with the exact uploaded attachments,
		 * defaulting to `answer.attachments`) and must be awaited right before
		 * the one request that files it: a failure before it is retried, one
		 * after it never is. A named refusal of that request throws
		 * ProviderSubmissionRejectedError.
		 */
		submit(answer: DecisionAnswer, markSending: (attachments?: ReadonlyArray<ProviderSubmittedAttachment>) => Promise<void>): Promise<void>;
	};

/** How a provider files its complaint: one request, or a preflight before the marker and the request after it. */
export type ProviderSubmissionFiling =
	| {
		/** The irreversible call. */
		submit(context: ProviderSubmissionContext): Promise<ProviderSubmissionSuccess>;
	}
	| {
		/**
		 * Prepare ephemeral state without crossing the provider's complaint
		 * boundary. This runs after the durable run exists but before its
		 * `submission_started` marker; `verified` is what `verifyDraft` returned
		 * for this attempt. Failures remain safely retryable.
		 */
		prepareExternalSubmission(context: ProviderSubmissionContext, verified: unknown): Promise<ProviderSubmissionPreflight>;
		/** The irreversible call, consuming the preflight. */
		submitPrepared(context: ProviderSubmissionContext, preflight: ProviderSubmissionPreflight): Promise<ProviderSubmissionSuccess>;
	};

/**
 * A direct provider integration. Generic code selects it from the registry
 * and invokes it, but never branches on provider names or request details.
 */
export type ProviderSubmissionProvider = ProviderSubmissionFiling & {
	readonly definition: ProviderSubmissionDefinition;
	/**
	 * Whether new routes may go to this provider now (default: always). One
	 * that needs configuration the deployment lacks is skipped when a mailbox
	 * or registrar ID is resolved, so its targets get the generic email route;
	 * routes already pinned to it still run.
	 */
	readonly available?: () => boolean;
	/**
	 * Report allegation categories this contact/registrar provider accepts
	 * (default: all). A report of another category is skipped during mailbox or
	 * registrar resolution so it falls back to the generic email route instead
	 * of pinning a form that will reject it.
	 */
	readonly allegationCategories?: readonly string[];
	/**
	 * The deployment's own mailbox, other than the service's, that the provider
	 * mails (GNAME's reporter alias, which its codes and case notices go to).
	 * The listener reads mail addressed to it from the shared folders, where it
	 * arrives beside the owner's own mail.
	 */
	readonly reporterMailbox?: () => string | undefined;
	/**
	 * Pre-marker validation and payload construction. It must not make an
	 * irreversible provider request; generic execution writes the durable
	 * marker immediately before calling the provider's irreversible call.
	 */
	prepareSubmission(context: ProviderSubmissionContext): Promise<ProviderSubmissionPreparation>;
	/**
	 * Prove the stored draft is still exactly what the provider builds from the
	 * current route and report; it throws when it is not. The executor runs it
	 * once per attempt before any preflight and before the marker, so a drift
	 * ends the attempt where nothing was filed, and hands the result to the
	 * preflight. After the marker a provider only reads its stored payload and
	 * sends its one request.
	 */
	verifyDraft(context: ProviderSubmissionContext): Promise<unknown>;
	/** Build the provider-owned preview shown before a durable run exists. */
	buildReportPreview?(context: ProviderReportPreviewContext): string | undefined;
	/**
	 * Read-only: find the report a submission filed when its answer was lost
	 * (a gateway timeout, a dropped connection), by the immutable payload it
	 * sent. Undefined when the provider lists no such report (yet). The worker
	 * looks again on a bounded schedule and settles the route on a match; it
	 * never submits a second time.
	 */
	findSubmission?(context: ProviderSubmissionContext & { sentAt: Date }): Promise<ProviderSubmissionSuccess | undefined>;
	/**
	 * The URLs a stored payload reported (or the domains, for a provider that
	 * takes complaints per domain). A duplicate answer adopts the receipt of an
	 * earlier run whose payload reported every duplicated one.
	 */
	reportedUrls?(payload: Record<string, unknown>): readonly string[];
	readonly inboundMail?: ProviderInboundMail;
	/**
	 * Where the provider takes further messages about a report filed through
	 * it, named by its receipt: the mailbox its decisions name, or its own
	 * form. Answers to decisions, escalation notices and retractions go there.
	 */
	readonly noticeChannel?: DecisionAnswerChannel;
	/**
	 * How to answer a review decision the provider reports through its API,
	 * through its `noticeChannel`. A contested state (for example Cloudflare's
	 * `denied`) gets one reply per route with a fresh live check and
	 * reproduction steps.
	 */
	readonly decisionFollowUp?: {
		readonly contestedStates: readonly string[];
		/** Whom the answer greets: "Hello <addressee> Trust & Safety". */
		readonly addressee: string;
		/** Finds identifiers in a kit's pages that belong to an account at this provider, e.g. Turnstile sitekeys. */
		readonly accountIdentifiers?: AccountIdentifierExtractor;
	};
	/**
	 * Read the provider's correspondence for a submitted report by its
	 * receipt. The worker polls it for a bounded period after submission.
	 */
	fetchCorrespondence?(context: { confirmationId: string; signal?: AbortSignal }): Promise<ProviderCorrespondence>;
	/**
	 * What each review state `fetchCorrespondence` reports means for the
	 * report, in the same terms as a classified mail reply. A state without an
	 * entry (`processing`, `submitted`) is no decision yet.
	 */
	readonly reviewVerdicts?: Readonly<Record<string, AbuseMailClassification>>;
	/**
	 * The decision a message or review state of this provider states, in
	 * plain words with the provider's own sentence; undefined when it states
	 * none. Read without a model, so the case page can show it as it renders.
	 */
	decisionOf?(source: ProviderDecisionSource): ProviderDecision | undefined;
	/** How the report is filed, as the case page names it: "API", "web form". */
	readonly channel?: string;
};
