import { Writable } from 'node:stream';
import { afterEach, expect, test } from 'vitest';
import { buildApp } from '@/server/app.js';
import { loadServerConfig } from '@/server/config.js';
import { createServerLogger } from '@/server/logger.js';
import { startTestServer } from '../helpers/test-server.js';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

async function loggedApp(level = 'info') {
	const logs: Record<string, unknown>[] = [];
	const logger = createServerLogger({ NODE_ENV: 'production', LOG_LEVEL: level });

	if (!logger || typeof logger !== 'object') {
		throw new Error('Expected logger options');
	}
	const app = buildApp(loadServerConfig({ SUMMALY_ALLOWED_PRIVATE_NETWORKS: '127.0.0.0/8' }), {}, {
		logger: {
			...logger,
			stream: new Writable({
				write(chunk, _encoding, callback) {
					logs.push(JSON.parse(chunk.toString()));
					callback();
				},
			}),
		},
	});

	cleanups.push(() => app.close());
	await app.ready();

	return { app, logs };
}

test('リクエストと OGP のログはヘッダーの requestId を共有し、応答エラーにスタックを含めない', async () => {
	const target = await startTestServer((req, res) => {
		if (req.url === '/page') {
			res.writeHead(200, { 'content-type': 'text/html' }).end('<html><head><title>Log fixture</title></head></html>');
		} else {
			res.writeHead(404).end();
		}
	});

	cleanups.push(() => target.close());
	const { app, logs } = await loggedApp();
	const url = new URL('/page', target.url).href;
	const result = await app.inject({
		method: 'GET', url: '/', query: { url },
		headers: { 'x-request-id': 'fixture-request', 'user-agent': 'fixture-client/1.0' },
	});

	expect(result.statusCode).toBe(200);
	expect(logs.find(log => log.msg === 'incoming request')).toMatchObject({
		level: 'info',
		requestId: 'fixture-request',
		req: { method: 'GET', query: { url }, userAgent: 'fixture-client/1.0', ip: '127.0.0.1' },
	});
	expect(logs.find(log => log.msg === 'Starting OGP fetch')).toMatchObject({ requestId: 'fixture-request', targetUrl: url });
	expect(logs.find(log => log.msg === 'OGP fetch succeeded')).toMatchObject({ requestId: 'fixture-request', statusCode: 200, contentType: 'text/html' });

	const failed = await app.inject({
		method: 'GET', url: '/', query: { url: new URL('/missing', target.url).href },
		headers: { 'x-request-id': 'fixture-error' },
	});

	expect(failed.statusCode).toBe(500);
	expect(failed.json().error).toMatchObject({ name: 'StatusError', message: '404 Not Found' });
	expect(failed.json().error).not.toHaveProperty('stack');
	expect(logs.find(log => log.msg === 'Failed to summarize')).toMatchObject({
		level: 'error', requestId: 'fixture-error', err: { stack: expect.stringContaining('StatusError') },
	});
});

test('requestId のヘッダーがなければ UUID を生成し、既存の health 応答を維持する', async () => {
	const { app, logs } = await loggedApp();
	const health = await app.inject('/health');
	const healthz = await app.inject('/healthz');

	expect(health.statusCode).toBe(200);
	expect(health.json()).toEqual({ status: 'ok', timestamp: expect.any(String) });
	expect(Number.isNaN(Date.parse(health.json().timestamp))).toBe(false);
	expect(healthz.json()).toEqual({ status: 'ok' });
	expect(logs.find(log => log.msg === 'incoming request')?.requestId).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
});

test('LOG_LEVEL=silent なら要求と応答のログを出さない', async () => {
	const { app, logs } = await loggedApp('silent');

	await app.inject('/health');
	expect(logs).toEqual([]);
});
