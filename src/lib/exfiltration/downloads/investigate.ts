
import { decideDownloadAction, type DownloadAction, type LookupResult, type SignatureState, type VerdictProvider } from "./policy";
import { sanitizeRemoteFilename } from "./sample_paths";
import { type StoredSample, storeSample } from "./sample_store";
import { sha256Hex } from "../../util/hash";

/**
 * Allowlisted extensions kept on safe upload leaf names so sandboxes (tria.ge,
 * VirusTotal) and corpora (MalwareBazaar) pick the right OS runner and type
 * classifier instead of treating `.sh`/`.ps1`/`.zip` files as opaque `.bin`.
 */
const SAFE_UPLOAD_EXTENSIONS = new Set([
	"sh", "bash", "zsh", "command", "ps1", "psm1", "bat", "cmd", "vbs", "vbe",
	"js", "jse", "wsf", "hta", "py", "rb", "pl", "php",
	"exe", "dll", "msi", "scr", "lnk", "dmg", "pkg", "macho", "elf", "apk", "jar",
	"zip", "rar", "7z", "gz", "tar", "iso", "img", "cab",
	"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "rtf",
	"html", "htm", "svg", "crx", "xpi",
]);

function allowlistedExtension(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const normalized = raw.trim().replace(/^\.+/, "").toLowerCase();
	return SAFE_UPLOAD_EXTENSIONS.has(normalized) ? normalized : undefined;
}

function extensionFromRemoteName(remoteName: string | undefined): string | undefined {
	if (!remoteName) return undefined;
	const safeLeaf = sanitizeRemoteFilename(remoteName);
	const dot = safeLeaf.lastIndexOf(".");
	if (dot <= 0 || dot === safeLeaf.length - 1) return undefined;
	return allowlistedExtension(safeLeaf.slice(dot + 1));
}

