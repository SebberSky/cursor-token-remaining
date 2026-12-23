import * as fs from "fs";
import * as nodePath from "path";
import { findBinary } from "../../cliTools";
import { postJson, rethrowRateLimit } from "../http";
import {
  deleteFile,
  fileExists,
  homeDir,
  readJsonFile,
  writeJsonFile,
} from "../paths";
import {
  clampPercent,
  errorMessage,
  toMs,
} from "../percent";
import {
  failedSnapshot,
  okSnapshot,
  type FetchContext,
  type Meter,
  type Provider,
  type ProviderSnapshot,
} from "../types";

export const GEMINI_ID = "gemini";
export const GEMINI_DISPLAY = "Gemini";

type GeminiCreds = {
  access_token?: string;
  refresh_token?: string;
  expiry_date?: number;
  token_type?: string;
  id_token?: string;
};

type QuotaBucket = {
  modelId?: string;
  model_id?: string;
  remainingFraction?: number;
  remaining_fraction?: number;
  remainingAmount?: number;
  resetTime?: string | number;
  reset_time?: string | number;
};

export type GeminiQuotaResponse = Record<string, unknown>;

export function geminiCredsPath(): string {
  return nodePath.join(homeDir(), ".gemini", "oauth_creds.json");
}

function credsPath(): string {
  return geminiCredsPath();
}

export type GeminiOAuthClient = { id: string; secret: string };

const OAUTH_CLIENT_ID_RE = /OAUTH_CLIENT_ID\s*=\s*["']([^"']+)["']/;
const OAUTH_CLIENT_SECRET_RE = /OAUTH_CLIENT_SECRET\s*=\s*["']([^"']+)["']/;

let cachedCliOAuthClient: GeminiOAuthClient | null = null;

export function extractGeminiOAuthClientFromSource(
  source: string
): GeminiOAuthClient | null {
  const idMatch = source.match(OAUTH_CLIENT_ID_RE);
  const secretMatch = source.match(OAUTH_CLIENT_SECRET_RE);
  const id = idMatch?.[1]?.trim();
  const secret = secretMatch?.[1]?.trim();
  if (!id || !secret) {
    return null;
  }
  return { id, secret };
}

function candidateGeminiBins(explicitBin?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string | undefined) => {
    if (!candidate || seen.has(candidate)) {
      return;
    }
    seen.add(candidate);
    out.push(candidate);
  };
  const binName = process.platform === "win32" ? "gemini.cmd" : "gemini";
  push(explicitBin);
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(nodePath.delimiter)) {
    if (dir) {
      push(nodePath.join(dir, binName));
    }
  }
  for (const dir of [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    nodePath.join(homeDir(), ".local", "bin"),
    nodePath.join(homeDir(), ".npm-global", "bin"),
    ...(process.platform === "win32" && process.env.APPDATA
      ? [nodePath.join(process.env.APPDATA, "npm")]
      : []),
  ]) {
    push(nodePath.join(dir, binName));
  }
  return out;
}

