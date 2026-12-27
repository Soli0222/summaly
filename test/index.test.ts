/**
 * Tests!
 */

'use strict';

/* dependencies below */

import fs, { readdirSync } from 'node:fs';
import dns from 'node:dns/promises';
import process from 'node:process';
import { dirname } from 'node:path';
import { connect } from 'node:net';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Agent as httpAgent } from 'node:http';
import { Agent as httpsAgent } from 'node:https';
import { expect, test, describe, beforeEach, afterEach, vi } from 'vitest';
import fastify, { type FastifyInstance } from 'fastify';
import { summaly, summalyDefaultOptions } from '@/index.js';
import { StatusError } from '@/utils/status-error.js';
import { getResponse, setAgent } from '@/utils/got.js';
import { parseOEmbed, test as testXUrl } from '@/plugins/x.js';

const _filename = fileURLToPath(import.meta.url);
const _dirname = dirname(_filename);

/* settings below */

Error.stackTraceLimit = Infinity;

// During the test the env variable is set to test
process.env.NODE_ENV = 'test';

const port = 3060;
const host = `http://localhost:${port}`;

// Display detail of unhandled promise rejection
process.on('unhandledRejection', console.dir);

let app: FastifyInstance | null = null;

function skippableTest(name: string, fn: () => void) {
	if (process.env.SKIP_NETWORK_TEST === 'true') {
		console.log(`[SKIP] ${name}`);
		test.skip(name, fn);
	} else {
		test(name, fn);
	}
}

/* tests below */
afterEach(async () => {
	vi.restoreAllMocks();
	setAgent({});
	process.env.SUMMALY_ALLOW_PRIVATE_IP = 'false';
	if (app != null) {
		await app.close();
		app = null;
	}
});

