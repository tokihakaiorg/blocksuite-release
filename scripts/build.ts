#!/usr/bin/env node
import { DefaultArtifactClient } from "@actions/artifact";
import { Command } from "commander";
import { copy, mkdirp, pathExists, readdir, remove } from "fs-extra";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import process from "node:process";
import { Octokit } from "@octokit/rest";
import { $ } from "zx";

$.verbose = true;

interface BuildOptions {
  affineDir: string;
  ref: string;
  packDir: string;
  skipInstall: boolean;
  upload: boolean;
  artifactName: string;
  clean: boolean;
}

interface ReleaseOptions {
  version: string;
  affineRef?: string;
  ref?: string;
  affineDir: string;
  packDir: string;
  skipInstall: boolean;
  clean: boolean;
  repository?: string;
  token?: string;
  tag?: string;
  publishNpm: boolean;
  npmTag: string;
  npmToken?: string;
  npmRegistry: string;
  notDryRun: boolean;
}

interface WorkspaceInfo {
  name: string;
  location: string;
}

const colors = {
  reset: "\x1b[0m",
  bright: "\x1b[1m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  red: "\x1b[31m",
};

const repoRoot = resolve(import.meta.dirname, "..");
const defaultAffineDir = resolve(repoRoot, "vendor/AFFiNE");
const tokihakaiScope = "@tokihakai/blocksuite-";

function log(message: string, color = colors.reset) {
  console.log(`${color}${message}${colors.reset}`);
}

function section(title: string) {
  const separator = "=".repeat(60);
  log(`\n${separator}`, colors.bright);
  log(title, colors.bright + colors.blue);
  log(separator, colors.bright);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RewriteResult {
  rewritten: unknown;
  changed: boolean;
}

function toScopedName(blocksuiteName: string) {
  if (!blocksuiteName.startsWith("@blocksuite/")) {
    return blocksuiteName;
  }
  const suffix = blocksuiteName.split("/")[1];
  return `${tokihakaiScope}${suffix}`;
}

async function ensureAffineRepo(dir: string, ref: string) {
  const affineUrl = "https://github.com/toeverything/AFFiNE.git";
  const repoStatus = await $({ nothrow: true })`
    git -C ${dir} rev-parse --is-inside-work-tree
  `;

  const needsReinit = !(await pathExists(dir)) || repoStatus.exitCode !== 0;

  if (needsReinit) {
    section(`Cloning AFFiNE into ${dir}`);
    if (await pathExists(dir)) {
      await remove(dir);
    }
    await mkdirp(dir);
    await $`git -C ${dir} init`;
    await $`git -C ${dir} remote add origin ${affineUrl}`;
  } else {
    section(`Updating AFFiNE in ${dir}`);
    const originExists =
      (await $({ nothrow: true })`git -C ${dir} remote get-url origin`)
        .exitCode === 0;
    if (!originExists) {
      await $`git -C ${dir} remote add origin ${affineUrl}`;
    } else {
      await $`git -C ${dir} remote set-url origin ${affineUrl}`;
    }
  }

  await $`git -C ${dir} fetch --depth 1 origin ${ref}`;
  await $`git -C ${dir} checkout --force FETCH_HEAD`;
}

async function assertCleanRepo(dir: string) {
  const status = await $({ cwd: dir, nothrow: true })`git status --porcelain`;
  if (status.stdout.trim()) {
    throw new Error(
      `AFFiNE repository at ${dir} has uncommitted changes. Please commit or stash them before building.`,
    );
  }
}

async function getBlocksuiteWorkspaces(
  affineDir: string,
): Promise<WorkspaceInfo[]> {
  const workspaceList = await $({ cwd: affineDir })`
        yarn workspaces list --json
      `;
  return workspaceList.stdout
    .trim()
    .split("\n")
    .map((line: string) => JSON.parse(line))
    .filter(isRecord)
    .map((ws) => ({
      name: ws["name"],
      location: ws["location"],
    }))
    .filter(
      (ws): ws is WorkspaceInfo =>
        typeof ws.name === "string" &&
        typeof ws.location === "string" &&
        ws.name.startsWith("@blocksuite/") &&
        ws.location.startsWith("blocksuite/"),
    );
}

async function ensureBlocksuiteLocation(affineDir: string) {
  section("Checking AFFiNE layout");
  const blocksuiteDir = resolve(affineDir, "blocksuite");
  if (!(await pathExists(affineDir))) {
    throw new Error("AFFiNE directory is missing after clone.");
  }

  if (!(await pathExists(blocksuiteDir))) {
    const packagesDir = resolve(affineDir, "packages");
    log(`BlockSuite not found at ${blocksuiteDir}`, colors.red);
    if (await pathExists(packagesDir)) {
      log("Available packages:", colors.yellow);
      for (const pkg of await readdir(packagesDir)) {
        const pkgPath = resolve(packagesDir, pkg);
        log(`- ${pkgPath}`, colors.yellow);
      }
    }
    throw new Error("BlockSuite directory not found in AFFiNE repository");
  }
  log(`Found BlockSuite at: ${blocksuiteDir}`, colors.green);
}

function convertSrcExport(target: string) {
  if (!target.startsWith("./src/")) {
    return undefined;
  }

  const distBase = target
    .replace(/^\.\/src\//, "./dist/")
    .replace(/\.tsx?$/, "");

  return {
    types: `${distBase}.d.ts`,
    import: `${distBase}.js`,
  } as const;
}

function rewriteExportsField(exportsField: unknown): RewriteResult {
  if (typeof exportsField === "string") {
    const converted = convertSrcExport(exportsField);
    return {
      rewritten: converted ?? exportsField,
      changed: Boolean(converted),
    };
  }

  if (!isRecord(exportsField)) {
    return { rewritten: exportsField, changed: false };
  }

  let changed = false;

  const rewritten = Object.fromEntries(
    Object.entries(exportsField).map(([key, value]) => {
      if (typeof value === "string") {
        const converted = convertSrcExport(value);
        if (converted) {
          changed = true;
          return [key, converted];
        }

        return [key, value];
      }

      if (isRecord(value)) {
        const nested = rewriteExportsField(value);
        changed ||= nested.changed;
        return [key, nested.rewritten];
      }

      return [key, value];
    }),
  ) as Record<string, unknown>;

  return { rewritten, changed };
}

async function patchBlocksuitePublishConfig(affineDir: string) {
  section("Patching BlockSuite publish configuration");
  const workspaces = await getBlocksuiteWorkspaces(affineDir);

  if (!workspaces.length) {
    log(
      "No @blocksuite/* workspaces detected; skipping patch step.",
      colors.yellow,
    );
    return;
  }

  for (const ws of workspaces) {
    const packageJsonPath = resolve(affineDir, ws.location, "package.json");
    const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));

    if (packageJson.publishConfig?.exports) {
      log(
        `publishConfig.exports already present for ${ws.name}; skipping.`,
        colors.green,
      );
      continue;
    }

    const { rewritten, changed } = rewriteExportsField(packageJson.exports);
    if (!changed) {
      log(
        `No src-based exports found for ${ws.name}; leaving package.json unchanged.`,
        colors.yellow,
      );
      continue;
    }

    packageJson.publishConfig = {
      ...(packageJson.publishConfig ?? {}),
      exports: rewritten,
    };

    await writeFile(packageJsonPath, JSON.stringify(packageJson, null, 2));
    log(`Added publishConfig.exports for ${ws.name}`, colors.green);
  }
}

async function configureYarnVersion(affineDir: string) {
  section("Configuring Yarn version");

  await $({ cwd: affineDir })`corepack enable`;

  const packageJsonPath = resolve(affineDir, "package.json");
  if (!(await pathExists(packageJsonPath))) {
    log(
      "package.json not found in AFFiNE directory; using default Yarn.",
      colors.yellow,
    );
    return;
  }

  const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
  if (!isRecord(packageJson)) {
    log(
      "package.json in AFFiNE directory is not an object; using default Yarn.",
      colors.yellow,
    );
    return;
  }

  const packageManager = packageJson["packageManager"];
  const yarnSpec =
    typeof packageManager === "string" && packageManager.startsWith("yarn@")
      ? packageManager
      : undefined;

  if (!yarnSpec) {
    log(
      "No Yarn packageManager entry found in AFFiNE package.json; using default Yarn.",
      colors.yellow,
    );
    return;
  }

  await $({ cwd: affineDir })`corepack use ${yarnSpec}`;
  log(`Activated Yarn version from packageManager: ${yarnSpec}`, colors.green);
}

async function installDependencies(dir: string, skipInstall: boolean) {
  if (skipInstall) {
    log("Skipping dependency installation.", colors.yellow);
    return;
  }

  section("Installing dependencies in AFFiNE with yarn");
  await $({
    cwd: dir,
    env: {
      ...process.env,
      YARN_ENABLE_IMMUTABLE_INSTALLS: "1",
      YARN_IGNORE_PATH: "1",
    },
  })`yarn install --immutable --check-cache`;
}

async function buildBlocksuite(dir: string) {
  section("Building @blocksuite/* packages");
  await $({ cwd: dir, env: { ...process.env, YARN_IGNORE_PATH: "1" } })`
    yarn exec yarn workspaces foreach --all --topological-dev --include @blocksuite/* run build
  `;
}

function remapDependencyMap(record: Record<string, unknown>) {
  const result: Record<string, string> = {};
  for (const [name, version] of Object.entries(record)) {
    if (typeof version !== "string") {
      throw new Error(
        `Expected dependency version for ${name} to be a string but received ${typeof version}.`,
      );
    }
    const mapped = name.startsWith("@blocksuite/") ? toScopedName(name) : name;
    result[mapped] = version;
  }
  return result;
}

async function rewritePackageJson(
  stagingDir: string,
  originalName: string,
  scopedName: string,
) {
  const packageJsonPath = resolve(stagingDir, "package.json");
  const parsedPackageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
  if (!isRecord(parsedPackageJson)) {
    throw new Error(`package.json at ${packageJsonPath} is not an object.`);
  }

  const pkg: Record<string, unknown> = parsedPackageJson;
  pkg["name"] = scopedName;

  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    if (pkg[field] === undefined) {
      continue;
    }
    if (!isRecord(pkg[field])) {
      throw new Error(
        `Expected ${field} in ${packageJsonPath} to be an object when present.`,
      );
    }
    pkg[field] = remapDependencyMap(pkg[field]);
  }

  const publishConfig = pkg["publishConfig"];
  if (publishConfig !== undefined && !isRecord(publishConfig)) {
    throw new Error(
      `Expected publishConfig in ${packageJsonPath} to be an object when present.`,
    );
  }

  pkg["publishConfig"] = {
    ...(publishConfig ?? {}),
    access: "public",
  };

  const keywords = Array.isArray(pkg["keywords"])
    ? pkg["keywords"].filter(
        (keyword): keyword is string => typeof keyword === "string",
      )
    : [];
  pkg["keywords"] = Array.from(
    new Set([...keywords, "blocksuite", "tokihakai"]),
  );

  await writeFile(packageJsonPath, JSON.stringify(pkg, null, 2));
  log(
    `Rewrote package.json for ${originalName} -> ${scopedName}`,
    colors.green,
  );
  if (typeof pkg["version"] !== "string") {
    throw new Error(
      `package.json at ${packageJsonPath} is missing a string version.`,
    );
  }

  return pkg["version"];
}

