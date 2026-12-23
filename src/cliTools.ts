import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export type CliTool = "claude" | "codex" | "gemini" | "agy";

const NPM_PACKAGES: Record<Exclude<CliTool, "agy">, string> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  gemini: "@google/gemini-cli",
};

const AGY_INSTALL_CMD = "curl -fsSL https://antigravity.google/cli/install.sh | bash";

const EXTRA_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  path.join(os.homedir(), ".local", "bin"),
  path.join(os.homedir(), ".npm-global", "bin"),
];

function loginShell(): string {
  if (process.platform === "win32") {
    return process.env.ComSpec || "cmd.exe";
  }
  return process.env.SHELL || "/bin/zsh";
}

function binFileName(name: string): string {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

function findBinaryFast(name: string): string | null {
  const fileName = binFileName(name);
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of [...pathDirs, ...EXTRA_DIRS]) {
    const candidate = path.join(dir, fileName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function findBinary(name: string): Promise<string | null> {
  const fast = findBinaryFast(name);
  if (fast) {
    return fast;
  }
  const shell = loginShell();
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(shell, ["/c", `where ${name}`], {
        timeout: 8000,
      });
      const first = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (first && fs.existsSync(first)) {
        return first;
      }
    } else {
      const { stdout } = await execFileAsync(
        shell,
        ["-lic", `command -v ${name}`],
        { timeout: 8000 }
      );
      const found = stdout.trim().split("\n").pop()?.trim();
      if (found && fs.existsSync(found)) {
        return found;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function ensureCli(tool: CliTool): Promise<string> {
  const existing = await findBinary(tool);
  if (existing) {
    return existing;
  }
  const shell = loginShell();
  if (tool === "agy") {
    if (process.platform === "win32") {
      throw new Error(
        "ติดตั้ง Antigravity CLI (agy) จาก https://antigravity.google/docs/cli/reference ก่อน"
      );
    }
    await execFileAsync(shell, ["-lic", AGY_INSTALL_CMD], {
      timeout: 180_000,
    });
    const installedAgy = await findBinary("agy");
    if (!installedAgy) {
      throw new Error("ติดตั้ง agy แล้ว แต่ยังหาคำสั่ง agy ไม่เจอ");
    }
    return installedAgy;
  }
  const npmBin = await findBinary("npm");
  if (!npmBin) {
    throw new Error(
      `ไม่พบคำสั่ง ${tool} และไม่พบ npm สำหรับติดตั้ง — ติดตั้ง Node.js ก่อน`
    );
  }
  const pkg = NPM_PACKAGES[tool];
  if (process.platform === "win32") {
    await execFileAsync(shell, ["/c", `"${npmBin}" install -g ${pkg}`], {
      timeout: 180_000,
    });
  } else {
    await execFileAsync(shell, ["-lic", `"${npmBin}" install -g ${pkg}`], {
      timeout: 180_000,
    });
  }
  const installed = await findBinary(tool);
  if (!installed) {
    throw new Error(`ติดตั้ง ${pkg} แล้ว แต่ยังหาคำสั่ง ${tool} ไม่เจอ`);
  }
  return installed;
}

export function loginCommand(tool: CliTool, binPath: string): string {
  const quoted = `"${binPath}"`;
  if (tool === "claude") {
    return `${quoted} auth login`;
  }
  if (tool === "codex" || tool === "agy") {
    return `${quoted} login`;
  }
  return quoted;
}
