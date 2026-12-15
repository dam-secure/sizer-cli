/**
 * CSV + table writers for `--authors` output.
 *
 * Same columns in both formats (driven by AUTHOR_COLUMNS).
 */

import Papa from 'papaparse';
import type { AuthorPullRequestStats } from '../analyse/pullRequests.js';

export interface AuthorSizedRow {
  author: string;
  prs_last_1w: number;
  prs_last_1m: number;
  prs_last_3m: number;
  prs_last_6m: number;
  avg_pr_additions: number;
  avg_pr_deletions: number;
  avg_pr_size: number;
  total_additions: number;
  total_deletions: number;
  total_lines: number;
  volume_1w: number;
  volume_1m: number;
  volume_3m: number;
  volume_6m: number;
}

export const AUTHOR_COLUMNS: ReadonlyArray<keyof AuthorSizedRow> = Object.freeze([
  'author',
  'prs_last_1w',
  'prs_last_1m',
  'prs_last_3m',
  'prs_last_6m',
  'avg_pr_additions',
  'avg_pr_deletions',
  'avg_pr_size',
  'total_additions',
  'total_deletions',
  'total_lines',
  'volume_1w',
  'volume_1m',
  'volume_3m',
  'volume_6m',
]);

const RIGHT_ALIGN = new Set<keyof AuthorSizedRow>(
  AUTHOR_COLUMNS.filter((c) => c !== 'author')
);

export function toAuthorSizedRow(stats: AuthorPullRequestStats): AuthorSizedRow {
  return {
    author: stats.author,
    prs_last_1w: stats.prsLast1w,
    prs_last_1m: stats.prsLast1m,
    prs_last_3m: stats.prsLast3m,
    prs_last_6m: stats.prsLast6m,
    avg_pr_additions: stats.avgPrAdditions,
    avg_pr_deletions: stats.avgPrDeletions,
    avg_pr_size: stats.avgPrSize,
    total_additions: stats.totalAdditions,
    total_deletions: stats.totalDeletions,
    total_lines: stats.totalLines,
    volume_1w: stats.volume1w,
    volume_1m: stats.volume1m,
    volume_3m: stats.volume3m,
    volume_6m: stats.volume6m,
  };
}

export function writeAuthorsCsv(rows: readonly AuthorSizedRow[]): string {
  return Papa.unparse(
    {
      fields: [...AUTHOR_COLUMNS],
      data: rows.map((r) => AUTHOR_COLUMNS.map((c) => r[c])),
    },
    { newline: '\n' }
  );
}

export function renderAuthorsTable(rows: readonly AuthorSizedRow[]): string {
  if (rows.length === 0) {
    return 'No authors found with PRs in the last 6 months.\n';
  }

  const cols = AUTHOR_COLUMNS.map((key) => ({
    name: key,
    align: (RIGHT_ALIGN.has(key) ? 'right' : 'left') as 'left' | 'right',
    pick: (r: AuthorSizedRow) => formatCell(key, r),
  }));

  const widths = cols.map((c) =>
    Math.max(c.name.length, ...rows.map((r) => c.pick(r).length))
  );

  const renderRow = (cells: string[]) =>
    cells.map((c, i) => pad(c, widths[i], cols[i].align)).join('  ');

  const headerLine = renderRow(cols.map((c) => c.name));
  const separator = widths.map((w) => '-'.repeat(w)).join('  ');
  const dataLines = rows.map((r) => renderRow(cols.map((c) => c.pick(r))));

  const totalsCells = AUTHOR_COLUMNS.map((key) => {
    if (key === 'author') return 'TOTAL';
    if (
      key === 'prs_last_1w' ||
      key === 'prs_last_1m' ||
      key === 'prs_last_3m' ||
      key === 'prs_last_6m' ||
      key === 'total_additions' ||
      key === 'total_deletions' ||
      key === 'total_lines' ||
      key === 'volume_1w' ||
      key === 'volume_1m' ||
      key === 'volume_3m' ||
      key === 'volume_6m'
    ) {
      return fmtNum(rows.reduce((s, r) => s + r[key], 0));
    }
    return '—';
  });

  return (
    [headerLine, separator, ...dataLines, separator, renderRow(totalsCells)].join(
      '\n'
    ) + '\n'
  );
}

function formatCell(key: keyof AuthorSizedRow, row: AuthorSizedRow): string {
  const value = row[key];
  if (typeof value === 'number') return fmtNum(value);
  return value;
}

function pad(s: string, width: number, align: 'left' | 'right'): string {
  if (s.length >= width) return s;
  const fill = ' '.repeat(width - s.length);
  return align === 'left' ? s + fill : fill + s;
}

function fmtNum(n: number): string {
  return n.toLocaleString('en-US');
}
