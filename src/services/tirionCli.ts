import { spawn } from "node:child_process";
import type { SonarIssue } from "../types.js";

export interface TirionExecutionResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly summary: string;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Builds a tightly scoped prompt for Tirion headless mode so it fixes a single
 * SonarQube issue and adds/updates relevant unit tests without unrelated edits.
 */
export function buildTirionFixPrompt(issue: SonarIssue): string {
  const lineHint = issue.line ? ` around line ${issue.line}` : "";
  return [
    `Fix SonarQube issue ${issue.key} (${issue.rule}, ${issue.severity} ${issue.type})`,
    `in file "${issue.filePath}"${lineHint}.`,
    `Issue message: ${issue.message}`,
    "Requirements:",
    "1. Make the minimal, clean fix that resolves the SonarQube finding.",
    "2. Add or update unit tests covering the fix if a test suite exists.",
    "3. Do not leave unused variables, dead code, or hardcoded secrets.",
    "4. Output a short 1-2 sentence summary of the changes made.",
  ].join("\n");
}

/**
 * Runs Tirion in headless CLI mode (`tirion --prompt`) as a supervised subagent
 * with timeout enforcement and full stdout/stderr capture (Omega Cookbook Recipe 52).
 */
export async function runTirionHeadless(options: {
  readonly tirionBin: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly timeoutMs: number;
  readonly dryRun?: boolean;
}): Promise<TirionExecutionResult> {
  const startedAt = Date.now();

  if (options.dryRun) {
    return {
      ok: true,
      exitCode: 0,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      summary: "[dry-run] Simulated Tirion headless patch",
      stdout: "[dry-run] Tirion execution skipped because DRY_RUN=true",
      stderr: "",
    };
  }

  return new Promise((resolve) => {
    const child = spawn(
      options.tirionBin,
      ["--prompt", options.prompt, "--mode", "build", "--prompt-permission-mode", "auto-approve-ask"],
      {
        cwd: options.cwd,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: 1,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        summary: `Failed to launch Tirion CLI (${options.tirionBin}): ${err.message}`,
        stdout,
        stderr: err.message,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const exitCode = code ?? 1;
      const ok = !timedOut && exitCode === 0;
      const trimmedOut = stdout.trim();
      const summary = timedOut
        ? `Tirion timed out after ${options.timeoutMs}ms`
        : trimmedOut.split(/\r?\n/).slice(-3).join(" ").slice(0, 300) || `Tirion exited with code ${exitCode}`;

      resolve({
        ok,
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        summary,
        stdout,
        stderr,
      });
    });
  });
}
