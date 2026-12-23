import { execFile } from "child_process";
import * as fs from "fs";
import * as nodePath from "path";
import { promisify } from "util";
import { findBinary } from "../../cliTools";
import { HttpStatusError, postJson, rethrowRateLimit } from "../http";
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

const execFileAsync = promisify(execFile);

export const GEMINI_ID = "gemini";
export const GEMINI_DISPLAY = "Gemini";

export type AgyUsageBucket = {
  id?: string;
  name?: string;
  window?: string;
  remaining_fraction?: number;
  remainingFraction?: number;
  reset_time?: string | number;
  resetTime?: string | number;
};

export type AgyUsageGroup = {
  name?: string;
  buckets?: AgyUsageBucket[];
};

export type AgyUsageResponse = {
  status?: string;
  response?: string;
  command?: {
    name?: string;
    data?: {
      groups?: AgyUsageGroup[];
    };
  };
  groups?: AgyUsageGroup[];
};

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

function formatAgyWindow(bucket: AgyUsageBucket): string {
  const raw = (bucket.window ?? bucket.name ?? bucket.id ?? "").toLowerCase();
  if (raw.includes("5h") || raw.includes("five hour")) {
    return "5h";
  }
  if (raw.includes("week")) {
    return "Weekly";
  }
  return bucket.window || bucket.name || bucket.id || "Quota";
}

function formatAgyGroupPrefix(groupName: string): string {
  const lower = groupName.toLowerCase();
  if (!lower || lower.startsWith("gemini")) {
    return "";
  }
  if (lower.includes("claude") && lower.includes("gpt")) {
    return "Claude/GPT";
  }
  return groupName.replace(/\s*models$/i, "").trim();
}

function agyWindowOrder(bucket: AgyUsageBucket): number {
  const raw = (bucket.window ?? bucket.id ?? "").toLowerCase();
  if (raw.includes("5h")) {
    return 0;
  }
  if (raw.includes("week")) {
    return 1;
  }
  return 2;
}

export function parseAgyUsage(data: AgyUsageResponse): Meter[] {
  const groups = data.command?.data?.groups ?? data.groups ?? [];
  const meters: Meter[] = [];
  for (const [groupIndex, group] of groups.entries()) {
    const prefix = formatAgyGroupPrefix(group.name ?? "");
    const buckets = [...(group.buckets ?? [])].sort(
      (a, b) => agyWindowOrder(a) - agyWindowOrder(b)
    );
    for (const [bucketIndex, bucket] of buckets.entries()) {
      const fraction = bucket.remaining_fraction ?? bucket.remainingFraction;
      if (typeof fraction !== "number") {
        continue;
      }
      const windowLabel = formatAgyWindow(bucket);
      const label = prefix ? `${prefix} ${windowLabel}` : windowLabel;
      const slug = (bucket.id ?? `${groupIndex}-${bucketIndex}`).replace(
        /[^\w.-]+/g,
        "-"
      );
      meters.push({
        id: `gemini.${slug}`,
        provider: GEMINI_ID,
        label,
        usedPercent: clampPercent((1 - fraction) * 100),
        resetsAt: toMs(bucket.reset_time ?? bucket.resetTime ?? null) ?? undefined,
      });
    }
  }
  return meters.slice(0, 4);
}

const AGY_STATUS_TTL_MS = 5_000;
let cachedAgyStatus: { bin: string; signedIn: boolean; checkedAt: number } | null = null;

async function isAgySignedIn(bin: string): Promise<boolean> {
  if (
    cachedAgyStatus &&
    cachedAgyStatus.bin === bin &&
    Date.now() - cachedAgyStatus.checkedAt < AGY_STATUS_TTL_MS
  ) {
    return cachedAgyStatus.signedIn;
  }
  let signedIn = false;
  try {
    await execFileAsync(bin, ["login", "--status"], { timeout: 8000 });
    signedIn = true;
  } catch {
    signedIn = false;
  }
  cachedAgyStatus = { bin, signedIn, checkedAt: Date.now() };
  return signedIn;
}

