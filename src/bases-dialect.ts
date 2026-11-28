// Pure Obsidian Bases (.base) YAML parser, filter AST evaluator, and Bases dialect formula engine.
// Follows real Obsidian Bases syntax: method calls and if(cond, a, b), never JS ternary (? :).

export type CmpOp = '>' | '>=' | '<' | '<=';

export type BaseFilterNode =
	| { type: 'and'; items: BaseFilterNode[] }
	| { type: 'or'; items: BaseFilterNode[] }
	| { type: 'not'; items: BaseFilterNode[] }
	| { type: 'inFolder'; folder: string }
	| { type: 'hasTag'; tag: string }
	| { type: 'contains'; prop: string; value: string }
	| { type: 'eq'; prop: string; value: string }
	| { type: 'neq'; prop: string; value: string }
	| { type: 'cmp'; prop: string; op: CmpOp; value: string; numeric: number | null };

export interface BaseSortSpec {
	property: string;
	direction: 'ASC' | 'DESC';
}

export interface BaseViewSpec {
	name: string;
	type: string;
	order: string[];
	sort: BaseSortSpec[];
	limit: number | null;
	filterAst: BaseFilterNode | null;
	unsupportedFilters: string[];
}

export interface BaseDocument {
	filterAst: BaseFilterNode | null;
	formulas: Record<string, string>;
	views: BaseViewSpec[];
	unsupportedFilters: string[];
}

export interface BaseNoteRow {
	path: string;
	title: string;
	props: Record<string, unknown>;
}

const IN_FOLDER_EXPR = /^(!)?\s*file\.inFolder\(\s*["']([^"']+)["']\s*\)$/;
const HAS_TAG_EXPR = /^(!)?\s*file\.hasTag\(\s*["']([^"']+)["']\s*\)$/;
const CONTAINS_EXPR = /^(!)?\s*([A-Za-z0-9_.-]+)\.contains\(\s*["']([^"']*)["']\s*\)$/;
const PROP_EQ_EXPR = /^(!)?\s*([A-Za-z0-9_.-]+)\s*==\s*(?:"([^"]*)"|'([^']*)'|(true|false|-?\d+(?:\.\d+)?))$/i;
const PROP_NEQ_EXPR = /^(!)?\s*([A-Za-z0-9_.-]+)\s*!=\s*(?:"([^"]*)"|'([^']*)'|(true|false|-?\d+(?:\.\d+)?))$/i;
const PROP_CMP_EXPR = /^(!)?\s*([A-Za-z0-9_.-]+)\s*(>=|<=|>|<)\s*(?:"([^"]*)"|'([^']*)'|(-?\d+(?:\.\d+)?))$/;

/** Normalizes a tag string by stripping a leading # and lowercasing. */
export function normalizeTag(raw: string): string {
	return raw.trim().replace(/^#/, '').toLowerCase();
}

function asString(v: unknown): string {
	return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}

function parseNumeric(v: unknown): number | null {
	if (typeof v === 'number') return Number.isFinite(v) ? v : null;
	if (typeof v !== 'string') return null;
	const cleaned = v.trim().replace(/,/g, '');
	if (cleaned === '') return null;
	const n = Number(cleaned);
	return Number.isFinite(n) ? n : null;
}

function unquoteYaml(raw: string): string {
	const t = raw.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
	}
	if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
		return t.slice(1, -1).replace(/''/g, "'");
	}
	return t;
}

