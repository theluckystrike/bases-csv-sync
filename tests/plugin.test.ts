import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, Modal } from 'obsidian';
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
});
