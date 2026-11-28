import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from 'obsidian-test-mocks/obsidian';
import { evaluateBaseFormula } from '../src/bases-formula';
import { buildTwoWayMergePlan, computeTwoWayDiff, planCsvImport, prepareBaseViewExport, sanitizeFilename } from '../src/sync-engine';
import { parseBaseDocument } from '../src/bases-dialect';
import { coerceYamlValue, detectDelimiter } from '../src/csv';
import { collectVaultNoteRows } from '../src/vault-io';
import { TwoWaySyncModal } from '../src/sync-modal';
import { bindPro, resetPro } from '../src/pro';
import BasesCsvSyncPlugin from '../src/main';
import manifest from '../manifest.json';

afterEach(() => {
	resetPro();
	vi.restoreAllMocks();
});

function fakeProManager(active: boolean) {
	return {
		isPro: () => active,
		onChange: () => () => {},
		init: () => {},
		refresh: () => Promise.resolve(),
	};
}

describe('Bases formula functions, baseline equivalence, and modal applyMerge', () => {
	it('evaluates date(), today(), now(), link(), and .format() in Bases formulas', () => {
		expect(evaluateBaseFormula('date("2026-04-10T08:30:00Z")', {})).toBe('2026-04-10');
		expect(String(evaluateBaseFormula('today()', {}))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(String(evaluateBaseFormula('now()', {}))).toContain('T');
		expect(evaluateBaseFormula('link("Alpha", "Project Alpha")', {})).toBe('[[Alpha|Project Alpha]]');
		expect(evaluateBaseFormula('link("Alpha")', {})).toBe('[[Alpha]]');
		expect(evaluateBaseFormula('due.format("YYYY/MM/DD")', { due: '2026-05-15T12:00:00Z' })).toBe('2026/05/15');
	});

	it('treats equivalent boolean/numeric baselines (TRUE/10.0) as unchanged so one-sided CSV edits stay csv-updated', () => {
		const diff = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1', done: true, hours: 10 } }],
			[{ id: '1', done: 'FALSE', hours: '15' }],
			{
				keyProperty: 'id',
				syncedProperties: ['done', 'hours'],
				listSeparator: '; ',
				baseline: { '1': { done: 'TRUE', hours: '10.0' } },
			},
		);
		expect(diff.csvUpdated).toBe(1);
		expect(diff.conflicts).toBe(0);
		const plan = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['done', 'hours'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'vault-wins',
			skipConflicts: true,
		});
		expect(plan.skippedConflicts).toBe(0);
		expect(plan.notesToUpdate).toEqual([{ path: 'A.md', patch: { done: false, hours: 15 } }]);
	});

	it('collects file.ctime and file.mtime and wraps single-item tags as list in two-way sync', () => {
		const app = App.createConfigured__({
			files: { 'Notes/A.md': '---\nstatus: open\n---\n' },
		});
		const rows = collectVaultNoteRows(app as never);
		expect(rows).toHaveLength(1);
		expect('file.ctime' in rows[0]!.props).toBe(true);
		expect('file.mtime' in rows[0]!.props).toBe(true);

		const diff = computeTwoWayDiff(
			[{ id: 'A', path: 'Notes/A.md', props: { id: '1' } }],
			[{ id: '1', tags: 'urgent' }],
			{ keyProperty: 'id', syncedProperties: ['tags'], listSeparator: '; ' },
		);
		const plan = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['tags'],
			targetFolder: 'Notes',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(plan.notesToUpdate).toEqual([{ path: 'Notes/A.md', patch: { tags: ['urgent'] } }]);
	});

	it('runs TwoWaySyncModal.applyMerge end-to-end and skips CSV overwrite if a note patch fails', async () => {
		const app = App.createConfigured__({
			files: {
				'Projects.base': 'filters:\n  - file.inFolder("Projects")\nviews:\n  - type: table\n    name: Main\n',
				'Projects/Alpha.md': '---\nid: P-1\nstatus: open\n---\n',
				'exports/projects.csv': 'id,status\nP-1,done\n',
			},
		});
		vi.spyOn(app.metadataCache, 'getFileCache').mockReturnValue({
			frontmatter: { id: 'P-1', status: 'open' },
		} as never);
		const plugin = new BasesCsvSyncPlugin(app as never, manifest as never);
		await plugin.onload();
		bindPro(fakeProManager(true) as never);

		const modal = new TwoWaySyncModal(app as never, plugin);
		(modal as unknown as { selectedBasePath: string }).selectedBasePath = 'Projects.base';
		(modal as unknown as { selectedCsvPath: string }).selectedCsvPath = 'exports/projects.csv';
		(modal as unknown as { keyProperty: string }).keyProperty = 'id';

		// First sync with overwrite requires explicit confirmation inside applyMerge
		expect(await modal.applyMerge()).toBe(false);
		(modal as unknown as { confirmFirstSyncOverwrite: boolean }).confirmFirstSyncOverwrite = true;

		// Simulate note update failure -> applyMerge must return false and not overwrite CSV
		vi.spyOn(app.fileManager, 'processFrontMatter').mockRejectedValueOnce(new Error('disk full'));
		const processSpy = vi.spyOn(app.vault, 'process');
		const failed = await modal.applyMerge();
		expect(failed).toBe(false);
		expect(processSpy).not.toHaveBeenCalled();

		// Succeed when processFrontMatter succeeds
		vi.spyOn(app.fileManager, 'processFrontMatter').mockImplementation(async (_f, fn) => {
			const fm: Record<string, unknown> = { id: 'P-1', status: 'open' };
			fn(fm);
		});
		const ok = await modal.applyMerge();
		expect(ok).toBe(true);
		expect(detectDelimiter('"Name\nFull";Status\nA;open\n')).toBe(';');
		plugin.onunload();
	});

	it('does not resurrect deleted notes or CSV rows when present in baseline, supports column type modes, and sanitizes reserved names', () => {
		// 1. Deleted note (in baseline + CSV, missing in vault) and deleted CSV row (in baseline + vault, missing in CSV)
		const baseline = {
			'P-1': { status: 'open' },
			'P-2': { status: 'done' },
		};
		const diff = computeTwoWayDiff(
			[{ id: 'Beta', path: 'Projects/Beta.md', props: { id: 'P-2', status: 'done' } }],
			[{ id: 'P-1', status: 'open' }],
			{ keyProperty: 'id', syncedProperties: ['status'], listSeparator: '; ', baseline },
		);
		expect(diff.deletedInVault).toBe(1);
		expect(diff.deletedInCsv).toBe(1);
		expect(diff.csvOnly).toBe(0);
		expect(diff.vaultOnly).toBe(0);

		const plan = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['status'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
			previousBaseline: baseline,
		});
		expect(plan.notesToCreate).toHaveLength(0);
		expect(plan.mergedCsvRows).toHaveLength(1);
		expect(plan.mergedCsvRows[0]?.['id']).toBe('P-1');
		// Both deleted-in-vault and deleted-in-csv stay in nextBaseline so a 2nd sync never resurrects them
		expect('P-1' in plan.nextBaseline).toBe(true);
		expect('P-2' in plan.nextBaseline).toBe(true);

		// 2. Column type modes: text keeps prose with "; " as string; list splits "work;urgent" without space
		const imported = planCsvImport(
			[{ Title: 'CON', Desc: 'Fixed login; added tests', Tags: 'work;urgent' }],
			{
				titleColumn: 'Title',
				targetFolder: 'Notes',
				listSeparator: '; ',
				columnMap: { Desc: 'desc', Tags: 'tags' },
				columnTypes: { Desc: 'text', Tags: 'list' },
			},
		);
		expect(imported[0]?.title).toBe('CON note');
		expect(imported[0]?.frontmatter['desc']).toBe('Fixed login; added tests');
		expect(imported[0]?.frontmatter['tags']).toEqual(['work', 'urgent']);
		expect(coerceYamlValue('work;urgent', '; ', ['old'])).toEqual(['work', 'urgent']);
		expect(sanitizeFilename('CON')).toBe('CON note');

		// 3. Date-only ISO string formats without UTC timezone shift
		expect(evaluateBaseFormula('due.format("YYYY-MM-DD")', { due: '2026-05-15' })).toBe('2026-05-15');

		// 4. Case-sensitive Bases .contains() matching
		expect(evaluateBaseFormula('title.contains("Alpha")', { title: 'Alpha Plan' })).toBe(true);
		expect(evaluateBaseFormula('title.contains("alpha")', { title: 'Alpha Plan' })).toBe(false);

		// 5. Lazy if(), &&, || short-circuiting avoids division by zero on untaken branch
		expect(evaluateBaseFormula('if(hours == 0, 0, total / hours)', { hours: 0, total: 100 })).toBe(0);
		expect(evaluateBaseFormula('if(hours > 0, total / hours, 0)', { hours: 4, total: 100 })).toBe(25);
		expect(evaluateBaseFormula('false && (1 / 0 == 1)', {})).toBe(false);
		expect(evaluateBaseFormula('true || (1 / 0 == 1)', {})).toBe(true);

		// 6. European decimal number parsing and tags list coercion on new/updated properties
		expect(coerceYamlValue('12,5', '; ', undefined, 'number')).toBe(12.5);
		expect(coerceYamlValue('1,250.5', '; ', undefined, 'number')).toBe(1250.5);
		const tagDiff = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1' } }],
			[{ id: '1', tags: 'work; urgent' }],
			{ keyProperty: 'id', syncedProperties: ['tags'], listSeparator: '; ' },
		);
		const tagPlan = buildTwoWayMergePlan(tagDiff, {
			keyProperty: 'id',
			syncedProperties: ['tags'],
			targetFolder: 'Notes',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(tagPlan.notesToUpdate).toEqual([{ path: 'A.md', patch: { tags: ['work', 'urgent'] } }]);
		const autoTagsImport = planCsvImport([{ Title: 'T1', Tags: 'work; q1' }], {
			titleColumn: 'Title',
			targetFolder: 'Notes',
			listSeparator: '; ',
			columnMap: { Tags: 'tags' },
			columnTypes: { Tags: 'auto' },
		});
		expect(autoTagsImport[0]?.frontmatter['tags']).toEqual(['work', 'q1']);

		// 7. View limit: restricts exported rows
		const limitedDoc = parseBaseDocument('views:\n  - type: table\n    name: Top 2\n    limit: 2\n');
		expect(limitedDoc.views[0]?.limit).toBe(2);
		const limited = prepareBaseViewExport(
			[
				{ path: 'a.md', title: 'a', props: { status: 'open' } },
				{ path: 'b.md', title: 'b', props: { status: 'open' } },
				{ path: 'c.md', title: 'c', props: { status: 'open' } },
			],
			limitedDoc,
			limitedDoc.views[0]!,
			false,
		);
		expect(limited.rows).toHaveLength(2);

		// 8. Wrong key fallback with >=5 csvOnly rows requires bulk confirmation
		const manyCsvRows = Array.from({ length: 6 }, (_, i) => ({ Name: `Row ${i}`, status: 'open' }));
		const bulkDiff = computeTwoWayDiff([], manyCsvRows, {
			keyProperty: 'Name',
			syncedProperties: ['status'],
			listSeparator: '; ',
		});
		expect(bulkDiff.csvOnly).toBe(6);
	});

	it('persists latest baseline in data.json cleanly across profile deletion and plugin reload', async () => {
		let stored: Record<string, unknown> = {};
		const makePlugin = () => {
			const app = App.createConfigured__({});
			const p = new BasesCsvSyncPlugin(app as never, manifest as never);
			vi.spyOn(p, 'loadData').mockImplementation(() => Promise.resolve(stored));
			vi.spyOn(p, 'saveData').mockImplementation((d) => {
				stored = JSON.parse(JSON.stringify(d)) as Record<string, unknown>;
				return Promise.resolve();
			});
			return p;
		};

		const p1 = makePlugin();
		await p1.onload();
		bindPro(fakeProManager(true) as never);
		await p1.saveSyncProfile({
			name: 'Profile A',
			mode: 'two-way',
			basePath: 'A.base',
			viewName: 'Main',
			csvPath: 'a.csv',
			keyProperty: 'id',
			targetFolder: 'A',
			mergePolicy: 'csv-wins',
			includeFormulas: false,
			format: 'csv',
		});
		await p1.saveSyncProfile({
			name: 'Profile B',
			mode: 'two-way',
			basePath: 'B.base',
			viewName: 'Main',
			csvPath: 'b.csv',
			keyProperty: 'id',
			targetFolder: 'B',
			mergePolicy: 'csv-wins',
			includeFormulas: false,
			format: 'csv',
		});
		await p1.saveSyncSnapshot('A.base', 'Main', 'a.csv', 'id', { '1': { status: 'open' } });
		const idB = p1.settings.profiles.find((x) => x.name === 'Profile B')!.id;
		await p1.deleteSyncProfile(idB);
		await p1.saveSyncSnapshot('A.base', 'Main', 'a.csv', 'id', { '1': { status: 'done' } });
		p1.onunload();

		// Reload plugin and verify latest baseline ('done', not stale 'open') is loaded
		const p2 = makePlugin();
		await p2.onload();
		expect(p2.getSyncSnapshot('A.base', 'Main', 'a.csv', 'id')).toEqual({ '1': { status: 'done' } });
		p2.onunload();
	});
});
