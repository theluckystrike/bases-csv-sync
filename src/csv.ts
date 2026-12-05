// Pure RFC 4180 CSV / TSV parser, serializer, and YAML frontmatter type coercion.

export interface ParsedCsv {
	headers: string[];
	rows: Record<string, string>[];
}

export interface CsvSerializeOptions {
	delimiter?: string;
	guardFormulaInjection?: boolean;
	includeBom?: boolean;
	lineEnding?: '\n' | '\r\n';
	shouldGuardCell?: (rowIndex: number, header: string) => boolean;
}

const FORMULA_INJECTION_PREFIX = /^[=+@\t\r]/;
const NEGATIVE_NUMBER = /^-\d+(?:\.\d+)?$/;

/** Removes a leading UTF-8 BOM if present. */
export function stripBom(text: string): string {
	return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

const EXCEL_SEP_LINE = /^sep=([,;\t])(?:\r\n|\r|\n|$)/i;

/** Detects an optional Excel `sep=<char>` directive on the first line and returns the delimiter plus remaining text. */
function extractExcelSepDirective(text: string): { delimiter: ',' | '\t' | ';'; rest: string } | null {
	const match = EXCEL_SEP_LINE.exec(text);
	if (!match) return null;
	const sep = match[1] as ',' | '\t' | ';';
	return { delimiter: sep, rest: text.slice(match[0].length) };
}

/** Detects whether a delimited file is tab-separated, semicolon-separated, or comma-separated from its first logical header record. */
export function detectDelimiter(text: string): ',' | '\t' | ';' {
	const cleaned = stripBom(text);
	const directive = extractExcelSepDirective(cleaned);
	if (directive) return directive.delimiter;
	let commas = 0;
	let tabs = 0;
	let semis = 0;
	let inQuotes = false;
	for (let i = 0; i < cleaned.length; i++) {
		const ch = cleaned[i];
		if (ch === '"') {
			if (inQuotes && cleaned[i + 1] === '"') {
				i++;
			} else {
				inQuotes = !inQuotes;
			}
		} else if (!inQuotes) {
			if (ch === '\n' || ch === '\r') break;
			if (ch === ',') commas++;
			else if (ch === '\t') tabs++;
			else if (ch === ';') semis++;
		}
	}
	if (tabs > commas && tabs >= semis) return '\t';
	if (semis > commas && semis > tabs) return ';';
	return ',';
}

/** Parses RFC 4180 CSV or TSV text into headers and row objects. */
export function parseCsv(rawText: string, delimiter = ','): ParsedCsv {
	const cleaned = stripBom(rawText);
	const directive = extractExcelSepDirective(cleaned);
	const text = directive ? directive.rest : cleaned;
	if (text.trim() === '') return { headers: [], rows: [] };

	const records: string[][] = [];
	let currentRow: string[] = [];
	let field = '';
	let inQuotes = false;
	let i = 0;

	while (i < text.length) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 2;
				} else {
					inQuotes = false;
					i++;
				}
			} else {
				field += ch;
				i++;
			}
			continue;
		}

		if (ch === '"' && field === '') {
			inQuotes = true;
			i++;
		} else if (ch === delimiter) {
			currentRow.push(field);
			field = '';
			i++;
		} else if (ch === '\r') {
			currentRow.push(field);
			field = '';
			records.push(currentRow);
			currentRow = [];
			i += text[i + 1] === '\n' ? 2 : 1;
		} else if (ch === '\n') {
			currentRow.push(field);
			field = '';
			records.push(currentRow);
			currentRow = [];
			i++;
		} else {
			field += ch;
			i++;
		}
	}

	if (field !== '' || currentRow.length > 0) {
		currentRow.push(field);
		records.push(currentRow);
	}

	if (records.length === 0) return { headers: [], rows: [] };

	const rawHeaders = records[0]!;
	const headers: string[] = [];
	const seen = new Map<string, number>();
	for (let idx = 0; idx < rawHeaders.length; idx++) {
		const base = rawHeaders[idx]!.trim() || `column_${idx + 1}`;
		const count = seen.get(base) ?? 0;
		seen.set(base, count + 1);
		headers.push(count === 0 ? base : `${base}_${count + 1}`);
	}

	const rows: Record<string, string>[] = [];
	for (let r = 1; r < records.length; r++) {
		const rec = records[r]!;
		if (rec.every((cell) => cell.trim() === '')) continue;
		const obj: Record<string, string> = {};
		for (let c = 0; c < headers.length; c++) {
			obj[headers[c]!] = rec[c] ?? '';
		}
		rows.push(obj);
	}

	return { headers, rows };
}

/** Escapes a single CSV/TSV cell according to RFC 4180 and optional formula-injection guard. */
export function formatCsvCell(raw: string, delimiter: string, guardFormulaInjection: boolean): string {
	let val = raw;
	if (guardFormulaInjection && val.length > 0) {
		const startsMinus = val.startsWith('-') && !NEGATIVE_NUMBER.test(val);
		if (FORMULA_INJECTION_PREFIX.test(val) || startsMinus) {
			val = `'${val}`;
		}
	}
	const needsQuotes =
		val.includes(delimiter) || val.includes('"') || val.includes('\n') || val.includes('\r');
	if (!needsQuotes) return val;
	return `"${val.replace(/"/g, '""')}"`;
}

