import { parseNumbers } from '../vendor/fingerprint-core.js';
import { createHmac } from 'node:crypto';

const providerPattern = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const accountPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const modelPattern = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._:-]*)+$/i;

export class ProbeError extends Error {
  constructor(code, httpStatus, retryAfter) {
    super(code);
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAfter = retryAfter;
  }
}

export function loopback(address) {
  const url = new URL(address.includes('://') ? address : `http://${address}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Invalid gateway address');
  }
  url.hostname = '127.0.0.1';
  return url.origin;
}

function retryTime(header) {
  if (header && /^\d+$/.test(header)) return Number(header) * 1000;
  const timestamp = Date.parse(header ?? '');
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 2_000;
}

function responseError(response) {
  const code = response.status === 529 ? 'overloaded' : response.status === 429 ? 'rate_limited'
    : [401, 403].includes(response.status) ? 'forbidden' : response.status >= 500 ? 'upstream_error' : 'request_rejected';
  return new ProbeError(code, response.status, response.status === 429 ? retryTime(response.headers.get('retry-after')) : undefined);
}

function contentText(content) {
  return typeof content === 'string' ? content : Array.isArray(content) ?
    content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('') : '';
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(new ProbeError('cancelled')); return; }
  const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
  const onAbort = () => { cleanup(); reject(new ProbeError('cancelled')); };
  function cleanup() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  signal?.addEventListener('abort', onAbort, { once: true });
});

export function createGateway({ url, secret, adminKey, fetcher = fetch, probeTimeout = 60_000, idleTimeout = 45_000, networkRetries = 2 }) {
  const origin = loopback(url);
  const keyShape = /^[\x21-\x7e]{12,512}$/;
  let manageKey = adminKey ?? '';
  const canManage = () => keyShape.test(manageKey);

  async function request(path, { body, headers, timeout = 12_000, signal } = {}) {
    const stop = AbortSignal.timeout(timeout);
    let response;
    try {
      response = await fetcher(origin + path, { method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        proxy: false, redirect: 'error', signal: signal ? AbortSignal.any([stop, signal]) : stop,
        // Bun's default 300-second socket idle timeout would otherwise abort a
        // slow non-streaming probe before `stop`, and that abort is reported as
        // gateway_unavailable instead of timeout. Our own signal controls it.
        timeout: 0 });
    } catch {
      throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'gateway_unavailable');
    }
    if (!response.ok) throw responseError(response);
    if (response.status === 204) return {};
    try { return await response.json(); }
    catch { throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'invalid_response'); }
  }

  async function retrying(operation, signal) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof ProbeError) || error.code === 'cancelled' || signal?.aborted) throw error;
        const connection = error.code === 'gateway_unavailable';
        const transient = ['timeout', 'stream_interrupted', 'invalid_response'].includes(error.code) ||
          [408, 500, 502, 503, 504].includes(error.httpStatus) ||
          (error.code === 'rate_limited' && error.retryAfter <= 10_000);
        if (attempt >= networkRetries || (!connection && (!transient || attempt > 0))) throw error;
        await pause(Math.max(error.retryAfter ?? 0, 250 * 2 ** attempt), signal);
      }
    }
  }

  async function accounts(provider, withModels = true, signal) {
    if (provider && !providerPattern.test(provider)) throw new ProbeError('invalid_selection');
    const query = new URLSearchParams();
    if (withModels) query.set('models', 'full');
    if (provider) query.set('provider', provider);
    const response = await retrying(() => request(`/v1/magpie/accounts?${query}`, { signal }), signal);
    if (!Array.isArray(response?.data)) throw new ProbeError('invalid_catalog');
    const counts = new Map();
    const rows = response.data.flatMap(item => {
      const { provider: pid, id, pin, kind, user } = item ?? {};
      if (typeof pid !== 'string' || !providerPattern.test(pid) || (provider && pid !== provider) ||
          typeof id !== 'string' || !accountPattern.test(id) || pin !== `${pid}/${id}` || !['account', 'key'].includes(kind)) return [];
      const accountId = createHmac('sha256', secret).update(pin).digest('base64url');
      counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
      const modelRows = Array.isArray(item.models) ? item.models.flatMap(model => {
        const name = typeof model === 'string' ? model : model?.id;
        if (typeof name !== 'string' || name.length > 230) return [];
        const ref = name.startsWith(pid + '/') ? name : `${pid}/${name}`;
        return modelPattern.test(ref) ? [{ ref, low: Array.isArray(model.reasoning_levels) && model.reasoning_levels.includes('low') }] : [];
      }) : [];
      const models = [...new Set(modelRows.map(({ ref }) => ref))];
      const lowEffort = new Set(modelRows.filter(({ low }) => low).map(({ ref }) => ref));
      const login = typeof user === 'string' && user.length <= 320 && user.trim() && !/[\p{Cc}\p{Cf}]/u.test(user) ? user.trim() : null;
      const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : null;
      const displayLabel = login || label || `订阅 · ${id}`;
      return [{ accountId, nativeId: id, pin, provider: pid, kind, user: typeof user === 'string' ? user : undefined,
        label: displayLabel, displayLabel, enabled: item.on === true, models, lowEffort }];
    });
    return rows.filter(item => counts.get(item.accountId) === 1);
  }

  async function probe(target, challenge, signal) {
    const idle = new AbortController();
    let timer;
    const progress = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), idleTimeout);
    };
    progress();
    const stop = AbortSignal.any([idle.signal, AbortSignal.timeout(probeTimeout)]);
    try {
      return await readProbe(target, challenge, signal, stop, progress);
    } finally {
      clearTimeout(timer);
    }
  }

  async function readProbe(target, challenge, signal, stop, progress) {
    const combined = signal ? AbortSignal.any([stop, signal]) : stop;
    let response;
    try {
      response = await fetcher(origin + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'User-Agent': 'Magpie-GPT-Degrade-Guard', 'X-Magpie-Account': target.pin },
        body: JSON.stringify({ model: target.model, messages: [{ role: 'user', content: challenge.prompt }], max_tokens: 1024,
          stream: true, ...(target.lowEffort?.has(target.model) ? { reasoning_effort: 'low' } : {}) }),
        proxy: false, redirect: 'error', signal: combined, timeout: 0,
      });
    } catch (error) {
      if (signal?.aborted) throw new ProbeError('cancelled');
      if (stop.aborted || error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') throw new ProbeError('timeout');
      throw new ProbeError('gateway_unavailable');
    }
    if (!response.ok) throw responseError(response);
    if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
      let data;
      try { data = await response.json(); }
      catch {
        if (signal?.aborted) throw new ProbeError('cancelled');
        if (stop.aborted) throw new ProbeError('timeout');
        throw new ProbeError('invalid_response');
      }
      if (data?.error || !data?.choices?.[0]) throw new ProbeError('invalid_response');
      const output = contentText(data.choices[0].message?.content);
      if (!output.trim()) throw new ProbeError('invalid_response');
      if (output.length > 16_000) throw new ProbeError('invalid_sample');
      return output;
    }
    if (!response.body) throw new ProbeError('invalid_response');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let finishReason = null;
    let sawEvent = false;
    let interrupted = false;
    let completedRuns = 0;
    let inNumber = false;
    const onAbort = () => { reader.cancel().catch(() => {}); };
    combined.addEventListener('abort', onAbort, { once: true });
    if (combined.aborted) onAbort();
    try {
      for (;;) {
        let chunk;
        try { chunk = await reader.read(); }
        catch {
          if (signal?.aborted) throw new ProbeError('cancelled');
          interrupted = true;
          break;
        }
        if (chunk.done && combined.aborted) break;
        if (chunk.done) {
          buffer += decoder.decode();
          if (buffer && !buffer.endsWith('\n')) buffer += '\n';
        } else {
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        let finished = false;
        for (;;) {
          const newline = buffer.indexOf('\n');
          if (newline < 0) break;
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            sawEvent = true;
            if (!finishReason) finishReason = 'stop';
            finished = true;
            break;
          }
          let event;
          try { event = JSON.parse(payload); } catch { throw new ProbeError('invalid_response'); }
          sawEvent = true;
          if (event?.error) throw new ProbeError('invalid_response');
          const choice = event?.choices?.[0];
          if (!choice) continue;
          const part = choice.delta ?? choice.message;
          const delta = contentText(part?.content);
          if (delta) {
            text += delta;
            // Avoid parsing the entire response for every token. Only complete
            // digit runs can contribute to the cap, including across chunks.
            for (const char of delta) {
              const digit = char >= '0' && char <= '9';
              if (inNumber && !digit) completedRuns++;
              inNumber = digit;
            }
            progress();
          }
          if (choice.finish_reason) finishReason = choice.finish_reason;
          if (text.length > 16_000) throw new ProbeError('invalid_sample');
          if (finishReason) { finished = true; break; }
          // A digit at the end of a delta may still grow (3 -> 355).
          if (delta && challenge.expected_count && completedRuns >= challenge.expected_count &&
              parseNumbers(text.replace(/\d+$/, '')).length >= challenge.expected_count) {
            finished = true;
            break;
          }
        }
        if (finished || chunk.done) break;
      }
    } finally {
      combined.removeEventListener('abort', onAbort);
      try { await reader.cancel(); } catch { /* The stream may already be closed or aborted. */ }
    }
    if (signal?.aborted) throw new ProbeError('cancelled');
    if (stop.aborted || interrupted) {
      if (!challenge.expected_count || parseNumbers(text).length < challenge.expected_count) throw new ProbeError(stop.aborted ? 'timeout' : 'stream_interrupted');
    } else if (!sawEvent || !text.trim()) throw new ProbeError('invalid_response');
    return text;
  }

  async function update(account, enabled) {
    if (!canManage()) throw new ProbeError('admin_required');
    if (account.enabled === enabled) return enabled;
    const mode = enabled ? 'on' : 'off';
    if (account.kind === 'account' && (!account.user || account.user !== account.user.trim() || /[\p{Cc}\p{Cf}]/u.test(account.user))) {
      throw new ProbeError('account_unavailable');
    }
    const route = account.kind === 'account' ? `/login/${mode}` : `/keys/${mode}`;
    const body = account.kind === 'account' ? { agent: account.provider, user: account.user } : { id: account.provider, ref: account.nativeId };
    await request('/v1/magpie/admin' + route, { body, headers: { Authorization: `Bearer ${manageKey}` }, timeout: 25_000 });
    const current = (await accounts(account.provider, false)).find(item => item.accountId === account.accountId);
    if (current?.enabled !== enabled) throw new ProbeError('write_unverified');
    return current.enabled;
  }

  return {
    accounts, probe, update,
    get canManage() { return canManage(); },
    setAdminKey(next) { manageKey = typeof next === 'string' ? next : ''; },
  };
}
