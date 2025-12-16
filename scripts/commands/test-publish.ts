#!/usr/bin/env node
import { Command } from "commander";
import process from "node:process";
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
  type PublishTestOptions,
} from "../test-publish.js";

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
    .option("--clean", "Clean the pack directory before packing", false)
    .option("--port <number>", "Verdaccio port to listen on", `${defaultPort}`)
    .option("--npm-tag <tag>", "npm dist-tag used for the test publish", "test")
    .option(
      "--packages <names...>",
      "Specific packages to build (space-separated). Can be full names like @blocksuite/affine or short names like affine",
    )
    .action(async (options: PublishTestOptions) => {
      const parsedOptions = options;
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
          ...(parsedOptions.packages && { packages: parsedOptions.packages }),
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

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
