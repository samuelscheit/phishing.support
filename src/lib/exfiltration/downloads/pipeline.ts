import { lookupMalwareBazaar, uploadToMalwareBazaar, type MalwareBazaarDeliveryMethod } from "./malwarebazaar";
import { lookupMalExt } from "./malext";
import { lookupTriage, triageApiKey, uploadToTriage } from "./triage";
import { urlhausAuthKey } from "./urlhaus";
import { lookupVirusTotal } from "./virustotal";
import { uploadToVirusTotal } from "./virustotal_upload";
import { signatureStateOf } from "./pe_signature";
import { buildSampleArchive } from "./archive_adapter";
import { investigateDownload, type InvestigationOutcome, type SubmitFile } from "./investigate";
import type { LookupResult, VerdictProvider } from "./policy";
import { sampleRetentionMs } from "./retention";
import { extensionIdFromCrx } from "../../malware/extension_id";
import { virusTotalApiKey } from "../../network/virustotal";

/**
 * Production wiring for one collected download. Configuration is read from the
 * environment here and nowhere else. Missing secrets and an unset store root
 * fail closed: the file is recorded as skipped, never uploaded or written.
 */
export type DownloadPipelineConfig = {
	storeRoot: string | undefined;
	malwareBazaarAuthKey: string | undefined;
	urlhausAuthKey?: string | undefined;
	virusTotalApiKey: string | undefined;
	triageApiKey?: string | undefined;
	/** Hash-scanner / sample-corpus providers the operator explicitly permits to receive a public upload. */
	uploadPermitted: ReadonlySet<VerdictProvider>;
	/** Whether the operator explicitly permits submitting active confirmed malware URLs to URLhaus. */
	urlhausUploadPermitted?: boolean;
	/** Whether the operator explicitly permits emailing confirmed malware samples to AV vendors (ESET). */
	esetUploadPermitted?: boolean;
	retentionMs: number;
};

export function downloadPipelineConfigFromEnvironment(environment: Readonly<Record<string, string | undefined>> = process.env): DownloadPipelineConfig {
	const storeRoot = environment.EXFILTRATION_SAMPLE_STORE_DIR?.trim() || undefined;
	if (storeRoot !== undefined && !storeRoot.startsWith("/")) throw new Error("EXFILTRATION_SAMPLE_STORE_DIR must be an absolute path.");
	const uploadPermitted = new Set<VerdictProvider>();
	let urlhausUploadPermitted = false;
	let esetUploadPermitted = environment.ESET_SAMPLE_SUBMISSION_ENABLED?.trim().toLowerCase() === "true";
	// Upload is opt-in per provider. No provider is enabled by default, and ANY.RUN is not a provider.
	for (const provider of (environment.EXFILTRATION_PUBLIC_UPLOAD_PROVIDERS ?? "").split(",").map((value) => value.trim()).filter(Boolean)) {
		if (provider === "urlhaus") {
			urlhausUploadPermitted = true;
			continue;
		}
		if (provider === "eset") {
			esetUploadPermitted = true;
			continue;
		}
		if (provider !== "malwarebazaar" && provider !== "virustotal" && provider !== "triage") {
			throw new Error("EXFILTRATION_PUBLIC_UPLOAD_PROVIDERS names an unknown provider.");
		}
		uploadPermitted.add(provider);
	}
	return {
		storeRoot,
		malwareBazaarAuthKey: environment.MALWAREBAZAAR_AUTH_KEY?.trim() || undefined,
		urlhausAuthKey: urlhausAuthKey(environment),
		virusTotalApiKey: virusTotalApiKey(environment),
		triageApiKey: triageApiKey(environment),
		uploadPermitted,
		urlhausUploadPermitted,
		esetUploadPermitted,
		retentionMs: sampleRetentionMs(environment.SAMPLE_RETENTION_DAYS),
	};
}

