import { OperatorActionError } from "../abuse/approval/drafted_mail";
import { errorText } from "../util/error_text";
import { isOperatorAuthorization, operatorChallenge } from "./operator_auth";

const MAX_ID = 2n ** 63n - 1n;

/** Whether `value` is a row id: decimal digits within SQLite's signed 64-bit integers. */
export function isId(value: string): boolean {
	return /^\d{1,19}$/.test(value) && BigInt(value) <= MAX_ID;
}

export function parseId(value: string): bigint | undefined {
	return isId(value) ? BigInt(value) : undefined;
}

/**
 * Run an operator API handler: the login is checked again here (the proxy is
 * only the first gate), and a refused operator action becomes a 409 whose
 * message the page shows as it is.
 */
export async function operatorHandler(request: Request, handler: () => Promise<Response>): Promise<Response> {
	if (!isOperatorAuthorization(request.headers.get("authorization"))) return operatorChallenge();
	try {
		return await handler();
	} catch (error) {
		if (error instanceof OperatorActionError) {
			return Response.json({ error: error.message }, { status: 409 });
		}
		console.error("Operator action failed:", error);
		return Response.json({ error: errorText(error) }, { status: 500 });
	}
}

/** An item of an operator batch the action refused or failed on, with the reason the page shows. */
export type OperatorBatchFailure = { id: string; error: string };

/**
 * Run an operator action on each item of a batch, one after another. Each
 * item is taken whole or not at all and stands alone: a refused item (taken
 * already, its site down) neither undoes nor blocks the others. Answers 500
 * when an item failed for another reason than a refusal (a fault, not the
 * operator's to fix), else 200 with the refusals when any item was taken,
 * else 409; a failing answer carries the reason the page shows (the one
 * reason, or the first of several), and every answer each item's failure.
 */
export async function operatorBatch<T>(items: readonly T[], idOf: (item: T) => string, act: (item: T) => Promise<void>): Promise<Response> {
	const failures: OperatorBatchFailure[] = [];
	let faulted = false;
	for (const item of items) {
		try {
			await act(item);
		} catch (error) {
			if (!(error instanceof OperatorActionError)) {
				faulted = true;
				console.error("Operator action failed:", error);
			}
			failures.push({ id: idOf(item), error: errorText(error) });
		}
	}
	const done = items.length - failures.length;
	if (!faulted && (done > 0 || failures.length === 0)) return Response.json({ done, failures });
	const reasons = [...new Set(failures.map((failure) => failure.error))];
	const error = reasons.length === 1 ? reasons[0]! : `${reasons[0]} (and ${failures.length - 1} more failed)`;
	return Response.json({ error, done, failures }, { status: faulted ? 500 : 409 });
}

export function zipResponse(body: ReadableStream<Uint8Array>, filename: string): Response {
	return new Response(body, {
		headers: {
			"content-type": "application/zip",
			"content-disposition": `attachment; filename="${filename.replace(/[\r\n"\\]/g, "_")}"`,
			"cache-control": "private, no-store",
			"x-content-type-options": "nosniff",
		},
	});
}
