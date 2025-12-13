#!/usr/bin/env node
import { Command } from "commander";
import { mkdirp, pathExists, readdir, remove } from "fs-extra";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { $ } from "zx";

$.verbose = true;

export interface PublishTestOptions {
  affineDir: string;
  ref: string;
  packDir: string;
  skipInstall: boolean;
  clean: boolean;
  port: number;
  npmTag: string;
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
uplinks: {}
auth:
  htpasswd:
    file: ${htpasswdPath}
    max_users: 1000
packages:
  '@*/*':
    access: $all
    publish: $all
    unpublish: $all
  '**':
    access: $all
    publish: $all
    unpublish: $all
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
  }

  return { registryUrl, npmrcPath: resolve(verdaccioDir, "npmrc"), stop };
}

export async function ensureNpmAuth(registryUrl: string, npmrcPath: string) {
  log("Creating test npm user for Verdaccio...", colors.bright);

  const credentials = `blocksuite-tester\nblocksuite-tester\nblocksuite@example.com\n`;
  await $({
    cwd: repoRoot,
    env: { ...process.env, npm_config_userconfig: npmrcPath },
  })`printf ${credentials} | npm adduser --registry ${registryUrl}`;

  const npmrc = await readFile(npmrcPath, "utf8");
  const tokenMatch = npmrc.match(/_authToken="?([^\n"\s]+)"?/);
  if (!tokenMatch) {
    throw new Error(
      "Failed to extract npm auth token from the Verdaccio npmrc.",
    );
  }

  const token = tokenMatch[1];
  log("Captured npm auth token for test publish.", colors.green);
  return token;
}

async function collectTarballs(packDir: string) {
  if (!(await pathExists(packDir))) {
    throw new Error(`Pack directory not found at ${packDir}`);
  }

  const entries = await readdir(packDir);
  const files = entries
    .filter((entry) => entry.endsWith(".tgz"))
    .map((entry) => resolve(packDir, entry));

  if (!files.length) {
    throw new Error(`No .tgz files found under ${packDir}. Run a build first.`);
  }

  return files;
}

function parseTarball(filePath: string) {
  const filename = filePath.split(/[\\/]/).pop();
  if (!filename) {
    throw new Error(`Could not derive package name from ${filePath}`);
  }

  const base = filename.replace(/\.tgz$/, "");
  const match = base.match(/^(tokihakai-blocksuite-.+)-(\d.*)$/);
  if (!match || !match[1] || !match[2]) {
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
  const buildArgs = [
    "run",
    "build-blocksuite",
    "--",
    "--affine-dir",
    options.affineDir,
    "--ref",
    options.ref,
    "--pack-dir",
    options.packDir,
  ];

  if (options.skipInstall) {
    buildArgs.push("--skip-install");
  }
  if (options.clean) {
    buildArgs.push("--clean");
  }

  await $({ cwd: repoRoot })`pnpm ${buildArgs}`;
  const packDir = resolve(repoRoot, options.packDir);
  return collectTarballs(packDir);
}

async function main() {
  const program = new Command()
    .name("test-publish")
    .description(
      "Start Verdaccio, publish packed tarballs, verify, and shut down.",
    )
    .option("--affine-dir <path>", "AFFiNE clone directory", defaultAffineDir)
    .option(
      "--ref <git-ref>",
      "AFFiNE git reference to build",
      defaultBlocksuiteRef,
    )
    .option(
      "--pack-dir <path>",
      "Directory containing packed tarballs",
      defaultPackDir,
    )
    .option("--skip-install", "Skip yarn install inside AFFiNE", false)
    .option("--clean", "Clean the pack directory before packing", true)
    .option("--port <number>", "Verdaccio port to listen on", `${defaultPort}`)
    .option("--npm-tag <tag>", "npm dist-tag used for the test publish", "test")
    .action(async (options) => {
      const parsedOptions = options as PublishTestOptions;
      const port = Number(parsedOptions.port);
      if (Number.isNaN(port) || port <= 0) {
        throw new Error("Port must be a positive number.");
      }

      const { registryUrl, npmrcPath, stop } = await startVerdaccio(port);

      try {
        const token = await ensureNpmAuth(registryUrl, npmrcPath);
        process.env["NPM_TOKEN"] = token;

        const files = await buildTarballs({
          affineDir: parsedOptions.affineDir,
          ref: parsedOptions.ref,
          packDir: parsedOptions.packDir,
          skipInstall: parsedOptions.skipInstall,
          clean: parsedOptions.clean,
          port,
          npmTag: parsedOptions.npmTag,
        });

        await publishTarballs(
          files,
          parsedOptions.npmTag,
          registryUrl,
          npmrcPath,
        );
        await verifyPublishes(files, registryUrl, npmrcPath);
      } finally {
        await stop();
      }
    });

  await program.parseAsync(process.argv);
}

const invokedDirectly =
  fileURLToPath(import.meta.url) === (process.argv[1] ?? "");

if (invokedDirectly) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
