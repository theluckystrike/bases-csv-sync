// Vault I/O helpers for reading .base files, collecting note rows, and writing notes or exports.
import { getAllTags, normalizePath, parseYaml, TFile, type App } from 'obsidian';
import { normalizeTag, parseBaseDocument, type BaseDocument, type BaseNoteRow } from './bases-dialect';
import { coerceYamlValue } from './csv';
import type { MergePlanResult, PlannedNoteImport } from './sync-engine';

/** Lists all .base files in the vault sorted alphabetically. */
export function listBaseFiles(app: App): TFile[] {
	return app.vault
		.getFiles()
		.filter((f) => f.extension.toLowerCase() === 'base')
		.sort((a, b) => a.path.localeCompare(b.path));
}

/** Lists all .csv and .tsv files in the vault sorted alphabetically. */
export function listCsvFiles(app: App): TFile[] {
	return app.vault
		.getFiles()
		.filter((f) => {
			const ext = f.extension.toLowerCase();
			return ext === 'csv' || ext === 'tsv';
		})
		.sort((a, b) => a.path.localeCompare(b.path));
}

/** Reads and parses a .base file from the vault using Obsidian's parseYaml. */
export async function loadBaseDocument(app: App, file: TFile): Promise<BaseDocument> {
	const raw = await app.vault.read(file);
	return parseBaseDocument(raw, parseYaml);
}

/** Collects frontmatter, tags, and file.* metadata for all Markdown notes in the vault. */
export function collectVaultNoteRows(app: App): BaseNoteRow[] {
	const files = app.vault.getMarkdownFiles().sort((a, b) => a.path.localeCompare(b.path));
	return files.map((file) => {
		const cache = app.metadataCache.getFileCache(file);
		const props: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
		const fm = cache?.frontmatter;
		if (fm) {
			for (const [k, v] of Object.entries(fm)) {
				if (k === 'position') continue;
				props[k] = v;
			}
		}
		// Keep props['tags'] as raw frontmatter (preserving original casing and format);
		// store lowercased merged frontmatter + inline body tags under props['file.tags'] for hasTag filtering.
		const allTagSet = new Set<string>();
		if (Array.isArray(props['tags'])) {
			for (const t of props['tags'] as unknown[]) {
				const clean = normalizeTag(String(t));
				if (clean) allTagSet.add(clean);
			}
		} else if (typeof props['tags'] === 'string') {
			for (const part of props['tags'].split(/[,\s]+/)) {
				const clean = normalizeTag(part);
				if (clean) allTagSet.add(clean);
			}
		}
		if (cache) {
			for (const t of getAllTags(cache) ?? []) {
				const clean = normalizeTag(t);
				if (clean) allTagSet.add(clean);
			}
		}
		if (allTagSet.size > 0) {
			props['file.tags'] = [...allTagSet];
		}
		props['file.name'] = file.basename;
		props['file.basename'] = file.basename;
		props['file.path'] = file.path;
		props['file.folder'] = file.parent?.path ?? '';
		props['file.ext'] = file.extension;
		props['file.size'] = file.stat.size;
		props['file.ctime'] = file.stat.ctime ? new Date(file.stat.ctime).toISOString() : '';
		props['file.mtime'] = file.stat.mtime ? new Date(file.stat.mtime).toISOString() : '';
		return {
			path: file.path,
			title: file.basename,
			props,
		};
	});
}

/** Ensures parent folders exist for a normalized vault path (case-insensitive check for macOS/Windows). */
export async function ensureParentFolders(app: App, filePath: string): Promise<void> {
	const normalized = normalizePath(filePath);
	const parts = normalized.split('/');
	if (parts.length <= 1) return;
	const existingLower = new Set(app.vault.getAllLoadedFiles().map((f) => f.path.toLowerCase()));
	let current = '';
	for (let i = 0; i < parts.length - 1; i++) {
		current = current ? `${current}/${parts[i]}` : parts[i]!;
		if (!existingLower.has(current.toLowerCase()) && !app.vault.getAbstractFileByPath(current)) {
			await app.vault.createFolder(current);
			existingLower.add(current.toLowerCase());
		}
	}
}

/** Writes or overwrites a text file in the vault atomically via vault.process, creating parent folders if needed. */
export async function writeVaultTextFile(app: App, rawPath: string, content: string): Promise<TFile> {
	const path = normalizePath(rawPath);
	await ensureParentFolders(app, path);
	const existing = app.vault.getAbstractFileByPath(path);
	if (existing instanceof TFile) {
		await app.vault.process(existing, () => content);
		return existing;
	}
	return app.vault.create(path, content);
}

