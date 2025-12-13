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
2. Build BlockSuite from a specific AFFiNE ref and generate `.tgz` files under `dist/blocksuite`.
   ```bash
   pnpm run build-blocksuite -- --ref main --clean
   ```
3. When running in GitHub Actions, add `--upload` to attach the tarballs as an artifact.

After a build, you can consume the tarballs with `pnpm.overrides` using `dist/blocksuite-package-overrides.json`.

### Test publishes locally with Verdaccio

You can spin up a local Verdaccio registry on port `32841`, publish the freshly built tarballs to it, verify availability, and shut the registry down automatically:

```bash
pnpm run test-publish -- \
  --ref main \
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

After a `test-publish` run, the tarballs are available from `http://127.0.0.1:32841`. The `example/` folder contains a standalone Vite app that installs `@tokihakai/blocksuite-editor` from that registry and mounts the editor on the page. Install and build it with:

```bash
pnpm run build-example
```

This script ignores any workspaces and operates entirely inside `example/`. Make sure the Verdaccio server from `test-publish` is still running (or restart it) so dependency installation can resolve.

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

- Build steps used as a reference: <https://github.com/ryusuke410/tryout-build-blocksuite>
- Upstream BlockSuite/AFFiNE repository: <https://github.com/toeverything/AFFiNE>
