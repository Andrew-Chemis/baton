#!/usr/bin/env node
// Claude Code PostToolUse hook for Edit|Write|MultiEdit on .md, .mdx and .html:
// reports history phrases and prose filler in the text the edit added, as
// additionalContext. It never blocks and prints nothing when clean.
//
// Same behavior as the chemis plugin's doc-hygiene-check.sh, for sessions that
// do not load the plugin; the plugin's hook stays silent in a repo that has
// this file. doc-hygiene-check.test.sh runs one battery against both.
//
// Copies live in several repos. The canonical one is shared-hooks/ in
// Andrew-Chemis/claude-plugins: change it there and run sync-shared-hooks.mjs.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  basename,
  dirname,
  join,
  matchesGlob,
  relative,
  resolve,
} from 'node:path';

const MAX_REPORTED = 10;
const MAX_SENTENCE_WORDS = 35;
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const RULES = [
  ['history: previously', String.raw`\bpreviously\b`],
  ['history: formerly', String.raw`\bformerly\b`],
  ['history: used to', String.raw`\bused to\b`],
  ['history: no longer', String.raw`\bno longer\b`],
  ['history: was renamed', String.raw`\bwas renamed\b`],
  ['history: renamed from', String.raw`\brenamed from\b`],
  ['history: originally', String.raw`\boriginally\b`],
  ['history: historically', String.raw`\bhistorically\b`],
  ['history: until recently', String.raw`\buntil recently\b`],
  [
    'history: as of <date>',
    String.raw`\bas of\s+(?:\d{4}\b|\d{1,2}[/.-]\d|${MONTH}\b|\d{1,2}(?:st|nd|rd|th)?\s+${MONTH}\b)`,
  ],
  ['history: ISO date', String.raw`\b\d{4}-\d{2}-\d{2}\b`],
  ['history: we decided', String.raw`\bwe decided\b`],
  ['history: PR/issue number', String.raw`\bPR\s*#\d+|(?<![\w&/])#\d{1,5}\b`],
  ['history: now uses', String.raw`\bnow uses\b`],
  ['prose: filler: worth noting', String.raw`\bit(?:[’']s| is) worth noting\b`],
  ['prose: filler: note that', String.raw`\bnote that\b`],
  ['prose: filler: in order to', String.raw`\bin order to\b`],
  ['prose: filler: basically', String.raw`\bbasically\b`],
  ['prose: filler: essentially', String.raw`\bessentially\b`],
].map(([name, source]) => [name, new RegExp(source, 'i')]);

const isString = (value) => typeof value === 'string';
const newlines = (text) => '\n'.repeat(text.split('\n').length - 1);

/** The new text's lines, and the indexes of those the old text did not have. */
function addedLines(before, after) {
  const unmatched = new Map();
  for (const line of before.split(/\r?\n/)) {
    unmatched.set(line, (unmatched.get(line) ?? 0) + 1);
  }
  const lines = after.split(/\r?\n/);
  const added = new Set();
  lines.forEach((line, i) => {
    const left = unmatched.get(line) ?? 0;
    if (left > 0) unmatched.set(line, left - 1);
    else added.add(i);
  });
  return { lines, added };
}

/** What a Write replaced: from the payload, else the committed version. */
function originalContent(path, response) {
  if (isString(response?.originalFile)) return response.originalFile;
  if (response?.type !== 'update') return '';
  try {
    return execFileSync(
      'git',
      ['-C', dirname(path), 'show', `HEAD:./${basename(path)}`],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
  } catch {
    return '';
  }
}

function editedPieces(path, input) {
  const { content, edits } = input.tool_input;
  const pieces = [];
  if (isString(content)) {
    pieces.push(
      addedLines(originalContent(path, input.tool_response), content),
    );
  }
  const all = [input.tool_input, ...(Array.isArray(edits) ? edits : [])];
  for (const edit of all) {
    if (!isString(edit?.new_string)) continue;
    const before = isString(edit.old_string) ? edit.old_string : '';
    pieces.push(addedLines(before, edit.new_string));
  }
  return pieces;
}

function repoRoot(path) {
  let dir = dirname(path);
  while (!existsSync(join(dir, '.git'))) {
    if (dirname(dir) === dir) return dirname(path);
    dir = dirname(dir);
  }
  return dir;
}

function isSkipped(path, root) {
  const base = basename(path);
  if (/^CHANGELOG.*\.md$/i.test(base) || /^decisions\.md$/i.test(base)) {
    return true;
  }
  if (path.includes('/apps/website/posts/')) return true;
  if (path.endsWith('/harness/RESULTS.md')) return true;
  let globs;
  try {
    globs = readFileSync(join(root, '.doc-hygiene-ignore'), 'utf8');
  } catch {
    return false;
  }
  const rel = relative(root, path);
  return globs
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => line.replace(/^\/+/, ''))
    .some(
      (glob) =>
        matchesGlob(rel, glob) ||
        (!glob.includes('/') && matchesGlob(base, glob)),
    );
}

