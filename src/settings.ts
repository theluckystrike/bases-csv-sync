import { PluginSettingTab, type Setting, type SettingDefinition, type SettingDefinitionItem } from 'obsidian';
import { sponsorsSettingItemsWithWhatPro } from './license/github-obsidian';
import { helloSettingItems } from './hello/settings';
import type { ExportFormat, MergePolicy, SyncProfile, SyncSnapshot } from './sync-engine';
import { PRO_UI, isPro } from './pro';
import type BasesCsvSyncPlugin from './main';

export interface BasesCsvSyncSettings {
	defaultExportFolder: string;
	defaultImportFolder: string;
	csvDelimiter: ',' | ';';
	listSeparator: string;
	includeBom: boolean;
	guardFormulaInjection: boolean;
	defaultMergePolicy: MergePolicy;
	profiles: SyncProfile[];
	syncSnapshots?: Record<string, SyncSnapshot>;
}

export const DEFAULT_SETTINGS: BasesCsvSyncSettings = {
	defaultExportFolder: 'exports',
	defaultImportFolder: 'imports',
	csvDelimiter: ',',
	listSeparator: '; ',
	includeBom: false,
	guardFormulaInjection: true,
	defaultMergePolicy: 'csv-wins',
	profiles: [],
};

const VALID_DELIMITERS: readonly (',' | ';')[] = [',', ';'];
const VALID_POLICIES: readonly MergePolicy[] = ['csv-wins', 'vault-wins', 'prefer-non-empty'];
const VALID_FORMATS: readonly ExportFormat[] = ['csv', 'tsv', 'json'];

function normalizeProfile(raw: unknown): SyncProfile | null {
	if (!raw || typeof raw !== 'object') return null;
	const p = raw as Partial<SyncProfile>;
	const id = typeof p.id === 'string' && p.id.trim() !== '' ? p.id.trim() : '';
	const name = typeof p.name === 'string' && p.name.trim() !== '' ? p.name.trim() : '';
	const basePath = typeof p.basePath === 'string' ? p.basePath.trim() : '';
	const csvPath = typeof p.csvPath === 'string' ? p.csvPath.trim() : '';
	if (!id || !name || !basePath || !csvPath) return null;
	const mergePolicy: MergePolicy = VALID_POLICIES.includes(p.mergePolicy as MergePolicy)
		? (p.mergePolicy as MergePolicy)
		: 'csv-wins';
	const format: ExportFormat = VALID_FORMATS.includes(p.format as ExportFormat)
		? (p.format as ExportFormat)
		: 'csv';
	const mode = p.mode === 'export' || p.mode === 'two-way' ? p.mode : format === 'json' ? 'export' : 'two-way';
	return {
		id,
		name,
		mode,
		basePath,
		viewName: typeof p.viewName === 'string' ? p.viewName.trim() : '',
		csvPath,
		keyProperty: typeof p.keyProperty === 'string' && p.keyProperty.trim() !== '' ? p.keyProperty.trim() : 'file.name',
		targetFolder: typeof p.targetFolder === 'string' ? p.targetFolder.trim() : '',
		mergePolicy,
		includeFormulas: typeof p.includeFormulas === 'boolean' ? p.includeFormulas : false,
		format,
	};
}

/** Repairs malformed or partial saved settings so hand-edited data.json never breaks the plugin. */
export function normalizeSettings(saved: Partial<BasesCsvSyncSettings> | null | undefined): BasesCsvSyncSettings {
	const s = saved ?? {};
	const csvDelimiter = VALID_DELIMITERS.includes(s.csvDelimiter as ',' | ';')
		? (s.csvDelimiter as ',' | ';')
		: DEFAULT_SETTINGS.csvDelimiter;
	const defaultMergePolicy = VALID_POLICIES.includes(s.defaultMergePolicy as MergePolicy)
		? (s.defaultMergePolicy as MergePolicy)
		: DEFAULT_SETTINGS.defaultMergePolicy;
	const listSeparator =
		typeof s.listSeparator === 'string' && s.listSeparator.trim() !== ''
			? s.listSeparator
			: DEFAULT_SETTINGS.listSeparator;

	const seen = new Set<string>();
	const profiles: SyncProfile[] = [];
	if (Array.isArray(s.profiles)) {
		for (const item of s.profiles) {
			const clean = normalizeProfile(item);
			if (clean && !seen.has(clean.id)) {
				seen.add(clean.id);
				profiles.push(clean);
			}
		}
	}

	const syncSnapshots: Record<string, SyncSnapshot> = {};
	if (s.syncSnapshots && typeof s.syncSnapshots === 'object' && !Array.isArray(s.syncSnapshots)) {
		for (const [k, v] of Object.entries(s.syncSnapshots)) {
			if (v && typeof v === 'object' && !Array.isArray(v)) {
				syncSnapshots[k] = v;
			}
		}
	}

	return {
		defaultExportFolder:
			typeof s.defaultExportFolder === 'string' ? s.defaultExportFolder.trim() : DEFAULT_SETTINGS.defaultExportFolder,
		defaultImportFolder:
			typeof s.defaultImportFolder === 'string' ? s.defaultImportFolder.trim() : DEFAULT_SETTINGS.defaultImportFolder,
		csvDelimiter,
		listSeparator,
		includeBom: typeof s.includeBom === 'boolean' ? s.includeBom : DEFAULT_SETTINGS.includeBom,
		guardFormulaInjection:
			typeof s.guardFormulaInjection === 'boolean'
				? s.guardFormulaInjection
				: DEFAULT_SETTINGS.guardFormulaInjection,
		defaultMergePolicy,
		profiles,
		syncSnapshots,
	};
}

