import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import got from 'got';
import { HTTPError as GotHTTPError } from 'got';
import type {
	Agents as GotAgents,
	Options as GotRequestOptions,
	Response as GotResponse,
	Progress as GotProgress,
	RequestPromise as GotRequestPromise,
} from 'got';
import * as cheerio from 'cheerio';
import ipaddr from 'ipaddr.js';
import type { GeneralScrapingOptions } from '@/general.js';
import { StatusError } from '@/utils/status-error.js';
import { detectEncoding, toUtf8 } from '@/utils/encoding.js';

let agent: GotAgents = {};

export function setAgent(_agent: GotAgents) {
	// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
	agent = _agent || {};
}

export type GotOptions = {
	url: string;
	method: 'GET' | 'POST' | 'HEAD';
	body?: string;
	headers: Record<string, string | undefined>;
	typeFilter?: RegExp;
	followRedirects?: boolean;
	responseTimeout?: number;
	operationTimeout?: number;
	contentLengthLimit?: number;
	contentLengthRequired?: boolean;
};

export const DEFAULT_RESPONSE_TIMEOUT = process.env.SUMMALY_RESPONSE_TIMEOUT ? parseInt(process.env.SUMMALY_RESPONSE_TIMEOUT, 10) : 20 * 1000;
export const DEFAULT_OPERATION_TIMEOUT = process.env.SUMMALY_OPERATION_TIMEOUT ? parseInt(process.env.SUMMALY_OPERATION_TIMEOUT, 10) : 60 * 1000;
export const DEFAULT_MAX_RESPONSE_SIZE = 10 * 1024 * 1024;
export const DEFAULT_BOT_UA = `SummalyBot/${_VERSION_} (+https://github.com/misskey-dev/summaly/blob/master/README.md)`;

export class AddressPolicyError extends StatusError {}

function assertPublicIp(address: string | undefined) {
	if (!address || !isIP(address)) {
		throw new AddressPolicyError('Cannot determine IP address', 400, 'Invalid IP');
	}
	const ip = ipaddr.process(address);
	// IPv6 outside the allocated global unicast block is not necessarily listed by range().
	if (ip.range() !== 'unicast' || (ip instanceof ipaddr.IPv6 && !ip.match(ipaddr.IPv6.parse('2000::'), 3))) {
		throw new AddressPolicyError(`Private IP rejected ${address}`, 400, 'Private IP Rejected');
	}
}

async function guardDestination(options: GotRequestOptions, timeout: number) {
	const hostname = options.url?.hostname.replace(/^\[|\]$/g, '');
	if (!hostname) {
		throw new AddressPolicyError('Cannot determine destination hostname', 400, 'Invalid IP');
	}
	options.dnsLookup = undefined;
	if (isIP(hostname)) {
		assertPublicIp(hostname);
		return;
	}

	const failure = new AddressPolicyError(`Cannot determine IP for ${hostname}`, 400, 'Invalid IP');
	let timer: ReturnType<typeof setTimeout> | undefined;
	const addresses = await Promise.race([
		dns.lookup(hostname, { all: true }),
		new Promise<never>((_, reject) => {
			if (timeout > 0) timer = setTimeout(() => reject(failure), timeout);
		}),
	]).catch(() => { throw failure; }).finally(() => clearTimeout(timer));
	if (addresses.length === 0) throw failure;
	for (const { address, family } of addresses) {
		assertPublicIp(address);
		if (isIP(address) !== family) throw failure;
	}

	// Give the socket the checked answers instead of letting it resolve the hostname again.
	options.dnsLookup = (host, { all, family }, callback) => {
		const matches = addresses.filter(address => !family || address.family === family);
		if (host !== hostname || matches.length === 0) {
			callback(failure, '');
		} else if (all) {
			callback(null, matches);
		} else {
			callback(null, matches[0].address, matches[0].family);
		}
	};
}

export function getGotOptions(url: string, opts?: GeneralScrapingOptions): Omit<GotOptions, 'method'> {
	return {
		url,
		headers: {
			'accept': 'text/html,application/xhtml+xml',
			'user-agent': opts?.userAgent ?? DEFAULT_BOT_UA,
			'accept-language': opts?.lang ?? undefined,
		},
		typeFilter: /^(text\/html|application\/xhtml\+xml)/,
		followRedirects: opts?.followRedirects,
		responseTimeout: opts?.responseTimeout,
		operationTimeout: opts?.operationTimeout,
		contentLengthLimit: opts?.contentLengthLimit,
		contentLengthRequired: opts?.contentLengthRequired,
	};
}

