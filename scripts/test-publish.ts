#!/usr/bin/env node
import { mkdirp, remove } from "fs-extra";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import process from "node:process";
import { tmpdir } from "node:os";
import { $ } from "zx";
import { buildAndMaybeUpload } from "./build.js";

$.verbose = true;

export interface PublishTestOptions {
  affineDir: string;
  ref: string;
  packDir: string;
  skipInstall: boolean;
  clean: boolean;
  port: number;
  npmTag: string;
  packages?: string[];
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
export const defaultPackDir = "dist/blocksuite";
export const defaultPort = 32841;
export const defaultBlocksuiteRef = "v0.25.5";

function log(message: string, color = colors.reset) {
  console.log(`${color}${message}${colors.reset}`);
}

async function waitForVerdaccio(url: string, timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(`${url}/-/ping`);
      if (response.ok) {
        return;
      }
    } catch {
      // Ignore connection errors while the server is still starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  }
  throw new Error(
    `Verdaccio did not become ready at ${url} within ${timeoutMs}ms.`,
  );
}

async function ensurePortAvailable(port: number) {
  await new Promise<void>((resolveAvailability, rejectAvailability) => {
    const tester = createServer();
    tester.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        rejectAvailability(
          new Error(
            `Port ${port} is already in use. Stop the process that owns it or choose a different port with --port.`,
          ),
        );
        return;
      }
      rejectAvailability(error);
    });
    tester.once("listening", () => {
      tester.close(() => resolveAvailability());
    });
    tester.listen(port, "127.0.0.1");
  });
}

export async function startVerdaccio(port: number) {
  await ensurePortAvailable(port);

  const verdaccioDir = resolve(repoRoot, ".tmp/verdaccio");
  await remove(verdaccioDir);
  await mkdirp(verdaccioDir);
  const storageDir = resolve(verdaccioDir, "storage");
  const htpasswdPath = resolve(verdaccioDir, "htpasswd");
  const configPath = resolve(verdaccioDir, "config.yaml");

  const config = `storage: ${storageDir}
uplinks:
  npmjs:
    url: https://registry.npmjs.org/
    cache: true
auth:
  htpasswd:
    file: ${htpasswdPath}
    max_users: 1000
packages:
  '@tokihakai/*':
    access: $all
    publish: $all
    unpublish: $all
  '@*/*':
    access: $all
    publish: $all
    unpublish: $all
    proxy: npmjs
  '**':
    access: $all
    publish: $all
    unpublish: $all
    proxy: npmjs
logs:
  - { type: stdout, format: pretty, level: info }
`;

  await mkdirp(storageDir);
  await writeFile(configPath, config);

  const verdaccioProcess = spawn(
    "npx",
    ["verdaccio", "-c", configPath, "--listen", `127.0.0.1:${port}`],
    { cwd: verdaccioDir },
  );

  verdaccioProcess.stdout?.on("data", (data) => {
    process.stdout.write(`${colors.blue}[verdaccio]${colors.reset} ${data}`);
  });
  verdaccioProcess.stderr?.on("data", (data) => {
    process.stderr.write(`${colors.red}[verdaccio]${colors.reset} ${data}`);
  });

  const registryUrl = `http://127.0.0.1:${port}`;
  await waitForVerdaccio(registryUrl);
  log(`Verdaccio started at ${registryUrl}`, colors.green);

  async function stop() {
    log("Stopping Verdaccio...", colors.yellow);
    verdaccioProcess.kill("SIGTERM");
    await new Promise((resolveWait) => {
      verdaccioProcess.once("exit", () => resolveWait(undefined));
      setTimeout(() => resolveWait(undefined), 5_000);
    });
    // Give the OS time to fully release the port
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
  }

  return { registryUrl, npmrcPath: resolve(verdaccioDir, "npmrc"), stop };
}

