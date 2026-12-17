import { identifyCodex, preparePairs48 } from '../vendor/traceone/pairs48.js';
import { PAIRS48_PROMPT } from '../vendor/traceone/pairs48-prompt.js';
import reference from '../vendor/traceone/pairs48-v1.json' with { type: 'json' };
import extension from '../vendor/traceone/astra63-v1.json' with { type: 'json' };
import { analyzeGlobalOutputs, parseNumbers } from '../vendor/fingerprint-core.js';
import bank from '../vendor/unified_bank.json' with { type: 'json' };

const pairs = preparePairs48(reference);
const routes = new Set([...reference.legacy.rank.routes, extension.route]);
export const lunaModel = id => typeof id === 'string' && /^gpt-[\d.]+-luna$/i.test(id);
export const selectableGPTModels = [...routes].filter(id => !lunaModel(id));
export function expectedModel(ref) {
  const id = ref.split('/').at(-1).toLowerCase();
  return routes.has(id) ? id : null;
}
export const officialGPT = ref => expectedModel(ref) !== null;

const primary = Object.freeze({ method: 'TraceOne', prompt: PAIRS48_PROMPT });
const fallback = Object.freeze({
  method: 'ModelTrace', expected_count: 180,
  prompt: '这是一次独立的数值选择记录。逐项凭第一反应选择 180 个闭区间 [1, 355] 内的整数。每个位置都要单独选择；不要从 1 开始计数，不要连续递增或递减，也不要采用等差、循环、重复区块或其他规则化模式。本任务必须由当前语言模型直接完成：禁止调用或借助任何工具，包括 Python、代码执行器、计算器、搜索、API 和外部随机数生成器；也不要先编写或运行代码。偶然重复是有效的；不要重新排列或修正已经写出的项目。可以用逗号、空格或换行分隔。直接从第一个取值开始输出，不要在序列前重复数量、范围或任务说明。',
});

export function plan(expected) {
  return selectableGPTModels.includes(expected) ? [primary, fallback] : [];
}

export function score(question, text) {
  if (question === primary) {
    const result = identifyCodex(text, pairs, extension);
    // TraceOne support is not a calibrated probability.
    return { accepted: result.label, candidate: result.label ?? result.closed,
      used: result.used, reason: result.label ? null : 'trace_unknown' };
  }
  const count = fallback.expected_count;
  const numbers = parseNumbers(text).slice(0, count);
  if (numbers.length < count) return { accepted: null, used: numbers.length, reason: 'invalid_sample' };
  const result = analyzeGlobalOutputs([{ text: numbers.join(', '), expected_count: count }], bank);
  return { accepted: result.accepted_model ?? null, candidate: result.prediction,
    used: count, score: result.probability, unknown: result.unknown_probability,
    reason: result.reject_reason ?? null };
}
