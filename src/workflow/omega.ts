import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { AgentWorkflowRunner, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from '@future-agi/omega-core';
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from '@future-agi/omega-core';
import { Budget } from '../budget/budget.js';
import { AI_POLICY } from '../budget/policy.js';
import { Ledger } from '../ledger/ledger.js';
import { readCheckpoint, saveCheckpoint } from './checkpoints.js';
import { fakeWorker, stages } from './fake-workers.js';
import type { FakeWorker, WorkflowInput } from './fake-workers.js';
import { createStageRunner } from './stage-runner.js';

export interface WorkflowOptions {
  ledgerPath: string;
  checkpointPath: string;
  worker?: FakeWorker;
}

type Launch = { mode: 'start'; input: WorkflowInput } | { mode: 'resume' };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseInput(value: unknown): WorkflowInput {
  if (!isObject(value)) throw new Error('Invalid fake workflow input.');
  const { runId, suspectId, sourceIds } = value;
  if (typeof runId !== 'string' || runId.trim() === '' || typeof suspectId !== 'string' || suspectId.trim() === '' ||
      !Array.isArray(sourceIds) || sourceIds.length < 1 || sourceIds.length > AI_POLICY.maxScoutItems ||
      !sourceIds.every((source: unknown): source is string => typeof source === 'string' && source.trim() !== '')) {
    throw new Error('Expected a run ID, suspect ID, and one to three source IDs.');
  }
  return { runId, suspectId, sourceIds };
}

function load(path: string): AgentWorkflowCheckpoint {
  const saved = readCheckpoint(path);
  if (!isObject(saved) || saved.version !== 1 || !isObject(saved.checkpoint) || !isObject(saved.checkpoint.state)) {
    throw new Error('Invalid fake workflow checkpoint.');
  }
  // Omega validates checkpoint/graph compatibility when resuming.
  return saved.checkpoint as unknown as AgentWorkflowCheckpoint;
}

export function runFakeWorkflow(options: WorkflowOptions, input: WorkflowInput) {
  return execute(options, { mode: 'start', input });
}

export function resumeFakeWorkflow(options: WorkflowOptions) {
  return execute(options, { mode: 'resume' });
}

async function execute({ ledgerPath, checkpointPath, worker = fakeWorker }: WorkflowOptions, launch: Launch) {
  const identity = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  if ([checkpointPath, `${checkpointPath}.tmp`].some((path) => identity(path) === identity(ledgerPath))) {
    throw new Error('The checkpoint and ledger need separate paths.');
  }
  const ledger = Ledger.open(ledgerPath);
  // Check the run/ledger binding before recovering any reservations from it.
  let ownsLedger = true;
  try {
    if (launch.mode === 'start' && existsSync(checkpointPath)) throw new Error('Checkpoint already exists; use resume.');
    const checkpoint = launch.mode === 'resume' ? load(checkpointPath) : undefined;
    const input = parseInput(launch.mode === 'start' ? launch.input : checkpoint?.state.input);
    const stored = ledger.read().find(({ kind, data }) => kind === 'workflow.started' && isObject(data) && data.runId === input.runId);
    const durableInput = { ...input };
    if (stored === undefined) {
      if (checkpoint !== undefined) throw new Error('The checkpoint has no matching run in this ledger.');
      ledger.append('workflow.started', durableInput);
    } else if (JSON.stringify(stored.data) !== JSON.stringify(durableInput)) {
      throw new Error('The workflow input does not match the ledger.');
    }

    // fromLedger closes the ledger if initialization itself fails.
    ownsLedger = false;
    const budget = Budget.fromLedger(ledger);
    try {
      const runStage = createStageRunner(ledger, budget, input, worker);
      const definition = defineWorkflow({
        id: 'deja-fake-night',
        version: '1',
        name: 'Deja Bug fake-worker workflow',
        steps: [
          inputStep(),
          ...stages.map((stage) => toolStep(stage, tool({
            name: `deja_${stage.replaceAll('-', '_')}`,
            description: `Execute the fake ${stage} stage.`,
            inputSchema: {},
            execute: () => runStage(stage),
          }), { arguments: {}, config: { timeout: AI_POLICY.timeoutMs }, failOnError: true })),
          outputStep('final', { inputFrom: 'nodes.report.content' }),
        ],
      });
      const onEvent = async (event: AgentWorkflowStreamEvent) => {
        if (event.kind === 'workflow.checkpointed' && event.checkpoint !== undefined) {
          await saveCheckpoint(checkpointPath, { version: 1, checkpoint: event.checkpoint });
        }
      };
      const run = checkpoint === undefined
        ? await createOmega().runWorkflow(definition, durableInput, { onEvent })
        : await new AgentWorkflowRunner({ runtime: createOmega({ tools: definition.tools }).runtime, onEvent }).resume(
          definition.workflow, { input: durableInput }, { checkpoint },
        );
      return { status: run.status, output: run.output, budget: budget.summary() };
    } finally {
      budget.close();
    }
  } finally {
    // A failed input check has not transferred ownership to Budget.
    if (ownsLedger) ledger.close();
  }
}
