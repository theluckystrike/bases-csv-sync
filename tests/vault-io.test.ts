import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from 'obsidian-test-mocks/obsidian';
import { TFile } from 'obsidian';
import {
	applyPlannedNoteImports,
	applyTwoWayNoteChanges,
	collectVaultNoteRows,
	writeVaultTextFile,
} from '../src/vault-io';
import { buildTwoWayMergePlan, computeTwoWayDiff, planCsvImport, prepareBaseViewExport, resolveFieldDecision } from '../src/sync-engine';
import { evaluateBaseFormula, extractPrimaryBaseFolder, parseBaseDocument } from '../src/bases-dialect';
import { coerceYamlValue, formatYamlFrontmatter, serializeCsv, stripFormulaGuard } from '../src/csv';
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

describe('vault I/O, edge cases, and review regressions', () => {
	it('preserves existing note bodies via processFrontMatter when importing CSV rows', async () => {
		const app = App.createConfigured__({
			files: { 'Projects/Alpha.md': '---\nstatus: open\n---\n\n# Body stays\n' },
		});
		const existing = app.vault.getAbstractFileByPath('Projects/Alpha.md');
		const recorded: Array<{ path: string; status: unknown; tags: unknown; code: unknown }> = [];
		const fmSpy = vi.spyOn(app.fileManager, 'processFrontMatter').mockImplementation(async (file, fn) => {
			const fm: Record<string, unknown> =
				file.path === 'Projects/Alpha.md'
					? { status: 'open', tags: ['a', 'b'], code: '123' }
					: {};
			fn(fm);
			recorded.push({ path: file.path, status: fm['status'], tags: fm['tags'], code: fm['code'] });
		});

		const res = await applyPlannedNoteImports(
			app as never,
			[
				{
					path: 'Projects/Alpha.md',
					title: 'Alpha',
					frontmatter: { status: 'done', tags: 'c', code: 456 },
					rawFrontmatter: { status: 'done', tags: 'c', code: '456' },
				},
				{ path: 'Projects/NewNote.md', title: 'NewNote', frontmatter: { status: 'planned' } },
			],
			true,
		);
		expect(res).toEqual({ created: 1, updated: 1, skipped: 0, failed: 0 });
		expect(fmSpy).toHaveBeenCalledWith(existing, expect.any(Function));
		expect(recorded).toEqual([
			{ path: 'Projects/Alpha.md', status: 'done', tags: ['c'], code: '456' },
			{ path: 'Projects/NewNote.md', status: 'planned', tags: undefined, code: undefined },
		]);
		expect(app.vault.getAbstractFileByPath('Projects/NewNote.md')).toBeInstanceOf(TFile);
	});

	it('preserves raw frontmatter tag casing and separates inline tags into file.tags', () => {
		const app = App.createConfigured__({
			files: { 'Notes/A.md': '---\ntags:\n  - Work\n  - Q1\n---\n#urgent\n' },
		});
		vi.spyOn(app.metadataCache, 'getFileCache').mockReturnValue({
			frontmatter: { tags: ['Work', 'Q1'] },
			tags: [
				{
					tag: '#urgent',
					position: {
						start: { line: 4, col: 0, offset: 0 },
						end: { line: 4, col: 7, offset: 7 },
					},
				},
			],
		} as never);
		const rows = collectVaultNoteRows(app as never);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.path).toBe('Notes/A.md');
		expect(rows[0]?.props['tags']).toEqual(['Work', 'Q1']);
		expect(rows[0]?.props['file.tags']).toEqual(['work', 'q1', 'urgent']);
		const doc = parseBaseDocument('filters:\n  - file.hasTag("urgent")\n');
		expect(prepareBaseViewExport(rows, doc, null, false).rows).toHaveLength(1);
	});

	it('preserves blank-key CSV rows, duplicate-key CSV rows, and extra formula columns during two-way sync', () => {
		const diff = computeTwoWayDiff(
			[
				{ id: 'Alpha', path: 'Projects/Alpha.md', props: { id: 'P-1', status: 'open', owner: '' } },
				{ id: 'NoId', path: 'Projects/NoId.md', props: { status: 'open' } },
			],
			[
				{ id: 'P-1', status: 'review', owner: 'Ada', 'formula.budget': '1200' },
				{ id: '', status: 'draft', owner: 'Blank', 'formula.budget': '0' },
				{ id: 'P-1', status: 'dup', owner: 'Dup', 'formula.budget': '99' },
			],
			{ keyProperty: 'id', syncedProperties: ['status', 'owner'], listSeparator: '; ' },
		);

		expect(diff.unmatchedVaultCount).toBe(1);
		expect(diff.skippedCsvRows).toHaveLength(2);
		expect(diff.conflicts).toBe(1);

		const plan = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['status', 'owner'],
			originalCsvHeaders: ['id', 'status', 'owner', 'formula.budget'],
			existingVaultPaths: ['Projects/Alpha.md', 'Projects/NoId.md'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
		});

		expect(plan.mergedCsvHeaders).toEqual(['id', 'status', 'owner', 'formula.budget']);
		expect(plan.mergedCsvRows).toHaveLength(3);
		expect(plan.mergedCsvRows[0]?.['formula.budget']).toBe('1200');
		expect(plan.mergedCsvRows[1]?.['owner']).toBe('Blank');
		expect(plan.mergedCsvRows[2]?.['owner']).toBe('Dup');
	});

	it('creates notes at exact relative file.path without mangling and never overwrites colliding paths', async () => {
		const app = App.createConfigured__({
			files: { 'Projects/Existing.md': '---\nstatus: keep\n---\n' },
		});

		const diff = computeTwoWayDiff(
			[],
			[
				{ 'file.path': 'Projects/Gamma.md', status: 'planned' },
				{ 'file.path': 'Projects/Existing.md', status: 'overwrite-attempt' },
			],
			{ keyProperty: 'file.path', syncedProperties: ['status'], listSeparator: '; ' },
		);

		const plan = buildTwoWayMergePlan(diff, {
			keyProperty: 'file.path',
			syncedProperties: ['status'],
			existingVaultPaths: ['Projects/Existing.md'],
			targetFolder: 'imports',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(plan.notesToCreate.map((n) => n.path)).toEqual(['Projects/Gamma.md', 'Projects/Existing 2.md']);

		const res = await applyTwoWayNoteChanges(app as never, plan);
		expect(res.created).toBe(2);
		expect(res.updated).toBe(0);
	});

	it('sorts negative and decimal numbers and note.-prefixed properties accurately', () => {
		const doc = parseBaseDocument(
			'views:\n  - type: table\n    name: Sorted\n    sort:\n      - property: note.delta\n        direction: ASC\n',
		);
		const prepared = prepareBaseViewExport(
			[
				{ path: 'a.md', title: 'a', props: { delta: -2 } },
				{ path: 'b.md', title: 'b', props: { delta: -10 } },
				{ path: 'c.md', title: 'c', props: { delta: 1.2 } },
				{ path: 'd.md', title: 'd', props: { delta: 1.1 } },
			],
			doc,
			doc.views[0]!,
			false,
		);
		expect(prepared.rows.map((r) => r.props['delta'])).toEqual([-10, -2, 1.1, 1.2]);
	});

	it('handles subtraction without spaces, empty equality filters, and YAML dash scalars', () => {
		expect(evaluateBaseFormula('hours-1', { hours: 10 })).toBe(9);
		expect(evaluateBaseFormula('tags == ""', { tags: ['a'] })).toBe(false);
		const doc = parseBaseDocument('filters:\n  - status == ""\n');
		expect(doc.unsupportedFilters).toEqual([]);
		expect(doc.filterAst).not.toBeNull();
		expect(formatYamlFrontmatter({ note: '- bullet' })).toContain('note: "- bullet"');
	});

	it('enforces Pro gates for free users and aborts missing .base profiles when Pro is active', async () => {
		const app = App.createConfigured__({
			files: { 'exports/test.csv': 'id,status\nP-1,open\n' },
		});
		const plugin = new BasesCsvSyncPlugin(app as never, manifest as never);
		await plugin.onload();

		expect(
			await plugin.saveSyncProfile({
				name: 'Test',
				basePath: 'Missing.base',
				viewName: '',
				csvPath: 'exports/test.csv',
				keyProperty: 'id',
				targetFolder: 'Projects',
				mergePolicy: 'csv-wins',
				includeFormulas: false,
				format: 'csv',
			}),
		).toBe(false);
		expect(await plugin.runAllSyncProfiles()).toBe(0);

		// Enable Pro via facade seam and verify missing .base file aborts cleanly instead of syncing entire vault
		bindPro(fakeProManager(true) as never);
		const ok = await plugin.runSyncProfile({
			id: 'p1',
			name: 'Missing base profile',
			basePath: 'Missing.base',
			viewName: '',
			csvPath: 'exports/test.csv',
			keyProperty: 'id',
			targetFolder: 'Projects',
			mergePolicy: 'csv-wins',
			includeFormulas: false,
			format: 'csv',
		});
		expect(ok).toBe(false);

		// Verify writeVaultTextFile creates new export cleanly
		const out = await writeVaultTextFile(app as never, 'exports/out.json', '[]\n');
		expect(out.path).toBe('exports/out.json');

		// Verify export-mode CSV profile runs one-way export with formulas without requiring existing CSV
		const expOk = await plugin.runSyncProfile({
			id: 'p2',
			name: 'Export CSV profile',
			mode: 'export',
			basePath: 'All notes',
			viewName: '',
			csvPath: 'exports/fresh.csv',
			keyProperty: 'file.name',
			targetFolder: 'Projects',
			mergePolicy: 'csv-wins',
			includeFormulas: false,
			format: 'csv',
		});
		expect(expOk).toBe(true);
		expect(app.vault.getAbstractFileByPath('exports/fresh.csv')).toBeInstanceOf(TFile);

		plugin.onunload();
	});

	it('respects vault-updated and csv-updated rows without wiping non-empty values', () => {
		const diff = computeTwoWayDiff(
			[
				{ id: 'A', path: 'A.md', props: { id: '1', note: 'Keep me' } },
				{ id: 'B', path: 'B.md', props: { id: '2', note: '' } },
			],
			[
				{ id: '1', note: '' },
				{ id: '2', note: 'From CSV' },
			],
			{ keyProperty: 'id', syncedProperties: ['note'], listSeparator: '; ' },
		);
		expect(diff.vaultUpdated).toBe(1);
		expect(diff.csvUpdated).toBe(1);
		const plan = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['note'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(plan.notesToUpdate).toEqual([{ path: 'B.md', patch: { note: 'From CSV' } }]);
		expect(plan.mergedCsvRows.find((r) => r['id'] === '1')?.['note']).toBe('Keep me');
	});

	it('evaluates method calls on numeric literals and normalizes .title() casing', () => {
		expect(evaluateBaseFormula('100.toFixed(2)', {})).toBe('100.00');
		expect(evaluateBaseFormula('3.1415.round(2)', {})).toBe(3.14);
		expect(evaluateBaseFormula('"HELLO WORLD".title()', {})).toBe('Hello World');
	});

	it('round-trips formula-guarded handles and phones, extracts base folder, and preserves unknown data.json keys', async () => {
		expect(stripFormulaGuard("'@alice")).toBe('@alice');
		expect(stripFormulaGuard("'+1-555-0100")).toBe('+1-555-0100');
		expect(stripFormulaGuard("'normal")).toBe("'normal");
		expect(coerceYamlValue("'@alice")).toBe('@alice');

		const doc = parseBaseDocument('filters:\n  and:\n    - file.inFolder("Projects")\n');
		expect(extractPrimaryBaseFolder(doc.filterAst)).toBe('Projects');

		const diff = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1', handle: '@alice' } }],
			[{ id: '1', handle: "'@alice" }],
			{ keyProperty: 'id', syncedProperties: ['handle'], listSeparator: '; ' },
		);
		expect(diff.unchanged).toBe(1);
		expect(diff.conflicts).toBe(0);

		const app = App.createConfigured__({});
		const plugin = new BasesCsvSyncPlugin(app as never, manifest as never);
		let stored: Record<string, unknown> = { helloSeenVersion: '1.0.0' };
		vi.spyOn(plugin, 'loadData').mockImplementation(() => Promise.resolve(stored));
		vi.spyOn(plugin, 'saveData').mockImplementation((data) => {
			stored = data as Record<string, unknown>;
			return Promise.resolve();
		});
		await plugin.saveSettings();
		expect(stored['helloSeenVersion']).toBe('1.0.0');
	});

	it('is idempotent across repeated two-way syncs with sanitized file.name keys and preserves arrays and non-blank fields', () => {
		// Run 1: CSV has "Q1: Plan" -> creates "Projects/Q1 Plan.md" and writes "Q1 Plan" back to CSV
		const diff1 = computeTwoWayDiff([], [{ 'file.name': 'Q1: Plan', status: 'open' }], {
			keyProperty: 'file.name',
			syncedProperties: ['status'],
			listSeparator: '; ',
		});
		const plan1 = buildTwoWayMergePlan(diff1, {
			keyProperty: 'file.name',
			syncedProperties: ['status'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(plan1.notesToCreate.map((n) => n.path)).toEqual(['Projects/Q1 Plan.md']);
		expect(plan1.mergedCsvRows[0]?.['file.name']).toBe('Q1 Plan');

		// Run 2: vault now has Projects/Q1 Plan.md and CSV has "Q1 Plan" -> 0 notes created
		const diff2 = computeTwoWayDiff(
			[{ id: 'Q1 Plan', path: 'Projects/Q1 Plan.md', props: { 'file.name': 'Q1 Plan', status: 'open' } }],
			plan1.mergedCsvRows.map((r) => ({ 'file.name': String(r['file.name']), status: String(r['status']) })),
			{ keyProperty: 'file.name', syncedProperties: ['status'], listSeparator: '; ' },
		);
		const plan2 = buildTwoWayMergePlan(diff2, {
			keyProperty: 'file.name',
			syncedProperties: ['status'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(plan2.notesToCreate).toHaveLength(0);
		expect(diff2.unchanged).toBe(1);

		// Conflict row with blank CSV cell and single-item list edit preserves non-blank vault field and array type
		const diff3 = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1', status: 'open', notes: 'Keep', tags: ['work', 'q1'] } }],
			[{ id: '1', status: 'done', notes: '', tags: 'urgent' }],
			{ keyProperty: 'id', syncedProperties: ['status', 'notes', 'tags'], listSeparator: '; ' },
		);
		const plan3 = buildTwoWayMergePlan(diff3, {
			keyProperty: 'id',
			syncedProperties: ['status', 'notes', 'tags'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(plan3.notesToUpdate).toEqual([
			{ path: 'A.md', patch: { status: 'done', tags: ['urgent'] } },
		]);
		expect(plan3.mergedCsvRows[0]?.['notes']).toBe('Keep');

		// CSV-only key that already exists outside the filtered view is skipped instead of duplicated
		const diff4 = computeTwoWayDiff([], [{ id: 'P-99', status: 'open' }], {
			keyProperty: 'id',
			syncedProperties: ['status'],
			listSeparator: '; ',
		});
		const plan4 = buildTwoWayMergePlan(diff4, {
			keyProperty: 'id',
			syncedProperties: ['status'],
			allVaultKeys: new Set(['P-99']),
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(plan4.notesToCreate).toHaveLength(0);
		expect(plan4.skippedExistingOutsideView).toBe(1);
	});

	it('blocks two-way sync on unsupported filters, parses flow-list order, evaluates .length, and guards CSV blanks and types', async () => {
		// 1. Flow-list order and nested name/type safety + yamlParser path
		const flowYaml = [
			'views:',
			'  - type: table',
			'    name: Compact',
			'    columnSize:',
			'      name: 200',
			'    order: [file.name, status, hours]',
		].join('\n');
		const docFallback = parseBaseDocument(flowYaml);
		expect(docFallback.views[0]?.name).toBe('Compact');
		expect(docFallback.views[0]?.order).toEqual(['file.name', 'status', 'hours']);

		const docParsed = parseBaseDocument(flowYaml, () => ({
			views: [{ type: 'table', name: 'Compact', order: ['file.name', 'status', 'hours'] }],
		}));
		expect(docParsed.views[0]?.order).toEqual(['file.name', 'status', 'hours']);

		// 2. .length evaluation in Bases formulas
		expect(evaluateBaseFormula('tags.length', { tags: ['a', 'b', 'c'] })).toBe(3);
		expect(evaluateBaseFormula('title.length', { title: 'Hello' })).toBe(5);

		// 3. CSV-side blank guard under vault-wins and original CSV row order preservation
		const diff = computeTwoWayDiff(
			[
				{ id: 'A', path: 'A.md', props: { id: '2', status: 'open', note: '', active: true } },
				{ id: 'B', path: 'B.md', props: { id: '1', status: 'done', note: 'v', active: false } },
			],
			[
				{ id: '1', status: 'done', note: 'v', active: 'FALSE' },
				{ id: '', status: 'blank-key-row', note: 'stay-in-middle', active: '' },
				{ id: '2', status: 'review', note: 'keep-csv-note', active: 'TRUE' },
			],
			{ keyProperty: 'id', syncedProperties: ['status', 'note', 'active'], listSeparator: '; ' },
		);
		// TRUE/FALSE case-insensitive match means row 1 is unchanged
		expect(diff.unchanged).toBe(1);
		const plan = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['status', 'note', 'active'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'vault-wins',
		});
		// Original CSV row order preserved (1, blank, 2) and CSV note not wiped by blank vault note
		expect(plan.mergedCsvRows.map((r) => r['id'])).toEqual(['1', '', '2']);
		expect(plan.mergedCsvRows[2]?.['note']).toBe('keep-csv-note');

		// 4. Type-aware coercion keeps prose strings with "; " and >15-digit numeric IDs as strings
		expect(coerceYamlValue('Step 1; step 2', '; ', 'Existing prose')).toBe('Step 1; step 2');
		expect(coerceYamlValue('123456789012345678')).toBe('123456789012345678');

		// 5. Unsupported base filter blocks two-way runSyncProfile
		const app = App.createConfigured__({
			files: {
				'Unsupported.base': 'filters:\n  - file.hasProperty("custom")\n',
				'exports/sync.csv': 'id,status\n1,open\n',
			},
		});
		const plugin = new BasesCsvSyncPlugin(app as never, manifest as never);
		await plugin.onload();
		bindPro(fakeProManager(true) as never);
		const ok = await plugin.runSyncProfile({
			id: 'p-unsup',
			name: 'Unsupported base',
			mode: 'two-way',
			basePath: 'Unsupported.base',
			viewName: '',
			csvPath: 'exports/sync.csv',
			keyProperty: 'id',
			targetFolder: 'Projects',
			mergePolicy: 'csv-wins',
			includeFormulas: false,
			format: 'csv',
		});
		expect(ok).toBe(false);
		plugin.onunload();
	});

	it('uses three-way sync snapshots to preserve vault edits, skips batch conflicts, and handles missing numeric formula props', () => {
		// Vault changed status open -> done; CSV stayed open; baseline was open -> vault-updated (wins even under csv-wins!)
		const baseline = { '1': { status: 'open', hours: '10' } };
		const diff = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1', status: 'done', hours: 10 } }],
			[{ id: '1', status: 'open', hours: '10' }],
			{ keyProperty: 'id', syncedProperties: ['status', 'hours'], listSeparator: '; ', baseline },
		);
		expect(diff.vaultUpdated).toBe(1);
		expect(diff.conflicts).toBe(0);
		const plan = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['status', 'hours'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(plan.notesToUpdate).toEqual([]);
		expect(plan.mergedCsvRows[0]?.['status']).toBe('done');
		expect(plan.nextBaseline['1']?.['status']).toBe('done');

		// True three-way conflict (vault -> done, csv -> review, baseline -> open) is skipped when skipConflicts is true
		const diffConflict = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1', status: 'done' } }],
			[{ id: '1', status: 'review' }],
			{ keyProperty: 'id', syncedProperties: ['status'], listSeparator: '; ', baseline },
		);
		expect(diffConflict.conflicts).toBe(1);
		const batchPlan = buildTwoWayMergePlan(diffConflict, {
			keyProperty: 'id',
			syncedProperties: ['status'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
			skipConflicts: true,
		});
		expect(batchPlan.skippedConflicts).toBe(1);
		expect(batchPlan.notesToUpdate).toEqual([]);

		// Missing numeric property in formula returns null (not silent 0) and division by zero returns #ERROR
		expect(evaluateBaseFormula('hours + extra + 1', { hours: 5 })).toBeNull();
		expect(String(evaluateBaseFormula('hours / 0', { hours: 5 }))).toContain('#ERROR');
		expect(String(evaluateBaseFormula('hours % 0', { hours: 5 }))).toContain('#ERROR');
	});

	it('keeps unchanged CSV cells verbatim without adding apostrophes, matches preview to merge plan, and imports case-insensitively', async () => {
		// 1. Unchanged CSV cells (@alice, +1 555 0100) stay verbatim even when another row appends to CSV
		const diff = computeTwoWayDiff(
			[
				{ id: 'A', path: 'A.md', props: { id: '1', handle: '@alice', phone: '+1 555 0100' } },
				{ id: 'B', path: 'B.md', props: { id: '2', handle: '@bob', phone: '+1 555 0200' } },
			],
			[{ id: '1', handle: '@alice', phone: '+1 555 0100' }],
			{ keyProperty: 'id', syncedProperties: ['handle', 'phone'], listSeparator: '; ' },
		);
		const plan = buildTwoWayMergePlan(diff, {
			keyProperty: 'id',
			syncedProperties: ['handle', 'phone'],
			targetFolder: 'Contacts',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		const csvOut = serializeCsv(plan.mergedCsvHeaders, plan.mergedCsvRows, {
			guardFormulaInjection: true,
			shouldGuardCell: (rowIdx, header) => plan.writtenCsvCells.has(`${rowIdx}:${header}`),
		});
		// Row 0 (unchanged CSV row) keeps @alice and +1 555 0100 untouched; Row 1 (new from vault) is guarded
		expect(csvOut).toContain('1,@alice,+1 555 0100\n');
		expect(csvOut).toContain("2,'@bob,'+1 555 0200\n");

		// 2. Round-trip on an unchanged CSV reports csvChanged === false (byte-identical)
		const unchangedDiff = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1', handle: '@alice' } }],
			[{ id: '1', handle: '@alice' }],
			{ keyProperty: 'id', syncedProperties: ['handle'], listSeparator: '; ' },
		);
		const unchangedPlan = buildTwoWayMergePlan(unchangedDiff, {
			keyProperty: 'id',
			syncedProperties: ['handle'],
			targetFolder: 'Contacts',
			listSeparator: '; ',
			policy: 'csv-wins',
		});
		expect(unchangedPlan.csvChanged).toBe(false);

		// 3. Shared resolveFieldDecision matches merge plan output for every policy
		const conflictDiff = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1', status: 'open', owner: '' } }],
			[{ id: '1', status: 'review', owner: 'Lin' }],
			{ keyProperty: 'id', syncedProperties: ['status', 'owner'], listSeparator: '; ' },
		);
		const changes = conflictDiff.rows[0]!.changes;
		expect(resolveFieldDecision(changes[0]!, 'vault-wins')).toBe('vault-to-csv');
		expect(resolveFieldDecision(changes[1]!, 'vault-wins')).toBe('csv-to-vault');
		const merged = buildTwoWayMergePlan(conflictDiff, {
			keyProperty: 'id',
			syncedProperties: ['status', 'owner'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'vault-wins',
		});
		expect(merged.notesToUpdate).toEqual([{ path: 'A.md', patch: { owner: 'Lin' } }]);
		expect(merged.mergedCsvRows[0]?.['status']).toBe('open');

		// 4. Case-insensitive path match in applyPlannedNoteImports + per-row error isolation
		const app = App.createConfigured__({
			files: { 'Projects/Alpha.md': '---\nstatus: open\n---\n' },
		});
		vi.spyOn(app.fileManager, 'processFrontMatter').mockImplementation(async (_f, fn) => {
			const fm: Record<string, unknown> = { status: 'open' };
			fn(fm);
		});
		const importRes = await applyPlannedNoteImports(
			app as never,
			[{ path: 'projects/alpha.md', title: 'alpha', frontmatter: { status: 'done' } }],
			true,
		);
		expect(importRes).toEqual({ created: 0, updated: 1, skipped: 0, failed: 0 });
	});

	it('aborts missing named view, reports failed note writes without saving baseline, equates lists/numbers, and wraps single tags', async () => {
		// 1. Single-value tags import becomes a YAML list
		const planned = planCsvImport([{ Title: 'One', Tags: 'work' }], {
			titleColumn: 'Title',
			targetFolder: 'Notes',
			listSeparator: '; ',
			columnMap: { Tags: 'tags' },
		});
		expect(planned[0]?.frontmatter['tags']).toEqual(['work']);

		// 2. Formatted numbers (12 vs 12.0) and list spacing (a;b vs a; b) count as unchanged
		const eqDiff = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1', hours: 12, tags: ['a', 'b'] } }],
			[{ id: '1', hours: '12.0', tags: 'a;b' }],
			{ keyProperty: 'id', syncedProperties: ['hours', 'tags'], listSeparator: '; ' },
		);
		expect(eqDiff.unchanged).toBe(1);
		expect(eqDiff.conflicts).toBe(0);

		// 3. Disjoint per-field edits on same row merge cleanly even with skipConflicts: true
		const disjointDiff = computeTwoWayDiff(
			[{ id: 'A', path: 'A.md', props: { id: '1', status: 'done', hours: 10 } }],
			[{ id: '1', status: 'open', hours: '15' }],
			{
				keyProperty: 'id',
				syncedProperties: ['status', 'hours'],
				listSeparator: '; ',
				baseline: { '1': { status: 'open', hours: '10' } },
			},
		);
		expect(disjointDiff.conflicts).toBe(0);
		const disjointPlan = buildTwoWayMergePlan(disjointDiff, {
			keyProperty: 'id',
			syncedProperties: ['status', 'hours'],
			targetFolder: 'Projects',
			listSeparator: '; ',
			policy: 'csv-wins',
			skipConflicts: true,
		});
		expect(disjointPlan.skippedConflicts).toBe(0);
		expect(disjointPlan.notesToUpdate).toEqual([{ path: 'A.md', patch: { hours: 15 } }]);
		expect(disjointPlan.mergedCsvRows[0]?.['status']).toBe('done');

		// 4. Failed note creation/missing update target populates failedPaths
		const appFail = App.createConfigured__({
			files: { 'Projects/Existing.md': '---\nstatus: keep\n---\n' },
		});
		const failRes = await applyTwoWayNoteChanges(appFail as never, {
			notesToCreate: [{ path: 'Projects/Existing.md', title: 'Existing', frontmatter: { status: 'new' } }],
			notesToUpdate: [{ path: 'Projects/Missing.md', patch: { status: 'done' } }],
			mergedCsvHeaders: ['id'],
			mergedCsvRows: [],
			writtenCsvCells: new Set(),
			skippedExistingOutsideView: 0,
			skippedConflicts: 0,
			csvChanged: false,
			nextBaseline: {},
		});
		expect(failRes.failedPaths).toEqual(['Projects/Existing.md', 'Projects/Missing.md']);

		// 5. Missing named view in two-way runSyncProfile aborts without saving baseline
		const appView = App.createConfigured__({
			files: {
				'Projects.base': 'views:\n  - type: table\n    name: Active\n',
				'exports/sync.csv': 'id,status\n1,open\n',
			},
		});
		const plugin = new BasesCsvSyncPlugin(appView as never, manifest as never);
		await plugin.onload();
		bindPro(fakeProManager(true) as never);
		const saveSnapSpy = vi.spyOn(plugin, 'saveSyncSnapshot');
		const viewOk = await plugin.runSyncProfile({
			id: 'p-missing-view',
			name: 'Missing view',
			mode: 'two-way',
			basePath: 'Projects.base',
			viewName: 'Renamed View',
			csvPath: 'exports/sync.csv',
			keyProperty: 'id',
			targetFolder: 'Projects',
			mergePolicy: 'csv-wins',
			includeFormulas: false,
			format: 'csv',
		});
		expect(viewOk).toBe(false);
		expect(saveSnapSpy).not.toHaveBeenCalled();
		plugin.onunload();
	});
});
