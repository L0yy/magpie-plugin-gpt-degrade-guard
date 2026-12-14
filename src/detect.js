import { challenges, outcome, sample, score as defaultScore } from './probes.js';

const overloaded = error => error?.httpStatus === 529 || error?.code === 'overloaded';
const cancelled = (error, signal) => signal?.aborted || error?.code === 'cancelled';

function decide(result, first, second) {
  if (result.status === 'match') return { status: 'healthy', reason: null, evidence: [first] };
  if (result.status === 'mismatch') return { status: 'degraded', reason: 'fingerprint_mismatch', evidence: [first, second] };
  return { status: 'unsure', reason: result.reason ?? 'unconfirmed', evidence: result.evidence ?? [first, second].filter(Boolean) };
}

// A round collects three scoreable answers. A 529 fails the attempt without
// consuming the round's question; enough consecutive 529s are degradation on
// their own, while a later success breaks the streak again.
export async function detectModel({ target, probe, threshold = 3, scorer = defaultScore, signal }) {
  const limit = Math.max(6, threshold + 6);
  let attempts = 0;
  let streak = 0;
  let firstScore;

  async function round() {
    const samples = [];
    for (const question of challenges()) {
      for (;;) {
        if (cancelled(undefined, signal)) return { status: 'cancelled', reason: 'cancelled' };
        if (attempts >= limit) return { status: 'unsure', reason: 'probe_limit', evidence: firstScore ? [firstScore] : undefined };
        attempts += 1;
        try {
          const text = await probe(target, question, signal);
          const valid = sample(text, question.expected_count);
          if (!valid) return { status: 'unsure', reason: 'invalid_sample', evidence: firstScore ? [firstScore] : undefined };
          streak = 0;
          samples.push(valid);
          break;
        } catch (error) {
          if (cancelled(error, signal)) return { status: 'cancelled', reason: 'cancelled' };
          if (overloaded(error)) {
            streak += 1;
            if (streak >= threshold) return { status: 'degraded', reason: 'http_529', evidence: firstScore ? [firstScore] : undefined };
            continue;
          }
          return { status: 'failed', reason: error?.code ?? 'internal_error', evidence: firstScore ? [firstScore] : undefined };
        }
      }
    }
    return { samples };
  }

  const firstRound = await round();
  if (firstRound.status) return firstRound;
  try { firstScore = scorer(firstRound.samples); }
  catch { return { status: 'failed', reason: 'scoring_error' }; }
  const firstOutcome = outcome(target.expected, firstScore);
  if (firstOutcome) return decide(firstOutcome, firstScore);
  const secondRound = await round();
  if (secondRound.status) return secondRound;
  let secondScore;
  try { secondScore = scorer(secondRound.samples); }
  catch { return { status: 'failed', reason: 'scoring_error', evidence: [firstScore] }; }
  return decide(outcome(target.expected, firstScore, secondScore), firstScore, secondScore);
}
