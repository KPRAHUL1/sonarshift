import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ShiftConfig } from "../types.js";

const execFileAsync = promisify(execFile);

export interface CommandOutcome {
  readonly passed: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runExecFile(
  file: string,
  args: readonly string[],
  cwd: string,
  timeoutMs = 120_000,
): Promise<CommandOutcome> {
  try {
    const { stdout, stderr } = await execFileAsync(file, [...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return { passed: true, exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      passed: false,
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? "Command failed",
    };
  }
}

/**
 * Idempotently creates or checks out a branch for an issue so crash recovery
 * never fails when the branch already exists locally.
 */
export async function ensureIssueBranch(
  repoPath: string,
  branchName: string,
  baseBranch: string,
): Promise<void> {
  const exists = await runExecFile("git", ["rev-parse", "--verify", branchName], repoPath);
  if (exists.passed) {
    const checkout = await runExecFile("git", ["checkout", branchName], repoPath);
    if (!checkout.passed) {
      throw new Error(`Failed to checkout existing branch ${branchName}: ${checkout.stderr}`);
    }
    return;
  }

  const create = await runExecFile(
    "git",
    ["checkout", "-b", branchName, baseBranch],
    repoPath,
  );
  if (!create.passed) {
    // Fallback to creating from current HEAD if baseBranch does not exist in a fresh local repo
    const fallback = await runExecFile("git", ["checkout", "-b", branchName], repoPath);
    if (!fallback.passed) {
      throw new Error(`Failed to create branch ${branchName}: ${create.stderr}`);
    }
  }
}

/**
 * Returns true if the target repository working tree has uncommitted edits.
 */
export async function hasWorkingTreeChanges(repoPath: string): Promise<boolean> {
  const status = await runExecFile("git", ["status", "--porcelain"], repoPath);
  return status.passed && status.stdout.trim().length > 0;
}

/**
 * Commits all modified files on the current branch and optionally pushes to `origin`.
 */
export async function commitIssueFix(
  repoPath: string,
  branchName: string,
  commitMessage: string,
  pushToRemote: boolean,
): Promise<{ committed: boolean; pushed: boolean; details: string }> {
  const dirty = await hasWorkingTreeChanges(repoPath);
  if (!dirty) {
    return { committed: false, pushed: false, details: "No working tree changes to commit." };
  }

  const add = await runExecFile("git", ["add", "-A"], repoPath);
  if (!add.passed) {
    throw new Error(`git add failed: ${add.stderr}`);
  }

  const commit = await runExecFile("git", ["commit", "-m", commitMessage], repoPath);
  if (!commit.passed) {
    throw new Error(`git commit failed: ${commit.stderr}`);
  }

  if (!pushToRemote) {
    return { committed: true, pushed: false, details: `Committed locally on ${branchName}` };
  }

  const push = await runExecFile("git", ["push", "-u", "origin", branchName], repoPath);
  if (!push.passed) {
    return {
      committed: true,
      pushed: false,
      details: `Committed locally on ${branchName}; push skipped/failed: ${push.stderr}`,
    };
  }

  return { committed: true, pushed: true, details: `Committed and pushed ${branchName}` };
}

/**
 * Executes the target repository's test command without invoking an unsafe shell string.
 */
export async function runTargetTests(
  repoPath: string,
  testCommand: string,
): Promise<CommandOutcome> {
  const parts = testCommand.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { passed: true, exitCode: 0, stdout: "", stderr: "" };
  }
  const [binary, ...args] = parts;
  const resolvedBin =
    process.platform === "win32" && (binary === "npm" || binary === "npx")
      ? `${binary}.cmd`
      : binary;
  return runExecFile(resolvedBin, args, repoPath, 180_000);
}

/**
 * Opens a GitHub pull request once tests and SonarQube Quality Gate both pass.
 */
export async function openGitHubPullRequest(
  config: Pick<ShiftConfig, "githubToken" | "githubOwner" | "githubRepo" | "targetBaseBranch">,
  params: {
    readonly title: string;
    readonly body: string;
    readonly headBranch: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly url: string; readonly number: number }> {
  if (!config.githubToken || !config.githubOwner || !config.githubRepo) {
    throw new Error("GitHub PR creation requires GITHUB_TOKEN, GITHUB_OWNER, and GITHUB_REPO.");
  }

  const endpoint = `https://api.github.com/repos/${config.githubOwner}/${config.githubRepo}/pulls`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${config.githubToken}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({
      title: params.title,
      body: params.body,
      head: params.headBranch,
      base: config.targetBaseBranch,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`GitHub PR creation failed (${response.status}): ${errorText}`);
  }

  const created = (await response.json()) as { html_url: string; number: number };
  return { url: created.html_url, number: created.number };
}
