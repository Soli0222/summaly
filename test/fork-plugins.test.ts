import type http from 'node:http';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createSummaly, type SummalyOptions } from '@/index.js';
import { niconico } from '@/builtin-plugins/niconico.js';
import { parseOEmbed, x } from '@/builtin-plugins/x.js';
import { loopbackAgents } from './helpers/loopback-agent.js';
import { startTestServer } from './helpers/test-server.js';

const cleanups: (() => void | Promise<void>)[] = [];
const page = '<html><head><title>Video</title><meta name="description" content="Description"></head></html>';

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
	vi.unstubAllEnvs();
});

async function provider(handler: http.RequestListener, options: SummalyOptions = {}) {
	const received: { host: string; url: string; headers: http.IncomingHttpHeaders }[] = [];
	const server = await startTestServer((req, res) => {
		received.push({ host: req.headers.host ?? '', url: req.url ?? '', headers: req.headers });
		if (req.url === '/favicon.ico') {
			res.writeHead(404).end();
		} else {
			handler(req, res);
		}
	});

	cleanups.push(() => server.close());
	const agents = loopbackAgents(Number(new URL(server.url).port));

	cleanups.push(() => agents.destroy());
	vi.stubEnv('SUMMALY_ALLOW_PRIVATE_IP', 'true');
	const summarize = createSummaly({
		...options,
		followRedirects: false,
		agent: { http: agents.http, https: agents.https },
	});

	cleanups.push(() => summarize.close());

	return { summarize, received };
}

