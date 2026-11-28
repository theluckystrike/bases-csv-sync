// Pure Obsidian Bases dialect formula parser (AST) and lazy evaluator.
// Supports short-circuiting if(cond, a, b), &&, ||, method syntax, now(), today(), date(), link(), .format(), .length.
// Explicitly rejects JavaScript ternary (? :) syntax.

type TokenType = 'num' | 'str' | 'ident' | 'op' | 'punct' | 'eof';
interface Token {
	type: TokenType;
	value: string;
}

type ExprNode =
	| { kind: 'lit'; value: unknown }
	| { kind: 'prop'; key: string }
	| { kind: 'unary'; op: '!' | '-' | '+'; expr: ExprNode }
	| { kind: 'binary'; op: string; left: ExprNode; right: ExprNode }
	| { kind: 'call'; name: string; args: ExprNode[] }
	| { kind: 'member'; target: ExprNode; prop: string }
	| { kind: 'method'; target: ExprNode; method: string; args: ExprNode[] };

const TERNARY_ERROR = '#ERROR: ternary syntax (? :) is not valid in Bases; use if(cond, a, b)';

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

function compareValues(actual: unknown, op: '>' | '>=' | '<' | '<=', targetStr: string, targetNum: number | null): boolean {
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

function formatLocalDate(d: Date): string {
	const pad = (n: number): string => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatDatePattern(val: unknown, pattern: string): string {
	const str = asString(val).trim();
	const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
	if (dateOnly) {
		return pattern
			.replace(/YYYY/g, dateOnly[1]!)
			.replace(/MM/g, dateOnly[2]!)
			.replace(/DD/g, dateOnly[3]!)
			.replace(/HH/g, '00')
			.replace(/mm/g, '00');
	}
	const raw = val instanceof Date ? val : new Date(str);
	if (Number.isNaN(raw.getTime())) return str;
	const pad = (n: number): string => String(n).padStart(2, '0');
	return pattern
		.replace(/YYYY/g, String(raw.getFullYear()))
		.replace(/MM/g, pad(raw.getMonth() + 1))
		.replace(/DD/g, pad(raw.getDate()))
		.replace(/HH/g, pad(raw.getHours()))
		.replace(/mm/g, pad(raw.getMinutes()));
}

function tokenizeFormula(expr: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < expr.length) {
		const ch = expr[i]!;
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === '?') {
			throw new Error(TERNARY_ERROR);
		}
		if (ch === '"' || ch === "'") {
			const quote = ch;
			let s = '';
			i++;
			while (i < expr.length && expr[i] !== quote) {
				if (expr[i] === '\\' && i + 1 < expr.length) {
					s += expr[i + 1];
					i += 2;
				} else {
					s += expr[i];
					i++;
				}
			}
			i++;
			tokens.push({ type: 'str', value: s });
			continue;
		}
		if (/\d/.test(ch) || (ch === '.' && /\d/.test(expr[i + 1] ?? ''))) {
			let n = '';
			let hasDot = false;
			while (i < expr.length) {
				const c = expr[i]!;
				if (/\d/.test(c)) {
					n += c;
					i++;
				} else if (c === '.' && !hasDot && /\d/.test(expr[i + 1] ?? '')) {
					hasDot = true;
					n += c;
					i++;
				} else {
					break;
				}
			}
			tokens.push({ type: 'num', value: n });
			continue;
		}
		if (/[A-Za-z_]/.test(ch)) {
			let id = '';
			while (i < expr.length && /[A-Za-z0-9_]/.test(expr[i]!)) {
				id += expr[i];
				i++;
			}
			tokens.push({ type: 'ident', value: id });
			continue;
		}
		const two = expr.slice(i, i + 2);
		if (['==', '!=', '>=', '<=', '&&', '||'].includes(two)) {
			tokens.push({ type: 'op', value: two });
			i += 2;
			continue;
		}
		if ('+-*/%><!'.includes(ch)) {
			tokens.push({ type: 'op', value: ch });
			i++;
			continue;
		}
		if ('(),.'.includes(ch)) {
			tokens.push({ type: 'punct', value: ch });
			i++;
			continue;
		}
		throw new Error(`#ERROR: unexpected token "${ch}"`);
	}
	tokens.push({ type: 'eof', value: '' });
	return tokens;
}

