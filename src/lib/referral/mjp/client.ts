import type { FetchLike } from "../../http/fetch";
import { extractRotatedCookies, type MjpCredentials } from "./cookies";

export const MJP_API_BASE_URL = "https://api.mjp.justiz.de/api/v1/public";
export const MJP_ORIGIN = "https://mjp.justiz.de";
export const MJP_REFERER = "https://mjp.justiz.de/";

export class MjpApiError extends Error {
	readonly status: number;
	readonly path: string;
	readonly body: unknown;

	constructor(message: string, status: number, path: string, body?: unknown) {
		super(message);
		this.name = "MjpApiError";
		this.status = status;
		this.path = path;
		this.body = body;
	}

	get isAuthError(): boolean {
		return this.status === 401 || this.status === 403;
	}
}

export type MjpKeepAliveResponse = {
	inactivityTimeout: number;
	absoluteTimeout: number;
};

export type MjpBaseUserInfo = {
	firstName?: string;
	middleName?: string;
	lastName?: string;
	hasAccount?: boolean;
};

export type MjpExtendedUserInfo = {
	safeId?: string;
	firstName?: string;
	lastName?: string;
	organization?: string;
	alternativeOrganization?: string;
	[key: string]: unknown;
};

export type MjpSafeAccount = {
	safeId: string;
	surname?: string;
	firstName?: string;
	organization?: string;
	alternativeOrganization?: string;
	city?: string;
	postalCode?: string;
	streetName?: string;
	houseNumber?: string;
	federalState?: string;
	country?: string;
	egvpRoles?: string[];
	externalId?: string;
};

export type MjpSafeSearchAttributes = {
	surname?: string;
	firstName?: string;
	organization?: string;
	alternativeOrganization?: string;
	streetName?: string;
	houseNumber?: string;
	postalCode?: string;
	city?: string;
	federalState?: string;
	country?: string;
	safeId?: string;
};

export type MjpSafeSearchResponse = {
	results: MjpSafeAccount[];
	listState?: "OK" | "MORE_RESULTS_AVAILABLE" | "INCOMPLETE" | string;
};

export type MjpSafeAccountLookupResponse = {
	safeAccount: MjpSafeAccount;
	readerCertificate: string;
};

export type MjpMyCertificateResponse = {
	readerCertificate: string;
	safeAccount?: MjpSafeAccount;
};

export type MjpOutgoingAttachmentUpload = {
	attachmentUuid: string;
	fileName: string;
	hashAlgorithm: "SHA256";
	hashValue: string;
	encryptedFileData: Uint8Array;
};

export type MjpOutgoingMessagePayload = {
	messageUuid: string;
	readerSafeId: string;
	attachments: string[];
	senderEncryption: string;
	readerEncryption: string;
	readerEncMetadata: string;
};

export type MjpOutgoingMessageSummary = {
	messageUuid: string;
	ozgppCreationTime?: number | string;
	sentStatus?: "SENDING" | "SENT" | "FAILED" | string;
	readerEncMetadata?: string;
	[key: string]: unknown;
};

export type MjpOutgoingMessageDetail = MjpOutgoingMessageSummary & {
	vhnSignatureCheck?: "VALID" | "INVALID" | "UNKNOWN" | string;
	deliveryTimestamp?: number | string;
	sentTimestamp?: number | string;
	[key: string]: unknown;
};

export type MjpIncomingMessageSummary = {
	messageUuid: string;
	ozgppCreationTime?: number | string;
	read?: boolean;
	senderEncMetadata?: string;
	[key: string]: unknown;
};

export type MjpMessageListResponse<T> = {
	eboMessages: T[];
	total: number;
};

export type MjpClientOptions = {
	credentials: MjpCredentials;
	baseUrl?: string;
	fetch?: FetchLike;
	timeoutMs?: number;
	onCookieRotated?: (updated: MjpCredentials) => void | Promise<void>;
};

const DEFAULT_TIMEOUT_MS = 30_000;

export class MjpApiClient {
	private credentials: MjpCredentials;
	private readonly baseUrl: string;
	private readonly fetchImpl: FetchLike;
	private readonly timeoutMs: number;
	private readonly onCookieRotated?: (updated: MjpCredentials) => void | Promise<void>;

	constructor(options: MjpClientOptions) {
		this.credentials = { ...options.credentials };
		this.baseUrl = (options.baseUrl ?? MJP_API_BASE_URL).replace(/\/+$/, "");
		this.fetchImpl = options.fetch ?? fetch;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.onCookieRotated = options.onCookieRotated;
	}

	get currentCredentials(): MjpCredentials {
		return { ...this.credentials };
	}

	private buildHeaders(extra?: Record<string, string>): Headers {
		const headers = new Headers({
			Accept: "application/json",
			Origin: MJP_ORIGIN,
			Referer: MJP_REFERER,
			Cookie: `XSRF-TOKEN=${this.credentials.xsrfToken}; JSESSIONID=${this.credentials.jsessionId}`,
			"x-xsrf-token": this.credentials.xsrfToken,
			...extra,
		});
		return headers;
	}

