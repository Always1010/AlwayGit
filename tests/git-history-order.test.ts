import { afterEach, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { GitService } from '../src/git/service';
import { layoutGraph } from '../webview/graph/layout';
import { buildHistoryItems } from '../webview/historyItems';
import { gitFixtures, git, commitFile } from './support/git-fixture';

const fixtures = gitFixtures('alwaygit-history-order-');
afterEach(fixtures.cleanup);

it('uses native Git order across pages, checkout, filters and file history', async () => {
  const { root, repo } = await fixtures.setup();
  const base = await commitFile(root, 'target.txt', 'base', 'base');
  let stream = '';
  for (const [index, branch, parent] of [
    [1, 'topic', base],
    [2, 'topic', ':1'],
    [3, 'main', base],
    [4, 'main', ':3'],
  ] as const) {
    const subject = `${branch}-${index}`;
    stream += `commit refs/heads/${branch}\nmark :${index}\ncommitter Test <test@example.com> ${1700000000 + index} +0000\ndata ${subject.length}\n${subject}\nfrom ${parent}\nM 100644 inline target.txt\ndata ${subject.length}\n${subject}\n`;
  }
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      'git',
      ['-C', root, 'fast-import', '--quiet'],
      { windowsHide: true },
      (error) => (error ? reject(error) : resolve()),
    );
    child.stdin!.end(stream);
  });
  const topic = await git(root, 'rev-parse', 'topic');
  const main = await git(root, 'rev-parse', 'main');
  const expected = (await git(root, 'rev-list', '--topo-order', main, topic)).split(/\r?\n/);
  await git(root, 'checkout', '-f', 'topic');
  await git(root, 'update-ref', 'refs/remotes/origin/main', base);
  let topologyReads = 0;
  const service = new GitService({
    environment: async (_repo, args) => {
      if (args[0] === 'rev-list' && args.includes('--topo-order')) topologyReads++;
      return {};
    },
  });
  const query = { tips: ['main', 'topic'], head: topic, limit: 2 };
  const first = await service.history(repo, query);
  expect(first.commits.map((commit) => commit.oid)).toEqual(expected.slice(0, 2));
  expect(first.commits.map((commit) => commit.subject)).toEqual(['main-4', 'main-3']);
  expect(first).toMatchObject({ headInScope: true, head: { oid: topic } });
  // Move a selected ref and checkout another branch after the first page.
  await git(root, 'checkout', 'main');
  const later = await commitFile(root, 'later.txt', 'later');
  const second = await service.history(repo, {
    ...query,
    tips: first.tips,
    offset: first.nextOffset,
  });
  const third = await service.history(repo, {
    ...query,
    tips: first.tips,
    offset: second.nextOffset,
  });
  const commits = [...first.commits, ...second.commits, ...third.commits];
  expect(commits.map((commit) => commit.oid)).toEqual(expected);
  expect(topologyReads).toBe(1);
  expect(third.hasMore).toBe(false);
  expect(commits.map((commit) => commit.pushed)).toEqual([false, false, false, false, true]);
  expect(commits[0].timestamp).toBeGreaterThan(commits[2].timestamp);

  const items = buildHistoryItems(commits, first.head);
  const whole = layoutGraph(items);
  expect(whole.rows.map((row) => row.lane)).toEqual([0, 0, 1, 1, 1, 0]);
  for (let boundary = 0; boundary <= items.length; boundary++) {
    const start = layoutGraph(items.slice(0, boundary));
    const end = layoutGraph(items.slice(boundary), start.endState);
    expect([...start.rows, ...end.rows]).toEqual(whole.rows);
  }
  const pinned = { tips: first.tips, head: topic, limit: 100 };
  expect((await service.history(repo, pinned)).commits).toEqual(commits);
  const switched = await service.history(repo, { ...pinned, head: main });
  expect(switched.commits).toEqual(commits);
  expect(topologyReads).toBe(1);
  expect(
    (await service.history(repo, { ...pinned, tips: [main] })).commits.map((commit) => commit.oid),
  ).not.toContain(topic);
  expect(
    (await service.history(repo, { ...pinned, search: 'main-' })).commits.map(
      (commit) => commit.subject,
    ),
  ).toEqual(['main-4', 'main-3']);
  expect(
    (await service.history(repo, { ...pinned, filters: { author: 'test@example.com' } })).commits,
  ).toEqual(commits);
  const file = await service.history(repo, {
    ...pinned,
    file: { path: 'target.txt', revision: topic },
  });
  expect(file.commits.map((commit) => commit.oid)).toEqual(commits.map((commit) => commit.oid));
  const switchedFile = await service.history(repo, {
    ...pinned,
    head: later,
    file: { path: 'target.txt', revision: later },
  });
  expect(switchedFile.headInScope).toBe(false);
  expect(switchedFile.commits.map((commit) => commit.oid)).toEqual(
    switched.commits.map((commit) => commit.oid),
  );
  await git(root, 'update-ref', 'refs/remotes/origin/main', main);
  const fetched = await service.history(repo, pinned);
  expect(fetched.commits.map((commit) => commit.oid)).toEqual(commits.map((commit) => commit.oid));
  expect(fetched.commits.map((commit) => commit.pushed)).toEqual([true, true, false, false, true]);

  const tree = await git(root, 'rev-parse', `${main}^{tree}`);
  const merge = await git(root, 'commit-tree', tree, '-p', main, '-p', topic, '-m', 'merge');
  const merged = await service.history(repo, { tips: [merge], head: merge });
  expect(merged.commits.map((commit) => commit.oid)).toEqual([
    merge,
    topic,
    expected[3],
    main,
    expected[1],
    base,
  ]);

  const headFirst = { ...query, tips: first.tips, headFirst: true };
  const docked = await service.history(repo, headFirst);
  const dockedNext = await service.history(repo, {
    ...headFirst,
    offset: docked.nextOffset,
    limit: 100,
  });
  const expectedDocked = [topic, ...expected.filter((oid) => oid !== topic)];
  expect(docked.commits.map((commit) => commit.oid)).toEqual(expectedDocked.slice(0, 2));
  expect([...docked.commits, ...dockedNext.commits].map((commit) => commit.oid)).toEqual(
    expectedDocked,
  );
  const dockedFile = await service.history(repo, {
    ...headFirst,
    limit: 100,
    file: { path: 'target.txt', revision: topic },
  });
  expect(dockedFile.commits.map((commit) => commit.oid)).toEqual(expectedDocked);
  const offScope = await service.history(repo, { ...headFirst, tips: [main] });
  expect(offScope.headInScope).toBe(false);
  expect(offScope.commits.map((commit) => commit.oid)).toEqual(expected.slice(0, 2));

  const bound = { tips: [merge, main], head: topic };
  const afterMerge = await service.history(repo, { ...bound, headFirst: true, limit: 1 });
  expect(afterMerge).toMatchObject({ headInScope: true, commits: [{ oid: merge }] });
  expect((await service.history(repo, { ...bound, headFirst: true })).commits).toEqual(
    (await service.history(repo, bound)).commits,
  );
  const mergedFile = { ...bound, file: { path: 'target.txt', revision: topic } };
  const mergedFileDocked = await service.history(repo, { ...mergedFile, headFirst: true });
  expect(mergedFileDocked.commits[0]?.oid).toBe(merge);
  expect(mergedFileDocked.commits).toEqual((await service.history(repo, mergedFile)).commits);
});
