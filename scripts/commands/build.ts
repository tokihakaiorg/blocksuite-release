#!/usr/bin/env node
import { Command } from "commander";
import process from "node:process";
import { Octokit } from "@octokit/rest";
import {
  buildAndMaybeUpload,
  defaultAffineDir,
  ensureRelease,
  publishToNpm,
  uploadReleaseAssets,
  type BuildOptions,
  type ReleaseOptions,
} from "../build.js";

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
    .option(
      "--packages <names...>",
      "Specific packages to build (space-separated). Can be full names like @blocksuite/affine or short names like affine",
    )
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
    .option("--clean", "Clean the pack directory before packing", false)
    .option(
      "--packages <names...>",
      "Specific packages to build (space-separated). Can be full names like @blocksuite/affine or short names like affine",
    )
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

      if (!repository?.includes("/")) {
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
        ...(releaseOptions.packages && { packages: releaseOptions.packages }),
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
