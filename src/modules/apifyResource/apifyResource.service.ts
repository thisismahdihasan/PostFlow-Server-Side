import { env } from '../../config/env';
import {
  ApifyBudgetTotal,
  ApifyResource,
  ApifyResourcesResponse,
  ApifyResourceSummary,
} from './apifyResource.types';

const REQUEST_TIMEOUT_MS = 10000;
const REFRESH_TIMEOUT_MS = 30000;
const MAX_RESOURCES = 200;

const serviceError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

const toNumberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const toStringOrNull = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
};

const toIsoOrNull = (value: unknown): string | null => {
  const str = toStringOrNull(value, 64);
  return str && !Number.isNaN(Date.parse(str)) ? str : null;
};

/** Strips anything that looks like a credential before an error string reaches the client. */
export const sanitizeErrorMessage = (value: unknown): string | null => {
  const str = toStringOrNull(value, 1000);
  if (!str) return null;
  const cleaned = str
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bapify_api_[A-Za-z0-9]+/gi, '[redacted]')
    .replace(/\b(token|api[_-]?key|secret|password|authorization)(\s*[=:]\s*)\S+/gi, '$1$2[redacted]')
    .replace(/https?:\/\/\S+/gi, '[link removed]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .trim();
  return cleaned ? cleaned.slice(0, 300) : null;
};

export const normalizeResource = (raw: unknown): ApifyResource | null => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const resourceId = toStringOrNull(r.resourceId, 100);
  if (!resourceId) return null;

  return {
    resourceId,
    enabled: typeof r.enabled === 'boolean' ? r.enabled : null,
    monthlyLimitUsd: toNumberOrNull(r.monthlyLimitUsd),
    usedUsd: toNumberOrNull(r.usedUsd),
    remainingUsd: toNumberOrNull(r.remainingUsd),
    status: toStringOrNull(r.status, 60),
    availableConcurrentSlots: toNumberOrNull(r.availableConcurrentSlots),
    lastCheckedAt: toIsoOrNull(r.lastCheckedAt),
    lastError: sanitizeErrorMessage(r.lastError),
  };
};

const sumKnown = (
  items: ApifyResource[],
  pick: (r: ApifyResource) => number | null
): ApifyBudgetTotal => {
  let totalUsd = 0;
  let knownCount = 0;
  for (const item of items) {
    const v = pick(item);
    if (v !== null) {
      totalUsd += v;
      knownCount += 1;
    }
  }
  return { totalUsd, knownCount };
};

export const computeSummary = (resources: ApifyResource[]): ApifyResourceSummary => {
  const enabled = resources.filter((r) => r.enabled === true);
  const available = enabled.filter((r) => r.status === 'AVAILABLE');
  const exhausted = enabled.filter((r) => r.status === 'BUDGET_EXHAUSTED');
  const insufficient = enabled.filter((r) => r.status === 'INSUFFICIENT_CREDIT');

  const monthlyLimit = sumKnown(resources, (r) => r.monthlyLimitUsd);
  const used = sumKnown(resources, (r) => r.usedUsd);
  const remaining = sumKnown(resources, (r) => r.remainingUsd);
  const availableRemaining = sumKnown(available, (r) => r.remainingUsd);
  const total = resources.length;

  return {
    totalAccounts: total,
    availableAccounts: available.length,
    issueAccounts: enabled.length - available.length - exhausted.length,
    exhaustedAccounts: exhausted.length,
    insufficientCreditAccounts: insufficient.length,
    disabledAccounts: resources.filter((r) => r.enabled === false).length,
    unknownStateAccounts: resources.filter((r) => r.enabled === null).length,
    monthlyLimit,
    used,
    remaining,
    availableRemaining,
    budgetComplete:
      monthlyLimit.knownCount === total &&
      used.knownCount === total &&
      remaining.knownCount === total &&
      availableRemaining.knownCount === available.length,
  };
};

const callWebhook = async (
  method: 'GET' | 'POST',
  url: string,
  key: string,
  timeoutMs: number
): Promise<ApifyResourcesResponse> => {
  if (!url || !key) {
    throw serviceError(503, 'Apify resource monitoring is not configured on the server.');
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: { 'x-postflow-monitor-key': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error: any) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw serviceError(504, 'Apify resource data source timed out.');
    }
    throw serviceError(502, 'Apify resource data source is unavailable.');
  }

  // Upstream 401/403 deliberately become 502 so the client does not sign the user out.
  if (!response.ok) {
    throw serviceError(502, 'Apify resource data source is unavailable.');
  }

  let body: any;
  try {
    body = await response.json();
  } catch {
    throw serviceError(502, 'Apify resource data source returned an invalid response.');
  }

  if (!body || typeof body !== 'object' || !Array.isArray(body.resources)) {
    throw serviceError(502, 'Apify resource data source returned an invalid response.');
  }

  const resources = body.resources
    .slice(0, MAX_RESOURCES)
    .map(normalizeResource)
    .filter((r: ApifyResource | null): r is ApifyResource => r !== null);

  return {
    resources,
    summary: computeSummary(resources),
    fetchedAt: toIsoOrNull(body.fetchedAt) ?? new Date().toISOString(),
  };
};

export const getApifyResources = (): Promise<ApifyResourcesResponse> =>
  callWebhook(
    'GET',
    env.N8N_APIFY_MONITOR_WEBHOOK_URL,
    env.N8N_APIFY_MONITOR_WEBHOOK_KEY,
    REQUEST_TIMEOUT_MS
  );

// Concurrent refresh requests share one in-flight health check (per server instance).
let refreshInFlight: Promise<ApifyResourcesResponse> | null = null;

export const refreshApifyResources = (): Promise<ApifyResourcesResponse> => {
  if (!refreshInFlight) {
    refreshInFlight = callWebhook(
      'POST',
      env.N8N_APIFY_MONITOR_REFRESH_WEBHOOK_URL,
      env.N8N_APIFY_MONITOR_WEBHOOK_KEY,
      REFRESH_TIMEOUT_MS
    ).finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
};
