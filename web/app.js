const el = id => document.getElementById(id);
const pageKey = document.querySelector('meta[name="gpt-degrade-page"]').content;
const format = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' });

const runLabels = { running: '检测中', completed: '已完成', failed: '检测失败', cancelled: '已停止' };
const rowLabels = {
  pending: '排队中', running: '检测中', healthy: '正常', non_luna: '未降智', degraded: '降智', unsure: '指纹未确认',
  failed: '检测失败', skipped: '已跳过', cancelled: '已取消',
};
const reasonLabels = {
  trace_unknown: '未识别', confirmed_luna: '两种指纹均确认 Luna', unconfirmed_luna: '仅一种指纹指向 Luna',
  stream_interrupted: '响应流中断', invalid_models: '模型不支持',
  http_529: '连续 529', fingerprint_mismatch: '指纹不符', invalid_sample: '有效样本不足',
  probe_limit: '探测次数达到上限', unconfirmed: '未确认', repeat_unconfirmed: '复测未确认差异',
  insufficient_margin_over_rival: '近似候选难区分', below_absolute_probability_floor: '相似度不足',
  outside_library_or_incompatible: '候选与未知来源区分度不足', unattributed: '未归因', scoring_error: '打分失败',
  account_paused: '账号已暂停', cancelled: '已停止', host_restarted: 'Magpie 已重启',
  no_targets: '没有可检测的账号', incomplete: '未处理完', timeout: '请求超时', rate_limited: '请求限流',
  other_model: '其他模型（非 Luna）',
  forbidden: '权限不足', admin_required: '缺少管理 Magpie 权限', gateway_unavailable: '网关暂不可用',
  upstream_error: '下游错误', request_rejected: '请求被拒绝', overloaded: '529 过载',
  account_unavailable: '账号信息不可用', invalid_response: '响应格式无效', invalid_catalog: '账号列表无效',
  write_unverified: '账号状态未确认', internal_error: '内部错误',
};
const errorMessages = {
  invalid_cron: '请填写有效的五字段 Cron 表达式。',
  invalid_models: '请至少勾选一个检测模型。',
  invalid_threshold: '连续 529 次数须为 1 到 10 的整数。',
  invalid_admin_key: '密钥格式不正确，请粘贴完整的 Magpie 网关密钥。',
  invalid_selection: '当前选择无效，请刷新后重试。',
  invalid_request: '请求无效。',
  admin_required: '还没有带「管理 Magpie」权限的密钥。',
  forbidden: '这把密钥没有「管理 Magpie · 仅本机」权限。',
  run_busy: '当前有检测或账号操作正在进行，请稍后再试。',
  gateway_unavailable: '暂时连接不上本机 Magpie 网关。',
};
const label = (table, value) => value == null ? '' : (table[value] ?? value);

const ADMIN_KEY_MASK = '****';

let state;
let initialized = false;
let selectedRun = '';
let selectedModels = new Set();
let formDirty = false;
let busy = false;
let polling = false;
let detailsRevision = 0;
let adminKeySaved = false;
let adminKeyMasked = false;

function notice(text) {
  el('notice').textContent = text;
  el('notice').hidden = !text;
}

function formatTime(value) {
  const number = Number(value);
  return Number.isFinite(number) ? format.format(new Date(number)) : '—';
}

function setConnection(connected) {
  const node = el('connection');
  node.hidden = false;
  node.dataset.status = connected ? 'connected' : 'unavailable';
  node.textContent = connected ? '已连接' : '连接失败';
}