async function packBlocksuite(
  affineDir: string,
  packDir: string,
  clean: boolean,
) {
  section(`Packing BlockSuite packages into ${packDir}`);
  const absolutePackDir = resolve(repoRoot, packDir);
  const stagingRoot = resolve(repoRoot, "dist/staging");

  if (clean) {
    if (await pathExists(absolutePackDir)) {
      await remove(absolutePackDir);
    }
    if (await pathExists(stagingRoot)) {
      await remove(stagingRoot);
    }
  }

  await mkdirp(absolutePackDir);
  await mkdirp(stagingRoot);

  const workspaces = await getBlocksuiteWorkspaces(affineDir);
  const files: string[] = [];

  for (const ws of workspaces) {
    const originalDir = resolve(affineDir, ws.location);
    const scopedName = toScopedName(ws.name);
    const stagingDir = resolve(
      stagingRoot,
      scopedName.replace("@", "").replace("/", "-"),
    );

    await remove(stagingDir);
    await copy(originalDir, stagingDir, {
      dereference: true,
      filter: (src) => !src.includes(`${resolve(originalDir, "node_modules")}`),
    });

    const version = await rewritePackageJson(stagingDir, ws.name, scopedName);
    const packResult = await $({ cwd: stagingDir, env: { ...process.env } })`
      npm pack --pack-destination ${absolutePackDir}
    `;

    const packedName = packResult.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .pop();
    if (!packedName) {
      throw new Error(`npm pack did not return a filename for ${scopedName}`);
    }
    const packedPath = join(absolutePackDir, packedName);

    if (!(await pathExists(packedPath))) {
      throw new Error(`Expected tarball missing at ${packedPath}`);
    }

    log(
      `Packed ${ws.name}@${version} as ${scopedName} -> ${packedPath}`,
      colors.green,
    );
    files.push(packedPath);
  }

  if (!files.length) {
    throw new Error("No BlockSuite package tarballs were produced.");
  }

  return { absolutePackDir, files };
}

