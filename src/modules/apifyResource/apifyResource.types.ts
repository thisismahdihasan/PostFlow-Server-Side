export interface ApifyResource {
  resourceId: string;
  /** true / false, or null when the stored value is missing or invalid (unknown). */
  enabled: boolean | null;
  monthlyLimitUsd: number | null;
  usedUsd: number | null;
  remainingUsd: number | null;
  status: string | null;
  availableConcurrentSlots: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface ApifyBudgetTotal {
  /** Sum of known values only. */
  totalUsd: number;
  /** Number of accounts that contributed a known value. */
  knownCount: number;
}

export interface ApifyResourceSummary {
  totalAccounts: number;
  availableAccounts: number;
  /** Enabled accounts that are neither available nor budget-exhausted (includes insufficient credit). */
  issueAccounts: number;
  /** Enabled accounts with status BUDGET_EXHAUSTED. */
  exhaustedAccounts: number;
  /** Enabled accounts with status INSUFFICIENT_CREDIT (also counted in issueAccounts). */
  insufficientCreditAccounts: number;
  disabledAccounts: number;
  /** Accounts whose enabled flag is missing/invalid. Not counted as available, issue or disabled. */
  unknownStateAccounts: number;
  monthlyLimit: ApifyBudgetTotal;
  used: ApifyBudgetTotal;
  remaining: ApifyBudgetTotal;
  availableRemaining: ApifyBudgetTotal;
  /** False when any account has an unknown value, so totals are lower bounds. */
  budgetComplete: boolean;
}

export interface ApifyResourcesResponse {
  resources: ApifyResource[];
  summary: ApifyResourceSummary;
  /** Webhook fetch timestamp (not a health-check time). */
  fetchedAt: string;
}
