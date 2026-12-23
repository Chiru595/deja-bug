import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dockerProofAdapter } from '../../dist/proof/docker.js';
import { scratchWorktree } from './linked-worktree.mjs';

await scratchWorktree(async (root) => {
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'tests', 'test_guard.py'), [
    'from deja_probe import setup, proof',
    'def build(condition):',
    '    if condition == "setup-error":',
    '        raise RuntimeError("fixture setup failed")',
    '    return 0 if condition else 42',
    'def test_guard():',
    '    proof(setup(build), 42)  # PROOF',
    '',
  ].join('\n'));
  const adapter = await dockerProofAdapter(root);
  const node = 'tests/test_guard.py::test_guard';
  const mismatch = await adapter.case(node, true);
  assert.equal(mismatch.kind, 'proof');
  assert.equal(mismatch.line, 7);
  assert.equal(mismatch.observed, 0);
  const control = await adapter.case(node, false);
  assert.equal(control.kind, 'pass');
  assert.equal(control.setup, mismatch.setup);
  assert.deepEqual(await adapter.case(node, 'setup-error'), { kind: 'setup' });
  console.log('Docker smoke passed: marked mismatch, passing control, and distinct SETUP failure.');
});
