import fs from "node:fs/promises";
import path from "node:path";
import type { ShiftLogEntry } from "../types.js";

/**
 * Append-only timestamped shift logger writing both machine-readable JSONL
 * and human-readable `.log` files into `runs/`.
 */
export class RunLogger {
  private readonly jsonlPath: string;
  private readonly textPath: string;
  private readonly shiftId: string;
  private initialized = false;

  constructor(runsDir: string, shiftId: string) {
    this.shiftId = shiftId;
    this.jsonlPath = path.join(runsDir, `${shiftId}.jsonl`);
    this.textPath = path.join(runsDir, `${shiftId}.log`);
  }

  private async ensureDir(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await fs.mkdir(path.dirname(this.jsonlPath), { recursive: true });
    this.initialized = true;
  }

  /**
   * Appends a single timestamped log entry to both `.jsonl` and `.log` files.
   */
  async log(
    agent: ShiftLogEntry["agent"],
    level: ShiftLogEntry["level"],
    message: string,
    extra?: {
      readonly issueKey?: string;
      readonly step?: string;
      readonly details?: Record<string, unknown>;
    },
  ): Promise<ShiftLogEntry> {
    await this.ensureDir();

    const entry: ShiftLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      agent,
      shiftId: this.shiftId,
      issueKey: extra?.issueKey,
      step: extra?.step,
      message,
      details: extra?.details,
    };

    const issueTag = entry.issueKey ? ` [${entry.issueKey}]` : "";
    const stepTag = entry.step ? ` (${entry.step})` : "";
    const line = `${entry.timestamp} [${entry.level.toUpperCase()}] [${entry.agent}]${issueTag}${stepTag} ${entry.message}\n`;

    await Promise.all([
      fs.appendFile(this.jsonlPath, `${JSON.stringify(entry)}\n`, "utf8"),
      fs.appendFile(this.textPath, line, "utf8"),
    ]);

    return entry;
  }

  info(
    agent: ShiftLogEntry["agent"],
    message: string,
    extra?: { issueKey?: string; step?: string; details?: Record<string, unknown> },
  ): Promise<ShiftLogEntry> {
    return this.log(agent, "info", message, extra);
  }

  warn(
    agent: ShiftLogEntry["agent"],
    message: string,
    extra?: { issueKey?: string; step?: string; details?: Record<string, unknown> },
  ): Promise<ShiftLogEntry> {
    return this.log(agent, "warn", message, extra);
  }

  error(
    agent: ShiftLogEntry["agent"],
    message: string,
    extra?: { issueKey?: string; step?: string; details?: Record<string, unknown> },
  ): Promise<ShiftLogEntry> {
    return this.log(agent, "error", message, extra);
  }

  getLogPaths(): { readonly jsonlPath: string; readonly textPath: string } {
    return { jsonlPath: this.jsonlPath, textPath: this.textPath };
  }
}

/**
 * Reads all JSONL log entries for a shift, ignoring malformed trailing lines after a crash.
 */
export async function readShiftLogEntries(
  runsDir: string,
  shiftId: string,
): Promise<ShiftLogEntry[]> {
  const jsonlPath = path.join(runsDir, `${shiftId}.jsonl`);
  try {
    const content = await fs.readFile(jsonlPath, "utf8");
    const entries: ShiftLogEntry[] = [];
    for (const rawLine of content.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        continue;
      }
      try {
        entries.push(JSON.parse(trimmed) as ShiftLogEntry);
      } catch {
        // Ignore an incomplete line flushed mid-crash.
      }
    }
    return entries;
  } catch {
    return [];
  }
}
