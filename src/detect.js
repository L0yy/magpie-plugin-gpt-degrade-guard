import { challenges, lunaModel, outcome, sample, score as defaultScore } from './probes.js';

const overloaded = error => error?.httpStatus === 529 || error?.code === 'overloaded';
const cancelled = (error, signal) => signal?.aborted || error?.code === 'cancelled';

function decide(result) {
  if (result.status === 'match') return { status: 'healthy', reason: null, evidence: result.evidence };
  if (result.status === 'mismatch') {
    return lunaModel(result.evidence?.[0]?.accepted)
      ? { status: 'degraded', reason: 'fingerprint_mismatch', evidence: result.evidence }
      : { status: 'non_luna', reason: 'other_model', evidence: result.evidence };
  }
  return { status: 'unsure', reason: result.reason ?? 'unconfirmed', evidence: result.evidence };
}

// A round collects three scoreable answers. A 529 fails the attempt without
// consuming the round's question; enough consecutive 529s are degradation on
// their own, while a later success breaks the streak again. Once the round is
// scored, a non-expected accepted model is degradation immediately; there is
// no confirming second round.
export async function detectModel({ target, probe, threshold = 3, scorer = defaultScore, signal }) {
  const limit = Math.max(6, threshold + 6);
  let attempts = 0;
  let streak = 0;

  async function round() {
    const samples = [];
    for (const question of challenges()) {
      for (;;) {
        if (cancelled(undefined, signal)) return { status: 'cancelled', reason: 'cancelled' };
        if (attempts >= limit) return { status: 'unsure', reason: 'probe_limit' };
        attempts += 1;
        try {
          const text = await probe(target, question, signal);
          const valid = sample(text, question.expected_count);
          if (!valid) return { status: 'unsure', reason: 'invalid_sample' };
          streak = 0;
          samples.push(valid);
          break;
        } catch (error) {
          if (cancelled(error, signal)) return { status: 'cancelled', reason: 'cancelled' };
          if (overloaded(error)) {
            streak += 1;
            if (streak >= threshold) return { status: 'degraded', reason: 'http_529' };
            continue;
          }
          return { status: 'failed', reason: error?.code ?? 'internal_error' };
        }
      }
    }
    return { samples };
  }

  const scoredRound = await round();
  if (scoredRound.status) return scoredRound;
  let firstScore;
  try { firstScore = scorer(scoredRound.samples); }
  catch { return { status: 'failed', reason: 'scoring_error' }; }
  return decide(outcome(target.expected, firstScore));
}
