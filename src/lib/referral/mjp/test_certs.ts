import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { importRsaOaepPublicKeyFromCertPem, MJP_RSA_OAEP_ALGORITHM, pemToDer } from "./crypto";

/** Generates a real self-signed RSA-2048 X.509 PEM certificate + PKCS#8 private key for MJP crypto tests. */
export async function generateTestRsaCert(commonName: string): Promise<{
	certPem: string;
	privateKey: CryptoKey;
	publicKey: CryptoKey;
}> {
	const dir = mkdtempSync(join(tmpdir(), "mjp-cert-test-"));
	try {
		const keyPath = join(dir, "key.pem");
		const certPath = join(dir, "cert.pem");
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				keyPath,
				"-out",
				certPath,
				"-days",
				"1",
				"-subj",
				`/CN=${commonName}/C=DE`,
			],
			{ stdio: "pipe" },
		);
		const certPem = readFileSync(certPath, "utf8");
		const keyPem = readFileSync(keyPath, "utf8");
		const keyDer = pemToDer(keyPem);
		const privateKey = await crypto.subtle.importKey("pkcs8", Buffer.from(keyDer), MJP_RSA_OAEP_ALGORITHM, true, ["decrypt"]);
		const publicKey = await importRsaOaepPublicKeyFromCertPem(certPem);
		return { certPem, privateKey, publicKey };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
