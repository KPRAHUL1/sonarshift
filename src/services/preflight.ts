import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fetchQualityGateStatus } from "../services/sonarqube.js";
import type { ShiftConfig } from "../types.js";

export interface PreflightCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly message: string;
}

export interface PreflightReport {
  readonly allPassed: boolean;
  readonly checks: PreflightCheckResult[];
}

function runCommandCheck(cmd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      resolve({ ok: false, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      resolve({ ok: code === 0, stdout, stderr });
    });
  });
}

function parseNodeVersion(versionStr: string): { major: number; minor: number; patch: number } | null {
  const cleaned = versionStr.trim().replace(/^v/, "");
  const parts = cleaned.split(".");
  if (parts.length < 3) return null;
  const major = Number.parseInt(parts[0], 10);
  const minor = Number.parseInt(parts[1], 10);
  const patch = Number.parseInt(parts[2], 10);
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) {
    return null;
  }
  return { major, minor, patch };
}

export async function runPreflightChecks(
  config: ShiftConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<PreflightReport> {
  const checks: PreflightCheckResult[] = [];

  // 1. Node version >= 22.18
  const nodeVer = parseNodeVersion(process.version);
  const nodeOk = nodeVer !== null && (nodeVer.major > 22 || (nodeVer.major === 22 && nodeVer.minor >= 18));
  checks.push({
    name: "Node.js >= 22.18",
    passed: nodeOk,
    message: nodeOk
      ? `Node.js ${process.version} satisfies >= 22.18.0`
      : `Node.js ${process.version} is below required >= 22.18.0`,
  });

  // 2. git CLI
  const gitRes = await runCommandCheck("git", ["--version"]);
  checks.push({
    name: "Git CLI",
    passed: gitRes.ok,
    message: gitRes.ok
      ? `Git is available: ${gitRes.stdout.trim()}`
      : `Git CLI not found or failed: ${gitRes.stderr || gitRes.stdout}`,
  });

  // 3. tirion --version
  const tirionRes = await runCommandCheck(config.tirionBin, ["--version"]);
  const tirionOk = tirionRes.ok || config.dryRun;
  checks.push({
    name: "Tirion CLI (`tirion --version`)",
    passed: tirionOk,
    message: tirionOk
      ? `Tirion CLI available: ${tirionRes.stdout.trim() || (config.dryRun ? "dry-run mock" : "ok")}`
      : `Tirion CLI failed (${config.tirionBin}): ${tirionRes.stderr || tirionRes.stdout}`,
  });

  // 4. TARGET_REPO_PATH exists
  let repoExists = false;
  try {
    const stats = await fs.stat(config.targetRepoPath);
    repoExists = stats.isDirectory();
  } catch {
    repoExists = false;
  }
  checks.push({
    name: "Target Repository Path (`TARGET_REPO_PATH`)",
    passed: repoExists,
    message: repoExists
      ? `Target repository found at ${config.targetRepoPath}`
      : `Target repository not found or not a directory at ${config.targetRepoPath}`,
  });

  // 5. SonarQube reachability
  let sonarReachable = false;
  let sonarMessage = "";
  if (config.dryRun) {
    sonarReachable = true;
    sonarMessage = "SonarQube reachability skipped (DRY_RUN=true)";
  } else {
    try {
      const gate = await fetchQualityGateStatus(config, undefined, fetchImpl);
      sonarReachable = true;
      sonarMessage = `SonarQube host ${config.sonarHostUrl} reachable (project status: ${gate.status})`;
    } catch (err) {
      sonarReachable = false;
      sonarMessage = `SonarQube host ${config.sonarHostUrl} unreachable or unauthorized: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  checks.push({
    name: "SonarQube Reachability & Auth",
    passed: sonarReachable,
    message: sonarMessage,
  });

  const allPassed = checks.every((c) => c.passed);
  return { allPassed, checks };
}
