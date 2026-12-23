import { object, securityClaim } from '../detectors/repeat.js';
import type { Fix, ReviewFix } from '../detectors/repeat.js';
import type { ClaimEvidence } from '../detectors/night-evidence.js';
import { inspectCalculation, inspectPromise } from '../detectors/calculation-ast.js';
import { calculationId } from '../detectors/calculation.js';
import type { Calculation, Calculations } from '../detectors/calculation.js';
import type { LocalCommand } from '../local-command.js';
import type { Ledger, Json } from '../ledger/ledger.js';

const related: Record<string, string[]> = {
  'mealie/services/parser_services/brute/process.py': ['tests/unit_tests/services_tests/ingredient_parser/test_brute_parser.py'],
  'mealie/services/parser_services/parser_utils/string_utils.py': ['tests/unit_tests/test_recipe_parser.py'],
  'mealie/services/parser_services/parser_utils/unit_utils.py': ['tests/unit_tests/ingredient_parser/test_unit_utils.py'],
  'mealie/services/scraper/cleaner.py': ['tests/unit_tests/services_tests/scraper_tests/test_cleaner.py', 'tests/unit_tests/services_tests/scraper_tests/test_cleaner_parts.py'],
  'mealie/schema/recipe/recipe_ingredient.py': ['tests/unit_tests/schema_tests/test_recipe.py'],
  'mealie/schema/recipe/recipe.py': ['tests/unit_tests/schema_tests/test_recipe.py'],
  'mealie/services/household_services/mealplan_ical_service.py': ['tests/unit_tests/services_tests/test_mealplan_ical.py'],
};

export async function nightHistory(ledger: Ledger, repo: string, fixes: readonly Fix[], scope: Calculations,
  current: Readonly<Record<string, string>>, command: LocalCommand, deadline: number): Promise<ReviewFix[]> {
  const manifest = JSON.stringify([...scope.functions.values()].filter((item) => Object.hasOwn(current, calculationId(item)))
    .map(({ path, function: name }) => [path, name]));
  const prior = new Map(ledger.read().flatMap(({ kind, data }) => kind === 'night.history' && object(data) && typeof data.commit === 'string'
    ? [[data.commit, data.changes] as const] : []));
  const eligible: ReviewFix[] = [];
  for (const fix of fixes) {
    if (Date.now() >= deadline) break;
    try {
      const stored = prior.get(fix.commit);
      const inspected = stored ?? (securityClaim.test(fix.title) ? {} : await inspectCalculation(repo, 'history', fix.commit, manifest, command));
      if (!object(inspected)) throw new Error('Invalid historical inspection.');
      const changes: NonNullable<ReviewFix['changes']> = {};
      for (const [id, value] of Object.entries(inspected)) {
        if (scope.functions.has(id) && Object.hasOwn(current, id) && object(value) && typeof value.before === 'string' && typeof value.after === 'string') {
          changes[id] = { before: value.before.slice(0, 3500), after: value.after.slice(0, 3500) };
        }
      }
      if (!stored) ledger.append('night.history', { commit: fix.commit, changes: changes as unknown as Json });
      if (Object.keys(changes).length > 0) eligible.push({ ...fix, before: '', after: '', changes });
    } catch {
      if (Date.now() < deadline) ledger.append('night.source-error', { commit: fix.commit, reason: 'Reviewed Git history could not be inspected.' });
    }
  }
  return eligible;
}

export async function promiseSources(repo: string, fork: string, revision: string, item: Calculation, command: LocalCommand): Promise<ClaimEvidence[]> {
  const found = await inspectPromise(repo, revision, item.path, item.function, related[item.path] ?? [], command);
  if (!object(found) || !Array.isArray(found.tests)) throw new Error('Invalid Promise evidence from Git.');
  const local = (found.tests as unknown[]).flatMap((row) => object(row) && typeof row.id === 'string' && typeof row.text === 'string'
    ? [{ id: row.id, text: row.text }] : []);
  if (typeof found.last !== 'string' || !/^[a-f0-9]{40}$/.test(found.last)) return local;
  const result = await command('gh', ['api', `repos/${fork}/commits/${found.last}/pulls`], { cwd: repo, timeout: 15_000 });
  if (result.exitCode !== 0) return local;
  const rows: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(rows)) return local;
  const matched = rows.find((row: unknown) => object(row) && typeof row.merged_at === 'string' &&
    object(row.base) && object(row.base.repo) && row.base.repo.full_name === fork) as unknown;
  if (!object(matched) || typeof matched.number !== 'number') return local;
  const text = [matched.title, matched.body].filter((part): part is string => typeof part === 'string').join('\n').slice(0, 1800);
  return [...local, { id: `PR ${fork}#${matched.number}`, text }];
}
