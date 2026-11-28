// Pure export, single CSV import planner, and two-way diff/merge sync engine.
import { coerceYamlValue, formatCellScalar, serializeCsv, stripFormulaGuard, type ColumnTypeMode } from './csv';
import {
	evaluateFilterNode,
	evaluateRowFormulas,
	type BaseDocument,
	type BaseNoteRow,
	type BaseViewSpec,
} from './bases-dialect';

export type ExportFormat = 'csv' | 'tsv' | 'json';
export type MergePolicy = 'csv-wins' | 'vault-wins' | 'prefer-non-empty';

export interface ExportOptions {
	format: ExportFormat;
	delimiter?: string;
	listSeparator: string;
	guardFormulaInjection: boolean;
	includeBom: boolean;
	includeFormulas?: boolean;
}

export interface CsvImportPlanOptions {
	titleColumn: string;
	targetFolder: string;
	listSeparator: string;
	columnMap: Record<string, string>;
	columnTypes?: Record<string, ColumnTypeMode>;
}

export interface PlannedNoteImport {
	path: string;
	title: string;
	frontmatter: Record<string, unknown>;
	rawFrontmatter?: Record<string, string>;
	columnTypes?: Record<string, ColumnTypeMode>;
}

export type SyncProfileMode = 'export' | 'two-way';

export interface SyncProfile {
	id: string;
	name: string;
	mode?: SyncProfileMode;
	basePath: string;
	viewName: string;
	csvPath: string;
	keyProperty: string;
	targetFolder: string;
	mergePolicy: MergePolicy;
	includeFormulas: boolean;
	format: ExportFormat;
}

export type SyncSnapshot = Record<string, Record<string, string>>;

export interface TwoWayDiffOptions {
	keyProperty: string;
	syncedProperties: string[];
	listSeparator: string;
	baseline?: SyncSnapshot;
}

export interface FieldChange {
	property: string;
	vaultValue: string;
	csvValue: string;
	direction?: 'csv-to-vault' | 'vault-to-csv' | 'conflict';
}

export type DiffRowStatus =
	| 'unchanged'
	| 'csv-updated'
	| 'vault-updated'
	| 'conflict'
	| 'csv-only'
	| 'vault-only'
	| 'deleted-in-vault'
	| 'deleted-in-csv';

export interface TwoWayDiffRow {
	key: string;
	status: DiffRowStatus;
	notePath: string | null;
	changes: FieldChange[];
	csvRow: Record<string, string> | null;
	csvIndex?: number;
	vaultProps: Record<string, unknown> | null;
}

export interface SkippedCsvEntry {
	index: number;
	row: Record<string, string>;
}

export interface TwoWayDiffSummary {
	rows: TwoWayDiffRow[];
	unchanged: number;
	changed: number;
	csvUpdated: number;
	vaultUpdated: number;
	conflicts: number;
	csvOnly: number;
	vaultOnly: number;
	deletedInVault: number;
	deletedInCsv: number;
	skippedCsvRows: Record<string, string>[];
	skippedCsvEntries: SkippedCsvEntry[];
	unmatchedVaultCount: number;
}

export interface MergePlanResult {
	notesToCreate: PlannedNoteImport[];
	notesToUpdate: Array<{ path: string; patch: Record<string, unknown> }>;
	mergedCsvHeaders: string[];
	mergedCsvRows: Record<string, unknown>[];
	writtenCsvCells: Set<string>;
	skippedExistingOutsideView: number;
	skippedConflicts: number;
	csvChanged: boolean;
	nextBaseline: SyncSnapshot;
}

