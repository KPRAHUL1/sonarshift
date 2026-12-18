import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runNightShift } from "../src/orchestrator.js";
import { ShiftCheckpointStore } from "../src/state/checkpoint.js";
import type { ShiftConfig } from "../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sonarshift-orch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.OMEGA_STORE_KEY;
  delete process.env.OMEGA_HOME;
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
  vi.unstubAllGlobals();
});

function makeConfig(root: string): ShiftConfig {
  return {
    targetRepoPath: root,
    targetBaseBranch: "main",
    targetTestCommand: "npm test",
    sonarHostUrl: "https://sonarcloud.io",
    sonarToken: "test-token",
    sonarProjectKey: "sonarshift-e2e",
    omegaModel: "echo",
    tirionBin: "tirion",
    tirionTimeoutMs: 10_000,
    shiftDurationHours: 6,
    pollIntervalMs: 1000,
    maxIssuesPerShift: 5,
    dryRun: true,
    stateDir: path.join(root, ".nightshift"),
    runsDir: path.join(root, "runs"),
  };
}

describe("runNightShift Omega workflow integration", () => {
  it("executes Scout -> Fixer -> Verifier -> Reporter via Omega workflow and persists checkpoints", async () => {
    const root = await makeTempDir();
    const config = makeConfig(root);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            issues: [
              {
                key: "E2E-1",
                rule: "typescript:S1481",
                severity: "MAJOR",
                type: "CODE_SMELL",
                component: "sonarshift-e2e:src/example.ts",
                line: 5,
                message: "Remove unused local variable",
                effort: "5min",
                tags: [],
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    const finalState = await runNightShift(config, { once: true });

    expect(finalState.status).toBe("completed");
    expect(finalState.items).toHaveLength(1);
    expect(finalState.items[0]?.currentStep).toBe("pr_opened");
    expect(finalState.currentWorkflowRunId).toBeTruthy();

    const store = new ShiftCheckpointStore(config.stateDir);
    const savedWorkflow = await store.workflowRunStore.get(finalState.currentWorkflowRunId!);
    expect(savedWorkflow?.status).toBe("succeeded");

    const runFiles = await fs.readdir(config.runsDir);
    expect(runFiles.some((f) => f.endsWith("-morning-report.md"))).toBe(true);
    expect(runFiles.some((f) => f.endsWith("-dashboard.html"))).toBe(true);
    expect(runFiles.some((f) => f.endsWith(".jsonl"))).toBe(true);
    expect(runFiles.some((f) => f.endsWith(".log"))).toBe(true);
  });
});
