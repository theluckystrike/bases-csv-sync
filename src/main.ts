import { Modal, Notice, Plugin, TFile, normalizePath } from 'obsidian';
import { createGitHubSponsors, WHAT_PRO_TITLE } from './license/github-obsidian';
import type { SponsorsManager } from './license/index';
import { setupHello } from './hello/index';
import WHATS_NEW from './whats-new.json';
import { detectDelimiter, formatCellScalar, parseCsv, serializeCsv } from './csv';
import {
	buildTwoWayMergePlan,
	computeTwoWayDiff,
	exportRows,
	prepareBaseViewExport,
	type SyncProfile,
} from './sync-engine';
import {
	applyTwoWayNoteChanges,
	collectVaultNoteRows,
	loadBaseDocument,
	writeVaultTextFile,
} from './vault-io';
import { SPONSORS, bindPro, bindWhatPro, isPro, proNotice, resetPro } from './pro';
import {
	BasesCsvSyncSettingTab,
	DEFAULT_SETTINGS,
	normalizeSettings,
	type BasesCsvSyncSettings,
} from './settings';
import { ExportBaseModal } from './export-modal';
import { ImportCsvModal } from './import-modal';
import { TwoWaySyncModal } from './sync-modal';
import { openWhatPro } from './what-pro';

export default class BasesCsvSyncPlugin extends Plugin {
	settings: BasesCsvSyncSettings = { ...DEFAULT_SETTINGS };
	pro: SponsorsManager | null = null;
	private settingTab: BasesCsvSyncSettingTab | null = null;
	readonly openModals = new Set<Modal>();
	private disposed = false;

	trackModal(modal: Modal): void {
		this.openModals.add(modal);
	}

	untrackModal(modal: Modal): void {
		this.openModals.delete(modal);
	}