async function uploadArtifact(
  dir: string,
  files: string[],
  artifactName: string,
) {
  const isRunningInActions = process.env["GITHUB_ACTIONS"] === "true";
  if (!isRunningInActions) {
    log(
      "Artifact upload requested, but this is not running inside GitHub Actions. Skipping.",
      colors.yellow,
    );
    return;
  }

  const client = new DefaultArtifactClient();
  await client.uploadArtifact(artifactName, files, dir);
  log(
    `Uploaded artifact "${artifactName}" with ${files.length} files.`,
    colors.green,
  );
}

async function ensureRelease(
  octokit: Octokit,
  owner: string,
  repo: string,
  tag: string,
  version: string,
) {
  function hasStatusProperty(error: unknown): error is { status: unknown } {
    return typeof error === "object" && error !== null && "status" in error;
  }

  function isHttpErrorWithStatus(
    error: unknown,
    status: number,
  ): error is { status: number } {
    return (
      hasStatusProperty(error) &&
      typeof error.status === "number" &&
      error.status === status
    );
  }

  try {
    const existing = await octokit.repos.getReleaseByTag({ owner, repo, tag });
    return existing.data;
  } catch (error: unknown) {
    if (isHttpErrorWithStatus(error, 404)) {
      log(`Release for tag ${tag} not found. Creating...`, colors.yellow);
      const created = await octokit.repos.createRelease({
        owner,
        repo,
        tag_name: tag,
        name: `BlockSuite ${version}`,
        draft: false,
        prerelease: false,
      });
      return created.data;
    }
    throw error;
  }
}

