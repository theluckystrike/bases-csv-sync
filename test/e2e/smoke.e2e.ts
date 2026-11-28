import { browser, expect } from '@wdio/globals';
import { pluginId, reloadPlugin } from './load';

describe(`${pluginId} smoke test`, function () {
	it('is enabled and reloads with no console errors', async function () {
		const state = await reloadPlugin(pluginId);
		expect(state).toEqual({ enabled: true, reloaded: true, errors: [] });
	});

	it('opens the export base modal and detects vault base files', async function () {
		await browser.executeObsidianCommand(`${pluginId}:export-base-csv`);
		await browser.$('.modal.bcs-modal').waitForExist({ timeout: 5000 });
		const text = await browser.$('.modal.bcs-modal').getText();
		expect(text).toContain('Export base view');
		expect(text).toContain('Ready to export');
		await browser.keys('Escape');
		await browser.$('.modal.bcs-modal').waitForExist({ timeout: 5000, reverse: true });
	});

	it('opens the import CSV modal and parses the vault CSV file', async function () {
		await browser.executeObsidianCommand(`${pluginId}:import-csv-notes`);
		await browser.$('.modal.bcs-modal').waitForExist({ timeout: 5000 });
		const text = await browser.$('.modal.bcs-modal').getText();
		expect(text).toContain('Import CSV into notes');
		expect(text).toContain('Parsed 2 row(s)');
		await browser.keys('Escape');
		await browser.$('.modal.bcs-modal').waitForExist({ timeout: 5000, reverse: true });
	});

	it('opens the settings tab with saved profiles and renders controls and Pro section without error', async function () {
		const result = await browser.executeObsidian(async ({ app }, id) => {
			interface SettingApi {
				open(): void;
				openTabById(tabId: string): void;
				close(): void;
				activeTab?: { update?: () => void };
			}
			interface PluginApi {
				settings: {
					profiles: Array<Record<string, unknown>>;
				};
			}
			const setting = (app as unknown as { setting: SettingApi }).setting;
			const plugin = (app as unknown as { plugins: { plugins: Record<string, PluginApi> } }).plugins.plugins[id];
			const prevProfiles = plugin ? [...plugin.settings.profiles] : [];
			if (plugin) {
				plugin.settings.profiles = [
					{
						id: 'e2e-profile',
						name: 'Sample weekly sync',
						mode: 'two-way',
						basePath: 'Projects.base',
						viewName: 'Active Projects',
						csvPath: 'imports/tasks.csv',
						keyProperty: 'id',
						targetFolder: 'Projects',
						mergePolicy: 'csv-wins',
						includeFormulas: false,
						format: 'csv',
					},
				];
			}
			const errors: string[] = [];
			const originalError = console.error;
			console.error = (...args: unknown[]) => {
				errors.push(args.map(String).join(' '));
				originalError(...args);
			};
			try {
				setting.open();
				setting.openTabById(id);
				setting.activeTab?.update?.();
				await new Promise((r) => setTimeout(r, 350));
				const content =
					activeDocument.querySelector('.modal.mod-settings .vertical-tab-content, .vertical-tab-content')?.textContent ?? '';
				return { content, errors };
			} finally {
				console.error = originalError;
				setting.close();
				if (plugin) {
					plugin.settings.profiles = prevProfiles;
					setting.activeTab?.update?.();
				}
			}
		}, pluginId);
		expect(result.errors).toEqual([]);
		expect(result.content).toContain('Default export folder');
		expect(result.content).toContain('CSV delimiter');
		expect(result.content).toContain('Sample weekly sync');
		expect(result.content).toContain('Delete');
		expect(result.content).toContain('Pro');
	});
});
