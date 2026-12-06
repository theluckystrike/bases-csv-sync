// ImportCsvModal: single CSV/TSV import into Markdown notes with column-to-frontmatter mapping (Free).
import { Modal, Notice, Setting, TFile, normalizePath, type App } from 'obsidian';
import { detectDelimiter, parseCsv, type ColumnTypeMode } from './csv';
import { planCsvImport } from './sync-engine';
import { applyPlannedNoteImports, listCsvFiles } from './vault-io';
import type BasesCsvSyncPlugin from './main';

/** Import a single CSV file into Markdown notes with column-to-property mapping (Free). */
export class ImportCsvModal extends Modal {
	private csvFiles: TFile[] = [];
	private selectedCsvPath = '';
	private headers: string[] = [];
	private rows: Record<string, string>[] = [];
	private titleColumn = '';
	private targetFolder = '';
	private overwriteExisting = true;
	private columnMap: Record<string, string> = {};
	private columnTypes: Record<string, ColumnTypeMode> = {};
	private loadGen = 0;
	private closed = false;

	constructor(
		app: App,
		private readonly plugin: BasesCsvSyncPlugin,
		private readonly initialCsvPath?: string,
	) {
		super(app);
	}

	onOpen(): void {
		this.closed = false;
		this.plugin.trackModal(this);
		this.setTitle('Import CSV into notes');
		this.modalEl.addClass('bcs-modal');
		this.csvFiles = listCsvFiles(this.app);
		this.selectedCsvPath =
			this.initialCsvPath && this.csvFiles.some((f) => f.path === this.initialCsvPath)
				? this.initialCsvPath
				: (this.csvFiles[0]?.path ?? '');
		this.targetFolder = this.plugin.settings.defaultImportFolder;
		void this.loadSelectedCsv();
	}

	onClose(): void {
		this.closed = true;
		this.loadGen++;
		this.plugin.untrackModal(this);
		this.contentEl.empty();
	}

	private defaultPropName(col: string): string {
		return col.includes(' ') ? col.toLowerCase().replace(/\s+/g, '_') : col;
	}

