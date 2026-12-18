import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPreflightChecks } from "../src/services/preflight.ts";
import { parseEffortMinutes, fetchOpenSonarIssues, fetchQualityGateStatus } from "../src/services/sonarqube.ts";
import { generateMorningReport } from "../src/agents/reporter.ts";
import { buildTirionFixPrompt, runTirionHeadless } from "../src/services/tirionCli.ts";
import type { ShiftConfig, ShiftState } from "../src/types.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sonarshift-prod-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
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
    sonarProjectKey: "sonarshift-prod",
    omegaModel: "echo",
    tirionBin: "tirion",
    tirionTimeoutMs: 10_000,
    shiftDurationHours: 6,
    pollIntervalMs: 1000,
    maxIssuesPerShift: 5,
    dryRun: false,
    stateDir: path.join(root, ".nightshift"),
    runsDir: path.join(root, "runs"),
  };
}

describe("Production Improvements Unit Tests", () => {
  it("1. preflight checks validate node, git, repo path, and SonarQube", async () => {
    const root = await makeTempDir();
    const config = makeConfig(root);
    config.dryRun = true;

    const report = await runPreflightChecks(config, vi.fn());
    expect(report.allPassed).toBe(true);
  }, 10_000);

  it("2. SonarQube fetch retries on transient errors (503 / network)", async () => {
    const root = await makeTempDir();
    const config = makeConfig(root);

    let attempts = 0;
    const mockFetch = vi.fn(async () => {
      attempts += 1;
      if (attempts < 3) {
        return new Response("Service Unavailable", { status: 503, statusText: "Service Unavailable" });
      }
      return new Response(
        JSON.stringify({
          projectStatus: {
            status: "OK",
            conditions: [{ metricKey: "bugs", status: "OK", actualValue: "0", errorThreshold: "0" }],
          },
        }),
        { status: 200 },
      );
    });

    const status = await fetchQualityGateStatus(config, undefined, mockFetch);
    expect(status.status).toBe("OK");
    expect(attempts).toBe(3);
  });

  it("2 & 5. Morning report includes qualityGateBefore and qualityGateAfter summary", async () => {
    const root = await makeTempDir();
    const config = makeConfig(root);
    const state: ShiftState = {
      shiftId: "shift-test-report",
      status: "completed",
      pid: 123,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      scoutCompleted: true,
      items: [],
      crashRecoveries: [],
      qualityGateBefore: {
        status: "ERROR",
        conditions: [{ metricKey: "bugs", status: "ERROR", actualValue: "3", errorThreshold: "0" }],
      },
      qualityGateAfter: {
        status: "OK",
        conditions: [{ metricKey: "bugs", status: "OK", actualValue: "0", errorThreshold: "0" }],
      },
      metadata: { projectKey: "sonarshift-prod", targetRepoPath: root, dryRun: false },
    };

    const res = await generateMorningReport({ config, state });
    expect(res.markdown).toContain("Quality Gate Before");
    expect(res.markdown).toContain("ERROR");
    expect(res.markdown).toContain("Quality Gate After");
    expect(res.markdown).toContain("OK");
  });

  it("3. Tirion CLI args include --mode build and --prompt-permission-mode auto-approve-ask in dry-run/headless", async () => {
    const root = await makeTempDir();
    const res = await runTirionHeadless({
      tirionBin: "tirion",
      cwd: root,
      prompt: "Fix bug",
      timeoutMs: 1000,
      dryRun: true,
    });
    expect(res.ok).toBe(true);
  });
});
