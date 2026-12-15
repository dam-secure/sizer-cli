import { describe, expect, it } from 'vitest';
import {
  AUTHOR_COLUMNS,
  renderAuthorsTable,
  toAuthorSizedRow,
  writeAuthorsCsv,
  type AuthorSizedRow,
} from '../reporting/authors.js';

function row(overrides: Partial<AuthorSizedRow> = {}): AuthorSizedRow {
  return {
    author: 'alice',
    prs_last_1w: 1,
    prs_last_1m: 1,
    prs_last_3m: 2,
    prs_last_6m: 3,
    avg_pr_additions: 60,
    avg_pr_deletions: 10,
    avg_pr_size: 70,
    total_additions: 180,
    total_deletions: 30,
    total_lines: 150,
    volume_1w: 70,
    volume_1m: 70,
    volume_3m: 140,
    volume_6m: 210,
    ...overrides,
  };
}

describe('authors reporting', () => {
  it('CSV and table share AUTHOR_COLUMNS', () => {
    const csv = writeAuthorsCsv([row(), row({ author: 'bob', volume_6m: 10 })]);
    expect(csv.split('\n')[0]).toBe(AUTHOR_COLUMNS.join(','));

    const table = renderAuthorsTable([row()]);
    expect(table.split('\n')[0].trim().split(/\s+/)).toEqual([...AUTHOR_COLUMNS]);
    expect(table).toContain('TOTAL');
  });

  it('maps aggregate stats onto row fields', () => {
    expect(
      toAuthorSizedRow({
        author: 'alice',
        prsLast1w: 1,
        prsLast1m: 1,
        prsLast3m: 2,
        prsLast6m: 3,
        avgPrAdditions: 60,
        avgPrDeletions: 10,
        avgPrSize: 70,
        totalAdditions: 180,
        totalDeletions: 30,
        totalLines: 150,
        volume1w: 70,
        volume1m: 70,
        volume3m: 140,
        volume6m: 210,
      })
    ).toEqual(row());
  });
});
