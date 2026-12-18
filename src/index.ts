import { generateMorningReport } from "./agents/reporter.js";
import { loadConfig } from "./config.js";
import { runNightShift } from "./orchestrator.js";
import { ShiftCheckpointStore } from "./state/checkpoint.js";

function printUsage(): void {
  console.log(`SonarShift — Autonomous Night Shift Crew (Tirion + Future AGI Omega)

Usage:
  npm start              Start a new shift (or auto-resume an interrupted shift)
  npm run resume         Resume an interrupted shift from its last saved checkpoint
  npm start -- --once    Run one full Scout -> Fix -> Verify -> Report pass and exit
  npm run report         Regenerate the Morning Report from the latest checkpoint
  npm run status         Print current checkpoint status without mutating state
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args.find((arg) => !arg.startsWith("-")) ?? "start";
  const once = args.includes("--once");
  const dryRunFlag = args.includes("--dry-run");

  const config = loadConfig(process.cwd());
  const effectiveConfig = dryRunFlag ? { ...config, dryRun: true } : config;

  if (command === "help" || args.includes("--help") || args.includes("-h")) {
    printUsage();
    return;
  }

  if (command === "status") {
    const store = new ShiftCheckpointStore(effectiveConfig.stateDir);
    const state = await store.load();
    if (!state) {
      console.log("No shift state found in", effectiveConfig.stateDir);
      return;
    }
    console.log(JSON.stringify(state, null, 2));
    return;
  }

  if (command === "report") {
    const store = new ShiftCheckpointStore(effectiveConfig.stateDir);
    const state = await store.load();
    if (!state) {
      console.error("No shift state found to generate report from.");
      process.exitCode = 1;
      return;
    }
    const report = await generateMorningReport({ config: effectiveConfig, state });
    console.log(report.markdown);
    console.log(`Saved: ${report.markdownPath}`);
    console.log(`Dashboard: ${report.htmlPath}`);
    return;
  }

  const controller = new AbortController();
  const handleSignal = (sig: NodeJS.Signals) => {
    console.warn(`\nReceived ${sig}; checkpoint is safe on disk. Stopping gracefully...`);
    controller.abort();
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const isResume = command === "resume";
  const finalState = await runNightShift(effectiveConfig, {
    resume: isResume,
    once,
    signal: controller.signal,
  });

  console.log(
    `\nShift ${finalState.shiftId} [${finalState.status}] — ${finalState.items.length} item(s), ${finalState.crashRecoveries.length} crash recovery event(s).`,
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error("SonarShift fatal error:", message);
  process.exitCode = 1;
});
