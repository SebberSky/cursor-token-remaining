import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseClaudeUsage } from "./providers/claude";
import { parseCodexUsage } from "./providers/codex";
import { parseCopilotQuota } from "./providers/copilot";
import { cursorUsageToSnapshot, parseCursorUsage } from "./providers/cursor";
import {
  extractGeminiOAuthClientFromSource,
  geminiOAuthClient,
  parseAgyUsage,
  parseGeminiQuota,
} from "./providers/gemini";
import { parseWindsurfStatus } from "./providers/windsurf";
import { isNewerVersion, parseSemver } from "./semver";
import {
  decryptCursorSafeStorageValue,
  isPlaintextCursorBearer,
  isSealedCursorToken,
} from "./cursorAuth";
import { filterPanelGroups, filterVisible, hiddenFromPicked } from "./visibility";
import * as crypto from "crypto";
import {
  claudeAuthorizeUrl,
  createPkce,
  parseClaudePasteCode,
} from "./oauth";
import { chatgptAccountId, parseCodexAuthData } from "./providers/codex";
import { loginCommand } from "../cliTools";
import {
  formatClaudePlan,
  formatCodexPlan,
  formatCopilotPlan,
  titled,
  windowLabelFromSeconds,
} from "./plan";
import { formatResetIn } from "./format";

describe("parseCursorUsage", () => {
  it("maps free/api percents and agent buckets", () => {
    const usage = parseCursorUsage(
      {
        billingCycleEnd: 1_700_000_000_000,
        planUsage: {
          autoPercentUsed: 42.4,
          apiPercentUsed: 10,
          limit: 2000,
        },
        autoBucketModels: ["composer"],
      },
      [
        { modelIntent: "composer", totalCents: 400, tier: 2 },
        { modelIntent: "gpt-4.1", totalCents: 200, tier: 1 },
      ]
    );
    assert.equal(usage.freePercent, 42.4);
    assert.equal(usage.apiPercent, 10);
    assert.equal(usage.freeUsedCents, 848);
    assert.equal(usage.agents[0]?.name, "composer");
    assert.equal(usage.agents[0]?.isFree, true);
    assert.equal(usage.agents[1]?.isFree, false);
  });

  it("omits cursor.api when apiPercentUsed is absent (Grok/merged plan)", () => {
    const usage = parseCursorUsage({
      billingCycleEnd: "1798088890837",
      planUsage: {
        autoPercentUsed: 100,
        totalPercentUsed: 100,
      },
      autoBucketModels: ["default"],
    });
    assert.equal(usage.hasFree, true);
    assert.equal(usage.hasApi, false);
    const snap = cursorUsageToSnapshot(usage);
    assert.deepEqual(
      snap.meters.map((m) => m.id),
      ["cursor.free"]
    );
    assert.equal(snap.meters[0]?.limit, undefined);
    assert.equal(snap.meters[0]?.used, undefined);
  });

  it("keeps both cursor.free and cursor.api when either is explicitly 0", () => {
    const usage = parseCursorUsage({
      planUsage: { autoPercentUsed: 0, apiPercentUsed: 0, limit: 40000 },
    });
    const snap = cursorUsageToSnapshot(usage);
    assert.deepEqual(
      snap.meters.map((m) => m.id),
      ["cursor.free", "cursor.api"]
    );
    assert.equal(snap.meters[0]?.limit, 40000);
    assert.equal(snap.meters[1]?.limit, 40000);
  });

  it("omits cursor.free when autoPercentUsed is absent and falls back to total when both absent", () => {
    const apiOnly = parseCursorUsage({
      planUsage: { apiPercentUsed: 35, limit: 2000 },
    });
    assert.deepEqual(
      cursorUsageToSnapshot(apiOnly).meters.map((m) => m.id),
      ["cursor.api"]
    );

    const totalOnly = parseCursorUsage({
      planUsage: { totalPercentUsed: 60 },
    });
    const totalSnap = cursorUsageToSnapshot(totalOnly);
    assert.deepEqual(
      totalSnap.meters.map((m) => m.id),
      ["cursor.total"]
    );
    assert.equal(totalSnap.meters[0]?.usedPercent, 60);
    assert.equal(totalSnap.meters[0]?.limit, undefined);

    assert.throws(() => parseCursorUsage({ planUsage: {} }));
  });
});

