import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fakeWorker } from '../../dist/workflow/fake-workers.js';
import { resumeFakeWorkflow, runFakeWorkflow } from '../../dist/workflow/omega.js';

const [, , directory, mode] = process.argv;
const options = {
  ledgerPath: join(directory, 'night.lock'),
  checkpointPath: join(directory, 'checkpoint.json'),
  worker: async (request) => {
    appendFileSync(join(directory, 'invocations.jsonl'), `${JSON.stringify(request.stage)}\n`);
    if (mode === 'start' && request.stage === 'fix') {
      process.on('message', () => {});
      process.send({ event: 'fix-started', reservation: request.reservation?.id });
      await new Promise(() => {});
    }
    return fakeWorker(request);
  },
};
const result = mode === 'start'
  ? await runFakeWorkflow(options, { runId: 'crash-fixture', suspectId: 'fake-regression', sourceIds: ['fake-commit'] })
  : await resumeFakeWorkflow(options);
process.send({ event: 'result', result });
if (result.status !== 'succeeded') process.exitCode = 1;
