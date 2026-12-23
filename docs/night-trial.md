# Ten-minute night trial — 2026-12-23

The isolated `$5` trial used the `Chiru595/mealie:dejabug-night` head `210623eec28c25e32cde9381ddffc55d18bc6281`. All 29 reviewed functions were available. PR publication was scoped to that fork and base; merging was disabled for the trial.

The trial reached its original ten-minute wall-clock deadline (09:49:18–09:59:19 UTC). It did not run uninterrupted. The first launch failed Docker preflight because the sandbox could not access the local engine; it made no model calls. After engine access was verified, the restarted trial recorded 36 Git checkout failures caused by long Windows paths. It was stopped, the generated worktree paths were shortened, and `deja resume --trial` continued the same ledger and deadline. Finished failures were retained, not replayed.

| Question | No suspect | Needs review; no test | Failed |
| --- | ---: | ---: | ---: |
| Repeat | 12 | 0 | 17 |
| Promise | 6 | 4 | 19 |
| Odd One Out | 2 | 12 | 1 |
| **Total** | **20** | **16** | **37** |

- **73/261 items finished.** Round 2, the queue-exhaustion path, and the free-work phase were not reached. The deadline, not the budget, ended the run.
- **No functional suspects were admitted.** Twelve candidates were screened out before testing. No guard or fix was produced, and no PR was opened, scanned, or merged. This trial did not validate live fork publication or the live Mealie SonarQube gate.
- **$2.194537 settled across 21 Scout calls:** $0.194537 metered plus one conservative $2 charge for a Scout failure at the deadline that returned no usable cost. That item reported `Agent failed or returned invalid JSON`.

Local source of record: `runs/night-trial.lock`, `runs/night-trial.log`, and `runs/night-trial.report.md`. These files are separate from the six-hour run and are not committed.
