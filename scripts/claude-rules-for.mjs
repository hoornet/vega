#!/usr/bin/env node
// Which topic rules in .claude/rules govern a change.
//
// Claude Code loads a rule only when Claude reads or edits a file named in its
// `paths:`. Reviewing a pull request, reading a diff or writing release notes
// reads none of those files, so the rules that matter most then were not in
// front of Claude. This closes that gap from the diff itself.
//
//   As a Claude Code PostToolUse hook: reads the hook's
//   JSON on stdin, takes the files named in the command's output (diff headers,
//   --stat and --name-only lines), and adds the matching rules to the context,
//   each rule once per session.
//
//   By hand: node scripts/claude-rules-for.mjs <file>...
//            git diff --name-only main | node scripts/claude-rules-for.mjs -
//
// Install it from a copy outside the repository, never from a tracked settings
// file and never by path into the checkout: a hook runs code without asking,
// and checking out someone's pull request would then run their version of it.
//
//   git fetch origin
//   diff ~/.claude/hooks/claude-rules-for.mjs <(git show origin/main:scripts/claude-rules-for.mjs)   (read what changes)
//   mkdir -p ~/.claude/hooks && git show origin/main:scripts/claude-rules-for.mjs > ~/.claude/hooks/claude-rules-for.mjs
//
// Take it from origin/main, never from the working tree: the checkout may be
// someone's pull request, and copying from it installs their code.
//
// Then register it in .claude/settings.local.json (untracked, per checkout):
//
//   { "hooks": { "PostToolUse": [ { "matcher": "Bash", "hooks": [ { "type": "command",
//     "command": "node \"$HOME/.claude/hooks/claude-rules-for.mjs\"", "timeout": 10 } ] } ] } }
//
// Install it again, the same way, when this file changes on main. A branch can
// still change the rule files the copy reads; those are data, parsed with a
// regex and matched with globSync.
//
// The match is fs.globSync over each rule's own patterns, the same call
// src/lib/claudeRules.test.ts holds the patterns to.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RULES_DIR = ".claude/rules";

/** A rule file's `paths:` list and its `## ` title, or null when it has none. */
export function readRule(text) {
  const front = /^---\npaths:\n((?: {2}- "[^"\n]+"\n)+)---\n## (.+)\n/.exec(text);
  if (!front) return null;
  return { paths: [...front[1].matchAll(/- "([^"\n]+)"/g)].map((m) => m[1]), title: front[2].trim() };
}

/** The repository files a command's output names: diff headers, --stat and --name-only lines. */
export function filesInOutput(output, isFile) {
  const found = new Set();
  for (const line of output.split("\n")) {
    // `diff --git a/x b/x`, with any one-letter prefixes (diff.mnemonicPrefix gives i/ w/ c/).
    const header = /^diff --git [a-z]\/(\S+) [a-z]\/(\S+)/.exec(line);
    if (header) { found.add(header[1]); found.add(header[2]); continue; }
    const marker = /^(?:\+\+\+|---) [a-z]\/(\S+)/.exec(line);
    if (marker) { found.add(marker[1]); continue; }
    // ` src/a.ts | 12 ++--` from --stat; a bare path from --name-only.
    const candidate = (/^\s*(\S+)\s+\|\s/.exec(line) ?? /^(\S+)$/.exec(line.trim()))?.[1];
    if (candidate && isFile(candidate)) found.add(candidate);
  }
  return [...found];
}

/** The rules whose patterns match any of `files`, as `{ file, title }`, sorted by file. */
export function rulesFor(files, root) {
  const wanted = new Set(files.map((f) => f.replace(/^\.\//, "")));
  const dir = path.join(root, RULES_DIR);
  let names;
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort(); } catch { return []; }
  const hits = [];
  for (const name of names) {
    const rule = readRule(fs.readFileSync(path.join(dir, name), "utf8"));
    if (!rule) continue;
    if (rule.paths.some((p) => fs.globSync(p, { cwd: root }).some((f) => wanted.has(f)))) {
      hits.push({ file: `${RULES_DIR}/${name}`, title: rule.title });
    }
  }
  return hits;
}

function toolOutput(response) {
  if (typeof response === "string") return response;
  if (response && typeof response === "object") return [response.stdout, response.stderr].filter((s) => typeof s === "string").join("\n");
  return "";
}

/** Rules already named in this session, so a long review is not told twice. */
function seenFile(session) {
  return path.join(os.tmpdir(), `vega-claude-rules-${String(session).replace(/[^\w-]/g, "")}.json`);
}

function hook(input) {
  const root = input.cwd && fs.existsSync(path.join(input.cwd, RULES_DIR)) ? input.cwd : process.cwd();
  const isFile = (f) => { try { return fs.statSync(path.join(root, f)).isFile(); } catch { return false; } };
  const files = filesInOutput(toolOutput(input.tool_response), isFile);
  if (files.length === 0) return;
  let rules = rulesFor(files, root);
  let seen = [];
  const store = input.session_id ? seenFile(input.session_id) : null;
  if (store) { try { seen = JSON.parse(fs.readFileSync(store, "utf8")); } catch { seen = []; } }
  rules = rules.filter((r) => !seen.includes(r.file));
  if (rules.length === 0) return;
  if (store) { try { fs.writeFileSync(store, JSON.stringify([...seen, ...rules.map((r) => r.file)])); } catch { /* telling twice is harmless */ } }
  const list = rules.map((r) => `- ${r.file} (${r.title})`).join("\n");
  const context =
    `This output touches files that topic rules govern. A diff does not load them, so read these before judging or describing the change:\n${list}`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } }));
}

function cli(args) {
  const root = process.cwd();
  const files = args[0] === "-" ? fs.readFileSync(0, "utf8").split("\n").map((s) => s.trim()).filter(Boolean) : args;
  for (const r of rulesFor(files, root)) console.log(`${r.file}\t${r.title}`);
}

// fileURLToPath, not URL.pathname: on Windows the pathname is "/C:/…" and never
// equals the resolved argv path, and the script did nothing there.
const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  if (args.length > 0) cli(args);
  else {
    // A hook must never break the tool call it follows: any failure is silent.
    try { hook(JSON.parse(fs.readFileSync(0, "utf8"))); } catch { /* nothing to add */ }
  }
}
