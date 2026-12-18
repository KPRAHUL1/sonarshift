# SonarShift — Autonomous Tech-Debt & Quality-Gate Night Crew

> Built with **Tirion** (Sonar's coding agent) and running on **Omega** (Future AGI's durable multi-agent framework).

SonarShift wakes up overnight, queries **SonarQube Cloud** for open issues, delegates scoped fixes to **Tirion (`tirion --prompt`)** on isolated git branches, verifies local tests and the **SonarQube Quality Gate** before opening any pull request, and leaves you an honest **Morning Shift-Handover Report** (Markdown + HTML dashboard + optional Discord/Slack digest).

---

## Agent Team & Omega Architecture

SonarShift runs as a multi-step Omega workflow (`createOmega`, `defineWorkflow`, `FileWorkflowRunStore`, `FileMemoryStore`) mapped to Omega's durable cookbook recipes:

1. **Scout Agent (`src/agents/scout.ts`)** — Polls SonarQube Cloud (`/api/issues/search`), prioritizes safe tasks, and checks Omega `FileMemoryStore` so previously failed issues are not retried blindly.
2. **Fixer Supervisor Agent (`src/agents/fixer.ts`)** — Checks out `nightshift/<issue-key>` and supervises headless **`tirion --prompt`** with timeout enforcement.
3. **Verifier / Gatekeeper Agent (`src/agents/verifier.ts`)** — Runs the target repository's test suite and queries SonarQube Quality Gate status (`/api/qualitygates/project_status`). **No PR is opened unless both tests and the Quality Gate pass.**
4. **Morning Handover Agent (`src/agents/reporter.ts`)** — Generates `runs/<shift-id>-morning-report.md` and `runs/<shift-id>-dashboard.html`, including crash-recovery timestamps and honest failures/skips.

---

## Prerequisites

- **Node.js `22.18+`**
- **Tirion** desktop/CLI installed and configured with your model provider (`tirion --version`)
- **Omega CLI** (`npm i -g @future-agi/omega` + `omega setup`)
- A **SonarQube Cloud** project token & public GitHub repo

---

## Quick Start

```powershell
# 1. Install dependencies
npm install

# 2. Configure environment
copy .env.example .env
# Edit .env with TARGET_REPO_PATH, SONAR_TOKEN, SONAR_PROJECT_KEY, GITHUB_TOKEN, etc.

# 3. Build & run unit tests
npm run build
npm test

# 4. Run a single verification pass (dry run or live)
npm start -- --once --dry-run

# 5. Start the full 6-hour unattended night shift
npm start
```

---

## Pull-the-Plug Crash Recovery Test

1. Start a shift (`npm start`).
2. Wait until logs in `runs/` show an issue mid-pipeline (e.g., after `branched` or `tirion_patched`), then **kill the process** (`Ctrl+C`, `taskkill /F`, or close the terminal).
3. Restart with:
   ```powershell
   npm run resume
   ```
4. SonarShift detects `.nightshift/shift-state.json` and `.nightshift/omega-workflows.json`, records the crash-recovery event for the Morning Report, skips already-completed issues and completed steps, and continues from the exact step where it stopped.

---

## Outputs

- **Timestamped Run Logs:** `runs/<shift-id>.log` and `runs/<shift-id>.jsonl`
- **Morning Report:** `runs/<shift-id>-morning-report.md` & `runs/<shift-id>-dashboard.html`
- **Durable Checkpoints:** `.nightshift/shift-state.json`, `.nightshift/omega-workflows.json`, `.nightshift/omega-memory.json`
