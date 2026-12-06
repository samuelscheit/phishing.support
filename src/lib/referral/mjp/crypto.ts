import { X509Certificate } from "node:crypto";

export const MJP_AES_ALGORITHM = { name: "AES-GCM", length: 256 } as const;
export const MJP_AES_IV_LENGTH = 12;
export const MJP_RSA_OAEP_ALGORITHM = { name: "RSA-OAEP", hash: "SHA-256" } as const;
export const MJP_JWE_PROTECTED_HEADER = { alg: "RSA-OAEP-256", enc: "A256GCM" } as const;

export const MJP_PRODUCT_INFO = {
	nameDesProdukts: "Mein Justizpostfach",
	herstellerDesProdukts: "Governikus GmbH & Co. KG",
	version: "2.8.0",
} as const;

const encoder = new TextEncoder();

export function toBase64(bytes: Uint8Array | ArrayBuffer): string {
	return Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes).toString("base64");
}

export function fromBase64(base64: string): Uint8Array {
	return new Uint8Array(Buffer.from(base64, "base64"));
}

export function toBase64Url(bytes: Uint8Array | ArrayBuffer): string {
	return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(base64url: string): Uint8Array {
	const padded = base64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (base64url.length % 4)) % 4);
	return fromBase64(padded);
}

/** Exact match to `cD.aes_generateKey(Pe)` in `mjp-app.js`: AES-256-GCM extractable key. */
export async function generateSymmetricKey(): Promise<CryptoKey> {
	return crypto.subtle.generateKey(MJP_AES_ALGORITHM, true, ["encrypt", "decrypt"]);
}

export async function exportRawKey(key: CryptoKey): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

export async function importRawAesKey(rawKey: Uint8Array): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", Buffer.from(rawKey), MJP_AES_ALGORITHM.name, true, ["encrypt", "decrypt"]);
}

/** Exact match to `ZE.aes_encrypt` + `new Blob([iv, data])` in `mjp-app.js`: 12-byte IV prepended to AES-GCM ciphertext+tag. */
export async function aesEncrypt(
	plaintext: Uint8Array,
	key: CryptoKey,
	ivOverride?: Uint8Array,
): Promise<{ iv: Uint8Array; data: Uint8Array; combined: Uint8Array }> {
	const iv = ivOverride ? new Uint8Array(ivOverride) : crypto.getRandomValues(new Uint8Array(MJP_AES_IV_LENGTH));
	const encrypted = new Uint8Array(
		await crypto.subtle.encrypt({ name: MJP_AES_ALGORITHM.name, iv: Buffer.from(iv) }, key, Buffer.from(plaintext)),
	);
	const combined = new Uint8Array(iv.length + encrypted.length);
	combined.set(iv, 0);
	combined.set(encrypted, iv.length);
	return { iv, data: encrypted, combined };
}

/** Decrypts `[iv || ciphertext+tag]` produced by `aesEncrypt` (used for verification & tests). */
export async function aesDecrypt(combined: Uint8Array, key: CryptoKey, ivLength = MJP_AES_IV_LENGTH): Promise<Uint8Array> {
	const iv = combined.subarray(0, ivLength);
	const ciphertext = combined.subarray(ivLength);
	const decrypted = await crypto.subtle.decrypt({ name: MJP_AES_ALGORITHM.name, iv: Buffer.from(iv) }, key, Buffer.from(ciphertext));
	return new Uint8Array(decrypted);
}

/** Exact match to `cD.sha256_digest_base64` (`Jo(data, "sha-256")`) for attachment `hashValue`. */
export async function sha256Base64(data: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", Buffer.from(data));
	return toBase64(digest);
}

