/**
 * Decides what to do with a captured download once its local hash is known.
 * This is a pure function of the lookup results, the signature state, and the
 * configuration: it performs no network I/O, so the ordering and fail-closed
 * rules are testable directly.
 */

export type VerdictProvider = "virustotal" | "malwarebazaar" | "triage";
/** Providers queried for hash or extension-ID verdicts; includes lookup-only feeds like MalExt Sentry. */
export type HashLookupProvider = VerdictProvider | "malext";

/** What one provider said about a hash. `unavailable` covers every non-answer. */
export type LookupResult =
	| { provider: HashLookupProvider; state: "known"; verdict: "malicious" | "suspicious" | "benign"; analysisId?: string }
	| { provider: HashLookupProvider; state: "not_found" }
	| { provider: HashLookupProvider; state: "unavailable"; reason: string }
	| { provider: HashLookupProvider; state: "not_configured" };

/**
 * The signature state of a file, decided by a local structural check and never by
 * the remote side. Only a file with no certificate table (`not_signed`) may be
 * publicly uploaded. A certificate table (`signed_binary`) is a legitimate installer
 * and is never uploaded on a structural signal alone. `unknown` fails closed.
 */
export type SignatureState = "not_signed" | "signed_binary" | "unknown";

/**
 * Every file decided here was captured by us from a site already confirmed as
 * phishing or malware: a download the form probe clicked, or the payload a
 * pasted command fetches. Such a file may be uploaded once every provider
 * reports it unknown.
 */
export type DownloadPolicyInput = {
	lookups: LookupResult[];
	/** Providers whose operator explicitly enabled public upload. */
	uploadPermitted: ReadonlySet<VerdictProvider>;
	/** Required: an omitted signature state fails closed. */
	signature?: SignatureState;
	/**
	 * Whether this sample may be uploaded to a vetted malware corpus
	 * (`malwarebazaar`). Only high-confidence malware deliveries (ClickFix paste
	 * commands, hidden exploit loaders) set this to `true`; ambiguous downloads
	 * fail closed and upload only to neutral scanners (`virustotal`, `triage`).
	 */
	corpusUploadAllowed?: boolean;
};

export type DownloadAction =
	| { action: "record_known_verdict"; verdict: "malicious" | "suspicious" | "benign"; provider: HashLookupProvider }
	| { action: "upload"; providers: VerdictProvider[] }
	| { action: "skip"; reason: "lookup_unavailable" | "no_upload_permitted" | "no_provider_configured" | "signed_binary" | "signature_unverified" };

/**
 * ANY.RUN is not a `VerdictProvider` at all: its API needs an Enterprise plan the
 * operator does not have, so the type makes it impossible to permit it here.
 */
export function decideDownloadAction(input: DownloadPolicyInput): DownloadAction {
	// A malicious or suspicious verdict short-circuits everything: never upload what is already flagged.
	const malicious = input.lookups.find((lookup) => lookup.state === "known" && lookup.verdict === "malicious");
	if (malicious && malicious.state === "known") {
		return { action: "record_known_verdict", verdict: malicious.verdict, provider: malicious.provider };
	}
	const suspicious = input.lookups.find((lookup) => lookup.state === "known" && lookup.verdict === "suspicious");
	if (suspicious && suspicious.state === "known") {
		return { action: "record_known_verdict", verdict: suspicious.verdict, provider: suspicious.provider };
	}
	const benign = input.lookups.find((lookup) => lookup.state === "known" && lookup.verdict === "benign");
	const fallbackBenign = (): DownloadAction | undefined =>
		benign && benign.state === "known" ? { action: "record_known_verdict", verdict: benign.verdict, provider: benign.provider } : undefined;

	// Any upload-capable scanner that could not answer means "unknown", and unknown never triggers an upload.
	// MalExt Sentry is a supplementary extension IOC feed (never an upload target), so a transient feed failure
	// does not block uploading an unknown sample to VirusTotal, tria.ge, or MalwareBazaar.
	if (input.lookups.some((lookup) => lookup.provider !== "malext" && lookup.state === "unavailable")) {
		return fallbackBenign() ?? { action: "skip", reason: "lookup_unavailable" };
	}
	const configured = input.lookups.filter((lookup) => lookup.state !== "not_configured" && !(lookup.provider === "malext" && lookup.state === "unavailable"));
	if (configured.length === 0) return { action: "skip", reason: "no_provider_configured" };
	// Every configured provider must have answered either "not_found" or a known "benign" verdict.
	if (configured.some((lookup) => lookup.state !== "not_found" && lookup.state !== "known")) {
		return fallbackBenign() ?? { action: "skip", reason: "lookup_unavailable" };
	}
	// Every provider permitted to receive an upload must itself have been asked for a verdict.
	// Providers that were queried and returned `not_configured` are skipped instead of blocking
	// other configured providers. Providers that already returned `benign` are not uploaded to
	// again, but they do not block uploading an unsigned 0-day/obfuscated file to another
	// permitted provider (such as a sandbox or vetted corpus).
	const byProvider = new Map(input.lookups.map((lookup) => [lookup.provider, lookup]));
	const permitted = [...input.uploadPermitted].sort();
	if (permitted.length === 0) return fallbackBenign() ?? { action: "skip", reason: "no_upload_permitted" };
	const uploadTargets: VerdictProvider[] = [];
	for (const provider of permitted) {
		const lookup = byProvider.get(provider);
		if (!lookup) return fallbackBenign() ?? { action: "skip", reason: "lookup_unavailable" };
		if (lookup.state === "not_configured") continue;
		if (provider === "malwarebazaar" && !input.corpusUploadAllowed) continue;
		if (lookup.state === "not_found") uploadTargets.push(provider);
	}
	if (uploadTargets.length === 0) return fallbackBenign() ?? { action: "skip", reason: "no_upload_permitted" };
	// A signed installer is a legitimate binary; it is never sent to a public service on
	// a structural signal alone. An undecided state fails closed.
	if (input.signature === "signed_binary") return fallbackBenign() ?? { action: "skip", reason: "signed_binary" };
	if (input.signature !== "not_signed") return fallbackBenign() ?? { action: "skip", reason: "signature_unverified" };
	return { action: "upload", providers: uploadTargets };
}
