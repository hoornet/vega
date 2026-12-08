// @vitest-environment node
import { describe, it, expect } from "vitest";

// Runs the two repository scripts the way they are run outside the tests: the
// leak scanner as CI runs it (--all, in a repository of its own), and the
// rules script as a command, which is the branch a module import never takes.
// The secrets are built at run time, so this file never holds one the scanner
// would refuse.

interface ChildProcess {
  spawnSync(cmd: string, args: string[], opts: { cwd: string; encoding: string; input?: string }): { status: number | null; stdout: string; stderr: string };
}
interface Fs {
  mkdtempSync(prefix: string): string;
  mkdirSync(path: string, opts: { recursive: boolean }): void;
  writeFileSync(path: string, data: string): void;
  copyFileSync(from: string, to: string): void;
  rmSync(path: string, opts: { recursive: boolean; force: boolean }): void;
}

async function load(): Promise<{ cp: ChildProcess; fs: Fs; tmp: string; cwd: string }> {
  const names = ["node:child_process", "node:fs", "node:os"];
  const [cp, fs, os] = (await Promise.all(names.map((n) => import(/* @vite-ignore */ n)))) as [ChildProcess, Fs, { tmpdir(): string }];
  const cwd = (globalThis as { process?: { cwd(): string } }).process?.cwd() ?? ".";
  return { cp, fs, tmp: os.tmpdir(), cwd };
}

const hex = (c: string) => c.repeat(64);

/** Exit status of check-no-leaks.sh --all over a repository holding one file with `text`. */
async function scan(text: string): Promise<number | null> {
  const { cp, fs, tmp, cwd } = await load();
  const dir = fs.mkdtempSync(`${tmp}/leakscan-`);
  try {
    fs.mkdirSync(`${dir}/scripts`, { recursive: true });
    fs.copyFileSync(`${cwd}/scripts/check-no-leaks.sh`, `${dir}/scripts/check-no-leaks.sh`);
    fs.writeFileSync(`${dir}/note.md`, `${text}\n`);
    const git = (...args: string[]) => cp.spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    git("add", ".");
    return cp.spawnSync("bash", ["scripts/check-no-leaks.sh", "--all"], { cwd: dir, encoding: "utf8" }).status;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("the leak scanner, as CI runs it", () => {
  it("refuses a bunker link with its secret, however short the secret", async () => {
    expect(await scan(`bunker://${hex("a")}?relay=wss%3A%2F%2Fr.example&secret=once`)).toBe(1);
    expect(await scan(`bunker://${hex("b")}?secret=x`)).toBe(1);
  });

  it("refuses a wallet connection code and an encrypted key", async () => {
    expect(await scan(`nostr+walletconnect://${hex("c")}?relay=wss://r.example&secret=${hex("d")}`)).toBe(1);
    expect(await scan(`ncryptsec1${"qpzry9x8gf2tvdw0s3jn54khce6mua7l".repeat(4)}`)).toBe(1);
  });

  it("lets through the shapes the tests use", async () => {
    expect(await scan("bunker://abc?secret=s1 and nostr+walletconnect://abc?secret=mysecret and bunker://${pubkey}?secret=once")).toBe(0);
  });
});

describe("the rules script, run as a command", () => {
  it("lists the rules of the files it is given", async () => {
    const { cp, cwd } = await load();
    const out = cp.spawnSync("node", ["scripts/claude-rules-for.mjs", "src/stores/toast.ts"], { cwd, encoding: "utf8" });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain(".claude/rules/toasts.md");
  });

  it("answers a hook call with the rules a diff names, and stays silent on anything else", async () => {
    const { cp, cwd } = await load();
    const call = (stdout: string) =>
      cp.spawnSync("node", ["scripts/claude-rules-for.mjs"], {
        cwd,
        encoding: "utf8",
        input: JSON.stringify({ cwd, tool_response: { stdout } }),
      });
    const hit = call("diff --git a/src/stores/toast.ts b/src/stores/toast.ts\n");
    expect(JSON.parse(hit.stdout).hookSpecificOutput.additionalContext).toContain(".claude/rules/toasts.md");
    expect(call("hello").stdout).toBe("");
  });
});