async function send(op, params = {}, timeout = 45_000) {
  const response = await fetch('v1/page', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GPT-Degrade-Page': pageKey },
    body: JSON.stringify({ op, ...params }), signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json();
  if (response.status === 403 && data.error === 'page_expired') {
    notice('插件服务已重启，正在重新连接页面。');
    location.reload();
    throw new Error('页面连接已更新');
  }
  if (!response.ok) throw new Error(errorMessages[data.error] || label(reasonLabels, data.error) || '操作未完成，请检查 Magpie 连接与权限。');
  return data;
}

function cronValue() {
  return el('cron').value.trim().replace(/\s+/g, ' ');
}

function thresholdValue() {
  return Number(el('threshold').value);
}

function markDirty() {
  if (!initialized) return;
  formDirty = true;
  updateScheduleState();
}

function currentModels() {
  return [...selectedModels].sort();
}

function updateScheduleState() {
  if (!state) return;
  if (!initialized) return;
  if (formDirty) {
    el('scheduleState').textContent = '有未保存的设置：定时任务仍使用上次保存的值，立即检测使用当前勾选的模型和阈值。';
    return;
  }
  el('scheduleState').textContent = state.settings.cron
    ? `定时检测已开启（${state.settings.cron}，北京时间）。`
    : '定时检测未开启。';
}

function renderModelOptions(options, models) {
  selectedModels = new Set(models);
  const list = el('models');
  const signature = JSON.stringify(options);
  if (list.dataset.options === signature) {
    for (const input of list.querySelectorAll('input')) input.checked = selectedModels.has(input.value);
    return;
  }
  list.dataset.options = signature;
  list.replaceChildren(...options.map(id => {
    const item = document.createElement('label');
    item.className = 'model-option';
    const input = document.createElement('input');
    input.type = 'checkbox'; input.value = id; input.checked = selectedModels.has(id);
    input.onchange = () => {
      if (input.checked) selectedModels.add(id); else selectedModels.delete(id);
      markDirty();
    };
    const text = document.createElement('span');
    text.textContent = id;
    item.append(input, text);
    return item;
  }));
}

function syncForm(settings, options) {
  if (el('cron').value !== settings.cron) el('cron').value = settings.cron;
  if (el('threshold').value !== String(settings.threshold)) el('threshold').value = settings.threshold;
  renderModelOptions(options ?? [], settings.models ?? []);
}

function initializeForm(data) {
  el('cron').disabled = false;
  el('threshold').disabled = false;
  formDirty = false;
  initialized = true;
  syncForm(data.settings, data.modelOptions);
  updateScheduleState();
}

function showAdminKeyMask() {
  const input = el('adminKey');
  adminKeyMasked = true;
  input.type = 'text';
  input.value = ADMIN_KEY_MASK;
  input.dataset.masked = 'true';
}

function clearAdminKeyMask() {
  if (!adminKeyMasked) return;
  const input = el('adminKey');
  adminKeyMasked = false;
  input.type = 'password';
  input.value = '';
  delete input.dataset.masked;
}

function renderAdminKeyState(saved) {
  adminKeySaved = saved;
  const input = el('adminKey');
  if (document.activeElement === input) return;
  if (saved && !adminKeyMasked && !input.value.trim()) showAdminKeyMask();
  else if (!saved && adminKeyMasked) clearAdminKeyMask();
}

function updateManageState(data) {
  el('manageState').textContent = data.manage
    ? '已保存管理密钥。若停用或启用时提示权限不足，请确认它在 Magpie 中已设为「管理 Magpie · 仅本机」并处于启用状态。'
    : '尚未配置管理密钥：检测仍可运行，但不会自动停用账号。';
  renderAdminKeyState(Boolean(data.manage));
}

function updateRunState(data) {
  const progress = data.progress;
  if (data.active && progress) {
    el('runState').textContent = `正在检测：已完成 ${progress.completed}/${progress.total}，检测中 ${progress.running}，排队 ${progress.pending}。`;
    const bar = el('progress');
    bar.hidden = false;
    bar.max = Math.max(progress.total, 1);
    bar.value = progress.completed;
  } else if (data.busy) {
    el('runState').textContent = '正在处理暂停或恢复…';
    el('progress').hidden = true;
  } else {
    el('runState').textContent = '当前没有运行中的检测。';
    el('progress').hidden = true;
  }
}

function renderHistory(history) {
  const select = el('history');
  const signature = JSON.stringify(history.map(run => [run.id, run.startedAt, run.origin, run.status, run.total, run.counts?.degraded ?? 0]));
  if (select.dataset.signature !== signature) {
    if (!history.length) {
      const option = document.createElement('option');
      option.value = ''; option.textContent = '暂无记录';
      select.replaceChildren(option);
      select.disabled = true;
    } else {
      select.replaceChildren(...history.map(run => {
        const option = document.createElement('option');
        option.value = run.id;
        const origin = run.origin === 'scheduled' ? '定时' : run.origin === 'restored' ? '恢复后复检' : '手动';
        const parts = [formatTime(run.startedAt), origin, label(runLabels, run.status) || run.status];
        if (run.total) parts.push(`共 ${run.total}`);
        if (run.counts?.degraded) parts.push(`降智 ${run.counts.degraded}`);
        option.textContent = parts.join(' · ');
        return option;
      }));
      select.disabled = false;
    }
    select.dataset.signature = signature;
  }
  if (selectedRun) select.value = selectedRun;
}

function renderPaused(records) {
  const list = el('paused');
  el('pausedEmpty').hidden = records.length > 0;
  list.replaceChildren(...records.map(record => {
    const item = document.createElement('li');
    const text = document.createElement('span');
    const status = record.status === 'paused' ? '已暂停' : '待停用';
    const model = record.model ? ` · ${record.model.split('/').at(-1)}` : '';
    const reason = label(reasonLabels, record.reason);
    const failure = record.lastError ? ` · ${label(reasonLabels, record.lastError)}` : '';
    text.textContent = `${record.label} · ${status}${model}${reason ? ` · ${reason}` : ''} · 暂停于 ${formatTime(record.detectedAt)} · 恢复于 ${formatTime(record.expiresAt)}${failure}`;
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = record.status === 'paused' ? '立即启用' : '取消暂停'; button.disabled = busy;
    button.onclick = () => perform(async () => {
      await send('enable', { accountId: record.accountId });
      notice('账号已启用并移出暂停名单。');
      await refresh();
    });
    item.append(text, button);
    return item;
  }));
}

function renderRows(data) {
  const body = el('rows');
  body.replaceChildren();
  if (!data.run) {
    const row = body.insertRow().insertCell();
    row.colSpan = 4; row.className = 'empty'; row.textContent = '暂无检测批次';
    el('resultSummary').textContent = '';
    return;
  }
  const run = data.run;
  const counts = run.counts ?? {};
  const summary = [label(runLabels, run.status) || run.status];
  if (run.total) summary.push(`共 ${run.total}`);
  for (const [key, name] of [['healthy', '正常'], ['non_luna', '未降智'], ['degraded', '降智'], ['unsure', '指纹未确认'], ['failed', '失败'], ['skipped', '跳过'], ['running', '检测中'], ['pending', '排队中'], ['cancelled', '已取消']]) {
    if (counts[key]) summary.push(`${name} ${counts[key]}`);
  }
  if (run.reason) summary.push(label(reasonLabels, run.reason));
  el('resultSummary').textContent = summary.join(' · ');
  if (!data.rows.length) {
    const row = body.insertRow().insertCell();
    row.colSpan = 4; row.className = 'empty'; row.textContent = '这个批次没有检测记录';
    return;
  }
  for (const entry of data.rows) {
    const row = body.insertRow();
    const account = row.insertCell();
    account.textContent = entry.label;
    account.className = 'wide';
    const model = row.insertCell();
    model.textContent = entry.expected ?? entry.model ?? '—';
    model.className = 'wide';
    if (entry.model && entry.model !== entry.expected) model.title = entry.model;
    const rounds = entry.evidence ?? [];
    const printed = row.insertCell();
    printed.className = 'wide';
    if (!rounds.length) printed.textContent = '—';
    rounds.forEach(item => {
      const title = document.createElement('div');
      title.textContent = item.accepted ?? (item.candidate ? item.candidate + '（候选）' : '—');
      printed.append(title);
      const parts = [];
      if (item.method) parts.push(item.method);
      if (item.streak) parts.push('连续 ' + item.streak + ' 次 529');
      if (Number.isInteger(item.used)) parts.push(item.used + (item.method === 'TraceOne' ? ' 对' : ' 个数字'));
      if (item.reason && !item.accepted && item.reason !== entry.reason) parts.push(label(reasonLabels, item.reason));
      if (typeof item.score === 'number') parts.push('评分 ' + (item.score * 100).toFixed(1) + '%');
      if (!item.accepted && typeof item.unknown === 'number') parts.push('未知 ' + (item.unknown * 100).toFixed(1) + '%');
      if (parts.length) {
        const detail = document.createElement('span');
        detail.className = 'sub';
        detail.textContent = parts.join(' · ');
        printed.append(detail);
      }
    });
    const result = row.insertCell();
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.dataset.status = entry.status;
    pill.textContent = label(rowLabels, entry.status) || entry.status;
    result.append(pill);
    const reason = label(reasonLabels, entry.reason);
    if (reason) {
      const detail = document.createElement('span');
      detail.className = 'sub'; detail.textContent = reason;
      result.append(detail);
    }
  }
}

async function refreshDetails() {
  if (!selectedRun) { renderRows({ run: null, rows: [] }); return; }
  const requested = selectedRun;
  const revision = ++detailsRevision;
  const data = await send('details', { runId: requested });
  if (revision !== detailsRevision || selectedRun !== requested) return;
  renderRows(data);
}

async function refresh() {
  if (polling) return;
  polling = true;
  try {
    const data = await send('state');
    state = data;
    setConnection(true);
    if (!initialized) initializeForm(data);
    else if (!formDirty) syncForm(data.settings, data.modelOptions);
    updateManageState(data);
    updateScheduleState();
    updateRunState(data);
    renderPaused(data.paused ?? []);
    const history = data.history ?? [];
    if (!selectedRun || !history.some(run => run.id === selectedRun)) selectedRun = data.active || history[0]?.id || '';
    renderHistory(history);
    el('history').value = selectedRun;
    if (selectedRun) await refreshDetails(); else renderRows({ run: null, rows: [] });
    updateControls();
  } catch (error) {
    setConnection(false);
    if (!initialized) notice('读取页面状态失败，稍后会自动重试。');
    throw error;
  } finally {
    polling = false;
  }
}

function updateControls() {
  const ready = initialized && Boolean(state);
  const keyReady = !adminKeyMasked && Boolean(el('adminKey').value.trim());
  el('saveAdminKey').disabled = !ready || busy || !keyReady;
  el('saveSettings').disabled = !ready || busy;
  el('cron').disabled = !ready || busy;
  el('threshold').disabled = !ready || busy;
  for (const input of el('models').querySelectorAll('input')) input.disabled = !ready || busy;
  el('start').disabled = !ready || busy || Boolean(state?.active) || Boolean(state?.busy);
  el('stop').disabled = !ready || busy || !state?.active;
  for (const button of el('paused').querySelectorAll('button')) button.disabled = !ready || busy;
}

async function perform(action) {
  if (busy) return;
  busy = true;
  updateControls();
  try { await action(); }
  catch (error) { notice(error.message); }
  finally { busy = false; updateControls(); }
}

el('saveAdminKey').onclick = () => perform(async () => {
  if (adminKeyMasked) return;
  const key = el('adminKey').value.trim();
  if (!key) throw new Error('请粘贴管理 Magpie 的密钥。');
  const result = await send('adminKey', { key });
  clearAdminKeyMask();
  el('adminKey').value = '';
  adminKeySaved = Boolean(result.manage);
  if (adminKeySaved) showAdminKeyMask();
  notice(result.manage ? '管理密钥已保存，后续自动停用和启用会使用它。' : '密钥已保存。');
  await refresh();
});
el('adminKey').onfocus = () => {
  clearAdminKeyMask();
  updateControls();
};
el('adminKey').onblur = () => {
  const input = el('adminKey');
  if (!input.value.trim() && adminKeySaved) showAdminKeyMask();
  updateControls();
};
el('adminKey').oninput = () => updateControls();
el('adminKey').onkeydown = event => {
  if (event.key === 'Enter' && !adminKeyMasked) { event.preventDefault(); el('saveAdminKey').click(); }
};
el('cron').oninput = markDirty;
el('threshold').oninput = markDirty;
el('saveSettings').onclick = () => perform(async () => {
  const result = await send('save', { cron: cronValue(), models: currentModels(), threshold: thresholdValue() });
  if (state) state.settings = result.settings;
  formDirty = false;
  syncForm(result.settings, state?.modelOptions ?? []);
  updateScheduleState();
  notice('设置已保存。');
  await refresh();
});
el('start').onclick = () => perform(async () => {
  const result = await send('start', { models: currentModels(), threshold: thresholdValue() });
  selectedRun = result.runId;
  notice('已开始检测。');
  await refresh();
});
el('stop').onclick = () => perform(async () => {
  if (!state?.active) return;
  const result = await send('cancel', { runId: state.active });
  notice(result.stopped ? '已发送停止请求。' : '这个批次已经结束。');
  await refresh();
});
el('history').onchange = () => {
  selectedRun = el('history').value;
  refreshDetails().catch(error => notice(error.message));
};

const poll = () => { refresh().catch(() => {}); };
poll();
setInterval(poll, 3_000);