describe('network tests', () => {
	skippableTest('Stage Bye Stage', async () => {
		// If this test fails, you must rewrite the result data and the example in README.md.
		const summary = await summaly('https://www.youtube.com/watch?v=NMIEAhH_fTU');
		expect(summary).toEqual(
			{
				'title': '【アイドルマスター】「Stage Bye Stage」(歌：島村卯月、渋谷凛、本田未央)',
				'icon': 'https://www.youtube.com/s/desktop/14cba078/img/favicon.ico',
				'description': 'Website▶https://columbia.jp/idolmaster/Playlist▶https://www.youtube.com/playlist?list=PL83A2998CF3BBC86D2018年7月18日発売予定THE IDOLM@STER CINDERELLA GIRLS CG STAR...',
				'thumbnail': 'https://i.ytimg.com/vi/NMIEAhH_fTU/maxresdefault.jpg',
				'thumbnailStyle': null,
				'player': {
					'url': 'https://www.youtube.com/embed/NMIEAhH_fTU?feature=oembed',
					'width': 200,
					'height': 113,
					'allow': [
						'autoplay',
						'clipboard-write',
						'encrypted-media',
						'picture-in-picture',
						'web-share',
						'fullscreen',
					],
				},
				'sitename': 'YouTube',
				'sensitive': false,
				'activityPub': null,
				'fediverseCreator': null,
				'url': 'https://www.youtube.com/watch?v=NMIEAhH_fTU',
			},
		);
	});

	test('Rejects localhost before the preliminary HEAD reaches it', async () => {
		const requests = vi.fn();
		app = fastify();
		app.get('*', (request, reply) => {
			requests(request.method);
			const content = fs.readFileSync(_dirname + '/htmls/basic.html');
			reply.header('content-length', content.length);
			reply.header('content-type', 'text/html');
			return reply.send(content);
		});
		await app.listen({ port });

		await expect(summaly(host)).rejects.toMatchObject({ name: 'StatusError', statusCode: 400, message: expect.stringContaining('Private IP rejected') });
		expect(requests).not.toHaveBeenCalled();
	});

	test.each(['10.0.0.1', '127.0.0.1', '169.254.1.1', '192.0.2.1', '[::1]', '[fc00::1]', '[fe80::1]', '[::ffff:127.0.0.1]', '[2001:db8::1]'])(
		'Rejects a non-public IP literal before connecting: %s', async address => {
			await expect(summaly(`http://${address}/`, { followRedirects: false, responseTimeout: 100 })).rejects
				.toMatchObject({ statusCode: 400, message: expect.stringContaining('Private IP rejected') });
		},
	);

	test('Rejects a DNS result that mixes public and private addresses', async () => {
		const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([
			{ address: '1.1.1.1', family: 4 },
			{ address: '10.0.0.1', family: 4 },
		]);
		await expect(summaly('http://mixed.example/', { responseTimeout: 100 })).rejects
			.toMatchObject({ statusCode: 400, message: 'Private IP rejected 10.0.0.1' });
		expect(lookup).toHaveBeenCalledTimes(1);
	});

	test('Fails closed when DNS returns no addresses', async () => {
		vi.spyOn(dns, 'lookup').mockResolvedValue([]);
		await expect(summaly('http://empty.example/', { responseTimeout: 100 })).rejects
			.toMatchObject({ name: 'StatusError', message: expect.stringContaining('Cannot determine IP') });
	});

	test('Connects using only the checked DNS answers and rejects a missing peer IP', async () => {
		const approved = [
			{ address: '1.1.1.1', family: 4 },
			{ address: '2606:4700:4700::1111', family: 6 },
		];
		const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue(approved);
		app = fastify();
		app.get('/', (_, reply) => reply.type('text/html').send('<title>Local test fixture</title>'));
		await app.listen({ host: '127.0.0.1', port });
		const http = new httpAgent();
		let peer: string | undefined = '1.1.1.1';
		const pinnedLookup = vi.fn();
		vi.spyOn(http, 'createConnection').mockImplementation(options => {
			// Exercise the lookup supplied to the transport without dialing a public server.
			options.lookup?.('public.example', { all: true }, pinnedLookup);
			const socket = connect({ host: '127.0.0.1', port });
			Object.defineProperty(socket, 'remoteAddress', { value: peer });
			return socket;
		});

		try {
			setAgent({ http });
			const args = {
				url: `http://public.example:${port}/`,
				method: 'GET' as const,
				headers: { connection: 'close' },
			};
			await expect(getResponse(args)).resolves.toMatchObject({ statusCode: 200 });
			peer = undefined;
			await expect(getResponse(args)).rejects.toMatchObject({ name: 'StatusError', message: 'Cannot determine IP address' });
			expect(lookup.mock.calls).toEqual(Array.from({ length: 2 }, () => ['public.example', { all: true }]));
			expect(pinnedLookup.mock.calls.map(([error, addresses]) => [error, addresses])).toEqual([[null, approved], [null, approved]]);
		} finally {
			http.destroy();
		}
	});

	test.each([
		['HEAD', 'http://127.0.0.1'],
		['GET', 'http://private.example'],
	])('Rejects a %s redirect to a private destination', async (method, destination) => {
		const requests = vi.fn();
		const lookup = vi.spyOn(dns, 'lookup').mockImplementation(async hostname => [
			{ address: hostname === 'private.example' ? '10.0.0.1' : '1.1.1.1', family: 4 },
		]);
		app = fastify();
		app.get('/', (request, reply) => {
			requests(request.method);
			return reply.redirect(`${destination}:${port}/private`);
		});
		app.get('/private', (request, reply) => {
			requests(request.method);
			return reply.redirect(`http://public.example:${port}/`);
		});
		await app.listen({ host: '127.0.0.1', port });
		const http = new httpAgent();
		const createConnection = vi.spyOn(http, 'createConnection').mockImplementation(() => {
			// Route the synthetic public first hop to the local fixture without external network access.
			const socket = connect({ host: '127.0.0.1', port });
			Object.defineProperty(socket, 'remoteAddress', { value: '1.1.1.1' });
			return socket;
		});

		try {
			setAgent({ http });
			const result = method === 'HEAD'
				? summaly(`http://public.example:${port}/`)
				: getResponse({ url: `http://public.example:${port}/`, method: 'GET', headers: {}, followRedirects: true });
			await expect(result).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('Private IP rejected') });
			expect(requests.mock.calls).toEqual([[method]]);
			expect(createConnection).toHaveBeenCalledTimes(1);
			expect(lookup.mock.calls.map(([hostname]) => hostname)).toEqual(method === 'HEAD' ? ['public.example'] : ['public.example', 'private.example']);
		} finally {
			http.destroy();
		}
	});
});

