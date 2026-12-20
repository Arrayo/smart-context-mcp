import { countTokens } from '../tokenCounter.js';
import { projectRoot } from './runtime-config.js';

export const normalizeTokenBudget = (value) => {
  if (Number.isFinite(value) && value >= 1) {
    return { maxTokens: Math.floor(value), shared: false };
  }

  if (!value || typeof value !== 'object') {
    return null;
  }

  const maxTokens = Number.isFinite(value.maxTokens) && value.maxTokens >= 1
    ? Math.floor(value.maxTokens)
    : null;

  if (!maxTokens) {
    return null;
  }

  const normalized = {
    maxTokens,
    shared: Boolean(value.shared || value.id),
  };

  if (typeof value.id === 'string' && value.id.trim()) {
    normalized.id = value.id.trim();
  }

  return normalized;
};

export const resolveBudgetMaxTokens = (maxTokens, tokenBudget) => {
  if (Number.isFinite(maxTokens) && maxTokens >= 1) {
    return maxTokens;
  }

  return normalizeTokenBudget(tokenBudget)?.maxTokens;
};

const sharedTaskBudgets = new Map();

const getSharedBudgetKey = (tokenBudget, fallbackKey = null) => {
  const normalized = normalizeTokenBudget(tokenBudget);
  if (!normalized?.shared) return null;
  if (normalized.id) return JSON.stringify([projectRoot, normalized.id]);
  if (typeof fallbackKey === 'string' && fallbackKey.trim()) return JSON.stringify([projectRoot, fallbackKey.trim()]);
  return null;
};

const ensureSharedBudgetState = (normalizedTokenBudget, fallbackKey = null) => {
  const sharedKey = getSharedBudgetKey(normalizedTokenBudget, fallbackKey);
  if (!sharedKey) {
    return { sharedKey: null, state: null };
  }

  const existing = sharedTaskBudgets.get(sharedKey);
  if (!existing) {
    const next = {
      maxTokens: normalizedTokenBudget.maxTokens,
      remainingBudget: normalizedTokenBudget.maxTokens,
    };
    sharedTaskBudgets.set(sharedKey, next);
    return { sharedKey, state: next };
  }

  return { sharedKey, state: existing };
};

export const resolveTokenBudgetWindow = ({ maxTokens, tokenBudget, fallbackKey = null } = {}) => {
  const normalized = normalizeTokenBudget(tokenBudget);
  const explicitMaxTokens = Number.isFinite(maxTokens) && maxTokens >= 1 ? Math.floor(maxTokens) : null;
  const baseMaxTokens = explicitMaxTokens ?? normalized?.maxTokens ?? null;

  if (!normalized) {
    return {
      normalized: null,
      sharedKey: null,
      remainingBudget: null,
      effectiveMaxTokens: baseMaxTokens,
    };
  }

  const { sharedKey, state } = ensureSharedBudgetState(normalized, fallbackKey);
  const remainingBudget = sharedKey ? Math.min(state.remainingBudget, normalized.maxTokens) : normalized.maxTokens;
  const effectiveMaxTokens = baseMaxTokens == null
    ? remainingBudget
    : Math.min(baseMaxTokens, remainingBudget);

  return {
    normalized,
    sharedKey,
    remainingBudget,
    effectiveMaxTokens,
  };
};

export const peekRemainingBudget = ({ tokenBudget, fallbackKey = null } = {}) =>
  resolveTokenBudgetWindow({ tokenBudget, fallbackKey }).remainingBudget;

export const consumeTokenBudget = ({ tokenBudget, usedTokens = 0, fallbackKey = null } = {}) => {
  const normalized = normalizeTokenBudget(tokenBudget);
  if (!normalized) {
    return null;
  }

  const consumed = Math.max(0, Math.floor(usedTokens));
  const { sharedKey, state } = ensureSharedBudgetState(normalized, fallbackKey);

  if (!sharedKey) {
    return Math.max(0, normalized.maxTokens - consumed);
  }

  state.remainingBudget = Math.max(0, state.remainingBudget - consumed);
  sharedTaskBudgets.set(sharedKey, state);
  return state.remainingBudget;
};

export const clearTaskBudgets = () => sharedTaskBudgets.clear();

// Settle at the delivery boundary, synchronously, against the latest remaining
// allowance. A minimal error envelope is the documented exception for tiny budgets.
export const settleResponseBudget = (result, { tokenBudget, maxTokens, compact, empty = {} } = {}) => {
  const window = resolveTokenBudgetWindow({ tokenBudget, maxTokens });
  if (!window.normalized) return result;
  const limit = window.effectiveMaxTokens;
  const remaining = window.remainingBudget;
  const tokens = value => countTokens(JSON.stringify(value));
  const decorate = value => ({ ...value, taskBudget: window.normalized, remainingBudget: remaining });
  let value = decorate(result);
  if (tokens(value) > limit && compact && limit > 0) value = decorate(compact(value, limit));
  if (tokens(value) > limit) value = decorate({ success: false, error: 'Response budget exhausted or too small', ...empty });
  if (tokens(value) > limit) {
    consumeTokenBudget({ tokenBudget, usedTokens: limit });
    return { ...value, remainingBudget: Math.max(0, remaining - limit), budgetApplied: true };
  }
  // Stabilize the token count including the balance field. Reserve the largest
  // observed count to avoid a digit-boundary undercharge.
  let used = tokens(value);
  for (let i = 0; i < 4; i++) {
    value.remainingBudget = Math.max(0, remaining - used);
    const next = tokens(value);
    if (next <= used) break;
    used = next;
  }
  if (used > limit) {
    consumeTokenBudget({ tokenBudget, usedTokens: limit });
    return { success: false, error: 'Response budget too small', ...empty,
      taskBudget: window.normalized, remainingBudget: Math.max(0, remaining - limit) };
  }
  value.remainingBudget = consumeTokenBudget({ tokenBudget, usedTokens: used });
  return value;
};
