import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { FileWorkflowRunStore } from "@future-agi/omega-core/workflow-runs";
import { FileMemoryStore } from "@future-agi/omega-memory";
import type {
  CrashRecoveryEvent,
  IssuePipelineStep,
  IssueWorkItem,
  ShiftConfig,
  ShiftState,
} from "../types.js";

const STATE_FILE_NAME = "shift-state.json";
const WORKFLOW_STORE_FILE_NAME = "omega-workflows.json";
const MEMORY_STORE_FILE_NAME = "omega-memory.json";

const TERMINAL_STEPS: ReadonlySet<IssuePipelineStep> = new Set([
  "pr_opened",
  "skipped",
  "failed",
]);

/**
 * Manages durable disk state for SonarShift using atomic JSON checkpoints
 * alongside Omega's `FileWorkflowRunStore` and `FileMemoryStore`.
 */
export class ShiftCheckpointStore {
  private readonly stateDir: string;
  private readonly statePath: string;
  readonly workflowRunStore: FileWorkflowRunStore;
  readonly memoryStore: FileMemoryStore;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.statePath = path.join(stateDir, STATE_FILE_NAME);
    if (!process.env.OMEGA_HOME) {
      process.env.OMEGA_HOME = path.join(stateDir, "omega-home");
    }
    if (!process.env.OMEGA_STORE_KEY) {
      const keyPath = path.join(stateDir, "omega-store.key");
      mkdirSync(stateDir, { recursive: true });
      if (existsSync(keyPath)) {
        process.env.OMEGA_STORE_KEY = readFileSync(keyPath, "utf8").trim();
      } else {
        const key = randomBytes(32).toString("base64");
        writeFileSync(keyPath, `${key}\n`, { encoding: "utf8", mode: 0o600 });
        process.env.OMEGA_STORE_KEY = key;
      }
    }
    this.workflowRunStore = new FileWorkflowRunStore(
      path.join(stateDir, WORKFLOW_STORE_FILE_NAME),
    );
    this.memoryStore = new FileMemoryStore(
      path.join(stateDir, MEMORY_STORE_FILE_NAME),
    );
  }

  /**
   * Generates a sortable shift ID from the current UTC timestamp.
   */
  static createShiftId(now: Date = new Date()): string {
    const iso = now.toISOString().replaceAll(":", "").replaceAll("-", "");
    return `shift-${iso.slice(0, 15).replace("T", "-")}`;
  }

  /**
   * Loads the current checkpointed shift from disk, or returns undefined if none exists.
   */
  async load(): Promise<ShiftState | undefined> {
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      return JSON.parse(raw) as ShiftState;
    } catch {
      return undefined;
    }
  }

  /**
   * Atomically writes the shift state to disk via a temporary file + rename
   * so mid-write power loss never leaves truncated JSON.
   */
  async save(state: ShiftState): Promise<void> {
    await fs.mkdir(this.stateDir, { recursive: true });
    state.updatedAt = new Date().toISOString();
    state.lastHeartbeatAt = state.updatedAt;

    const tmpPath = `${this.statePath}.${process.pid}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(state, null, 2), "utf8");
    await fs.rename(tmpPath, this.statePath);
  }

  /**
   * Creates a brand-new shift state and persists it immediately.
   */
  async createShift(config: ShiftConfig, shiftId?: string): Promise<ShiftState> {
    const now = new Date().toISOString();
    const state: ShiftState = {
      shiftId: shiftId ?? ShiftCheckpointStore.createShiftId(),
      status: "running",
      pid: process.pid,
      startedAt: now,
      updatedAt: now,
      lastHeartbeatAt: now,
      scoutCompleted: false,
      items: [],
      crashRecoveries: [],
      metadata: {
        projectKey: config.sonarProjectKey,
        targetRepoPath: config.targetRepoPath,
        dryRun: config.dryRun,
      },
    };
    await this.save(state);
    return state;
  }

  /**
   * Loads an unfinished shift and records a crash-recovery event if it stopped mid-run.
   */
  async resumeOrNull(): Promise<{ state: ShiftState; recovery?: CrashRecoveryEvent } | undefined> {
    const existing = await this.load();
    if (!existing || existing.status !== "running") {
      return undefined;
    }

    const activeItem = existing.items.find(
      (item) => !TERMINAL_STEPS.has(item.currentStep),
    );
    const completedCount = existing.items.filter((item) =>
      TERMINAL_STEPS.has(item.currentStep),
    ).length;

    const recovery: CrashRecoveryEvent = {
      detectedAt: new Date().toISOString(),
      previousPid: existing.pid,
      currentPid: process.pid,
      resumedIssueKey: activeItem?.issue.key,
      resumedFromStep: activeItem?.currentStep,
      completedIssuesPreserved: completedCount,
    };

    existing.pid = process.pid;
    existing.crashRecoveries.push(recovery);
    await this.save(existing);

    return { state: existing, recovery };
  }

  /**
   * Records a completed pipeline step on an issue item and flushes to disk immediately.
   */
  async markItemStep(
    state: ShiftState,
    issueKey: string,
    step: IssuePipelineStep,
    patch?: Partial<Pick<IssueWorkItem, "prUrl" | "prNumber" | "tirionSummary" | "failureReason" | "attempts">>,
  ): Promise<IssueWorkItem> {
    const item = state.items.find((entry) => entry.issue.key === issueKey);
    if (!item) {
      throw new Error(`Unknown issue key in shift state: ${issueKey}`);
    }

    if (!item.completedSteps.includes(step)) {
      item.completedSteps.push(step);
    }
    item.currentStep = step;
    item.updatedAt = new Date().toISOString();

    if (patch) {
      if (patch.prUrl !== undefined) item.prUrl = patch.prUrl;
      if (patch.prNumber !== undefined) item.prNumber = patch.prNumber;
      if (patch.tirionSummary !== undefined) item.tirionSummary = patch.tirionSummary;
      if (patch.failureReason !== undefined) item.failureReason = patch.failureReason;
      if (patch.attempts !== undefined) item.attempts = patch.attempts;
    }

    await this.save(state);
    return item;
  }

  /**
   * Stores an issue outcome in Omega's FileMemoryStore so future shifts recall what worked or failed.
   */
  async rememberOutcome(item: IssueWorkItem): Promise<void> {
    const outcome = item.currentStep;
    const detail = item.prUrl
      ? `Fixed and opened PR ${item.prUrl}`
      : item.failureReason || item.tirionSummary || outcome;

    await this.memoryStore.put({
      kind: "procedural",
      importance: outcome === "pr_opened" ? 0.85 : 0.65,
      content: `SonarQube rule ${item.issue.rule} on ${item.issue.filePath} (${item.issue.key}): ${outcome} — ${detail}`,
      tags: ["sonarshift", item.issue.rule, outcome, item.issue.type],
      scope: "workspace",
      workspaceId: "sonarshift",
      metadata: {
        issueKey: item.issue.key,
        rule: item.issue.rule,
        filePath: item.issue.filePath,
        outcome,
      },
    });
  }
}

export function isTerminalStep(step: IssuePipelineStep): boolean {
  return TERMINAL_STEPS.has(step);
}