export type SampleInput = {
	bytes: Buffer;
	remoteName: string | undefined;
	/** Whether this sample may be uploaded to vetted malware corpora (MalwareBazaar). */
	corpusUploadAllowed?: boolean;
	/** Optional allowlisted extension hint (e.g. `sh` or `ps1`). */
	extensionHint?: string;
	/** Optional 32-char Chromium/Edge extension ID when known from a store URL or manifest. */
	extensionId?: string;
	deliveryMethod?: MalwareBazaarDeliveryMethod;
	tags?: readonly string[];
	comment?: string;
	references?: Record<string, string[]>;
};

type SampleDependencies = {
	lookups?: (sha256: string) => Promise<LookupResult[]>;
	submit?: SubmitFile;
	now?: () => Date;
};

/**
 * Hash, look up, upload when unknown, and keep one captured sample. It never
 * executes the file; the structural signature check reads only the
 * certificate table. Every provider is queried by hash first, and an upload
 * goes only to a provider the operator permitted.
 */
export async function investigateSample(
	sample: SampleInput,
	config: DownloadPipelineConfig,
	dependencies: SampleDependencies = {},
): Promise<InvestigationOutcome> {
	const derivedExtensionId = sample.extensionId ?? extensionIdFromCrx(sample.bytes);
	const isExtensionPackage = Boolean(derivedExtensionId)
		|| (sample.bytes.byteLength >= 4 && sample.bytes[0] === 0x50 && sample.bytes[1] === 0x4b && sample.bytes[2] === 0x03 && sample.bytes[3] === 0x04)
		|| (sample.bytes.byteLength >= 4 && sample.bytes.toString("latin1", 0, 4) === "Cr24");
	const lookups = dependencies.lookups ?? (async (sha256: string): Promise<LookupResult[]> => [
		await lookupMalwareBazaar({ sha256, authKey: config.malwareBazaarAuthKey }),
		await lookupVirusTotal({ sha256, apiKey: config.virusTotalApiKey }),
		await lookupTriage({ sha256, apiKey: config.triageApiKey }),
		...(isExtensionPackage ? [await lookupMalExt({ sha256, ...(derivedExtensionId ? { extensionId: derivedExtensionId } : {}) })] : []),
	]);
	const submit = dependencies.submit ?? (async (provider: VerdictProvider, upload: { bytes: Buffer; sha256: string; fileName: string }) => {
		if (provider === "virustotal") return uploadToVirusTotal({ bytes: upload.bytes, apiKey: config.virusTotalApiKey, fileName: upload.fileName });
		if (provider === "triage") return uploadToTriage({ bytes: upload.bytes, apiKey: config.triageApiKey, fileName: upload.fileName });
		if (provider === "malwarebazaar") {
			return uploadToMalwareBazaar({
				bytes: upload.bytes,
				sha256: upload.sha256,
				authKey: config.malwareBazaarAuthKey,
				fileName: upload.fileName,
				...(sample.deliveryMethod ? { deliveryMethod: sample.deliveryMethod } : {}),
				...(sample.tags ? { tags: sample.tags } : {}),
				...(sample.comment ? { comment: sample.comment } : {}),
				...(sample.references ? { references: sample.references } : {}),
			});
		}
		return { state: "not_attempted" as const, reason: "no upload transport for this provider" };
	});
	return investigateDownload(
		{
			bytes: sample.bytes,
			remoteName: sample.remoteName,
			signature: signatureStateOf(sample.bytes),
			...(sample.corpusUploadAllowed !== undefined ? { corpusUploadAllowed: sample.corpusUploadAllowed } : {}),
			...(sample.extensionHint ? { extensionHint: sample.extensionHint } : {}),
		},
		{
			storeRoot: config.storeRoot,
			now: dependencies.now ?? (() => new Date()),
			lookups,
			uploadPermitted: config.uploadPermitted,
			buildArchive: buildSampleArchive,
			submit,
		},
	);
}
