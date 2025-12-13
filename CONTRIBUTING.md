# Contributing

Thank you for helping maintain the `@tokihakai/blocksuite-*` packages. Please keep all documentation and comments in English.

## Prerequisites

- Node.js 18 or later
- pnpm 10.x (specified via `packageManager`; `corepack` can install it automatically)
- Git with network access to clone the AFFiNE repository
- `NPM_TOKEN` for npm publishes (works with both production and test registries) and `GITHUB_TOKEN` for GitHub releases when needed

## Development workflow

1. Install dependencies.
   ```bash
   pnpm install
   ```
2. Run the standard checks (format → typecheck → tests) before submitting changes.
   ```bash
   pnpm run check
   ```
3. Try building and packaging BlockSuite locally.
   ```bash
   pnpm run build-blocksuite -- --ref main --clean
   ```
4. To verify GitHub release creation or npm publishing, run the release command with test tokens, tags, and a test registry URL when needed.
   ```bash
   pnpm run release-blocksuite -- \
     --version v0.25.5 \
     --repository <owner/repo> \
     --publish-npm \
     --npm-tag beta \
     --npm-registry https://registry.npmjs.org/ \
     --not-dry-run
   ```
5. To exercise the full publish flow without leaving your machine, use the Verdaccio-backed test publish. It spins up a throwaway local registry on port `32841`, publishes the packed tarballs, verifies them via `npm view`, and tears everything down. The command fails early if the port is already occupied.
   ```bash
   pnpm run test-publish -- --ref main --npm-tag test
   ```
6. After publishing to Verdaccio, you can install and build the `example/` Vite app against the local registry to verify a consumer experience. This script ignores workspaces and runs everything from inside `example/`.
   ```bash
   pnpm run build-example
   ```

## Script overview

- `scripts/build.ts` performs the full workflow:
  - Clone or update AFFiNE, then build `@blocksuite/*` workspaces with Yarn
  - Copy each package into a staging directory, rewrite names and dependencies to `@tokihakai/blocksuite-*`, and run `npm pack`
  - With `--upload`, attach the tarballs as a GitHub Actions artifact
  - The `release` subcommand creates or updates a GitHub release and, when requested, publishes the tarballs to npm
- The generated `dist/blocksuite` tarballs and `dist/blocksuite-package-overrides.json` simplify adding the packages to `pnpm.overrides`.

## Coding guidelines

- Keep the strict TypeScript settings in `tsconfig.json` intact.
- Minimize dependency changes and write commit messages that explain the reasoning behind the change.
- Temporary `.npmrc` files for `npm publish` should remain transient; do not commit them.

## GitHub Actions notes

- The `Release BlockSuite packages` workflow is `workflow_dispatch` only and requires the `version` input. Enable `publish-npm` to push to npm.
- Publishing runs in npm `--dry-run` mode by default; add `--not-dry-run` (or set the `not-dry-run` workflow input) when you intend to publish for real.
- When publishing from Actions, configure `NPM_TOKEN` as a repository secret. `GITHUB_TOKEN` is provided automatically by Actions.