/** Exact match to `cD.sha256_digest_hex` (`jo(data, "sha-256")`) for certificate DER hash (`#reader0_cipher_<hex>`). */
export async function sha256Hex(data: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", Buffer.from(data));
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

/** Converts a PEM-encoded X.509 certificate into DER bytes (`Fh` / `Vo.pki.pemToDer`). */
export function pemToDer(pem: string): Uint8Array {
	const base64 = pem
		.replace(/-----BEGIN [^-]+-----/g, "")
		.replace(/-----END [^-]+-----/g, "")
		.replace(/\s+/g, "");
	if (!base64) throw new Error("Empty or invalid X.509 PEM certificate.");
	return fromBase64(base64);
}

/** Extracts the SPKI RSA-OAEP (SHA-256) encryption public key from an X.509 PEM certificate. */
export async function importRsaOaepPublicKeyFromCertPem(certPem: string): Promise<CryptoKey> {
	const cert = new X509Certificate(certPem);
	const spkiDer = cert.publicKey.export({ type: "spki", format: "der" });
	return crypto.subtle.importKey("spki", Buffer.from(spkiDer), MJP_RSA_OAEP_ALGORITHM, true, ["encrypt"]);
}

export async function rsaOaepEncrypt(plaintext: Uint8Array, publicKey: CryptoKey): Promise<Uint8Array> {
	const ciphertext = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, publicKey, Buffer.from(plaintext));
	return new Uint8Array(ciphertext);
}

export function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/**
 * Exact match to `Hf.writeOsciContentContainer(attachments, rawKeyBytes)` in `mjp-app.js`.
 * Lists each attachment (including `xjustiz_nachricht.xml`) as `<osci:Content>` and
 * its corresponding `<xenc:EncryptedData>` holding the base64-encoded AES-256-GCM key.
 */