describe("parseCopilotQuota", () => {
  it("uses percent_remaining and skips unlimited", () => {
    const meters = parseCopilotQuota({
      quota_reset_date: "2026-05-01T00:00:00Z",
      quota_snapshots: {
        chat: {
          unlimited: true,
          percent_remaining: 100,
        },
        premium_interactions: {
          entitlement: 300,
          remaining: 93,
          percent_remaining: 31.17,
        },
      },
    });
    assert.equal(meters.length, 1);
    assert.equal(meters[0]?.id, "copilot.premium_interactions");
    assert.equal(meters[0]?.label, "Premium");
    assert.equal(meters[0]?.usedPercent, 68.83);
    assert.equal(meters[0]?.used, 207);
    assert.equal(meters[0]?.limit, 300);
  });
});

describe("parseClaudeUsage", () => {
  it("reads five_hour / seven_day utilization fractions", () => {
    const meters = parseClaudeUsage({
      five_hour: { utilization: 0.42, resets_at: "2026-02-28T17:00:00Z" },
      seven_day: { utilization: 0.61, resets_at: "2026-03-07T08:00:00Z" },
    });
    assert.equal(meters.length, 2);
    assert.equal(meters[0]?.id, "claude.session");
    assert.equal(meters[0]?.usedPercent, 42);
    assert.equal(meters[1]?.id, "claude.weekly");
    assert.equal(meters[1]?.usedPercent, 61);
  });

  it("prefers structured limits array when present", () => {
    const meters = parseClaudeUsage({
      five_hour: { utilization: 0.1 },
      limits: [
        { kind: "session", percent: 23.5, resets_at: 1738425600 },
        { kind: "weekly_all", percent: 41.2 },
      ],
    });
    assert.equal(meters.length, 2);
    assert.equal(meters[0]?.label, "Session");
    assert.equal(meters[0]?.usedPercent, 23.5);
    assert.equal(meters[1]?.label, "Weekly");
  });
});

describe("parseCodexUsage", () => {
  it("maps primary/secondary windows", () => {
    const meters = parseCodexUsage({
      rate_limit: {
        primary_window: { used_percent: 12, reset_at: 1_800_000_000 },
        secondary_window: { percent_left: 40 },
      },
    });
    assert.equal(meters[0]?.id, "codex.5h");
    assert.equal(meters[0]?.usedPercent, 12);
    assert.equal(meters[1]?.id, "codex.weekly");
    assert.equal(meters[1]?.usedPercent, 60);
  });

  it("labels windows from limit_window_seconds not slot name", () => {
    const meters = parseCodexUsage({
      plan_type: "prolite",
      rate_limit: {
        primary_window: {
          used_percent: 19,
          limit_window_seconds: 604800,
        },
        secondary_window: null,
      },
    });
    assert.equal(meters.length, 1);
    assert.equal(meters[0]?.id, "codex.weekly");
    assert.equal(meters[0]?.label, "Weekly");
    assert.equal(meters[0]?.usedPercent, 19);
  });
});

describe("parseGeminiQuota", () => {
  it("converts remainingFraction to used percent", () => {
    const meters = parseGeminiQuota({
      buckets: [
        { modelId: "gemini-2.5-pro", remainingFraction: 0.7 },
        { modelId: "gemini-2.5-flash", remainingFraction: 0.2 },
      ],
    });
    assert.equal(meters[0]?.usedPercent, 80);
    assert.equal(meters[1]?.usedPercent, 30);
  });
});

