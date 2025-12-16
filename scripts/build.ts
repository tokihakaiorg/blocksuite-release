#!/usr/bin/env node
import { DefaultArtifactClient } from "@actions/artifact";
import { copy, mkdirp, pathExists, readdir, remove } from "fs-extra";
import { glob } from "glob";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import process from "node:process";
import { Octokit } from "@octokit/rest";
import { $ } from "zx";

$.verbose = true;

export interface BuildOptions {
  affineDir: string;
  ref: string;
  packDir: string;
  skipInstall: boolean;
  upload: boolean;
  artifactName: string;
  clean: boolean;
  packages?: string[];
}

export interface ReleaseOptions {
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
  packages?: string[];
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

export const repoRoot = resolve(import.meta.dirname, "..");
export const defaultAffineDir = resolve(repoRoot, "vendor/AFFiNE");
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

/**
 * Rewrite @blocksuite/* imports in source files to @tokihakai/blocksuite-*
 * Only rewrites imports for packages that are in the workspace (not external like @blocksuite/icons)
 */
async function rewriteImportsInFiles(
  stagingDir: string,
  workspacePackageNames: Set<string>,
) {
  // Find all .js, .mjs, .cjs, .ts, .mts, .cts, .d.ts files
  const files = await glob("**/*.{js,mjs,cjs,ts,mts,cts,d.ts,json,md}", {
    cwd: stagingDir,
    absolute: true,
    nodir: true,
    ignore: ["**/node_modules/**"],
  });

  // Build a regex pattern that matches workspace package names
  // This ensures we only replace @blocksuite/* packages that are actually in the workspace
  const workspacePackageList = Array.from(workspacePackageNames);
  if (workspacePackageList.length === 0) {
    return;
  }

  // Create a regex that matches @blocksuite/packageName with word boundary or path continuation
  // This handles: @blocksuite/affine, @blocksuite/affine/something, "@blocksuite/affine"
  const escapedNames = workspacePackageList.map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  const pattern = new RegExp(`(${escapedNames.join("|")})`, "g");

  for (const file of files) {
    const content = await readFile(file, "utf8");
    const rewritten = content.replace(pattern, (match) => toScopedName(match));

    if (content !== rewritten) {
      await writeFile(file, rewritten, "utf8");
      log(`Rewrote imports in ${relative(stagingDir, file)}`, colors.green);
    }
  }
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

async function getWorkspaceDependencies(
  affineDir: string,
  workspaces: WorkspaceInfo[],
): Promise<Map<string, Set<string>>> {
  const dependencies = new Map<string, Set<string>>();

  for (const ws of workspaces) {
    const packageJsonPath = resolve(affineDir, ws.location, "package.json");
    const parsedPackageJson = JSON.parse(
      await readFile(packageJsonPath, "utf8"),
    );
    if (!isRecord(parsedPackageJson)) {
      continue;
    }

    const deps = new Set<string>();
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const depsField = parsedPackageJson[field];
      if (!isRecord(depsField)) {
        continue;
      }
      for (const depName of Object.keys(depsField)) {
        if (depName.startsWith("@blocksuite/")) {
          deps.add(depName);
        }
      }
    }
    dependencies.set(ws.name, deps);
  }

  return dependencies;
}

async function filterWorkspacesWithDependencies(
  affineDir: string,
  workspaces: WorkspaceInfo[],
  packages?: string[],
): Promise<WorkspaceInfo[]> {
  if (!packages?.length) {
    return workspaces;
  }

  // Normalize package names to handle both full names and short names
  const normalizedPackages = packages.map((pkg) => {
    if (pkg.startsWith("@blocksuite/")) {
      return pkg;
    }
    return `@blocksuite/${pkg}`;
  });

  // Get dependency graph for all workspaces
  const dependencyGraph = await getWorkspaceDependencies(affineDir, workspaces);

  // Collect all packages including transitive dependencies
  const allPackages = new Set<string>(normalizedPackages);
  const toProcess = [...normalizedPackages];

  while (toProcess.length > 0) {
    const current = toProcess.pop();
    if (!current) {
      continue;
    }
    const deps = dependencyGraph.get(current);
    if (!deps) {
      continue;
    }
    for (const dep of deps) {
      if (!allPackages.has(dep)) {
        allPackages.add(dep);
        toProcess.push(dep);
      }
    }
  }

  return workspaces.filter((ws) => allPackages.has(ws.name));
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
      ...$.env,
      YARN_ENABLE_IMMUTABLE_INSTALLS: "1",
      YARN_IGNORE_PATH: "1",
    },
  })`yarn install --immutable --check-cache`;
}

async function buildBlocksuite(dir: string, packages?: string[]) {
  section("Building @blocksuite/* packages");

  const normalizedPackages =
    packages && packages.length > 0
      ? packages.map((p) =>
          p.startsWith("@blocksuite/") ? p : `@blocksuite/${p}`,
        )
      : [];

  const includePattern =
    normalizedPackages.length > 0 ? normalizedPackages : ["@blocksuite/*"];

  console.log(
    normalizedPackages.length > 0
      ? `Building ${normalizedPackages.length} package(s): ${normalizedPackages.join(", ")}`
      : "Building all @blocksuite/* packages",
  );

  const includeArgs = includePattern.flatMap((p) => ["--include", p]);

  await $({
    cwd: dir,
    env: { ...$.env, YARN_IGNORE_PATH: "1" },
  })`yarn exec yarn workspaces foreach --all --topological-dev ${includeArgs} run build`;
}

