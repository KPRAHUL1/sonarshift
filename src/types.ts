export type IssueSeverity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";
export type IssueType = "BUG" | "VULNERABILITY" | "CODE_SMELL";

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: IssueSeverity;
  readonly type: IssueType;
  readonly component: string;
  readonly filePath: string;
  readonly line?: number;
  readonly message: string;
  readonly effortMinutes?: number;
  readonly tags: readonly string[];
}

export interface SonarQualityGateCondition {
  readonly metricKey: string;
  readonly status: "OK" | "WARN" | "ERROR";
  readonly actualValue?: string;
  readonly errorThreshold?: string;
}

export interface SonarQualityGateStatus {
  readonly status: "OK" | "WARN" | "ERROR" | "NONE";
  readonly conditions: readonly SonarQualityGateCondition[];
}

export type IssuePipelineStep =
  | "queued"
  | "branched"
  | "tirion_patched"
  | "tests_passed"
  | "sonar_passed"
  | "pr_opened"
  | "skipped"
  | "failed";

export interface IssueWorkItem {
  readonly issue: SonarIssue;
  currentStep: IssuePipelineStep;
  completedSteps: IssuePipelineStep[];
  branchName: string;
  prUrl?: string;
  prNumber?: number;
  tirionSummary?: string;
  failureReason?: string;
  attempts: number;
  updatedAt: string;
}

export interface CrashRecoveryEvent {
  readonly detectedAt: string;
  readonly previousPid: number;
  readonly currentPid: number;
  readonly resumedIssueKey?: string;
  readonly resumedFromStep?: IssuePipelineStep;
  readonly completedIssuesPreserved: number;
}

export interface ShiftState {
  readonly shiftId: string;
  status: "running" | "completed" | "failed";
  pid: number;
  readonly startedAt: string;
  updatedAt: string;
  endedAt?: string;
  lastHeartbeatAt: string;
  currentWorkflowRunId?: string;
  scoutCompleted: boolean;
  items: IssueWorkItem[];
  crashRecoveries: CrashRecoveryEvent[];
  qualityGateBefore?: SonarQualityGateStatus;
  qualityGateAfter?: SonarQualityGateStatus;
  readonly metadata: {
    readonly projectKey: string;
    readonly targetRepoPath: string;
    readonly dryRun: boolean;
  };
}

export interface ShiftConfig {
  readonly targetRepoPath: string;
  readonly targetBaseBranch: string;
  readonly targetTestCommand: string;
  readonly sonarHostUrl: string;
  readonly sonarToken: string;
  readonly sonarProjectKey: string;
  readonly sonarOrganization?: string;
  readonly githubToken?: string;
  readonly githubOwner?: string;
  readonly githubRepo?: string;
  readonly openaiApiKey?: string;
  readonly anthropicApiKey?: string;
  readonly omegaModel: string;
  readonly tirionBin: string;
  readonly tirionTimeoutMs: number;
  readonly shiftDurationHours: number;
  readonly pollIntervalMs: number;
  readonly maxIssuesPerShift: number;
  readonly dryRun: boolean;
  readonly discordWebhookUrl?: string;
  readonly slackWebhookUrl?: string;
  readonly stateDir: string;
  readonly runsDir: string;
}

export interface ShiftLogEntry {
  readonly timestamp: string;
  readonly level: "info" | "warn" | "error";
  readonly agent: "orchestrator" | "scout" | "fixer" | "verifier" | "reporter";
  readonly shiftId: string;
  readonly issueKey?: string;
  readonly step?: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}
