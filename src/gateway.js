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

export function createGateway({ url, secret, adminKey, fetcher = fetch, probeTimeout = 360_000 }) {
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
        proxy: false, redirect: 'error', signal: signal ? AbortSignal.any([stop, signal]) : stop });
    } catch {
      throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'gateway_unavailable');
    }
    if (!response.ok) {
      const code = response.status === 529 ? 'overloaded' : response.status === 429 ? 'rate_limited'
        : [401, 403].includes(response.status) ? 'forbidden' : response.status >= 500 ? 'upstream_error' : 'request_rejected';
      throw new ProbeError(code, response.status, response.status === 429 ? retryTime(response.headers.get('retry-after')) : undefined);
    }
    if (response.status === 204) return {};
    try { return await response.json(); }
    catch { throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'invalid_response'); }
  }

  async function accounts(provider, withModels = true, signal) {
    if (provider && !providerPattern.test(provider)) throw new ProbeError('invalid_selection');
    const query = new URLSearchParams();
    if (withModels) query.set('models', 'full');
    if (provider) query.set('provider', provider);
    const response = await request(`/v1/magpie/accounts?${query}`, { signal });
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
    let response;
    try {
      response = await request('/v1/chat/completions', {
        body: { model: target.model, messages: [{ role: 'user', content: challenge.prompt }], max_tokens: 4096, stream: false,
          ...(target.lowEffort?.has(target.model) ? { reasoning_effort: 'low' } : {}) },
        headers: { 'User-Agent': 'Magpie-GPT-Degrade-Guard', 'X-Magpie-Account': target.pin },
        timeout: probeTimeout, signal,
      });
      if (response?.error || !response?.choices?.[0]) throw new ProbeError('invalid_response');
    } catch (error) {
      if (!(error instanceof ProbeError) || error.code === 'cancelled' || signal?.aborted) throw error;
      error.probe = true;
      throw error;
    }
    const choice = response.choices[0];
    if (choice?.message?.refusal || choice?.finish_reason !== 'stop') throw new ProbeError('invalid_sample');
    const content = choice.message?.content;
    const output = typeof content === 'string' ? content : Array.isArray(content) ?
      content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('') : '';
    if (!output || output.length > 16_000) throw new ProbeError('invalid_sample');
    return output;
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