function parseLeafExpr(rawExpr: string): BaseFilterNode | null {
	let expr = unquoteYaml(rawExpr).trim();
	if (expr === '' || expr.startsWith('#')) return null;

	let outerNeg = false;
	if (expr.startsWith('!(') && expr.endsWith(')')) {
		outerNeg = true;
		expr = expr.slice(2, -1).trim();
	}

	const wrap = (node: BaseFilterNode, negated: boolean): BaseFilterNode =>
		negated !== outerNeg ? { type: 'not', items: [node] } : node;

	const mFolder = IN_FOLDER_EXPR.exec(expr);
	if (mFolder) {
		const folder = (mFolder[2] ?? '').trim().replace(/^\/+|\/+$/g, '');
		if (!folder) return null;
		return wrap({ type: 'inFolder', folder }, Boolean(mFolder[1]));
	}

	const mTag = HAS_TAG_EXPR.exec(expr);
	if (mTag) {
		const tag = normalizeTag(mTag[2] ?? '');
		if (!tag) return null;
		return wrap({ type: 'hasTag', tag }, Boolean(mTag[1]));
	}

	const mContains = CONTAINS_EXPR.exec(expr);
	if (mContains) {
		const prop = (mContains[2] ?? '').replace(/^note\./, '');
		const value = mContains[3] ?? '';
		if (!prop) return null;
		return wrap({ type: 'contains', prop, value }, Boolean(mContains[1]));
	}

	const mEq = PROP_EQ_EXPR.exec(expr);
	if (mEq) {
		const prop = (mEq[2] ?? '').replace(/^note\./, '');
		const hasVal = mEq[3] !== undefined || mEq[4] !== undefined || mEq[5] !== undefined;
		const value = (mEq[3] ?? mEq[4] ?? mEq[5] ?? '').trim();
		if (!prop || !hasVal) return null;
		return wrap({ type: 'eq', prop, value }, Boolean(mEq[1]));
	}

	const mNeq = PROP_NEQ_EXPR.exec(expr);
	if (mNeq) {
		const prop = (mNeq[2] ?? '').replace(/^note\./, '');
		const hasVal = mNeq[3] !== undefined || mNeq[4] !== undefined || mNeq[5] !== undefined;
		const value = (mNeq[3] ?? mNeq[4] ?? mNeq[5] ?? '').trim();
		if (!prop || !hasVal) return null;
		return wrap({ type: 'neq', prop, value }, Boolean(mNeq[1]));
	}

	const mCmp = PROP_CMP_EXPR.exec(expr);
	if (mCmp) {
		const prop = (mCmp[2] ?? '').replace(/^note\./, '');
		const op = mCmp[3] as CmpOp;
		const value = (mCmp[4] ?? mCmp[5] ?? mCmp[6] ?? '').trim();
		if (!prop || value === '') return null;
		const numeric = mCmp[6] !== undefined ? Number(mCmp[6]) : parseNumeric(value);
		return wrap({ type: 'cmp', prop, op, value, numeric }, Boolean(mCmp[1]));
	}

	return null;
}

interface IndentedLine {
	indent: number;
	text: string;
}

function parseFilterLines(rawLines: string[]): { ast: BaseFilterNode | null; unsupported: string[] } {
	const unsupported: string[] = [];
	const indented: IndentedLine[] = [];
	for (const raw of rawLines) {
		const trimmed = raw.trim();
		if (trimmed === '' || trimmed.startsWith('#')) continue;
		indented.push({ indent: raw.length - raw.trimStart().length, text: trimmed });
	}
	if (indented.length === 0) return { ast: null, unsupported };
	const { nodes } = parseFilterBlock(indented, 0, indented[0]!.indent, unsupported);
	if (nodes.length === 0) return { ast: null, unsupported };
	const ast: BaseFilterNode = nodes.length === 1 ? nodes[0]! : { type: 'and', items: nodes };
	return { ast, unsupported };
}