async function uploadReleaseAssets(
  octokit: Octokit,
  owner: string,
  repo: string,
  releaseId: number,
  files: string[],
) {
  const release = await octokit.repos.getRelease({
    owner,
    repo,
    release_id: releaseId,
  });
  const existingNames = new Map(
    release.data.assets.map((asset) => [asset.name, asset.id]),
  );

  for (const file of files) {
    const name = file.split(/[/\\]/).pop();
    if (!name) {
      continue;
    }

    const existingId = existingNames.get(name);
    if (existingId) {
      log(`Deleting existing asset ${name} before upload...`, colors.yellow);
      await octokit.repos.deleteReleaseAsset({
        owner,
        repo,
        asset_id: existingId,
      });
    }

    const assetData = await readFile(file, "binary");
    const contentLength = Buffer.byteLength(assetData, "binary");
    log(`Uploading asset ${name} (${contentLength} bytes)...`, colors.blue);
    await octokit.repos.uploadReleaseAsset({
      owner,
      repo,
      release_id: releaseId,
      name,
      data: assetData,
      headers: {
        "content-length": contentLength,
        "content-type": "application/gzip",
      },
    });
  }
}

async function generateOverrides(affineDir: string, packDir: string) {
  section("Generating pnpm.overrides configuration");
  const workspaces = await getBlocksuiteWorkspaces(affineDir);
  const overrides: Record<string, string> = {};
  const overridesDir = resolve(repoRoot, "dist");
  await mkdirp(overridesDir);
  const relativePackDir = relative(overridesDir, packDir);

  for (const ws of workspaces) {
    const scopedName = toScopedName(ws.name);
    const filename = `${scopedName.replace("@", "").replace("/", "-")}.tgz`;
    const relativeTgz = join(relativePackDir, filename);
    overrides[scopedName] = `file:./${relativeTgz}`;
  }

  log("Add the following to pnpm.overrides:", colors.bright);
  console.log(JSON.stringify(overrides, null, 2));

  const overridesPath = resolve(
    overridesDir,
    "blocksuite-package-overrides.json",
  );
  await writeFile(overridesPath, JSON.stringify(overrides, null, 2));
  log(`Saved overrides to ${overridesPath}`, colors.green);
}

