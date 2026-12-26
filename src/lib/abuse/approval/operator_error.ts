/** An operator action the current state refuses; the operator page shows its message as it is. */
export class OperatorActionError extends Error {
	constructor(message: string, readonly details?: Record<string, unknown>) {
		super(message);
		this.name = "OperatorActionError";
	}
}
