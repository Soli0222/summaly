import * as cheerio from 'cheerio';
import type Summary from '@/summary.js';
import { general, type GeneralScrapingOptions } from '@/general.js';
import { clip } from '@/utils/clip.js';
import { getResponse } from '@/utils/got.js';

const X_HOSTS = new Set([
	'x.com',
	'www.x.com',
	'twitter.com',
	'www.twitter.com',
	'mobile.twitter.com',
	'm.twitter.com',
]);
const STATUS_PATH = /^\/([^/]+)\/status(?:es)?\/(\d+)(?:\/|$)/;

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as UnknownRecord : {};
}

function asString(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null;
}

export function test(url: URL): boolean {
	return X_HOSTS.has(url.hostname) && STATUS_PATH.test(url.pathname);
}

function canonicalStatusUrl(url: URL): string | null {
	const match = STATUS_PATH.exec(url.pathname);
	if (!match) {
		return null;
	}
	return `https://x.com/${match[1]}/status/${match[2]}`;
}

function screenNameOf(authorUrl: string | null): string | null {
	if (!authorUrl) {
		return null;
	}
	try {
		return asString(new URL(authorUrl).pathname.split('/')[1]);
	} catch {
		return null;
	}
}

export function parseOEmbed(body: unknown): Summary | null {
	const data = asRecord(body);
	const html = asString(data.html);
	if (!html) {
		return null;
	}

	const $ = cheerio.load(html);
	$('br').replaceWith('\n');
	const text = $('blockquote.twitter-tweet p').first().text().trim();
	const authorName = asString(data.author_name);
	const screenName = screenNameOf(asString(data.author_url));

	return {
		title: clip(authorName ? screenName ? `${authorName} (@${screenName})` : authorName : 'X post', 100),
		icon: 'https://x.com/favicon.ico',
		description: text ? clip(text, 300) : null,
		thumbnail: null,
		thumbnailStyle: null,
		player: {
			url: null,
			width: null,
			height: null,
			allow: ['autoplay', 'encrypted-media', 'fullscreen'],
		},
		sitename: 'X',
		sensitive: false,
		activityPub: null,
		fediverseCreator: null,
	};
}

async function summarizeByOEmbed(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	const canonicalUrl = canonicalStatusUrl(url);
	if (!canonicalUrl) {
		return null;
	}

	const endpoint = new URL('https://publish.x.com/oembed');
	endpoint.searchParams.set('url', canonicalUrl);
	endpoint.searchParams.set('omit_script', 'true');
	if (opts?.lang?.match(/^[\w-]+$/)) {
		endpoint.searchParams.set('lang', opts.lang);
	}

	const res = await getResponse({
		url: endpoint.href,
		method: 'GET',
		headers: {
			'accept': 'application/json',
			'user-agent': opts?.userAgent,
			'accept-language': opts?.lang ?? undefined,
		},
		typeFilter: /^application\/json/,
		followRedirects: opts?.followRedirects,
		responseTimeout: opts?.responseTimeout,
		operationTimeout: opts?.operationTimeout,
		contentLengthLimit: opts?.contentLengthLimit,
		contentLengthRequired: opts?.contentLengthRequired,
	});

	return parseOEmbed(JSON.parse(res.body));
}

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	try {
		const summary = await summarizeByOEmbed(url, opts);
		if (summary) {
			return summary;
		}
	} catch {
		// Fall through to the normal HTML scraper.
	}

	return await general(url, opts);
}
