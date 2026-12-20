import * as cheerio from 'cheerio';
import { decode as decodeHtml } from 'html-entities';
import type Summary from '@/summary.js';
import { general, type GeneralScrapingOptions } from '@/general.js';
import { clip } from '@/utils/clip.js';
import { getResponse } from '@/utils/got.js';
import { StatusError } from '@/utils/status-error.js';

const X_HOSTS = new Set([
	'x.com',
	'www.x.com',
	'twitter.com',
	'www.twitter.com',
	'mobile.twitter.com',
	'm.twitter.com',
]);
const STATUS_PATH = /^\/([^/]+)\/status(?:es)?\/(\d+)(?:\/|$)/;
const GRAPHQL_OPERATION = 'TweetResultByRestId';
const GRAPHQL_QUERY_ID = 'tUvvDUpn1GKgBA9IWl6F_Q';
const QUERY_ID_REFRESH_INTERVAL = 60 * 1000;

// This is the public credential embedded in X's web client. Paired with a
// guest token, it can only read public posts without an account.
const PUBLIC_WEB_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const WEB_CLIENT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const RELAY_FLAGS = [
	'__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider',
	'__relay_internal__pv__replydownvoteenabledrelayprovider',
	'__relay_internal__pv__xclientsfeaturestweetcomponentspostctapostctafetchenabledrelayprovider',
	'__relay_internal__pv__xclientsfeaturestweetcomponentsgrokanalyzepostrelayprovider',
	'__relay_internal__pv__xclientsfeaturestranslationgroktranslatedpostenabledrelayprovider',
	'__relay_internal__pv__xclientsfeaturestranslationnoteautotranslationenabledrelayprovider',
	'__relay_internal__pv__brandpartnerlabelenabledrelayprovider',
	'__relay_internal__pv__brandpartnerreviewenabledrelayprovider',
	'__relay_internal__pv__xclientsfeaturestweetcomponentsmediavideochaptersfetchenabledrelayprovider',
	'__relay_internal__pv__composerv2enabledrelayprovider',
	'__relay_internal__pv__xclientsfeaturestweetliveeventpostcontextliveeventpostcontextenabledrelayprovider',
	'__relay_internal__pv__xclientsfeaturestweetsportspostcontextenabledrelayprovider',
];

let graphqlQueryId = GRAPHQL_QUERY_ID;
let lastQueryIdRefresh = 0;
let guestToken: string | null = null;
let guestTokenPromise: Promise<string> | null = null;

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as UnknownRecord : {};
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null;
}

function statusCodeOf(error: unknown): number | null {
	return error instanceof StatusError ? error.statusCode : null;
}

export function test(url: URL): boolean {
	return X_HOSTS.has(url.hostname) && STATUS_PATH.test(url.pathname);
}

function scrapeOptions(opts?: GeneralScrapingOptions) {
	return {
		followRedirects: opts?.followRedirects,
		responseTimeout: opts?.responseTimeout,
		operationTimeout: opts?.operationTimeout,
		contentLengthLimit: opts?.contentLengthLimit,
		contentLengthRequired: opts?.contentLengthRequired,
	};
}

async function getJson(url: string, method: 'GET' | 'POST', headers: Record<string, string>, opts?: GeneralScrapingOptions): Promise<unknown> {
	const res = await getResponse({
		url,
		method,
		headers: {
			'accept': 'application/json',
			'user-agent': WEB_CLIENT_UA,
			...headers,
		},
		typeFilter: /^application\/json/,
		...scrapeOptions(opts),
	});

	return JSON.parse(res.body) as unknown;
}

async function activateGuestToken(opts?: GeneralScrapingOptions): Promise<string> {
	const data = asRecord(await getJson('https://api.twitter.com/1.1/guest/activate.json', 'POST', {
		authorization: `Bearer ${PUBLIC_WEB_BEARER}`,
	}, opts));
	const token = asString(data.guest_token);
	if (!token) {
		throw new Error('X guest token missing');
	}
	return token;
}

