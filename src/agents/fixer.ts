import { ensureIssueBranch } from "../services/github.js";
import { buildTirionFixPrompt, runTirionHeadless } from "../services/tirionCli.js";
import type { RunLogger } from "../logging/runLogger.js";
import type { ShiftCheckpointStore } from "../state/checkpoint.js";
import type { IssueWorkItem, ShiftConfig, ShiftState } from "../types.js";

/**
 * Fixer Supervisor Agent: creates an isolated branch and delegates the code fix
 * to Tirion in headless CLI mode, checkpointing every completed step.
 */
export async function runFixerForItem(params: {
  readonly config: ShiftConfig;
  readonly state: ShiftState;
  readonly item: IssueWorkItem;
  readonly store: ShiftCheckpointStore;
  readonly logger: RunLogger;
}): Promise<IssueWorkItem> {
  const { config, state, item, store, logger } = params;
  const issueKey = item.issue.key;

  if (!item.completedSteps.includes("branched")) {
    await logger.info("fixer", `Checking out isolated branch ${item.branchName}`, {
      issueKey,
      step: "branched",
    });

    if (!config.dryRun) {
      await ensureIssueBranch(
        config.targetRepoPath,
        item.branchName,
        config.targetBaseBranch,
      );
    }

    await store.markItemStep(state, issueKey, "branched");
  } else {
    await logger.info("fixer", `Resuming after already-completed branch step (${item.branchName})`, {
      issueKey,
      step: "branched",
    });
  }

  if (!item.completedSteps.includes("tirion_patched")) {
    const prompt = buildTirionFixPrompt(item.issue);
    const nextAttempt = item.attempts + 1;

    await logger.info("fixer", `Invoking Tirion headless worker (attempt ${nextAttempt})`, {
      issueKey,
      step: "tirion_patched",
    });

    const result = await runTirionHeadless({
      tirionBin: config.tirionBin,
      cwd: config.targetRepoPath,
      prompt,
      timeoutMs: config.tirionTimeoutMs,
      dryRun: config.dryRun,
    });

    if (!result.ok) {
      const reason = `Tirion failed (exit=${result.exitCode}): ${result.summary}`;
      await logger.error("fixer", reason, {
        issueKey,
        step: "failed",
        details: { timedOut: result.timedOut, durationMs: result.durationMs },
      });
      const failed = await store.markItemStep(state, issueKey, "failed", {
        attempts: nextAttempt,
        failureReason: reason,
      });
      await store.rememberOutcome(failed);
      return failed;
    }

    await logger.info("fixer", `Tirion patch finished in ${result.durationMs}ms: ${result.summary}`, {
      issueKey,
      step: "tirion_patched",
    });

    return store.markItemStep(state, issueKey, "tirion_patched", {
      attempts: nextAttempt,
      tirionSummary: result.summary,
    });
  }

  await logger.info("fixer", "Resuming after already-completed Tirion patch step.", {
    issueKey,
    step: "tirion_patched",
  });
  return item;
}
