import { EventEmitter } from "events";

/**
 * Analysis progress events, published and subscribed within the one server
 * process that runs both the analyses and the SSE streams.
 */
export type EventSubscriber = {
	[Symbol.asyncIterator](): AsyncIterator<unknown>;
	close(): void;
};

type EventEnvelope = {
	topic: string;
	data: unknown;
};

const MAX_EVENT_HISTORY = 500;
/** Topics whose history is kept; the least recently published ones go first. */
const MAX_TOPICS = 500;
/** How long a finished topic's history stays for a viewer that opens the stream late. */
const FINISHED_TOPIC_TTL_MS = 10 * 60_000;
/** Upper bound on idle topics that never emitted a terminal event so crashed runs cannot retain payloads indefinitely. */
const IDLE_TOPIC_TTL_MS = 2 * 60 * 60_000;
const emitterKey = "__event_transport_emitter";
const globalEmitter = globalThis as typeof globalThis & {
	[emitterKey]?: EventEmitter;
};

const emitter = globalEmitter[emitterKey] ?? new EventEmitter();
globalEmitter[emitterKey] = emitter;
/**
 * Insertion order is publication order: a topic that publishes again moves to the back.
 * Kept on globalThis like the emitter: Next bundles the analysis and the stream handlers apart,
 * and a late viewer must replay what the analysis published (a live visit's control state).
 */
const historyKey = "__event_transport_history";
const historyEnabledKey = "__event_transport_history_enabled";
const globalHistory = globalThis as typeof globalThis & {
	[historyKey]?: Map<string, { events: unknown[]; expiresAt: number }>;
	[historyEnabledKey]?: boolean;
};
const eventHistory = globalHistory[historyKey] ??= new Map<string, { events: unknown[]; expiresAt: number }>();

/**
 * Enable or disable in-memory replay history. The standalone worker process has
 * no HTTP/SSE subscribers and calls `setEventHistoryEnabled(false)` so streaming
 * LLM chunks and completed response payloads are never buffered in RAM.
 */
export function setEventHistoryEnabled(enabled: boolean): void {
	globalHistory[historyEnabledKey] = enabled;
	if (!enabled) eventHistory.clear();
}

function isEventHistoryEnabled(): boolean {
	return globalHistory[historyEnabledKey] !== false;
}

/** The event that ends a topic's stream: a finished run, ended visit control, or a progress step that completed or failed. */
function endsTopic(data: unknown): boolean {
	const event = typeof data === "object" && data ? data as { type?: unknown; step?: unknown; progress?: unknown; mode?: unknown } : undefined;
	return event?.type === "run.completed"
		|| event?.type === "run.failed"
		|| (event?.type === "visit.control" && event?.mode === "ended")
		|| event?.step === "completed"
		|| event?.step === "failed"
		|| event?.progress === 100;
}

function pruneExpiredHistory(now: number): void {
	for (const [name, entry] of eventHistory) {
		if (entry.expiresAt <= now) eventHistory.delete(name);
	}
}

export async function publishEvent(topic: string, data: unknown) {
	if (isEventHistoryEnabled()) {
		// Keep a bounded history per topic so late subscribers can catch up; a
		// finished topic's goes after a while, idle topics are bounded, and only
		// so many topics are kept.
		const now = Date.now();
		pruneExpiredHistory(now);
		const events = eventHistory.get(topic)?.events ?? [];
		events.push(data);
		if (events.length > MAX_EVENT_HISTORY) {
			events.splice(0, events.length - MAX_EVENT_HISTORY);
		}
		eventHistory.delete(topic);
		eventHistory.set(topic, { events, expiresAt: now + (endsTopic(data) ? FINISHED_TOPIC_TTL_MS : IDLE_TOPIC_TTL_MS) });
		for (const name of eventHistory.keys()) {
			if (eventHistory.size <= MAX_TOPICS) break;
			eventHistory.delete(name);
		}
	}
	emitter.emit("event", { topic, data } satisfies EventEnvelope);
}

export async function subscribeToEvents(topic: string): Promise<EventSubscriber> {
	const queue: Array<unknown> = [];
	let pending: ((result: IteratorResult<unknown>) => void) | null = null;

	const push = (payload: unknown) => {
		if (pending) {
			const resolve = pending;
			pending = null;
			resolve({ value: payload, done: false });
			return;
		}
		queue.push(payload);
	};

	const onEvent = (message: EventEnvelope) => {
		if (message.topic !== topic) return;
		push(message.data);
	};

	if (eventHistory.size > 0) {
		pruneExpiredHistory(Date.now());
		queue.push(...(eventHistory.get(topic)?.events ?? []));
	}

	emitter.on("event", onEvent);

	return {
		[Symbol.asyncIterator]() {
			return {
				next() {
					if (queue.length > 0) {
						const value = queue.shift();
						return Promise.resolve({ value, done: false });
					}
					return new Promise<IteratorResult<unknown>>((resolve) => {
						pending = resolve;
					});
				},
			};
		},
		close() {
			emitter.off("event", onEvent);
			if (pending) {
				pending({ value: undefined, done: true });
				pending = null;
			}
		},
	};
}