function parseFilterBlock(
	lines: IndentedLine[],
	startIdx: number,
	minIndent: number,
	unsupported: string[],
	seqOnlyAtMinIndent = false,
): { nodes: BaseFilterNode[]; nextIdx: number } {
	const nodes: BaseFilterNode[] = [];
	let i = startIdx;
	while (i < lines.length) {
		const cur = lines[i]!;
		if (cur.indent < minIndent) break;
		if (seqOnlyAtMinIndent && cur.indent === minIndent && !cur.text.startsWith('- ')) break;

		const groupMatch = /^(?:-\s+)?(and|or|not):\s*(?:#.*)?$/.exec(cur.text);
		if (groupMatch) {
			const op = groupMatch[1] as 'and' | 'or' | 'not';
			const nextLine = lines[i + 1];
			const sameIndentSeq =
				nextLine !== undefined &&
				nextLine.indent === cur.indent &&
				!cur.text.startsWith('- ') &&
				nextLine.text.startsWith('- ');
			const childIndent = sameIndentSeq ? cur.indent : cur.indent + 1;
			const sub = parseFilterBlock(lines, i + 1, childIndent, unsupported, sameIndentSeq);
			i = sub.nextIdx;
			if (sub.nodes.length > 0) {
				nodes.push({ type: op, items: sub.nodes });
			}
			continue;
		}

		const itemText = cur.text.startsWith('- ') ? cur.text.slice(2).trim() : cur.text;
		if (itemText !== '' && !itemText.startsWith('#')) {
			const leaf = parseLeafExpr(itemText);
			if (leaf) nodes.push(leaf);
			else unsupported.push(itemText);
		}
		i++;
	}
	return { nodes, nextIdx: i };
}

function extractTopLevelSection(lines: string[], sectionKey: string): string[] {
	const out: string[] = [];
	const headerRe = new RegExp(`^${sectionKey}:\\s*(.*)$`);
	let active = false;
	for (const line of lines) {
		if (!active) {
			const m = headerRe.exec(line);
			if (m) {
				const inline = (m[1] ?? '').trim();
				if (inline !== '' && !inline.startsWith('#')) {
					out.push(`  - ${inline}`);
					break;
				}
				active = true;
			}
			continue;
		}
		if (line.startsWith('#')) continue;
		if (/^\S/.test(line) && !line.startsWith('- ')) break;
		out.push(line);
	}
	return out;
}

function parseFormulasSection(rawLines: string[]): Record<string, string> {
	const formulas: Record<string, string> = {};
	for (const raw of rawLines) {
		const trimmed = raw.trim();
		if (trimmed === '' || trimmed.startsWith('#')) continue;
		const colonIdx = trimmed.indexOf(':');
		if (colonIdx <= 0) continue;
		const key = trimmed.slice(0, colonIdx).trim();
		const val = unquoteYaml(trimmed.slice(colonIdx + 1));
		if (key !== '' && val !== '') {
			formulas[key] = val;
		}
	}
	return formulas;
}

function parseViewsSection(rawLines: string[]): BaseViewSpec[] {
	const views: BaseViewSpec[] = [];
	const blocks: string[][] = [];
	let current: string[] | null = null;
	let itemIndent = -1;

	for (const line of rawLines) {
		const trimmed = line.trim();
		if (trimmed === '' || trimmed.startsWith('#')) continue;
		const indent = line.length - line.trimStart().length;
		if (trimmed.startsWith('- ') && (itemIndent < 0 || indent === itemIndent)) {
			itemIndent = indent;
			if (current) blocks.push(current);
			current = [`${' '.repeat(indent + 2)}${trimmed.slice(2)}`];
		} else if (current) {
			current.push(line);
		}
	}
	if (current) blocks.push(current);

	for (let idx = 0; idx < blocks.length; idx++) {
		const block = blocks[idx]!;
		let name = `View ${idx + 1}`;
		let type = 'table';
		let limit: number | null = null;
		const order: string[] = [];
		const sort: BaseSortSpec[] = [];
		const filterLines: string[] = [];

		let mode: 'root' | 'order' | 'sort' | 'filters' = 'root';
		let subIndent = 0;

		const rootIndent = block[0] ? block[0].length - block[0].trimStart().length : 0;
		for (const line of block) {
			const trimmed = line.trim();
			const indent = line.length - line.trimStart().length;
			if (mode !== 'root' && indent <= subIndent && !trimmed.startsWith('- ')) {
				mode = 'root';
			}

			if (mode === 'order') {
				if (trimmed.startsWith('- ')) {
					const col = unquoteYaml(trimmed.slice(2)).trim();
					if (col !== '') order.push(col);
					continue;
				}
				mode = 'root';
			} else if (mode === 'sort') {
				if (trimmed.startsWith('- property:')) {
					const prop = unquoteYaml(trimmed.slice('- property:'.length)).trim();
					if (prop) sort.push({ property: prop, direction: 'ASC' });
					continue;
				}
				if (trimmed.startsWith('direction:') && sort.length > 0) {
					const dir = unquoteYaml(trimmed.slice('direction:'.length)).trim().toUpperCase();
					sort[sort.length - 1]!.direction = dir === 'DESC' ? 'DESC' : 'ASC';
					continue;
				}
				if (trimmed.startsWith('property:')) {
					const prop = unquoteYaml(trimmed.slice('property:'.length)).trim();
					if (prop) sort.push({ property: prop, direction: 'ASC' });
					continue;
				}
				if (trimmed.startsWith('- ')) continue;
				mode = 'root';
			} else if (mode === 'filters') {
				filterLines.push(line);
				continue;
			}

			if (indent > rootIndent) continue;

			if (trimmed.startsWith('name:')) {
				const v = unquoteYaml(trimmed.slice('name:'.length)).trim();
				if (v) name = v;
			} else if (trimmed.startsWith('type:')) {
				const v = unquoteYaml(trimmed.slice('type:'.length)).trim();
				if (v) type = v;
			} else if (trimmed.startsWith('limit:')) {
				const n = Number(unquoteYaml(trimmed.slice('limit:'.length)).trim());
				if (Number.isInteger(n) && n > 0) limit = n;
			} else if (/^order:\s*\[(.+)\]\s*(?:#.*)?$/.test(trimmed)) {
				const m = /^order:\s*\[(.+)\]\s*(?:#.*)?$/.exec(trimmed);
				if (m?.[1]) {
					for (const part of m[1].split(',')) {
						const col = unquoteYaml(part).trim();
						if (col !== '') order.push(col);
					}
				}
			} else if (/^order:\s*(?:#.*)?$/.test(trimmed)) {
				mode = 'order';
				subIndent = indent;
			} else if (/^sort:\s*(?:#.*)?$/.test(trimmed)) {
				mode = 'sort';
				subIndent = indent;
			} else if (/^filters:\s*(.*)$/.test(trimmed)) {
				const inline = trimmed.replace(/^filters:\s*/, '').trim();
				if (inline !== '' && !inline.startsWith('#')) {
					filterLines.push(`  - ${inline}`);
				} else {
					mode = 'filters';
					subIndent = indent;
				}
			}
		}

		const parsedFilter = parseFilterLines(filterLines);
		views.push({
			name,
			type,
			order,
			sort,
			limit,
			filterAst: parsedFilter.ast,
			unsupportedFilters: parsedFilter.unsupported,
		});
	}

	return views;
}

function parseFilterObject(raw: unknown, unsupported: string[]): BaseFilterNode | null {
	if (raw === null || raw === undefined) return null;
	if (typeof raw === 'string') {
		const leaf = parseLeafExpr(raw);
		if (leaf) return leaf;
		if (raw.trim() !== '') unsupported.push(raw.trim());
		return null;
	}
	if (Array.isArray(raw)) {
		const items = raw
			.map((item) => parseFilterObject(item, unsupported))
			.filter((n): n is BaseFilterNode => n !== null);
		if (items.length === 0) return null;
		return items.length === 1 ? items[0]! : { type: 'and', items };
	}
	if (typeof raw === 'object') {
		const obj = raw as Record<string, unknown>;
		const nodes: BaseFilterNode[] = [];
		for (const key of ['and', 'or', 'not'] as const) {
			if (key in obj) {
				const child = obj[key];
				const arr = Array.isArray(child) ? child : [child];
				const items = arr
					.map((item) => parseFilterObject(item, unsupported))
					.filter((n): n is BaseFilterNode => n !== null);
				if (items.length > 0) nodes.push({ type: key, items });
			}
		}
		if (nodes.length === 0) return null;
		return nodes.length === 1 ? nodes[0]! : { type: 'and', items: nodes };
	}
	return null;
}

/** Parses an Obsidian `.base` YAML document, using Obsidian's parseYaml when provided. */
export function parseBaseDocument(yamlText: string, yamlParser?: (text: string) => unknown): BaseDocument {
	if (yamlParser) {
		try {
			const parsed = yamlParser(yamlText);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				const doc = parsed as Record<string, unknown>;
				const unsupportedFilters: string[] = [];
				const filterAst = parseFilterObject(doc['filters'], unsupportedFilters);

				const formulas: Record<string, string> = {};
				if (doc['formulas'] && typeof doc['formulas'] === 'object' && !Array.isArray(doc['formulas'])) {
					for (const [k, v] of Object.entries(doc['formulas'] as Record<string, unknown>)) {
						if (typeof v === 'string' && v.trim() !== '') formulas[k] = v.trim();
					}
				}

				const views: BaseViewSpec[] = [];
				if (Array.isArray(doc['views'])) {
					doc['views'].forEach((rawView, idx) => {
						if (!rawView || typeof rawView !== 'object') return;
						const v = rawView as Record<string, unknown>;
						const name = typeof v['name'] === 'string' && v['name'].trim() !== '' ? v['name'].trim() : `View ${idx + 1}`;
						const type = typeof v['type'] === 'string' && v['type'].trim() !== '' ? v['type'].trim() : 'table';
						const order = Array.isArray(v['order'])
							? v['order'].filter((c): c is string => typeof c === 'string' && c.trim() !== '').map((c) => c.trim())
							: [];
						const sort: BaseSortSpec[] = [];
						if (Array.isArray(v['sort'])) {
							for (const s of v['sort']) {
								if (!s || typeof s !== 'object') continue;
								const so = s as Record<string, unknown>;
								if (typeof so['property'] === 'string' && so['property'].trim() !== '') {
									const dir =
										typeof so['direction'] === 'string' && so['direction'].toUpperCase() === 'DESC'
											? 'DESC'
											: 'ASC';
									sort.push({ property: so['property'].trim(), direction: dir });
								}
							}
						}
						const viewUnsupported: string[] = [];
						const viewFilterAst = parseFilterObject(v['filters'], viewUnsupported);
						const rawLimit = typeof v['limit'] === 'number' ? v['limit'] : Number(v['limit']);
						const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : null;
						views.push({
							name,
							type,
							order,
							sort,
							limit,
							filterAst: viewFilterAst,
							unsupportedFilters: viewUnsupported,
						});
					});
				}

				return { filterAst, formulas, views, unsupportedFilters };
			}
		} catch {
			// Fall back to line parser if YAML has syntax quirks.
		}
	}

	const lines = yamlText.split(/\r?\n/);
	const topFilters = parseFilterLines(extractTopLevelSection(lines, 'filters'));
	const formulas = parseFormulasSection(extractTopLevelSection(lines, 'formulas'));
	const views = parseViewsSection(extractTopLevelSection(lines, 'views'));
	return {
		filterAst: topFilters.ast,
		formulas,
		views,
		unsupportedFilters: topFilters.unsupported,
	};
}

function compareValues(actual: unknown, op: CmpOp, targetStr: string, targetNum: number | null): boolean {
	if (actual === undefined || actual === null) return false;
	const actualNum = parseNumeric(actual);
	if (actualNum !== null && targetNum !== null) {
		switch (op) {
			case '>':
				return actualNum > targetNum;
			case '>=':
				return actualNum >= targetNum;
			case '<':
				return actualNum < targetNum;
			case '<=':
				return actualNum <= targetNum;
		}
	}
	const actualStr = asString(actual).trim();
	if (actualStr === '') return false;
	switch (op) {
		case '>':
			return actualStr > targetStr;
		case '>=':
			return actualStr >= targetStr;
		case '<':
			return actualStr < targetStr;
		case '<=':
			return actualStr <= targetStr;
	}
}

/** Extracts the first positive file.inFolder(...) target from a parsed filter AST, if any. */
export function extractPrimaryBaseFolder(node: BaseFilterNode | null): string | null {
	if (!node) return null;
	if (node.type === 'inFolder') return node.folder;
	if (node.type === 'and' || node.type === 'or') {
		for (const child of node.items) {
			const found = extractPrimaryBaseFolder(child);
			if (found) return found;
		}
	}
	return null;
}

/** Evaluates a parsed BaseFilterNode AST against a note row. */
export function evaluateFilterNode(row: BaseNoteRow, node: BaseFilterNode | null): boolean {
	if (!node) return true;
	switch (node.type) {
		case 'and':
			return node.items.every((child) => evaluateFilterNode(row, child));
		case 'or':
			return node.items.some((child) => evaluateFilterNode(row, child));
		case 'not':
			return !node.items.some((child) => evaluateFilterNode(row, child));
		case 'inFolder': {
			const folder = asString(row.props['file.folder']).replace(/^\/+|\/+$/g, '');
			return folder === node.folder || folder.startsWith(`${node.folder}/`);
		}
		case 'hasTag': {
			const tagSource = row.props['file.tags'] ?? row.props['tags'];
			const rowTags = Array.isArray(tagSource)
				? (tagSource as unknown[]).map((t) => normalizeTag(asString(t)))
				: [];
			return rowTags.some((t) => t === node.tag || t.startsWith(`${node.tag}/`));
		}
		case 'contains': {
			const actual = row.props[node.prop];
			if (Array.isArray(actual)) {
				return actual.some((v) => asString(v) === node.value);
			}
			return asString(actual).includes(node.value);
		}
		case 'eq': {
			if (node.prop === 'file.ext') return node.value.toLowerCase() === 'md';
			const actual = row.props[node.prop];
			if (Array.isArray(actual)) {
				return actual.some((v) => asString(v) === node.value);
			}
			return actual !== undefined && actual !== null && asString(actual) === node.value;
		}
		case 'neq': {
			if (node.prop === 'file.ext') return node.value.toLowerCase() !== 'md';
			const actual = row.props[node.prop];
			if (Array.isArray(actual)) {
				return !actual.some((v) => asString(v) === node.value);
			}
			return actual === undefined || actual === null || asString(actual) !== node.value;
		}
		case 'cmp':
			return compareValues(row.props[node.prop], node.op, node.value, node.numeric);
	}
}

export { evaluateBaseFormula, evaluateRowFormulas } from './bases-formula';
