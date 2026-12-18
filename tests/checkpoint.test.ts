import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readShiftLogEntries, RunLogger } from "../src/logging/runLogger.js";
import { ShiftCheckpointStore } from "../src/state/checkpoint.js";
import type { ShiftConfig, SonarIssue } from "../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sonarshift-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

function makeConfig(root: string): ShiftConfig {
  return {
    targetRepoPath: root,
    targetBaseBranch: "main",
    targetTestCommand: "npm test",
    sonarHostUrl: "https://sonarcloud.io",
    sonarToken: "",
    sonarProjectKey: "demo-project",
    omegaModel: "echo",
    tirionBin: "tirion",
    tirionTimeoutMs: 10_000,
    shiftDurationHours: 6,
    pollIntervalMs: 1000,
    maxIssuesPerShift: 10,
    dryRun: true,
    stateDir: path.join(root, ".nightshift"),
    runsDir: path.join(root, "runs"),
  };
}

function makeIssue(key: string): SonarIssue {
  return {
    key,
    rule: "typescript:S1481",
    severity: "MAJOR",
    type: "CODE_SMELL",
    component: `demo:src/${key}.ts`,
    filePath: `src/${key}.ts`,
    line: 10,
    message: "Remove unused variable",
    effortMinutes: 5,
    tags: [],
  };
}

describe("ShiftCheckpointStore", () => {
  it("persists state atomically and records crash recovery when resuming an active shift", async () => {
    const root = await makeTempDir();
    const config = makeConfig(root);
    const store = new ShiftCheckpointStore(config.stateDir);

    const state = await store.createShift(config, "shift-test-1");
    state.items.push(
      {
        issue: makeIssue("ISS-1"),
        currentStep: "pr_opened",
        completedSteps: ["queued", "branched", "tirion_patched", "tests_passed", "sonar_passed", "pr_opened"],
        branchName: "nightshift/iss-1",
        attempts: 1,
        updatedAt: new Date().toISOString(),
      },
      {
        issue: makeIssue("ISS-2"),
        currentStep: "tirion_patched",
        completedSteps: ["queued", "branched", "tirion_patched"],
        branchName: "nightshift/iss-2",
        attempts: 1,
        updatedAt: new Date().toISOString(),
      },
    );
    await store.save(state);

    const reopenedStore = new ShiftCheckpointStore(config.stateDir);
    const resumed = await reopenedStore.resumeOrNull();

    expect(resumed).toBeDefined();
    expect(resumed?.recovery?.completedIssuesPreserved).toBe(1);
    expect(resumed?.recovery?.resumedIssueKey).toBe("ISS-2");
    expect(resumed?.recovery?.resumedFromStep).toBe("tirion_patched");
    expect(resumed?.state.crashRecoveries).toHaveLength(1);
  });

  it("writes outcome memories to FileMemoryStore across instances", async () => {
    const root = await makeTempDir();
    const config = makeConfig(root);
    const store = new ShiftCheckpointStore(config.stateDir);

    await store.rememberOutcome({
      issue: makeIssue("ISS-MEM"),
      currentStep: "pr_opened",
      completedSteps: ["queued", "pr_opened"],
      branchName: "nightshift/iss-mem",
      prUrl: "https://github.com/example/repo/pull/42",
      attempts: 1,
      updatedAt: new Date().toISOString(),
    });

    const reopened = new ShiftCheckpointStore(config.stateDir);
    const hits = await reopened.memoryStore.search({
      text: "ISS-MEM",
      scopes: ["workspace"],
      workspaceId: "sonarshift",
      limit: 5,
    });

    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.record.metadata?.issueKey).toBe("ISS-MEM");
  });
});

describe("RunLogger", () => {
  it("logs timestamped entries and tolerates malformed trailing lines after a crash", async () => {
    const root = await makeTempDir();
    const runsDir = path.join(root, "runs");
    const logger = new RunLogger(runsDir, "shift-log-1");

    await logger.info("scout", "Found 3 issues");
    await logger.warn("fixer", "Timeout warning", { issueKey: "ISS-9", step: "tirion_patched" });

    const { jsonlPath } = logger.getLogPaths();
    await fs.appendFile(jsonlPath, '{"timestamp":"broken-line', "utf8");

    const entries = await readShiftLogEntries(runsDir, "shift-log-1");
    expect(entries).toHaveLength(2);
    expect(entries[0]?.agent).toBe("scout");
    expect(entries[1]?.issueKey).toBe("ISS-9");
  });
});