async function publishToNpm(
  files: string[],
  npmTag: string,
  npmRegistry: string,
  npmToken: string | undefined,
  isDryRun: boolean,
) {
  const token = npmToken ?? process.env["NPM_TOKEN"];
  if (!token) {
    throw new Error(
      "NPM_TOKEN (or --npm-token) is required to publish to npm.",
    );
  }
  const registryUrl = new URL(npmRegistry);
  const registryHost = registryUrl.host + registryUrl.pathname;
  const npmrcPath = resolve(repoRoot, ".tmp-npmrc");

  await writeFile(
    npmrcPath,
    `//${registryHost.replace(/\/$/, "")}/:_authToken=${token}\n` +
      `registry=${registryUrl.toString().replace(/\/$/, "")}\n`,
  );

  try {
    for (const file of files) {
      log(
        `Publishing ${file} to npm registry ${npmRegistry} with tag ${npmTag}...`,
        colors.blue,
      );
      const publishArgs = [
        "publish",
        "--access",
        "public",
        "--tag",
        npmTag,
        "--registry",
        npmRegistry,
        file,
      ];

      if (isDryRun) {
        publishArgs.splice(1, 0, "--dry-run");
        log("Running npm publish in dry-run mode.", colors.yellow);
      }

      await $({
        cwd: repoRoot,
        env: { ...process.env, npm_config_userconfig: npmrcPath },
      })`npm ${publishArgs}`;
    }
  } finally {
    await remove(npmrcPath);
  }
}

async function buildAndMaybeUpload(options: BuildOptions) {
  const affineDir = resolve(repoRoot, options.affineDir);

  await ensureAffineRepo(affineDir, options.ref);
  await assertCleanRepo(affineDir);
  await ensureBlocksuiteLocation(affineDir);
  await patchBlocksuitePublishConfig(affineDir);
  await configureYarnVersion(affineDir);
  await installDependencies(affineDir, options.skipInstall);
  await buildBlocksuite(affineDir);
  const result = await packBlocksuite(
    affineDir,
    options.packDir,
    options.clean,
  );

  await generateOverrides(affineDir, result.absolutePackDir);

  if (options.upload) {
    await uploadArtifact(
      result.absolutePackDir,
      result.files,
      options.artifactName,
    );
  }

  return result;
}

