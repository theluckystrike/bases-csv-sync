// "What Pro adds" for this plugin: the Pro lines of pro-features.ts, each with an interactive demo
// running the real sync and formula engines on sample rows inside the modal. Never touches vault files.
import type { App } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { demoText, showWhatProAdds, type WhatProDemoFeature, type WhatProModal } from './license/github-obsidian';
import { parseBaseDocument, type BaseNoteRow } from './bases-dialect';
import { computeTwoWayDiff, exportRows, prepareBaseViewExport } from './sync-engine';
import { PRO_FEATURES } from './pro-features';
import { PRO_UI, SPONSORS } from './pro';

/** Sample project rows for What Pro adds demos. Lives only in this window. */
export const SAMPLE_ROWS: readonly BaseNoteRow[] = [
	{
		path: 'Projects/Alpha.md',
		title: 'Alpha',
		props: { 'file.name': 'Alpha', 'file.path': 'Projects/Alpha.md', 'file.folder': 'Projects', id: 'P-101', status: 'open', hours: 12, rate: 95 },
	},
	{
		path: 'Projects/Beta.md',
		title: 'Beta',
		props: { 'file.name': 'Beta', 'file.path': 'Projects/Beta.md', 'file.folder': 'Projects', id: 'P-102', status: 'done', hours: 8, rate: 110 },
	},
];

const SAMPLE_BASE_YAML = [
	'filters:',
	'  and:',
	'    - file.inFolder("Projects")',
	'formulas:',
	'  budget: "(hours * rate).round(2)"',
	'  tier: \'if(hours >= 10, "large", "standard")\'',
	'views:',
	'  - type: table',
	'    name: Active Projects',
	'    order:',
	'      - file.name',
	'      - status',
	'      - formula.budget',
	'      - formula.tier',
].join('\n');

const DEMOS: Record<string, (el: HTMLElement) => void> = {
	'two-way-sync': (el) => {
		const diff = computeTwoWayDiff(
			SAMPLE_ROWS.map((r) => ({ id: String(r.props['id']), path: r.path, props: r.props })),
			[
				{ id: 'P-101', status: 'review', hours: '12' },
				{ id: 'P-103', status: 'planned', hours: '6' },
			],
			{ keyProperty: 'id', syncedProperties: ['status', 'hours'], listSeparator: '; ' },
		);
		const summary = [
			`Changed: ${diff.changed} (P-101 status: open -> review)`,
			`CSV only: ${diff.csvOnly} (P-103 -> create note)`,
			`Vault only: ${diff.vaultOnly} (P-102 -> append to CSV)`,
		].join('\n');
		demoText(el, 'Two-way diff preview between Projects.base and projects.csv:', summary);
	},
	'sync-profiles': (el) => {
		const profiles = [
			'Profile 1: Projects weekly sync (Projects.base -> exports/projects.csv, policy: csv-wins)',
			'Profile 2: Client billing export (Billing.base -> exports/billing.json, formulas: on)',
		].join('\n');
		demoText(el, 'Saved sync profiles re-run with one command:', profiles);
	},
	'formula-export': (el) => {
		const doc = parseBaseDocument(SAMPLE_BASE_YAML);
		const prepared = prepareBaseViewExport(SAMPLE_ROWS, doc, doc.views[0] ?? null, true);
		const csv = exportRows(prepared.rows, prepared.columns, {
			format: 'csv',
			listSeparator: '; ',
			guardFormulaInjection: true,
			includeBom: false,
		}).trim();
		demoText(el, 'Evaluated Bases formulas (budget and tier) exported to CSV:', csv);
	},
	'json-tsv-export': (el) => {
		const json = exportRows(SAMPLE_ROWS, ['file.name', 'status', 'hours'], {
			format: 'json',
			listSeparator: '; ',
			guardFormulaInjection: false,
			includeBom: false,
		}).trim();
		const tsv = exportRows(SAMPLE_ROWS, ['file.name', 'status', 'hours'], {
			format: 'tsv',
			listSeparator: '; ',
			guardFormulaInjection: true,
			includeBom: false,
		}).trim();
		demoText(el, 'JSON export:', json);
		demoText(el, 'TSV export:', tsv);
	},
};

export function whatProFeatures(): WhatProDemoFeature[] {
	return PRO_FEATURES.map((f) => ({
		...f,
		demo: DEMOS[f.id] ?? ((el: HTMLElement) => void el.createEl('p', { text: f.line })),
	}));
}

export function openWhatPro(app: App, pro: SponsorsManager | null, pluginId: string, pluginName: string): WhatProModal {
	return showWhatProAdds(
		app,
		pro,
		{
			pluginId,
			pluginName,
			features: whatProFeatures(),
			priceText: PRO_UI.priceText,
		},
		SPONSORS,
	);
}