export async function ensureNpmAuth(registryUrl: string, npmrcPath: string) {
  log("Setting up npm authentication for Verdaccio...", colors.bright);

  // Generate a simple token for Verdaccio
  const token = "verdaccio-test-token-" + Date.now();

  // Write the npmrc file with authentication
  const npmrcContent = `registry=${registryUrl}
//${registryUrl.replace(/^https?:\/\//, "")}/:_authToken="${token}"
`;

  await writeFile(npmrcPath, npmrcContent);

  // Add user via Verdaccio API
  const username = "blocksuite-tester";
  const password = "blocksuite-tester";

  try {
    const response = await fetch(
      `${registryUrl}/-/user/org.couchdb.user:${username}`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          _id: `org.couchdb.user:${username}`,
          name: username,
          password: password,
          email: "blocksuite@example.com",
          type: "user",
          roles: [],
          date: new Date().toISOString(),
        }),
      },
    );

    if (!response.ok) {
      throw new Error(
        `Failed to create user: ${response.status} ${response.statusText}`,
      );
    }

    const resultJson: unknown = await response.json();
    // Extract token safely using type narrowing
    let actualToken = token;
    if (
      typeof resultJson === "object" &&
      resultJson !== null &&
      "token" in resultJson &&
      typeof resultJson.token === "string"
    ) {
      actualToken = resultJson.token;
    }

    // Update npmrc with the actual token
    const finalNpmrc = `registry=${registryUrl}
//${registryUrl.replace(/^https?:\/\//, "")}/:_authToken="${actualToken}"
`;
    await writeFile(npmrcPath, finalNpmrc);

    log("npm authentication configured for Verdaccio.", colors.green);
    return actualToken;
  } catch (error) {
    log(`Failed to register user via API: ${error}`, colors.yellow);
    log("Falling back to token-only authentication...", colors.yellow);
    return token;
  }
}

async function isPrivatePackage(tarballPath: string): Promise<boolean> {
  const tempDir = resolve(tmpdir(), `tarball-check-${Date.now()}`);
  try {
    await mkdirp(tempDir);
    // Extract only package.json from the tarball
    await $({
      cwd: tempDir,
    })`tar -xzf ${tarballPath} package/package.json`;

    const packageJsonPath = resolve(tempDir, "package", "package.json");
    const packageJsonContent = await readFile(packageJsonPath, "utf-8");
    const pkg: unknown = JSON.parse(packageJsonContent);
    // Type guard to safely check if private field exists and is true
    if (
      typeof pkg === "object" &&
      pkg !== null &&
      "private" in pkg &&
      pkg.private === true
    ) {
      return true;
    }
    return false;
  } catch {
    // If extraction fails or package.json doesn't exist, assume not private
    return false;
  } finally {
    await remove(tempDir);
  }
}

function parseTarball(filePath: string) {
  const filename = filePath.split(/[\\/]/).pop();
  if (!filename) {
    throw new Error(`Could not derive package name from ${filePath}`);
  }

  const base = filename.replace(/\.tgz$/, "");
  const match = /^(tokihakai-blocksuite-.+)-(\d.*)$/.exec(base);
  if (!match?.[1] || !match?.[2]) {
    throw new Error(`Unexpected tarball name format: ${filename}`);
  }

  const name = match[1].replace(/^tokihakai-/, "@tokihakai/");
  const version = match[2];
  return { name, version };
}

export async function publishTarballs(
  files: string[],
  npmTag: string,
  registryUrl: string,
  npmrcPath: string,
) {
  for (const file of files) {
    log(`Publishing ${file} to ${registryUrl}...`, colors.blue);
    await $({
      cwd: repoRoot,
      env: { ...process.env, npm_config_userconfig: npmrcPath },
    })`npm publish --access public --tag ${npmTag} --registry ${registryUrl} ${file}`;
  }
}

export async function verifyPublishes(
  files: string[],
  registryUrl: string,
  npmrcPath: string,
) {
  for (const file of files) {
    const { name, version } = parseTarball(file);
    const result = await $({
      cwd: repoRoot,
      env: { ...process.env, npm_config_userconfig: npmrcPath },
    })`npm view ${name} version --registry ${registryUrl}`;
    const publishedVersion = result.stdout.trim();
    if (publishedVersion !== version) {
      throw new Error(
        `Published version mismatch for ${name}: expected ${version}, got ${publishedVersion}`,
      );
    }
    log(
      `Verified ${name}@${publishedVersion} is available from Verdaccio.`,
      colors.green,
    );
  }
}

export async function buildTarballs(options: PublishTestOptions) {
  log("Building BlockSuite tarballs for test publish...", colors.bright);

  const result = await buildAndMaybeUpload({
    affineDir: options.affineDir,
    ref: options.ref,
    packDir: options.packDir,
    skipInstall: options.skipInstall,
    upload: false,
    artifactName: "",
    clean: options.clean,
    ...(options.packages && { packages: options.packages }),
  });

  // Filter out private packages
  const files: string[] = [];
  for (const file of result.files) {
    const isPrivate = await isPrivatePackage(file);
    if (isPrivate) {
      log(`Skipping private package: ${file}`, colors.yellow);
    } else {
      files.push(file);
    }
  }

  if (!files.length) {
    throw new Error(`All packages are marked as private, nothing to publish.`);
  }

  return files;
}
