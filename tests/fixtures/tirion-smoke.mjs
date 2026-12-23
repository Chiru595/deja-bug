import assert from 'node:assert/strict';
import console from 'node:console';
import { join } from 'node:path';
import { Budget } from '../../dist/budget/budget.js';
import { createTirionWorker } from '../../dist/workers/tirion.js';
import { scratchWorktree } from './linked-worktree.mjs';

await scratchWorktree(async (root, temp) => {
  const budget = Budget.open(join(temp, 'budget.lock'));
  try {
    const result = await createTirionWorker(budget)({
      worktree: root, agent: 'prover', bugId: 'smoke', allowedFiles: [],
      prompt: 'Reply with exactly DEJA_SMOKE_OK. Do not use tools or write any files.',
    });
    const totals = budget.summary();
    console.log(JSON.stringify({ status: result.status, exitCode: result.exitCode, changedFiles: result.changedFiles, ...totals }));
    assert.equal(result.status, 'succeeded', result.reason);
    assert.match(result.finalText ?? '', /DEJA_SMOKE_OK/);
    assert.deepEqual(result.changedFiles, []);
    assert.equal(totals.reservedMicros, 0);
    assert.ok(totals.spentMicros > 0 && totals.spentMicros < 2_000_000, 'expected measured usage below the reservation');
  } finally {
    budget.close();
  }
});
