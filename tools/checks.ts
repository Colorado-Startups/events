#!/usr/bin/env node
/**
 * tools/checks.ts: strict TypeScript repository hygiene gate (replaces Python tools/checks.py).
 *
 *   node tools/checks.ts              check tracked and untracked-unignored files
 *   node tools/checks.ts --self-test  run 13 seeded pass/fail/skip verification cases
 *
 * Checks:
 *   json     every *.json file parses cleanly
 *   dash     no em dash (\u2014) and no en dash (\u2013) in any text file
 *   email    no email address outside reserved example domains
 *   private  no private paths or cs_* / evidence JSON keys
 *
 * Exit 0: clean. Exit 1: finding. Exit 2: infrastructure error.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DASH_PATTERN = /[\u2014\u2013]/;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const EXAMPLE_DOMAINS = /(^|\.)(example\.(com|org|net)|[a-z0-9-]+\.invalid)$/;
const PRIVATE_NAMES = new Set([
  "accounts.registry.json",
  "keys.toml",
  "signins.toml",
  "recommendations.md",
  "no-promote.json",
]);
const PRIVATE_DIRS = new Set(["local", "submissions", "contacts"]);

class CannotCheckError extends Error {}

function listFiles(root: string): string[] {
  if (fs.existsSync(path.join(root, ".git"))) {
    try {
      const buf = execFileSync(
        "git",
        ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { maxBuffer: 32 * 1024 * 1024 },
      );
      return buf.toString("utf8").split("\0").filter(Boolean);
    } catch {
      throw new CannotCheckError("git ls-files failed");
    }
  }
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        found.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  walk(root);
  return found;
}

function findPrivateKeys(node: unknown, where: string): string[] {
  const out: string[] = [];
  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      out.push(...findPrivateKeys(item, `${where}[${index}]`));
    });
    return out;
  }
  if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith("cs_") || key === "evidence") {
        out.push(`${where}.${key}`);
      }
      out.push(...findPrivateKeys(value, `${where}.${key}`));
    }
  }
  return out;
}

function decodeText(raw: Buffer, rel: string): string | null {
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    return raw.subarray(2).toString("utf16le");
  }
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(raw.subarray(2));
  }
  if (!rel.endsWith(".json") && raw.subarray(0, 8000).includes(0)) {
    return null;
  }
  return raw.toString("utf8");
}

export function checkTree(root: string): string[] {
  const findings: string[] = [];
  for (const rel of listFiles(root)) {
    const parts = rel.split("/");
    const fileName = parts.at(-1) ?? "";
    const parentDirs = parts.slice(0, -1);
    if (PRIVATE_NAMES.has(fileName) || parentDirs.some((d) => PRIVATE_DIRS.has(d))) {
      findings.push(`private: ${rel} is a path that stays in private repositories`);
    }
    const fullPath = path.join(root, rel);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const raw = fs.readFileSync(fullPath);
    const text = decodeText(raw, rel);
    if (text === null) continue;
    if (rel.endsWith(".json")) {
      try {
        const parsed: unknown = JSON.parse(text);
        for (const k of findPrivateKeys(parsed, "$")) {
          findings.push(`private: ${rel} has the key ${k}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid json";
        findings.push(`json: ${rel} does not parse (${msg})`);
      }
    }

    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const lineNo = i + 1;
      if (DASH_PATTERN.test(line)) {
        findings.push(`dash: ${rel}:${lineNo} has an em or en dash; use a comma, semicolon, period, or parentheses`);
      }
      EMAIL_PATTERN.lastIndex = 0;
      for (const match of line.matchAll(EMAIL_PATTERN)) {
        const domain = (match[1] ?? "").toLowerCase();
        if (!EXAMPLE_DOMAINS.test(domain)) {
          findings.push(`email: ${rel}:${lineNo} has an email address; contact data stays out of git`);
        }
      }
    }
  }
  return findings;
}

interface SelfTestCase {
  name: string;
  tree: Record<string, string | Buffer>;
  want: string | null;
}

function runSelfTest(): number {
  const cases: SelfTestCase[] = [
    { name: "a clean tree passes", tree: { "README.md": "Plain text.\n", "a.json": '{"x": 1}\n' }, want: null },
    { name: "an em dash is found", tree: { "README.md": "one \u2014 two\n" }, want: "dash" },
    { name: "an en dash is found", tree: { "README.md": "one \u2013 two\n" }, want: "dash" },
    { name: "an email address is found", tree: { "README.md": "write to someone" + "@" + "company.co\n" }, want: "email" },
    { name: "an example.com address is allowed", tree: { "README.md": "a@example.com and b@test.invalid\n" }, want: null },
    { name: "JSON that does not parse is found", tree: { "a.json": "{nope\n" }, want: "json" },
    { name: "a cs_ key is found", tree: { "a.json": '{"rows": [{"id": "x", "cs_status": "open"}]}\n' }, want: "private" },
    { name: "an evidence key is found, nested", tree: { "a.json": '{"rows": [{"t": {"evidence": []}}]}\n' }, want: "private" },
    { name: "a key that only contains cs_ passes", tree: { "a.json": '{"docs_url": "x"}\n' }, want: null },
    { name: "a private file name is found", tree: { "data/keys.toml": "x\n" }, want: "private" },
    { name: "a private folder is found", tree: { "submissions/jane.md": "draft\n" }, want: "private" },
    { name: "a local/ folder is found", tree: { "local/notes.md": "x\n" }, want: "private" },
    { name: "a binary file is skipped", tree: { "logo.png": Buffer.from("\0\u2014", "utf8") }, want: null },
  ];

  let bad = 0;
  for (const tc of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "checks-ts-"));
    try {
      for (const [rel, content] of Object.entries(tc.tree)) {
        const dest = path.join(dir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content);
      }
      const found = checkTree(dir);
      const ok = tc.want === null
        ? found.length === 0
        : found.length > 0 && found.every((f) => f.startsWith(`${tc.want}:`));
      if (!ok) bad += 1;
      console.log(`self-test: ${ok ? "ok   " : "WRONG"} ${tc.name}${ok ? "" : ` (found ${JSON.stringify(found)})`}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log(`self-test: ${cases.length - bad} of ${cases.length} cases behave`);
  return bad > 0 ? 1 : 0;
}

function main(argv: string[]): number {
  try {
    if (argv.length === 1 && argv[0] === "--self-test") {
      return runSelfTest();
    }
    if (argv.length > 0) {
      console.log("Usage: node tools/checks.ts [--self-test]");
      return 2;
    }
    const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    const out = checkTree(root);
    for (const line of out) {
      console.log(`checks: ${line}`);
    }
    console.log(out.length === 0 ? "checks: clean" : `checks: ${out.length} finding(s)`);
    return out.length === 0 ? 0 : 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`checks: could not check: ${msg} (infrastructure, not a finding)`);
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
