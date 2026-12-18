import type {
  IssueSeverity,
  IssueType,
  ShiftConfig,
  SonarIssue,
  SonarQualityGateCondition,
  SonarQualityGateStatus,
} from "../types.js";

interface RawSonarIssue {
  key: string;
  rule: string;
  severity?: string;
  type?: string;
  component: string;
  line?: number;
  message: string;
  effort?: string;
  tags?: string[];
}

interface RawSonarIssuesResponse {
  issues?: RawSonarIssue[];
}

interface RawSonarQualityGateResponse {
  projectStatus?: {
    status?: string;
    conditions?: Array<{
      metricKey: string;
      status: string;
      actualValue?: string;
      errorThreshold?: string;
    }>;
  };
}

/**
 * Parses SonarQube effort strings like `"15min"` or `"1h 30min"` into total minutes.
 */
export function parseEffortMinutes(effort: string | undefined): number | undefined {
  if (!effort) {
    return undefined;
  }
  let total = 0;
  let i = 0;
  const len = effort.length;

  while (i < len) {
    // Skip whitespace or non-digit chars
    while (i < len && (effort.charCodeAt(i) < 48 || effort.charCodeAt(i) > 57)) {
      i++;
    }
    if (i >= len) break;

    // Parse number
    let num = 0;
    while (i < len && effort.charCodeAt(i) >= 48 && effort.charCodeAt(i) <= 57) {
      num = num * 10 + (effort.charCodeAt(i) - 48);
      i++;
    }

    // Check unit following number
    // Skip optional spaces
    while (i < len && effort.charCodeAt(i) === 32) {
      i++;
    }
    if (i < len && effort.charCodeAt(i) === 104) {
      // 'h'
      total += num * 60;
      i++;
    } else if (i + 2 < len && effort.charCodeAt(i) === 109 && effort.charCodeAt(i + 1) === 105 && effort.charCodeAt(i + 2) === 110) {
      // 'min'
      total += num;
      i += 3;
    } else {
      // default or unrecognized unit, just add num or ignore? Usually h or min.
      total += num;
    }
  }

  return total > 0 ? total : undefined;
}

function normalizeFilePath(component: string): string {
  const colonIdx = component.indexOf(":");
  return colonIdx >= 0 ? component.slice(colonIdx + 1) : component;
}

function buildAuthHeaders(token: string): Record<string, string> {
  if (!token) {
    return { Accept: "application/json" };
  }
  const encoded = Buffer.from(`${token}:`).toString("base64");
  return {
    Accept: "application/json",
    Authorization: `Basic ${encoded}`,
  };
}

async function fetchWithRetry(
  url: URL,
  token: string,
  fetchImpl: typeof fetch,
  maxAttempts = 3,
  initialDelayMs = 1000,
): Promise<Response> {
  let attempt = 1;
  let delay = initialDelayMs;

  while (true) {
    try {
      const response = await fetchImpl(url, {
        headers: buildAuthHeaders(token),
      });

      // Transient server errors (5xx) or rate limits (429) -> retry with exponential backoff
      if ((response.status >= 500 && response.status <= 599) || response.status === 429) {
        if (attempt < maxAttempts) {
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay *= 2;
          continue;
        }
      }
      return response;
    } catch (err) {
      // Network errors (DNS, timeout, ECONNRESET) -> retry with exponential backoff
      if (attempt < maxAttempts) {
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay *= 2;
        continue;
      }
      throw err;
    }
  }
}

/**
 * Fetches unresolved issues from SonarQube / SonarQube Cloud for the configured project.
 */
export async function fetchOpenSonarIssues(
  config: Pick<ShiftConfig, "sonarHostUrl" | "sonarToken" | "sonarProjectKey" | "sonarOrganization">,
  fetchImpl: typeof fetch = fetch,
): Promise<SonarIssue[]> {
  const url = new URL(`${config.sonarHostUrl}/api/issues/search`);
  url.searchParams.set("componentKeys", config.sonarProjectKey);
  url.searchParams.set("resolved", "false");
  url.searchParams.set("ps", "100");
  if (config.sonarOrganization) {
    url.searchParams.set("organization", config.sonarOrganization);
  }

  const response = await fetchWithRetry(url, config.sonarToken, fetchImpl);

  if (!response.ok) {
    throw new Error(`SonarQube issues request failed (${response.status} ${response.statusText})`);
  }

  const payload = (await response.json()) as RawSonarIssuesResponse;
  return (payload.issues ?? []).map((raw) => ({
    key: raw.key,
    rule: raw.rule,
    severity: (raw.severity as IssueSeverity | undefined) ?? "MAJOR",
    type: (raw.type as IssueType | undefined) ?? "CODE_SMELL",
    component: raw.component,
    filePath: normalizeFilePath(raw.component),
    line: raw.line,
    message: raw.message,
    effortMinutes: parseEffortMinutes(raw.effort),
    tags: raw.tags ?? [],
  }));
}

/**
 * Checks the SonarQube Quality Gate status for a project (optionally scoped to a branch).
 */
export async function fetchQualityGateStatus(
  config: Pick<ShiftConfig, "sonarHostUrl" | "sonarToken" | "sonarProjectKey">,
  branch?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SonarQualityGateStatus> {
  const url = new URL(`${config.sonarHostUrl}/api/qualitygates/project_status`);
  url.searchParams.set("projectKey", config.sonarProjectKey);
  if (branch) {
    url.searchParams.set("branch", branch);
  }

  const response = await fetchWithRetry(url, config.sonarToken, fetchImpl);

  if (!response.ok) {
    throw new Error(`SonarQube quality gate request failed (${response.status} ${response.statusText})`);
  }

  const payload = (await response.json()) as RawSonarQualityGateResponse;
  const status = (payload.projectStatus?.status as SonarQualityGateStatus["status"] | undefined) ?? "NONE";
  const conditions: SonarQualityGateCondition[] = (payload.projectStatus?.conditions ?? []).map((cond) => ({
    metricKey: cond.metricKey,
    status: (cond.status as SonarQualityGateCondition["status"]) ?? "OK",
    actualValue: cond.actualValue,
    errorThreshold: cond.errorThreshold,
  }));

  return { status, conditions };
}
