// The Pro features of this plugin, one line each. The "What Pro adds" window, the README Pro section and notemods.com
// use these lines word for word. Each gate is a text of the Pro check in src; tests/what-pro.test.ts checks it.
// No imports with code: tools and tests read this file as plain data.
import type { WhatProFeature } from './license/github-obsidian';

export const PRO_FEATURES: WhatProFeature[] = [
	{
		id: 'two-way-sync',
		line: 'Run two-way diff and merge sync between a base view and a CSV file with conflict policies.',
		gate: { file: 'src/main.ts', text: "proNotice('Two-way diff and merge sync needs Pro.')" },
	},
	{
		id: 'sync-profiles',
		line: 'Save named sync profiles in settings and re-sync all profiles in one command.',
		gate: { file: 'src/main.ts', text: "proNotice('Saved sync profiles need Pro.')" },
	},
	{
		id: 'formula-export',
		line: 'Evaluate Obsidian Bases formulas during export and include computed formula columns.',
		gate: { file: 'src/export-modal.ts', text: "proNotice('Computed formula-value export needs Pro.')" },
	},
	{
		id: 'json-tsv-export',
		line: 'Export any base view to structured JSON or tab-separated TSV alongside CSV.',
		gate: { file: 'src/export-modal.ts', text: "proNotice('JSON and TSV export formats need Pro.')" },
	},
];
