import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import tls from "node:tls";
import type { AddressInfo } from "node:net";

import { presentedCertificate, trustedCertificateNames } from "./sweep";

/**
 * A self-signed certificate naming dialogpay.com and dialogpay.net, as a
 * kit could make for itself: it can name anything, so it must never count
 * as the brand's.
 */
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgvwzz6mo1M430XD5j
CUBm5hquz9USDMwmiLedUzNDUiahRANCAARso1wW7oociz6uIZWYayVGcqsln2fN
P8rld8HJ4gVml36XVMBt0akwC24Y5EIfmBJ8t0Gb4U7rABIRF2VUIAHO
-----END PRIVATE KEY-----`;
const CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBjzCCATWgAwIBAgIUciSW5PLG+1QqmY7ZiyQ5g4ibWVEwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNZGlhbG9ncGF5LmNvbTAgFw0yNjExMzAwODM1MTdaGA8yMTI2
MTEwNjA4MzUxN1owGDEWMBQGA1UEAwwNZGlhbG9ncGF5LmNvbTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABGyjXBbuihyLPq4hlZhrJUZyqyWfZ80/yuV3wcniBWaX
fpdUwG3RqTALbhjkQh+YEny3QZvhTusAEhEXZVQgAc6jWzBZMB0GA1UdDgQWBBTz
q+XmjXWpLXqUfzIzi5QfFu4XxzAPBgNVHRMBAf8EBTADAQH/MCcGA1UdEQQgMB6C
DWRpYWxvZ3BheS5jb22CDWRpYWxvZ3BheS5uZXQwCgYIKoZIzj0EAwIDSAAwRQIh
ALglIDRcdA22yJ+u7o3c3ua0TGV+7IyqM+n6g0wcNjK9AiBmsYNOOzAN0HZuDo0B
cC2sqZe57roUQ7DWPuAok6n1Ng==
-----END CERTIFICATE-----`;

let server: tls.Server;
let port: number;

beforeAll(async () => {
	server = tls.createServer({ key: KEY, cert: CERTIFICATE }, (socket) => socket.end());
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
});

afterAll(() => {
	server.close();
});

describe("a certificate counts only when a public authority issued it", () => {
	test("a self-signed certificate naming the brand's domains is no one's word, with or without a server name", async () => {
		expect(await trustedCertificateNames("127.0.0.1", "dialogpay.net", 2_000, { port })).toBeUndefined();
		expect(await trustedCertificateNames("127.0.0.1", undefined, 2_000, { port })).toBeUndefined();
		// The same handshake completes and shows those names: the certificate is refused for its issuer, not for a failed connection.
		expect((await presentedCertificate("127.0.0.1", "dialogpay.net", 2_000, { port }))?.names).toEqual(["dialogpay.com", "dialogpay.net"]);
	});

	test("a cancelled probe ends at once", async () => {
		const started = Date.now();
		expect(await presentedCertificate("127.0.0.1", "dialogpay.net", 2_000, { port, signal: AbortSignal.abort() })).toBeUndefined();
		const pending = presentedCertificate("127.0.0.1", "dialogpay.net", 2_000, { port: 9, signal: AbortSignal.timeout(20) });
		expect(await pending).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	test("an address that does not answer is nothing known", async () => {
		const closed = tls.createServer({ key: KEY, cert: CERTIFICATE });
		await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
		const unused = (closed.address() as AddressInfo).port;
		closed.close();
		expect(await trustedCertificateNames("127.0.0.1", "dialogpay.net", 2_000, { port: unused })).toBeUndefined();
	});
});
