import { defineProvider } from "../kit/provider";
import { spamhausApiKey } from "./api";
import { fetchSpamhausCorrespondence, spamhausDecision } from "./correspondence";
import { SPAMHAUS_PROVIDER } from "./definition";
import { spamhausReason } from "./payload";
import { findSpamhausSubmission, prepareSpamhausExternalSubmission, spamhausDraft, spamhausReportedObjects, submitSpamhausSubmission } from "./submission";

/**
 * Supplemental Spamhaus Threat Intel Community route for every web target
 * with an observed URL and every phishing email, while the deployment has an
 * API key. A listing shows as the blocklist's action on the case and public pages.
 */
export const spamhausProvider = defineProvider({
	definition: SPAMHAUS_PROVIDER,
	// Spamhaus Threat Intel Community has no threat type for malware, copyright, or other.
	allegationCategories: ["phishing", "impersonation", "fraud"],
	draft: spamhausDraft,
	available: () => spamhausApiKey() !== undefined,
	// A preview context names no target type: a web target always has observed URLs, the email target none.
	preview: (context) => spamhausReason({
		target: context.target,
		observedUrls: context.observedUrls,
		description: context.description,
		...(context.allegationCategory ? { allegationCategory: context.allegationCategory } : {}),
		...(context.legalBrandUrl ? { legalBrandUrl: context.legalBrandUrl } : {}),
		...(context.caseUrl ? { caseUrl: context.caseUrl } : {}),
		source: context.observedUrls.length ? "page" : "email",
	}),
	external: { prepare: prepareSpamhausExternalSubmission, submit: submitSpamhausSubmission },
	findSubmission: findSpamhausSubmission,
	reportedUrls: spamhausReportedObjects,
	fetchCorrespondence: fetchSpamhausCorrespondence,
	decisionOf: spamhausDecision,
	channel: "Threat Intel Community API",
});
