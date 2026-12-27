import { AddressPolicyError, StatusError } from '@/http/status-error.js';
import { defineBuiltinPlugin } from '@/plugin/define.js';

export const niconico = defineBuiltinPlugin({
	name: 'summaly:niconico',
	test: url => url.hostname === 'nicovideo.jp' || url.hostname === 'www.nicovideo.jp',
	summarize: async ({ url, general }) => {
		let primaryError: StatusError;

		try {
			return await general();
		} catch (error) {
			if (!(error instanceof StatusError) || error instanceof AddressPolicyError) {
				throw error;
			}
			primaryError = error;
		}

		const nicozonUrl = new URL(url.href);

		nicozonUrl.hostname = 'www.nicozon.net';
		try {
			const result = await general(nicozonUrl);
			const videoId = url.pathname.replace(/^\/watch\//, '');

			return {
				...result,
				icon: 'https://resource.video.nimg.jp/web/images/favicon/favicon.ico',
				player: {
					...result.player,
					url: `https://embed.nicovideo.jp/watch/${videoId}?autoplay=1`,
					width: 640,
					height: 360,
				},
				sitename: 'ニコニコ動画',
			};
		} catch {
			throw primaryError;
		}
	},
});
