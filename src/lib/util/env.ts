type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The one boolean environment flag: `1`, `true` or `yes` (any case, trimmed)
 * is on, any other value is off, and an unset or blank one is `fallback`.
 */
export function envBool(name: string, fallback: boolean, environment: Environment = process.env): boolean {
	const value = environment[name]?.trim().toLowerCase();
	return value ? ["1", "true", "yes"].includes(value) : fallback;
}
