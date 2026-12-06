// ExportBaseModal: one-way export of a .base view (or all vault notes) to CSV (Free) or TSV/JSON + formulas (Pro).
import { Modal, Notice, Setting, TFile, normalizePath, type App } from 'obsidian';
import { WHAT_PRO_TITLE } from './license/github-obsidian';
import { formatCellScalar } from './csv';
import type { BaseDocument, BaseNoteRow } from './bases-dialect';
import { exportRows, prepareBaseViewExport, type ExportFormat } from './sync-engine';
import { collectVaultNoteRows, listBaseFiles, loadBaseDocument, writeVaultTextFile } from './vault-io';
import { isPro, proNotice } from './pro';
import type BasesCsvSyncPlugin from './main';

/** Export a .base view (or all notes) to CSV (Free) or TSV/JSON + formulas (Pro). */
export class ExportBaseModal extends Modal {
	private baseFiles: TFile[] = [];
	private cachedVaultRows: BaseNoteRow[] = [];
	private selectedBasePath = '';
	private selectedViewIndex = 0;
	private currentDoc: BaseDocument | null = null;
	private format: ExportFormat = 'csv';
	private includeFormulas = false;
	private confirmUnsupported = false;
	private outputPath = '';
	private profileName = '';
	private loadGen = 0;
	private closed = false;

	constructor(
		app: App,
		private readonly plugin: BasesCsvSyncPlugin,
		private readonly initialBasePath?: string,
	) {
		super(app);
	}

	onOpen(): void {
		this.closed = false;
		this.plugin.trackModal(this);
		this.setTitle('Export base view');
		this.modalEl.addClass('bcs-modal');
		this.baseFiles = listBaseFiles(this.app);
		this.cachedVaultRows = collectVaultNoteRows(this.app);
		this.selectedBasePath =
			this.initialBasePath && this.baseFiles.some((f) => f.path === this.initialBasePath)
				? this.initialBasePath
				: (this.baseFiles[0]?.path ?? '');
		void this.loadAndRender();
	}

	onClose(): void {
		this.closed = true;
		this.loadGen++;
		this.plugin.untrackModal(this);
		this.contentEl.empty();
	}

	private defaultOutputPath(): string {
		const folder = this.plugin.settings.defaultExportFolder.replace(/^\/+|\/+$/g, '');
		const baseFile = this.baseFiles.find((f) => f.path === this.selectedBasePath);
		const stem = baseFile ? baseFile.basename : 'vault-notes';
		return folder ? `${folder}/${stem}.${this.format}` : `${stem}.${this.format}`;
	}

