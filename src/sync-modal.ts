// TwoWaySyncModal: Pro two-way diff and merge sync between a .base view and a CSV/TSV file.
import { Modal, Notice, Setting, TFile, normalizePath, type App } from 'obsidian';
import { detectDelimiter, formatCellScalar, parseCsv, serializeCsv } from './csv';
import { extractPrimaryBaseFolder, type BaseDocument } from './bases-dialect';
import {
	buildTwoWayMergePlan,
	computeTwoWayDiff,
	prepareBaseViewExport,
	resolveFieldDecision,
	type DiffRowStatus,
	type MergePolicy,
	type TwoWayDiffSummary,
} from './sync-engine';
import {
	applyTwoWayNoteChanges,
	collectVaultNoteRows,
	listBaseFiles,
	listCsvFiles,
	loadBaseDocument,
} from './vault-io';
import { isPro, proNotice } from './pro';
import type BasesCsvSyncPlugin from './main';

const STATUS_LABELS: Record<DiffRowStatus, string> = {
	unchanged: 'Unchanged',
	'csv-updated': 'CSV update',
	'vault-updated': 'Vault update',
	conflict: 'Conflict',
	'csv-only': 'Create note',
	'vault-only': 'Append to CSV',
	'deleted-in-vault': 'Deleted in vault (skipped)',
	'deleted-in-csv': 'Deleted in CSV (skipped)',
};

/** Two-way diff and merge sync modal between a .base view and a CSV file (Pro). */
export class TwoWaySyncModal extends Modal {
	private baseFiles: TFile[] = [];
	private csvFiles: TFile[] = [];
	private selectedBasePath = '';
	private currentDoc: BaseDocument | null = null;
	private selectedViewIndex = 0;
	private selectedCsvPath = '';
	private csvHeaders: string[] = [];
	private detectedDelimiter: ',' | ';' | '\t' = ',';
	private keyProperty = 'file.name';
	private policy: MergePolicy;
	private targetFolder = '';
	private targetFolderEdited = false;
	private confirmFirstSyncOverwrite = false;
	private profileName = '';
	private diff: TwoWayDiffSummary | null = null;
	private syncedProperties: string[] = [];
	private previewRawCsv: string | null = null;
	private previewBaseYaml: string | null = null;
	private loadGen = 0;
	private closed = false;

	constructor(
		app: App,
		private readonly plugin: BasesCsvSyncPlugin,
	) {
		super(app);
		this.policy = plugin.settings.defaultMergePolicy;
		this.targetFolder = plugin.settings.defaultImportFolder;
	}

	onOpen(): void {
		this.closed = false;
		this.plugin.trackModal(this);
		this.setTitle('Two-way base CSV sync');
		this.modalEl.addClass('bcs-modal');
		this.baseFiles = listBaseFiles(this.app);
		this.csvFiles = listCsvFiles(this.app);
		this.selectedBasePath = this.baseFiles[0]?.path ?? '';
		this.selectedCsvPath = this.csvFiles[0]?.path ?? '';
		void this.recomputeAndRender();
	}

	onClose(): void {
		this.closed = true;
		this.loadGen++;
		this.plugin.untrackModal(this);
		this.contentEl.empty();
	}

