import { describe, expect, it } from 'vitest';
import {
	evaluateBaseFormula,
	evaluateFilterNode,
	evaluateRowFormulas,
	parseBaseDocument,
	type BaseNoteRow,
} from '../src/bases-dialect';

const SAMPLE_BASE = [
	'filters:',
	'  and:',
	'    - file.inFolder("Projects")',
	'    - status != "archived"',
	'formulas:',
	'  budget: "(hours * rate).round(2)"',
	'  band: \'if(hours >= 10, "large", "small")\'',
	'  tag_count: "tags.length"',
	'views:',
	'  - type: table',
	'    name: Active Projects',
	'    filters:',
	'      and:',
	'        - priority >= 2',
	'    order:',
	'      - file.name',
	'      - status',
	'      - formula.budget',
	'    sort:',
	'      - property: hours',
	'        direction: DESC',
].join('\n');

describe('Obsidian Bases dialect parser and formula engine', () => {
	it('parses top-level filters, formulas, and view order/sort/filters', () => {
		const doc = parseBaseDocument(SAMPLE_BASE);
		expect(Object.keys(doc.formulas)).toEqual(['budget', 'band', 'tag_count']);
		expect(doc.views).toHaveLength(1);
		expect(doc.views[0]?.name).toBe('Active Projects');
		expect(doc.views[0]?.order).toEqual(['file.name', 'status', 'formula.budget']);
		expect(doc.views[0]?.sort).toEqual([{ property: 'hours', direction: 'DESC' }]);
		expect(doc.unsupportedFilters).toEqual([]);
	});

	it('evaluates nested filters including inFolder, hasTag, contains, eq, neq, and cmp', () => {
		const doc = parseBaseDocument(SAMPLE_BASE);
		const rowA: BaseNoteRow = {
			path: 'Projects/Alpha.md',
			title: 'Alpha',
			props: { 'file.folder': 'Projects', status: 'open', priority: 3, tags: ['active'] },
		};
		const rowB: BaseNoteRow = {
			path: 'Projects/Old.md',
			title: 'Old',
			props: { 'file.folder': 'Projects', status: 'archived', priority: 3 },
		};
		const rowC: BaseNoteRow = {
			path: 'Projects/Low.md',
			title: 'Low',
			props: { 'file.folder': 'Projects', status: 'open', priority: 1 },
		};
		expect(evaluateFilterNode(rowA, doc.filterAst)).toBe(true);
		expect(evaluateFilterNode(rowA, doc.views[0]!.filterAst)).toBe(true);
		expect(evaluateFilterNode(rowB, doc.filterAst)).toBe(false);
		expect(evaluateFilterNode(rowC, doc.views[0]!.filterAst)).toBe(false);
	});

	it('evaluates Bases dialect method syntax and if() function', () => {
		expect(evaluateBaseFormula('(hours * rate).round(2)', { hours: 3.5, rate: 99.995 })).toBe(349.98);
		expect(evaluateBaseFormula('title.trim().title()', { title: '  hello world ' })).toBe('Hello World');
		expect(evaluateBaseFormula('tags.contains("urgent")', { tags: ['work', 'urgent'] })).toBe(true);
		expect(evaluateBaseFormula('if(hours > 5 && status == "open", "focus", "later")', { hours: 8, status: 'open' })).toBe('focus');
		expect(evaluateBaseFormula('tags.join(" / ")', { tags: ['a', 'b'] })).toBe('a / b');
	});

	it('rejects JavaScript ternary (? :) syntax per Obsidian Bases dialect', () => {
		const result = evaluateBaseFormula('hours > 5 ? "big" : "small"', { hours: 10 });
		expect(String(result)).toContain('#ERROR');
		expect(String(result)).toContain('if(cond, a, b)');
	});

	it('evaluates chained row formulas in definition order', () => {
		const row: BaseNoteRow = {
			path: 'Projects/Alpha.md',
			title: 'Alpha',
			props: { hours: 12, rate: 50, tags: ['a', 'b'] },
		};
		const out = evaluateRowFormulas(row, {
			subtotal: 'hours * rate',
			total: 'formula.subtotal * 1.1',
		});
		expect(out['formula.subtotal']).toBe(600);
		expect(Math.round(Number(out['formula.total']))).toBe(660);
	});
});
