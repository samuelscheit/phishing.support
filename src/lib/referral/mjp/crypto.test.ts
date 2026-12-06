import { describe, expect, test } from "bun:test";

import { extractRotatedCookies, MjpCredentialsError, parseMjpCredentials } from "./cookies";
import {
	aesDecrypt,
	aesEncrypt,
	buildXJustizNachrichtXml,
	decryptCompactJwe,
	encryptReaderMetadataJwe,
	fromBase64,
	generateSymmetricKey,
	importRawAesKey,
	pemToDer,
	sha256Base64,
	sha256Hex,
	writeEncryptedDataXml,
} from "./crypto";
import { generateTestRsaCert } from "./test_certs";

describe("MJP cookie & cURL parser", () => {
	test("parses multiline Chrome Copy-as-cURL with -H cookie and -H x-xsrf-token", () => {
		const curl = `curl 'https://api.mjp.justiz.de/api/v1/public/session/keep-alive' \\
  -X 'POST' \\
  -H 'accept: application/json' \\
  -H 'cookie: other=1; XSRF-TOKEN=11111111-2222-3333-4444-555555555555; JSESSIONID=ABCDEF1234567890' \\
  -H 'x-xsrf-token: 11111111-2222-3333-4444-555555555555'`;
		expect(parseMjpCredentials({ raw: curl })).toEqual({
			jsessionId: "ABCDEF1234567890",
			xsrfToken: "11111111-2222-3333-4444-555555555555",
		});
	});

	test("parses curl -b flag, raw Cookie header, and explicit fields", () => {
		expect(parseMjpCredentials({ raw: `curl -b "JSESSIONID=SESS_01; XSRF-TOKEN=TOK_01" https://api.mjp.justiz.de` })).toEqual({
			jsessionId: "SESS_01",
			xsrfToken: "TOK_01",
		});
		expect(parseMjpCredentials({ raw: "Cookie: JSESSIONID=SESS_02; XSRF-TOKEN=TOK_02" })).toEqual({
			jsessionId: "SESS_02",
			xsrfToken: "TOK_02",
		});
		expect(parseMjpCredentials({ jsessionId: "SESS_03", xsrfToken: "TOK_03" })).toEqual({
			jsessionId: "SESS_03",
			xsrfToken: "TOK_03",
		});
	});

	test("rejects missing tokens or header injection characters", () => {
		expect(() => parseMjpCredentials({ raw: "Cookie: JSESSIONID=ONLY_ONE" })).toThrow(MjpCredentialsError);
		expect(() => parseMjpCredentials({ jsessionId: "bad\r\nX-Injected: 1", xsrfToken: "valid-token" })).toThrow(MjpCredentialsError);
	});

	test("extracts rotated JSESSIONID and XSRF-TOKEN from Set-Cookie headers", () => {
		const headers = new Headers();
		headers.append("set-cookie", "JSESSIONID=NEW_SESS_99; Path=/; HttpOnly; Secure");
		headers.append("set-cookie", "XSRF-TOKEN=new-xsrf-token-99; Path=/; SameSite=None; Secure");
		expect(extractRotatedCookies(headers)).toEqual({
			jsessionId: "NEW_SESS_99",
			xsrfToken: "new-xsrf-token-99",
		});
	});
});

