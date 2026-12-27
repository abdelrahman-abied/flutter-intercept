import { describe, expect, it } from 'vitest';
import * as path from 'path';
import { gitIgnoreStatus } from '../../src/recordings/gitignore';

describe('gitIgnoreStatus', () => {
  const repo = path.resolve('/r');
  const fs = { kind: async (p: string) => (p === path.join(repo, '.git') ? 'dir' : undefined), readFile: async () => '' } as unknown as Parameters<typeof gitIgnoreStatus>[1];

  it('REVIEW-20 #2.7: a folder whose name starts with two dots is in the repository', async () => {
    expect(await gitIgnoreStatus(path.join(repo, 'exports', 'a.json'), fs)).toBe('not-ignored');
    expect(await gitIgnoreStatus(path.join(repo, '..exports', 'a.json'), fs)).toBe('not-ignored');
    expect(await gitIgnoreStatus(path.resolve('/elsewhere/a.json'), fs)).toBe('no-repo');
  });
});
