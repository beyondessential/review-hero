/**
 * Review Hero — Scope filtering
 *
 * Decides which files are in scope for review by stripping ignored patterns
 * (lockfiles, generated files, caller-configured globs) out of a unified diff.
 * Shared so a consumer reviews the same set of files this repo does.
 */

import { basename } from "node:path";

import { diffGitPath } from "./hunks.mjs";

/** Files never worth reviewing — dependency lockfiles and generated output. */
export const DEFAULT_IGNORE_PATTERNS = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "go.sum",
  "composer.lock",
  "Gemfile.lock",
  "poetry.lock",
  "bun.lockb",
  "flake.lock",
  "*.generated.*",
];

/**
 * Rudimentary glob match — supports `*` (any within segment) and `**` (any
 * path depth). Good enough for lockfile patterns; we don't need full minimatch.
 */
export function globMatch(pattern, filePath) {
  // Direct basename match (e.g. "package-lock.json" matches "foo/package-lock.json")
  if (!pattern.includes("/") && !pattern.includes("**")) {
    const name = basename(filePath);
    return simpleWildcard(pattern, name);
  }
  // Path-based patterns with **
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__GLOBSTAR__/g, ".*");
  return new RegExp(`^${regex}$`).test(filePath);
}

export function simpleWildcard(pattern, str) {
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${regex}$`).test(str);
}

/**
 * Split a unified diff into per-file sections and filter out ignored files.
 * Returns { filtered: string, removedFiles: string[] }.
 */
export function filterDiff(rawDiff, patterns) {
  const sections = [];
  let current = null;

  for (const line of rawDiff.split("\n")) {
    const file = diffGitPath(line);
    if (file !== null) {
      if (current) sections.push(current);
      current = { file, lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);

  const removedFiles = [];
  const kept = [];

  for (const section of sections) {
    const dominated = patterns.some((p) => globMatch(p, section.file));
    if (dominated) {
      removedFiles.push(section.file);
    } else {
      kept.push(section.lines.join("\n"));
    }
  }

  return { filtered: kept.join("\n"), removedFiles };
}

/**
 * Largest filtered diff a review takes on, in KB. The agents' model reads about
 * a million tokens, and a diff runs to roughly three or four characters a
 * token, so this leaves an agent about half its context for reading code.
 */
export const DEFAULT_MAX_DIFF_KB = 2000;

/** The caller's `max_diff_kb`, or the default when it is unset or not a positive number. */
// spec: RUN#oversized-diffs
export function maxDiffKb(config) {
  const value = config?.max_diff_kb;
  if (value === undefined || value === null) return DEFAULT_MAX_DIFF_KB;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  console.warn(`max_diff_kb is not a positive number, so the default of ${DEFAULT_MAX_DIFF_KB} applies`);
  return DEFAULT_MAX_DIFF_KB;
}

/**
 * Check a filtered diff against the size limit.
 * Returns null when it fits, or its size, the limit and its largest files, in bytes.
 */
// spec: RUN#oversized-diffs
export function findOversizedDiff(diff, limitKb, { maxFiles = 5 } = {}) {
  const size = Buffer.byteLength(diff);
  const limit = limitKb * 1000;
  if (size <= limit) return null;

  const sizes = new Map();
  let file = null;
  for (const line of diff.split("\n")) {
    file = diffGitPath(line) ?? file;
    if (file !== null) sizes.set(file, (sizes.get(file) ?? 0) + Buffer.byteLength(line) + 1);
  }
  const largestFiles = [...sizes]
    .map(([path, bytes]) => ({ path, size: bytes }))
    .sort((a, b) => b.size - a.size)
    .slice(0, maxFiles);
  return { size, limit, largestFiles };
}
