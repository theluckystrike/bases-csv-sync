import { describe, expect, it } from 'vitest';
import {
	coerceYamlValue,
	detectDelimiter,
	formatCellScalar,
	formatYamlFrontmatter,
	parseCsv,
	serializeCsv,
} from '../src/csv';

describe('csv parser and serializer', () => {
	it('parses RFC 4180 CSV with BOM, quotes, commas, escaped quotes, and multiline fields', () => {
		const input = '\uFEFFtitle,summary,cost\r\n"A, B","Said ""hello""\nnext line",19.5\r\nPlain,Simple,0\r\n';
		const parsed = parseCsv(input);
		expect(parsed.headers).toEqual(['title', 'summary', 'cost']);
		expect(parsed.rows).toEqual([
			{ title: 'A, B', summary: 'Said "hello"\nnext line', cost: '19.5' },
			{ title: 'Plain', summary: 'Simple', cost: '0' },
		]);
	});

	it('deduplicates repeated column headers cleanly', () => {
		const parsed = parseCsv('tag,tag,\na,b,c\n');
		expect(parsed.headers).toEqual(['tag', 'tag_2', 'column_3']);
		expect(parsed.rows).toEqual([{ tag: 'a', tag_2: 'b', column_3: 'c' }]);
	});

	it('detects comma, tab, and semicolon delimiters', () => {
		expect(detectDelimiter('a,b,c\n1,2,3')).toBe(',');
		expect(detectDelimiter('a\tb\tc\n1\t2\t3')).toBe('\t');
		expect(detectDelimiter('a;b;c\n1;2;3')).toBe(';');
	});

	it('handles Excel sep directive headers and skips blank spreadsheet rows', () => {
		const excelCsv = '\uFEFFsep=;\r\ntitle;status;hours\r\nAlpha;active;12\r\n;;\r\n  ;  ;  \r\nBeta;done;4\r\n';
		const delim = detectDelimiter(excelCsv);
		expect(delim).toBe(';');
		const parsed = parseCsv(excelCsv, delim);
		expect(parsed.headers).toEqual(['title', 'status', 'hours']);
		expect(parsed.rows).toEqual([
			{ title: 'Alpha', status: 'active', hours: '12' },
			{ title: 'Beta', status: 'done', hours: '4' },
		]);
	});

	it('guards spreadsheet formula injection without corrupting negative numbers', () => {
		const out = serializeCsv(
			['name', 'val'],
			[
				{ name: '=cmd', val: -42.5 },
				{ name: '+1+2', val: '@SUM(A1)' },
				{ name: '-foo', val: 'normal' },
			],
			{ guardFormulaInjection: true, includeBom: true },
		);
		expect(out.startsWith('\uFEFF')).toBe(true);
		expect(out).toContain("'=cmd,-42.5");
		expect(out).toContain("'+1+2,'@SUM(A1)");
		expect(out).toContain("'-foo,normal");
	});

	it('coerces YAML values and formats frontmatter safely', () => {
		expect(coerceYamlValue('42')).toBe(42);
		expect(coerceYamlValue('-3.14')).toBe(-3.14);
		expect(coerceYamlValue('true')).toBe(true);
		expect(coerceYamlValue('false')).toBe(false);
		expect(coerceYamlValue('alpha; beta; gamma', '; ', undefined, 'list')).toEqual(['alpha', 'beta', 'gamma']);
		expect(coerceYamlValue('Call Bob; then email', '; ')).toBe('Call Bob; then email');
		expect(coerceYamlValue('plain text')).toBe('plain text');

		const fm = formatYamlFrontmatter({
			status: 'open',
			hours: 12,
			tags: ['q1', 'work'],
			note: 'has: colon',
		});
		expect(fm).toContain('status: open');
		expect(fm).toContain('hours: 12');
		expect(fm).toContain('  - q1');
		expect(fm).toContain('note: "has: colon"');
	});

	it('formats arrays and dates in formatCellScalar', () => {
		expect(formatCellScalar(['a', 'b'], '; ')).toBe('a; b');
		expect(formatCellScalar(new Date('2026-05-01T00:00:00Z'))).toBe('2026-05-01');
		expect(formatCellScalar(null)).toBe('');
	});
});
