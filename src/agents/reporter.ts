import fs from "node:fs/promises";
import path from "node:path";
import type { RunLogger } from "../logging/runLogger.js";
import type { ShiftConfig, ShiftState } from "../types.js";

export interface MorningReportResult {
  readonly markdownPath: string;
  readonly htmlPath: string;
  readonly markdown: string;
  readonly webhookSent: boolean;
}

function formatDuration(startedAt: string, endedAt: string): string {
  const diffMs = Math.max(0, Date.parse(endedAt) - Date.parse(startedAt));
  const totalMinutes = Math.floor(diffMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${minutes}m`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Generates an honest, readable Morning Shift-Handover Report (Markdown + HTML dashboard)
 * and optionally dispatches a digest to Discord/Slack.
 */
export async function generateMorningReport(params: {
  readonly config: ShiftConfig;
  readonly state: ShiftState;
  readonly logger?: RunLogger;
  readonly fetchImpl?: typeof fetch;
}): Promise<MorningReportResult> {
  const { config, state, logger, fetchImpl = fetch } = params;
  const endedAt = state.endedAt ?? new Date().toISOString();
  const duration = formatDuration(state.startedAt, endedAt);

  const opened = state.items.filter((i) => i.currentStep === "pr_opened");
  const failed = state.items.filter((i) => i.currentStep === "failed");
  const skipped = state.items.filter((i) => i.currentStep === "skipped");
  const inProgress = state.items.filter(
    (i) => !["pr_opened", "failed", "skipped"].includes(i.currentStep),
  );

  const lines: string[] = [
    `# Good morning — SonarShift Handover Report (${state.shiftId})`,
    "",
    `Here is what happened while you were asleep on **${state.metadata.projectKey}** (${duration}):`,
    "",
    `- **Fixed & verified:** ${opened.length} issue(s) passed tests + SonarQube Quality Gate`,
    `- **Needs human attention (failed):** ${failed.length} issue(s)`,
    `- **Intentionally skipped:** ${skipped.length} issue(s)`,
    `- **Crash recoveries survived:** ${state.crashRecoveries.length}`,
  ];

  if (inProgress.length > 0) {
    lines.push(`- **Still in progress:** ${inProgress.length} issue(s)`);
  }

  lines.push("", "## Quality Gate Summary");
  if (state.qualityGateBefore || state.qualityGateAfter) {
    const beforeStatus = state.qualityGateBefore?.status ?? "N/A";
    const afterStatus = state.qualityGateAfter?.status ?? "N/A";
    lines.push(`- **Quality Gate Before:** \`${beforeStatus}\``);
    lines.push(`- **Quality Gate After:** \`${afterStatus}\``);
    if (state.qualityGateBefore?.conditions && state.qualityGateBefore.conditions.length > 0) {
      lines.push("  - Conditions (Before):");
      for (const c of state.qualityGateBefore.conditions) {
        lines.push(`    - \`${c.metricKey}\`: \`${c.status}\` (actual: \`${c.actualValue ?? "N/A"}\`, threshold: \`${c.errorThreshold ?? "N/A"}\`)`);
      }
    }
    if (state.qualityGateAfter?.conditions && state.qualityGateAfter.conditions.length > 0) {
      lines.push("  - Conditions (After):");
      for (const c of state.qualityGateAfter.conditions) {
        lines.push(`    - \`${c.metricKey}\`: \`${c.status}\` (actual: \`${c.actualValue ?? "N/A"}\`, threshold: \`${c.errorThreshold ?? "N/A"}\`)`);
      }
    }
  } else {
    lines.push("- Quality gate before/after snapshots were not recorded this shift.");
  }

  lines.push("", "## Pull Requests & Verified Branches");
  if (opened.length === 0) {
    lines.push("- None merged/opened this shift.");
  } else {
    for (const item of opened) {
      const link = item.prUrl ? `[PR #${item.prNumber ?? ""}](${item.prUrl})` : `branch \`${item.branchName}\``;
      lines.push(`- **${item.issue.key}** (\`${item.issue.rule}\`): ${item.issue.message} → ${link}`);
    }
  }

  lines.push("", "## Crash & Resume Timeline (Pull-the-Plug Resilience)");
  if (state.crashRecoveries.length === 0) {
    lines.push("- Clean uninterrupted shift (0 crashes).");
  } else {
    for (const rec of state.crashRecoveries) {
      const target = rec.resumedIssueKey
        ? `resumed \`${rec.resumedIssueKey}\` from step \`${rec.resumedFromStep}\``
        : "resumed shift";
      lines.push(
        `- **${rec.detectedAt}:** Previous process (PID ${rec.previousPid}) stopped → PID ${rec.currentPid} ${target} (preserved ${rec.completedIssuesPreserved} completed issues without repeating work).`,
      );
    }
  }

  lines.push("", "## What Went Wrong / Honest Admissions");
  if (failed.length === 0 && skipped.length === 0) {
    lines.push("- Everything queued ran cleanly without skips or failures.");
  } else {
    for (const item of failed) {
      lines.push(`- **FAILED ${item.issue.key}** (\`${item.issue.filePath}\`): ${item.failureReason ?? "Unknown failure"}`);
    }
    for (const item of skipped) {
      lines.push(`- **SKIPPED ${item.issue.key}** (\`${item.issue.filePath}\`): ${item.failureReason ?? "Filtered as unsafe"}`);
    }
  }

  const markdown = `${lines.join("\n")}\n`;
  const html = renderDashboardHtml(state, duration, opened.length, failed.length, skipped.length);

  await fs.mkdir(config.runsDir, { recursive: true });
  const markdownPath = path.join(config.runsDir, `${state.shiftId}-morning-report.md`);
  const htmlPath = path.join(config.runsDir, `${state.shiftId}-dashboard.html`);

  await Promise.all([
    fs.writeFile(markdownPath, markdown, "utf8"),
    fs.writeFile(htmlPath, html, "utf8"),
  ]);

  let webhookSent = false;
  const webhookUrl = config.discordWebhookUrl || config.slackWebhookUrl;
  if (webhookUrl && !config.dryRun) {
    const body = config.discordWebhookUrl
      ? { content: markdown.slice(0, 1900) }
      : { text: markdown.slice(0, 3500) };
    const res = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    webhookSent = res.ok;
  }

  if (logger) {
    await logger.info("reporter", `Morning report written to ${markdownPath} and ${htmlPath}`, {
      details: { webhookSent, opened: opened.length, failed: failed.length, skipped: skipped.length },
    });
  }

  return { markdownPath, htmlPath, markdown, webhookSent };
}

