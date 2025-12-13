#!/usr/bin/env node
import { Command } from "commander";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { $ } from "zx";

import type { PublishTestOptions } from "./test-publish.js";
import {
  buildTarballs,
  defaultAffineDir,
  defaultBlocksuiteRef,
  defaultPackDir,
  defaultPort,
  ensureNpmAuth,
  publishTarballs,
  startVerdaccio,
  verifyPublishes,
} from "./test-publish.js";

$.verbose = true;

interface BuildExampleOptions extends Omit<
  PublishTestOptions,
  "npmTag" | "port"
> {
  port: number;
}

async function installAndBuildExample(npmrcPath: string) {
  const env = { ...process.env, npm_config_userconfig: npmrcPath };
  await $({ env })`pnpm --dir example install --ignore-workspace`;
  await $({ env })`pnpm --dir example run build`;
}

async function main() {
  const program = new Command()
    .name("build-example")
    .description(
      "Start Verdaccio, publish BlockSuite v0.25.5 tarballs, and build the example app.",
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
    .action(async (options) => {
      const parsed = options as BuildExampleOptions;
      const port = Number(parsed.port);
      if (Number.isNaN(port) || port <= 0) {
        throw new Error("Port must be a positive number.");
      }

      const { registryUrl, npmrcPath, stop } = await startVerdaccio(port);

      try {
        const token = await ensureNpmAuth(registryUrl, npmrcPath);
        process.env["NPM_TOKEN"] = token;

        const files = await buildTarballs({
          affineDir: parsed.affineDir,
          ref: parsed.ref,
          packDir: parsed.packDir,
          skipInstall: parsed.skipInstall,
          clean: parsed.clean,
          port,
          npmTag: "example",
        });

        await publishTarballs(files, "example", registryUrl, npmrcPath);
        await verifyPublishes(files, registryUrl, npmrcPath);
        await installAndBuildExample(npmrcPath);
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