describe("parseWindsurfStatus", () => {
  it("divides hundredths into credits", () => {
    const meters = parseWindsurfStatus({
      planStatus: {
        planInfo: {
          monthlyPromptCredits: 50000,
          planEnd: "2026-09-18T00:00:00Z",
        },
        usedPromptCredits: 4700,
        availableFlexCredits: 2679300,
        usedFlexCredits: 15550,
      },
    });
    const prompt = meters.find((m) => m.id === "windsurf.prompt");
    const flex = meters.find((m) => m.id === "windsurf.flex");
    assert.equal(prompt?.limit, 500);
    assert.equal(prompt?.used, 47);
    assert.equal(prompt?.usedPercent, 9.4);
    assert.ok(flex);
    assert.equal(flex?.used, 155.5);
  });
});

describe("semver", () => {
  it("parses v-prefixed tags", () => {
    assert.deepEqual(parseSemver("v0.3.1"), [0, 3, 1]);
    assert.deepEqual(parseSemver("0.2.9"), [0, 2, 9]);
  });

  it("detects newer releases", () => {
    assert.equal(isNewerVersion("0.3.1", "0.3.0"), true);
    assert.equal(isNewerVersion("0.3.0", "0.3.0"), false);
    assert.equal(isNewerVersion("0.2.9", "0.3.0"), false);
    assert.equal(isNewerVersion("v1.0.0", "0.9.9"), true);
  });
});

describe("filterVisible", () => {
  const report = {
    fetchedAt: 1,
    meters: [],
    providers: [
      {
        id: "cursor",
        provider: "cursor",
        displayName: "Cursor",
        skipped: false,
        meters: [
          { id: "cursor.free", provider: "cursor", label: "FREE", usedPercent: 10 },
          { id: "cursor.api", provider: "cursor", label: "API", usedPercent: 4 },
        ],
        fetchedAt: 1,
      },
      {
        id: "claude",
        provider: "claude",
        displayName: "Claude",
        skipped: true,
        meters: [],
        fetchedAt: 1,
      },
      {
        id: "copilot",
        provider: "copilot",
        displayName: "Copilot",
        skipped: false,
        error: "401",
        meters: [],
        fetchedAt: 1,
      },
    ],
  };

  it("hides skipped and error-only providers", () => {
    const { groups, meters } = filterVisible(report, new Set());
    assert.equal(groups.length, 1);
    assert.equal(groups[0]?.id, "cursor");
    assert.equal(meters.length, 2);
  });

  it("hides providers that have credentials but no meters", () => {
    const emptyMeters = {
      ...report,
      providers: [
        {
          id: "gemini",
          provider: "gemini",
          displayName: "Gemini",
          skipped: false,
          meters: [],
          fetchedAt: 1,
        },
      ],
    };
    const { groups, meters } = filterVisible(emptyMeters, new Set());
    assert.equal(groups.length, 0);
    assert.equal(meters.length, 0);
  });

  it("hides manually hidden meters", () => {
    const { meters } = filterVisible(report, new Set(["cursor.api"]));
    assert.deepEqual(
      meters.map((m) => m.id),
      ["cursor.free"]
    );
  });

  it("builds hidden set from unpicked meters", () => {
    const all = report.providers[0]!.meters;
    const hidden = hiddenFromPicked(all, new Set(["cursor.free"]));
    assert.equal(hidden.has("cursor.api"), true);
    assert.equal(hidden.has("cursor.free"), false);
  });

  it("keeps authError stubs in panel groups", () => {
    const authOnly = {
      fetchedAt: 1,
      meters: [],
      providers: [
        {
          id: "cursor",
          provider: "cursor",
          displayName: "Cursor",
          skipped: false,
          authError: true,
          error: "encrypted",
          meters: [] as {
            id: string;
            provider: string;
            label: string;
            usedPercent: number;
          }[],
          fetchedAt: 1,
        },
        {
          id: "copilot",
          provider: "copilot",
          displayName: "Copilot",
          skipped: false,
          error: "401",
          meters: [] as {
            id: string;
            provider: string;
            label: string;
            usedPercent: number;
          }[],
          fetchedAt: 1,
        },
      ],
    };
    const visible = filterVisible(authOnly, new Set());
    assert.equal(visible.groups.length, 0);
    const panel = filterPanelGroups(authOnly, new Set());
    assert.equal(panel.length, 1);
    assert.equal(panel[0]?.id, "cursor");
    assert.equal(panel[0]?.authError, true);
  });
});