/** Creates or updates Markdown notes from a PlannedNoteImport list, matching paths case-insensitively and catching per-row errors. */
export async function applyPlannedNoteImports(
	app: App,
	planned: readonly PlannedNoteImport[],
	overwriteExisting = true,
	listSeparator = '; ',
): Promise<{ created: number; updated: number; skipped: number; failed: number }> {
	let created = 0;
	let updated = 0;
	let skipped = 0;
	let failed = 0;

	const existingByLower = new Map<string, TFile>();
	for (const f of app.vault.getMarkdownFiles()) {
		existingByLower.set(f.path.toLowerCase(), f);
	}

	for (const item of planned) {
		try {
			const path = normalizePath(item.path);
			const existing =
				existingByLower.get(path.toLowerCase()) ??
				(() => {
					const found = app.vault.getAbstractFileByPath(path);
					return found instanceof TFile ? found : undefined;
				})();
			if (existing) {
				if (!overwriteExisting) {
					skipped++;
					continue;
				}
				await app.fileManager.processFrontMatter(existing, (fm: Record<string, unknown>) => {
					for (const [k, v] of Object.entries(item.frontmatter)) {
						const rawCell = item.rawFrontmatter?.[k];
						const mode = item.columnTypes?.[k] ?? 'auto';
						let nextVal = rawCell !== undefined ? coerceYamlValue(rawCell, listSeparator, fm[k], mode) : v;
						if ((k === 'tags' || k === 'aliases') && !Array.isArray(nextVal) && nextVal !== '') {
							nextVal = [nextVal];
						}
						fm[k] = nextVal;
					}
				});
				updated++;
			} else {
				await ensureParentFolders(app, path);
				const hasProps = Object.keys(item.frontmatter).length > 0;
				const createdFile = await app.vault.create(path, '');
				existingByLower.set(createdFile.path.toLowerCase(), createdFile);
				if (hasProps) {
					await app.fileManager.processFrontMatter(createdFile, (fm: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(item.frontmatter)) {
							fm[k] = v;
						}
					});
				}
				created++;
			}
		} catch {
			failed++;
		}
	}

	return { created, updated, skipped, failed };
}

/** Applies a two-way merge plan to vault notes, rolling back prior patches if any note fails. */
export async function applyTwoWayNoteChanges(
	app: App,
	plan: MergePlanResult,
): Promise<{ created: number; updated: number; failedPaths: string[] }> {
	const failedPaths: string[] = [];
	const createdFiles: TFile[] = [];
	const appliedPatches: Array<{ file: TFile; prev: Record<string, unknown>; hadKey: Record<string, boolean> }> = [];
	let created = 0;
	let updated = 0;

	for (const item of plan.notesToCreate) {
		try {
			const res = await applyPlannedNoteImports(app, [item], false);
			created += res.created;
			if (res.created > 0) {
				const f = app.vault.getAbstractFileByPath(normalizePath(item.path));
				if (f instanceof TFile) createdFiles.push(f);
			}
			if (res.failed > 0 || res.skipped > 0) {
				failedPaths.push(item.path);
			}
		} catch {
			failedPaths.push(item.path);
		}
	}

	for (const patchItem of plan.notesToUpdate) {
		try {
			const target = app.vault.getAbstractFileByPath(normalizePath(patchItem.path));
			if (target instanceof TFile) {
				const prev: Record<string, unknown> = {};
				const hadKey: Record<string, boolean> = {};
				await app.fileManager.processFrontMatter(target, (fm: Record<string, unknown>) => {
					for (const [k, v] of Object.entries(patchItem.patch)) {
						hadKey[k] = k in fm;
						prev[k] = fm[k];
						fm[k] = v;
					}
				});
				appliedPatches.push({ file: target, prev, hadKey });
				updated++;
			} else {
				failedPaths.push(patchItem.path);
			}
		} catch {
			failedPaths.push(patchItem.path);
		}
	}

	// Roll back already-patched and newly created notes if any note failed so vault stays consistent with the untouched CSV.
	if (failedPaths.length > 0 && (appliedPatches.length > 0 || createdFiles.length > 0)) {
		for (const entry of appliedPatches) {
			try {
				await app.fileManager.processFrontMatter(entry.file, (fm: Record<string, unknown>) => {
					for (const [k, had] of Object.entries(entry.hadKey)) {
						if (had) fm[k] = entry.prev[k];
						else delete fm[k];
					}
				});
			} catch {
				// Best-effort rollback.
			}
		}
		for (const f of createdFiles) {
			try {
				await app.fileManager.trashFile(f);
			} catch {
				// Best-effort rollback.
			}
		}
		updated = 0;
		created = 0;
	}

	return { created, updated, failedPaths };
}
