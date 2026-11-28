import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { missingGates, whatProModel, whatProUrl } from '../src/license/github-obsidian';
import { PRO_FEATURES } from '../src/pro-features';
import { PRO_UI, SPONSORS } from '../src/pro';
import { SAMPLE_ROWS, whatProFeatures } from '../src/what-pro';
import manifest from '../manifest.json';

const ROOT = join(import.meta.dirname, '..');
const read = (file: string): string | null => {
	try {
		return readFileSync(join(ROOT, file), 'utf8');
	} catch {
		return null;
	}
};

const runDemo = (id: string): HTMLElement => {
	const el = document.createElement('div');
	const f = whatProFeatures().find((x) => x.id === id);
	if (!f) throw new Error(`no feature ${id}`);
	f.demo(el);
	return el;
};

describe('What Pro adds: feature list', () => {
	it('lists the 4 Pro features of the plugin, one line each', () => {
		expect(PRO_FEATURES.map((f) => f.id)).toEqual([
			'two-way-sync',
			'sync-profiles',
			'formula-export',
			'json-tsv-export',
		]);
		for (const f of PRO_FEATURES) expect(f.line).toMatch(/^[A-Z].{20,160}\.$/);
		expect(whatProFeatures().map((f) => f.line)).toEqual(PRO_FEATURES.map((f) => f.line));
	});

	it('each listed feature has its Pro gate in src', () => {
		expect(missingGates(PRO_FEATURES, read)).toEqual([]);
	});

	it('negative control: a listed feature without a gate in src fails the gate check', () => {
		const ghost = {
			id: 'ghost',
			line: 'Sync directly to SQL databases.',
			gate: { file: 'src/main.ts', text: "proNotice('SQL sync needs Pro.')" },
		};
		expect(missingGates([...PRO_FEATURES, ghost], read)).toEqual(['ghost']);
	});

	it('the README Pro section has the same lines and the same price text', () => {
		const readme = read('README.md') ?? '';
		const section = readme.slice(readme.indexOf('\n## Pro\n'));
		expect(section.startsWith('\n## Pro\n')).toBe(true);
		for (const f of PRO_FEATURES) expect(section).toContain(`\n- ${f.line}\n`);
		expect(section).toContain(PRO_UI.priceText);
	});
});

describe('What Pro adds: price and button', () => {
	it('the Sponsor $15 once button opens the one-time tab with metadata_source=<plugin id>-whatpro-all', () => {
		const m = whatProModel(null, { pluginId: manifest.id, features: PRO_FEATURES, priceText: PRO_UI.priceText }, SPONSORS);
		expect(m.sponsorText).toBe('Sponsor $15 once');
		expect(m.sponsorUrl).toBe(
			'https://github.com/sponsors/theluckystrike/sponsorships?tier_id=666162&frequency=one-time&metadata_source=bases-csv-sync-whatpro-all',
		);
		expect(m.sponsorUrl).toBe(whatProUrl(SPONSORS, manifest.id));
		expect(m.priceText).toBe(PRO_UI.priceText);
	});
});

describe('What Pro adds: interactive demos on sample rows', () => {
	it('two-way-sync shows diff summary counts', () => {
		const el = runDemo('two-way-sync');
		expect(el.textContent).toContain('Changed: 1');
		expect(el.textContent).toContain('CSV only: 1');
	});

	it('sync-profiles lists sample profiles', () => {
		const el = runDemo('sync-profiles');
		expect(el.textContent).toContain('Projects weekly sync');
	});

	it('formula-export shows evaluated Bases formula columns', () => {
		const el = runDemo('formula-export');
		expect(el.textContent).toContain('formula.budget');
		expect(el.textContent).toContain('1140');
		expect(el.textContent).toContain('large');
	});

	it('json-tsv-export renders JSON and TSV blocks', () => {
		const el = runDemo('json-tsv-export');
		const blocks = [...el.querySelectorAll('code')].map((c) => c.textContent ?? '');
		expect(blocks[0]).toContain('"file.name": "Alpha"');
		expect(blocks[1]).toContain('file.name\tstatus\thours');
	});

	it('demos do not mutate SAMPLE_ROWS', () => {
		const before = JSON.stringify(SAMPLE_ROWS);
		for (const f of whatProFeatures()) f.demo(document.createElement('div'));
		expect(JSON.stringify(SAMPLE_ROWS)).toBe(before);
	});
});

describe('What Pro adds: entry points', () => {
	const main = read('src/main.ts') ?? '';
	it('has one command and opens the window only from a user action', () => {
		expect(main).toContain("id: 'what-pro-adds'");
		expect(main).toContain('name: WHAT_PRO_TITLE');
		const start = main.indexOf('async onload()');
		const end = main.indexOf('onunload()', start);
		const onload = main.slice(start, end);
		expect(onload).toContain('bindWhatPro(() => this.openWhatPro());');
	});

	it('has the settings button and the notice link', () => {
		expect(read('src/settings.ts')).toContain('sponsorsSettingItemsWithWhatPro(this.plugin.pro, PRO_UI, () => this.plugin.openWhatPro())');
		expect(read('src/pro.ts')).toContain('showProNoticeWithWhatPro(manager, lead, () => whatPro?.());');
	});
});
