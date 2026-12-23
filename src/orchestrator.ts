import { createOmega, tool } from "@future-agi/omega-sdk";
import {
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowEdge,
  type JsonObject,
} from "@future-agi/omega-core";
import { workflowRunStoreToolJournal } from "@future-agi/omega-core/workflow-runs";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStepResult,
} from "@future-agi/omega-core/workflow";
import { generateMorningReport } from "./agents/reporter.js";
import { runFixerForItem } from "./agents/fixer.js";
import { runScoutAgent } from "./agents/scout.js";
import { runVerifierForItem } from "./agents/verifier.js";
import { RunLogger } from "./logging/runLogger.js";
import { fetchQualityGateStatus } from "./services/sonarqube.js";
import { isTerminalStep, ShiftCheckpointStore } from "./state/checkpoint.js";
import type { ShiftConfig, ShiftState } from "./types.js";

export interface RunShiftOptions {
  readonly resume?: boolean;
  readonly once?: boolean;
  readonly signal?: AbortSignal;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Orchestrates the 4-agent SonarShift crew on Future AGI Omega (`createOmega` + `defineWorkflow`)
 * with crash-safe workflow + issue-level checkpointing and 6-hour unattended polling.
 */
export async function runNightShift(
  config: ShiftConfig,
  options: RunShiftOptions = {},
): Promise<ShiftState> {
  const store = new ShiftCheckpointStore(config.stateDir);
  let state: ShiftState;

  if (options.resume) {
    const resumed = await store.resumeOrNull();
    if (resumed) {
      state = resumed.state;
    } else {
      state = await store.createShift(config);
    }
  } else {
    const existing = await store.load();
    if (existing && existing.status === "running") {
      const resumed = await store.resumeOrNull();
      state = resumed ? resumed.state : await store.createShift(config);
    } else {
      state = await store.createShift(config);
    }
  }

  const logger = new RunLogger(config.runsDir, state.shiftId);
  const latestRecovery = state.crashRecoveries.at(-1);

  if (latestRecovery && options.resume !== false) {
    await logger.warn(
      "orchestrator",
      `Recovered interrupted shift from PID ${latestRecovery.previousPid} -> PID ${latestRecovery.currentPid}; ` +
        `preserved ${latestRecovery.completedIssuesPreserved} completed issue(s)` +
        (latestRecovery.resumedIssueKey
          ? `, resuming ${latestRecovery.resumedIssueKey} from step "${latestRecovery.resumedFromStep}"`
          : "."),
    );
  } else {
    await logger.info(
      "orchestrator",
      `Starting shift ${state.shiftId} for project "${config.sonarProjectKey}" (duration=${config.shiftDurationHours}h, dryRun=${config.dryRun})`,
    );
  }

  const app = createOmega({
    memory: store.memoryStore,
    journal: workflowRunStoreToolJournal(store.workflowRunStore, state.shiftId),
  });

  const scoutTool = tool({
    name: "sonarshift_scout",
    description: "Scout open SonarQube issues and queue safe tasks.",
    execute: async (): Promise<JsonObject> => {
      if (!config.dryRun && !state.qualityGateBefore) {
        try {
          state.qualityGateBefore = await fetchQualityGateStatus(config);
          await store.save(state);
        } catch {}
      }
      state = await runScoutAgent({ config, state, store, logger });
      return { queuedCount: state.items.length };
    },
  });

  const processQueueTool = tool({
    name: "sonarshift_process_queue",
    description: "Run Fixer (Tirion) and Verifier (Tests + SonarQube Gate) on pending issues.",
    execute: async (): Promise<JsonObject> => {
      let processed = 0;
      for (const item of state.items) {
        if (options.signal?.aborted) {
          break;
        }
        if (isTerminalStep(item.currentStep)) {
          continue;
        }

        const fixed = await runFixerForItem({ config, state, item, store, logger });
        await runVerifierForItem({ config, state, item: fixed, store, logger });
        processed += 1;
      }
      if (!config.dryRun) {
        try {
          state.qualityGateAfter = await fetchQualityGateStatus(config);
          await store.save(state);
        } catch {}
      }
      return { processed };
    },
  });

  const reportTool = tool({
    name: "sonarshift_morning_report",
    description: "Write the honest Morning Shift-Handover Report to runs/.",
    execute: async (): Promise<JsonObject> => {
      const report = await generateMorningReport({ config, state, logger });
      return {
        markdownPath: report.markdownPath,
        htmlPath: report.htmlPath,
      };
    },
  });

  const shiftWorkflow = defineWorkflow({
    id: "sonarshift-night-crew",
    name: "SonarShift Night Crew",
    steps: [
      inputStep("start"),
      toolStep("scout", scoutTool, { arguments: {} }),
      toolStep("fix_and_verify", processQueueTool, { arguments: {} }),
      toolStep("report", reportTool, { arguments: {} }),
      outputStep("done"),
    ],
    edges: [
      workflowEdge("start", "scout"),
      workflowEdge("scout", "fix_and_verify"),
      workflowEdge("fix_and_verify", "report"),
      workflowEdge("report", "done"),
    ],
  });

  const shiftEndMs = Date.parse(state.startedAt) + config.shiftDurationHours * 3_600_000;
  let cycle = 0;

  while (!options.signal?.aborted) {
    cycle += 1;
    const checkpoints: AgentWorkflowCheckpoint[] = [];
    const steps: AgentWorkflowStepResult[] = [];

    const existingRun = state.currentWorkflowRunId
      ? await store.workflowRunStore.get(state.currentWorkflowRunId)
      : undefined;

    const canResumeOmegaRun =
      existingRun &&
      existingRun.status !== "succeeded" &&
      existingRun.run.checkpoints.length > 0;

    const onEvent = async (event: {
      readonly kind: string;
      readonly checkpoint?: AgentWorkflowCheckpoint;
      readonly step?: AgentWorkflowStepResult;
      readonly workflowRunId: string;
      readonly nodeId?: string;
    }) => {
      if (event.step && event.kind === "workflow.step.finished") {
        steps.push(event.step);
      }
      if (event.checkpoint && event.kind === "workflow.checkpointed") {
        checkpoints.push(event.checkpoint);
      }
      if (event.kind === "workflow.step.started" && event.nodeId) {
        await logger.info("orchestrator", `Omega workflow step started: ${event.nodeId}`, {
          step: event.nodeId,
        });
      }
    };

    const runOutput = canResumeOmegaRun
      ? await app.resumeWorkflow(
          shiftWorkflow,
          { shiftId: state.shiftId, cycle },
          {
            checkpoint: existingRun.run.checkpoints.at(-1)!,
            previousSteps: existingRun.run.steps,
            previousCheckpoints: existingRun.run.checkpoints,
            onEvent,
            signal: options.signal,
          },
        )
      : await app.runWorkflow(
          shiftWorkflow,
          { shiftId: state.shiftId, cycle },
          {
            onEvent,
            signal: options.signal,
          },
        );

    state.currentWorkflowRunId = runOutput.id;
    await store.workflowRunStore.save({
      workflow: shiftWorkflow.workflow,
      input: {
        input: { shiftId: state.shiftId, cycle },
      },
      run: runOutput,
    });
    await store.save(state);

    if (runOutput.status === "failed") {
      const failedStep = runOutput.steps.find((s) => s.status === "failed");
      const errMsg = failedStep?.error || runOutput.statusReason || "Omega workflow run failed";
      const lowerErr = errMsg.toLowerCase();
      const transientTokens = [
        "fetch failed",
        "econnreset",
        "etimedout",
        "enotfound",
        "eai_again",
        "socket hang up",
        "429",
        "500",
        "502",
        "503",
        "504",
      ];
      const isTransientNetworkError = transientTokens.some((token) =>
        lowerErr.includes(token),
      );

      if (!options.once && isTransientNetworkError && Date.now() < shiftEndMs && !options.signal?.aborted) {
        state.currentWorkflowRunId = undefined;
        await store.save(state);
        const remainingMs = Math.max(0, shiftEndMs - Date.now());
        const waitMs = Math.min(config.pollIntervalMs, remainingMs);
        await logger.warn(
          "orchestrator",
          `Transient error during cycle ${cycle}: ${errMsg}. Retrying in ${Math.round(waitMs / 1000)}s.`,
        );
        await sleep(waitMs, options.signal);
        continue;
      }

      await logger.error("orchestrator", `Omega workflow failed: ${errMsg}`);
      throw new Error(`Omega workflow failed: ${errMsg}`);
    }

    if (options.once || Date.now() >= shiftEndMs || options.signal?.aborted) {
      break;
    }

    // Reset scoutCompleted for next periodic polling pass during long 6h+ shifts
    state.scoutCompleted = false;
    await store.save(state);

    const remainingMs = Math.max(0, shiftEndMs - Date.now());
    const waitMs = Math.min(config.pollIntervalMs, remainingMs);
    await logger.info(
      "orchestrator",
      `Cycle ${cycle} complete. Sleeping ${Math.round(waitMs / 1000)}s before next SonarQube check.`,
    );
    await sleep(waitMs, options.signal);
  }

  state.status = options.signal?.aborted ? "running" : "completed";
  if (state.status === "completed") {
    state.endedAt = new Date().toISOString();
    await generateMorningReport({ config, state, logger });
  }
  await store.save(state);

  await logger.info(
    "orchestrator",
    `Shift ${state.shiftId} ended with status "${state.status}".`,
  );
  return state;
}