/** Serializes headers and row objects to RFC 4180 CSV or TSV text. */
export function serializeCsv(
	headers: readonly string[],
	rows: readonly Record<string, unknown>[],
	options: CsvSerializeOptions = {},
): string {
	const delimiter = options.delimiter ?? ',';
	const guard = options.guardFormulaInjection ?? true;
	const includeBom = options.includeBom ?? false;
	const eol = options.lineEnding ?? '\n';

	const lines: string[] = [];
	lines.push(headers.map((h) => formatCsvCell(h, delimiter, guard)).join(delimiter));
	for (let r = 0; r < rows.length; r++) {
		const row = rows[r]!;
		const cells = headers.map((h) => {
			const val = row[h];
			const str = val === null || val === undefined ? '' : formatCellScalar(val);
			const guardThis = guard && (options.shouldGuardCell ? options.shouldGuardCell(r, h) : true);
			return formatCsvCell(str, delimiter, guardThis);
		});
		lines.push(cells.join(delimiter));
	}
	const body = `${lines.join(eol)}${eol}`;
	return includeBom ? `\uFEFF${body}` : body;
}

/** Converts a frontmatter value to a CSV cell string. */
export function formatCellScalar(value: unknown, listSeparator = '; '): string {
	if (value === null || value === undefined) return '';
	if (Array.isArray(value)) {
		return value
			.map((item) => (item === null || item === undefined ? '' : formatCellScalar(item, listSeparator)))
			.filter((s) => s !== '')
			.join(listSeparator);
	}
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	return JSON.stringify(value);
}

/** Strips a leading apostrophe added by spreadsheet formula-injection protection during round-trip import/sync. */
export function stripFormulaGuard(raw: string): string {
	if (raw.length >= 2 && raw.startsWith("'")) {
		const rest = raw.slice(1);
		const startsMinus = rest.startsWith('-') && !NEGATIVE_NUMBER.test(rest);
		if (FORMULA_INJECTION_PREFIX.test(rest) || startsMinus) {
			return rest;
		}
	}
	return raw;
}

export type ColumnTypeMode = 'auto' | 'text' | 'number' | 'list' | 'boolean';

/** Coerces a CSV string into a typed YAML frontmatter value, preserving existing vault types or explicit column mode. */
export function coerceYamlValue(
	raw: string,
	listSeparator = '; ',
	existingVaultValue?: unknown,
	mode: ColumnTypeMode = 'auto',
): unknown {
	const trimmed = stripFormulaGuard(raw.trim());
	if (trimmed === '') return '';

	if (mode === 'text') return trimmed;
	if (mode === 'boolean') {
		const lower = trimmed.toLowerCase();
		if (lower === 'true') return true;
		if (lower === 'false') return false;
		return trimmed;
	}
	if (mode === 'number') {
		if (/^-?\d+,\d+$/.test(trimmed)) {
			const n = Number(trimmed.replace(',', '.'));
			return Number.isFinite(n) ? n : trimmed;
		}
		if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(trimmed)) {
			const n = Number(trimmed.replace(/,/g, ''));
			return Number.isFinite(n) ? n : trimmed;
		}
		const n = Number(trimmed);
		return Number.isFinite(n) ? n : trimmed;
	}
	if (mode === 'list') {
		const sep = listSeparator.trim() || ';';
		return trimmed
			.split(trimmed.includes(sep) ? sep : ',')
			.map((p) => p.trim())
			.filter((p) => p !== '');
	}

	if (existingVaultValue !== undefined && existingVaultValue !== null) {
		if (typeof existingVaultValue === 'string') return trimmed;
		if (typeof existingVaultValue === 'boolean') {
			const lower = trimmed.toLowerCase();
			if (lower === 'true') return true;
			if (lower === 'false') return false;
			return trimmed;
		}
		if (Array.isArray(existingVaultValue)) {
			const sep = listSeparator.trim() || ';';
			if (trimmed.includes(sep)) {
				return trimmed
					.split(sep)
					.map((p) => p.trim())
					.filter((p) => p !== '');
			}
			return [trimmed];
		}
	}

	const lower = trimmed.toLowerCase();
	if (lower === 'true') return true;
	if (lower === 'false') return false;
	if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
		const digitsOnly = trimmed.replace(/[-.]/g, '');
		if (digitsOnly.length <= 15) {
			const n = Number(trimmed);
			if (Number.isFinite(n)) return n;
		}
	}
	return trimmed;
}

/** Formats a frontmatter object as a YAML block for a new Markdown note. */
export function formatYamlFrontmatter(props: Record<string, unknown>): string {
	const keys = Object.keys(props).filter((k) => k.trim() !== '');
	if (keys.length === 0) return '';
	const lines: string[] = ['---'];
	for (const key of keys) {
		const val = props[key];
		if (val === undefined) continue;
		const safeKey = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
		if (Array.isArray(val)) {
			if (val.length === 0) {
				lines.push(`${safeKey}: []`);
			} else {
				lines.push(`${safeKey}:`);
				for (const item of val) {
					lines.push(`  - ${formatYamlScalar(item)}`);
				}
			}
		} else {
			lines.push(`${safeKey}: ${formatYamlScalar(val)}`);
		}
	}
	lines.push('---');
	return `${lines.join('\n')}\n`;
}

function formatYamlScalar(val: unknown): string {
	if (val === null || val === undefined) return '""';
	if (typeof val === 'number' || typeof val === 'boolean') return String(val);
	const s = typeof val === 'string' ? val : JSON.stringify(val);
	if (
		s === '' ||
		s === '-' ||
		s === '---' ||
		s === '...' ||
		/^(?:true|false|null|~|yes|no|on|off)$/i.test(s) ||
		/^-?\d+(?:\.\d+)?$/.test(s) ||
		/^(?:-|–|\?|:)\s/.test(s) ||
		/[:#[\]{}&*!|>'"%@`,?\n\r]/.test(s) ||
		s.startsWith(' ') ||
		s.endsWith(' ')
	) {
		return JSON.stringify(s);
	}
	return s;
}