	private async loadSelectedCsv(): Promise<void> {
		const gen = ++this.loadGen;
		try {
			const file = this.csvFiles.find((f) => f.path === this.selectedCsvPath);
			if (!file) {
				if (this.closed || gen !== this.loadGen) return;
				this.headers = [];
				this.rows = [];
				this.titleColumn = '';
				this.columnMap = {};
				this.render();
				return;
			}
			const raw = await this.app.vault.read(file);
			if (this.closed || gen !== this.loadGen) return;
			const delimiter = detectDelimiter(raw);
			const parsed = parseCsv(raw, delimiter);
			this.headers = parsed.headers;
			this.rows = parsed.rows;
			this.titleColumn =
				this.headers.find((h) => /^(file\.name|title|name)$/i.test(h)) ?? this.headers[0] ?? '';
			this.columnMap = {};
			this.columnTypes = {};
			for (const h of this.headers) {
				if (h === this.titleColumn || h.startsWith('file.') || h.startsWith('formula.')) continue;
				const prop = this.defaultPropName(h);
				this.columnMap[h] = prop;
				const lowerProp = prop.toLowerCase();
				this.columnTypes[h] = lowerProp === 'tags' || lowerProp === 'aliases' ? 'list' : 'auto';
			}
			this.render();
		} catch (err) {
			if (this.closed || gen !== this.loadGen) return;
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Could not load CSV file: ${msg}`);
		}
	}

	private render(): void {
		if (this.closed) return;
		const { contentEl } = this;
		contentEl.empty();

		if (this.csvFiles.length === 0) {
			contentEl.createEl('p', {
				text: 'No CSV or TSV files found in your vault. Add a .csv file to your vault and reopen this window.',
				cls: 'bcs-empty',
			});
			return;
		}

		const options: Record<string, string> = {};
		for (const f of this.csvFiles) options[f.path] = f.path;

		new Setting(contentEl)
			.setName('Source CSV file')
			.setDesc('Select the CSV file to import into Markdown notes.')
			.addDropdown((dd) => {
				dd.addOptions(options)
					.setValue(this.selectedCsvPath)
					.onChange((val) => {
						this.selectedCsvPath = val;
						void this.loadSelectedCsv();
					});
			});

		if (this.headers.length === 0) {
			contentEl.createEl('p', {
				text: 'This CSV file is empty or has no header row.',
				cls: 'bcs-empty',
			});
			return;
		}

		const colOpts: Record<string, string> = {};
		for (const h of this.headers) colOpts[h] = h;

		new Setting(contentEl)
			.setName('Note title column')
			.setDesc('Column used to name each imported Markdown file.')
			.addDropdown((dd) => {
				dd.addOptions(colOpts)
					.setValue(this.titleColumn)
					.onChange((val) => {
						const prev = this.titleColumn;
						this.titleColumn = val;
						delete this.columnMap[val];
						if (prev && prev !== val && !prev.startsWith('file.') && !(prev in this.columnMap)) {
							this.columnMap[prev] = this.defaultPropName(prev);
						}
						this.render();
					});
			});

		let statusSpan: HTMLSpanElement | null = null;
		const updateImportPreview = (): void => {
			if (!statusSpan) return;
			const previewPlan = planCsvImport(this.rows, {
				titleColumn: this.titleColumn,
				targetFolder: this.targetFolder,
				listSeparator: this.plugin.settings.listSeparator,
				columnMap: this.columnMap,
			});
			const existingCount = previewPlan.filter(
				(p) => this.app.vault.getAbstractFileByPath(normalizePath(p.path)) instanceof TFile,
			).length;
			statusSpan.setText(
				`Parsed ${this.rows.length} row(s) from ${this.selectedCsvPath} (${existingCount} match existing notes).`,
			);
		};

		new Setting(contentEl)
			.setName('Target folder')
			.setDesc('Vault folder where imported notes are created or updated.')
			.addText((t) => {
				t.setValue(this.targetFolder).onChange((val) => {
					this.targetFolder = val.trim();
					updateImportPreview();
				});
			});

		new Setting(contentEl)
			.setName('Update existing notes')
			.setDesc('Update YAML frontmatter on matching notes while keeping their Markdown body.')
			.addToggle((t) => {
				t.setValue(this.overwriteExisting).onChange((v) => {
					this.overwriteExisting = v;
				});
			});

		new Setting(contentEl).setName('Column to frontmatter mapping').setHeading();
		const mapBox = contentEl.createDiv({ cls: 'bcs-map-list' });
		for (const h of this.headers) {
			if (h === this.titleColumn || h.startsWith('formula.')) continue;
			new Setting(mapBox)
				.setName(h)
				.setDesc('Property name (blank to skip) and value type.')
				.addText((t) => {
					t.inputEl.setAttribute('aria-label', `Frontmatter property for ${h}`);
					t.setPlaceholder('Frontmatter property')
						.setValue(this.columnMap[h] ?? '')
						.onChange((val) => {
							this.columnMap[h] = val.trim();
						});
				})
				.addDropdown((dd) => {
					dd.selectEl.setAttribute('aria-label', `Value type for ${h}`);
					dd.addOptions({
						auto: 'Auto',
						text: 'Text',
						number: 'Number',
						list: 'List',
						boolean: 'Boolean',
					})
						.setValue(this.columnTypes[h] ?? 'auto')
						.onChange((val) => {
							this.columnTypes[h] = val as ColumnTypeMode;
						});
				});
		}

		const preview = contentEl.createDiv({
			cls: 'bcs-preview',
			attr: { role: 'status', 'aria-live': 'polite' },
		});
		statusSpan = preview.createSpan({ cls: 'bcs-status' });
		updateImportPreview();

		new Setting(contentEl).addButton((btn) =>
			btn
				.setButtonText(`Import ${this.rows.length} note(s)`)
				.setCta()
				.setDisabled(this.rows.length === 0)
				.onClick(() => {
					btn.setDisabled(true);
					void this.runImport().finally(() => btn.setDisabled(this.rows.length === 0));
				}),
		);
	}

	private async runImport(): Promise<void> {
		try {
			const cleanMap: Record<string, string> = {};
			for (const [col, prop] of Object.entries(this.columnMap)) {
				if (col !== this.titleColumn && prop.trim() !== '') {
					cleanMap[col] = prop.trim();
				}
			}
			const planned = planCsvImport(this.rows, {
				titleColumn: this.titleColumn,
				targetFolder: this.targetFolder,
				listSeparator: this.plugin.settings.listSeparator,
				columnMap: cleanMap,
				columnTypes: this.columnTypes,
			});
			const res = await applyPlannedNoteImports(
				this.app,
				planned,
				this.overwriteExisting,
				this.plugin.settings.listSeparator,
			);
			const failNote = res.failed > 0 ? `, ${res.failed} failed` : '';
			new Notice(
				`Imported CSV: ${res.created} created, ${res.updated} updated, ${res.skipped} skipped${failNote}.`,
			);
			this.close();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`CSV import failed: ${msg}`);
		}
	}
}
