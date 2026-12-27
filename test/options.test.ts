import { expect, test } from 'vitest';
import { runSourceScript } from './helpers/run-source.js';

test('ライブラリでも環境変数のタイムアウト既定値を保持し、明示した値を優先する', async () => {
	const result = await runSourceScript(`
		process.env.SUMMALY_RESPONSE_TIMEOUT = '75';
		process.env.SUMMALY_OPERATION_TIMEOUT = '125';
		const { createSummaly } = await import(SOURCE_INDEX);
		const { defineSummalyPlugin } = await import(new URL('./plugin/index.ts', SOURCE_INDEX));
		const seen = [];
		const plugin = defineSummalyPlugin({
			name: 'settings',
			test: () => true,
			summarize: async ({ options }) => {
				seen.push([options.responseTimeout, options.operationTimeout]);
				return { title: 'Settings' };
			},
		});
		const summarize = createSummaly({ followRedirects: false, plugins: [plugin] });
		await summarize('https://settings.example/');
		await summarize('https://settings.example/', { responseTimeout: 42, operationTimeout: 43 });
		await summarize.close();
		console.log(JSON.stringify(seen));
	`);

	expect(result.code).toBe(0);
	expect(result.stderr).toBe('');
	expect(JSON.parse(result.stdout)).toEqual([[75, 125], [42, 43]]);
});

test('共有キャッシュの summary と favicon のキーにも環境変数の有効なタイムアウトを含める', async () => {
	const keys = await Promise.all([75, 150].map(async timeout => {
		const result = await runSourceScript(`
			process.env.SUMMALY_RESPONSE_TIMEOUT = '${timeout}';
			process.env.SUMMALY_OPERATION_TIMEOUT = '${timeout + 50}';
			const { buildRequestKey, buildIconKey } = await import(new URL('./cache/key.ts', SOURCE_INDEX));
			const url = 'https://settings.example/';
			const explicit = { responseTimeout: ${timeout}, operationTimeout: ${timeout + 50} };
			console.log(JSON.stringify({
				defaults: [buildRequestKey(url, {}), buildIconKey(url, {})],
				explicit: [buildRequestKey(url, explicit), buildIconKey(url, explicit)],
			}));
		`);

		expect(result.code).toBe(0);
		expect(result.stderr).toBe('');
		const parsed = JSON.parse(result.stdout) as { defaults: string[]; explicit: string[] };

		expect(parsed.defaults).toEqual(parsed.explicit);

		return parsed.defaults;
	}));

	expect(keys[0][0]).not.toBe(keys[1][0]);
	expect(keys[0][1]).not.toBe(keys[1][1]);
});