function resolveWorkspaceProtocol(
  version: string,
  packageName: string,
  workspaceVersions: Map<string, string>,
): string {
  if (!version.startsWith("workspace:")) {
    return version;
  }

  const protocol = version.slice("workspace:".length); // e.g., "*", "^", "~", "^1.0.0"
  const actualVersion = workspaceVersions.get(packageName);

  if (!actualVersion) {
    // If we can't find the version, keep the protocol as-is (this will cause an error downstream)
    log(
      `Warning: Could not resolve workspace version for ${packageName}`,
      colors.yellow,
    );
    return version;
  }

  // Handle different workspace protocol cases
  if (protocol === "*" || protocol === "") {
    return actualVersion;
  }
  if (protocol === "^") {
    return `^${actualVersion}`;
  }
  if (protocol === "~") {
    return `~${actualVersion}`;
  }
  // If it's a specific version like "workspace:^1.0.0", use the prefix with actual version
  const match = /^([~^]?)/.exec(protocol);
  if (match?.[1]) {
    return `${match[1]}${actualVersion}`;
  }

  return actualVersion;
}

function remapDependencyMap(
  record: Record<string, unknown>,
  workspaceVersions: Map<string, string>,
) {
  const result: Record<string, string> = {};
  for (const [name, version] of Object.entries(record)) {
    if (typeof version !== "string") {
      throw new Error(
        `Expected dependency version for ${name} to be a string but received ${typeof version}.`,
      );
    }
    // Only remap @blocksuite/* packages that are in the workspace
    // External packages like @blocksuite/icons should keep their original name
    const isWorkspacePackage = workspaceVersions.has(name);
    const mapped =
      isWorkspacePackage && name.startsWith("@blocksuite/")
        ? toScopedName(name)
        : name;
    const resolvedVersion = resolveWorkspaceProtocol(
      version,
      mapped,
      workspaceVersions,
    );
    result[mapped] = resolvedVersion;
  }
  return result;
}

async function rewritePackageJson(
  stagingDir: string,
  originalName: string,
  scopedName: string,
  workspaceVersions: Map<string, string>,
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
    pkg[field] = remapDependencyMap(pkg[field], workspaceVersions);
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

async function collectWorkspaceVersions(
  affineDir: string,
  workspaces: WorkspaceInfo[],
): Promise<Map<string, string>> {
  const versions = new Map<string, string>();

  for (const ws of workspaces) {
    const packageJsonPath = resolve(affineDir, ws.location, "package.json");
    const parsedPackageJson = JSON.parse(
      await readFile(packageJsonPath, "utf8"),
    );
    if (!isRecord(parsedPackageJson)) {
      continue;
    }
    const version = parsedPackageJson["version"];
    if (typeof version !== "string") {
      continue;
    }
    // Store with both original name and scoped name for lookup
    versions.set(ws.name, version);
    versions.set(toScopedName(ws.name), version);
  }

  return versions;
}

async function packBlocksuite(
  affineDir: string,
  packDir: string,
  clean: boolean,
  packages?: string[],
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

  const allWorkspaces = await getBlocksuiteWorkspaces(affineDir);
  const workspaces = await filterWorkspacesWithDependencies(
    affineDir,
    allWorkspaces,
    packages,
  );

  if (!workspaces.length) {
    if (packages?.length) {
      throw new Error(`No matching packages found for: ${packages.join(", ")}`);
    }
    throw new Error("No BlockSuite packages found");
  }

  if (packages?.length) {
    log(
      `Building ${workspaces.length} of ${allWorkspaces.length} packages: ${workspaces.map((ws) => ws.name).join(", ")}`,
      colors.yellow,
    );
  }

  // Collect versions from ALL workspace packages (not just filtered ones)
  // This is needed to resolve workspace:* dependencies between packages
  const workspaceVersions = await collectWorkspaceVersions(
    affineDir,
    allWorkspaces,
  );

  // Create a set of workspace package names for import rewriting
  const workspacePackageNames = new Set(allWorkspaces.map((ws) => ws.name));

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

    // Rewrite @blocksuite/* imports in source files
    await rewriteImportsInFiles(stagingDir, workspacePackageNames);

    const version = await rewritePackageJson(
      stagingDir,
      ws.name,
      scopedName,
      workspaceVersions,
    );
    const packResult = await $({ cwd: stagingDir, env: { ...$.env } })`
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

export async function ensureRelease(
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

export async function uploadReleaseAssets(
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

export async function publishToNpm(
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
        env: { ...$.env, npm_config_userconfig: npmrcPath },
      })`npm ${publishArgs}`;
    }
  } finally {
    await remove(npmrcPath);
  }
}

export async function buildAndMaybeUpload(options: BuildOptions) {
  const affineDir = resolve(repoRoot, options.affineDir);

  await ensureAffineRepo(affineDir, options.ref);
  await assertCleanRepo(affineDir);
  await ensureBlocksuiteLocation(affineDir);
  await patchBlocksuitePublishConfig(affineDir);
  await configureYarnVersion(affineDir);
  await installDependencies(affineDir, options.skipInstall);
  await buildBlocksuite(affineDir, options.packages);
  const result = await packBlocksuite(
    affineDir,
    options.packDir,
    options.clean,
    options.packages,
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
