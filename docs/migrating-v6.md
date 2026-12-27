# Migrating to 6.0.0-psr.5.0.0

This release imports `misskey-dev/summaly` master at
[`24fb951`](https://github.com/misskey-dev/summaly/commit/24fb951c5add9c6b1fd6f180da11bab064b803a1),
the upstream 6.0.0 release. See the
[upstream release notes](https://github.com/misskey-dev/summaly/releases/tag/6.0.0)
for the complete API and behavior changes.

## Existing container and Helm deployments

- The HTTP summary URL and successful JSON shape stay the same.
- `/health` keeps its `{ status, timestamp }` response, so existing chart probes need no change.
  `/healthz` is also available and is used by Docker's health check.
- Existing `SUMMALY_*` server options, the fork's default `followRedirects=true`,
  request IDs, `LOG_LEVEL`, structured logs, Niconico and X support are retained.
- The container command changes internally to `node /app/server.mjs`.
  Remove overrides that still invoke `built/server.js`.
- Summary errors still have `error.name` and `error.message`, but may now also include
  HTTP status details or a system error code. Stacks remain server-side.
- Successful responses now have `Cache-Control: public, max-age=86400, stale-while-revalidate=43200`.
  Set `SUMMALY_CACHE_CONTROL=no-store` if caching in front is not wanted.
- The server caches successful summaries for 300000 ms and errors for 30000 ms,
  and shares simultaneous requests. Set `SUMMALY_CACHE_TTL=0` and
  `SUMMALY_ERROR_CACHE_TTL=0` to disable stored results.
- Misskey's query options are read. Server settings win for language, User-Agent
  and redirects; timeout and size queries can only tighten the configured limits.
- `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` are now read. Check inherited proxy
  environment variables before upgrading.
- Keep `enableServiceLinks: false` and the chart's non-root, read-only filesystem,
  dropped capabilities and disabled service-account token defaults.

Use the full immutable image version:

```text
ghcr.io/soli0222/summaly:6.0.0-psr.5.0.0
```

The fork does not publish to npm or advance the image's `latest` tag.
Chart versions remain independent of application versions. Changing only appVersion
requires a chart patch version through the existing central chart-version PR.
Do not deploy until the image and the chart referencing it are both published.

## Library and custom server users

- Node.js must satisfy `^22.22.2 || ^24.17.0 || >=26.4.0`.
  The fork's container and CI remain pinned to `.node-version`.
- `summaly(url, options)` and `SummalyResult` are retained.
- Use `createSummaly(base)` instead of `summalyDefaultOptions`. Close an instance with
  `await summarize.close()` or `await using`.
- Import the Fastify plugin as
  `import { fastifySummaly } from '@misskey-dev/summaly/fastify'`;
  the root default export is removed. Fastify is an optional peer dependency.
- Define plugins using `defineSummalyPlugin` from `@misskey-dev/summaly/plugin`.
  Plugins require unique names and receive a context for HTTP and generic scraping.
  A `null` result falls back to generic scraping; `transform` can adjust any summary.
- Only the documented root, `/plugin`, `/fastify`, `/cache` and `/package.json`
  exports can be imported. Old private paths and `GeneralScrapingOptions` are gone.
- Standalone builds are now in `built-server/`, separate from library output in `built/`.
- Timeouts of `0` disable the timeout. Size limits include decompressed bytes.
- Custom agents do **not** disable private IP checks in this fork. Destinations
  and socket peers remain checked. Use `allowedPrivateNetworks` for intentional
  private destinations, not `SUMMALY_ALLOW_PRIVATE_IP` in production.
- Private-IP failures during the preliminary HEAD are not swallowed.
  The fork also keeps its conservative IPv6 policy and trims oEmbed permissions
  without a potentially quadratic regular expression.

Niconico and X plugins use v6's context so their requests share the same agents,
proxy settings, timeouts and size limits as generic scraping.
