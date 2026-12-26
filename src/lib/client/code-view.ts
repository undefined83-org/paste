// Pure helpers for CodeViewer: #L anchors, unified diff detection/coloring,
// and bounded JSON tree parsing (paste#40). No DOM dependencies.

export interface LineRange {
  start: number;
  end: number;
}

export type DiffLineKind = 'ctx' | 'add' | 'del' | 'hunk' | 'meta';

export type JsonTreeResult = { ok: true; value: unknown } | { ok: false };

/** Safe upper bound for client-side JSON tree parsing. */
export const JSON_TREE_MAX_BYTES = 256 * 1024;

/** Upper bound for per-line DOM wrapping so huge logs stay responsive. */
export const MAX_ENHANCED_LINES = 20_000;

const LINE_HASH_RE = /^#?L(\d+)(?:-L?(\d+))?$/i;
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m;

/** Parses #L4 or #L4-L6 (or #L4-6) within [1, maxLine]. */
export function parseLineHash(hash: string, maxLine: number): LineRange | null {
  if (maxLine < 1) return null;
  const m = LINE_HASH_RE.exec(hash.trim());
  if (!m) return null;
  const a = Number.parseInt(m[1], 10);
  const b = m[2] ? Number.parseInt(m[2], 10) : a;
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 1 || b < 1) return null;
  const start = Math.min(a, b);
  const end = Math.min(Math.max(a, b), maxLine);
  if (start > maxLine) return null;
  return { start, end };
}

/** Formats a line range as #L4 or #L4-L6. */
export function formatLineHash(range: LineRange): string {
  return range.start === range.end ? `#L${range.start}` : `#L${range.start}-L${range.end}`;
}

/** Splits text into display lines without a phantom trailing empty line. */
export function splitCodeLines(body: string): string[] {
  if (body === '') return [''];
  const normalized = body.replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Detects unified diff / patch pastes by language, extension, or headers. */
export function isUnifiedDiff(body: string, language: string, filename: string): boolean {
  const lang = language.trim().toLowerCase();
  if (lang === 'diff' || lang === 'patch') return true;
  const lowerName = filename.trim().toLowerCase();
  if (lowerName.endsWith('.diff') || lowerName.endsWith('.patch')) return true;
  if (!HUNK_HEADER_RE.test(body)) return false;
  return /^(?:--- |\+\+\+ |diff --git )/m.test(body);
}

/** Classifies a single line inside a unified diff. */
export function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith('@@')) return 'hunk';
  if (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ')
  ) {
    return 'meta';
  }
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

/** Parses JSON pastes up to JSON_TREE_MAX_BYTES for the collapsible tree view. */
export function tryParseJsonTree(body: string, language: string, filename: string): JsonTreeResult {
  const lang = language.trim().toLowerCase();
  const lowerName = filename.trim().toLowerCase();
  if (lang !== 'json' && !lowerName.endsWith('.json')) return { ok: false };
  if (body.length === 0 || body.length > JSON_TREE_MAX_BYTES) return { ok: false };
  if (body.trim() === '') return { ok: false };
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch {
    return { ok: false };
  }
}
