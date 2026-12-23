# Déjà Bug

**Checks your code against what your team promised, what it usually does, and what it already fixed.**

> **Status: being built** for the WeMakeDevs Night Shift hackathon (17 to 23 December 2026).
> There are no results yet. This page will show only numbers from real runs.

## The idea

| Detector | The clue | Needs past bugs? |
|---|---|---|
| **Promise** | A merged PR says it does something. Does it? | No |
| **Odd One Out** | Most places follow a rule and one doesn't | No |
| **Repeat** | A mistake was fixed once. Where else is it? | One past fix |

A suspect counts as a bug only when a new test fails three times out of three for the predicted
reason, and a matching control test passes.

## How it is being built
- **[Tirion](https://www.tirioncode.com)** writes the code of this project and every fix.
- **[Omega](https://github.com/future-agi/omega)** runs the agents, saves progress and recovers after a crash.
- **SonarQube Cloud** must pass before a fix is merged.

The first target is a fork of [Mealie](https://github.com/mealie-recipes/mealie), an open-source recipe app.

## Developer setup

Use Node.js 22.18 or later and npm. From the repository root:

```text
npm ci
npm run lint
npm run typecheck
npm run coverage
npm run build
npm run deja -- doctor
```

`npm run test` runs the tests without coverage. `npm run coverage` also writes
`coverage/lcov.info`. To use `deja` directly, make the binary available with
`npm link` after building. `deja run` works through the night queue for six
hours, and `deja run --minutes 10` runs the isolated ten-minute trial with a
$5 admission limit. `deja run --once` still starts the bounded Repeat pilot.
`deja resume` continues the interrupted run (`deja resume --trial` selects only
the trial); `deja report` reads the night
ledger and `deja report --trial` reads the separate trial ledger. Logs and
reports are in `runs/night-shift.*` and `runs/night-trial.*`. To leave the
configured checkout untouched, set `DEJA_OWNED_FORK` to the name of a checkout
under `worktrees/`. It must have the same configured fork as its origin. Use
the same setting when resuming. Set `DEJA_TRIAL_NO_MERGE=1` before the trial
if the trial should publish and scan its PRs but leave them open. That setting
is retained in the trial ledger on resume. Set `DEJA_TRIAL_ID` to an unused
lowercase label for a fresh, separate trial ledger without replacing an earlier
trial. Use the same label for `deja resume --trial` and `deja report --trial`.
Fresh trials alternate Odd One Out and Promise before Repeat; the six-hour order is unchanged.

For `deja doctor`, copy `.env.example` to `.env` and fill in the values, install
Git, GitHub CLI and Tirion, start a Linux Docker daemon, and set `target.path` in
`deja.config.json` if the Mealie checkout is not at `../mealie`. Process environment
values take precedence over `.env`. Doctor exits with status `1` if any local check
fails and does not print secret values. It does not validate remote credentials or
permissions, run a scanner, or make AI calls. Before an actual run, verify GitHub,
OpenAI, and both SonarQube Cloud projects separately.

### Local budget ledger

The ledger and budget are library modules; they do not start agents. Give all
processes for the same night the same on-disk ledger path, such as
`runs/night-budget.lock`. This SQLite file also holds the exclusive writer lock.
The lock compares both PID and process start time so a reused PID does not block
recovery. Keep the file across restarts. A reservation without a settlement is charged at $2
when the ledger is reopened. An independent reader can inspect entries while the
writer is running. Node 22 may print an experimental warning for `node:sqlite`.

A denied reservation returns immediately so callers can drop an over-budget bug
or do free work when the run is capped or paused. A granted reservation includes
the model, request and input limits, and deadline that a
future worker must enforce before and during a provider call. Budget accounting
uses actual reported cost. Calls above $2 get a ledger warning, and a call above
$6 stops paid work for the night. For a bug, the $3 threshold uses settled cost
only. A Scout call can cover at most three past fixes or PRs.

### Fake-worker workflow

`src/workflow/omega.ts` exports `runFakeWorkflow` and `resumeFakeWorkflow` for a
single synthetic suspect. Keep the ledger and checkpoint paths between processes.
Omega checkpoints are written to a sibling temporary file and renamed into place;
the ledger commits each completed step receipt together with its budget settlement.
The fake workers do not contact providers, edit the target, run a real quality gate,
or merge a PR. The SIGKILL integration test is in `tests/workflow-crash.test.ts`.

### Docker proof checks

The proof adapter uses the local `dejabug-feasibility` image without pulling and
runs tests with networking off and a read-only mount of the linked target worktree.
The reference Dockerfile under `adapters/python-pytest/` uses the target checkout
as its build context. After building the TypeScript project, run the optional
adapter smoke test with `node tests/fixtures/docker-proof.mjs`.

A guard is a single `tests/...py::test_name` node. Import `setup` and `proof` from
`deja_probe`, then use `proof(setup(build), expected)  # PROOF`, with `build`
receiving the selected condition. The runner records the predicted value and
test hash before running, then checks both conditions before and after the fix.
A setup failure, wrong assertion line, or missing measurement is not proof.

### Functional Repeat pilot

Run `npm run deja -- run --once` after building. Repeat considers only the
calculations in `calculation-functions.json` that are also in the owner-approved
`reviewed-functions.json`. Scout tools see pinned function definitions and at most
three reviewed historical fixes per batch. They do not read arbitrary files.

Prove embeds ordinary JSON inputs and the expected result in a fixed pytest
fixture; no agent writes tests. Docker runs offline with a read-only checkout.
During the calculation call the fixture denies file opens, sockets, process
launches and dynamic code via Python audit hooks. Before any patched code is run,
a separate Python AST check rejects changes outside the named function body and
rejects imports and new calls outside a conservative set of calculation operations.
The portable guard stays in the detached worktree.

Live runs require `OPENAI_API_KEY` in `.env`, Python on `PATH` for AST inspection,
the configured fork checkout, and the local proof image. The calculation ledger
allows at most two starts and reserves within an $8 total ceiling. Progress includes time and ledger charges. Usage that
cannot be measured is charged conservatively, not reported as measured spend.
Evidence is local under `evidence/`; this command does not run SonarQube, push
target changes, or merge. Keep `runs/repeat-calculation.lock` and its matching Omega
checkpoint to resume. Completed stages come from ledger receipts; an interrupted
stage restarts in a fresh detached worktree, leaving the old checkout untouched.
The fake-backed CLI tests kill the process during both Prove and Fix. A declined
worker skips that candidate or batch without triggering the failure cooldown.
The pilot advances through ranked candidates and reviewed batches until a fix
is verified, no eligible work remains, or paid work is blocked.

### Tirion worker

The Tirion worker reserves budget before invoking Omega's command runner. It
checks the linked Git worktree before and after each call, including untracked
files. The Prover gets an explicit allowlist of Python tests; the Fixer gets an
explicit allowlist under `mealie/`. On exit 75, restore the pre-call worktree state
before retrying. The worker does not automatically retry, reset, or commit changes.

`node tests/fixtures/tirion-smoke.mjs` is an opt-in **paid** check using the saved
`openai` Tirion profile. The regular test suite uses fake launches.

### SonarQube Cloud

Disable automatic analysis for the project and generate coverage before scanning.
Run the SonarScanner CLI from the repository root with `SONAR_TOKEN` in its process
environment and `sonar.host.url`, `sonar.organization`, and `sonar.projectKey` set
to the Cloud instance, organization, and **this repo's** project key. For example,
with the variables already set in PowerShell:

```powershell
sonar-scanner '-Dsonar.host.url=https://sonarcloud.io' "-Dsonar.organization=$env:SONAR_ORGANIZATION" "-Dsonar.projectKey=$env:SONAR_PROJECT_KEY"
```

The scanner reads `coverage/lcov.info` and waits for the quality gate using
`sonar-project.properties`. It does not load `.env` automatically.

## Other AI tools used
Tirion is the main tool and writes the project code. Claude and Claude Code were used for research,
planning, feasibility checks and the first setup documents. Details: [docs/BUILT_WITH.md](docs/BUILT_WITH.md).

## Licence
[Apache-2.0](LICENSE)
