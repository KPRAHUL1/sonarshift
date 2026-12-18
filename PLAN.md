# SonarShift — Night Shift Hackathon Blueprint

**Goal:** An autonomous 4-agent Omega crew that wakes up overnight, pulls open issues from **SonarQube Cloud**, delegates safe fixes to **Tirion (`tirion --prompt`)**, verifies tests + SonarQube Quality Gate before opening any PR, survives mid-run crashes without repeating completed steps, and delivers an honest Morning Shift-Handover Report.

---

## 1. Hackathon Compliance Checklist
- [ ] **Node.js `22.18+`** installed locally
- [ ] **Built with Tirion** (plan & generate code with Tirion; commit cleanly as you go)
- [ ] **Public GitHub repo** with open-source license (`MIT`), `README.md`, `.env.example`, and zero secrets
- [ ] **SonarQube Cloud** connected to the public repo; Quality Gate passing on `main` (without modifying/weakening the gate)
- [ ] **Omega packages only from `@future-agi/*`**: `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` (never `@omega/*`)
- [ ] **6+ hour unattended run** with timestamped step logs saved under `runs/`
- [ ] **Pull-the-plug test** passes (kill mid-step, restart, resumes from last checkpoint with zero repeated completed steps)
- [ ] **Demo video ≤ 3 min** (Tirion building + agents running + pull-the-plug recovery + Morning Report)
- [ ] **Bonus entries:** Star `future-agi/omega` on GitHub + post on X & LinkedIn tagging Sonar, Future AGI, WeMakeDevs + submit feedback form

---

## 2. Architecture (Omega Cookbook Recipes Mapped)

Reference `github.com/future-agi/omega` cookbook patterns:
- `examples/cookbook/39-crash-safe-workflow` — Durable disk checkpoints after each step (`defineWorkflow` / `AgentWorkflowRunner` or disk state store)
- `examples/cookbook/41-nightly-scheduled-agent` — Scheduled overnight execution + `lastRunAt` idempotency
- `examples/cookbook/45-triage-handoff-desk` — Triage routing + hop limits + approval gates
- `examples/cookbook/46-planner-solver-verifier-team` — Sequential Planner → Solver → Verifier pipeline (`defineTeam`)
- `examples/cookbook/52-supervise-cli-subagents` — Supervising external CLI coding agent (`tirion --prompt`) safely

### The 4 Agents
1. **Scout / Triage Agent (Planner)**
   - Calls SonarQube Cloud REST API (`GET /api/issues/search`) for open `BUG`, `CODE_SMELL`, and `VULNERABILITY` issues on the configured target repo/project.
   - Filters out risky/ambiguous issues (e.g., high-effort architectural rewrites) and writes a durable work queue to `.nightshift/state.json` (plus Omega memory).
2. **Patch Supervisor Agent (Solver)**
   - Picks the next incomplete issue from `.nightshift/state.json`.
   - Creates/checks out an isolated branch `nightshift/<issue-key>`.
   - Runs **Tirion in headless mode** (`tirion --prompt "..."`) as a supervised CLI subagent to fix the issue and add/update unit tests.
   - Checkpoints every sub-step (`queued` → `branched` → `tirion_patched` → `tests_passed` → `sonar_passed` → `pr_opened` / `skipped`) to disk immediately.
3. **Gatekeeper Agent (Verifier)**
   - Runs the target repo's linter/test suite locally.
   - Triggers/polls SonarQube Cloud analysis (`GET /api/qualitygates/project_status`) for the branch/PR.
   - **Hard Gate Rule:** Opens a GitHub PR *only* if local tests pass **and** SonarQube Quality Gate is `OK` (passing). Otherwise logs the failure, records the issue as `needs_human`, and moves to the next queued item.
4. **Morning Handover Agent (Reporter)**
   - Runs at shift end (or on demand) to generate:
     - `runs/<shift-id>-morning-report.md`
     - `runs/<shift-id>-dashboard.html` (clean one-page visual summary)
     - Optional Discord / Slack webhook digest
   - Reports wins, PR links, **crash/resume timestamps**, and **honest failures/skipped items**.

---

## 3. Crash-Safe Persistence & Logging
- **Checkpoint Store (`.nightshift/state.json` + `@future-agi/omega-memory`):**
  - Stores `shiftId`, `startedAt`, `crashCount`, `resumeHistory[]`, and per-issue `status` + `lastCompletedStep`.
  - On startup, detects any incomplete shift and resumes from `lastCompletedStep + 1` — never re-running finished steps or recreating already-opened branches/PRs.
- **Timestamped Run Logs (`runs/shift-YYYYMMDD-HHmmss.jsonl` & `.log`):**
  - Appends ISO-8601 timestamped events for every agent transition, Tirion invocation, test run, SonarQube check, and crash/resume event.

---

## 4. Planned Project Layout
```text
d:\nightshift\
├── package.json
├── tsconfig.json
├── .env.example
├── .gitignore
├── LICENSE                  # MIT
├── README.md
├── PLAN.md
├── sonar-project.properties # SonarQube Cloud config for this repo too
├── src/
│   ├── index.ts             # CLI entry: start | resume | schedule | report
│   ├── config.ts            # Env validation (SonarQube, GitHub, target repo, shift duration)
│   ├── state/
│   │   └── checkpoint.ts    # Atomic disk checkpointing + crash recovery detection
│   ├── logging/
│   │   └── runLogger.ts     # Timestamped append-only logger to runs/
│   ├── agents/
│   │   ├── scout.ts         # SonarQube issue fetcher & safe-task filter
│   │   ├── fixer.ts         # Supervised `tirion --prompt` runner on isolated git branch
│   │   ├── verifier.ts      # Test runner + SonarQube Quality Gate enforcer + PR opener
│   │   └── reporter.ts      # Honest Morning Report (MD + HTML + optional webhook)
│   └── services/
│       ├── sonarqube.ts     # SonarQube Cloud REST client
│       ├── github.ts        # Git/GitHub PR client
│       └── tirionCli.ts     # Timeout-guarded headless Tirion wrapper
├── tests/                   # Unit & crash-recovery tests (kept green for SonarQube)
└── runs/                    # Timestamped overnight execution logs & morning reports
```