function parseJsonFromStdout(stdout: string): AgyUsageResponse {
  const start = stdout.indexOf("{");
  const raw = start >= 0 ? stdout.slice(start) : stdout;
  return JSON.parse(raw) as AgyUsageResponse;
}

async function fetchAgyUsage(bin: string): Promise<Meter[]> {
  const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
    timeout: 25_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const parsed = parseJsonFromStdout(stdout);
  if (parsed.status && parsed.status !== "SUCCESS") {
    throw new Error(parsed.response || `agy usage failed (${parsed.status})`);
  }
  return parseAgyUsage(parsed);
}

export function getGeminiCreds(): GeminiCreds | null {
  if (!fileExists(credsPath())) {
    return null;
  }
  return readJsonFile<GeminiCreds>(credsPath());
}

async function detect(_ctx: FetchContext): Promise<boolean> {
  const agyBin = await findBinary("agy");
  if (agyBin && (await isAgySignedIn(agyBin))) {
    return true;
  }
  const creds = getGeminiCreds();
  return Boolean(creds?.access_token || creds?.refresh_token);
}

type CodeAssistResolution = {
  project?: string;
  ineligibleReason?: string;
};

type LoadCodeAssistResponse = {
  cloudaicompanionProject?: string | { id?: string };
  ineligibleTiers?: Array<{ reasonCode?: string; reasonMessage?: string }>;
};

function extractProjectId(
  value: LoadCodeAssistResponse["cloudaicompanionProject"]
): string | undefined {
  if (typeof value === "string" && value) {
    return value;
  }
  if (value && typeof value === "object" && typeof value.id === "string" && value.id) {
    return value.id;
  }
  return undefined;
}

async function resolveGeminiProject(token: string): Promise<CodeAssistResolution> {
  const fromEnv =
    process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID;
  if (fromEnv) {
    return { project: fromEnv };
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
    )) as LoadCodeAssistResponse;
    const project = extractProjectId(res.cloudaicompanionProject);
    const ineligibleReason = res.ineligibleTiers?.[0]?.reasonMessage;
    return { project, ineligibleReason };
  } catch (err) {
    rethrowRateLimit(err);
    return {};
  }
}

async function fetchLegacyGeminiQuota(): Promise<ProviderSnapshot> {
  const initial = getGeminiCreds();
  if (!initial) {
    return failedSnapshot(
      GEMINI_ID,
      GEMINI_DISPLAY,
      "Gemini credentials not found."
    );
  }
  let creds: GeminiCreds;
  try {
    creds = await refreshAccessToken(initial);
  } catch (err) {
    rethrowRateLimit(err);
    return failedSnapshot(GEMINI_ID, GEMINI_DISPLAY, errorMessage(err), {
      authError: true,
    });
  }
  const token = creds.access_token;
  if (!token) {
    return failedSnapshot(GEMINI_ID, GEMINI_DISPLAY, "Gemini access token missing.", {
      authError: true,
    });
  }
  const resolved = await resolveGeminiProject(token);
  try {
    const data = (await postJson(
      "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota",
      { Authorization: `Bearer ${token}` },
      resolved.project ? { project: resolved.project } : {}
    )) as GeminiQuotaResponse;
    return okSnapshot(GEMINI_ID, GEMINI_DISPLAY, parseGeminiQuota(data));
  } catch (err) {
    rethrowRateLimit(err);
    const isAuth =
      err instanceof HttpStatusError && (err.status === 401 || err.status === 403);
    const message = resolved.ineligibleReason || errorMessage(err);
    return failedSnapshot(GEMINI_ID, GEMINI_DISPLAY, message, {
      authError: isAuth || Boolean(resolved.ineligibleReason),
    });
  }
}

async function fetchSnapshot(_ctx: FetchContext): Promise<ProviderSnapshot> {
  try {
    const agyBin = await findBinary("agy");
    if (agyBin && (await isAgySignedIn(agyBin))) {
      const meters = await fetchAgyUsage(agyBin);
      return okSnapshot(GEMINI_ID, GEMINI_DISPLAY, meters);
    }
    return await fetchLegacyGeminiQuota();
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
