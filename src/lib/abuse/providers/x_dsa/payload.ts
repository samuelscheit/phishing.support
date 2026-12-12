import { z } from "zod";

import { serviceIdentity } from "../../../network/service_identity";
import { asRecord, parseJson } from "../../../util/values";
import { isXPostUrlOf, X_POST_EVIDENCE_NAME, xAccountTarget } from "../../../x_ads/post";
import { dsaReporterMissing, type DsaReporter } from "../kit/dsa_reporter";
import { payloadEnvelope, storedReader } from "../kit/stored";
import { X_DSA_PROVIDER, X_POST_URL } from "./definition";

const envelope = payloadEnvelope(X_DSA_PROVIDER, "x_dsa_notice_v1");
const { form } = X_DSA_PROVIDER;

/** The durable draft: the account and its posts the notice names, why they are illegal, and the reporter the DSA requires it to name. */
const payloadSchema = z.object({
	...envelope.shape,
	target: z.object({ normalizedTarget: z.string() }),
	report: z.object({
		handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/),
		contentType: z.enum(["ad", "post"]),
		postUrls: z.array(z.string().regex(X_POST_URL)).min(1).max(form.maximumPosts),
		country: z.string().min(1),
		subcategory: z.enum([form.subcategory.phishing, form.subcategory.malware]),
		details: z.string().min(1).max(form.maximumDetailsLength),
		reporter: z.object({ name: z.string().min(1), email: z.string() }),
	}),
});

export type XDsaPayload = z.infer<typeof payloadSchema>;
/** What one notice says: the account, its posts, why, and who files it. */
export type XDsaReport = XDsaPayload["report"];

export const storedXDsaPayload = storedReader(payloadSchema);

/** The post the case reported, as its report's evidence keeps it. */
export type XPostEvidence = { handle: string; url: string; ad: boolean };

export function xPostEvidence(artifacts: ReadonlyArray<{ name: string; mimeType: string; blob: Buffer }>): XPostEvidence | undefined {
	const artifact = artifacts.find((candidate) => candidate.name === X_POST_EVIDENCE_NAME && candidate.mimeType === "application/json");
	const post = asRecord(asRecord(artifact && parseJson(artifact.blob.toString("utf-8")))?.post);
	if (typeof post?.handle !== "string" || typeof post.url !== "string") return undefined;
	return { handle: post.handle, url: post.url, ad: post.ad === true };
}

/** What the notice is built from; `reporter` is undefined while the environment names none. */
export type XDsaInput = {
	evidence: XPostEvidence | undefined;
	target: string;
	observedUrls: readonly string[];
	allegationCategory: string | undefined;
	details: string;
	reporter: DsaReporter | undefined;
};

/**
 * Why the notice cannot be drafted, or undefined. X's form takes only posts
 * of the account it names, and a ground it lists: phishing, or malware
 * reported as scams and fraud. Without its reporter the route waits for a
 * person.
 */
export function xDsaRefusal({ evidence, target, observedUrls, allegationCategory, reporter }: XDsaInput): string | undefined {
	if (!evidence || target !== xAccountTarget(evidence.handle)) return "x_dsa_requires_the_post_evidence";
	if (!observedUrls.length || !observedUrls.every((url) => X_POST_URL.test(url) && isXPostUrlOf(url, evidence.handle))) return "x_dsa_requires_posts_of_the_reported_account";
	if (allegationCategory !== "phishing" && allegationCategory !== "malware") return "x_dsa_requires_a_phishing_or_malware_allegation";
	if (!reporter) throw dsaReporterMissing("X");
	if (!Object.hasOwn(X_DSA_PROVIDER.countries, reporter.countryCode)) return "x_dsa_requires_an_eu_reporter_country";
	return undefined;
}

export function buildXDsaPayload({ evidence, target, observedUrls, allegationCategory, details, reporter }: XDsaInput): XDsaPayload | undefined {
	if (!evidence || !reporter || (allegationCategory !== "phishing" && allegationCategory !== "malware")) return undefined;
	const countries: Readonly<Record<string, string>> = X_DSA_PROVIDER.countries;
	return {
		...envelope.stamp,
		target: { normalizedTarget: target },
		report: {
			handle: evidence.handle,
			contentType: evidence.ad ? "ad" : "post",
			postUrls: [...new Set(observedUrls)].slice(0, form.maximumPosts),
			country: countries[reporter.countryCode]!,
			subcategory: form.subcategory[allegationCategory],
			details: details.slice(0, form.maximumDetailsLength),
			reporter: { name: reporter.name, email: serviceIdentity.mailbox },
		},
	};
}
