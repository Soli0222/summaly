# AGENTS.md

Summaly is a TypeScript library for extracting web page summaries and a standalone HTTP server. See [README.md](README.md) for use and release procedures.

- Keep `master` as the default branch. Preserve upstream behavior and the existing chart and release workflows.
- Use the Node version in `.node-version` and the pnpm version in `package.json`. Install with `pnpm install --frozen-lockfile`.
- From the repository root, run `pnpm typecheck`, `pnpm build`, `pnpm typecheck:compat`, `SKIP_NETWORK_TEST=true pnpm test`, and `pnpm oxlint`. The tests use local fixtures and do not need external credentials.
- Run `pnpm format:check` and `pnpm knip` for the package configuration and application dependency graph. Prettier does not reformat the upstream TypeScript sources.
- Knip discovers the library and server entries through tsdown. It excludes the independently tested release package. `pino-pretty` is imported as a stream so the standalone bundle does not need transport worker files.
- For release tooling changes, run `npm ci --ignore-scripts --prefix scripts/release` and `npm test --prefix scripts/release`.
- Lefthook is optional: run `lefthook install` after installing dependencies.