function extensionFromBytes(bytes: Buffer): string | undefined {
	if (bytes.byteLength >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return "exe";
	if (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return "zip";
	if (bytes.byteLength >= 5 && bytes.toString("latin1", 0, 5) === "%PDF-") return "pdf";
	if (bytes.byteLength >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return "elf";
	if (bytes.byteLength >= 4) {
		const magic = bytes.readUInt32BE(0);
		if (magic === 0xcffaedfe || magic === 0xcefaedfe || magic === 0xfeedfacf || magic === 0xcafebabe) return "macho";
	}
	if (bytes.byteLength > 512 && bytes.toString("latin1", bytes.byteLength - 512, bytes.byteLength - 508) === "koly") return "dmg";
	// Inspect only a short UTF-8 shebang line for text scripts.
	if (bytes.byteLength >= 4 && bytes[0] === 0x23 && bytes[1] === 0x21) {
		const firstLine = bytes.subarray(0, Math.min(bytes.byteLength, 128)).toString("utf8").split(/\r?\n/, 1)[0] ?? "";
		if (/\b(?:ba|z|da)?sh\b/i.test(firstLine)) return "sh";
		if (/\bpython3?\b/i.test(firstLine)) return "py";
		if (/\bperl\b/i.test(firstLine)) return "pl";
		if (/\bruby\b/i.test(firstLine)) return "rb";
	}
	return undefined;
}

/**
 * Derive a safe upload leaf name (`<sha16>.<ext>`): no untrusted characters from
 * `remoteName` ever reach the upload request, only an allowlisted extension.
 */
export function safeUploadFilename(params: {
	sha256: string;
	remoteName?: string;
	bytes: Buffer;
	extensionHint?: string;
}): string {
	const ext =
		extensionFromRemoteName(params.remoteName) ??
		allowlistedExtension(params.extensionHint) ??
		extensionFromBytes(params.bytes) ??
		"bin";
	return `${params.sha256.slice(0, 16)}.${ext}`;
}

/**
 * Investigate one captured download. The order is fixed and every step can only
 * move toward "no action": hash locally, look up verdicts, decide, and only then
 * keep the sample. The file is never executed, opened, or parsed here.
 */
export type DownloadEvidence = {
	bytes: Buffer;
	/** Untrusted remote name; used only as sanitized metadata and allowlisted extension. */
	remoteName: string | undefined;
	/** Required: the structural signature state. Nothing is uploaded without it. */
	signature: SignatureState;
	/** Whether the sample may be uploaded to vetted malware corpora like MalwareBazaar. */
	corpusUploadAllowed?: boolean;
	/** Optional allowlisted extension hint (e.g. `sh` or `ps1` from a paste command's interpreter). */
	extensionHint?: string;
};

/** A submission made for one provider, with the provider's answer. */
type UploadOutcome =
	| { provider: VerdictProvider; state: "submitted"; analysisId: string; alreadyKnown?: boolean }
	| { provider: VerdictProvider; state: "not_attempted"; reason: string }
	| { provider: VerdictProvider; state: "failed"; reason: string };

/** Sends one file to one provider. The file name is a safe leaf name chosen here, never the remote name. */
export type SubmitFile = (provider: VerdictProvider, file: { bytes: Buffer; sha256: string; fileName: string }) => Promise<
	| { state: "submitted"; analysisId: string; alreadyKnown?: boolean }
	| { state: "not_attempted"; reason: string }
	| { state: "failed"; reason: string }
>;

export type InvestigationDependencies = {
	storeRoot: string | undefined;
	now(): Date;
	lookups(sha256: string): Promise<LookupResult[]>;
	uploadPermitted: ReadonlySet<VerdictProvider>;
	buildArchive(entryName: string, data: Buffer, password: string): Promise<Buffer>;
	/** Performs an upload the policy has decided on. Absent means no upload transport is configured. */
	submit?: SubmitFile;
};

export type InvestigationOutcome = {
	sha256: string;
	action: DownloadAction;
	/** Hash lookup answers from every queried provider, including benign verdicts when another provider received an upload. */
	lookups?: LookupResult[];
	/** One entry per provider the policy decided to upload to; empty when nothing was uploaded. */
	uploads: UploadOutcome[];
	/** Present only when the sample was kept in its protected archive. */
	stored?: StoredSample;
};

export async function investigateDownload(evidence: DownloadEvidence, deps: InvestigationDependencies): Promise<InvestigationOutcome> {
	if (evidence.bytes.byteLength === 0) throw new Error("An empty download is not investigated.");
	// Step 1: the hash is computed locally, before any provider is contacted.
	const sha256 = sha256Hex(evidence.bytes);
	// Step 2: verdict lookups happen before any decision that could upload.
	const lookups = await deps.lookups(sha256);
	// Step 3: the decision is pure; no upload is possible unless it returns "upload".
	const action = decideDownloadAction({
		lookups,
		uploadPermitted: deps.uploadPermitted,
		signature: evidence.signature,
		...(evidence.corpusUploadAllowed !== undefined ? { corpusUploadAllowed: evidence.corpusUploadAllowed } : {}),
	});
	// Step 3b: only a decided upload reaches the transport, and each provider gets the same safe leaf name.
	const uploads: UploadOutcome[] = [];
	if (action.action === "upload") {
		const fileName = safeUploadFilename({
			sha256,
			bytes: evidence.bytes,
			...(evidence.remoteName ? { remoteName: evidence.remoteName } : {}),
			...(evidence.extensionHint ? { extensionHint: evidence.extensionHint } : {}),
		});
		for (const provider of action.providers) {
			// A decided upload with no transport is recorded, never dropped silently.
			if (!deps.submit) {
				uploads.push({ provider, state: "not_attempted", reason: "no upload transport configured" });
				continue;
			}
			const result = await deps.submit(provider, { bytes: evidence.bytes, sha256, fileName });
			uploads.push({ provider, ...result });
		}
	}
	// Step 4: keep the sample only when a store is configured. Without one, the hash and
	// verdicts are still recorded, so the investigation never fails for missing storage.
	if (!deps.storeRoot) return { sha256, action, lookups, uploads };
	const stored = await storeSample({ root: deps.storeRoot, bytes: evidence.bytes, remoteName: evidence.remoteName, now: deps.now(), buildArchive: deps.buildArchive });
	return { sha256, action, lookups, uploads, stored };
}