	private async loadAndRender(): Promise<void> {
		const gen = ++this.loadGen;
		try {
			const baseFile = this.baseFiles.find((f) => f.path === this.selectedBasePath) ?? null;
			const doc = baseFile ? await loadBaseDocument(this.app, baseFile) : null;
			if (this.closed || gen !== this.loadGen) return;
			this.currentDoc = doc;
			this.selectedViewIndex = 0;
			this.confirmUnsupported = false;
			this.outputPath = this.defaultOutputPath();
			this.render();
		} catch (err) {
			if (this.closed || gen !== this.loadGen) return;
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Could not load base file: ${msg}`);
		}
	}

	private render(): void {
		if (this.closed) return;
		const { contentEl } = this;
		contentEl.empty();

		const baseOptions: Record<string, string> = { '': 'All vault notes' };
		for (const f of this.baseFiles) {
			baseOptions[f.path] = f.path;
		}

		new Setting(contentEl)
			.setName('Source base file')
			.setDesc('Select a .base file to apply its filters and view columns, or export all vault notes.')
			.addDropdown((dd) => {
				dd.addOptions(baseOptions)
					.setValue(this.selectedBasePath)
					.onChange((val) => {
						this.selectedBasePath = val;
						void this.loadAndRender();
					});
			});

		if (this.currentDoc && this.currentDoc.views.length > 0) {
			const viewOptions: Record<string, string> = {};
			this.currentDoc.views.forEach((v, idx) => {
				viewOptions[String(idx)] = `${v.name} (${v.type})`;
			});
			new Setting(contentEl)
				.setName('Base view')
				.setDesc('Use the column order, sort order, and view-level filters from this view.')
				.addDropdown((dd) => {
					dd.addOptions(viewOptions)
						.setValue(String(this.selectedViewIndex))
						.onChange((val) => {
							this.selectedViewIndex = Number(val) || 0;
							this.confirmUnsupported = false;
							this.render();
						});
				});
		}

		new Setting(contentEl)
			.setName('Export format')
			.setDesc('CSV is free. JSON and TSV export formats require Pro.')
			.addDropdown((dd) => {
				dd.addOptions({
					csv: 'CSV (.csv)',
					tsv: 'TSV (.tsv) (Pro)',
					json: 'JSON (.json) (Pro)',
				})
					.setValue(this.format)
					.onChange((val) => {
						const next = val as ExportFormat;
						if (next !== 'csv' && !isPro()) {
							proNotice('JSON and TSV export formats need Pro.');
							dd.setValue('csv');
							return;
						}
						this.format = next;
						this.outputPath = this.outputPath
							? this.outputPath.replace(/\.(csv|tsv|json)$/i, `.${this.format}`)
							: this.defaultOutputPath();
						this.render();
					});
			});

		const formulaCount = this.currentDoc ? Object.keys(this.currentDoc.formulas).length : 0;
		new Setting(contentEl)
			.setName('Include computed formula columns (Pro)')
			.setDesc(
				formulaCount > 0
					? `Evaluate ${formulaCount} formula(s) from this base using Obsidian Bases dialect.`
					: 'Evaluate formulas defined in a .base file and include them as columns.',
			)
			.addToggle((toggle) => {
				toggle.setValue(this.includeFormulas).onChange((checked) => {
					if (checked && !isPro()) {
						proNotice('Computed formula-value export needs Pro.');
						toggle.setValue(false);
						return;
					}
					this.includeFormulas = checked;
					this.render();
				});
			});

		new Setting(contentEl)
			.setName('Output file path')
			.setDesc('Path inside your vault where the exported file will be written.')
			.addText((text) => {
				text.setValue(this.outputPath).onChange((val) => {
					this.outputPath = val.trim();
					updateOverwriteWarning();
				});
			});

		const warnEl = contentEl.createDiv({
			cls: 'bcs-warn',
			attr: { role: 'alert', 'aria-live': 'assertive' },
		});
		const updateOverwriteWarning = (): void => {
			const targetPath = normalizePath(this.outputPath || this.defaultOutputPath());
			if (this.app.vault.getAbstractFileByPath(targetPath)) {
				warnEl.setText(`Warning: ${targetPath} already exists and will be overwritten.`);
				warnEl.show();
			} else {
				warnEl.hide();
			}
		};

		updateOverwriteWarning();

		const allRows = this.cachedVaultRows;
		const view = this.currentDoc?.views[this.selectedViewIndex] ?? null;
		const unsupported = [...(this.currentDoc?.unsupportedFilters ?? []), ...(view?.unsupportedFilters ?? [])];
		if (unsupported.length > 0) {
			contentEl.createDiv({
				text: `Warning: ${unsupported.length} unsupported base filter(s) were not applied (${unsupported.slice(0, 3).join(', ')}).`,
				cls: 'bcs-warn',
			});
			new Setting(contentEl)
				.setName('Export anyway despite unsupported filters')
				.setDesc('Confirm to export even though the output may include more notes than the base view.')
				.addToggle((t) => {
					t.setValue(this.confirmUnsupported).onChange((v) => {
						this.confirmUnsupported = v;
						this.render();
					});
				});
		}
		const prepared = prepareBaseViewExport(allRows, this.currentDoc, view, this.includeFormulas);

		if (this.includeFormulas) {
			let formulaErrors = 0;
			let firstErrorDetail = '';
			for (const r of prepared.rows) {
				for (const col of prepared.columns) {
					const val = r.props[col];
					if (col.startsWith('formula.') && typeof val === 'string' && val.startsWith('#ERROR')) {
						formulaErrors++;
						if (!firstErrorDetail) firstErrorDetail = `${col}: ${val}`;
					}
				}
			}
			if (formulaErrors > 0) {
				contentEl.createDiv({
					text: `Warning: ${formulaErrors} formula cell(s) failed (${firstErrorDetail}).`,
					cls: 'bcs-warn',
				});
			}
		}

		const preview = contentEl.createDiv({
			cls: 'bcs-preview',
			attr: { role: 'status', 'aria-live': 'polite' },
		});
		preview.createSpan({
			text: `Ready to export ${prepared.rows.length} note(s) across ${prepared.columns.length} column(s).`,
			cls: 'bcs-status',
		});

		if (prepared.rows.length > 0 && prepared.columns.length > 0) {
			const wrap = contentEl.createDiv({ cls: 'bcs-diff-wrap' });
			const table = wrap.createEl('table', {
				cls: 'bcs-diff-table',
				attr: { 'aria-label': 'Export preview' },
			});
			const headRow = table.createEl('thead').createEl('tr');
			const previewCols = prepared.columns.slice(0, 5);
			for (const c of previewCols) headRow.createEl('th', { text: c, attr: { scope: 'col' } });
			const tbody = table.createEl('tbody');
			for (const r of prepared.rows.slice(0, 3)) {
				const tr = tbody.createEl('tr');
				for (const c of previewCols) {
					tr.createEl('td', {
						text: formatCellScalar(r.props[c], this.plugin.settings.listSeparator),
					});
				}
			}
		}

		if (isPro()) {
			new Setting(contentEl)
				.setName('Save as export profile')
				.setDesc('Store this export setup in settings for batch re-runs.')
				.addText((t) => {
					t.setPlaceholder('Weekly export').setValue(this.profileName).onChange((v) => {
						this.profileName = v.trim();
					});
				})
				.addButton((b) =>
					b.setButtonText('Save profile').onClick(() => {
						void this.plugin.saveSyncProfile({
							name: this.profileName || `${view?.name ?? 'Base'} export`,
							mode: 'export',
							basePath: this.selectedBasePath || 'All notes',
							viewName: view?.name ?? '',
							csvPath: this.outputPath || this.defaultOutputPath(),
							keyProperty: 'file.name',
							targetFolder: this.plugin.settings.defaultImportFolder,
							mergePolicy: this.plugin.settings.defaultMergePolicy,
							includeFormulas: this.includeFormulas,
							format: this.format,
						});
					}),
				);
		} else {
			const card = contentEl.createDiv({ cls: 'bcs-pro-card' });
			card.createSpan({
				text: 'Need two-way sync, saved profiles, formula export, or JSON/TSV? ',
			});
			const link = card.createEl('a', { text: WHAT_PRO_TITLE, href: '#' });
			link.addEventListener('click', (evt) => {
				evt.preventDefault();
				this.plugin.openWhatPro();
			});
		}

		const blockedByFilters = unsupported.length > 0 && !this.confirmUnsupported;
		new Setting(contentEl).addButton((btn) =>
			btn
				.setButtonText(`Export ${this.format.toUpperCase()}`)
				.setCta()
				.setDisabled(blockedByFilters)
				.onClick(() => {
					btn.setDisabled(true);
					void this.runExport().finally(() =>
						btn.setDisabled(unsupported.length > 0 && !this.confirmUnsupported),
					);
				}),
		);
	}

	private async runExport(): Promise<void> {
		if (this.format !== 'csv' && !isPro()) {
			proNotice('JSON and TSV export formats need Pro.');
			return;
		}
		if (this.includeFormulas && !isPro()) {
			proNotice('Computed formula-value export needs Pro.');
			return;
		}
		const targetPath = this.outputPath || this.defaultOutputPath();
		if (!/\.(csv|tsv|json)$/i.test(targetPath)) {
			new Notice('Output file path must end with .csv, .tsv, or .json.');
			return;
		}
		if (this.selectedBasePath && normalizePath(targetPath).toLowerCase() === normalizePath(this.selectedBasePath).toLowerCase()) {
			new Notice('Output file path cannot overwrite the source .base file.');
			return;
		}
		try {
			// Re-collect vault rows fresh at export time so edits made while the modal was open are included.
			const freshRows = collectVaultNoteRows(this.app);
			const view = this.currentDoc?.views[this.selectedViewIndex] ?? null;
			const prepared = prepareBaseViewExport(freshRows, this.currentDoc, view, this.includeFormulas);
			const text = exportRows(prepared.rows, prepared.columns, {
				format: this.format,
				delimiter: this.plugin.settings.csvDelimiter,
				listSeparator: this.plugin.settings.listSeparator,
				guardFormulaInjection: this.plugin.settings.guardFormulaInjection,
				includeBom: this.plugin.settings.includeBom,
				includeFormulas: this.includeFormulas,
			});
			const file = await writeVaultTextFile(this.app, targetPath, text);
			new Notice(`Exported ${prepared.rows.length} row(s) to ${file.path}.`);
			this.close();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Export failed: ${msg}`);
		}
	}
}
