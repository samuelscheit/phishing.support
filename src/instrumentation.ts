import type { Instrumentation } from "next";

/**
 * Before the first request: the WebSocket server next-ws upgrades into
 * (`UPGRADE` of a route), with a cap on what a client may send at once. The
 * same in `next dev` and the custom server.
 */
export async function register() {
	if (process.env.NEXT_RUNTIME !== "nodejs") return;
	const [{ setWebSocketServer }, { WebSocketServer }, { MAX_CLIENT_MESSAGE }] = await Promise.all([import("next-ws/server"), import("ws"), import("./lib/site_visit/live_protocol")]);
	setWebSocketServer(new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE }));
}

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
	if (process.env.NEXT_RUNTIME !== "nodejs") return;
	const { reportProductionError } = await import("./lib/monitoring");
	const digest = typeof error === "object" && error !== null && "digest" in error
		? String((error as { digest?: unknown }).digest ?? "")
		: undefined;
	await reportProductionError({
		source: "server",
		category: "http_request",
		error,
		routePath: context.routePath,
		context: {
			method: request.method,
			path: request.path,
			routerKind: context.routerKind,
			routePath: context.routePath,
			routeType: context.routeType,
			renderSource: context.renderSource,
			...(digest ? { digest } : {}),
		},
	});
};
