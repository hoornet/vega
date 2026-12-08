import { describe, it, expect } from "vitest";

// CLAUDE.md keeps the rules every session needs; every other topic lives in
// .claude/rules/<topic>.md, and Claude Code loads one only when a file named
// in its `paths:` is read or edited. Two things make that fail without a word:
// a rule whose paths match no file (it never loads), and a rule nobody can
// find because CLAUDE.md's index does not name it. This holds both.

interface Fs {
  readFileSync(path: string, encoding: string): string;
  readdirSync(path: string): string[];
  globSync(pattern: string, options: { cwd: string }): string[];
}

async function repo(): Promise<{ fs: Fs; cwd: string }> {
  const fsModule = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsModule)) as Fs;
  const cwd = (globalThis as { process?: { cwd(): string } }).process?.cwd() ?? ".";
  return { fs, cwd };
}

interface Rule {
  file: string;
  paths: string[];
  title: string;
  size: number;
}

/** The `paths:` list of a rule's frontmatter and the `## ` heading under it. */
export function parseRule(file: string, text: string): Rule {
  const front = /^---\npaths:\n((?: {2}- "[^"\n]+"\n)+)---\n/.exec(text);
  if (!front) throw new Error(`${file}: no frontmatter with a quoted paths: list at the very top`);
  const paths = [...front[1].matchAll(/- "([^"\n]+)"/g)].map((m) => m[1]);
  const body = text.slice(front[0].length);
  const heading = /^## (.+)\n/.exec(body);
  if (!heading) throw new Error(`${file}: the text after the frontmatter must start with its "## " heading`);
  return { file, paths, title: heading[1].trim(), size: [...text].length };
}

async function rules(): Promise<{ list: Rule[]; claudeMd: string; fs: Fs; cwd: string }> {
  const { fs, cwd } = await repo();
  const dir = `${cwd}/.claude/rules`;
  const list = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseRule(f, fs.readFileSync(`${dir}/${f}`, "utf8")));
  return { list, claudeMd: fs.readFileSync(`${cwd}/CLAUDE.md`, "utf8"), fs, cwd };
}

describe("parseRule", () => {
  it("reads the paths and the heading", () => {
    const rule = parseRule("x.md", '---\npaths:\n  - "src/a.ts"\n  - "src/{b,c}.ts"\n---\n## A topic\n\ntext\n');
    expect(rule.paths).toEqual(["src/a.ts", "src/{b,c}.ts"]);
    expect(rule.title).toBe("A topic");
  });

  it("refuses a rule without paths, which Claude Code would load in every session", () => {
    expect(() => parseRule("x.md", "## A topic\n\ntext\n")).toThrow(/frontmatter/);
    expect(() => parseRule("x.md", "---\npaths: []\n---\n## A topic\n")).toThrow(/frontmatter/);
  });
});

describe("the topic rules in .claude/rules", () => {
  it("exist", async () => {
    const { list } = await rules();
    expect(list.length).toBeGreaterThan(20);
  });

  it("each pattern in a rule's paths matches a file in the repository", async () => {
    const { list, fs, cwd } = await rules();
    const dead = list.flatMap((r) => r.paths.filter((p) => fs.globSync(p, { cwd }).length === 0).map((p) => `${r.file}: ${p}`));
    expect(dead).toEqual([]);
  });

  it("are each listed in CLAUDE.md's index, under their own heading, and the index names no rule that is missing", async () => {
    const { list, claudeMd } = await rules();
    const listed = new Map([...claudeMd.matchAll(/^- \*\*(.+?)\*\* \(`\.claude\/rules\/([\w.-]+\.md)`\)/gm)].map((m) => [m[2], m[1]]));
    expect([...listed.keys()].sort()).toEqual(list.map((r) => r.file));
    for (const r of list) expect(listed.get(r.file)).toBe(r.title);
  });

  it("stay under the size Claude Code reads whole when it loads a rule on demand (40,000 characters)", async () => {
    const { list } = await rules();
    expect(list.filter((r) => r.size > 40_000).map((r) => `${r.file}: ${r.size}`)).toEqual([]);
  });

  it("do not repeat a section CLAUDE.md still holds", async () => {
    const { list, claudeMd } = await rules();
    const headings = new Set([...claudeMd.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim()));
    expect(list.filter((r) => headings.has(r.title)).map((r) => r.file)).toEqual([]);
  });
});

// scripts/claude-rules-for.mjs: the hook that names the rules a diff touches,
// since reading a diff loads none of them.
interface RulesFor {
  filesInOutput(output: string, isFile: (f: string) => boolean): string[];
  rulesFor(files: string[], root: string): { file: string; title: string }[];
}

async function rulesForScript(): Promise<RulesFor & { cwd: string }> {
  const { cwd } = await repo();
  const mod = (await import(/* @vite-ignore */ `${cwd}/scripts/claude-rules-for.mjs`)) as RulesFor;
  return { ...mod, cwd };
}

describe("the rules a diff touches", () => {
  it("reads the files out of diff headers with any prefixes, --stat and --name-only", async () => {
    const { filesInOutput } = await rulesForScript();
    const real = new Set(["src/stores/toast.ts", "src/a.ts", "README.md"]);
    const out = [
      "diff --git i/src/stores/toast.ts w/src/stores/toast.ts",
      "--- i/src/stores/toast.ts",
      "+++ w/src/stores/toast.ts",
      "+const README = 1;",
      " src/a.ts | 12 ++--",
      "README.md",
      "not/a/file.ts",
    ].join("\n");
    expect(filesInOutput(out, (f) => real.has(f)).sort()).toEqual(["README.md", "src/a.ts", "src/stores/toast.ts"]);
  });

  it("names the rule of a file it governs, and none for a file no rule names", async () => {
    const { rulesFor, cwd } = await rulesForScript();
    expect(rulesFor(["src/stores/toast.ts"], cwd).map((r) => r.file)).toContain(".claude/rules/toasts.md");
    expect(rulesFor(["package-lock.json"], cwd)).toEqual([]);
  });

  it("finds every rule from the files its own patterns match", async () => {
    const { rulesFor, cwd } = await rulesForScript();
    const { list, fs } = await rules();
    const unreached = list.filter((r) => {
      const files = r.paths.flatMap((p) => fs.globSync(p, { cwd }));
      return !rulesFor(files, cwd).some((hit) => hit.file === `.claude/rules/${r.file}`);
    });
    expect(unreached.map((r) => r.file)).toEqual([]);
  });
});