	async onload(): Promise<void> {
		// First: "What's new" reads its state before settings load.
		setupHello(this, WHATS_NEW);
		this.disposed = false;
		await this.loadSettings();
		if (this.disposed) return;

		const pro = createGitHubSponsors(this.app, this.manifest.id, SPONSORS, this);
		pro.init();
		this.pro = pro;
		bindPro(pro);
		bindWhatPro(() => this.openWhatPro());

		const tab = new BasesCsvSyncSettingTab(this.app, this);
		this.settingTab = tab;
		this.addSettingTab(tab);
		this.register(pro.onChange(() => tab.update()));

		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!(file instanceof TFile)) return;
				const ext = file.extension.toLowerCase();
				if (ext === 'base') {
					menu.addItem((item) => {
						item
							.setTitle('Export base view to CSV')
							.setIcon('file-spreadsheet')
							.onClick(() => this.openExportModal(file.path));
					});
				} else if (ext === 'csv' || ext === 'tsv') {
					menu.addItem((item) => {
						item
							.setTitle('Import CSV into notes')
							.setIcon('file-input')
							.onClick(() => this.openImportModal(file.path));
					});
				}
			}),
		);

		this.addRibbonIcon('file-spreadsheet', 'Export base view to CSV', () => {
			this.openExportModal();
		});

		this.addCommand({
			id: 'export-base-csv',
			name: 'Export base view to CSV',
			callback: () => this.openExportModal(),
		});

		this.addCommand({
			id: 'import-csv-notes',
			name: 'Import CSV into notes',
			callback: () => this.openImportModal(),
		});

		this.addCommand({
			id: 'two-way-sync',
			name: 'Run two-way base CSV sync',
			callback: () => this.openTwoWaySyncModal(),
		});

		this.addCommand({
			id: 'run-sync-profiles',
			name: 'Run all saved sync profiles',
			callback: () => void this.runAllSyncProfiles(),
		});

		this.addCommand({
			id: 'what-pro-adds',
			name: WHAT_PRO_TITLE,
			callback: () => this.openWhatPro(),
		});

		this.app.workspace.onLayoutReady(() => {
			if (this.disposed) return;
			void pro.refresh();
			this.registerInterval(window.setInterval(() => void pro.refresh(), 6 * 60 * 60 * 1000));
		});
	}

	onunload(): void {
		this.disposed = true;
		for (const modal of Array.from(this.openModals)) {
			modal.close();
		}
		this.openModals.clear();
		resetPro();
	}

	async loadSettings(): Promise<void> {
		const raw = (await this.loadData()) as Partial<BasesCsvSyncSettings> | null;
		this.settings = normalizeSettings(raw);
	}

	async saveSettings(): Promise<void> {
		this.settings = normalizeSettings(this.settings);
		const existing = (await this.loadData()) as Record<string, unknown> | null;
		await this.saveData({ ...(existing ?? {}), ...this.settings });
	}

	openWhatPro(): void {
		openWhatPro(this.app, this.pro, this.manifest.id, this.manifest.name);
	}

	openExportModal(initialBasePath?: string): ExportBaseModal {
		const modal = new ExportBaseModal(this.app, this, initialBasePath);
		modal.open();
		return modal;
	}

	openImportModal(initialCsvPath?: string): ImportCsvModal {
		const modal = new ImportCsvModal(this.app, this, initialCsvPath);
		modal.open();
		return modal;
	}

	openTwoWaySyncModal(): TwoWaySyncModal | null {
		if (!isPro()) {
			proNotice('Two-way diff and merge sync needs Pro.');
			return null;
		}
		const modal = new TwoWaySyncModal(this.app, this);
		modal.open();
		return modal;
	}

	async saveSyncProfile(profile: Omit<SyncProfile, 'id'>): Promise<boolean> {
		if (!isPro()) {
			proNotice('Saved sync profiles need Pro.');
			return false;
		}
		const name = profile.name.trim() || 'Sync profile';
		const id = `profile-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
		this.settings.profiles = [...this.settings.profiles, { ...profile, name, id }];
		await this.saveSettings();
		this.settingTab?.update();
		new Notice(`Saved sync profile "${name}".`);
		return true;
	}

	async deleteSyncProfile(id: string): Promise<boolean> {
		const target = this.settings.profiles.find((p) => p.id === id);
		if (!target) return false;
		this.settings.profiles = this.settings.profiles.filter((p) => p.id !== id);
		const snapId = `${target.basePath}::${target.viewName}::${target.csvPath}::${target.keyProperty}`;
		const stillUsed = this.settings.profiles.some(
			(p) => `${p.basePath}::${p.viewName}::${p.csvPath}::${p.keyProperty}` === snapId,
		);
		if (!stillUsed && this.settings.syncSnapshots) {
			delete this.settings.syncSnapshots[snapId];
		}
		await this.saveSettings();
		return true;
	}

	getSyncSnapshot(
		basePath: string,
		viewName: string,
		csvPath: string,
		keyProperty: string,
	): Record<string, Record<string, string>> | undefined {
		const id = `${basePath}::${viewName}::${csvPath}::${keyProperty}`;
		return this.settings.syncSnapshots?.[id];
	}

	async saveSyncSnapshot(
		basePath: string,
		viewName: string,
		csvPath: string,
		keyProperty: string,
		snapshot: Record<string, Record<string, string>>,
	): Promise<void> {
		const id = `${basePath}::${viewName}::${csvPath}::${keyProperty}`;
		const next: Record<string, Record<string, Record<string, string>>> = {
			...(this.settings.syncSnapshots ?? {}),
			[id]: snapshot,
		};
		const maxSnapshots = Math.max(10, this.settings.profiles.length + 5);
		const keys = Object.keys(next);
		if (keys.length > maxSnapshots) {
			for (const oldKey of keys.slice(0, keys.length - maxSnapshots)) {
				delete next[oldKey];
			}
		}
		this.settings.syncSnapshots = next;
		await this.saveSettings();
	}

	async runSyncProfile(profile: SyncProfile): Promise<boolean> {
		if (!isPro()) {
			proNotice('Saved sync profiles need Pro.');
			return false;
		}
		try {
			const hasNamedBase = profile.basePath.trim() !== '' && profile.basePath !== 'All notes';
			let doc = null;
			if (hasNamedBase) {
				const baseFile = this.app.vault.getAbstractFileByPath(normalizePath(profile.basePath));
				if (!(baseFile instanceof TFile)) {
					new Notice(`Sync profile "${profile.name}": base file not found at ${profile.basePath}. Aborted.`);
					return false;
				}
				doc = await loadBaseDocument(this.app, baseFile);
			}

			const isExportProfile = profile.mode === 'export' || profile.format === 'json';
			const namedView = profile.viewName.trim();
			let view = doc?.views[0] ?? null;
			if (namedView !== '' && doc) {
				const matchedView = doc.views.find((v) => v.name === namedView) ?? null;
				if (!matchedView) {
					if (!isExportProfile) {
						new Notice(
							`Sync profile "${profile.name}": view "${namedView}" not found in ${profile.basePath}. Aborted.`,
						);
						return false;
					}
					new Notice(
						`Export profile "${profile.name}": view "${namedView}" not found in ${profile.basePath}; using first view.`,
					);
				} else {
					view = matchedView;
				}
			}
			const unsupported = [...(doc?.unsupportedFilters ?? []), ...(view?.unsupportedFilters ?? [])];
			if (unsupported.length > 0) {
				new Notice(
					`Profile "${profile.name}": aborted because ${unsupported.length} unsupported base filter(s) cannot be evaluated safely.`,
				);
				return false;
			}
			const allVaultRows = collectVaultNoteRows(this.app);
			const prepared = prepareBaseViewExport(
				allVaultRows,
				doc,
				view,
				profile.includeFormulas,
			);

			// One-way export profile (CSV, TSV, or JSON with optional computed formulas).
			if (isExportProfile) {
				if (!/\.(csv|tsv|json)$/i.test(profile.csvPath)) {
					new Notice(`Profile "${profile.name}": output path must end with .csv, .tsv, or .json. Aborted.`);
					return false;
				}
				const content = exportRows(prepared.rows, prepared.columns, {
					format: profile.format,
					delimiter: this.settings.csvDelimiter,
					listSeparator: this.settings.listSeparator,
					guardFormulaInjection: this.settings.guardFormulaInjection,
					includeBom: this.settings.includeBom,
					includeFormulas: profile.includeFormulas,
				});
				const file = await writeVaultTextFile(this.app, normalizePath(profile.csvPath), content);
				new Notice(`Exported "${profile.name}": ${prepared.rows.length} row(s) written to ${file.path}.`);
				return true;
			}

			const csvFile = this.app.vault.getAbstractFileByPath(normalizePath(profile.csvPath));
			if (!(csvFile instanceof TFile)) {
				new Notice(`Sync profile "${profile.name}": CSV file not found at ${profile.csvPath}.`);
				return false;
			}

			const rawCsv = await this.app.vault.read(csvFile);
			const detectedDelimiter = profile.format === 'tsv' ? '\t' : detectDelimiter(rawCsv);
			const parsed = parseCsv(rawCsv, detectedDelimiter);
			if (!parsed.headers.includes(profile.keyProperty)) {
				new Notice(
					`Sync profile "${profile.name}": match key column "${profile.keyProperty}" not found in ${profile.csvPath}. Aborted.`,
				);
				return false;
			}
			const syncedProperties = parsed.headers.filter(
				(h) => h !== profile.keyProperty && !h.startsWith('formula.'),
			);

			const baseline = this.getSyncSnapshot(
				profile.basePath,
				profile.viewName,
				profile.csvPath,
				profile.keyProperty,
			);
			const diff = computeTwoWayDiff(
				prepared.rows.map((r) => ({ id: r.title, path: r.path, props: r.props })),
				parsed.rows,
				{
					keyProperty: profile.keyProperty,
					syncedProperties,
					listSeparator: this.settings.listSeparator,
					baseline,
				},
			);
			const allVaultKeys = new Set<string>(
				allVaultRows
					.map((r) =>
						profile.keyProperty === 'file.path'
							? r.path
							: formatCellScalar(r.props[profile.keyProperty], this.settings.listSeparator).trim(),
					)
					.filter((k) => k !== ''),
			);
			const existingPaths = this.app.vault.getMarkdownFiles().map((f) => f.path);
			const plan = buildTwoWayMergePlan(diff, {
				keyProperty: profile.keyProperty,
				syncedProperties,
				originalCsvHeaders: parsed.headers,
				existingVaultPaths: existingPaths,
				allVaultKeys,
				targetFolder: profile.targetFolder || this.settings.defaultImportFolder,
				listSeparator: this.settings.listSeparator,
				policy: profile.mergePolicy,
				skipConflicts: !baseline,
				previousBaseline: baseline,
			});
			// Verify CSV did not change externally before mutating any notes.
			if ((await this.app.vault.read(csvFile)) !== rawCsv) {
				new Notice(
					`Sync profile "${profile.name}": ${csvFile.path} changed externally before sync applied; aborted without modifying notes.`,
				);
				return false;
			}
			const noteRes = await applyTwoWayNoteChanges(this.app, plan);
			if (noteRes.failedPaths.length > 0) {
				new Notice(
					`Sync profile "${profile.name}": ${noteRes.failedPaths.length} note(s) failed; skipped CSV overwrite.`,
				);
				return false;
			}
			if (plan.csvChanged) {
				const csvText = serializeCsv(plan.mergedCsvHeaders, plan.mergedCsvRows, {
					delimiter: detectedDelimiter,
					guardFormulaInjection: this.settings.guardFormulaInjection,
					includeBom: rawCsv.startsWith('\uFEFF') || this.settings.includeBom,
					lineEnding: rawCsv.includes('\r\n') ? '\r\n' : '\n',
					shouldGuardCell: (rowIdx, header) => plan.writtenCsvCells.has(`${rowIdx}:${header}`),
				});
				let csvChangedExternally = false;
				await this.app.vault.process(csvFile, (current) => {
					if (current !== rawCsv) {
						csvChangedExternally = true;
						return current;
					}
					return csvText;
				});
				if (csvChangedExternally) {
					new Notice(
						`Sync profile "${profile.name}": ${csvFile.path} changed externally during sync; skipped CSV overwrite.`,
					);
					return false;
				}
			}
			// Do not create a new baseline from an unreviewed first-sync run that skipped conflicts.
			if (baseline || plan.skippedConflicts === 0) {
				await this.saveSyncSnapshot(
					profile.basePath,
					profile.viewName,
					profile.csvPath,
					profile.keyProperty,
					plan.nextBaseline,
				);
			}
			const conflictNote =
				plan.skippedConflicts > 0 ? `, ${plan.skippedConflicts} conflict(s) skipped for manual review` : '';
			const outsideNote =
				plan.skippedExistingOutsideView > 0
					? `, ${plan.skippedExistingOutsideView} already existed outside view`
					: '';
			new Notice(
				`Synced "${profile.name}": ${noteRes.created} created, ${noteRes.updated} updated${conflictNote}${outsideNote}.`,
			);
			return true;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Sync profile "${profile.name}" failed: ${msg}`);
			return false;
		}
	}

	async runAllSyncProfiles(): Promise<number> {
		if (!isPro()) {
			proNotice('Saved sync profiles need Pro.');
			return 0;
		}
		if (this.settings.profiles.length === 0) {
			new Notice('No saved sync profiles configured yet.');
			return 0;
		}
		let ok = 0;
		const total = this.settings.profiles.length;
		for (const profile of this.settings.profiles) {
			if (await this.runSyncProfile(profile)) ok++;
		}
		new Notice(`Batch sync complete: ${ok} of ${total} profile(s) succeeded.`);
		return ok;
	}
}

export const NOTEMODS_TIER2_META = { cutoff: '2026-12-04T00:00:00Z', oneTimeTier: 690565, monthlyTier: 690564, oneTimeUsd: 29, monthlyUsd: 9 };