/** Drops what is not prose, keeping the line count so indexes stay valid. */
function proseOnly(text, isHtml) {
  let out = text;
  if (isHtml) {
    out = out
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, newlines)
      .replace(/<[^>]+>/g, newlines);
  }
  return out
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, newlines)
    .replace(/`[^`\n]*`/g, '')
    .replace(/\]\([^)\n]*\)/g, ']');
}

/** Runs of non-blank lines, split again at list items, headings, table rows
 * and quotes, so a wrapped paragraph reads as one text. */
function paragraphs(lines) {
  const out = [];
  let current = [];
  const flush = () => {
    if (current.length > 0) out.push(current);
    current = [];
  };
  lines.forEach((line, index) => {
    if (line.trim() === '') {
      flush();
      return;
    }
    if (/^\s*(?:(?:[-*+]|\d+[.)])\s|[#|>])/.test(line)) flush();
    current.push({ index, text: line.trim() });
  });
  flush();
  return out;
}

/** Index of the first line of an added over-long sentence, or undefined. */
function longSentenceLine(paragraph, added) {
  let joined = '';
  const starts = paragraph.map(({ index, text }) => {
    const offset = joined.length;
    joined += `${text} `;
    return { index, offset };
  });
  for (const m of joined.matchAll(/\S.*?(?:[.!?](?=\s|$)|$)/g)) {
    if (m[0].trim().split(/\s+/).length <= MAX_SENTENCE_WORDS) continue;
    const first = starts.findLast((s) => s.offset <= m.index).index;
    const last = starts.findLast((s) => s.offset < m.index + m[0].length).index;
    for (let i = first; i <= last; i++) if (added.has(i)) return first;
  }
  return undefined;
}

function findHits({ lines, added }, isHtml) {
  const prose = proseOnly(lines.join('\n'), isHtml).split('\n');
  const hits = [];
  for (const i of added) {
    for (const [why, pattern] of RULES) {
      if (pattern.test(prose[i])) hits.push({ line: lines[i], why });
    }
  }
  for (const paragraph of paragraphs(prose)) {
    const first = longSentenceLine(paragraph, added);
    if (first === undefined) continue;
    hits.push({
      line: lines[first],
      why: `prose: sentence over ${MAX_SENTENCE_WORDS} words`,
    });
  }
  return hits;
}

function describe({ line, why }, fileLines) {
  const key = line.trim().slice(0, 60);
  const at = key === '' ? -1 : fileLines.findIndex((l) => l.includes(key));
  const text = line.trim().replace(/\s+/g, ' ');
  const snippet = text.length <= 110 ? text : `${text.slice(0, 107)}...`;
  return `L${at < 0 ? '?' : at + 1} [${why}] ${snippet}`;
}

function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const file = input.tool_input?.file_path;
  if (!isString(file) || !/\.(?:md|mdx|html)$/i.test(file)) return;
  const path = resolve(file);
  const root = repoRoot(path);
  if (isSkipped(path, root)) return;

  const isHtml = /\.html$/i.test(path);
  const hits = editedPieces(path, input).flatMap((p) => findHits(p, isHtml));
  if (hits.length === 0) return;

  const fileLines = existsSync(path)
    ? readFileSync(path, 'utf8').split('\n')
    : [];
  const report = hits
    .slice(0, MAX_REPORTED)
    .map((hit) => describe(hit, fileLines));
  if (hits.length > MAX_REPORTED) {
    report.push(`+${hits.length - MAX_REPORTED} more`);
  }
  const additionalContext =
    `doc-hygiene: ${hits.length} hit(s) in the text just added to ` +
    `${relative(root, path)}. Decide each yourself, without asking the user: ` +
    'rewrite history or filler as a rule plus a short reason, or leave it ' +
    'where it is the point (a quoted example, a decision log).\n' +
    report.join('\n');
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext },
    }),
  );
}

try {
  main();
} catch {
  // Fail open: a broken payload or file reports nothing.
}