describe("MJP E2EE crypto & XJustiz round-trip (matching mjp-app.js)", () => {
	/** Replicates `Kf.readEncryptedData` + `Hf.readOsciContentContainer` from mjp-app.js. */
	async function decryptEncryptedDataXmlLikeMjpApp(xml: string, privateKey: CryptoKey, expectedCertPem: string) {
		const expectedCertHash = await sha256Hex(pemToDer(expectedCertPem));
		expect(xml).toContain(`Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"`);
		expect(xml).toContain(`xmlns:osci128="http://xoev.de/transport/osci12/8" Value="12"`);
		expect(xml).toContain(`Algorithm="http://www.w3.org/2009/xmlenc11#rsa-oaep"`);
		expect(xml).toContain(`Algorithm="http://www.w3.org/2009/xmlenc11#mgf1sha256"`);
		expect(xml).toContain(`Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"`);
		expect(xml).toContain(`URI="#reader0_cipher_${expectedCertHash}"`);

		const cipherValues = [...xml.matchAll(/<xenc:CipherValue>([^<]+)<\/xenc:CipherValue>/g)].map((m) => m[1]!.trim());
		expect(cipherValues).toHaveLength(2);
		const [encSymKeyB64, encContainerB64] = cipherValues as [string, string];

		// 1. RSA-OAEP-SHA256 unwrap symmetric key
		const rawAesKey = new Uint8Array(
			await crypto.subtle.decrypt({ name: "RSA-OAEP" }, privateKey, Buffer.from(fromBase64(encSymKeyB64))),
		);
		expect(rawAesKey.length).toBe(32);
		const aesKey = await importRawAesKey(rawAesKey);

		// 2. AES-256-GCM decrypt osci:ContentContainer (12-byte IV prefix)
		const containerBytes = await aesDecrypt(fromBase64(encContainerB64), aesKey, 12);
		const containerXml = new TextDecoder().decode(containerBytes);
		expect(containerXml).toContain(`<?xml version="1.0" encoding="UTF-8"?>`);
		expect(containerXml).toContain(`<osci:ContentContainer`);
		expect(containerXml).toContain(`Id="project_coco"`);

		// 3. Extract per-attachment key from <ds:MgmtData>
		const mgmtKeys = [...containerXml.matchAll(/<ds:MgmtData>([^<]+)<\/ds:MgmtData>/g)].map((m) => m[1]!);
		expect(mgmtKeys.length).toBeGreaterThan(0);
		const attachmentKey = await importRawAesKey(fromBase64(mgmtKeys[0]!));
		return { containerXml, attachmentKey };
	}

	test("round-trips EncryptedData XML, AES attachments, JWE readerEncMetadata, and xjustiz_nachricht.xml", async () => {
		const [sender, recipient] = await Promise.all([
			generateTestRsaCert("Samuel Scheit"),
			generateTestRsaCert("ZIT Frankfurt"),
		]);

		const symmetricKey = await generateSymmetricKey();
		const pdfBytes = new TextEncoder().encode("%PDF-1.7 Strafanzeige äöüß");
		const messageUuid = "123e4567-e89b-12d3-a456-426614174000";
		const pdfUuid = "223e4567-e89b-12d3-a456-426614174001";

		const xjustizXml = await buildXJustizNachrichtXml({
			messageUuid,
			senderSurname: "Scheit",
			recipientName: "Generalstaatsanwaltschaft Frankfurt am Main",
			recipientExternalId: "M1201S",
			aktenzeichenVerfahren: "neu",
			aktenzeichenAbs: "PS-987654",
			attachments: [{ uuid: pdfUuid, fileName: "01_Strafanzeige_987654.pdf", order: 1 }],
			resolvePartner: async (extId) => ({ kind: "gericht", code: extId }),
		});

		expect(xjustizXml).toContain(`xjustizVersion="3.6.2"`);
		expect(xjustizXml).toContain(`tns:nachricht.gds.uebermittlungSchriftgutobjekte.0005005`);
		expect(xjustizXml).toContain(`<tns:aktenzeichen.neu>true</tns:aktenzeichen.neu>`);
		expect(xjustizXml).toContain(`<tns:gericht listVersionID="3.7"><code>M1201S</code></tns:gericht>`);
		expect(xjustizXml).toContain(`<tns:dateiname>01_Strafanzeige_987654.pdf</tns:dateiname>`);
		expect(xjustizXml).toContain(`<tns:nameDesProdukts>Mein Justizpostfach</tns:nameDesProdukts>`);

		const xjustizBytes = new TextEncoder().encode(xjustizXml);
		const encPdf = await aesEncrypt(pdfBytes, symmetricKey);
		const encXjustiz = await aesEncrypt(xjustizBytes, symmetricKey);
		expect(encPdf.iv.length).toBe(12);
		expect(await sha256Base64(pdfBytes)).toBe(Buffer.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pdfBytes))).toString("base64"));

		const attachmentNames = ["xjustiz_nachricht.xml", "01_Strafanzeige_987654.pdf"];
		const senderXml = await writeEncryptedDataXml({
			attachments: attachmentNames,
			x509CertificatePem: sender.certPem,
			symmetricKey,
		});
		const readerXml = await writeEncryptedDataXml({
			attachments: attachmentNames,
			x509CertificatePem: recipient.certPem,
			symmetricKey,
		});

		// Recipient decrypts readerEncryption and recovers both attachments byte-for-byte
		const readerDecrypted = await decryptEncryptedDataXmlLikeMjpApp(readerXml, recipient.privateKey, recipient.certPem);
		expect(readerDecrypted.containerXml).toContain(`href="cid:xjustiz_nachricht.xml"`);
		expect(readerDecrypted.containerXml).toContain(`href="cid:01_Strafanzeige_987654.pdf"`);
		expect(await aesDecrypt(encPdf.combined, readerDecrypted.attachmentKey)).toEqual(pdfBytes);
		expect(await aesDecrypt(encXjustiz.combined, readerDecrypted.attachmentKey)).toEqual(xjustizBytes);

		// Sender decrypts senderEncryption and recovers both attachments byte-for-byte
		const senderDecrypted = await decryptEncryptedDataXmlLikeMjpApp(senderXml, sender.privateKey, sender.certPem);
		expect(await aesDecrypt(encPdf.combined, senderDecrypted.attachmentKey)).toEqual(pdfBytes);

		// Sender decrypts readerEncMetadata compact JWE (encrypted with sender's public key, matching mjp-app.js!)
		const recipientAccount = {
			safeId: "DE.Justiz.ZIT.1234",
			surname: "Generalstaatsanwaltschaft Frankfurt am Main",
			firstName: null,
			organization: "ZIT",
			city: "Frankfurt am Main",
			egvpRoles: ["Gericht"],
		};
		const jwe = await encryptReaderMetadataJwe(recipientAccount, sender.publicKey);
		const headerJson = JSON.parse(Buffer.from(jwe.split(".")[0]!, "base64url").toString("utf8"));
		expect(headerJson).toEqual({ alg: "RSA-OAEP-256", enc: "A256GCM" });
		const decryptedMeta = JSON.parse(await decryptCompactJwe(jwe, sender.privateKey));
		expect(decryptedMeta).toEqual(recipientAccount);
	});

	test("builds Nachtrag xjustiz_nachricht.xml with freitext Aktenzeichen and sonstige fallback", async () => {
		const xml = await buildXJustizNachrichtXml({
			messageUuid: "123e4567-e89b-12d3-a456-426614174099",
			senderSurname: "Scheit",
			recipientName: "ZCB Bamberg",
			aktenzeichenVerfahren: "401 UJs 12345/26",
			attachments: [{ uuid: "223e4567-e89b-12d3-a456-426614174099", fileName: "01_Nachtrag_42.pdf", order: 1 }],
			resolvePartner: async (_id, name) => ({ kind: "sonstige", label: name }),
		});
		expect(xml).toContain(`<tns:aktenzeichen.freitext>401 UJs 12345/26</tns:aktenzeichen.freitext>`);
		expect(xml).toContain(`<tns:sonstige>ZCB Bamberg</tns:sonstige>`);
		expect(xml).not.toContain(`aktenzeichen.neu`);
	});
});
