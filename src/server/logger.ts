import type { FastifyRequest, FastifyServerOptions } from 'fastify';
import pretty from 'pino-pretty';

export function createServerLogger(env: NodeJS.ProcessEnv): FastifyServerOptions['logger'] {
	return {
		level: env.LOG_LEVEL ?? 'info',
		formatters: {
			level: label => ({ level: label }),
		},
		serializers: {
			req: raw => {
				const req = raw as unknown as FastifyRequest;

				return {
					method: req.method,
					url: req.url,
					query: req.query,
					userAgent: req.headers['user-agent'],
					ip: req.ip,
				};
			},
		},
		// A stream works in the self-contained bundle without pino's external transport worker files.
		stream: env.NODE_ENV !== 'production' ? pretty({
			colorize: true,
			translateTime: 'SYS:standard',
			ignore: 'pid,hostname',
		}) : undefined,
	};
}
