import process from 'node:process';
import { Budget } from '../../dist/budget/budget.js';

const budget = Budget.open(process.argv[2]);
const completed = budget.reserve({ agent: 'prover', bugId: 'crash-test' });
if (!completed.allowed) throw new Error('Fixture could not reserve the first call.');
budget.settle(completed.id, { outcome: 'success', usage: { source: 'tirion', estimatedUsdMicros: 1_000_000 } });
const interrupted = budget.reserve({ agent: 'fixer', bugId: 'crash-test' });
if (!interrupted.allowed) throw new Error('Fixture could not reserve the second call.');
process.on('message', () => {});
process.send('reserved');
