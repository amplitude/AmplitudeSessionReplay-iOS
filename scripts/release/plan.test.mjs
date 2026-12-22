import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { planRelease } from "./plan.mjs";

const workflowSha = "f".repeat(40);
const url = "https://github.com/amplitude/AmplitudeSessionReplay-iOS/compare";
const changelog = `# [1.0.0](${url}/v0.9.0...v1.0.0) (2026-01-01)\n\n* first\n`;

async function fixture(t, messages) {
  const root = await mkdtemp(join(tmpdir(), "plan-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  await writeFile(join(root, "gitconfig"), "");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env }).toString().trim();
  git("init", "-q", "-b", "main");
  await writeFile(join(repo, "CHANGELOG.md"), changelog);
  git("add", ".");
  git("commit", "-q", "-m", "chore(release): 1.0.0");
  git("tag", "v1.0.0");
  for (const message of messages) git("commit", "-q", "--allow-empty", "-m", message);
  return { repo, git, sourceSha: git("rev-parse", "HEAD") };
}

test("plans a patch release and applies the old changelog edit", async (t) => {
  const { repo, git, sourceSha } = await fixture(t, ["chore: tidy", "fix: update Session Replay framework"]);
  const plan = await planRelease({ cwd: repo, sourceSha, workflowSha });

  assert.ok(plan.notes.startsWith(`## [1.0.1](${url}/v1.0.0...v1.0.1)`));
  assert.match(plan.notes, /### Bug Fixes\n\n\* update Session Replay framework/);
  assert.equal(await readFile(join(repo, "CHANGELOG.md"), "utf8"), `${plan.notes.trim()}\n\n${changelog}`);
  git("add", "-A");
  assert.deepEqual(plan, {
    schemaVersion: 1,
    repositoryId: 842226948,
    sourceSha,
    prepareWorkflowSha: workflowSha,
    lane: "main",
    preparedTreeSha: git("write-tree"),
    version: "1.0.1",
    tag: "v1.0.1",
    releaseType: "patch",
    notes: plan.notes,
    files: ["CHANGELOG.md"],
  });
});

test("reads commit-analyzer options from release.config.js", async (t) => {
  const { repo, sourceSha } = await fixture(t, ["fix: rename option\n\nBREAKING: the old option is gone"]);
  const plan = await planRelease({ cwd: repo, sourceSha, workflowSha });
  assert.equal(plan.version, "2.0.0");
  assert.equal(plan.releaseType, "major");
});

test("returns no plan and edits nothing without releasable commits", async (t) => {
  const { repo, git, sourceSha } = await fixture(t, ["chore: tidy", "test: cover more"]);
  assert.equal(await planRelease({ cwd: repo, sourceSha, workflowSha }), null);
  assert.equal(git("status", "--porcelain"), "");
});

test("refuses a checkout that is not at the source SHA", async (t) => {
  const { repo, git } = await fixture(t, ["fix: one"]);
  await assert.rejects(planRelease({ cwd: repo, sourceSha: git("rev-parse", "HEAD~1"), workflowSha }), /not at the source SHA/);
});

// The next version can be the unpublished one again, or a higher one when a feature landed after it.
for (const later of [[], ["feat: two"]]) {
  test(`stops when a merged release was never published (${later.length} later commits)`, async (t) => {
    const { repo, git } = await fixture(t, ["fix: one"]);
    await writeFile(join(repo, "CHANGELOG.md"), `## [1.0.1](${url}/v1.0.0...v1.0.1) (2026-01-02)\n\n* one\n\n${changelog}`);
    git("commit", "-q", "-am", "chore(release): 1.0.1");
    for (const message of later) git("commit", "-q", "--allow-empty", "-m", message);
    await assert.rejects(
      planRelease({ cwd: repo, sourceSha: git("rev-parse", "HEAD"), workflowSha }),
      /CHANGELOG\.md starts with 1\.0\.1, but the last release tag is v1\.0\.0/,
    );
    assert.equal(git("status", "--porcelain"), "");
  });
}