class FormulaAstParser {
	private pos = 0;

	constructor(private readonly tokens: Token[]) {}

	private peek(): Token {
		return this.tokens[this.pos] ?? { type: 'eof', value: '' };
	}

	private next(): Token {
		const t = this.peek();
		if (this.pos < this.tokens.length) this.pos++;
		return t;
	}

	private match(type: TokenType, value?: string): boolean {
		const t = this.peek();
		if (t.type !== type) return false;
		if (value !== undefined && t.value !== value) return false;
		this.pos++;
		return true;
	}

	parse(): ExprNode {
		const node = this.parseOr();
		if (this.peek().type !== 'eof') {
			throw new Error(`#ERROR: unexpected "${this.peek().value}"`);
		}
		return node;
	}

	private parseOr(): ExprNode {
		let left = this.parseAnd();
		while (this.match('op', '||')) {
			left = { kind: 'binary', op: '||', left, right: this.parseAnd() };
		}
		return left;
	}

	private parseAnd(): ExprNode {
		let left = this.parseEquality();
		while (this.match('op', '&&')) {
			left = { kind: 'binary', op: '&&', left, right: this.parseEquality() };
		}
		return left;
	}

	private parseEquality(): ExprNode {
		let left = this.parseComparison();
		while (this.peek().type === 'op' && (this.peek().value === '==' || this.peek().value === '!=')) {
			const op = this.next().value;
			left = { kind: 'binary', op, left, right: this.parseComparison() };
		}
		return left;
	}

	private parseComparison(): ExprNode {
		let left = this.parseAdditive();
		while (this.peek().type === 'op' && ['>', '>=', '<', '<='].includes(this.peek().value)) {
			const op = this.next().value;
			left = { kind: 'binary', op, left, right: this.parseAdditive() };
		}
		return left;
	}

	private parseAdditive(): ExprNode {
		let left = this.parseMultiplicative();
		while (this.peek().type === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
			const op = this.next().value;
			left = { kind: 'binary', op, left, right: this.parseMultiplicative() };
		}
		return left;
	}

	private parseMultiplicative(): ExprNode {
		let left = this.parseUnary();
		while (this.peek().type === 'op' && ['*', '/', '%'].includes(this.peek().value)) {
			const op = this.next().value;
			left = { kind: 'binary', op, left, right: this.parseUnary() };
		}
		return left;
	}

	private parseUnary(): ExprNode {
		if (this.match('op', '!')) return { kind: 'unary', op: '!', expr: this.parseUnary() };
		if (this.match('op', '-')) return { kind: 'unary', op: '-', expr: this.parseUnary() };
		if (this.match('op', '+')) return { kind: 'unary', op: '+', expr: this.parseUnary() };
		return this.parsePostfix();
	}

	private parsePostfix(): ExprNode {
		let node = this.parsePrimary();
		while (this.match('punct', '.')) {
			const member = this.next();
			if (member.type !== 'ident') throw new Error('#ERROR: expected property or method name after "."');
			if (this.match('punct', '(')) {
				node = { kind: 'method', target: node, method: member.value, args: this.parseArgList() };
			} else {
				node = { kind: 'member', target: node, prop: member.value };
			}
		}
		return node;
	}

	private parseArgList(): ExprNode[] {
		const args: ExprNode[] = [];
		if (this.match('punct', ')')) return args;
		do {
			args.push(this.parseOr());
		} while (this.match('punct', ','));
		if (!this.match('punct', ')')) throw new Error('#ERROR: expected ")"');
		return args;
	}