function readGeminiClientFromDir(dir: string): GeminiOAuthClient | null {
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
      .map((entry) => {
        const fullPath = nodePath.join(dir, entry.name);
        let size = 0;
        try {
          size = fs.statSync(fullPath).size;
        } catch {
          size = 0;
        }
        return { fullPath, name: entry.name, size };
      })
      .sort((a, b) => {
        const aChunk = a.name.startsWith("chunk-") ? 1 : 0;
        const bChunk = b.name.startsWith("chunk-") ? 1 : 0;
        if (aChunk !== bChunk) {
          return bChunk - aChunk;
        }
        return b.size - a.size;
      });
    for (const entry of entries) {
      try {
        const client = extractGeminiOAuthClientFromSource(
          fs.readFileSync(entry.fullPath, "utf8")
        );
        if (client) {
          return client;
        }
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  return null;
}

const NODE_MODULES_DIR = "node_modules";
const GOOGLE_SCOPE_DIR = "@google";
const GEMINI_CLI_DIR = "gemini-cli";
const GEMINI_CORE_DIR = "gemini-cli-core";
const OAUTH_CORE_REL_PATH = ["dist", "src", "code_assist", "oauth2.js"] as const;

function tryReadGeminiClientFile(filePath: string): GeminiOAuthClient | null {
  if (!fileExists(filePath)) {
    return null;
  }
  try {
    return extractGeminiOAuthClientFromSource(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function resolveRealBin(candidate: string): string {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
}

function discoverClientFromBin(candidate: string): GeminiOAuthClient | null {
  if (!fileExists(candidate)) {
    return null;
  }
  const binDir = nodePath.dirname(resolveRealBin(candidate));
  const pkgRoot = nodePath.dirname(binDir);
  const globalCliRoot = nodePath.join(
    binDir,
    NODE_MODULES_DIR,
    GOOGLE_SCOPE_DIR,
    GEMINI_CLI_DIR
  );
  const directCandidates = [
    nodePath.join(
      pkgRoot,
      NODE_MODULES_DIR,
      GOOGLE_SCOPE_DIR,
      GEMINI_CORE_DIR,
      ...OAUTH_CORE_REL_PATH
    ),
    nodePath.join(pkgRoot, ...OAUTH_CORE_REL_PATH),
    nodePath.join(
      globalCliRoot,
      NODE_MODULES_DIR,
      GOOGLE_SCOPE_DIR,
      GEMINI_CORE_DIR,
      ...OAUTH_CORE_REL_PATH
    ),
  ];
  for (const file of directCandidates) {
    const found = tryReadGeminiClientFile(file);
    if (found) {
      return found;
    }
  }
  const bundleDirs = [binDir, nodePath.join(globalCliRoot, "bundle")];
  for (const dir of bundleDirs) {
    const fromBundle = readGeminiClientFromDir(dir);
    if (fromBundle) {
      return fromBundle;
    }
  }
  return null;
}

function discoverGeminiCliOAuthClient(
  explicitBin?: string
): GeminiOAuthClient | null {
  for (const candidate of candidateGeminiBins(explicitBin)) {
    const found = discoverClientFromBin(candidate);
    if (found) {
      return found;
    }
  }
  return null;
}

export function geminiOAuthClient(explicitBin?: string): GeminiOAuthClient | null {
  const id = process.env.GEMINI_OAUTH_CLIENT_ID;
  const secret = process.env.GEMINI_OAUTH_CLIENT_SECRET;
  if (id && secret) {
    return { id, secret };
  }
  if (!explicitBin && cachedCliOAuthClient) {
    return cachedCliOAuthClient;
  }
  const discovered = discoverGeminiCliOAuthClient(explicitBin);
  if (discovered) {
    cachedCliOAuthClient = discovered;
  }
  return discovered;
}

async function resolveGeminiOAuthClient(): Promise<GeminiOAuthClient | null> {
  const direct = geminiOAuthClient();
  if (direct) {
    return direct;
  }
  const bin = await findBinary("gemini");
  return bin ? geminiOAuthClient(bin) : null;
}

export function saveGeminiCreds(creds: GeminiCreds): void {
  writeJsonFile(credsPath(), creds);
}

export function clearGeminiCreds(): void {
  deleteFile(credsPath());
}

function collectBuckets(node: unknown, out: QuotaBucket[]): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectBuckets(item, out);
    }
    return;
  }
  if (!node || typeof node !== "object") {
    return;
  }
  const rec = node as Record<string, unknown>;
  if (
    "remainingFraction" in rec ||
    "remaining_fraction" in rec ||
    "remainingAmount" in rec
  ) {
    out.push(rec as QuotaBucket);
    return;
  }
  for (const value of Object.values(rec)) {
    collectBuckets(value, out);
  }
}

function modelLabel(bucket: QuotaBucket): string {
  const id = String(bucket.modelId ?? bucket.model_id ?? "model");
  return id.replace(/^models\//, "").replace(/^gemini-?/i, "Gemini ");
}

export function parseGeminiQuota(data: GeminiQuotaResponse): Meter[] {
  const buckets: QuotaBucket[] = [];
  collectBuckets(data, buckets);
  const meters: Meter[] = buckets
    .map((bucket, index) => {
      const fractionRaw = bucket.remainingFraction ?? bucket.remaining_fraction;
      if (typeof fractionRaw !== "number") {
        return null;
      }
      const modelId = String(bucket.modelId ?? bucket.model_id ?? `model${index}`);
      const meter: Meter = {
        id: `gemini.${modelId.replace(/[^\w.-]+/g, "-")}`,
        provider: GEMINI_ID,
        label: modelLabel(bucket),
        usedPercent: clampPercent((1 - fractionRaw) * 100),
        resetsAt: toMs(bucket.resetTime ?? bucket.reset_time ?? null) ?? undefined,
      };
      return meter;
    })
    .filter((row): row is Meter => row != null)
    .sort((a, b) => b.usedPercent - a.usedPercent)
    .slice(0, 4);
  return meters;
}

async function refreshAccessToken(creds: GeminiCreds): Promise<GeminiCreds> {
  if (!creds.refresh_token) {
    return creds;
  }
  const expired =
    typeof creds.expiry_date === "number" && creds.expiry_date < Date.now() + 60_000;
  if (!expired && creds.access_token) {
    return creds;
  }
  const client = await resolveGeminiOAuthClient();
  if (!client) {
    return creds;
  }
  const body = new URLSearchParams({
    client_id: client.id,
    client_secret: client.secret,
    refresh_token: creds.refresh_token,
    grant_type: "refresh_token",
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    throw new Error(`Gemini token refresh ${res.status}`);
  }
  const json = (await res.json()) as {
    access_token?: string;
    expires_in?: number;
    id_token?: string;
  };
  const next: GeminiCreds = {
    ...creds,
    access_token: json.access_token ?? creds.access_token,
    id_token: json.id_token ?? creds.id_token,
    expiry_date:
      typeof json.expires_in === "number"
        ? Date.now() + json.expires_in * 1000
        : creds.expiry_date,
  };
  writeJsonFile(credsPath(), next);
  return next;
}

export function getGeminiCreds(): GeminiCreds | null {
  if (!fileExists(credsPath())) {
    return null;
  }
  return readJsonFile<GeminiCreds>(credsPath());
}

async function detect(_ctx: FetchContext): Promise<boolean> {
  const creds = getGeminiCreds();
  return Boolean(creds?.access_token || creds?.refresh_token);
}

async function resolveGeminiProject(token: string): Promise<string | undefined> {
  const fromEnv =
    process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID;
  if (fromEnv) {
    return fromEnv;
  }
  try {
    const res = (await postJson(
      "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      { Authorization: `Bearer ${token}` },
      {
        metadata: {
          ideType: "IDE_UNSPECIFIED",
          platform: "PLATFORM_UNSPECIFIED",
          pluginType: "GEMINI",
        },
      }
    )) as { cloudaicompanionProject?: string | { id?: string } };
    if (
      typeof res.cloudaicompanionProject === "string" &&
      res.cloudaicompanionProject
    ) {
      return res.cloudaicompanionProject;
    }
    if (
      res.cloudaicompanionProject &&
      typeof res.cloudaicompanionProject === "object" &&
      typeof res.cloudaicompanionProject.id === "string" &&
      res.cloudaicompanionProject.id
    ) {
      return res.cloudaicompanionProject.id;
    }
  } catch (err) {
    rethrowRateLimit(err);
    return undefined;
  }
  return undefined;
}

async function fetchSnapshot(_ctx: FetchContext): Promise<ProviderSnapshot> {
  try {
    const initial = getGeminiCreds();
    if (!initial) {
      return failedSnapshot(
        GEMINI_ID,
        GEMINI_DISPLAY,
        "Gemini CLI credentials not found."
      );
    }
    const creds = await refreshAccessToken(initial);
    const token = creds.access_token;
    if (!token) {
      return failedSnapshot(GEMINI_ID, GEMINI_DISPLAY, "Gemini access token missing.");
    }
    const project = await resolveGeminiProject(token);
    const data = (await postJson(
      "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota",
      { Authorization: `Bearer ${token}` },
      project ? { project } : {}
    )) as GeminiQuotaResponse;
    return okSnapshot(GEMINI_ID, GEMINI_DISPLAY, parseGeminiQuota(data));
  } catch (err) {
    rethrowRateLimit(err);
    return failedSnapshot(GEMINI_ID, GEMINI_DISPLAY, errorMessage(err));
  }
}

export const geminiProvider: Provider = {
  id: GEMINI_ID,
  baseId: GEMINI_ID,
  displayName: GEMINI_DISPLAY,
  detect,
  fetch: fetchSnapshot,
};

export async function createGeminiProviders(): Promise<Provider[]> {
  return [geminiProvider];
}