export function writeOsciContentContainer(attachmentNames: readonly string[], rawAesKeyBase64: string): string {
	const contentElements = attachmentNames
		.map((name) => {
			const escaped = escapeXml(name);
			return `<osci:Content Id="${escaped}" href="cid:${escaped}"/>`;
		})
		.join("");

	const encryptedElements = attachmentNames
		.map((name) => {
			const escaped = escapeXml(name);
			return (
				`<xenc:EncryptedData Id="Attachment${escaped}" MimeType="text/xml">` +
				`<xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm">` +
				`<osci128:IvLength xmlns:osci128="http://xoev.de/transport/osci12/8" Value="${MJP_AES_IV_LENGTH}"/>` +
				`</xenc:EncryptionMethod>` +
				`<ds:KeyInfo><ds:MgmtData>${escapeXml(rawAesKeyBase64)}</ds:MgmtData></ds:KeyInfo>` +
				`<xenc:CipherData><xenc:CipherReference URI="cid:${escaped}">` +
				`<xenc:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#base64"/></xenc:Transforms>` +
				`</xenc:CipherReference></xenc:CipherData>` +
				`</xenc:EncryptedData>`
			);
		})
		.join("");

	return (
		`<?xml version="1.0" encoding="UTF-8"?>` +
		`<osci:ContentContainer xmlns:osci="http://www.osci.de/2002/04/osci" ` +
		`xmlns:ds="http://www.w3.org/2000/09/xmldsig#" ` +
		`xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" ` +
		`xmlns:xenc="http://www.w3.org/2001/04/xmlenc#" ` +
		`xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
		`Id="project_coco">` +
		contentElements +
		encryptedElements +
		`</osci:ContentContainer>`
	);
}

/**
 * Exact match to `jf.writeEncryptedDataXml` in `mjp-app.js`:
 * - Serializes `osci:ContentContainer` with the raw AES key base64-encoded inside `<ds:MgmtData>`.
 * - Encrypts the UTF-8 XML with `symmetricKey` (AES-256-GCM, 12-byte IV prepended).
 * - Encrypts the raw `symmetricKey` bytes with the X.509 certificate's RSA-OAEP-SHA256 public key.
 * - Computes lowercase SHA-256 hex of the certificate DER for `#reader0_cipher_<certHash>`.
 * - Outputs `<xenc:EncryptedData Id="project_coco" MimeType="text/xml">...</xenc:EncryptedData>`.
 */
export async function writeEncryptedDataXml(params: {
	attachments: readonly string[];
	x509CertificatePem: string;
	x509CertificatePublicKey?: CryptoKey;
	symmetricKey: CryptoKey;
}): Promise<string> {
	const rawKey = await exportRawKey(params.symmetricKey);
	const rawKeyBase64 = toBase64(rawKey);
	const publicKey = params.x509CertificatePublicKey ?? (await importRsaOaepPublicKeyFromCertPem(params.x509CertificatePem));

	const containerXml = writeOsciContentContainer(params.attachments, rawKeyBase64);
	const encryptedContainer = await aesEncrypt(encoder.encode(containerXml), params.symmetricKey);
	const encryptedSymKey = await rsaOaepEncrypt(rawKey, publicKey);
	const certHash = await sha256Hex(pemToDer(params.x509CertificatePem));

	const contentBase64 = toBase64(encryptedContainer.combined);
	const encSymKeyBase64 = toBase64(encryptedSymKey);

	return [
		`<xenc:EncryptedData Id="project_coco" MimeType="text/xml">`,
		`  <xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm">`,
		`    <osci128:IvLength xmlns:osci128="http://xoev.de/transport/osci12/8" Value="${encryptedContainer.iv.length}"/>`,
		`  </xenc:EncryptionMethod>`,
		`  <ds:KeyInfo>`,
		`    <xenc:EncryptedKey>`,
		`      <xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#rsa-oaep">`,
		`        <xenc11:MGF xmlns:xenc11="http://www.w3.org/2009/xmlenc11#" Algorithm="http://www.w3.org/2009/xmlenc11#mgf1sha256"/>`,
		`        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>`,
		`      </xenc:EncryptionMethod>`,
		`      <ds:KeyInfo>`,
		`        <ds:RetrievalMethod Type="http://www.w3.org/2000/09/xmldsig#X509Data" URI="#reader0_cipher_${certHash}"/>`,
		`      </ds:KeyInfo>`,
		`      <xenc:CipherData>`,
		`        <xenc:CipherValue>${encSymKeyBase64}</xenc:CipherValue>`,
		`      </xenc:CipherData>`,
		`    </xenc:EncryptedKey>`,
		`  </ds:KeyInfo>`,
		`  <xenc:CipherData>`,
		`    <xenc:CipherValue>${contentBase64}</xenc:CipherValue>`,
		`  </xenc:CipherData>`,
		`</xenc:EncryptedData>`,
	].join("\n");
}

export type MjpSafeAccountMetadata = {
	safeId: string;
	surname?: string | null;
	firstName?: string | null;
	organization?: string | null;
	city?: string | null;
	egvpRoles?: string[] | null;
};

/**
 * Exact match to `hD.createEncryptedMetadata` + `cD.encryptJwe` (`KE` with `VE = { alg: "RSA-OAEP-256", enc: "A256GCM" }`):
 * Encrypts the recipient's SAFE business-card metadata using the **sender's** RSA-OAEP public key
 * as a standard RFC 7516 Compact JWE string (`protected.encrypted_key.iv.ciphertext.tag`).
 */
export async function encryptReaderMetadataJwe(
	recipientAccount: MjpSafeAccountMetadata,
	senderPublicKey: CryptoKey,
): Promise<string> {
	const payloadObj = {
		safeId: recipientAccount.safeId,
		surname: recipientAccount.surname,
		firstName: recipientAccount.firstName,
		organization: recipientAccount.organization,
		city: recipientAccount.city,
		egvpRoles: recipientAccount.egvpRoles,
	};
	const plaintext = encoder.encode(JSON.stringify(payloadObj));

	const protectedB64Url = toBase64Url(encoder.encode(JSON.stringify(MJP_JWE_PROTECTED_HEADER)));
	const aad = encoder.encode(protectedB64Url);

	// 256-bit Content Encryption Key (CEK) for A256GCM
	const cekRaw = crypto.getRandomValues(new Uint8Array(32));
	const cekKey = await importRawAesKey(cekRaw);
	const encryptedKey = await rsaOaepEncrypt(cekRaw, senderPublicKey);
	const iv = crypto.getRandomValues(new Uint8Array(12));

	const encryptedWithTag = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv: Buffer.from(iv), additionalData: Buffer.from(aad), tagLength: 128 },
			cekKey,
			Buffer.from(plaintext),
		),
	);
	const ciphertext = encryptedWithTag.subarray(0, encryptedWithTag.length - 16);
	const tag = encryptedWithTag.subarray(encryptedWithTag.length - 16);

	return [
		protectedB64Url,
		toBase64Url(encryptedKey),
		toBase64Url(iv),
		toBase64Url(ciphertext),
		toBase64Url(tag),
	].join(".");
}

