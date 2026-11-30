/**
 * Send an operator-written follow-up on an existing abuse route and record it
 * on the case (`sendOperatorFollowUp`): through the route's own channel, its
 * report's mail thread or the provider's channel by its receipt (Cloudflare's
 * abusereply@, Netcraft's "Report an issue", Eranet's supplement form).
 *
 * Run inside the app container, the request as JSON on stdin:
 *   docker exec -i -w /app <container> bun scripts/route_follow_up.ts [--dry-run] < request.json
 *
 * Request: { routeId, summary, body, subject?, decisionState?, attachments?: [{ filename, mimeType, contentBase64 }] }
 * - `summary`: one or two sentences for the case page.
 * - `subject`: the subject on a provider's own channel (a mail route answers in its thread).
 * - `decisionState`: the provider decision it answers (e.g. `no threats`); one answer per route and decision.
 */
import { sendOperatorFollowUp } from "../src/lib/abuse/followup/route_notice";

type Request = {
	routeId: string;
	summary: string;
	body: string;
	subject?: string;
	decisionState?: string;
	attachments?: Array<{ filename: string; mimeType: string; contentBase64: string }>;
};

const request = JSON.parse(await Bun.stdin.text()) as Request;
const outcome = await sendOperatorFollowUp({
	routeId: BigInt(request.routeId),
	summary: request.summary,
	body: request.body,
	...(request.subject ? { subject: request.subject } : {}),
	...(request.decisionState ? { decisionState: request.decisionState } : {}),
	attachments: (request.attachments ?? []).map(({ filename, mimeType, contentBase64 }) => ({ filename, mimeType, content: Buffer.from(contentBase64, "base64") })),
	dryRun: process.argv.includes("--dry-run"),
});
console.log(JSON.stringify({ routeId: request.routeId, ...outcome }, null, 2));
if (outcome.status === "no_channel" || outcome.status === "already_sent" || outcome.status === "in_flight") process.exitCode = 1;