	private async recomputeAndRender(): Promise<void> {
		const gen = ++this.loadGen;
		this.confirmFirstSyncOverwrite = false;
		try {
			const baseFile = this.baseFiles.find((f) => f.path === this.selectedBasePath) ?? null;
			const csvFile = this.csvFiles.find((f) => f.path === this.selectedCsvPath) ?? null;

			this.previewBaseYaml = baseFile ? await this.app.vault.read(baseFile) : null;
			const doc = baseFile ? await loadBaseDocument(this.app, baseFile) : null;
			if (this.closed || gen !== this.loadGen) return;
			this.currentDoc = doc;
			if (this.selectedViewIndex >= (doc?.views.length ?? 0)) {
				this.selectedViewIndex = 0;
			}
			const view = doc?.views[this.selectedViewIndex] ?? null;
			if (!this.targetFolderEdited) {
				const baseFolder =
					extractPrimaryBaseFolder(doc?.filterAst ?? null) ??
					extractPrimaryBaseFolder(view?.filterAst ?? null);
				this.targetFolder = baseFolder ?? this.plugin.settings.defaultImportFolder;
			}

			if (!csvFile) {
				this.csvHeaders = [];
				this.previewRawCsv = null;
				this.diff = null;
				this.render();
				return;
			}

			const rawCsv = await this.app.vault.read(csvFile);
			if (this.closed || gen !== this.loadGen) return;
			this.previewRawCsv = rawCsv;

			this.detectedDelimiter = detectDelimiter(rawCsv);
			const parsed = parseCsv(rawCsv, this.detectedDelimiter);
			this.csvHeaders = parsed.headers;
			if (this.csvHeaders.length > 0 && !this.csvHeaders.includes(this.keyProperty)) {
				this.keyProperty =
					this.csvHeaders.find((h) => h === 'file.path' || h === 'file.name' || h === 'id') ??
					this.csvHeaders[0]!;
			}

			const allRows = collectVaultNoteRows(this.app);
			const prepared = prepareBaseViewExport(allRows, doc, view, false);

			this.syncedProperties = this.csvHeaders.filter((h) => h !== this.keyProperty && !h.startsWith('formula.'));
			const viewName = view?.name ?? '';
			const baseline = this.plugin.getSyncSnapshot(
				this.selectedBasePath,
				viewName,
				this.selectedCsvPath,
				this.keyProperty,
			);
			this.diff = computeTwoWayDiff(
				prepared.rows.map((r) => ({ id: r.title, path: r.path, props: r.props })),
				parsed.rows,
				{
					keyProperty: this.keyProperty,
					syncedProperties: this.syncedProperties,
					listSeparator: this.plugin.settings.listSeparator,
					baseline,
				},
			);
			this.render();
		} catch (err) {
			if (this.closed || gen !== this.loadGen) return;
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Could not compute two-way diff: ${msg}`);
		}
	}

	private render(): void {
		if (this.closed) return;
		const { contentEl } = this;
		contentEl.empty();

		if (this.baseFiles.length === 0) {
			contentEl.createEl('p', {
				text: 'No .base files found in your vault. Create a .base file first so two-way sync stays scoped to a defined view.',
				cls: 'bcs-empty',
			});
			return;
		}

		const baseOpts: Record<string, string> = {};
		for (const f of this.baseFiles) baseOpts[f.path] = f.path;
		new Setting(contentEl).setName('Base file').addDropdown((dd) => {
			dd.addOptions(baseOpts)
				.setValue(this.selectedBasePath)
				.onChange((val) => {
					this.selectedBasePath = val;
					this.selectedViewIndex = 0;
					void this.recomputeAndRender();
				});
		});

		if (this.currentDoc && this.currentDoc.views.length > 0) {
			const viewOpts: Record<string, string> = {};
			this.currentDoc.views.forEach((v, idx) => {
				viewOpts[String(idx)] = `${v.name} (${v.type})`;
			});
			new Setting(contentEl).setName('Base view').addDropdown((dd) => {
				dd.addOptions(viewOpts)
					.setValue(String(this.selectedViewIndex))
					.onChange((val) => {
						this.selectedViewIndex = Number(val) || 0;
						void this.recomputeAndRender();
					});
			});
		}

		const csvOpts: Record<string, string> = {};
		for (const f of this.csvFiles) csvOpts[f.path] = f.path;
		new Setting(contentEl).setName('CSV file').addDropdown((dd) => {
			dd.addOptions(csvOpts)
				.setValue(this.selectedCsvPath)
				.onChange((val) => {
					this.selectedCsvPath = val;
					void this.recomputeAndRender();
				});
		});

		if (this.csvHeaders.length > 0) {
			const keyOpts: Record<string, string> = {};
			for (const h of this.csvHeaders) keyOpts[h] = h;
			new Setting(contentEl)
				.setName('Match key property')
				.setDesc('CSV column and note property used to match rows to vault notes.')
				.addDropdown((dd) => {
					dd.addOptions(keyOpts)
						.setValue(this.keyProperty)
						.onChange((val) => {
							this.keyProperty = val;
							void this.recomputeAndRender();
						});
				});
		}

		new Setting(contentEl)
			.setName('Merge policy')
			.setDesc('How differences between CSV and vault notes are resolved.')
			.addDropdown((dd) => {
				dd.addOptions({
					'csv-wins': 'CSV wins on conflict',
					'vault-wins': 'Vault wins on conflict',
					'prefer-non-empty': 'Prefer non-empty value',
				})
					.setValue(this.policy)
					.onChange((val) => {
						this.policy = val as MergePolicy;
						this.render();
					});
			});

		new Setting(contentEl)
			.setName('New notes folder')
			.setDesc('Folder for notes created from CSV-only rows (ignored when matching by file.path).')
			.addText((t) => {
				t.setValue(this.targetFolder).onChange((val) => {
					this.targetFolder = val.trim();
					this.targetFolderEdited = true;
				});
			});

		const activeView = this.currentDoc?.views[this.selectedViewIndex] ?? null;
		const unsupported = [...(this.currentDoc?.unsupportedFilters ?? []), ...(activeView?.unsupportedFilters ?? [])];
		if (unsupported.length > 0) {
			contentEl.createDiv({
				text: `Blocked: ${unsupported.length} unsupported base filter(s) cannot be evaluated safely for two-way sync (${unsupported.slice(0, 3).join(', ')}).`,
				cls: 'bcs-warn',
			});
		}

		if (this.diff) {
			const box = contentEl.createDiv({ cls: 'bcs-diff-summary' });
			const delNote =
				this.diff.deletedInVault + this.diff.deletedInCsv > 0
					? ` · Deleted (skipped): ${this.diff.deletedInVault + this.diff.deletedInCsv}`
					: '';
			box.setAttribute('role', 'status');
			box.setAttribute('aria-live', 'polite');
			box.createSpan({
				text: `Unchanged: ${this.diff.unchanged} · CSV updates: ${this.diff.csvUpdated} · Vault updates: ${this.diff.vaultUpdated} · Conflicts: ${this.diff.conflicts} · CSV only: ${this.diff.csvOnly} · Vault only: ${this.diff.vaultOnly}${delNote}`,
				cls: 'bcs-status',
			});

			const activeViewNameForSnap = activeView?.name ?? '';
			const hasBaseline = Boolean(
				this.plugin.getSyncSnapshot(
					this.selectedBasePath,
					activeViewNameForSnap,
					this.selectedCsvPath,
					this.keyProperty,
				),
			);
			const needsBulkConfirm = this.needsSyncConfirmation(this.diff, activeViewNameForSnap);
			if (!hasBaseline || this.diff.csvOnly >= 5 || this.diff.unmatchedVaultCount >= 5) {
				let affectedNotes = 0;
				let overwriteFields = 0;
				let newFields = 0;
				const vaultPropByLower = new Map<string, string>();
				for (const r of this.diff.rows) {
					if (r.vaultProps) {
						for (const k of Object.keys(r.vaultProps)) {
							if (!k.startsWith('file.')) vaultPropByLower.set(k.toLowerCase(), k);
						}
					}
					let noteTouched = false;
					for (const c of r.changes) {
						if (resolveFieldDecision(c, this.policy) === 'csv-to-vault') {
							noteTouched = true;
							if (c.vaultValue !== '') overwriteFields++;
							else newFields++;
						}
					}
					if (noteTouched) affectedNotes++;
				}
				const caseMismatches: string[] = [];
				for (const col of this.syncedProperties) {
					const existing = vaultPropByLower.get(col.toLowerCase());
					if (existing && existing !== col) {
						caseMismatches.push(`"${col}" vs "${existing}"`);
					}
				}
				if (overwriteFields > 0 || newFields > 0 || this.diff.csvOnly >= 5) {
					contentEl.createDiv({
						text: `${hasBaseline ? 'Bulk sync check' : 'First sync (no prior snapshot)'}: will create ${this.diff.csvOnly} note(s), overwrite ${overwriteFields} field(s), and add ${newFields} new field(s) across ${affectedNotes} note(s).`,
						cls: 'bcs-warn',
					});
				}
				if (needsBulkConfirm) {
					new Setting(contentEl)
						.setName('Confirm bulk or first-sync changes')
						.setDesc('Confirm overwriting existing note values or creating multiple new notes.')
						.addToggle((t) => {
							t.setValue(this.confirmFirstSyncOverwrite).onChange((v) => {
								this.confirmFirstSyncOverwrite = v;
								this.render();
							});
						});
				}
				if (caseMismatches.length > 0) {
					contentEl.createDiv({
						text: `Possible header case mismatch: ${caseMismatches.slice(0, 3).join(', ')}.`,
						cls: 'bcs-warn',
					});
				}
			}

			if (this.diff.skippedCsvRows.length > 0 || this.diff.unmatchedVaultCount > 0) {
				const warns: string[] = [];
				if (this.diff.skippedCsvRows.length > 0) {
					warns.push(
						`${this.diff.skippedCsvRows.length} CSV row(s) had blank or duplicate keys and will be preserved unchanged.`,
					);
				}
				if (this.diff.unmatchedVaultCount > 0) {
					warns.push(
						`${this.diff.unmatchedVaultCount} vault note(s) lacked "${this.keyProperty}" or had duplicate keys and were skipped.`,
					);
				}
				contentEl.createDiv({ text: warns.join(' '), cls: 'bcs-warn' });
			}

			const actionable = this.diff.rows.filter((r) => r.status !== 'unchanged');
			if (actionable.length > 0) {
				const wrap = contentEl.createDiv({ cls: 'bcs-diff-wrap' });
				const table = wrap.createEl('table', {
					cls: 'bcs-diff-table',
					attr: { 'aria-label': 'Two-way sync diff preview' },
				});
				const head = table.createEl('thead').createEl('tr');
				head.createEl('th', { text: 'Key', attr: { scope: 'col' } });
				head.createEl('th', { text: 'Action', attr: { scope: 'col' } });
				head.createEl('th', { text: 'Changes', attr: { scope: 'col' } });
				const tbody = table.createEl('tbody');
				for (const r of actionable.slice(0, 50)) {
					const tr = tbody.createEl('tr');
					tr.createEl('td', { text: r.key });
					tr.createEl('td', { text: STATUS_LABELS[r.status] });
					const detail =
						r.changes.length > 0
							? r.changes
									.map((c) => {
										const decision = resolveFieldDecision(c, this.policy);
										return decision === 'csv-to-vault'
											? `${c.property}: CSV "${c.csvValue}" -> Vault "${c.vaultValue}"`
											: `${c.property}: Vault "${c.vaultValue}" -> CSV "${c.csvValue}"`;
									})
									.join('; ')
							: r.status === 'csv-only'
								? 'New Markdown note'
								: r.status === 'vault-only'
									? 'Append row to CSV'
									: 'Previously synced item removed on one side; preserved without resurrection';
					tr.createEl('td', { text: detail });
				}
				if (actionable.length > 50) {
					wrap.createDiv({
						text: `Showing first 50 of ${actionable.length} pending row change(s).`,
						cls: 'bcs-status',
					});
				}
			}
		} else {
			contentEl.createEl('p', {
				text: 'Select a CSV file in your vault to compute a two-way diff.',
				cls: 'bcs-empty',
			});
		}

		const activeViewName = activeView?.name ?? '';
		new Setting(contentEl)
			.setName('Save as sync profile')
			.setDesc('Optional profile name to store this setup in settings.')
			.addText((t) => {
				t.setPlaceholder('Weekly projects sync').setValue(this.profileName).onChange((v) => {
					this.profileName = v.trim();
				});
			})
			.addButton((b) =>
				b.setButtonText('Save profile').onClick(() => {
					if (!this.selectedCsvPath) {
						new Notice('Select a CSV file before saving a profile.');
						return;
					}
					void this.plugin.saveSyncProfile({
						name: this.profileName || 'Sync profile',
						mode: 'two-way',
						basePath: this.selectedBasePath,
						viewName: activeViewName,
						csvPath: this.selectedCsvPath,
						keyProperty: this.keyProperty,
						targetFolder: this.targetFolder,
						mergePolicy: this.policy,
						includeFormulas: false,
						format: this.selectedCsvPath.toLowerCase().endsWith('.tsv') ? 'tsv' : 'csv',
					});
				}),
			);

		const blockedByConfirm = this.isBlockedByFirstSyncConfirm(this.diff, activeViewName);
		const noHeaders = this.csvHeaders.length === 0;

		new Setting(contentEl).addButton((btn) => {
			btn
				.setButtonText('Apply two-way merge')
				.setCta()
				.setDisabled(unsupported.length > 0 || !this.diff || noHeaders || blockedByConfirm)
				.onClick(() => {
					btn.setDisabled(true);
					void this.applyMerge().finally(() => {
						if (!this.closed) this.render();
					});
				});
		});
	}

	private needsSyncConfirmation(diff: TwoWayDiffSummary | null, viewName: string): boolean {
		if (!diff) return false;
		if (diff.csvOnly >= 5 || (diff.csvOnly > 0 && diff.unmatchedVaultCount >= 5)) return true;
		const hasBaseline = Boolean(
			this.plugin.getSyncSnapshot(this.selectedBasePath, viewName, this.selectedCsvPath, this.keyProperty),
		);
		if (hasBaseline) return false;
		return diff.rows.some((r) =>
			r.changes.some((c) => resolveFieldDecision(c, this.policy) === 'csv-to-vault' && c.vaultValue !== ''),
		);
	}

	private isBlockedByFirstSyncConfirm(diff: TwoWayDiffSummary | null, viewName: string): boolean {
		if (this.confirmFirstSyncOverwrite) return false;
		return this.needsSyncConfirmation(diff, viewName);
	}

	async applyMerge(): Promise<boolean> {
		if (!isPro()) {
			proNotice('Two-way diff and merge sync needs Pro.');
			return false;
		}
		if (!this.selectedCsvPath) {
			new Notice('No CSV file selected.');
			return false;
		}
		try {
			const csvFile = this.app.vault.getAbstractFileByPath(normalizePath(this.selectedCsvPath));
			if (!(csvFile instanceof TFile)) {
				new Notice(`CSV file not found at ${this.selectedCsvPath}.`);
				return false;
			}
			const baseFile = this.selectedBasePath
				? this.app.vault.getAbstractFileByPath(normalizePath(this.selectedBasePath))
				: null;
			if (!(baseFile instanceof TFile)) {
				new Notice(`Base file not found at ${this.selectedBasePath}. Aborted.`);
				return false;
			}
			const freshBaseYaml = await this.app.vault.read(baseFile);
			const freshRawCsv = await this.app.vault.read(csvFile);
			if (
				(this.previewBaseYaml !== null && freshBaseYaml !== this.previewBaseYaml) ||
				(this.previewRawCsv !== null && freshRawCsv !== this.previewRawCsv)
			) {
				new Notice('Files changed since preview was generated. Preview refreshed; review and apply again.');
				void this.recomputeAndRender();
				return false;
			}
			const doc = await loadBaseDocument(this.app, baseFile);
			const view = doc.views[this.selectedViewIndex] ?? null;
			const unsupported = [...doc.unsupportedFilters, ...(view?.unsupportedFilters ?? [])];
			if (unsupported.length > 0) {
				new Notice(
					`Two-way sync aborted: ${unsupported.length} unsupported base filter(s) cannot be evaluated safely.`,
				);
				return false;
			}
			const allVaultRows = collectVaultNoteRows(this.app);
			const prepared = prepareBaseViewExport(allVaultRows, doc, view, false);

			const delimiter = detectDelimiter(freshRawCsv);
			const parsed = parseCsv(freshRawCsv, delimiter);
			if (!parsed.headers.includes(this.keyProperty)) {
				new Notice(`Match key column "${this.keyProperty}" is no longer in ${csvFile.path}. Aborted.`);
				return false;
			}
			const syncedProperties = parsed.headers.filter((h) => h !== this.keyProperty && !h.startsWith('formula.'));
			const viewName = view?.name ?? '';
			const baseline = this.plugin.getSyncSnapshot(
				this.selectedBasePath,
				viewName,
				this.selectedCsvPath,
				this.keyProperty,
			);
			const freshDiff = computeTwoWayDiff(
				prepared.rows.map((r) => ({ id: r.title, path: r.path, props: r.props })),
				parsed.rows,
				{
					keyProperty: this.keyProperty,
					syncedProperties,
					listSeparator: this.plugin.settings.listSeparator,
					baseline,
				},
			);
			if (this.isBlockedByFirstSyncConfirm(freshDiff, viewName)) {
				new Notice('Please confirm first-sync overwrites before applying.');
				return false;
			}
			const allVaultKeys = new Set<string>(
				allVaultRows
					.map((r) =>
						this.keyProperty === 'file.path'
							? r.path
							: formatCellScalar(r.props[this.keyProperty], this.plugin.settings.listSeparator).trim(),
					)
					.filter((k) => k !== ''),
			);
			const existingPaths = this.app.vault.getMarkdownFiles().map((f) => f.path);
			const plan = buildTwoWayMergePlan(freshDiff, {
				keyProperty: this.keyProperty,
				syncedProperties,
				originalCsvHeaders: parsed.headers,
				existingVaultPaths: existingPaths,
				allVaultKeys,
				targetFolder: this.targetFolder,
				listSeparator: this.plugin.settings.listSeparator,
				policy: this.policy,
				previousBaseline: baseline,
			});

			// Verify CSV did not change externally before mutating any notes.
			if ((await this.app.vault.read(csvFile)) !== freshRawCsv) {
				new Notice(`${csvFile.path} changed externally before sync applied; aborted without modifying notes.`);
				return false;
			}
			// Apply note changes first, then write CSV atomically via vault.process.
			const noteRes = await applyTwoWayNoteChanges(this.app, plan);
			if (noteRes.failedPaths.length > 0) {
				new Notice(
					`Two-way sync stopped: ${noteRes.failedPaths.length} note(s) failed (${noteRes.failedPaths.slice(0, 3).join(', ')}); CSV was not overwritten.`,
				);
				return false;
			}
			if (plan.csvChanged) {
				const csvText = serializeCsv(plan.mergedCsvHeaders, plan.mergedCsvRows, {
					delimiter,
					guardFormulaInjection: this.plugin.settings.guardFormulaInjection,
					includeBom: freshRawCsv.startsWith('\uFEFF') || this.plugin.settings.includeBom,
					lineEnding: freshRawCsv.includes('\r\n') ? '\r\n' : '\n',
					shouldGuardCell: (rowIdx, header) => plan.writtenCsvCells.has(`${rowIdx}:${header}`),
				});
				let csvChangedExternally = false;
				await this.app.vault.process(csvFile, (current) => {
					if (current !== freshRawCsv) {
						csvChangedExternally = true;
						return current;
					}
					return csvText;
				});
				if (csvChangedExternally) {
					new Notice(`${csvFile.path} changed externally while syncing; skipped CSV overwrite.`);
					return false;
				}
			}
			await this.plugin.saveSyncSnapshot(
				this.selectedBasePath,
				viewName,
				this.selectedCsvPath,
				this.keyProperty,
				plan.nextBaseline,
			);
			const extra =
				plan.skippedExistingOutsideView > 0
					? ` (${plan.skippedExistingOutsideView} already existed outside view)`
					: '';
			new Notice(
				`Two-way sync complete: ${noteRes.created} note(s) created, ${noteRes.updated} updated${extra}.`,
			);
			this.close();
			return true;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Two-way sync failed: ${msg}`);
			return false;
		}
	}
}
