import { readFreshCache, readStaleCache, writeCache } from "./cache";
import { isTooManyRequests } from "./http";
import { errorMessage } from "./percent";
import { createClaudeProviders } from "./providers/claude";
import { createCodexProviders } from "./providers/codex";
import { copilotProvider } from "./providers/copilot";
import { createCursorProviders } from "./providers/cursor";
import { createGeminiProviders } from "./providers/gemini";
import { windsurfProvider } from "./providers/windsurf";
import {
  DEFAULT_CACHE_TTL_MS,
  failedSnapshot,
  skippedSnapshot,
  type FetchAllOptions,
  type Provider,
  type ProviderSnapshot,
  type UsageReport,
} from "./types";

export async function getAllProviders(): Promise<Provider[]> {
  return [
    ...await createCursorProviders(),
    copilotProvider,
    ...await createClaudeProviders(),
    ...await createCodexProviders(),
    ...await createGeminiProviders(),
    windsurfProvider,
  ];
}

export const PROVIDER_IDS = ["cursor", "copilot", "claude", "codex", "gemini", "windsurf"];

async function selectProviders(only?: string[]): Promise<Provider[]> {
  const all = await getAllProviders();
  if (!only || only.length === 0 || only.includes("auto")) {
    return all;
  }
  const wanted = new Set(only.map((id) => id.toLowerCase()));
  return all.filter((p) => wanted.has(p.id) || wanted.has(p.baseId));
}

async function loadProvider(
  provider: Provider,
  options: FetchAllOptions,
  ttlMs: number
): Promise<ProviderSnapshot> {
  const available = await provider.detect(options);
  if (!available) {
    return skippedSnapshot(provider.id, provider.displayName, provider.accountId);
  }

  const fresh = readFreshCache(provider.id, ttlMs);
  if (fresh) {
    return fresh;
  }

  try {
    const snapshot = await provider.fetch(options);
    if (!snapshot.skipped && !snapshot.error) {
      writeCache(snapshot);
    }
    return snapshot;
  } catch (err) {
    if (isTooManyRequests(err)) {
      const stale = readStaleCache(provider.id);
      if (stale) {
        return stale;
      }
    }
    return failedSnapshot(
      provider.id,
      provider.displayName,
      errorMessage(err),
      { accountId: provider.accountId }
    );
  }
}

export async function fetchAll(options: FetchAllOptions = {}): Promise<UsageReport> {
  const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const selected = await selectProviders(options.only);
  const providers = await Promise.all(
    selected.map((provider) => loadProvider(provider, options, ttlMs))
  );
  const meters = providers
    .filter((p) => !p.skipped && !p.error)
    .flatMap((p) => p.meters);
  return {
    providers,
    meters,
    fetchedAt: Date.now(),
  };
}

export function visibleProviders(report: UsageReport): ProviderSnapshot[] {
  return report.providers.filter((p) => !p.skipped);
}