	private parsePrimary(): ExprNode {
		const t = this.peek();
		if (t.type === 'num') {
			this.next();
			return { kind: 'lit', value: Number(t.value) };
		}
		if (t.type === 'str') {
			this.next();
			return { kind: 'lit', value: t.value };
		}
		if (this.match('punct', '(')) {
			const inner = this.parseOr();
			if (!this.match('punct', ')')) throw new Error('#ERROR: expected ")"');
			return inner;
		}
		if (t.type === 'ident') {
			this.next();
			if (t.value === 'true') return { kind: 'lit', value: true };
			if (t.value === 'false') return { kind: 'lit', value: false };
			if (t.value === 'null') return { kind: 'lit', value: null };
			if (this.match('punct', '(')) {
				return { kind: 'call', name: t.value, args: this.parseArgList() };
			}
			if (
				(t.value === 'file' || t.value === 'note' || t.value === 'formula') &&
				this.peek().type === 'punct' &&
				this.peek().value === '.'
			) {
				this.next();
				const prop = this.next();
				if (prop.type !== 'ident') throw new Error('#ERROR: expected identifier after namespace');
				const fullKey = t.value === 'note' ? prop.value : `${t.value}.${prop.value}`;
				return { kind: 'prop', key: fullKey };
			}
			return { kind: 'prop', key: t.value };
		}
		throw new Error(`#ERROR: unexpected "${t.value || 'end of expression'}"`);
	}
}

function evalNode(node: ExprNode, props: Record<string, unknown>): unknown {
	switch (node.kind) {
		case 'lit':
			return node.value;
		case 'prop':
			return props[node.key] ?? null;
		case 'unary': {
			const v = evalNode(node.expr, props);
			if (node.op === '!') return !v;
			if (v === null || v === undefined) return null;
			const n = parseNumeric(v);
			if (n === null) return null;
			return node.op === '-' ? -n : n;
		}
		case 'binary': {
			// Lazy short-circuit evaluation for || and &&
			if (node.op === '||') {
				const l = evalNode(node.left, props);
				return Boolean(l) || Boolean(evalNode(node.right, props));
			}
			if (node.op === '&&') {
				const l = evalNode(node.left, props);
				return Boolean(l) && Boolean(evalNode(node.right, props));
			}
			const left = evalNode(node.left, props);
			const right = evalNode(node.right, props);
			if (node.op === '==' || node.op === '!=') {
				const eq =
					Array.isArray(left) || Array.isArray(right)
						? Array.isArray(left) && Array.isArray(right) && JSON.stringify(left) === JSON.stringify(right)
						: left === right || asString(left) === asString(right);
				return node.op === '==' ? eq : !eq;
			}
			if (node.op === '>' || node.op === '>=' || node.op === '<' || node.op === '<=') {
				return compareValues(left, node.op, asString(right), parseNumeric(right));
			}
			if (node.op === '+') {
				if (typeof left === 'string' || typeof right === 'string') {
					return `${asString(left)}${asString(right)}`;
				}
				if (left === null || right === null) return null;
				const a = parseNumeric(left);
				const b = parseNumeric(right);
				return a === null || b === null ? null : a + b;
			}
			if (left === null || right === null) return null;
			const a = parseNumeric(left);
			const b = parseNumeric(right);
			if (a === null || b === null) return null;
			if (node.op === '-') return a - b;
			if (node.op === '*') return a * b;
			if (node.op === '/') {
				if (b === 0) throw new Error('#ERROR: division by zero');
				return a / b;
			}
			if (node.op === '%') {
				if (b === 0) throw new Error('#ERROR: division by zero');
				return a % b;
			}
			return null;
		}
		case 'call': {
			// Lazy short-circuit evaluation for if(cond, whenTrue, whenFalse)
			if (node.name === 'if') {
				const cond = node.args[0] ? evalNode(node.args[0], props) : false;
				const branch = cond ? node.args[1] : node.args[2];
				return branch ? evalNode(branch, props) : '';
			}
			const evalArgs = node.args.map((a) => evalNode(a, props));
			return applyGlobalFunction(node.name, evalArgs);
		}
		case 'member':
			return applyProperty(evalNode(node.target, props), node.prop);
		case 'method':
			return applyMethod(
				evalNode(node.target, props),
				node.method,
				node.args.map((a) => evalNode(a, props)),
			);
	}
}

