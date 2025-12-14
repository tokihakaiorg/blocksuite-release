# @tokihakai BlockSuite packages

This repository rebuilds the `@blocksuite/*` packages from the AFFiNE monorepo and republishes them under the `@tokihakai/blocksuite-*` scope. These packages are **unofficial** community builds and are not affiliated with the AFFiNE/BlockSuite maintainers.

## What you can do here

- Clone the AFFiNE repository and build the BlockSuite workspaces
- Package the results as `@tokihakai/blocksuite-<package>` tarballs
- Automate GitHub release uploads and optional npm publishing via GitHub Actions

## Install published packages

Install any published package like a normal dependency:

```bash
npm install @tokihakai/blocksuite-editor
# or
pnpm add @tokihakai/blocksuite-editor
```

## Quick start (local build)

1. Install dependencies.
   ```bash
   pnpm install
   ```
2. Build BlockSuite from a specific AFFiNE ref (defaulting to `v0.25.5`) and generate `.tgz` files under `dist/blocksuite`.
   ```bash
   pnpm run build-blocksuite -- --ref v0.25.5 --clean
   ```
3. When running in GitHub Actions, add `--upload` to attach the tarballs as an artifact.

### Export path patch

Upstream `@blocksuite/*` packages were fine through `v0.19.5`, but newer releases ship `exports` entries that point directly at `./src/*.ts`, which breaks consumers once the tarballs are republished. The build script automatically patches each workspace before building so `publishConfig.exports` maps those entries to the compiled `./dist/*.js` and `./dist/*.d.ts` outputs. Without this adjustment, the rebuilt packages would not be usable after release.

After a build, you can consume the tarballs with `pnpm.overrides` using `dist/blocksuite-package-overrides.json`.

### Test publishes locally with Verdaccio

You can spin up a local Verdaccio registry on port `32841`, publish the freshly built tarballs to it, verify availability, and shut the registry down automatically. The default ref is pinned to BlockSuite `v0.25.5`:

```bash
pnpm run test-publish -- \
  --ref v0.25.5 \
  --pack-dir dist/blocksuite \
  --npm-tag test
```

The command will:

- Start Verdaccio on port `32841` inside `.tmp/verdaccio` (it fails fast if the port is busy)
- Create a temporary npm user and token scoped to that registry
- Build and pack the BlockSuite workspaces
- Publish all tarballs to the local registry and confirm each version is readable via `npm view`
- Stop Verdaccio and clean up the temporary npm config

### Run the example Vite app against Verdaccio

`pnpm run build-example` orchestrates the full flow for BlockSuite `v0.25.5`: it starts Verdaccio on port `32841`, builds and publishes the tarballs to the local registry, then installs and builds the Vite example against that registry.

```bash
pnpm run build-example
```

## Release

Build a tagged BlockSuite version, attach the tarballs to a GitHub release, and optionally publish them to npm (including a test registry):

```bash
pnpm run release-blocksuite -- \
  --version v0.25.5 \
  --repository <owner/repo> \
  --publish-npm \
  --npm-tag latest \
  --npm-registry https://registry.npmjs.org/ \
  --not-dry-run
```

Key options:

- `--version`: BlockSuite tag/version to package (e.g., `v0.25.5`)
- `--repository`: GitHub repository that will host the release (defaults to `GITHUB_REPOSITORY`)
- `--publish-npm`: Publish the generated `.tgz` files to npm or a test registry (requires `NPM_TOKEN`)
- `--npm-tag`: npm dist-tag to use (defaults to `latest`)
- `--npm-registry`: Registry URL for publishing (defaults to `https://registry.npmjs.org/`; point this to your test server when dry-running publishes)
- `--not-dry-run`: Disable npm publish dry-run mode (the default is a dry-run for safety)

## GitHub Actions

The `Release BlockSuite packages` workflow can be triggered manually. It builds the requested BlockSuite version, uploads the tarballs to a GitHub release (creating one if needed), and optionally publishes them to npm. Inputs such as `publish-npm` and `npm-tag` control publishing behavior.

Publishing runs with `npm publish --dry-run` by default. Provide the `--not-dry-run` flag (or set the `not-dry-run` workflow input) when you intend to publish to a real registry.

## References

- Upstream BlockSuite/AFFiNE repository: <https://github.com/toeverything/AFFiNE>
