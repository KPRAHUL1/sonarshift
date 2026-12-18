import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runFixerForItem } from "../src/agents/fixer.js";
import { generateMorningReport } from "../src/agents/reporter.js";
import { assessIssueSafety, buildBranchName } from "../src/agents/scout.js";
import { runVerifierForItem } from "../src/agents/verifier.js";
import { RunLogger } from "../src/logging/runLogger.js";
import { fetchOpenSonarIssues, fetchQualityGateStatus, parseEffortMinutes } from "../src/services/sonarqube.js";
import { ShiftCheckpointStore } from "../src/state/checkpoint.js";
import type { ShiftConfig, SonarIssue } from "../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sonarshift-agents-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
  vi.restoreAllMocks();
});

function makeConfig(root: string): ShiftConfig {
  return {
    targetRepoPath: root,
    targetBaseBranch: "main",
    targetTestCommand: "npm test",
    sonarHostUrl: "https://sonarcloud.io",
    sonarToken: "test-token",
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

function makeIssue(overrides: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key: "AY-101",
    rule: "typescript:S1854",
    severity: "MAJOR",
    type: "CODE_SMELL",
    component: "demo-project:src/utils.ts",
    filePath: "src/utils.ts",
    line: 24,
    message: "Remove this useless assignment",
    effortMinutes: 10,
    tags: [],
    ...overrides,
  };
}

describe("SonarQube service helpers", () => {
  it("parses effort durations accurately", () => {
    expect(parseEffortMinutes("15min")).toBe(15);
    expect(parseEffortMinutes("1h 30min")).toBe(90);
    expect(parseEffortMinutes(undefined)).toBeUndefined();
  });

  it("maps open issues and quality gate responses from SonarQube API", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issues: [
              {
                key: "KEY-1",
                rule: "typescript:S100",
                severity: "CRITICAL",
                type: "BUG",
                component: "org_proj:src/app.ts",
                line: 12,
                message: "Fix null check",
                effort: "10min",
                tags: ["cwe"],
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            projectStatus: {
              status: "OK",
              conditions: [{ metricKey: "new_bugs", status: "OK", actualValue: "0" }],
            },
          }),
          { status: 200 },
        ),
      );

    const issues = await fetchOpenSonarIssues(
      {
        sonarHostUrl: "https://sonarcloud.io",
        sonarToken: "tok",
        sonarProjectKey: "org_proj",
      },
      fetchMock,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.filePath).toBe("src/app.ts");
    expect(issues[0]?.effortMinutes).toBe(10);

    const gate = await fetchQualityGateStatus(
      {
        sonarHostUrl: "https://sonarcloud.io",
        sonarToken: "tok",
        sonarProjectKey: "org_proj",
      },
      "nightshift/key-1",
      fetchMock,
    );
    expect(gate.status).toBe("OK");
    expect(gate.conditions[0]?.metricKey).toBe("new_bugs");
  });
});

describe("Scout safety & Fixer/Verifier crash recovery", () => {
  it("skips oversized or architectural tasks", () => {
    expect(assessIssueSafety(makeIssue({ effortMinutes: 120 })).safe).toBe(false);
    expect(assessIssueSafety(makeIssue({ tags: ["architecture"] })).safe).toBe(false);
    expect(assessIssueSafety(makeIssue({ effortMinutes: 15 })).safe).toBe(true);
    expect(buildBranchName("AY_101:fix")).toBe("nightshift/ay_101-fix");
  });

  it("resumes mid-issue without repeating completed Fixer steps and writes Morning Report", async () => {
    const root = await makeTempDir();
    const config = makeConfig(root);
    const store = new ShiftCheckpointStore(config.stateDir);
    const state = await store.createShift(config, "shift-resume-demo");
    const logger = new RunLogger(config.runsDir, state.shiftId);

    const issue = makeIssue();
    state.items.push({
      issue,
      currentStep: "tirion_patched",
      completedSteps: ["queued", "branched", "tirion_patched"],
      branchName: "nightshift/ay-101",
      tirionSummary: "Previous patch before crash",
      attempts: 1,
      updatedAt: new Date().toISOString(),
    });
    await store.save(state);

    const resumed = await store.resumeOrNull();
    expect(resumed).toBeDefined();

    const afterFixer = await runFixerForItem({
      config,
      state: resumed!.state,
      item: resumed!.state.items[0]!,
      store,
      logger,
    });
    // Attempts must remain 1 because tirion_patched was already checkpointed before crash
    expect(afterFixer.attempts).toBe(1);

    const afterVerifier = await runVerifierForItem({
      config,
      state: resumed!.state,
      item: afterFixer,
      store,
      logger,
    });
    expect(afterVerifier.currentStep).toBe("pr_opened");

    resumed!.state.status = "completed";
    resumed!.state.endedAt = new Date().toISOString();
    const report = await generateMorningReport({ config, state: resumed!.state, logger });

    expect(report.markdown).toContain("AY-101");
    expect(report.markdown).toContain("Crash recoveries survived:** 1");
    const htmlExists = await fs.readFile(report.htmlPath, "utf8");
    expect(htmlExists).toContain("SonarShift Morning Handover");
  });
});