describe("isPlaintextCursorBearer", () => {
  it("accepts JWT-shaped tokens only", () => {
    assert.equal(
      isPlaintextCursorBearer(
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature"
      ),
      true
    );
    assert.equal(
      isPlaintextCursorBearer("cursor-safe-storage:v1:abc"),
      false
    );
    assert.equal(isPlaintextCursorBearer(""), false);
    assert.equal(isPlaintextCursorBearer(null), false);
  });
});

describe("decryptCursorSafeStorageValue", () => {
  it("round-trips a v10 sealed JWT", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature";
    const password = "unit-test-password";
    const key = crypto.pbkdf2Sync(
      password,
      Buffer.from("saltysalt"),
      1003,
      16,
      "sha1"
    );
    const iv = Buffer.alloc(16, 0x20);
    const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
    const ct = Buffer.concat([cipher.update(jwt, "utf8"), cipher.final()]);
    const sealed =
      "cursor-safe-storage:v1:" +
      Buffer.concat([Buffer.from("v10"), ct]).toString("base64");
    assert.equal(isSealedCursorToken(sealed), true);
    assert.equal(decryptCursorSafeStorageValue(sealed, password), jwt);
  });
});

describe("oauth helpers", () => {
  it("builds a Claude authorize URL with PKCE state=verifier", () => {
    const pkce = createPkce();
    const url = new URL(claudeAuthorizeUrl(pkce));
    assert.equal(url.searchParams.get("code"), "true");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("state"), pkce.verifier);
    assert.equal(url.searchParams.get("code_challenge"), pkce.challenge);
  });

  it("parses Claude paste codes from hash, raw, or URL", () => {
    const verifier = "verifier";
    assert.deepEqual(parseClaudePasteCode("abc#verifier", verifier), {
      code: "abc",
      state: "verifier",
    });
    assert.deepEqual(parseClaudePasteCode("abc", verifier), {
      code: "abc",
      state: verifier,
    });
    assert.deepEqual(
      parseClaudePasteCode(
        "https://console.anthropic.com/oauth/code/callback?code=xyz%23verifier",
        verifier
      ),
      { code: "xyz", state: "verifier" }
    );
  });

  it("reads Codex access/accountId aliases", () => {
    const parsed = parseCodexAuthData({
      access: "tok",
      accountId: "acct",
    });
    assert.equal(parsed?.token, "tok");
    assert.equal(parsed?.accountId, "acct");
  });

  it("extracts ChatGPT account id from JWT", () => {
    const payload = Buffer.from(
      JSON.stringify({ chatgpt_account_id: "acct_9" })
    ).toString("base64url");
    assert.equal(chatgptAccountId(`x.${payload}.y`), "acct_9");
  });

  it("quotes CLI login commands", () => {
    assert.equal(loginCommand("claude", "/opt/homebrew/bin/claude"), '"/opt/homebrew/bin/claude" auth login');
    assert.equal(loginCommand("codex", "/usr/local/bin/codex"), '"/usr/local/bin/codex" login');
    assert.equal(loginCommand("agy", "/Users/me/.local/bin/agy"), '"/Users/me/.local/bin/agy" login');
    assert.equal(loginCommand("gemini", "/opt/homebrew/bin/gemini"), '"/opt/homebrew/bin/gemini"');
  });

  it("parses agy usage --json buckets in 5h-before-weekly order", () => {
    const meters = parseAgyUsage({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.77,
                  reset_time: "2026-12-28T18:39:26Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.12,
                  reset_time: "2026-12-23T05:46:58Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
                { id: "3p-5h", window: "5h", remaining_fraction: 0.5 },
              ],
            },
          ],
        },
      },
    });
    assert.equal(meters.length, 4);
    assert.equal(meters[0]?.id, "gemini.gemini-5h");
    assert.equal(meters[0]?.label, "5h");
    assert.equal(meters[0]?.usedPercent, 88);
    assert.equal(meters[0]?.resetsAt, Date.parse("2026-12-23T05:46:58Z"));
    assert.equal(meters[1]?.id, "gemini.gemini-weekly");
    assert.equal(meters[1]?.label, "Weekly");
    assert.equal(meters[1]?.usedPercent, 23);
    assert.equal(meters[2]?.label, "Claude/GPT 5h");
    assert.equal(meters[2]?.usedPercent, 50);
    assert.equal(meters[3]?.label, "Claude/GPT Weekly");
    assert.equal(meters[3]?.usedPercent, 0);
    assert.deepEqual(parseAgyUsage({}), []);
  });

  it("extracts Gemini OAuth client from bundle source", () => {
    const sample =
      'const OAUTH_CLIENT_ID = "12345.apps.googleusercontent.com";\nconst OAUTH_CLIENT_SECRET = "test-client-secret";';
    assert.deepEqual(extractGeminiOAuthClientFromSource(sample), {
      id: "12345.apps.googleusercontent.com",
      secret: "test-client-secret",
    });
    assert.equal(
      extractGeminiOAuthClientFromSource('const OAUTH_CLIENT_ID = "only-id";'),
      null
    );
  });

  it("prefers env vars for Gemini OAuth client and recovers after a miss", () => {
    const prevId = process.env.GEMINI_OAUTH_CLIENT_ID;
    const prevSecret = process.env.GEMINI_OAUTH_CLIENT_SECRET;
    try {
      delete process.env.GEMINI_OAUTH_CLIENT_ID;
      delete process.env.GEMINI_OAUTH_CLIENT_SECRET;
      geminiOAuthClient("/nonexistent-gemini-bin-for-test");
      process.env.GEMINI_OAUTH_CLIENT_ID = "env-client-id";
      process.env.GEMINI_OAUTH_CLIENT_SECRET = "env-client-secret";
      assert.deepEqual(geminiOAuthClient(), {
        id: "env-client-id",
        secret: "env-client-secret",
      });
    } finally {
      if (prevId === undefined) {
        delete process.env.GEMINI_OAUTH_CLIENT_ID;
      } else {
        process.env.GEMINI_OAUTH_CLIENT_ID = prevId;
      }
      if (prevSecret === undefined) {
        delete process.env.GEMINI_OAUTH_CLIENT_SECRET;
      } else {
        process.env.GEMINI_OAUTH_CLIENT_SECRET = prevSecret;
      }
    }
  });
});

