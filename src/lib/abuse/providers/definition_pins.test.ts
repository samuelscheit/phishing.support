import { expect, test } from "bun:test";

import { GENERIC_PROVIDER_FORM_ADAPTER } from "./generic_form";
import { listProviderSubmissionProviders } from "./submission_registry_default";

/**
 * A changed definition literal changes its hash and sends every queued route
 * of that provider to needs_human. Update a pin here only together with a
 * deliberate version bump of that provider's definition.
 */
const PINS: Record<string, string[]> = {
	cloudflare: ["2026-10-23.1", "41d1dde22e001f91f654927933bf6065055e7d5774d6b3b63c904b0d9072f47a"],
	tencent: ["2026-11-22.1", "0f485f523b3d98b18b978544b102de8c09e4ccba7f41e58c48d1f9a66d4c86b5"],
	alibaba_cloud: ["2026-11-20.1", "fadb0b6084ef6d0149ee261bd5dafb63432418189441d5e26d400615a9ccc77e"],
	aws_trust_safety: ["2026-11-22.1", "b0482ac8e0ef6c2334532277b8539c085a4dd804ea1e0153fd63a387dfdcb55d"],
	microsoft_msrc: ["2026-11-20.2", "30ebeaf8ab3f9eeae88192f4a6ae24c81ef47f176c65bca1faeb73c575834c14"],
	namesilo: ["2026-11-22.1", "7365c13c8815295462e94285310c395a9ef9ea12dda224e1a07febbf84856564"],
	eranet: ["2026-11-07.1", "e1c85b4278faf4928328b12f7102d522ea94b53764a840a898ac0e487ceed8cc"],
	gname: ["2026-12-31.1", "2fbe8e625c7eaf24768b99a9ea47ef33252000170035c68341255878957b870a"],
	inwx: ["2026-12-14.1", "8a3e3b83afe4b70b21659e788f647afca30af1139243ed611c1c19e5a5d31f3f"],
	juming: ["2026-12-06.1", "87b525cd7757b8c4c29bb00815eae883bcdda392fbaa0b16fab55c61091bfbc6"],
	google_cloud: ["2026-12-03.1", "1fd629eb58773abfcd987e9fdbc56f7fa568424e15e7cf2914d87cadd02b74bf"],
	netcraft: ["2026-12-11.1", "4f4a50b3f90e337585c9b95cb2c763e616957494ff2e43c9ffc6f76187b0dc2b"],
	netcraft_mail: ["2026-10-26.1", "6447fbe9cc2f7877c48380ec1a89bf0d711d1d7abe786e9096c9586452ec10aa"],
	apwg_report_mail: ["2026-12-06.1", "eb4524492472e5448255dbfd82c2334467e8c816440269491d485e1d93bd2605"],
	spamhaus: ["2026-12-06.1", "edf29346b24b1a6dcae60258de3f7ab07a89dd884a3760ff1944e4fb43b80c9f"],
	discord_webhook: ["2026-11-14.1", "483391dba93ac6a9308cde188ceb77ce7a8f55e121ad1eaab9de0e13f625e44e"],
	discord_dsa: ["2026-11-14.1", "f35e9e621d5064786b95b2a78917e008294b005aa71b894c8ddd1b1d2d9451e9"],
	x_dsa: ["2026-12-11.1", "30f322d760c9cd80c9c95f6187883337c311cf820195aa7728ed77291b3c7a2e"],
	tucows_bullwark: ["2026-11-22.1", "0a4523c6dfcaec37cde415d7fbdabb0423d2dbdaaf34e084a1b3d2b2230ab6c8"],
	publicdomainregistry: ["2026-11-21.1", "0f1b88601b1e98d8774498ba88dc8d7c1f9c7c125b80c91e39e7ed2947929762"],
	newfold: ["2026-11-22.1", "2776adb5e66f34c0eeeefaa45c187e04d662f5feff72908c0f3033480132f0dd"],
	godaddy: ["2026-11-21.1", "195cf22a168ba2b73c147fb1468fdc9e622ea09e0b5046c1ae333f988f98901f"],
	name_com: ["2026-12-06.1", "2c9fe1876f34835c67b9f16d2d66bf20a26fe6d69e99940d21ea3df0cba6cb3d"],
	tonic: ["2026-12-31.1", "5e04a3af5552d5cdc96a03db71c51b1531b1a854ea52e92bba40cb868e9842c3"],
	porkbun: ["2026-12-31.1", "640f173ec84ef8605f163a33dbe4d84ec6cf5bcd8455bbb85b607a02cb9a7911"],
	dynadot: ["2026-12-11.1", "02e5a66599b2550dfd910f9d2046dbc56be86f1b4766300428c6fec06baa05bd"],
	globaldomaingroup: ["2026-12-10.1", "5fb0731a6a5471907f09c030b756b39394a9504e41ba189fa3dc5fe89c46558e"],
	digitalocean: ["2026-11-22.1", "9a6126f037cc07fe983d64f106c3c4efdf757a3cb82281fc43c1366126fbcc83"],
	squarespace: ["2026-12-04.1", "cc5e89ed1b91088533947eac4985544d9421d94b4987b30700e27c792c9f6093"],
	banxa: ["2026-12-10.1", "dab78dae7d6abadd2be320db16459ddc0841289c681ab5543476dc9a08be806d"],
};

test("every provider definition keeps its pinned version and content hash", () => {
	const actual = Object.fromEntries(listProviderSubmissionProviders().map(({ definition }) => [definition.key, [definition.version, definition.contentHash]]));
	expect(actual).toEqual(PINS);
});

test("the generic form adapter keeps its pinned hash", () => {
	expect([GENERIC_PROVIDER_FORM_ADAPTER.version, GENERIC_PROVIDER_FORM_ADAPTER.contentHash]).toEqual(["2026-11-23.1", "fd60afcb3fe42b4b37072d4e8f3e0a687916d3214966ae9e52363eb8b8c3748c"]);
});
