import { execFile } from "node:child_process";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

import changelog from "@semantic-release/changelog";
import release, { getLogger, resolveConfig } from "@semantic-release/core";

const exec = promisify(execFile);
const { plugins: configured } = createRequire(import.meta.url)("../../release.config.js");
const repositoryUrl = "https://github.com/amplitude/AmplitudeSessionReplay-iOS.git";
const file = "CHANGELOG.md";
const shaPattern = /^[0-9a-f]{40}$/;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function pluginEntry(name) {
  const matches = configured.filter((plugin) => Array.isArray(plugin) && plugin[0] === name);
  assert(matches.length === 1, `release.config.js must configure ${name} exactly once.`);
  return matches[0];
}

async function git(cwd, args, env) {
  const { stdout } = await exec("git", args, { cwd, env, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

// semantic-release checks push access even in dry-run. Point it at a local mirror whose main is the source SHA.
async function analyze(cwd, sourceSha, scratch, env) {
  const mirror = join(scratch, "mirror.git");
  const clone = join(scratch, "clone");
  await git(scratch, ["clone", "--quiet", "--mirror", "--no-hardlinks", "--", cwd, mirror], env);
  await git(mirror, ["update-ref", "refs/heads/main", sourceSha], env);
  await git(scratch, ["clone", "--quiet", "--no-checkout", "--branch", "main", "--", mirror, clone], env);
  await git(clone, ["config", `url.${pathToFileURL(mirror).href}.insteadOf`, repositoryUrl], env);
  await writeFile(join(clone, ".releaserc.json"), "{}\n");
  const { stdout, stderr } = process;
  const envCi = { isCi: false, isPr: false, branch: "main", commit: sourceSha };
  const context = { cwd: clone, env: { ...env }, envCi, stdout, stderr };
  context.logger = getLogger(context);
  const { options, plugins } = await resolveConfig(
    context,
    {
      dryRun: true,
      branches: ["main"],
      repositoryUrl,
      plugins: [pluginEntry("@semantic-release/commit-analyzer"), pluginEntry("@semantic-release/release-notes-generator")],
    },
    { buildPlugins: true },
  );
  return release({ context: { ...context, options }, plugins });
}

export async function planRelease({ cwd, sourceSha, workflowSha }) {
  assert(shaPattern.test(sourceSha ?? "") && shaPattern.test(workflowSha ?? ""), "Expected full source and workflow SHAs.");
  const scratch = await mkdtemp(join(tmpdir(), "amplitude-session-replay-ios-plan-"));
  try {
    const gitconfig = join(scratch, "gitconfig");
    await writeFile(gitconfig, "");
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "file",
    };
    assert((await git(cwd, ["rev-parse", "--show-prefix"], env)) === "", "Run from the source checkout root.");
    assert((await git(cwd, ["rev-parse", "HEAD"], env)) === sourceSha, "The checkout is not at the source SHA.");
    assert((await git(cwd, ["rev-parse", "--is-shallow-repository"], env)) === "false", "Planning needs full history and tags.");
    assert((await git(cwd, ["status", "--porcelain", "--", file], env)) === "", `${file} must match the source SHA.`);

    const result = await analyze(cwd, sourceSha, scratch, env);
    if (!result?.nextRelease) return null;
    const { lastRelease, nextRelease } = result;
    assert(nextRelease.gitTag === `v${nextRelease.version}`, `Unexpected tag ${nextRelease.gitTag}.`);
    // A merged release PR that was never published leaves its version at the top of the changelog without a tag.
    const newest = /^#{1,2} \[?(\d+\.\d+\.\d+)\b/m.exec(await readFile(join(cwd, file), "utf8"))?.[1];
    assert(
      newest === lastRelease.version,
      `${file} starts with ${newest}, but the last release tag is ${lastRelease.gitTag}. Publish the release PR that was ` +
        "merged without a tag, or revert its release commit, then plan again.",
    );

    // Dry-run skips prepare steps, so apply the same changelog step the old release flow ran.
    await changelog.prepare(pluginEntry("@semantic-release/changelog")[1], { cwd, nextRelease, logger: console });

    const index = { ...env, GIT_INDEX_FILE: join(scratch, "index") };
    await git(cwd, ["read-tree", sourceSha], index);
    await git(cwd, ["add", "--", file], index);
    return {
      schemaVersion: 1,
      repositoryId: 842226948,
      sourceSha,
      prepareWorkflowSha: workflowSha,
      lane: "main",
      preparedTreeSha: await git(cwd, ["write-tree"], index),
      version: nextRelease.version,
      tag: nextRelease.gitTag,
      releaseType: nextRelease.type,
      notes: nextRelease.notes,
      files: [file],
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: { "source-sha": { type: "string" }, "workflow-sha": { type: "string" }, out: { type: "string" } },
  });
  assert(values.out, "Usage: plan.mjs --source-sha SHA --workflow-sha SHA --out DIR");
  const cwd = process.cwd();
  const plan = await planRelease({ cwd, sourceSha: values["source-sha"], workflowSha: values["workflow-sha"] });
  let summary = "No release: no relevant commits since the last release.\n";
  if (plan) {
    const out = resolve(values.out);
    await mkdir(out, { recursive: true });
    await copyFile(join(cwd, file), join(out, file));
    await writeFile(join(out, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
    summary = `Release ${plan.tag} (${plan.releaseType}) from ${plan.sourceSha}, tree ${plan.preparedTreeSha}\n\n${plan.notes}\n`;
  }
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `release=${Boolean(plan)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
