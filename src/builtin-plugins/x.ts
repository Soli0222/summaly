import { DomUtils } from 'htmlparser2';
import { clip } from '@/extract/text.js';
import { parseDom, type HtmlDocument } from '@/html/dom.js';
import { defineBuiltinPlugin } from '@/plugin/define.js';
import type { Summary } from '@/types.js';

const X_HOSTS = new Set([
	'x.com',
	'www.x.com',
	'twitter.com',
	'www.twitter.com',
	'mobile.twitter.com',
	'm.twitter.com',
]);
const STATUS_PATH = /^\/([^/]+)\/status(?:es)?\/(\d+)(?:\/|$)/;

function asString(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null;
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

function tweetText(node: HtmlDocument['children'][number]): string {
	if (node.type === 'text') {
		return node.data;
	}
	if ('children' in node) {
		return node.type === 'tag' && node.name === 'br' ? '\n' : node.children.map(tweetText).join('');
	}

	return '';
}

export function parseOEmbed(body: unknown): Summary | null {
	const data = typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
	const html = asString(data.html);

	if (!html) {
		return null;
	}
	const doc = parseDom(html);
	const blockquote = DomUtils.findOne(el => el.name === 'blockquote' && (el.attribs['class'] ?? '').split(/\s+/).includes('twitter-tweet'), doc.children);
	const paragraph = blockquote && DomUtils.findOne(el => el.name === 'p', blockquote.children);
	const text = paragraph ? tweetText(paragraph).trim() : '';
	const authorName = asString(data.author_name);
	const screenName = screenNameOf(asString(data.author_url));

	return {
		title: clip(authorName ? screenName ? `${authorName} (@${screenName})` : authorName : 'X post', 100),
		icon: 'https://x.com/favicon.ico',
		description: text ? clip(text, 300) : null,
		thumbnail: null,
		thumbnailStyle: null,
		player: { url: null, width: null, height: null, allow: ['autoplay', 'encrypted-media', 'fullscreen'] },
		sitename: 'X',
		sensitive: false,
		activityPub: null,
		fediverseCreator: null,
	};
}

export const x = defineBuiltinPlugin({
	name: 'summaly:x',
	test: url => X_HOSTS.has(url.hostname) && STATUS_PATH.test(url.pathname),
	summarize: async ({ url, fetch, options }) => {
		const match = STATUS_PATH.exec(url.pathname);

		if (!match) {
			return null;
		}
		const endpoint = new URL('https://publish.x.com/oembed');

		endpoint.searchParams.set('url', `https://x.com/${match[1]}/status/${match[2]}`);
		endpoint.searchParams.set('omit_script', 'true');
		if (options.lang?.match(/^[\w-]+$/)) {
			endpoint.searchParams.set('lang', options.lang);
		}
		try {
			const res = await fetch(endpoint, {
				followRedirects: options.followRedirects,
				contentLengthRequired: options.contentLengthRequired,
				headers: {
					accept: 'application/json',
					...(options.lang ? { 'accept-language': options.lang } : {}),
				},
			});

			if (!String(res.headers['content-type']).startsWith('application/json')) {
				return null;
			}

			return parseOEmbed(res.json());
		} catch {
			return null;
		}
	},
});
