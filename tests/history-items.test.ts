import { describe, expect, it } from 'vitest';
import type { Commit } from '../src/protocol/types';
import { buildHistoryItems, WORKING_TREE_OID } from '../webview/historyItems';

const commit = (oid: string, parents: string[] = []): Commit => ({
  oid,
  parents,
  author: 'Test',
  email: 'test@example.com',
  timestamp: 0,
  subject: oid,
});

describe('history display items', () => {
  it('places the Working Tree immediately before a visible HEAD', () => {
    const newest = commit('newest', ['head']),
      head = commit('head', ['older']),
      older = commit('older');
    const items = buildHistoryItems([newest, head, older], head);
    expect(items.map((item) => item.oid)).toEqual(['newest', WORKING_TREE_OID, 'head', 'older']);
    expect(items[1]).toMatchObject({ kind: 'working', parents: ['head'] });
    expect(items[2]).toMatchObject({ kind: 'commit', commit: head });
  });

  it('keeps only a standalone Working Tree when filters omit HEAD', () => {
    const head = commit('head', ['parent']),
      match = commit('match', ['parent']);
    const items = buildHistoryItems([match], head);
    expect(items.map((item) => item.oid)).toEqual([WORKING_TREE_OID, 'match']);
    expect(items[0]).toMatchObject({ kind: 'working', parents: [] });
  });

  it('adds Working Tree on the same page as HEAD, after earlier pages already displayed', () => {
    const side = commit('side', ['base']),
      head = commit('head', ['base']);
    const scope = { headInScope: true };
    expect(buildHistoryItems([side], head, true, scope).map((item) => item.oid)).toEqual(['side']);
    expect(buildHistoryItems([side, head], head, true, scope).map((item) => item.oid)).toEqual([
      'side',
      WORKING_TREE_OID,
      'head',
    ]);
  });

  it('docks Working Tree at the top and connects it to HEAD while its page is pending', () => {
    const tip = commit('ahead', ['head']),
      head = commit('head');
    const dock = { headInScope: true, docked: true };
    const first = buildHistoryItems([tip], head, true, dock);
    const whole = buildHistoryItems([tip, head], head, true, dock);
    expect(first).toEqual(whole.slice(0, 2));
    expect(whole.map((item) => item.oid)).toEqual([WORKING_TREE_OID, 'ahead', 'head']);
    expect(first[0]).toMatchObject({ kind: 'working', parents: ['head'] });
    expect(buildHistoryItems([], head, true, { docked: true })[0].parents).toEqual([]);
  });

  it('renders a standalone mutable root before the first commit exists', () => {
    expect(buildHistoryItems([], undefined)).toEqual([
      { kind: 'working', key: WORKING_TREE_OID, oid: WORKING_TREE_OID, parents: [] },
    ]);
  });

  it('uses projected file-history edges without changing real parents and can omit Working Tree', () => {
    const latest = {
      ...commit('latest', ['hidden']),
      fileHistory: { paths: ['file.txt'], graphParents: ['older'] },
    };
    const items = buildHistoryItems([latest, commit('older')], undefined, false);
    expect(items.map((item) => item.oid)).toEqual(['latest', 'older']);
    expect(items[0]).toMatchObject({ parents: ['older'], commit: { parents: ['hidden'] } });
  });
});