async function main() {
  const program = new Command()
    .name("build-blocksuite")
    .description(
      "Clone AFFiNE, build BlockSuite workspaces, and pack them into .tgz files",
    )
    .option(
      "--affine-dir <path>",
      "Destination for the AFFiNE clone",
      defaultAffineDir,
    )
    .option("--ref <git-ref>", "Git reference to check out", "main")
    .option(
      "--pack-dir <path>",
      "Output directory for package tarballs",
      "dist/blocksuite",
    )
    .option("--skip-install", "Skip yarn install inside AFFiNE", false)
    .option("--upload", "Upload tarballs as a GitHub Actions artifact", false)
    .option(
      "--artifact-name <name>",
      "Artifact name used during upload",
      "blocksuite-packages",
    )
    .option("--clean", "Clean the pack directory before packing", false)
    .action(async (options: BuildOptions) => {
      await buildAndMaybeUpload(options);
    });

  program
    .command("release")
    .description(
      "Build BlockSuite packages for a specific version and upload artifacts to a GitHub release",
    )
    .requiredOption("--version <semver>", "BlockSuite version to package")
    .option(
      "--ref <git-ref>",
      "AFFiNE git reference to check out (defaults to the tag named <version>)",
    )
    .option(
      "--affine-dir <path>",
      "Destination for the AFFiNE clone",
      defaultAffineDir,
    )
    .option(
      "--pack-dir <path>",
      "Output directory for package tarballs",
      "dist/blocksuite",
    )
    .option("--skip-install", "Skip yarn install inside AFFiNE", false)
    .option("--clean", "Clean the pack directory before packing", true)
    .option(
      "--repository <owner/repo>",
      "Target repository for the release (defaults to GITHUB_REPOSITORY)",
    )
    .option(
      "--token <github-token>",
      "GitHub token to create releases and upload assets (defaults to GITHUB_TOKEN)",
    )
    .option(
      "--tag <tag>",
      "Tag name used for the release (defaults to <version>)",
    )
    .option(
      "--publish-npm",
      "Publish the tarballs to npm after building",
      false,
    )
    .option("--npm-tag <tag>", "npm dist-tag to use during publish", "latest")
    .option(
      "--npm-token <token>",
      "npm auth token (defaults to NPM_TOKEN environment variable)",
    )
    .option(
      "--npm-registry <url>",
      "npm registry URL used for publishing (e.g., https://registry.npmjs.org/)",
      "https://registry.npmjs.org/",
    )
    .option(
      "--not-dry-run",
      "Disable npm publish dry-run mode (default: dry-run)",
      false,
    )
    .action(async (options: ReleaseOptions) => {
      const releaseOptions = options;
      const tag = releaseOptions.tag ?? releaseOptions.version;

      const affineRef = releaseOptions.affineRef ?? releaseOptions.ref ?? tag;
      const repository =
        releaseOptions.repository ?? process.env["GITHUB_REPOSITORY"];
      const token = releaseOptions.token ?? process.env["GITHUB_TOKEN"];

      if (!affineRef) {
        throw new Error(
          "AFFiNE git ref must be provided via --ref, --affine-ref, or default from --version/--tag.",
        );
      }

      if (!repository || !repository.includes("/")) {
        throw new Error(
          "Repository must be provided as owner/repo via --repository or GITHUB_REPOSITORY.",
        );
      }

      if (!token) {
        throw new Error(
          "GITHUB_TOKEN (or --token) is required to create releases and upload assets.",
        );
      }

      const [owner, repo] = repository.split("/");
      if (!owner || !repo) {
        throw new Error(
          "Repository must be provided as owner/repo via --repository or GITHUB_REPOSITORY.",
        );
      }
      const octokit = new Octokit({ auth: token });

      const { files } = await buildAndMaybeUpload({
        affineDir: releaseOptions.affineDir,
        ref: affineRef,
        packDir: releaseOptions.packDir,
        skipInstall: releaseOptions.skipInstall,
        upload: false,
        artifactName: "",
        clean: releaseOptions.clean,
      });

      const release = await ensureRelease(
        octokit,
        owner,
        repo,
        tag,
        releaseOptions.version,
      );
      await uploadReleaseAssets(octokit, owner, repo, release.id, files);

      if (releaseOptions.publishNpm) {
        const isDryRun = !releaseOptions.notDryRun;
        await publishToNpm(
          files,
          releaseOptions.npmTag,
          releaseOptions.npmRegistry,
          releaseOptions.npmToken,
          isDryRun,
        );
      }
    });

  await program.parseAsync(process.argv);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
