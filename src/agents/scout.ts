import { fetchOpenSonarIssues } from "../services/sonarqube.js";
import type { RunLogger } from "../logging/runLogger.js";
import type { ShiftCheckpointStore } from "../state/checkpoint.js";
import type { IssueWorkItem, ShiftConfig, ShiftState, SonarIssue } from "../types.js";

const SEVERITY_RANK: Readonly<Record<SonarIssue["severity"], number>> = {
  BLOCKER: 5,
  CRITICAL: 4,
  MAJOR: 3,
  MINOR: 2,
  INFO: 1,
};

const MAX_SAFE_EFFORT_MINUTES = 45;

/**
 * Decides whether a SonarQube issue is safe for unattended overnight fixing.
 */
export function assessIssueSafety(issue: SonarIssue): {
  readonly safe: boolean;
  readonly reason?: string;
} {
  if (issue.effortMinutes !== undefined && issue.effortMinutes > MAX_SAFE_EFFORT_MINUTES) {
    return {
      safe: false,
      reason: `Estimated effort ${issue.effortMinutes}min exceeds safe unattended limit (${MAX_SAFE_EFFORT_MINUTES}min).`,
    };
  }
  if (issue.tags.includes("architecture") || issue.tags.includes("breaking-change")) {
    return {
      safe: false,
      reason: "Tagged as architectural/breaking change; requires human review.",
    };
  }
  return { safe: true };
}

/**
 * Builds a deterministic, git-safe branch name for a SonarQube issue.
 */
export function buildBranchName(issueKey: string): string {
  const sanitized = issueKey.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 48);
  return `nightshift/${sanitized}`;
}

/**
 * Scout Agent: queries SonarQube Cloud, consults Omega Memory to avoid repeating
 * failed attempts, prioritizes safe issues, and checkpoints the work queue.
 */
export async function runScoutAgent(params: {
  readonly config: ShiftConfig;
  readonly state: ShiftState;
  readonly store: ShiftCheckpointStore;
  readonly logger: RunLogger;
}): Promise<ShiftState> {
  const { config, state, store, logger } = params;

  if (state.scoutCompleted && state.items.length > 0) {
    await logger.info(
      "scout",
      `Skipping duplicate scout pass; ${state.items.length} checkpointed issues already queued.`,
    );
    return state;
  }

  await logger.info("scout", `Scanning SonarQube project "${config.sonarProjectKey}" at ${config.sonarHostUrl}`);

  const rawIssues = await fetchOpenSonarIssues(config);
  const sorted = [...rawIssues].sort(
    (a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0),
  );

  const existingKeys = new Set(state.items.map((item) => item.issue.key));
  const now = new Date().toISOString();
  let added = 0;

  for (const issue of sorted) {
    if (state.items.length >= config.maxIssuesPerShift) {
      break;
    }
    if (existingKeys.has(issue.key)) {
      continue;
    }

    const priorMemories = await store.memoryStore.search({
      text: `${issue.key} ${issue.rule} ${issue.filePath}`,
      scopes: ["workspace"],
      workspaceId: "sonarshift",
      limit: 3,
    });

    const previouslyFailed = priorMemories.some(
      (hit) =>
        hit.record.metadata?.issueKey === issue.key &&
        hit.record.metadata?.outcome === "failed",
    );

    const safety = assessIssueSafety(issue);
    const branchName = buildBranchName(issue.key);

    if (previouslyFailed || !safety.safe) {
      const reason = previouslyFailed
        ? "Previously failed in an earlier shift (recalled from Omega Memory)."
        : safety.reason;

      const skippedItem: IssueWorkItem = {
        issue,
        currentStep: "skipped",
        completedSteps: ["queued", "skipped"],
        branchName,
        failureReason: reason,
        attempts: 0,
        updatedAt: now,
      };
      state.items.push(skippedItem);
      await logger.warn("scout", `Skipped issue: ${reason}`, {
        issueKey: issue.key,
        step: "skipped",
      });
    } else {
      const queuedItem: IssueWorkItem = {
        issue,
        currentStep: "queued",
        completedSteps: ["queued"],
        branchName,
        attempts: 0,
        updatedAt: now,
      };
      state.items.push(queuedItem);
      added += 1;
      await logger.info("scout", `Queued ${issue.severity} ${issue.type}: ${issue.message}`, {
        issueKey: issue.key,
        step: "queued",
      });
    }

    existingKeys.add(issue.key);
  }

  state.scoutCompleted = true;
  await store.save(state);
  await logger.info("scout", `Scout complete: ${added} actionable issues queued (${state.items.length} total items).`);
  return state;
}