async function getGuestToken(opts?: GeneralScrapingOptions, force = false): Promise<string> {
	if (force) {
		guestToken = null;
		guestTokenPromise = null;
	}
	if (guestToken) {
		return guestToken;
	}

	guestTokenPromise ??= activateGuestToken(opts)
		.then(token => {
			guestToken = token;
			return token;
		})
		.finally(() => {
			guestTokenPromise = null;
		});

	return await guestTokenPromise;
}

function tweetVariables(tweetId: string): UnknownRecord {
	return {
		restId: tweetId,
		withFocalTweet: false,
		...Object.fromEntries(RELAY_FLAGS.map(flag => [flag, false])),
	};
}

async function requestTweet(tweetId: string, token: string, opts?: GeneralScrapingOptions): Promise<unknown> {
	const params = new URLSearchParams({
		variables: JSON.stringify(tweetVariables(tweetId)),
		features: '{}',
	});
	return await getJson(`https://x.com/i/api/graphql/${graphqlQueryId}/${GRAPHQL_OPERATION}?${params.toString()}`, 'GET', {
		'authorization': `Bearer ${PUBLIC_WEB_BEARER}`,
		'x-guest-token': token,
	}, opts);
}

function scriptUrlsOf(html: string): string[] {
	const urls = html.match(/https:\/\/abs\.twimg\.com\/[^"\\\s]+\.js/g) ?? [];
	return [...new Set(urls)].slice(0, 40);
}

async function refreshQueryId(tweetId: string, opts?: GeneralScrapingOptions): Promise<boolean> {
	const now = Date.now();
	if (now - lastQueryIdRefresh < QUERY_ID_REFRESH_INTERVAL) {
		return false;
	}
	lastQueryIdRefresh = now;

	try {
		const page = await getResponse({
			url: `https://x.com/x/status/${encodeURIComponent(tweetId)}`,
			method: 'GET',
			headers: {
				'accept': 'text/html,application/xhtml+xml',
				'user-agent': WEB_CLIENT_UA,
				'accept-language': 'en',
			},
			typeFilter: /^text\/html/,
			...scrapeOptions(opts),
		});

		for (const scriptUrl of scriptUrlsOf(page.body)) {
			const script = await getResponse({
				url: scriptUrl,
				method: 'GET',
				headers: {
					'accept': 'application/javascript,*/*',
					'user-agent': WEB_CLIENT_UA,
				},
				typeFilter: /^application\/javascript/,
				...scrapeOptions(opts),
			}).catch(() => null);
			if (!script) continue;

			const pattern = /params:\{id:`([^`]+)`,metadata:\{\},name:`([^`]+)`,operationKind:`query`/g;
			for (const match of script.body.matchAll(pattern)) {
				if (match[2] === GRAPHQL_OPERATION && match[1] !== graphqlQueryId) {
					graphqlQueryId = match[1];
					return true;
				}
			}
		}
	} catch {
		return false;
	}

	return false;
}

async function fetchTweet(tweetId: string, opts?: GeneralScrapingOptions): Promise<unknown> {
	let token = await getGuestToken(opts);
	try {
		return await requestTweet(tweetId, token, opts);
	} catch (error) {
		const statusCode = statusCodeOf(error);
		if (statusCode === 403) {
			token = await getGuestToken(opts, true);
			return await requestTweet(tweetId, token, opts);
		}
		if ((statusCode === 404 || statusCode === 422) && await refreshQueryId(tweetId, opts)) {
			return await requestTweet(tweetId, token, opts);
		}
		throw error;
	}
}

function tweetUser(tweet: UnknownRecord): UnknownRecord {
	return asRecord(asRecord(asRecord(tweet.core).user_results).result);
}

function replaceAll(text: string, search: string, replacement: string): string {
	return text.split(search).join(replacement);
}

function tweetText(tweet: UnknownRecord): string {
	const note = asRecord(asRecord(asRecord(tweet.note_tweet).note_tweet_results).result);
	const details = asRecord(tweet.details);
	const legacy = asRecord(tweet.legacy);
	let text = decodeHtml(asString(note.text) ?? asString(details.full_text) ?? asString(legacy.full_text) ?? '');

	for (const rawMedia of asArray(tweet.media_entities2)) {
		const mediaLink = asString(asRecord(rawMedia).url);
		if (mediaLink) {
			text = replaceAll(text, mediaLink, '').trimEnd();
		}
	}

	const urlEntities = [
		...asArray(tweet.url_entities),
		...asArray(asRecord(legacy.entities).urls),
		...asArray(asRecord(note.entity_set).urls),
	];
	for (const rawEntity of urlEntities) {
		const entity = asRecord(rawEntity);
		const shortUrl = asString(entity.url);
		const expandedUrl = asString(entity.display_url) ?? asString(entity.expanded_url);
		if (shortUrl?.startsWith('https://t.co/') && expandedUrl) {
			text = replaceAll(text, shortUrl, expandedUrl);
		}
	}

	return text.trim();
}

function firstMediaUrl(tweet: UnknownRecord, depth = 0): string | null {
	for (const rawMedia of asArray(tweet.media_entities2)) {
		const mediaUrl = asString(asRecord(rawMedia).media_url_https);
		if (mediaUrl) {
			return mediaUrl;
		}
	}

	if (depth === 0) {
		const quotedTweet = asRecord(asRecord(tweet.quoted_tweet_results).result);
		return firstMediaUrl(quotedTweet, depth + 1);
	}

	return null;
}

export function parseTweetResult(data: unknown): Summary | null {
	const tweetResult = asRecord(asRecord(asRecord(data).data).tweet_result_by_rest_id);
	const tweet = asRecord(tweetResult.result);
	if (tweet.__typename !== 'Tweet') {
		return null;
	}

	const user = tweetUser(tweet);
	const userCore = asRecord(user.core);
	const screenName = asString(userCore.screen_name);
	const name = asString(userCore.name) ?? screenName;
	const text = tweetText(tweet);
	const thumbnail = firstMediaUrl(tweet);
	const legacy = asRecord(tweet.legacy);

	return {
		title: clip(screenName ? `${name ?? 'X user'} (@${screenName})` : (name ?? 'X post'), 100),
		icon: 'https://x.com/favicon.ico',
		description: text ? clip(text, 300) : null,
		thumbnail,
		thumbnailStyle: thumbnail ? 'summary_large_image' : null,
		player: {
			url: null,
			width: null,
			height: null,
			allow: ['autoplay', 'encrypted-media', 'fullscreen'],
		},
		sitename: 'X',
		sensitive: legacy.possibly_sensitive === true || tweet.possibly_sensitive === true,
		activityPub: null,
		fediverseCreator: null,
	};
}

function canonicalStatusUrl(url: URL): string | null {
	const match = STATUS_PATH.exec(url.pathname);
	if (!match) {
		return null;
	}
	return `https://x.com/${match[1]}/status/${match[2]}`;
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

	const body = asRecord(await getJson(endpoint.href, 'GET', {}, opts));
	const html = asString(body.html);
	if (!html) {
		return null;
	}

	const $ = cheerio.load(html);
	$('br').replaceWith('\n');
	const text = $('blockquote.twitter-tweet p').first().text().trim();
	const authorName = asString(body.author_name);
	const authorUrl = asString(body.author_url);
	const screenName = authorUrl ? asString(new URL(authorUrl).pathname.split('/')[1]) : null;

	return {
		title: clip(authorName ? screenName ? `${authorName} (@${screenName})` : authorName : 'X post', 100),
		icon: 'https://x.com/favicon.ico',
		description: text ? clip(decodeHtml(text), 300) : null,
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

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	const match = STATUS_PATH.exec(url.pathname);
	if (match) {
		try {
			const summary = parseTweetResult(await fetchTweet(match[2], opts));
			if (summary) {
				return summary;
			}
		} catch {
			// X's internal interface is unstable. Fall through to the public oEmbed endpoint.
		}

		try {
			const oEmbedSummary = await summarizeByOEmbed(url, opts);
			if (oEmbedSummary) {
				return oEmbedSummary;
			}
		} catch {
			// Fall through to the normal HTML scraper.
		}
	}

	return await general(url, opts);
}
