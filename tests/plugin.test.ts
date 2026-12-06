import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, Modal } from 'obsidian';
import { PRO_VALUE_HEADLINE } from '../src/license/pro-value-card';
import BasesCsvSyncPlugin from '../src/main';
import manifest from '../manifest.json';

function createPlugin(): BasesCsvSyncPlugin {
	const app = new App();
	return new BasesCsvSyncPlugin(app, manifest);
}

describe('BasesCsvSyncPlugin lifecycle and commands', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('registers all 5 commands and setting tab on load', async () => {
		const plugin = createPlugin();
		const addCommand = vi.spyOn(plugin, 'addCommand');
		const addSettingTab = vi.spyOn(plugin, 'addSettingTab');
		await plugin.onload();

		const ids = addCommand.mock.calls.map((c) => c[0].id);
		expect(ids).toEqual(
			expect.arrayContaining([
				'export-base-csv',
				'import-csv-notes',
				'two-way-sync',
				'run-sync-profiles',
				'what-pro-adds',
			]),
		);
		expect(addSettingTab).toHaveBeenCalledTimes(1);
		plugin.onunload();
	});

	it('blocks two-way sync modal for free users and opens export modal cleanly', async () => {
		const plugin = createPlugin();
		await plugin.onload();

		const openedModals: Modal[] = [];
		const origOpen = Modal.prototype.open;
		vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
			openedModals.push(this);
			return origOpen.call(this);
		});

		expect(plugin.openTwoWaySyncModal()).toBeNull();
		const exportModal = plugin.openExportModal();
		expect(openedModals).toContain(exportModal);
		exportModal.close();
		plugin.onunload();
	});

	it('tracks open modals and closes them cleanly on plugin unload', async () => {
		const plugin = createPlugin();
		await plugin.onload();

		const exportModal = plugin.openExportModal();
		const importModal = plugin.openImportModal();
		expect(plugin.openModals.size).toBe(2);

		const exportClose = vi.spyOn(exportModal, 'close');
		const importClose = vi.spyOn(importModal, 'close');
		plugin.onunload();

		expect(exportClose).toHaveBeenCalledTimes(1);
		expect(importClose).toHaveBeenCalledTimes(1);
		expect(plugin.openModals.size).toBe(0);
	});

	it('renders accessible live status and alert regions in ExportBaseModal and updates Pro value copy', async () => {
		const app = App.createConfigured__({
			files: {
				'Notes/Alpha.md': '---\nstatus: open\n---\n# Alpha\n',
			},
		});
		const plugin = new BasesCsvSyncPlugin(app as never, manifest as never);
		await plugin.onload();

		const exportModal = plugin.openExportModal();
		await Promise.resolve();

		const warn = exportModal.contentEl.querySelector('.bcs-warn');
		expect(warn?.getAttribute('role')).toBe('alert');
		expect(warn?.getAttribute('aria-live')).toBe('assertive');

		const preview = exportModal.contentEl.querySelector('.bcs-preview');
		expect(preview?.getAttribute('role')).toBe('status');
		expect(preview?.getAttribute('aria-live')).toBe('polite');

		const table = exportModal.contentEl.querySelector('table.bcs-diff-table');
		expect(table?.getAttribute('aria-label')).toBe('Export preview');
		expect(table?.querySelector('th')?.getAttribute('scope')).toBe('col');

		expect(PRO_VALUE_HEADLINE).toContain('278+ NoteMods plugins');
		plugin.onunload();
	});
});