describe("plan labels", () => {
  it("maps Codex plan_type including prolite", () => {
    assert.equal(formatCodexPlan("prolite"), "Pro");
    assert.equal(formatCodexPlan("plus"), "Plus");
    assert.equal(titled("Codex", formatCodexPlan("prolite")), "Codex · Pro");
  });

  it("labels windows from seconds", () => {
    assert.equal(windowLabelFromSeconds(604800, "5h"), "Weekly");
    assert.equal(windowLabelFromSeconds(18000, "Weekly"), "5h");
    assert.equal(windowLabelFromSeconds(undefined, "5h"), "5h");
  });

  it("maps Copilot and Claude plans", () => {
    assert.equal(formatCopilotPlan("individual"), "Individual");
    assert.equal(
      formatClaudePlan({
        organization: { rate_limit_tier: "default_claude_max_20x" },
      }),
      "Max 20x"
    );
  });
});

describe("formatResetIn", () => {
  const now = Date.parse("2026-08-27T10:00:00Z");

  it("formats remaining as days and hours", () => {
    const later = Date.parse("2026-08-29T15:00:00Z");
    assert.equal(formatResetIn(later, now), "Reset in 2 days 5 hours");
  });

  it("formats same-day remaining as 0 days", () => {
    const later = Date.parse("2026-08-27T13:30:00Z");
    assert.equal(formatResetIn(later, now), "Reset in 0 days 3 hours");
  });

  it("formats past timestamps as Reset now", () => {
    assert.equal(formatResetIn(now - 1, now), "Reset now");
  });
});