/** Decrypts a compact JWE created by `encryptReaderMetadataJwe` (for round-trip tests). */
export async function decryptCompactJwe(jwe: string, privateKey: CryptoKey): Promise<string> {
	const parts = jwe.split(".");
	if (parts.length !== 5) throw new Error("Invalid compact JWE format.");
	const [protectedB64Url, encryptedKeyB64Url, ivB64Url, ciphertextB64Url, tagB64Url] = parts as [string, string, string, string, string];
	const encryptedKey = fromBase64Url(encryptedKeyB64Url);
	const cekRaw = new Uint8Array(await crypto.subtle.decrypt({ name: "RSA-OAEP" }, privateKey, Buffer.from(encryptedKey)));
	const cekKey = await importRawAesKey(cekRaw);
	const iv = fromBase64Url(ivB64Url);
	const ciphertext = fromBase64Url(ciphertextB64Url);
	const tag = fromBase64Url(tagB64Url);
	const combined = new Uint8Array(ciphertext.length + tag.length);
	combined.set(ciphertext, 0);
	combined.set(tag, ciphertext.length);
	const aad = encoder.encode(protectedB64Url);
	const plaintext = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: Buffer.from(iv), additionalData: Buffer.from(aad), tagLength: 128 },
		cekKey,
		Buffer.from(combined),
	);
	return new TextDecoder().decode(plaintext);
}

export type XJustizPartnerChoice =
	| { kind: "gericht"; code: string }
	| { kind: "finanzbehoerde"; code: string }
	| { kind: "polizeibehoerde"; code: string }
	| { kind: "rvTraeger"; code: string }
	| { kind: "sonstige"; label: string };

export type XJustizCodelistResolver = (externalId: string, fallbackName: string) => Promise<XJustizPartnerChoice>;

const codelistCache = new Map<string, Promise<Set<string> | null>>();

async function loadXoevCodelist(name: string): Promise<Set<string> | null> {
	const existing = codelistCache.get(name);
	if (existing) return existing;
	const pending = fetch(`https://mjp.justiz.de/xoev/${name}.json`, { signal: AbortSignal.timeout(5_000) })
		.then(async (res) => {
			if (!res.ok) return null;
			const json = (await res.json()) as unknown;
			const codes = new Set<string>();
			if (Array.isArray(json)) {
				for (const entry of json) {
					if (entry && typeof entry === "object" && typeof (entry as { value?: unknown }).value === "string") {
						codes.add((entry as { value: string }).value.toUpperCase());
					}
				}
			} else if (json && typeof json === "object" && "data" in json && typeof (json as { data?: unknown }).data === "object" && (json as { data: unknown }).data) {
				for (const key of Object.keys((json as { data: Record<string, unknown> }).data)) {
					codes.add(key.toUpperCase());
				}
			}
			return codes;
		})
		.catch(() => {
			codelistCache.delete(name);
			return null;
		});
	codelistCache.set(name, pending);
	return pending;
}

/**
 * Matches `aD`'s codelist resolution in `mjp-app.js`: checks `Gerichte`,
 * `Finanzbehoerden`, `Polizeibehoerden`, `RVTraeger` for `externalId`, falling
 * back cleanly to `{ kind: "sonstige", label: fallbackName }`.
 */
export async function resolveXJustizRecipientPartner(externalId: string | undefined, fallbackName: string): Promise<XJustizPartnerChoice> {
	const label = fallbackName.trim() || "nicht bekannt";
	if (!externalId?.trim()) return { kind: "sonstige", label };
	const code = externalId.trim();
	const upper = code.toUpperCase();
	const lists: ReadonlyArray<[string, Exclude<XJustizPartnerChoice["kind"], "sonstige">]> = [
		["Gerichte", "gericht"],
		["Finanzbehoerden", "finanzbehoerde"],
		["Polizeibehoerden", "polizeibehoerde"],
		["RVTraeger", "rvTraeger"],
	];
	for (const [listName, kind] of lists) {
		const codes = await loadXoevCodelist(listName);
		if (codes?.has(upper)) return { kind, code };
	}
	return { kind: "sonstige", label };
}

