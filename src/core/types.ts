export type AccountId = string; // e.g. "default", "personal", "work", "acct_123"

export type Meter = {
  id: string; // e.g. "cursor:personal.free" or "claude:work.weekly"
  provider: string; // base provider id (cursor, claude, ...)
  accountId?: AccountId;
  label: string;
  usedPercent: number;
  used?: number;
  limit?: number;
  unit?: string;
  resetsAt?: number;
  breakdown?: { name: string; used: number }[];
};

export type ProviderSnapshot = {
  id: string; // now includes account: e.g. "cursor:personal"
  provider: string; // base provider (for grouping)
  accountId?: AccountId;
  displayName: string;
  skipped: boolean;
  error?: string;
  /** True when auth failed and the panel should show a sign-in CTA. */
  authError?: boolean;
  meters: Meter[];
  fetchedAt: number;
};

export type FetchContext = {
  githubToken?: string;
};

export type FetchAllOptions = FetchContext & {
  only?: string[];
  cacheTtlMs?: number;
};

export type UsageReport = {
  providers: ProviderSnapshot[];
  meters: Meter[];
  fetchedAt: number;
};

export type Provider = {
  id: string; // unique per account, e.g. "cursor:personal"
  baseId: string; // base provider like "cursor"
  accountId?: AccountId;
  displayName: string;
  detect(ctx: FetchContext): Promise<boolean>;
  fetch(ctx: FetchContext): Promise<ProviderSnapshot>;
};

export const DEFAULT_CACHE_TTL_MS = 60_000;

export function skippedSnapshot(
  id: string,
  displayName: string,
  accountId?: AccountId
): ProviderSnapshot {
  return {
    id,
    provider: id.split(":")[0] || id,
    accountId,
    displayName,
    skipped: true,
    meters: [],
    fetchedAt: Date.now(),
  };
}

export function failedSnapshot(
  id: string,
  displayName: string,
  error: string,
  options?: { authError?: boolean; accountId?: AccountId }
): ProviderSnapshot {
  return {
    id,
    provider: id.split(":")[0] || id,
    accountId: options?.accountId,
    displayName,
    skipped: false,
    error,
    authError: options?.authError,
    meters: [],
    fetchedAt: Date.now(),
  };
}

export function okSnapshot(
  id: string,
  displayName: string,
  meters: Meter[],
  accountId?: AccountId
): ProviderSnapshot {
  const baseProvider = id.split(":")[0] || id;
  return {
    id,
    provider: baseProvider,
    accountId,
    displayName,
    skipped: false,
    meters: meters.map(m => ({
      ...m,
      provider: baseProvider,
      accountId: m.accountId || accountId,
    })),
    fetchedAt: Date.now(),
  };
}
