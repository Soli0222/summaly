import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { afterEach, expect, test, vi } from 'vitest';
import { createSummaly } from '@/index.js';
import { fetchResponse, type FetchRequest } from '@/http/request.js';
import { createTransport } from '@/http/transport.js';
import { AddressPolicyError } from '@/http/status-error.js';
import { startTestServer } from './helpers/test-server.js';

const cleanups: (() => void | Promise<void>)[] = [];
const lookupAll = dns.promises as {
	lookup: (hostname: string, options: dns.LookupAllOptions) => Promise<dns.LookupAddress[]>;
};

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

test('事前の HEAD で DNS 検査に失敗したら GET で再試行しない', async () => {
	const agent = new http.Agent();
	const connect = vi.spyOn(agent, 'createConnection');
	const lookup = vi.spyOn(lookupAll, 'lookup').mockRejectedValueOnce(new Error('DNS failed'))
		.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
	const summarize = createSummaly({ agent: { http: agent } });

	cleanups.push(() => agent.destroy(), () => summarize.close());
	await expect(summarize('http://dns-failure.example/')).rejects.toBeInstanceOf(AddressPolicyError);
	expect(lookup).toHaveBeenCalledTimes(1);
	expect(connect).not.toHaveBeenCalled();
});

test.each([0, 200])('DNS の事前検査にも responseTimeout が適用される (operationTimeout=%s)', async operationTimeout => {
	vi.useFakeTimers();
	vi.spyOn(lookupAll, 'lookup').mockImplementation(() => new Promise(() => {}));
	const agent = new http.Agent();
	const connect = vi.spyOn(agent, 'createConnection');
	const transport = createTransport({ agent: { http: agent } }, {});

	cleanups.push(() => agent.destroy(), () => transport.close());
	const result = fetchResponse(transport, { ...request('http://slow-dns.example/'), responseTimeout: 50, operationTimeout });
	const rejected = expect(result).rejects.toBeInstanceOf(AddressPolicyError);

	await vi.advanceTimersByTimeAsync(50);
	await rejected;
	expect(connect).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

test('同じ reason phrase の通常の HTTP エラーなら HEAD から GET にフォールバックする', async () => {
	const methods: string[] = [];
	const server = await startTestServer((req, res) => {
		if (req.url === '/') methods.push(req.method ?? '');
		if (req.method === 'HEAD') {
			res.writeHead(400, 'Private IP Rejected').end();
		} else {
			res.writeHead(200, { 'content-type': 'text/html' }).end('<html><head><title>HTTP fallback</title></head></html>');
		}
	});
	const summarize = createSummaly({ allowedPrivateNetworks: ['127.0.0.0/8'] });

	cleanups.push(() => server.close(), () => summarize.close());
	await expect(summarize(server.url)).resolves.toMatchObject({ title: 'HTTP fallback' });
	expect(methods).toEqual(['HEAD', 'GET']);
});

function request(url: string): FetchRequest {
	return {
		url, method: 'GET', headers: { connection: 'close' }, followRedirects: true,
		responseTimeout: 1000, operationTimeout: 2000, contentLengthLimit: 4096, contentLengthRequired: false,
	};
}

test.each(['10.0.0.1', '127.0.0.1', '169.254.1.1', '192.0.2.1', '[::1]', '[fc00::1]', '[fe80::1]', '[::ffff:127.0.0.1]', '[2001:db8::1]', '[4000::1]'])(
	'カスタム agent があっても非公開の IP リテラル %s には接続しない', async address => {
		const agent = new http.Agent();
		const connect = vi.spyOn(agent, 'createConnection');
		const summarize = createSummaly({ agent: { http: agent } });

		cleanups.push(() => agent.destroy(), () => summarize.close());
		await expect(summarize(`http://${address}/`)).rejects.toMatchObject({ statusCode: 400, statusMessage: 'Private IP Rejected' });
		expect(connect).not.toHaveBeenCalled();
	},
);

test.each([
	[{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }],
	[],
])('DNS の一部が非公開か空ならカスタム agent に渡す前に拒否する (%j)', async (...addresses) => {
	const answers = addresses as dns.LookupAddress[];
	const agent = new http.Agent();
	const connect = vi.spyOn(agent, 'createConnection');
	const lookup = vi.spyOn(lookupAll, 'lookup').mockResolvedValue(answers);
	const summarize = createSummaly({ agent: { http: agent } });

	cleanups.push(() => agent.destroy(), () => summarize.close());
	await expect(summarize('http://mixed.example/')).rejects.toMatchObject({ statusCode: 400 });
	expect(lookup).toHaveBeenCalledTimes(1);
	expect(connect).not.toHaveBeenCalled();
});

test.each(['1.1.1.1', '127.0.0.1', undefined])('カスタム agent に検証済み DNS を渡し、接続先 peer も検査する (%s)', async peer => {
	const server = await startTestServer((_req, res) => res.end('ok'));
	const agent = new http.Agent();
	const lookup = vi.spyOn(lookupAll, 'lookup').mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
	const pinned = vi.fn();

	cleanups.push(() => server.close(), () => agent.destroy());
	vi.spyOn(agent, 'createConnection').mockImplementation(options => {
		options.lookup?.('public.example', { all: true }, pinned);
		const socket = net.connect(Number(new URL(server.url).port), '127.0.0.1');

		Object.defineProperty(socket, 'remoteAddress', { value: peer });

		return socket;
	});
	const transport = createTransport({ agent: { http: agent } }, {});

	cleanups.push(() => transport.close());
	const result = fetchResponse(transport, request('http://public.example/'));

	if (peer === '1.1.1.1') {
		await expect(result).resolves.toMatchObject({ statusCode: 200 });
	} else {
		await expect(result).rejects.toMatchObject({ statusCode: 400 });
	}
	expect(lookup).toHaveBeenCalledTimes(1);
	expect(pinned).toHaveBeenCalledWith(null, [{ address: '1.1.1.1', family: 4 }]);
});

test.each(['HEAD', 'GET'] as const)('カスタム agent による %s の非公開アドレスへのリダイレクトは次の接続前に止める', async method => {
	const methods: string[] = [];
	const server = await startTestServer((req, res) => {
		methods.push(req.method ?? '');
		res.writeHead(302, { location: 'http://127.0.0.1/private' }).end();
	});
	const agent = new http.Agent();

	cleanups.push(() => server.close(), () => agent.destroy());
	vi.spyOn(lookupAll, 'lookup').mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
	const connect = vi.spyOn(agent, 'createConnection').mockImplementation(() => {
		const socket = net.connect(Number(new URL(server.url).port), '127.0.0.1');

		Object.defineProperty(socket, 'remoteAddress', { value: '1.1.1.1' });

		return socket;
	});
	const transport = createTransport({ agent: { http: agent } }, {});

	cleanups.push(() => transport.close());
	await expect(fetchResponse(transport, { ...request('http://public.example/'), method })).rejects.toMatchObject({ statusCode: 400 });
	expect(methods).toEqual([method]);
	expect(connect).toHaveBeenCalledTimes(1);
});