function renderPartnerXml(choice: XJustizPartnerChoice): string {
	switch (choice.kind) {
		case "gericht":
			return `<tns:gericht listVersionID="3.7"><code>${escapeXml(choice.code)}</code></tns:gericht>`;
		case "finanzbehoerde":
			return `<tns:finanzbehoerde listVersionID="1.0"><code>${escapeXml(choice.code)}</code></tns:finanzbehoerde>`;
		case "polizeibehoerde":
			return `<tns:polizeibehoerde listVersionID="1.13"><code>${escapeXml(choice.code)}</code></tns:polizeibehoerde>`;
		case "rvTraeger":
			return `<tns:rvTraeger listVersionID="2.0"><code>${escapeXml(choice.code)}</code></tns:rvTraeger>`;
		case "sonstige":
			return `<tns:sonstige>${escapeXml(choice.label)}</tns:sonstige>`;
	}
}

export type XJustizDocumentRef = {
	uuid: string;
	fileName: string;
	order: number;
};

export type BuildXJustizParams = {
	messageUuid: string;
	senderSurname: string;
	recipientName: string;
	recipientExternalId?: string;
	/** File number at the authority, or `"neu"` for a new Strafanzeige (or `"unbekannt"`). */
	aktenzeichenVerfahren: string;
	/** Optional sender-side reference (e.g. `PS-<campaignId>`). */
	aktenzeichenAbs?: string;
	eilig?: boolean;
	attachments: readonly XJustizDocumentRef[];
	createdAt?: Date;
	resolvePartner?: XJustizCodelistResolver;
};

const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const XJUSTIZ_FILENAME_REGEX = /^[a-zA-Z0-9öäüßÖÄÜ_-]+(\.[a-zA-Z0-9öäüßÖÄÜ_-]+)*$/;

/**
 * Exact match to `aD` / `Dy` / `fy` / `Fy` in `mjp-app.js`: builds an XJustiz 3.6.2
 * `tns:nachricht.gds.uebermittlungSchriftgutobjekte.0005005` XML document for `xjustiz_nachricht.xml`.
 */
