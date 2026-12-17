import { lunaModel, plan, score } from './probes.js';

function decide(expected, evidence) {
  const last = evidence.at(-1);
  const luna = evidence.filter(item => lunaModel(item.accepted)).length;
  if (luna === 2) return { status: 'degraded', reason: 'confirmed_luna', evidence };
  if (luna) return { status: 'unsure', reason: 'unconfirmed_luna', evidence };
  if (!last.accepted) return { status: 'unsure', reason: last.reason ?? 'unconfirmed', evidence };
  if (last.accepted === expected) return { status: 'healthy', reason: null, evidence };
  return { status: 'non_luna', reason: 'other_model', evidence };
}

// Only consecutive HTTP 529 responses repeat a request. A successful answer resets the streak.
export async function detectModel({ target, probe, scorer = score, threshold = 3, signal }) {
  const evidence = [];
  const cancelled = () => ({ status: 'cancelled', reason: 'cancelled', evidence });
  const questions = plan(target.expected);
  if (!questions.length) return { status: 'skipped', reason: 'invalid_models' };
  const limit = Number.isInteger(threshold) && threshold >= 1 && threshold <= 10 ? threshold : 3;
  for (const question of questions) {
    let text;
    for (let attempt = 1; attempt <= limit; attempt++) {
      if (signal?.aborted) return cancelled();
      try {
        text = await probe(target, question, signal);
        break;
      } catch (error) {
        if (signal?.aborted || error?.code === 'cancelled') return cancelled();
        if (error?.httpStatus === 529 || error?.code === 'overloaded') {
          if (attempt < limit) continue;
          evidence.push({ method: question.method, reason: 'http_529', streak: attempt });
          return { status: 'degraded', reason: 'http_529', evidence };
        }
        const reason = error?.code ?? 'internal_error';
        evidence.push({ method: question.method, reason });
        return { status: evidence.length === 1 ? 'failed' : 'unsure', reason, evidence };
      }
    }
    if (signal?.aborted) return cancelled();
    let result;
    try { result = scorer(question, text); }
    catch { result = { accepted: null, reason: 'scoring_error' }; }
    evidence.push({ method: question.method, ...result });
    if (result.accepted && !lunaModel(result.accepted)) break;
  }
  return decide(target.expected, evidence);
}