	private async request<T>(method: "GET" | "POST" | "DELETE", path: string, options: { body?: unknown; formData?: FormData; query?: Record<string, string | number | boolean | undefined> } = {}): Promise<T> {
		let url = `${this.baseUrl}${path}`;
		if (options.query) {
			const params = new URLSearchParams();
			for (const [key, value] of Object.entries(options.query)) {
				if (value !== undefined) params.append(key, String(value));
			}
			const qs = params.toString();
			if (qs) url += `?${qs}`;
		}

		const headers = this.buildHeaders(options.body !== undefined ? { "Content-Type": "application/json" } : undefined);
		const response = await this.fetchImpl(url, {
			method,
			headers,
			body: options.formData ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
			signal: AbortSignal.timeout(this.timeoutMs),
		});

		const rotated = extractRotatedCookies(response.headers);
		if (rotated.jsessionId || rotated.xsrfToken) {
			const next: MjpCredentials = {
				jsessionId: rotated.jsessionId ?? this.credentials.jsessionId,
				xsrfToken: rotated.xsrfToken ?? this.credentials.xsrfToken,
			};
			if (next.jsessionId !== this.credentials.jsessionId || next.xsrfToken !== this.credentials.xsrfToken) {
				this.credentials = next;
				await this.onCookieRotated?.(next);
			}
		}

		let parsed: unknown = undefined;
		if (response.status !== 204) {
			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			try {
				parsed = contentType.includes("application/json") ? await response.json() : await response.text();
			} catch {
				parsed = undefined;
			}
		}

		if (!response.ok) {
			const detail =
				typeof parsed === "object" && parsed !== null && "message" in parsed && typeof (parsed as { message?: unknown }).message === "string"
					? (parsed as { message: string }).message
					: typeof parsed === "string" && parsed.trim()
						? parsed.trim().slice(0, 300)
						: response.statusText || `HTTP ${response.status}`;
			throw new MjpApiError(`MJP API ${method} ${path} failed (${response.status}): ${detail}`, response.status, path, parsed);
		}

		return parsed as T;
	}

	keepAlive(): Promise<MjpKeepAliveResponse> {
		return this.request<MjpKeepAliveResponse>("POST", "/session/keep-alive");
	}

	getBaseUserInfo(): Promise<MjpBaseUserInfo> {
		return this.request<MjpBaseUserInfo>("GET", "/user/baseInfo");
	}

	getExtendedUserInfo(): Promise<MjpExtendedUserInfo> {
		return this.request<MjpExtendedUserInfo>("GET", "/user/extendedInfo");
	}

	searchSafeAccounts(searchAttributes: MjpSafeSearchAttributes, maxResults = 100): Promise<MjpSafeSearchResponse> {
		const cleaned: Record<string, string> = {};
		for (const [key, value] of Object.entries(searchAttributes)) {
			if (typeof value === "string" && value.trim()) cleaned[key] = value.trim();
		}
		return this.request<MjpSafeSearchResponse>("POST", "/safe/accounts", {
			body: { maxResults, searchAttributes: cleaned },
		});
	}

	lookupSafeAccount(safeId: string): Promise<MjpSafeAccountLookupResponse> {
		return this.request<MjpSafeAccountLookupResponse>("POST", "/safe/account", {
			body: { safeId },
		});
	}

	selfLookupMyCertificate(): Promise<MjpMyCertificateResponse> {
		return this.request<MjpMyCertificateResponse>("POST", "/safe/mycertificate");
	}

	uploadOutgoingAttachment(attachment: MjpOutgoingAttachmentUpload): Promise<unknown> {
		const formData = new FormData();
		formData.append("attachmentUuid", attachment.attachmentUuid);
		formData.append("fileName", attachment.fileName);
		formData.append("hashAlgorithm", attachment.hashAlgorithm);
		formData.append("hashValue", attachment.hashValue);
		formData.append(
			"encryptedFileData",
			new Blob([Buffer.from(attachment.encryptedFileData)], { type: "application/octet-stream" }),
			attachment.fileName,
		);
		return this.request<unknown>("POST", "/messages/ebo/outgoing/attachment", { formData });
	}

	sendOutgoingMessage(payload: MjpOutgoingMessagePayload): Promise<unknown> {
		return this.request<unknown>("POST", "/messages/ebo/outgoing/message", { body: payload });
	}

	listOutgoingMessages(page = 0, itemsPerPage = 20): Promise<MjpMessageListResponse<MjpOutgoingMessageSummary>> {
		return this.request<MjpMessageListResponse<MjpOutgoingMessageSummary>>("GET", "/messages/ebo/outgoing", {
			query: { page, itemsPerPage, ascending: false, sortBy: "ozgppCreationTime" },
		});
	}

	getOutgoingMessageDetail(messageUuid: string): Promise<MjpOutgoingMessageDetail> {
		return this.request<MjpOutgoingMessageDetail>("GET", `/messages/ebo/outgoing/message/${encodeURIComponent(messageUuid)}`);
	}

	listIncomingMessages(page = 0, itemsPerPage = 20): Promise<MjpMessageListResponse<MjpIncomingMessageSummary>> {
		return this.request<MjpMessageListResponse<MjpIncomingMessageSummary>>("GET", "/messages/ebo/incoming", {
			query: { page, itemsPerPage, ascending: false, sortBy: "ozgppCreationTime" },
		});
	}
}
