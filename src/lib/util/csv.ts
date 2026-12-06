/** One RFC 4180 field: quoted when it holds a quote, comma or line break, with quotes doubled. */
function csvCell(value: unknown): string {
	const cell = value === undefined || value === null ? "" : String(value);
	return /[",\n\r]/.test(cell) ? `"${cell.replaceAll("\"", "\"\"")}"` : cell;
}

/** RFC 4180 CSV: CRLF after every row, the first row the header. */
export function csv(rows: readonly (readonly unknown[])[]): string {
	return `${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
