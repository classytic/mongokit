/**
 * Plan advisor: the list pages a process ACTUALLY serves are explained once per query shape, and a page
 * whose winning plan reads the collection (`COLLSCAN`) or sorts in memory (`SORT`) is reported once, naming
 * the ESR index (equality, sort, `_id`) that serves it. The static check beside it (declared indexes vs the
 * query) cannot see an index declared but never built, a planner that preferred another index, or a filter
 * a policy plugin injected; the plan can.
 *
 * Cost: one `explain` per (model, mode, filter shape, sort, first page or continuation) per process, after
 * the page was returned (fire and forget; a failed explain is ignored). Never inside a transaction.
 *
 * On by default only under `NODE_ENV=development`. Elsewhere it is opt-in, through
 * `configurePaginationDefaults({ planAdvisor: true })` or `MONGOKIT_PLAN_ADVISOR=1`: in a test suite the
 * extra `explain` would be counted by command budgets (`countCommands`, arc `assertRouteBudget`), and in
 * production it is a cost nobody asked for. `MONGOKIT_PLAN_ADVISOR=0` turns it off everywhere.
 *
 * See `docs/pagination.md` ("Indexes" and "The advisor").
 */

import { shapeOf } from '../testkit/plan-watch.js';
import { collectPlanNodes, type PlanNode } from '../testkit/query-plan.js';
import { warnOnce } from '../utils/logger.js';
import { classifyFilterFields, recommendKeysetIndex } from './utils/index-hint.js';

/** One finding: a list page whose plan scans or sorts in memory. Shapes only, never filter values. */
export interface PlanAdvice {
  model: string;
  collection: string;
  mode: 'offset' | 'keyset';
  /** `<filter shape> sort=<keys>`, values replaced by `?`. */
  shape: string;
  /** The sort the server received (the `_id` tiebreaker included). */
  sort: Record<string, 1 | -1>;
  /** Equality filter fields, in the order the recommended index leads with them. */
  equality: string[];
  /** Winning plan stages, root first. */
  stages: string[];
  docsExamined: number;
  keysExamined: number;
  nReturned: number;
  /** `plan has SORT`, `plan has COLLSCAN`. */
  reason: string;
  /** The index that serves this page: equality, then the sort with its `_id` tiebreaker, then range fields. */
  recommendedIndex: Record<string, 1 | -1>;
  /** The warning text logged. */
  message: string;
}

export interface PlanAdvisorOptions {
  /** Default: on under `NODE_ENV=development`, else off (see the module docs). */
  enabled?: boolean;
  /** Receives every finding (after it is logged). Tests assert on it. */
  onAdvice?: (advice: PlanAdvice) => void;
  /** Log the finding through mongokit's logger (default true). */
  log?: boolean;
}

/** The explainable query of one page, built by the engine from the same inputs as the page. */
export interface ExplainablePage {
  model: string;
  collection: string;
  mode: 'offset' | 'keyset';
  /** The caller's filter (policy filters included), WITHOUT the cursor predicate: keys the shape. */
  baseFilter: Record<string, unknown>;
  /** Whether the page was anchored by a cursor (the continuation plan differs from the first page's). */
  continuation: boolean;
  sort: Record<string, 1 | -1>;
  /** Runs `explain('executionStats')` on exactly the query the page sent. */
  explain: () => Promise<unknown>;
}

const seen = new Set<string>();
const SEEN_CAP = 2000;

/** Forget every explained shape. For tests. */
export function resetPlanAdvisor(): void {
  seen.clear();
}

/** Whether the advisor runs for this process, from the explicit option, then the environment. */
export function planAdvisorEnabled(option: boolean | PlanAdvisorOptions | undefined): boolean {
  const explicit = typeof option === 'boolean' ? option : option?.enabled;
  if (explicit !== undefined) return explicit;
  const env = process.env.MONGOKIT_PLAN_ADVISOR;
  if (env === '0' || env === 'false') return false;
  if (env === '1' || env === 'true') return true;
  return process.env.NODE_ENV === 'development';
}

function stagesOf(explain: unknown): { stages: string[]; docs: number; keys: number; n: number } {
  const root = (explain ?? {}) as Record<string, unknown>;
  const nodes: PlanNode[] = [];
  collectPlanNodes(root.queryPlanner ?? root, nodes);
  const stats = (root.executionStats ?? {}) as Record<string, unknown>;
  return {
    stages: nodes.map((n) => n.stage as string),
    docs: Number(stats.totalDocsExamined ?? 0),
    keys: Number(stats.totalKeysExamined ?? 0),
    n: Number(stats.nReturned ?? 0),
  };
}

/**
 * Explain `page` once per shape and report a scan or an in-memory sort. Returns immediately; the explain
 * runs after the caller's page. Exported for the engine; not a public entry point.
 */
export function advisePage(page: ExplainablePage, options: PlanAdvisorOptions = {}): void {
  const sortKeys = Object.entries(page.sort)
    .map(([k, v]) => `${k}:${v}`)
    .join(',');
  const shape = `${JSON.stringify(shapeOf(page.baseFilter))} sort=${sortKeys}`;
  const key = `${page.model}|${page.mode}|${page.continuation ? 'next' : 'first'}|${shape}`;
  if (seen.has(key)) return;
  if (seen.size >= SEEN_CAP) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.add(key);
  void page
    .explain()
    .then((explain) => {
      const { stages, docs, keys, n } = stagesOf(explain);
      const reasons: string[] = [];
      if (stages.includes('COLLSCAN')) reasons.push('plan has COLLSCAN');
      if (stages.includes('SORT')) reasons.push('plan has SORT (in-memory sort)');
      if (reasons.length === 0) return;
      const recommended = Object.fromEntries(recommendKeysetIndex(page.baseFilter, page.sort));
      const { equality } = classifyFilterFields(page.baseFilter);
      const indexText = `{ ${Object.entries(recommended)
        .map(([f, d]) => `${f}: ${d}`)
        .join(', ')} }`;
      const message =
        `[mongokit] plan advisor: '${page.model}' ${page.mode} list ${shape}${page.continuation ? ' (next page)' : ''}: ` +
        `${reasons.join(', ')}; examined ${docs} documents and ${keys} keys to return ${n}. ` +
        `Every page pays this, and the cost grows with the collection. Add the index ${indexText} ` +
        '(declareListIndexes, or schema.index) and build it (ensureDeclaredIndexes at boot when autoIndex is off). ' +
        'See docs/pagination.md.';
      const advice: PlanAdvice = {
        model: page.model,
        collection: page.collection,
        mode: page.mode,
        shape,
        sort: page.sort,
        equality,
        stages,
        docsExamined: docs,
        keysExamined: keys,
        nReturned: n,
        reason: reasons.join(', '),
        recommendedIndex: recommended,
        message,
      };
      if (options.log !== false) warnOnce(`plan-advisor:${key}`, message);
      options.onAdvice?.(advice);
    })
    .catch(() => undefined);
}