export async function scpaping(
	url: string,
	opts?: GeneralScrapingOptions,
) {
	const args = getGotOptions(url, opts);

	const response = await getResponse({
		...args,
		method: 'GET',
	});

	const encoding = detectEncoding(response.rawBody);
	const body = toUtf8(response.rawBody, encoding);
	const $ = cheerio.load(body);

	return {
		body,
		$,
		response,
	};
}

export async function get(url: string) {
	const res = await getResponse({
		url,
		method: 'GET',
		headers: {
			'accept': '*/*',
		},
	});

	return res.body;
}

export async function head(url: string) {
	return await getResponse({
		url,
		method: 'HEAD',
		headers: {
			'accept': '*/*',
		},
	});
}

export async function resolveUrl(url: string, opts: GeneralScrapingOptions) {
	const res = await getResponse({
		...getGotOptions(url, opts),
		method: 'HEAD',
		typeFilter: undefined,
		contentLengthRequired: false,
		contentLengthLimit: Infinity,
	});
	return res.url;
}

export async function getResponse(args: GotOptions) {
	const timeout = args.responseTimeout ?? DEFAULT_RESPONSE_TIMEOUT;
	const operationTimeout = args.operationTimeout ?? DEFAULT_OPERATION_TIMEOUT;

	const abort = new AbortController();

	const req = got<string>(args.url, {
		method: args.method,
		headers: args.headers,
		body: args.body,
		timeout: {
			lookup: timeout,
			connect: timeout,
			secureConnect: timeout,
			socket: timeout,	// read timeout
			response: timeout,
			send: timeout,
			request: operationTimeout,	// whole operation timeout
		},
		followRedirect: args.followRedirects,
		agent,
		http2: false,
		retry: {
			limit: 0,
		},
		signal: abort.signal,
		// This explicit opt-out is used by tests with local HTTP fixtures.
		hooks: process.env.SUMMALY_ALLOW_PRIVATE_IP === 'true' ? undefined : {
			beforeRequest: [options => guardDestination(options, timeout)],
			beforeRedirect: [async (options, response) => {
				assertPublicIp(response.ip);
				await guardDestination(options, timeout);
			}],
			afterResponse: [response => {
				assertPublicIp(response.ip);
				return response;
			}],
		},
	});

	const res = await receiveResponse({ req, opts: args, abort });

	// Check html
	const contentType = res.headers['content-type'];
	if (args.typeFilter && !contentType?.match(args.typeFilter)) {
		throw new Error(`Rejected by type filter ${contentType}`);
	}

	// 応答ヘッダでサイズチェック
	const contentLength = res.headers['content-length'];
	if (contentLength) {
		const maxSize = args.contentLengthLimit ?? DEFAULT_MAX_RESPONSE_SIZE;
		const size = Number(contentLength);
		if (size > maxSize) {
			throw new Error(`maxSize exceeded (${size} > ${maxSize}) on response`);
		}
	} else {
		if (args.contentLengthRequired) {
			throw new Error('content-length required');
		}
	}

	return res;
}

async function receiveResponse<T>(args: {
	req: GotRequestPromise<GotResponse<T>>,
	opts: GotOptions,
	abort: AbortController,
}) {
	const req = args.req;
	const maxSize = args.opts.contentLengthLimit ?? DEFAULT_MAX_RESPONSE_SIZE;

	// 受信中のデータでサイズチェック
	req.on('downloadProgress', (progress: GotProgress) => {
		if (progress.transferred > maxSize && progress.percent !== 1) {
			args.abort.abort(`maxSize exceeded (${progress.transferred} > ${maxSize}) on response`);
		}
	});

	// 応答取得 with ステータスコードエラーの整形
	const res = await req.catch(e => {
		const abortReason = args.abort.signal.reason;
		if (args.abort.signal.aborted && typeof abortReason === 'string' && abortReason.length > 0) {
			throw new Error(abortReason);
		}

		if (e instanceof Error && e.cause instanceof AddressPolicyError) {
			throw e.cause;
		}

		if (e instanceof GotHTTPError) {
			throw new StatusError(`${e.response.statusCode} ${e.response.statusMessage}`, e.response.statusCode, e.response.statusMessage);
		} else {
			throw e;
		}
	});

	return res;
}