export class BasesCsvSyncSettingTab extends PluginSettingTab {
	plugin: BasesCsvSyncPlugin;

	constructor(app: ConstructorParameters<typeof PluginSettingTab>[0], plugin: BasesCsvSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [...this.productSettingDefinitions(), ...helloSettingItems()];
	}

	productSettingDefinitions(): SettingDefinitionItem[] {
		const profileItems: SettingDefinition[] = this.plugin.settings.profiles.map((profile) => {
			const isExport = profile.mode === 'export' || profile.format === 'json';
			const desc = isExport
				? `${profile.basePath} -> ${profile.csvPath} · export (${profile.format.toUpperCase()}${profile.includeFormulas ? ', formulas' : ''})`
				: `${profile.basePath} <-> ${profile.csvPath} · key: ${profile.keyProperty} · ${profile.mergePolicy}`;
			return {
				name: profile.name,
				render: (setting: Setting) => {
					setting.setName(profile.name);
					setting.setDesc(desc);
					setting.addButton((b) =>
						b.setButtonText(isExport ? 'Export now' : 'Sync now').onClick(() => {
							b.setDisabled(true);
							void this.plugin.runSyncProfile(profile).finally(() => b.setDisabled(false));
						}),
					);
					setting.addButton((b) =>
						b
							.setButtonText('Delete')
							.setDestructive()
							.onClick(() => {
								void this.plugin.deleteSyncProfile(profile.id).then((removed) => {
									if (removed) this.update();
								});
							}),
					);
				},
			};
		});

		return [
			...(this.plugin.pro ? sponsorsSettingItemsWithWhatPro(this.plugin.pro, PRO_UI, () => this.plugin.openWhatPro()) : []),
			{
				name: 'Default export folder',
				desc: 'Vault folder where exported CSV, TSV, and JSON files are written.',
				control: {
					type: 'text',
					key: 'defaultExportFolder',
					defaultValue: DEFAULT_SETTINGS.defaultExportFolder,
					placeholder: 'exports',
				},
			},
			{
				name: 'Default import folder',
				desc: 'Vault folder where newly imported Markdown notes are created.',
				control: {
					type: 'text',
					key: 'defaultImportFolder',
					defaultValue: DEFAULT_SETTINGS.defaultImportFolder,
					placeholder: 'imports',
				},
			},
			{
				name: 'CSV delimiter',
				desc: 'Field separator used when exporting CSV files (TSV export is available in Pro).',
				control: {
					type: 'dropdown',
					key: 'csvDelimiter',
					defaultValue: DEFAULT_SETTINGS.csvDelimiter,
					options: {
						',': 'Comma (,)',
						';': 'Semicolon (;)',
					},
				},
			},
			{
				name: 'List value separator',
				desc: 'Separator used to join and split YAML list properties in CSV cells.',
				control: {
					type: 'text',
					key: 'listSeparator',
					defaultValue: DEFAULT_SETTINGS.listSeparator,
					placeholder: '; ',
				},
			},
			{
				name: 'Include UTF-8 BOM',
				desc: 'Prepend a UTF-8 byte order mark so Excel detects Unicode text automatically.',
				control: {
					type: 'toggle',
					key: 'includeBom',
					defaultValue: DEFAULT_SETTINGS.includeBom,
				},
			},
			{
				name: 'Guard spreadsheet formulas',
				desc: 'Prefix cells starting with =, +, -, or @ with an apostrophe to prevent spreadsheet formula injection.',
				control: {
					type: 'toggle',
					key: 'guardFormulaInjection',
					defaultValue: DEFAULT_SETTINGS.guardFormulaInjection,
				},
			},
			{
				name: 'Default merge policy',
				desc: 'Conflict resolution rule used for two-way sync (Pro).',
				control: {
					type: 'dropdown',
					key: 'defaultMergePolicy',
					defaultValue: DEFAULT_SETTINGS.defaultMergePolicy,
					options: {
						'csv-wins': 'CSV wins on conflict',
						'vault-wins': 'Vault wins on conflict',
						'prefer-non-empty': 'Prefer non-empty value',
					},
				},
			},
			{
				type: 'group' as const,
				heading: 'Saved sync profiles',
				items:
					profileItems.length > 0
						? profileItems
						: [
								{
									name: 'No saved sync profiles yet',
									desc: 'Save a profile from Export base view or Two-way base CSV sync (Pro) to run it here in one click.',
								},
							],
			},
			{
				name: 'Pro features',
				desc: isPro()
					? 'Pro is active: two-way diff and merge sync, saved sync profiles, computed formula-value export, and JSON and TSV formats.'
					: 'Free version: one-way base view CSV export and single CSV import into notes with YAML frontmatter. Pro adds two-way diff and merge sync, saved sync profiles, computed formula-value export, and JSON and TSV formats.',
			},
		];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		await super.setControlValue(key, value);
		(this.plugin.settings as unknown as Record<string, unknown>)[key] = value;
		await this.plugin.saveSettings();
		if (key === 'listSeparator' && typeof value === 'string' && value.trim() === '' && this.containerEl?.isConnected) {
			this.update();
		}
	}
}