describe('X plugin', () => {
	test('X/Twitterのstatus URLを判定する', () => {
		expect(testXUrl(new URL('https://x.com/alice/status/1234567890'))).toBe(true);
		expect(testXUrl(new URL('https://twitter.com/alice/status/1234567890/photo/1'))).toBe(true);
		expect(testXUrl(new URL('https://mobile.twitter.com/alice/statuses/1234567890'))).toBe(true);
		expect(testXUrl(new URL('https://x.com/alice'))).toBe(false);
		expect(testXUrl(new URL('https://example.com/alice/status/1234567890'))).toBe(false);
	});

	test('oEmbedの結果から summary を作る', () => {
		const summary = parseOEmbed({
			author_name: 'Alice',
			author_url: 'https://x.com/alice',
			html: '<blockquote class="twitter-tweet"><p lang="ja" dir="ltr">hello<br>world</p>&mdash; Alice (@alice) <a href="https://x.com/alice/status/1234567890">December 20, 2026</a></blockquote>',
		});

		expect(summary).toMatchObject({
			title: 'Alice (@alice)',
			icon: 'https://x.com/favicon.ico',
			description: 'hello\nworld',
			thumbnail: null,
			thumbnailStyle: null,
			sitename: 'X',
			sensitive: false,
		});
	});

	test('oEmbedのhtmlがない場合は null を返す', () => {
		expect(parseOEmbed({})).toBeNull();
	});
});