/** Resolves the exact merge direction for one changed field; shared by both preview UI and merge execution. */
export function resolveFieldDecision(change: FieldChange, policy: MergePolicy): 'csv-to-vault' | 'vault-to-csv' {
	let chooseCsv: boolean;
	if (change.direction === 'csv-to-vault') {
		chooseCsv = true;
	} else if (change.direction === 'vault-to-csv') {
		chooseCsv = false;
	} else if (policy === 'prefer-non-empty') {
		chooseCsv = change.vaultValue === '' && change.csvValue !== '';
	} else {
		chooseCsv = policy === 'csv-wins';
	}
	// Never erase a populated vault property with a blank CSV cell,
	// and never erase a populated CSV cell with a blank vault property.
	if (chooseCsv && change.csvValue === '' && change.vaultValue !== '') {
		chooseCsv = false;
	} else if (!chooseCsv && change.vaultValue === '' && change.csvValue !== '') {
		chooseCsv = true;
	}
	return chooseCsv ? 'csv-to-vault' : 'vault-to-csv';
}

const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** Sanitizes a note title so it is safe as a Markdown filename across operating systems. */
export function sanitizeFilename(raw: string, fallback = 'Untitled'): string {
	let cleaned = raw
		.replace(/[\\/:*?"<>|#^[\]]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/^\.+|\.+$/g, '')
		.slice(0, 180)
		.trim();
	if (cleaned === '') return fallback;
	if (WINDOWS_RESERVED.test(cleaned)) cleaned = `${cleaned} note`;
	return cleaned;
}

function parseSortableNumber(v: unknown): number | null {
	if (typeof v === 'number') return Number.isFinite(v) ? v : null;
	if (typeof v !== 'string') return null;
	const s = v.trim();
	if (!/^-?\d+(?:\.\d+)?$/.test(s)) return null;
	const n = Number(s);
	return Number.isFinite(n) ? n : null;
}

/** Filters, evaluates formulas (if enabled), selects columns, and sorts rows for a `.base` view. */
export function prepareBaseViewExport(
	allRows: readonly BaseNoteRow[],
	doc: BaseDocument | null,
	view: BaseViewSpec | null,
	includeFormulas: boolean,
): { rows: BaseNoteRow[]; columns: string[] } {
	let matched = [...allRows];
	if (doc?.filterAst) {
		matched = matched.filter((r) => evaluateFilterNode(r, doc.filterAst));
	}
	if (view?.filterAst) {
		matched = matched.filter((r) => evaluateFilterNode(r, view.filterAst));
	}

	const formulas = includeFormulas && doc ? doc.formulas : {};
	const hasFormulas = Object.keys(formulas).length > 0;

	const enriched: BaseNoteRow[] = matched.map((row) => {
		if (!hasFormulas) return row;
		const computed = evaluateRowFormulas(row, formulas);
		return {
			...row,
			props: { ...row.props, ...computed },
		};
	});

	if (view && view.sort.length > 0) {
		enriched.sort((a, b) => {
			for (const s of view.sort) {
				const propKey = s.property.replace(/^note\./, '');
				const rawA = a.props[propKey];
				const rawB = b.props[propKey];
				const numA = parseSortableNumber(rawA);
				const numB = parseSortableNumber(rawB);
				let cmp: number;
				if (numA !== null && numB !== null) {
					cmp = numA - numB;
				} else {
					const av = formatCellScalar(rawA);
					const bv = formatCellScalar(rawB);
					cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' });
				}
				if (cmp !== 0) return s.direction === 'DESC' ? -cmp : cmp;
			}
			return a.path.localeCompare(b.path);
		});
	} else {
		enriched.sort((a, b) => a.path.localeCompare(b.path));
	}

	const finalRows = view?.limit && view.limit > 0 ? enriched.slice(0, view.limit) : enriched;

	let columns: string[];
	if (view && view.order.length > 0) {
		columns = view.order
			.map((c) => c.replace(/^note\./, ''))
			.filter((c) => includeFormulas || !c.startsWith('formula.'));
		if (hasFormulas) {
			for (const name of Object.keys(formulas)) {
				const key = `formula.${name}`;
				if (!columns.includes(key)) columns.push(key);
			}
		}
	} else {
		const propSet = new Set<string>(['file.name', 'file.path']);
		for (const row of finalRows) {
			for (const k of Object.keys(row.props)) {
				if (k === 'file.folder') continue;
				propSet.add(k);
			}
		}
		columns = [...propSet].sort((a, b) => {
			const rank = (k: string): number =>
				k === 'file.name' ? 0 : k === 'file.path' ? 1 : k.startsWith('formula.') ? 3 : 2;
			const ra = rank(a);
			const rb = rank(b);
			if (ra !== rb) return ra - rb;
			return a.localeCompare(b);
		});
	}

	return { rows: finalRows, columns };
}

/** Exports note rows to CSV, TSV, or JSON string. */
export function exportRows(
	rows: readonly BaseNoteRow[],
	columns: readonly string[],
	options: ExportOptions,
): string {
	if (options.format === 'json') {
		const records = rows.map((row) => {
			const obj: Record<string, unknown> = {};
			for (const col of columns) {
				obj[col] = row.props[col] ?? null;
			}
			return obj;
		});
		return `${JSON.stringify(records, null, 2)}\n`;
	}

	const delimiter = options.format === 'tsv' ? '\t' : (options.delimiter ?? ',');
	const flatRows = rows.map((row) => {
		const obj: Record<string, string> = {};
		for (const col of columns) {
			obj[col] = formatCellScalar(row.props[col], options.listSeparator);
		}
		return obj;
	});

	return serializeCsv(columns, flatRows, {
		delimiter,
		guardFormulaInjection: options.guardFormulaInjection,
		includeBom: options.includeBom,
	});
}

/** Plans Markdown note creations/updates from parsed CSV rows and a column mapping. */
export function planCsvImport(
	csvRows: readonly Record<string, string>[],
	options: CsvImportPlanOptions,
): PlannedNoteImport[] {
	const folder = options.targetFolder.trim().replace(/^\/+|\/+$/g, '');
	const planned: PlannedNoteImport[] = [];
	const usedPaths = new Set<string>();

	for (let i = 0; i < csvRows.length; i++) {
		const row = csvRows[i]!;
		const rawTitle = (row[options.titleColumn] ?? '').trim();
		const title = sanitizeFilename(rawTitle, `Imported Row ${i + 1}`);
		let path = folder ? `${folder}/${title}.md` : `${title}.md`;
		let suffix = 2;
		while (usedPaths.has(path.toLowerCase())) {
			path = folder ? `${folder}/${title} ${suffix}.md` : `${title} ${suffix}.md`;
			suffix++;
		}
		usedPaths.add(path.toLowerCase());

		const frontmatter: Record<string, unknown> = {};
		const rawFrontmatter: Record<string, string> = {};
		const propTypes: Record<string, ColumnTypeMode> = {};
		for (const [csvCol, propName] of Object.entries(options.columnMap)) {
			const cleanProp = propName.trim();
			if (!cleanProp || cleanProp.startsWith('file.') || cleanProp.startsWith('formula.')) continue;
			const rawVal = row[csvCol] ?? '';
			if (rawVal.trim() === '') continue;
			const explicitMode = options.columnTypes?.[csvCol];
			const colMode: ColumnTypeMode =
				explicitMode && explicitMode !== 'auto'
					? explicitMode
					: cleanProp === 'tags' || cleanProp === 'aliases'
						? 'list'
						: 'auto';
			let coerced = coerceYamlValue(rawVal, options.listSeparator, undefined, colMode);
			if ((cleanProp === 'tags' || cleanProp === 'aliases') && !Array.isArray(coerced)) {
				coerced = [coerced];
			}
			frontmatter[cleanProp] = coerced;
			rawFrontmatter[cleanProp] = rawVal;
			if (colMode !== 'auto') propTypes[cleanProp] = colMode;
		}

		const item: PlannedNoteImport = { path, title, frontmatter, rawFrontmatter };
		if (Object.keys(propTypes).length > 0) item.columnTypes = propTypes;
		planned.push(item);
	}

	return planned;
}

function resolveVaultRowKey(
	vr: { id: string; path: string; props: Record<string, unknown> },
	keyProperty: string,
	listSeparator: string,
): string {
	if (keyProperty === 'file.path') return vr.path.trim();
	if (keyProperty === 'file.name') {
		return formatCellScalar(vr.props['file.name'] ?? vr.id, listSeparator).trim();
	}
	const raw = vr.props[keyProperty];
	if (raw === undefined || raw === null) return '';
	return formatCellScalar(raw, listSeparator).trim();
}

function valuesEquivalent(rawVault: unknown, vaultStr: string, csvStr: string, listSeparator: string): boolean {
	if (vaultStr === csvStr) return true;
	if (typeof rawVault === 'boolean' && vaultStr.toLowerCase() === csvStr.toLowerCase()) return true;
	const numV = parseSortableNumber(rawVault);
	const numC = parseSortableNumber(csvStr);
	if (numV !== null && numC !== null && numV === numC) return true;
	if (Array.isArray(rawVault)) {
		const sep = listSeparator.trim() || ';';
		const splitItems = (s: string): string[] =>
			s
				.split(s.includes(sep) ? sep : ',')
				.map((x) => x.trim())
				.filter((x) => x !== '');
		const vItems = rawVault.map((x) => formatCellScalar(x, listSeparator).trim()).filter((x) => x !== '');
		const cItems = splitItems(csvStr);
		if (vItems.length === cItems.length && vItems.every((item, idx) => item === cItems[idx])) return true;
	}
	return false;
}

/** Computes a two-way diff between vault rows and CSV rows matched by keyProperty. */
export function computeTwoWayDiff(
	vaultRows: readonly { id: string; path: string; props: Record<string, unknown> }[],
	csvRows: readonly Record<string, string>[],
	options: TwoWayDiffOptions,
): TwoWayDiffSummary {
	const vaultByKey = new Map<string, { id: string; path: string; props: Record<string, unknown> }>();
	let unmatchedVaultCount = 0;
	for (const vr of vaultRows) {
		const k = resolveVaultRowKey(vr, options.keyProperty, options.listSeparator);
		if (k === '' || vaultByKey.has(k)) {
			unmatchedVaultCount++;
			continue;
		}
		vaultByKey.set(k, vr);
	}

	const csvByKey = new Map<string, { row: Record<string, string>; index: number }>();
	const skippedCsvRows: Record<string, string>[] = [];
	const skippedCsvEntries: SkippedCsvEntry[] = [];
	for (let idx = 0; idx < csvRows.length; idx++) {
		const cr = csvRows[idx]!;
		const k = stripFormulaGuard((cr[options.keyProperty] ?? '').trim());
		if (k === '' || csvByKey.has(k)) {
			skippedCsvRows.push(cr);
			skippedCsvEntries.push({ index: idx, row: cr });
			continue;
		}
		csvByKey.set(k, { row: cr, index: idx });
	}

	const allKeys = new Set<string>([...vaultByKey.keys(), ...csvByKey.keys()]);
	const rows: TwoWayDiffRow[] = [];
	let unchanged = 0;
	let csvUpdated = 0;
	let vaultUpdated = 0;
	let conflicts = 0;
	let csvOnly = 0;
	let vaultOnly = 0;
	let deletedInVault = 0;
	let deletedInCsv = 0;

	for (const key of allKeys) {
		const v = vaultByKey.get(key) ?? null;
		const cEntry = csvByKey.get(key) ?? null;
		const c = cEntry?.row ?? null;
		const wasSyncedBefore = Boolean(options.baseline && key in options.baseline);

		if (v && !c) {
			if (wasSyncedBefore) {
				deletedInCsv++;
				rows.push({ key, status: 'deleted-in-csv', notePath: v.path, changes: [], csvRow: null, vaultProps: v.props });
			} else {
				vaultOnly++;
				rows.push({ key, status: 'vault-only', notePath: v.path, changes: [], csvRow: null, vaultProps: v.props });
			}
			continue;
		}
		if (!v && c) {
			if (wasSyncedBefore) {
				deletedInVault++;
				rows.push({ key, status: 'deleted-in-vault', notePath: null, changes: [], csvRow: c, csvIndex: cEntry?.index, vaultProps: null });
			} else {
				csvOnly++;
				rows.push({ key, status: 'csv-only', notePath: null, changes: [], csvRow: c, csvIndex: cEntry?.index, vaultProps: null });
			}
			continue;
		}
		if (v && c) {
			const changes: FieldChange[] = [];
			const baseRow = options.baseline?.[key];
			for (const prop of options.syncedProperties) {
				if (prop === options.keyProperty || prop.startsWith('file.') || prop.startsWith('formula.')) continue;
				const rawVault = v.props[prop];
				const vaultStr = formatCellScalar(rawVault, options.listSeparator).trim();
				const csvStr = stripFormulaGuard((c[prop] ?? '').trim());
				if (!valuesEquivalent(rawVault, vaultStr, csvStr, options.listSeparator)) {
					let direction: 'csv-to-vault' | 'vault-to-csv' | 'conflict' = 'conflict';
					if (baseRow && prop in baseRow) {
						const baseVal = (baseRow[prop] ?? '').trim();
						const vaultMatchesBase = valuesEquivalent(rawVault, vaultStr, baseVal, options.listSeparator);
						const csvMatchesBase =
							csvStr === baseVal ||
							(parseSortableNumber(baseVal) !== null &&
								parseSortableNumber(csvStr) !== null &&
								parseSortableNumber(baseVal) === parseSortableNumber(csvStr)) ||
							(baseVal.toLowerCase() === csvStr.toLowerCase() &&
								(baseVal.toLowerCase() === 'true' || baseVal.toLowerCase() === 'false'));
						if (vaultMatchesBase && !csvMatchesBase) direction = 'csv-to-vault';
						else if (csvMatchesBase && !vaultMatchesBase) direction = 'vault-to-csv';
					} else if (vaultStr === '' && csvStr !== '') {
						direction = 'csv-to-vault';
					} else if (csvStr === '' && vaultStr !== '') {
						direction = 'vault-to-csv';
					}
					changes.push({ property: prop, vaultValue: vaultStr, csvValue: csvStr, direction });
				}
			}
			if (changes.length === 0) {
				unchanged++;
				rows.push({ key, status: 'unchanged', notePath: v.path, changes: [], csvRow: c, csvIndex: cEntry?.index, vaultProps: v.props });
			} else {
				const hasConflict = changes.some((ch) => ch.direction === 'conflict');
				const allVault = changes.every((ch) => ch.direction === 'vault-to-csv');
				let status: DiffRowStatus = 'conflict';
				if (hasConflict) {
					conflicts++;
				} else if (allVault) {
					status = 'vault-updated';
					vaultUpdated++;
				} else {
					status = 'csv-updated';
					csvUpdated++;
				}
				rows.push({ key, status, notePath: v.path, changes, csvRow: c, csvIndex: cEntry?.index, vaultProps: v.props });
			}
		}
	}

	return {
		rows,
		unchanged,
		changed: csvUpdated + vaultUpdated + conflicts,
		csvUpdated,
		vaultUpdated,
		conflicts,
		csvOnly,
		vaultOnly,
		deletedInVault,
		deletedInCsv,
		skippedCsvRows,
		skippedCsvEntries,
		unmatchedVaultCount,
	};
}

function sanitizeRelativeNotePath(rawPath: string, fallbackFolder: string): { path: string; title: string } {
	const cleaned = rawPath
		.replace(/\\/g, '/')
		.split('/')
		.filter((seg) => seg !== '' && seg !== '.' && seg !== '..')
		.map((seg, idx, arr) => {
			if (idx === arr.length - 1) {
				const stem = seg.replace(/\.md$/i, '');
				return `${sanitizeFilename(stem, 'Synced Note')}.md`;
			}
			return sanitizeFilename(seg, 'Folder');
		});
	if (cleaned.length === 0) {
		const title = 'Synced Note';
		return { path: fallbackFolder ? `${fallbackFolder}/${title}.md` : `${title}.md`, title };
	}
	const last = cleaned[cleaned.length - 1]!;
	return {
		path: cleaned.join('/'),
		title: last.replace(/\.md$/i, ''),
	};
}

/** Applies a merge policy to a TwoWayDiffSummary to produce note patches and merged CSV rows. */
export function buildTwoWayMergePlan(
	diff: TwoWayDiffSummary,
	options: {
		keyProperty: string;
		syncedProperties: string[];
		originalCsvHeaders?: string[];
		existingVaultPaths?: readonly string[];
		allVaultKeys?: ReadonlySet<string>;
		targetFolder: string;
		listSeparator: string;
		policy: MergePolicy;
		skipConflicts?: boolean;
		previousBaseline?: SyncSnapshot;
	},
): MergePlanResult {
	const headerSet = new Set<string>();
	const headers: string[] = [];
	const pushHeader = (h: string): void => {
		if (h && !headerSet.has(h)) {
			headerSet.add(h);
			headers.push(h);
		}
	};
	if (options.originalCsvHeaders && options.originalCsvHeaders.length > 0) {
		for (const h of options.originalCsvHeaders) pushHeader(h);
	}
	pushHeader(options.keyProperty);
	for (const p of options.syncedProperties) pushHeader(p);

	const notesToCreate: PlannedNoteImport[] = [];
	const notesToUpdate: Array<{ path: string; patch: Record<string, unknown> }> = [];
	const orderedCsvSlots: Array<{ index: number; row: Record<string, unknown>; writtenCols: Set<string> }> = [];
	const appendedVaultRows: Array<{ row: Record<string, unknown>; writtenCols: Set<string> }> = [];
	const nextBaseline: SyncSnapshot = {};
	let skippedExistingOutsideView = 0;
	let skippedConflicts = 0;
	let csvChanged = false;
	const folder = options.targetFolder.trim().replace(/^\/+|\/+$/g, '');
	const reservedPaths = new Set<string>((options.existingVaultPaths ?? []).map((p) => p.toLowerCase()));

	const reserveUniquePath = (desiredPath: string): string => {
		let candidate = desiredPath;
		const stem = desiredPath.replace(/\.md$/i, '');
		let suffix = 2;
		while (reservedPaths.has(candidate.toLowerCase())) {
			candidate = `${stem} ${suffix}.md`;
			suffix++;
		}
		reservedPaths.add(candidate.toLowerCase());
		return candidate;
	};

	const copyExtraCsvCols = (target: Record<string, unknown>, csvRow: Record<string, string> | null): void => {
		if (!csvRow) return;
		for (const h of headers) {
			if (!(h in target) && h in csvRow) {
				target[h] = csvRow[h] ?? '';
			}
		}
	};

	const recordBaseline = (key: string, rowObj: Record<string, unknown>): void => {
		const snap: Record<string, string> = {};
		for (const p of options.syncedProperties) {
			if (p === options.keyProperty || p.startsWith('file.') || p.startsWith('formula.')) continue;
			snap[p] = stripFormulaGuard(formatCellScalar(rowObj[p], options.listSeparator).trim());
		}
		nextBaseline[key] = snap;
	};

	for (const row of diff.rows) {
		if (row.status === 'deleted-in-csv') {
			// Row was previously synced and removed from CSV: preserve baseline key so future syncs never resurrect it.
			if (options.previousBaseline?.[row.key]) {
				nextBaseline[row.key] = options.previousBaseline[row.key]!;
			}
			continue;
		}

		if (row.status === 'deleted-in-vault' && row.csvRow) {
			// Note was previously synced and deleted from vault: do not resurrect the note; preserve CSV row untouched.
			const preserved: Record<string, unknown> = {};
			for (const h of headers) preserved[h] = row.csvRow[h] ?? '';
			if (options.previousBaseline?.[row.key]) {
				nextBaseline[row.key] = options.previousBaseline[row.key]!;
			}
			orderedCsvSlots.push({ index: row.csvIndex ?? orderedCsvSlots.length, row: preserved, writtenCols: new Set() });
			continue;
		}

		if (row.status === 'unchanged' && row.vaultProps) {
			// Preserve original CSV cell text verbatim for unchanged rows to avoid formatting noise.
			const out: Record<string, unknown> = {};
			for (const h of headers) {
				out[h] = row.csvRow && h in row.csvRow ? row.csvRow[h] : formatCellScalar(row.vaultProps[h], options.listSeparator);
			}
			recordBaseline(row.key, out);
			orderedCsvSlots.push({ index: row.csvIndex ?? orderedCsvSlots.length, row: out, writtenCols: new Set() });
			continue;
		}

		if (row.status === 'vault-only' && row.vaultProps) {
			csvChanged = true;
			const out: Record<string, unknown> = { [options.keyProperty]: row.key };
			for (const p of options.syncedProperties) {
				out[p] = formatCellScalar(row.vaultProps[p], options.listSeparator);
			}
			for (const h of headers) {
				if (!(h in out)) out[h] = formatCellScalar(row.vaultProps[h], options.listSeparator);
			}
			recordBaseline(row.key, out);
			appendedVaultRows.push({ row: out, writtenCols: new Set(headers) });
			continue;
		}

		if (row.status === 'csv-only' && row.csvRow) {
			if (options.allVaultKeys?.has(row.key)) {
				skippedExistingOutsideView++;
				const preserved: Record<string, unknown> = {};
				for (const h of headers) preserved[h] = row.csvRow[h] ?? '';
				orderedCsvSlots.push({ index: row.csvIndex ?? orderedCsvSlots.length, row: preserved, writtenCols: new Set() });
				continue;
			}
			let desiredPath: string;
			let title: string;
			if (options.keyProperty === 'file.path') {
				const resolved = sanitizeRelativeNotePath(row.key, folder);
				desiredPath = resolved.path;
				title = resolved.title;
			} else {
				const candidateName = (row.csvRow['file.name'] ?? '').trim() || row.key;
				title = sanitizeFilename(candidateName, 'Synced Note');
				desiredPath = folder ? `${folder}/${title}.md` : `${title}.md`;
			}
			const path = reserveUniquePath(desiredPath);
			const createdBasename = path.split('/').pop()?.replace(/\.md$/i, '') ?? title;
			const fm: Record<string, unknown> = {};
			if (!options.keyProperty.startsWith('file.')) {
				fm[options.keyProperty] = coerceYamlValue(row.key, options.listSeparator);
			}
			const outKey =
				options.keyProperty === 'file.path'
					? path
					: options.keyProperty === 'file.name'
						? createdBasename
						: row.key;
			const writtenCols = new Set<string>();
			if (outKey !== (row.csvRow[options.keyProperty] ?? '').trim()) {
				csvChanged = true;
				writtenCols.add(options.keyProperty);
			}
			const out: Record<string, unknown> = { [options.keyProperty]: outKey };
			for (const p of options.syncedProperties) {
				const raw = row.csvRow[p] ?? '';
				out[p] = raw;
				if (!p.startsWith('file.') && !p.startsWith('formula.') && raw.trim() !== '') {
					const mode = p === 'tags' || p === 'aliases' ? 'list' : 'auto';
					let coerced = coerceYamlValue(raw, options.listSeparator, undefined, mode);
					if ((p === 'tags' || p === 'aliases') && !Array.isArray(coerced)) coerced = [coerced];
					fm[p] = coerced;
				}
			}
			copyExtraCsvCols(out, row.csvRow);
			recordBaseline(outKey, out);
			notesToCreate.push({ path, title: createdBasename, frontmatter: fm });
			orderedCsvSlots.push({ index: row.csvIndex ?? orderedCsvSlots.length, row: out, writtenCols });
			continue;
		}

		if (
			(row.status === 'csv-updated' || row.status === 'vault-updated' || row.status === 'conflict') &&
			row.notePath &&
			row.vaultProps &&
			row.csvRow
		) {
			if (row.status === 'conflict' && options.skipConflicts) {
				skippedConflicts++;
				if (options.previousBaseline?.[row.key]) {
					nextBaseline[row.key] = options.previousBaseline[row.key]!;
				}
				const preserved: Record<string, unknown> = {};
				for (const h of headers) preserved[h] = row.csvRow[h] ?? '';
				orderedCsvSlots.push({ index: row.csvIndex ?? orderedCsvSlots.length, row: preserved, writtenCols: new Set() });
				continue;
			}
			const patch: Record<string, unknown> = {};
			const writtenCols = new Set<string>();
			const out: Record<string, unknown> = {};
			for (const h of headers) {
				out[h] = h in row.csvRow ? row.csvRow[h] : formatCellScalar(row.vaultProps[h], options.listSeparator);
			}
			for (const ch of row.changes) {
				const decision = resolveFieldDecision(ch, options.policy);
				if (decision === 'csv-to-vault') {
					const mode = ch.property === 'tags' || ch.property === 'aliases' ? 'list' : 'auto';
					let coerced = coerceYamlValue(ch.csvValue, options.listSeparator, row.vaultProps[ch.property], mode);
					if ((ch.property === 'tags' || ch.property === 'aliases') && !Array.isArray(coerced) && coerced !== '') {
						coerced = [coerced];
					}
					patch[ch.property] = coerced;
				} else {
					const finalVal = ch.vaultValue === '' && ch.csvValue !== '' ? ch.csvValue : ch.vaultValue;
					if (finalVal !== (row.csvRow[ch.property] ?? '').trim()) {
						csvChanged = true;
						writtenCols.add(ch.property);
						out[ch.property] = finalVal;
					}
				}
			}
			copyExtraCsvCols(out, row.csvRow);
			recordBaseline(row.key, out);
			if (Object.keys(patch).length > 0) {
				notesToUpdate.push({ path: row.notePath, patch });
			}
			orderedCsvSlots.push({ index: row.csvIndex ?? orderedCsvSlots.length, row: out, writtenCols });
		}
	}

	// Preserve any blank-key or duplicate-key CSV rows in their original positions without modifying cells.
	for (const entry of diff.skippedCsvEntries) {
		const preserved: Record<string, unknown> = {};
		for (const h of headers) {
			preserved[h] = entry.row[h] ?? '';
		}
		orderedCsvSlots.push({ index: entry.index, row: preserved, writtenCols: new Set() });
	}

	orderedCsvSlots.sort((a, b) => a.index - b.index);
	const allSlots = [...orderedCsvSlots, ...appendedVaultRows];
	const mergedCsvRows: Record<string, unknown>[] = [];
	const writtenCsvCells = new Set<string>();
	allSlots.forEach((slot, rowIdx) => {
		mergedCsvRows.push(slot.row);
		for (const col of slot.writtenCols) {
			writtenCsvCells.add(`${rowIdx}:${col}`);
		}
	});

	return {
		notesToCreate,
		notesToUpdate,
		mergedCsvHeaders: headers,
		mergedCsvRows,
		writtenCsvCells,
		skippedExistingOutsideView,
		skippedConflicts,
		csvChanged,
		nextBaseline,
	};
}