function applyGlobalFunction(name: string, args: unknown[]): unknown {
	switch (name) {
		case 'min': {
			const nums = args.map(parseNumeric).filter((n): n is number => n !== null);
			return nums.length > 0 ? Math.min(...nums) : 0;
		}
		case 'max': {
			const nums = args.map(parseNumeric).filter((n): n is number => n !== null);
			return nums.length > 0 ? Math.max(...nums) : 0;
		}
		case 'number':
			return parseNumeric(args[0]) ?? 0;
		case 'string':
			return asString(args[0]);
		case 'now':
			return new Date().toISOString();
		case 'today':
			return formatLocalDate(new Date());
		case 'date': {
			const raw = asString(args[0]).trim();
			if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
			const d = new Date(raw);
			return Number.isNaN(d.getTime()) ? raw : formatLocalDate(d);
		}
		case 'link': {
			const target = asString(args[0]).trim();
			const alias = args[1] !== undefined ? asString(args[1]).trim() : '';
			return alias ? `[[${target}|${alias}]]` : `[[${target}]]`;
		}
		default:
			throw new Error(`#ERROR: unknown function "${name}"`);
	}
}

function applyProperty(target: unknown, prop: string): unknown {
	if (prop === 'length') {
		if (Array.isArray(target)) return target.length;
		return asString(target).length;
	}
	if (target && typeof target === 'object' && !Array.isArray(target)) {
		return (target as Record<string, unknown>)[prop] ?? '';
	}
	return '';
}

function applyMethod(target: unknown, method: string, args: unknown[]): unknown {
	switch (method) {
		case 'lower':
			return asString(target).toLowerCase();
		case 'upper':
			return asString(target).toUpperCase();
		case 'trim':
			return asString(target).trim();
		case 'title':
			return asString(target)
				.toLowerCase()
				.replace(/\b\w/g, (c) => c.toUpperCase());
		case 'contains': {
			const needle = asString(args[0]);
			if (Array.isArray(target)) return target.some((item) => asString(item) === needle);
			return asString(target).includes(needle);
		}
		case 'startsWith':
			return asString(target).startsWith(asString(args[0]));
		case 'endsWith':
			return asString(target).endsWith(asString(args[0]));
		case 'replace':
			return asString(target).split(asString(args[0])).join(asString(args[1]));
		case 'slice': {
			const start = parseNumeric(args[0]) ?? 0;
			const end = args[1] !== undefined ? (parseNumeric(args[1]) ?? undefined) : undefined;
			return asString(target).slice(start, end);
		}
		case 'join':
			return Array.isArray(target) ? target.map(asString).join(asString(args[0] ?? ', ')) : asString(target);
		case 'isEmpty':
			return Array.isArray(target) ? target.length === 0 : asString(target).trim() === '';
		case 'format':
			return formatDatePattern(target, asString(args[0] ?? 'YYYY-MM-DD'));
		case 'round': {
			const n = parseNumeric(target) ?? 0;
			const digits = Math.max(0, Math.min(10, Math.trunc(parseNumeric(args[0]) ?? 0)));
			const factor = 10 ** digits;
			return Math.round(n * factor) / factor;
		}
		case 'floor':
			return Math.floor(parseNumeric(target) ?? 0);
		case 'ceil':
			return Math.ceil(parseNumeric(target) ?? 0);
		case 'abs':
			return Math.abs(parseNumeric(target) ?? 0);
		case 'toFixed': {
			const n = parseNumeric(target) ?? 0;
			const digits = Math.max(0, Math.min(10, Math.trunc(parseNumeric(args[0]) ?? 0)));
			return n.toFixed(digits);
		}
		default:
			throw new Error(`#ERROR: unknown method "${method}"`);
	}
}

/** Evaluates an Obsidian Bases formula expression lazily against a property map. */
export function evaluateBaseFormula(expression: string, props: Record<string, unknown>): unknown {
	const trimmed = expression.trim();
	if (trimmed === '') return '';
	try {
		const tokens = tokenizeFormula(trimmed);
		const ast = new FormulaAstParser(tokens).parse();
		return evalNode(ast, props);
	} catch (err) {
		return err instanceof Error ? err.message : '#ERROR';
	}
}

/** Evaluates all formulas defined in a `.base` document for a single note row (in definition order). */
export function evaluateRowFormulas(
	row: { props: Record<string, unknown> },
	formulas: Record<string, string>,
): Record<string, unknown> {
	const env: Record<string, unknown> = { ...row.props };
	const out: Record<string, unknown> = {};
	for (const [name, expr] of Object.entries(formulas)) {
		const val = evaluateBaseFormula(expr, env);
		const key = `formula.${name}`;
		env[key] = val;
		out[key] = val;
	}
	return out;
}
