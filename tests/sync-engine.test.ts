import { describe, expect, it } from 'vitest';
import { parseBaseDocument, type BaseNoteRow } from '../src/bases-dialect';
import {
	buildTwoWayMergePlan,
	computeTwoWayDiff,
	exportRows,
	planCsvImport,
	prepareBaseViewExport,
	sanitizeFilename,
} from '../src/sync-engine';
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/settings';

const ROWS: BaseNoteRow[] = [
	{
		path: 'Projects/Alpha.md',
		title: 'Alpha',
		props: { 'file.name': 'Alpha', 'file.path': 'Projects/Alpha.md', 'file.folder': 'Projects', id: 'P-1', status: 'open', hours: 12, rate: 100 },
	},
	{
		path: 'Projects/Beta.md',
		title: 'Beta',
		props: { 'file.name': 'Beta', 'file.path': 'Projects/Beta.md', 'file.folder': 'Projects', id: 'P-2', status: 'done', hours: 4, rate: 100 },
	},
];

describe('sync engine', () => {
	it('prepares view export with and without Pro formulas and sorts correctly', () => {
		const doc = parseBaseDocument([
			'formulas:',
			'  total: "hours * rate"',
			'views:',
			'  - type: table',
			'    name: Main',
			'    order:',
			'      - file.name',
			'      - status',
			'      - formula.total',
			'    sort:',
			'      - property: hours',
			'        direction: ASC',
		].join('\n'));

		const freePrep = prepareBaseViewExport(ROWS, doc, doc.views[0]!, false);
		expect(freePrep.columns).toEqual(['file.name', 'status']);
		expect(freePrep.rows.map((r) => r.title)).toEqual(['Beta', 'Alpha']);

		const proPrep = prepareBaseViewExport(ROWS, doc, doc.views[0]!, true);
		expect(proPrep.columns).toEqual(['file.name', 'status', 'formula.total']);
		expect(proPrep.rows[0]?.props['formula.total']).toBe(400);
		expect(proPrep.rows[1]?.props['formula.total']).toBe(1200);
	});

	it('exports CSV, TSV, and JSON formats cleanly', () => {
		const csv = exportRows(ROWS, ['file.name', 'status', 'hours'], {
			format: 'csv',
			listSeparator: '; ',
			guardFormulaInjection: true,
			includeBom: false,
		});
		expect(csv).toContain('file.name,status,hours\nAlpha,open,12\nBeta,done,4\n');

		const tsv = exportRows(ROWS, ['file.name', 'status'], {
			format: 'tsv',
			listSeparator: '; ',
			guardFormulaInjection: true,
			includeBom: false,
		});
		expect(tsv).toContain('file.name\tstatus\nAlpha\topen\nBeta\tdone\n');

		const json = exportRows(ROWS, ['file.name', 'hours'], {
			format: 'json',
			listSeparator: '; ',
			guardFormulaInjection: false,
			includeBom: false,
		});
		const parsed = JSON.parse(json) as Array<Record<string, unknown>>;
		expect(parsed).toEqual([
			{ 'file.name': 'Alpha', hours: 12 },
			{ 'file.name': 'Beta', hours: 4 },
		]);
	});

	it('plans CSV import with deduplicated sanitized filenames', () => {
		expect(sanitizeFilename('A/B:C*?')).toBe('A B C');
		const plan = planCsvImport(
			[
				{ Name: 'Task: One', Status: 'open', Hours: '5' },
				{ Name: 'Task: One', Status: 'done', Hours: '3' },
			],
			{
				titleColumn: 'Name',
				targetFolder: 'Inbox',
				listSeparator: '; ',
				columnMap: { Status: 'status', Hours: 'hours' },
			},
		);
		expect(plan.map((p) => p.path)).toEqual(['Inbox/Task One.md', 'Inbox/Task One 2.md']);
		expect(plan[0]?.frontmatter).toEqual({ status: 'open', hours: 5 });
	});

	it('computes two-way diff and builds merge plans for csv-wins, vault-wins, and prefer-non-empty', () => {
		const diff = computeTwoWayDiff(
			[
				{ id: 'P-1', path: 'Projects/Alpha.md', props: { id: 'P-1', status: 'open', owner: '' } },
				{ id: 'P-2', path: 'Projects/Beta.md', props: { id: 'P-2', status: 'done', owner: 'Ada' } },
			],
			[
				{ id: 'P-1', status: 'review', owner: 'Lin' },
				{ id: 'P-3', status: 'new', owner: 'Sam' },
			],
			{ keyProperty: 'id', syncedProperties: ['status', 'owner'], listSeparator: '; ' },
		);
		expect(diff.changed).toBe(1);
		expect(diff.csvOnly).toBe(1);
		expect(diff.vaultOnly).toBe(1);

		const csvWins = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['status', 'owner'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(csvWins.notesToCreate).toHaveLength(1);
		expect(csvWins.notesToCreate[0]?.path).toBe('Projects/P-3.md');
		expect(csvWins.notesToUpdate).toEqual([{ path: 'Projects/Alpha.md', patch: { status: 'review', owner: 'Lin' } }]);
		expect(csvWins.mergedCsvRows).toHaveLength(3);

		const vaultWins = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['status', 'owner'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'vault-wins',
		});
		expect(vaultWins.notesToUpdate).toEqual([{ path: 'Projects/Alpha.md', patch: { owner: 'Lin' } }]);

		const nonEmpty = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['status', 'owner'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'prefer-non-empty',
		});
		expect(nonEmpty.notesToUpdate).toEqual([{ path: 'Projects/Alpha.md', patch: { owner: 'Lin' } }]);
	});

	it('normalizes malformed settings safely', () => {
		const clean = normalizeSettings({
			csvDelimiter: '|' as ',',
			defaultMergePolicy: 'bad' as 'csv-wins',
			profiles: [{ id: 'p1', name: 'Valid', basePath: 'A.base', csvPath: 'a.csv', keyProperty: 'id' } as never, { id: '' } as never],
		});
		expect(clean.csvDelimiter).toBe(DEFAULT_SETTINGS.csvDelimiter);
		expect(clean.defaultMergePolicy).toBe(DEFAULT_SETTINGS.defaultMergePolicy);
		expect(clean.profiles).toHaveLength(1);
	});
});
