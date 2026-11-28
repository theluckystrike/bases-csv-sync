import { describe, expect, it } from 'vitest';
import vectors from './vectors/bases-csv-sync.json';
import * as csv from '../src/csv';
import * as dialect from '../src/bases-dialect';
import * as engine from '../src/sync-engine';

interface VectorCase {
	name: string;
	module: 'csv' | 'bases-dialect' | 'sync-engine';
	function: string;
	args: unknown[];
	expected: unknown;
}

describe('golden vectors (packages/spec/vectors/bases-csv-sync.json)', () => {
	const cases = vectors.cases as VectorCase[];

	it('has at least 10 golden vector cases', () => {
		expect(cases.length).toBeGreaterThanOrEqual(10);
	});

	for (const c of cases) {
		it(c.name, () => {
			if (c.module === 'bases-dialect' && c.function === 'parseBaseDocument') {
				const doc = dialect.parseBaseDocument(c.args[0] as string);
				expect({
					formulaNames: Object.keys(doc.formulas),
					viewNames: doc.views.map((v) => v.name),
					firstViewOrder: doc.views[0]?.order ?? [],
					unsupportedCount: doc.unsupportedFilters.length,
				}).toEqual(c.expected);
				return;
			}
			if (c.module === 'sync-engine' && c.function === 'computeTwoWayDiff') {
				const fn = engine.computeTwoWayDiff as (...args: unknown[]) => ReturnType<typeof engine.computeTwoWayDiff>;
				const res = fn(...c.args);
				expect({
					unchanged: res.unchanged,
					changed: res.changed,
					csvOnly: res.csvOnly,
					vaultOnly: res.vaultOnly,
				}).toEqual(c.expected);
				return;
			}
			const mod = c.module === 'csv' ? csv : c.module === 'bases-dialect' ? dialect : engine;
			const fn = (mod as Record<string, (...args: unknown[]) => unknown>)[c.function];
			expect(typeof fn).toBe('function');
			expect(fn!(...c.args)).toEqual(c.expected);
		});
	}
});
