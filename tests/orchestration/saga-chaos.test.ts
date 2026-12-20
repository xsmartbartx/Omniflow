/**
 * Reliability benchmark: seeded random sagas, killed at random points.
 *
 * OmniFlow promises three things about effectful work: an effect happens once, a finished step is
 * never re-run, and a failure rolls completed steps back in reverse. The other resilience tests prove
 * each promise on one hand-written workflow. This file draws many workflows from a fixed seed
 * (chain length, where it fails, whether rollback is asked for, where the process dies) and checks
 * every promise on every one of them.
 *
 * The results are written to docs/reliability-benchmark.md; the last test fails when that report
 * is out of date. Regenerate it with:
 *
 *   UPDATE_BENCHMARK=1 npx vitest run tests/orchestration/saga-chaos.test.ts
 *
 * The "outside world" is the simulated one from tests/helpers/engine.ts: an external system that
 * dedupes by idempotency key, as payment and e-mail APIs do. "Adapter calls" counts every time
 * OmniFlow invoked the adapter, so a re-dispatch after a crash shows up there even though the
 * external system dedupes it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Engine, fastRetry, makeEngine, wf } from '../helpers/engine.ts';

const SEED = 20261220;
const SCENARIOS = 60;
const HANG_MS = 150;
const REPORT = resolve(__dirname, '../../docs/reliability-benchmark.md');

type Ending = 'succeeds' | 'fails-and-rolls-back' | 'fails-without-rollback';
type Crash = { phase: 'none' } | { phase: 'step' | 'compensation'; at: number };

interface Scenario {
  n: number;
  steps: number;
  ending: Ending;
  crash: Crash;
}

interface Outcome {
  scenario: Scenario;
  status: string;
  expectedStatus: string;
  effectsOk: boolean;
  finishedStepRerun: boolean;
  redispatches: number;
  chainOk: boolean;
  problems: string[];
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function scenarios(): Scenario[] {
  const r = mulberry32(SEED);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const out: Scenario[] = [];
  for (let n = 0; n < SCENARIOS; n++) {
    const steps = 2 + Math.floor(r() * 5); // 2..6 effectful steps
    const ending = pick<Ending>(['succeeds', 'fails-and-rolls-back', 'fails-and-rolls-back', 'fails-without-rollback']);
    const kinds: Crash['phase'][] =
      ending === 'fails-and-rolls-back' ? ['none', 'step', 'compensation'] : ['none', 'step'];
    const phase = pick(kinds);
    const crash: Crash = phase === 'none' ? { phase } : { phase, at: 1 + Math.floor(r() * steps) };
    out.push({ n, steps, ending, crash });
  }
  return out;
}

const label = (k: number) => `s${k}`;
const undoLabel = (k: number) => `undo-s${k}`;

function manifest(s: Scenario) {
  const steps: unknown[] = [];
  for (let k = 1; k <= s.steps; k++) {
    const hangStep = s.crash.phase === 'step' && s.crash.at === k;
    const hangUndo = s.crash.phase === 'compensation' && s.crash.at === k;
    steps.push({
      id: label(k),
      type: 'capability',
      uses: 'sim-effect@^1',
      with: hangStep ? { label: label(k), hangMs: HANG_MS } : { label: label(k) },
      idempotencyKey: `key-${label(k)}`,
      retry: fastRetry(3),
      ...(k > 1 ? { dependsOn: [label(k - 1)] } : {}),
      compensate: {
        uses: 'sim-effect@^1',
        with: hangUndo ? { label: undoLabel(k), hangMs: HANG_MS } : { label: undoLabel(k) },
        idempotencyKey: `key-${undoLabel(k)}`,
      },
    });
  }
  if (s.ending !== 'succeeds') {
    steps.push({
      id: 'boom',
      type: 'capability',
      uses: 'util-fail@^1',
      dependsOn: [label(s.steps)],
      with: { message: 'downstream broke' },
      retry: { attempts: 1 },
      onError: s.ending === 'fails-and-rolls-back' ? 'compensate' : 'fail',
    });
  }
  return wf(steps);
}

function expected(s: Scenario) {
  const forward = Array.from({ length: s.steps }, (_, i) => label(i + 1));
  if (s.ending === 'succeeds') return { status: 'succeeded', effects: forward };
  if (s.ending === 'fails-without-rollback') return { status: 'failed', effects: forward };
  return { status: 'rolled-back', effects: [...forward, ...forward.map((_, i) => undoLabel(s.steps - i))] };
}

const until = async (fn: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('crash point not reached');
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function play(s: Scenario): Promise<Outcome> {
  const engines: Engine[] = [];
  try {
    let e = makeEngine();
    engines.push(e);
    e.publish(manifest(s));
    let finished: { status: string; id: string };
    if (s.crash.phase === 'none') {
      finished = await e.run('wf');
    } else {
      const run = await e.run('wf', {}, { wait: false });
      const at = label(s.crash.at);
      const first = e;
      await until(() =>
        s.crash.phase === 'step'
          ? first.step(run.id, at)?.status === 'running'
          : first.step(run.id, at)?.compensationStatus === 'running',
      );
      await e.orch.stop(); // kill -9: nothing more is persisted by this process
      e = e.restart();
      engines.push(e);
      finished = await e.orch.waitForRun(run.id, 10_000);
    }
    const want = expected(s);
    const problems: string[] = [];
    const effectsOk = JSON.stringify(e.world.effects) === JSON.stringify(want.effects);
    if (!effectsOk) problems.push(`effects ${e.world.effects.join(',')} instead of ${want.effects.join(',')}`);
    if (finished.status !== want.status) problems.push(`ended ${finished.status} instead of ${want.status}`);
    // A label that finished before the crash must reach the adapter once; only the one in flight may
    // be re-dispatched (under the same idempotency key).
    const inFlight =
      s.crash.phase === 'step' ? label(s.crash.at) : s.crash.phase === 'compensation' ? undoLabel(s.crash.at) : null;
    const counts = new Map<string, number>();
    for (const c of e.world.calls) counts.set(c, (counts.get(c) ?? 0) + 1);
    let finishedStepRerun = false;
    let redispatches = 0;
    for (const [name, count] of counts) {
      if (count > 1 && name !== inFlight) finishedStepRerun = true;
      if (count > 1) redispatches += count - 1;
    }
    if (finishedStepRerun) problems.push(`a finished step reached the adapter twice: ${e.world.calls.join(',')}`);
    const chainOk = e.state.events.verify('default').ok;
    if (!chainOk) problems.push('event log hash chain broken');
    return {
      scenario: s,
      status: finished.status,
      expectedStatus: want.status,
      effectsOk,
      finishedStepRerun,
      redispatches,
      chainOk,
      problems,
    };
  } finally {
    for (const x of engines) await x.orch.stop();
  }
}

function render(results: Outcome[]): string {
  const total = results.length;
  const crashes = results.filter((r) => r.scenario.crash.phase !== 'none');
  const rollbacks = results.filter((r) => r.scenario.ending === 'fails-and-rolls-back');
  const ok = results.filter((r) => r.problems.length === 0).length;
  const count = (f: (r: Outcome) => boolean) => results.filter(f).length;
  const lines = [
    '# Reliability benchmark',
    '',
    'Generated by `tests/orchestration/saga-chaos.test.ts` (`UPDATE_BENCHMARK=1 npx vitest run tests/orchestration/saga-chaos.test.ts`).',
    'The test fails when this report is out of date.',
    '',
    `**What this is.** ${total} workflows drawn from a fixed seed (${SEED}). Each is a chain of 2 to 6 effectful steps,`,
    'every one with a compensation. Some succeed, some fail at the end and ask for rollback, some fail without it.',
    `In ${crashes.length} of them the process is killed while a step or a compensation is in flight (a hard stop: nothing`,
    'more is persisted), and a new process takes over the same database. Every run is then checked against what should',
    'have happened in the outside world.',
    '',
    '**What it is not.** A load test, or a test against real external systems. The outside world here is a simulated API',
    'that dedupes by idempotency key, as payment and e-mail APIs do. OmniFlow is single-node by design; this does not',
    'test two processes running at once.',
    '',
    `**${ok} of ${total} runs behaved exactly as promised.**`,
    '',
    '| check | result |',
    '|---|---|',
    `| ended in the right state (succeeded, failed or rolled back) | ${count((r) => r.status === r.expectedStatus)} / ${total} |`,
    `| outside world saw each effect once, in order | ${count((r) => r.effectsOk)} / ${total} |`,
    `| rollbacks undid every completed step, latest first | ${rollbacks.filter((r) => r.effectsOk).length} / ${rollbacks.length} |`,
    `| runs that survived a kill mid-step or mid-rollback | ${crashes.filter((r) => r.problems.length === 0).length} / ${crashes.length} |`,
    `| a step that had finished reached the adapter again | ${count((r) => r.finishedStepRerun)} times |`,
    `| event log hash chain verifies | ${count((r) => r.chainOk)} / ${total} |`,
    `| kills after which the in-flight call was dispatched again, once, under the same key | ${crashes.filter((r) => r.redispatches === 1).length} / ${crashes.length} |`,
    '',
    'That re-dispatch is how exactly-once works here: the external system sees the same key twice and acts once. A downstream',
    'system that ignores idempotency keys would see that call twice; see "Know the limits" in the README.',
    '',
  ];
  const failures = results.filter((r) => r.problems.length > 0);
  if (failures.length) {
    lines.push('## Runs that did not behave as promised', '');
    for (const f of failures) lines.push(`- scenario ${f.scenario.n}: ${f.problems.join('; ')}`);
    lines.push('');
  }
  return lines.join('\n');
}

describe('reliability benchmark: seeded sagas with crashes', () => {
  const results: Outcome[] = [];
  const all = scenarios();

  it('draws a varied, deterministic set of scenarios', () => {
    expect(scenarios()).toEqual(all);
    const endings = new Set(all.map((s) => s.ending));
    const phases = new Set(all.map((s) => s.crash.phase));
    expect(endings.size).toBe(3);
    expect(phases).toEqual(new Set(['none', 'step', 'compensation']));
  });

  it('keeps every promise in every scenario', { timeout: 120_000 }, async () => {
    for (const s of all) results.push(await play(s));
    const broken = results.filter((r) => r.problems.length > 0).map((r) => ({ n: r.scenario.n, problems: r.problems }));
    expect(broken).toEqual([]);
  });

  it('the published report is current', { timeout: 120_000 }, async () => {
    if (results.length !== all.length) {
      results.length = 0;
      for (const s of all) results.push(await play(s));
    }
    const text = render(results);
    if (process.env.UPDATE_BENCHMARK) writeFileSync(REPORT, text);
    expect(existsSync(REPORT), 'docs/reliability-benchmark.md is missing: see the header of this file').toBe(true);
    expect(readFileSync(REPORT, 'utf8')).toBe(text);
  });
});