function renderDashboardHtml(
  state: ShiftState,
  duration: string,
  openedCount: number,
  failedCount: number,
  skippedCount: number,
): string {
  const rows = state.items
    .map((item) => {
      const badgeColor =
        item.currentStep === "pr_opened"
          ? "#16a34a"
          : item.currentStep === "failed"
            ? "#dc2626"
            : "#d97706";
      const detail = escapeHtml(item.prUrl || item.failureReason || item.tirionSummary || item.branchName);
      return `<tr>
        <td><code>${escapeHtml(item.issue.key)}</code></td>
        <td>${escapeHtml(item.issue.severity)} ${escapeHtml(item.issue.type)}</td>
        <td><code>${escapeHtml(item.issue.filePath)}</code></td>
        <td><span class="badge" style="background:${badgeColor}">${escapeHtml(item.currentStep)}</span></td>
        <td>${detail}</td>
      </tr>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>SonarShift Morning Report — ${escapeHtml(state.shiftId)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0b1020; color: #e2e8f0; margin: 0; padding: 32px; }
    .wrap { max-width: 1000px; margin: 0 auto; }
    h1 { margin: 0 0 8px; font-size: 28px; }
    .sub { color: #94a3b8; margin-bottom: 24px; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 16px; margin-bottom: 28px; }
    .card { background: #131c33; border: 1px solid #23304f; border-radius: 12px; padding: 16px; }
    .num { font-size: 28px; font-weight: 700; }
    .lbl { color: #94a3b8; font-size: 13px; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; background: #131c33; border-radius: 12px; overflow: hidden; }
    th, td { padding: 12px 14px; border-bottom: 1px solid #23304f; text-align: left; font-size: 14px; }
    th { color: #94a3b8; font-weight: 600; }
    .badge { color: #fff; padding: 3px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>SonarShift Morning Handover</h1>
    <div class="sub">Shift ${escapeHtml(state.shiftId)} &bull; Project ${escapeHtml(state.metadata.projectKey)} &bull; Duration ${escapeHtml(duration)}</div>
    <div class="grid">
      <div class="card"><div class="num">${openedCount}</div><div class="lbl">Verified &amp; PR Ready</div></div>
      <div class="card"><div class="num">${failedCount}</div><div class="lbl">Failed (Needs You)</div></div>
      <div class="card"><div class="num">${skippedCount}</div><div class="lbl">Skipped Safely</div></div>
      <div class="card"><div class="num">${state.crashRecoveries.length}</div><div class="lbl">Crash Recoveries</div></div>
    </div>
    <table>
      <thead><tr><th>Issue</th><th>Type</th><th>File</th><th>Status</th><th>Details</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
</body>
</html>`;
}