describe('niconico', () => {
	test.each([
		['https://nicovideo.jp/watch/sm9', true],
		['https://www.nicovideo.jp/watch/sm9', true],
		['https://nicovideo.jp.example/watch/sm9', false],
	])('matches %s', (url, expected) => {
		expect(niconico.test(new URL(url))).toBe(expected);
	});

	test('通常のページを取得できれば Nicozon に要求しない', async () => {
		const { summarize, received } = await provider((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(page));
		const summary = await summarize('https://www.nicovideo.jp/watch/sm9');

		expect(summary).toMatchObject({ title: 'Video', description: 'Description', url: 'https://www.nicovideo.jp/watch/sm9' });
		expect(received.every(request => request.host === 'www.nicovideo.jp')).toBe(true);
	});

	test('HTTP エラーなら Nicozon に切り替え、公式プレイヤーとアイコンを返す', async () => {
		const { summarize, received } = await provider((req, res) => {
			if (req.headers.host === 'www.nicovideo.jp') {
				res.writeHead(403).end();
			} else {
				res.writeHead(200, { 'content-type': 'text/html' }).end(page);
			}
		}, { userAgent: 'fork-test/1.0', lang: 'ja-JP', contentLengthLimit: 4096 });
		const summary = await summarize('https://www.nicovideo.jp/watch/sm9');

		expect(summary).toMatchObject({
			title: 'Video',
			description: 'Description',
			sitename: 'ニコニコ動画',
			icon: 'https://resource.video.nimg.jp/web/images/favicon/favicon.ico',
			player: { url: 'https://embed.nicovideo.jp/watch/sm9?autoplay=1', width: 640, height: 360 },
			url: 'https://www.nicovideo.jp/watch/sm9',
		});
		const retry = received.find(request => request.host === 'www.nicozon.net' && request.url === '/watch/sm9');

		expect(retry?.headers['user-agent']).toBe('fork-test/1.0');
		expect(retry?.headers['accept-language']).toBe('ja-JP');
	});

	test('Nicozon も失敗した場合は成功した要約を捏造しない', async () => {
		const { summarize, received } = await provider((_req, res) => res.writeHead(403).end());

		await expect(summarize('https://www.nicovideo.jp/watch/sm9')).rejects.toMatchObject({ statusCode: 403 });
		expect(received.filter(request => request.url === '/watch/sm9').map(request => request.host))
			.toEqual(['www.nicovideo.jp', 'www.nicozon.net']);
	});

	test('フォールバックの通信にもサイズ上限がかかる', async () => {
		const { summarize } = await provider((req, res) => {
			if (req.headers.host === 'www.nicovideo.jp') {
				res.writeHead(403).end();
			} else {
				res.writeHead(200, { 'content-type': 'text/html' }).end(page.repeat(10));
			}
		}, { contentLengthLimit: 100 });

		await expect(summarize('https://www.nicovideo.jp/watch/sm9')).rejects.toThrow();
	});
});

describe('X oEmbed', () => {
	test.each([
		['https://x.com/alice/status/1234567890', true],
		['https://twitter.com/alice/status/1234567890/photo/1', true],
		['https://mobile.twitter.com/alice/statuses/1234567890', true],
		['https://x.com/alice', false],
		['https://example.com/alice/status/1234567890', false],
	])('matches %s', (url, expected) => expect(x.test(new URL(url))).toBe(expected));

	test('以前の oEmbed の結果と同じタイトル・改行・エンティティを返す', () => {
		expect(parseOEmbed({
			author_name: 'Alice',
			author_url: 'https://x.com/alice',
			html: '<blockquote class="twitter-tweet"><p lang="ja" dir="ltr">hello<br>world &amp; friends</p>&mdash; Alice</blockquote>',
		})).toMatchObject({
			title: 'Alice (@alice)',
			description: 'hello\nworld & friends',
			icon: 'https://x.com/favicon.ico',
			sitename: 'X',
			thumbnail: null,
			sensitive: false,
		});
	});

	test.each([{}, null, [], { html: '' }].map(value => [value]))('html がなければ null を返す (%j)', value => {
		expect(parseOEmbed(value)).toBeNull();
	});

	test('公式 endpoint に正規化した URL と言語を送り、ctx の User-Agent を使う', async () => {
		const { summarize, received } = await provider((_req, res) => {
			res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
				author_name: 'Alice',
				author_url: 'https://x.com/alice',
				html: '<blockquote class="twitter-tweet"><p>Hello</p></blockquote>',
			}));
		}, { userAgent: 'fork-test/1.0', lang: 'ja-JP' });
		const url = 'https://mobile.twitter.com/alice/statuses/1234567890/photo/1';
		const summary = await summarize(url);
		const request = received[0];
		const endpoint = new URL(request.url, 'https://publish.x.com');

		expect(summary).toMatchObject({ title: 'Alice (@alice)', description: 'Hello', url });
		expect(request.host).toBe('publish.x.com');
		expect(endpoint.pathname).toBe('/oembed');
		expect(endpoint.searchParams.get('url')).toBe('https://x.com/alice/status/1234567890');
		expect(endpoint.searchParams.get('omit_script')).toBe('true');
		expect(endpoint.searchParams.get('lang')).toBe('ja-JP');
		expect(request.headers['user-agent']).toBe('fork-test/1.0');
		expect(received).toHaveLength(1);
	});

	test.each(['invalid-json', 'missing-html', 'http-error', 'wrong-content-type'])('oEmbed が使えなければ通常の HTML を取得する (%s)', async failure => {
		const { summarize, received } = await provider((req, res) => {
			if (req.headers.host === 'publish.x.com') {
				res.writeHead(failure === 'http-error' ? 403 : 200, { 'content-type': failure === 'wrong-content-type' ? 'text/html' : 'application/json' })
					.end(failure === 'invalid-json' ? '{' : '{}');
			} else {
				res.writeHead(200, { 'content-type': 'text/html' }).end(page);
			}
		});
		const summary = await summarize('https://x.com/alice/status/1234567890');

		expect(summary.title).toBe('Video');
		expect(received.some(request => request.host === 'x.com')).toBe(true);
	});

	test.each(['redirect', 'missing-content-length'])('oEmbed の通信でも呼び出し元の設定を保持する (%s)', async failure => {
		const body = JSON.stringify({ html: '<blockquote class="twitter-tweet"><p>Hello</p></blockquote>' });
		const { summarize, received } = await provider((req, res) => {
			if (req.headers.host !== 'publish.x.com') {
				res.writeHead(200, { 'content-type': 'text/html', 'content-length': Buffer.byteLength(page) }).end(page);
			} else if (failure === 'redirect' && req.url?.startsWith('/oembed')) {
				res.writeHead(302, { location: '/redirected' }).end();
			} else {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.write(body);
				res.end();
			}
		}, { contentLengthRequired: failure === 'missing-content-length' });

		await expect(summarize('https://x.com/alice/status/1234567890')).resolves.toMatchObject({ title: 'Video' });
		expect(received.filter(request => request.host === 'publish.x.com')).toHaveLength(1);
	});
});
