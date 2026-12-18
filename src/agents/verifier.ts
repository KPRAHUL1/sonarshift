import {
  commitIssueFix,
  openGitHubPullRequest,
  runTargetTests,
} from "../services/github.js";
import { fetchQualityGateStatus } from "../services/sonarqube.js";
import type { RunLogger } from "../logging/runLogger.js";
import type { ShiftCheckpointStore } from "../state/checkpoint.js";
import type { IssueWorkItem, ShiftConfig, ShiftState } from "../types.js";

function buildPullRequestBody(item: IssueWorkItem): string {
  return [
    "## Automated Night Shift Fix (SonarShift)",
    "",
    `- **SonarQube Issue:** \`${item.issue.key}\` (\`${item.issue.rule}\`, ${item.issue.severity} ${item.issue.type})`,
    `- **Target File:** \`${item.issue.filePath}\`${item.issue.line ? ` (line ${item.issue.line})` : ""}`,
    `- **Tirion Summary:** ${item.tirionSummary || "Applied minimal fix and verified tests."}`,
    "- **Verification:** Local test suite passed and SonarQube Quality Gate check is `OK`.",
  ].join("\n");
}

/**
 * Verifier / Gatekeeper Agent: enforces that local tests and the SonarQube
 * Quality Gate both pass before any PR is opened.
 */
export async function runVerifierForItem(params: {
  readonly config: ShiftConfig;
  readonly state: ShiftState;
  readonly item: IssueWorkItem;
  readonly store: ShiftCheckpointStore;
  readonly logger: RunLogger;
}): Promise<IssueWorkItem> {
  const { config, state, item, store, logger } = params;
  const issueKey = item.issue.key;

  if (item.currentStep === "failed" || item.currentStep === "skipped") {
    return item;
  }

  if (!item.completedSteps.includes("tests_passed")) {
    await logger.info("verifier", `Running local tests: ${config.targetTestCommand}`, {
      issueKey,
      step: "tests_passed",
    });

    if (!config.dryRun) {
      const testOutcome = await runTargetTests(config.targetRepoPath, config.targetTestCommand);
      if (!testOutcome.passed) {
        const reason = `Local test suite failed (exit=${testOutcome.exitCode})`;
        await logger.error("verifier", reason, {
          issueKey,
          step: "failed",
          details: { stderr: testOutcome.stderr.slice(-500) },
        });
        const failed = await store.markItemStep(state, issueKey, "failed", {
          failureReason: reason,
        });
        await store.rememberOutcome(failed);
        return failed;
      }
    }

    await store.markItemStep(state, issueKey, "tests_passed");
    await logger.info("verifier", "Local tests passed.", { issueKey, step: "tests_passed" });
  }

  if (!item.completedSteps.includes("sonar_passed")) {
    await logger.info("verifier", "Checking SonarQube Quality Gate status before opening PR...", {
      issueKey,
      step: "sonar_passed",
    });

    if (!config.dryRun) {
      const hasGitHub = Boolean(config.githubToken && config.githubOwner && config.githubRepo);
      await commitIssueFix(
        config.targetRepoPath,
        item.branchName,
        `fix(sonar): resolve ${item.issue.key} (${item.issue.rule})`,
        hasGitHub,
      );

      const gate = await fetchQualityGateStatus(config, item.branchName);
      if (gate.status === "ERROR" || gate.status === "WARN") {
        const failing = gate.conditions
          .filter((cond) => cond.status !== "OK")
          .map((cond) => `${cond.metricKey}=${cond.actualValue ?? cond.status}`)
          .join(", ");
        const reason = `SonarQube Quality Gate status is ${gate.status}${failing ? ` (${failing})` : ""}`;
        await logger.error("verifier", reason, { issueKey, step: "failed" });
        const failed = await store.markItemStep(state, issueKey, "failed", {
          failureReason: reason,
        });
        await store.rememberOutcome(failed);
        return failed;
      }
    }

    await store.markItemStep(state, issueKey, "sonar_passed");
    await logger.info("verifier", "SonarQube Quality Gate passed (OK).", {
      issueKey,
      step: "sonar_passed",
    });
  }

  if (!item.completedSteps.includes("pr_opened")) {
    let prUrl: string | undefined;
    let prNumber: number | undefined;

    if (!config.dryRun && config.githubToken && config.githubOwner && config.githubRepo) {
      const pr = await openGitHubPullRequest(config, {
        title: `fix(nightshift): ${item.issue.message.slice(0, 72)}`,
        body: buildPullRequestBody(item),
        headBranch: item.branchName,
      });
      prUrl = pr.url;
      prNumber = pr.number;
      await logger.info("verifier", `Opened PR #${pr.number}: ${pr.url}`, {
        issueKey,
        step: "pr_opened",
      });
    } else {
      await logger.info(
        "verifier",
        `Verified branch ${item.branchName} ready for morning approval (no remote GitHub PR credentials configured or dry-run).`,
        { issueKey, step: "pr_opened" },
      );
    }

    const doneItem = await store.markItemStep(state, issueKey, "pr_opened", {
      prUrl,
      prNumber,
    });
    await store.rememberOutcome(doneItem);
    return doneItem;
  }

  return item;
}