describe('local tests', () => {
	beforeEach(() => {
		// デフォルトではlocalhostへのアクセスを許可しないため、テスト中は環境変数で許可する
		process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';
	});

	test('basic', async () => {
		app = fastify();
		app.get('/', (request, reply) => {
			const content = fs.readFileSync(_dirname + '/htmls/basic.html');
			reply.header('content-length', content.length);
			reply.header('content-type', 'text/html');
			return reply.send(content);
		});
		await app.listen({ port });
		expect(await summaly(host)).toEqual({
			title: 'KISS principle',
			icon: null,
			description: null,
			thumbnail: null,
			thumbnailStyle: null,
			player: {
				url: null,
				width: null,
				height: null,
				'allow': [
					'autoplay',
					'encrypted-media',
					'fullscreen',
				],
			},
			sitename: 'localhost:3060',
			sensitive: false,
			url: host + '/',
			activityPub: null,
			fediverseCreator: null,
		});
	});

	test('faviconがHTML上で指定されていないが、ルートに存在する場合、正しく設定される', async () => {
		app = fastify();
		app.get('/', (request, reply) => {
			const content = fs.readFileSync(_dirname + '/htmls/no-favicon.html');
			reply.header('content-length', content.length);
			reply.header('content-type', 'text/html');
			return reply.send(content);
		});
		app.get('/favicon.ico', (_, reply) => reply.status(200).send());
		await app.listen({ port });

		const summary = await summaly(host);
		expect(summary.icon).toBe(`${host}/favicon.ico`);
	});

	test('faviconがHTML上で指定されていなくて、ルートにも存在しなかった場合 null になる', async () => {
		app = fastify();
		app.get('/', (request, reply) => {
			const content = fs.readFileSync(_dirname + '/htmls/no-favicon.html');
			reply.header('content-length', content.length);
			reply.header('content-type', 'text/html');
			return reply.send(content);
		});
		app.get('*', (_, reply) => reply.status(404).send());
		await app.listen({ port });

		const summary = await summaly(host);
		expect(summary.icon).toBe(null);
	});

	test('titleがcleanupされる', async () => {
		app = fastify();
		app.get('/', (request, reply) => {
			const content = fs.readFileSync(_dirname + '/htmls/og-title.html');
			reply.header('content-length', content.length);
			reply.header('content-type', 'text/html');
			return reply.send(content);
		});
		await app.listen({ port });

		const summary = await summaly(host);
		expect(summary.title).toBe('Strawberry Pasta');
	});

	describe('Private IP blocking', () => {
		beforeEach(() => {
			process.env.SUMMALY_ALLOW_PRIVATE_IP = 'false';
			app = fastify();
			app.get('*', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/og-title.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			return app.listen({ port });
		});

		test('private ipなサーバーの情報を取得できない', async () => {
			const summary = await summaly(host).catch((e: StatusError) => e);
			if (summary instanceof StatusError) {
				expect(summary.name).toBe('StatusError');
			} else {
				expect(summary).toBeInstanceOf(StatusError);
			}
		});

		test('custom agents do not disable the private IP check', async () => {
			await expect(summaly(host, {
				agent: {
					http: new httpAgent({ keepAlive: true }),
					https: new httpsAgent({ keepAlive: true }),
				},
			})).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('Private IP rejected') });
		});

		test('agentが空のオブジェクトの場合はprivate ipを許可しない', async () => {
			const summary = await summaly(host, { agent: {} }).catch((e: StatusError) => e);
			if (summary instanceof StatusError) {
				expect(summary.name).toBe('StatusError');
			} else {
				expect(summary).toBeInstanceOf(StatusError);
			}
		});

		afterEach(() => {
			process.env.SUMMALY_ALLOW_PRIVATE_IP = 'true';
		});
	});

	describe('OGP', () => {
		test('title', async () => {
			app = fastify();
			app.get('*', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/og-title.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.title).toBe('Strawberry Pasta');
		});

		test('description', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/og-description.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.description).toBe('Strawberry Pasta');
		});

		test('site_name', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/og-site_name.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.sitename).toBe('Strawberry Pasta');
		});

		test('thumbnail', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/og-image.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.thumbnail).toBe('https://himasaku.net/himasaku.png');
		});
	});

	describe('TwitterCard', () => {
		test('title', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/twitter-title.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.title).toBe('Strawberry Pasta');
		});

		test('description', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/twitter-description.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.description).toBe('Strawberry Pasta');
		});

		test('thumbnail', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/twitter-image.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.thumbnail).toBe('https://himasaku.net/himasaku.png');
		});

		test.each([
			['missing', 'basic.html', null],
			['summary', 'twitter-card-summary.html', 'summary'],
			['summary_large_image', 'twitter-card-summary-large-image.html', 'summary_large_image'],
			['unsupported', 'twitter-card-player.html', null],
		])('thumbnailStyle: %s', async (_label, html, expected) => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + `/htmls/${html}`);
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.thumbnailStyle).toBe(expected);
		});

		test('Player detection - PeerTube:video => video', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/player-peertube-video.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/embedurl');
			expect(summary.player.allow).toStrictEqual(['autoplay', 'encrypted-media', 'fullscreen']);
		});

		test('Player detection - Pleroma:video => video', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/player-pleroma-video.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/embedurl');
			expect(summary.player.allow).toStrictEqual(['autoplay', 'encrypted-media', 'fullscreen']);
		});

		test('Player detection - Pleroma:image => image', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/player-pleroma-image.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.thumbnail).toBe('https://example.com/imageurl');
		});
	});

	describe('oEmbed', () => {
		const setUpFastify = async (oEmbed: string | object, htmlPath = 'htmls/oembed.html') => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(new URL(htmlPath, import.meta.url));
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			app.get('/oembed.json', (request, reply) => {
				const content = typeof oEmbed === 'string'
					? fs.readFileSync(new URL(oEmbed, new URL('oembed/', import.meta.url)))
					: Buffer.from(JSON.stringify(oEmbed));
				reply.header('content-length', content.length);
				reply.header('content-type', 'application/json');
				return reply.send(content);
			});
			await app.listen({ port });
		};

		for (const filename of readdirSync(new URL('oembed/invalid', import.meta.url))) {
			test(`Invalidity test: ${filename}`, async () => {
				await setUpFastify(`invalid/${filename}`);
				const summary = await summaly(host);
				expect(summary.player.url).toBe(null);
			});
		}

		test('basic properties', async () => {
			await setUpFastify('oembed.json');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
			expect(summary.player.width).toBe(500);
			expect(summary.player.height).toBe(300);
		});

		test('type: video', async () => {
			await setUpFastify('oembed-video.json');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
			expect(summary.player.width).toBe(500);
			expect(summary.player.height).toBe(300);
		});

		test('max height', async () => {
			await setUpFastify('oembed-too-tall.json');
			const summary = await summaly(host);
			expect(summary.player.height).toBe(1024);
		});

		test('children are ignored', async () => {
			await setUpFastify('oembed-iframe-child.json');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
		});

		test('allows fullscreen', async () => {
			await setUpFastify('oembed-allow-fullscreen.json');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
			expect(summary.player.allow).toStrictEqual(['fullscreen']);
		});

		test.each([
			[' '.repeat(100_000), []],
			[' \t autoplay  ;  ; gyroscope ;\t fullscreen \t ', ['autoplay', 'fullscreen']],
		])('trims allow directives and accepts an empty directive list (%#)', async (allow, expected) => {
			await setUpFastify({
				version: '1.0',
				type: 'rich',
				html: `<iframe src='https://example.com/' allow='${allow}'></iframe>`,
				width: 500,
				height: 300,
			});
			expect((await summaly(host)).player).toMatchObject({ url: 'https://example.com/', allow: expected });
		});

		test('allows legacy allowfullscreen', async () => {
			await setUpFastify('oembed-allow-fullscreen-legacy.json');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
			expect(summary.player.allow).toStrictEqual(['fullscreen']);
		});

		test('allows safelisted permissions', async () => {
			await setUpFastify('oembed-allow-safelisted-permissions.json');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
			expect(summary.player.allow).toStrictEqual([
				'autoplay', 'clipboard-write', 'fullscreen',
				'encrypted-media', 'picture-in-picture', 'web-share',
			]);
		});

		test('ignores rare permissions', async () => {
			await setUpFastify('oembed-ignore-rare-permissions.json');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
			expect(summary.player.allow).toStrictEqual(['autoplay']);
		});

		test('oEmbed with relative path', async () => {
			await setUpFastify('oembed.json', 'htmls/oembed-relative.html');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
		});

		test('oEmbed with nonexistent path', async () => {
			await setUpFastify('oembed.json', 'htmls/oembed-nonexistent-path.html');
			const summary = await summaly(host);
			expect(summary.player.url).toBe(null);
			expect(summary.description).toBe('nonexistent');
		});

		test('oEmbed with wrong path', async () => {
			await setUpFastify('oembed.json', 'htmls/oembed-wrong-path.html');
			const summary = await summaly(host);
			expect(summary.player.url).toBe(null);
			expect(summary.description).toBe('wrong url');
		});

		test('oEmbed with OpenGraph', async () => {
			await setUpFastify('oembed.json', 'htmls/oembed-and-og.html');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
			expect(summary.description).toBe('blobcats rule the world');
		});

		test('Invalid oEmbed with valid OpenGraph', async () => {
			await setUpFastify('invalid/oembed-insecure.json', 'htmls/oembed-and-og.html');
			const summary = await summaly(host);
			expect(summary.player.url).toBe(null);
			expect(summary.description).toBe('blobcats rule the world');
		});

		test('oEmbed with og:video', async () => {
			await setUpFastify('oembed.json', 'htmls/oembed-and-og-video.html');
			const summary = await summaly(host);
			expect(summary.player.url).toBe('https://example.com/');
			expect(summary.player.allow).toStrictEqual([]);
		});

		test('width: 100%', async () => {
			await setUpFastify('oembed-percentage-width.json');
			const summary = await summaly(host);
			expect(summary.player.width).toBe(null);
			expect(summary.player.height).toBe(300);
		});
	});

	describe('ActivityPub', () => {
		test('Basic', async () => {
			app = fastify();
			app.get('*', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/activitypub.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.activityPub).toBe('https://misskey.test/notes/abcdefg');
		});

		test('Null', async () => {
			app = fastify();
			app.get('*', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/basic.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.activityPub).toBe(null);
		});
	});

	describe('Fediverse Creator', () => {
		test('Basic', async () => {
			app = fastify();
			app.get('*', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/fediverse-creator.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.fediverseCreator).toBe('@test@example.com');
		});

		test('Null', async () => {
			app = fastify();
			app.get('*', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/basic.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			const summary = await summaly(host);
			expect(summary.fediverseCreator).toBeNull();
		});
	});

	describe('sensitive', () => {
		test('default', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/basic.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });
			expect((await summaly(host)).sensitive).toBe(false);
		});

		test('mixi:content-rating 1', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/mixi-sensitive.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });
			expect((await summaly(host)).sensitive).toBe(true);
		});

		test('meta rating adult', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/meta-adult-sensitive.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });
			expect((await summaly(host)).sensitive).toBe(true);
		});

		test('meta rating rta', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/meta-rta-sensitive.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });
			expect((await summaly(host)).sensitive).toBe(true);
		});

		test('HTTP Header rating adult', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/basic.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				reply.header('rating', 'adult');
				return reply.send(content);
			});
			await app.listen({ port });
			expect((await summaly(host)).sensitive).toBe(true);
		});

		test('HTTP Header rating rta', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				const content = fs.readFileSync(_dirname + '/htmls/basic.html');
				reply.header('content-length', content.length);
				reply.header('content-type', 'text/html');
				reply.header('rating', 'RTA-5042-1996-1400-1577-RTA');
				return reply.send(content);
			});
			await app.listen({ port });
			expect((await summaly(host)).sensitive).toBe(true);
		});
	});

	describe('UserAgent', () => {
		test('UA設定が反映されていること', async () => {
			const content = fs.readFileSync(_dirname + '/htmls/basic.html');
			let ua: string | undefined = undefined;

			app = fastify();
			app.get('/', (request, reply) => {
				reply.header('content-length', content.byteLength);
				reply.header('content-type', 'text/html');
				ua = request.headers['user-agent'];
				return reply.send(content);
			});
			await app.listen({ port });
			await summaly(host, { userAgent: 'test-ua' });

			expect(ua).toBe('test-ua');
		});
	});

	describe('options', () => {
		test('指定したオプションが以降の呼び出しに引き継がれないこと', async () => {
			const content = fs.readFileSync(_dirname + '/htmls/basic.html');
			const defaults = { ...summalyDefaultOptions };

			app = fastify();
			app.get('/', (request, reply) => {
				reply.header('content-length', content.byteLength);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			await expect(summaly(host, { contentLengthLimit: content.byteLength - 1, userAgent: 'test-ua' })).rejects.toThrow();
			expect(summalyDefaultOptions).toEqual(defaults);
			expect(await summaly(host)).toBeDefined();
		});
	});

	describe('content-length limit', () => {
		test('content-lengthの上限以内であればエラーが起こらないこと', async () => {
			const content = fs.readFileSync(_dirname + '/htmls/basic.html');

			app = fastify();
			app.get('/', (request, reply) => {
				reply.header('content-length', content.byteLength);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			expect(await summaly(host, { contentLengthLimit: content.byteLength })).toBeDefined();
		});

		test('content-lengthの上限を超えているとエラーになる事', async () => {
			const content = fs.readFileSync(_dirname + '/htmls/basic.html');

			app = fastify();
			app.get('/', (request, reply) => {
				reply.header('content-length', content.byteLength);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			await expect(summaly(host, { contentLengthLimit: content.byteLength - 1 })).rejects.toThrow();
		});

		test('content-lengthなしのストリーム受信中に上限を超えるとエラーになること', async () => {
			const chunk = Buffer.alloc(32, 'a');

			app = fastify();
			app.get('/', (request, reply) => {
				reply.header('content-type', 'text/html');
				return reply.send(Readable.from((async function* () {
					yield chunk;
					yield chunk;
				})()));
			});
			await app.listen({ port });

			await expect(summaly(host, { contentLengthLimit: 16 })).rejects.toThrow(/maxSize exceeded \(\d+ > 16\) on response/);
		});
	});

	describe('content-length required', () => {
		test('[オプション有効化時] content-lengthが返された場合はエラーとならないこと', async () => {
			const content = fs.readFileSync(_dirname + '/htmls/basic.html');

			app = fastify();
			app.get('/', (request, reply) => {
				reply.header('content-length', content.byteLength);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			expect(await summaly(host, { contentLengthRequired: true, contentLengthLimit: content.byteLength })).toBeDefined();
		});

		test('[オプション有効化時] content-lengthが返されない場合はエラーとなること', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				reply.header('content-type', 'text/html');
				// streamで渡さないとcontent-lengthを自動で設定されてしまう
				return reply.send(fs.createReadStream(_dirname + '/htmls/basic.html'));
			});
			await app.listen({ port });

			await expect(summaly(host, { contentLengthRequired: true })).rejects.toThrow();
		});

		test('[オプション無効化時] content-lengthが返された場合はエラーとならないこと', async () => {
			const content = fs.readFileSync(_dirname + '/htmls/basic.html');

			app = fastify();
			app.get('/', (request, reply) => {
				reply.header('content-length', content.byteLength);
				reply.header('content-type', 'text/html');
				return reply.send(content);
			});
			await app.listen({ port });

			expect(await summaly(host, { contentLengthRequired: false, contentLengthLimit: content.byteLength })).toBeDefined();
		});

		test('[オプション無効化時] content-lengthが返されなくてもエラーとならないこと', async () => {
			app = fastify();
			app.get('/', (request, reply) => {
				reply.header('content-type', 'text/html');
				// streamで渡さないとcontent-lengthを自動で設定されてしまう
				return reply.send(fs.createReadStream(_dirname + '/htmls/basic.html'));
			});
			await app.listen({ port });

			expect(await summaly(host, { contentLengthRequired: false })).toBeDefined();
		});
	});
});