export async function buildXJustizNachrichtXml(params: BuildXJustizParams): Promise<string> {
	if (!UUID_REGEX.test(params.messageUuid)) {
		throw new Error(`Invalid XJustiz messageUuid: ${params.messageUuid}`);
	}
	const az = params.aktenzeichenVerfahren.trim() || "neu";
	const empfaengerAktenzeichenXml = az.toLowerCase().includes("neu")
		? `<tns:aktenzeichen.neu>true</tns:aktenzeichen.neu>`
		: az.toLowerCase().includes("unbekannt")
			? `<tns:aktenzeichen.unbekannt>true</tns:aktenzeichen.unbekannt>`
			: `<tns:aktenzeichen.freitext>${escapeXml(az)}</tns:aktenzeichen.freitext>`;

	const partner = params.resolvePartner
		? await params.resolvePartner(params.recipientExternalId ?? "", params.recipientName)
		: await resolveXJustizRecipientPartner(params.recipientExternalId, params.recipientName);
	const partnerXml = renderPartnerXml(partner);

	const createdAt = (params.createdAt ?? new Date()).toISOString();
	const senderAktenzeichenLine = params.aktenzeichenAbs?.trim()
		? `      <tns:aktenzeichen>${escapeXml(params.aktenzeichenAbs.trim())}</tns:aktenzeichen>\n`
		: "";
	const priorityXml = params.eilig
		? `    <tns:sendungsprioritaet listVersionID="1.1">\n      <code>001</code>\n    </tns:sendungsprioritaet>\n`
		: "";

	const docs = params.attachments.filter((att) => att.fileName !== "xjustiz_nachricht.xml");
	for (const doc of docs) {
		if (doc.fileName.length > 90 || !XJUSTIZ_FILENAME_REGEX.test(doc.fileName)) {
			throw new Error(`Invalid XJustiz attachment filename: ${doc.fileName}`);
		}
	}

	const documentsXml = docs
		.map(
			(doc) =>
				`    <tns:dokument>\n` +
				`      <tns:identifikation>\n` +
				`        <tns:id>${escapeXml(doc.uuid)}</tns:id>\n` +
				`        <tns:nummerImUebergeordnetenContainer>${escapeXml(String(doc.order))}</tns:nummerImUebergeordnetenContainer>\n` +
				`      </tns:identifikation>\n` +
				`      <tns:xjustiz.fachspezifischeDaten>\n` +
				`        <tns:dokumentklasse listVersionID="1.3">\n` +
				`          <code>001</code>\n` +
				`        </tns:dokumentklasse>\n` +
				`        <tns:anzeigename>${escapeXml(doc.fileName)}</tns:anzeigename>\n` +
				`        <tns:datei>\n` +
				`          <tns:dateiname>${escapeXml(doc.fileName)}</tns:dateiname>\n` +
				`          <tns:bestandteil>\n` +
				`            <code>001</code>\n` +
				`          </tns:bestandteil>\n` +
				`        </tns:datei>\n` +
				`      </tns:xjustiz.fachspezifischeDaten>\n` +
				`    </tns:dokument>`,
		)
		.join("\n");

	return (
		`<tns:nachricht.gds.uebermittlungSchriftgutobjekte.0005005 ` +
		`xmlns:tns="http://www.xjustiz.de" ` +
		`xmlns:xoev-code="http://xoev.de/schemata/code/1_0" ` +
		`xmlns:xoev-lc="http://xoev.de/latinchars/1_1/datatypes" ` +
		`xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
		`xsi:schemaLocation="http://www.xjustiz.de xjustiz_0005_nachrichten_3_2.xsd">\n` +
		`  <tns:nachrichtenkopf xjustizVersion="3.6.2">\n` +
		`    <tns:erstellungszeitpunkt>${escapeXml(createdAt)}</tns:erstellungszeitpunkt>\n` +
		`    <tns:absender>\n` +
		`      <tns:informationen>\n` +
		`        <tns:auswahl_kommunikationspartner>\n` +
		`          <tns:sonstige>${escapeXml(params.senderSurname.trim() || "unbekannt")}</tns:sonstige>\n` +
		`        </tns:auswahl_kommunikationspartner>\n` +
		`      </tns:informationen>\n` +
		senderAktenzeichenLine +
		`      <tns:eigeneNachrichtenID>${escapeXml(params.messageUuid)}</tns:eigeneNachrichtenID>\n` +
		`    </tns:absender>\n` +
		`    <tns:empfaenger>\n` +
		`      <tns:informationen>\n` +
		`        <tns:auswahl_kommunikationspartner>\n` +
		`          ${partnerXml}\n` +
		`        </tns:auswahl_kommunikationspartner>\n` +
		`      </tns:informationen>\n` +
		`      <tns:auswahl_aktenzeichen>\n` +
		`        ${empfaengerAktenzeichenXml}\n` +
		`      </tns:auswahl_aktenzeichen>\n` +
		`    </tns:empfaenger>\n` +
		`    <tns:herstellerinformation>\n` +
		`      <tns:nameDesProdukts>${escapeXml(MJP_PRODUCT_INFO.nameDesProdukts)}</tns:nameDesProdukts>\n` +
		`      <tns:herstellerDesProdukts>${escapeXml(MJP_PRODUCT_INFO.herstellerDesProdukts)}</tns:herstellerDesProdukts>\n` +
		`      <tns:version>${escapeXml(MJP_PRODUCT_INFO.version)}</tns:version>\n` +
		`    </tns:herstellerinformation>\n` +
		priorityXml +
		`  </tns:nachrichtenkopf>\n` +
		`  <tns:grunddaten>\n` +
		`    <tns:verfahrensdaten>\n` +
		`      <tns:instanzdaten>\n` +
		`        <tns:sachgebiet listVersionID="2.3">\n` +
		`          <code>034</code>\n` +
		`        </tns:sachgebiet>\n` +
		`        <tns:auswahl_instanzbehoerde>\n` +
		`          ${partnerXml}\n` +
		`        </tns:auswahl_instanzbehoerde>\n` +
		`        <tns:aktenzeichen>\n` +
		`          <tns:auswahl_aktenzeichen>\n` +
		`            <tns:aktenzeichen.freitext>${escapeXml(az)}</tns:aktenzeichen.freitext>\n` +
		`          </tns:auswahl_aktenzeichen>\n` +
		`        </tns:aktenzeichen>\n` +
		`      </tns:instanzdaten>\n` +
		`    </tns:verfahrensdaten>\n` +
		`  </tns:grunddaten>\n` +
		`  <tns:schriftgutobjekte>\n` +
		`${documentsXml}\n` +
		`  </tns:schriftgutobjekte>\n` +
		`</tns:nachricht.gds.uebermittlungSchriftgutobjekte.0005005>`
	);
}
