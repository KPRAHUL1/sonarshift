import path from "node:path";
import dotenv from "dotenv";
import type { ShiftConfig } from "./types.js";

/**
 * Parses a positive integer environment variable with a safe fallback.
 */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Parses a positive float environment variable with a safe fallback.
 */
function parsePositiveFloat(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Loads runtime configuration from environment variables and `.env`.
 */
export function loadConfig(workspaceRoot: string = process.cwd()): ShiftConfig {
  dotenv.config({ path: path.join(workspaceRoot, ".env"), quiet: true });

  const targetRepoPath = path.resolve(
    workspaceRoot,
    process.env.TARGET_REPO_PATH || "./sample-target",
  );

  return {
    targetRepoPath,
    targetBaseBranch: process.env.TARGET_BASE_BRANCH || "main",
    targetTestCommand: process.env.TARGET_TEST_COMMAND || "npm test",
    sonarHostUrl: (function(s) {
      if (!s) return "https://sonarcloud.io";
      let i = s.length;
      while (i > 0 && s.charCodeAt(i - 1) === 47) {
        i--;
      }
      return s.slice(0, i);
    })(process.env.SONAR_HOST_URL),
    sonarToken: process.env.SONAR_TOKEN || "",
    sonarProjectKey: process.env.SONAR_PROJECT_KEY || "sonarshift-demo",
    sonarOrganization: process.env.SONAR_ORGANIZATION || undefined,
    githubToken: process.env.GITHUB_TOKEN || undefined,
    githubOwner: process.env.GITHUB_OWNER || undefined,
    githubRepo: process.env.GITHUB_REPO || undefined,
    openaiApiKey: process.env.OPENAI_API_KEY || undefined,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || undefined,
    omegaModel: process.env.OMEGA_MODEL || "echo",
    tirionBin: process.env.TIRION_BIN || "tirion",
    tirionTimeoutMs: parsePositiveInt(process.env.TIRION_TIMEOUT_MS, 300_000),
    shiftDurationHours: parsePositiveFloat(process.env.SHIFT_DURATION_HOURS, 6),
    pollIntervalMs: parsePositiveInt(process.env.POLL_INTERVAL_MS, 60_000),
    maxIssuesPerShift: parsePositiveInt(process.env.MAX_ISSUES_PER_SHIFT, 15),
    dryRun: process.env.DRY_RUN === "true",
    discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || undefined,
    slackWebhookUrl: process.env.SLACK_WEBHOOK_URL || undefined,
    stateDir: path.resolve(workspaceRoot, process.env.NIGHTSHIFT_STATE_DIR || ".nightshift"),
    runsDir: path.resolve(workspaceRoot, process.env.NIGHTSHIFT_RUNS_DIR || "runs"),
  };
}
