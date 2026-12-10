/**
 * RFC 4180 CSV parser supporting quoted fields, escaped quotes (`""`),
 * embedded commas, and CRLF/LF newlines inside quoted fields.
 */
export function parseCsv(input: string): string[][] {
	const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let inQuotes = false;

	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === "\"") {
				if (text[i + 1] === "\"") {
					field += "\"";
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
			continue;
		}

		if (ch === "\"" && field.length === 0) {
			inQuotes = true;
		} else if (ch === ",") {
			row.push(field);
			field = "";
		} else if (ch === "\r" || ch === "\n") {
			if (ch === "\r" && text[i + 1] === "\n") {
				i += 1;
			}
			row.push(field);
			field = "";
			if (row.length > 1 || row[0] !== "") {
				rows.push(row);
			}
			row = [];
		} else {
			field += ch;
		}
	}

	if (field.length > 0 || row.length > 0) {
		row.push(field);
		if (row.length > 1 || row[0] !== "") {
			rows.push(row);
		}
	}

	return rows;
}

/** Parses CSV text into an array of header-keyed objects (headers trimmed). */
export function parseCsvRecords(input: string): Record<string, string>[] {
	const rows = parseCsv(input);
	if (rows.length < 2) return [];
	const headers = rows[0]!.map((header) => header.trim());
	const records: Record<string, string>[] = [];
	for (let i = 1; i < rows.length; i += 1) {
		const row = rows[i]!;
		const record: Record<string, string> = {};
		for (let col = 0; col < headers.length; col += 1) {
			const header = headers[col];
			if (header) {
				record[header] = (row[col] ?? "").trim();
			}
		}
		records.push(record);
	}
	return records;
}
