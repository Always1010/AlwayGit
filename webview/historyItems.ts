import type { Commit } from '../src/protocol/types';

export const WORKING_TREE_OID = 'alwaygit:working-tree';

export type HistoryItem =
  | {
      kind: 'working';
      key: typeof WORKING_TREE_OID;
      oid: typeof WORKING_TREE_OID;
      parents: string[];
    }
  | { kind: 'commit'; key: string; oid: string; parents: string[]; commit: Commit };

/**
 * Dock the Working Tree at the top, or place it immediately before a visible
 * HEAD in the ordinary layout. An out-of-scope HEAD leaves it standalone.
 */
export function buildHistoryItems(
  commits: readonly Commit[],
  head?: Commit,
  showWorking = true,
  { headInScope = false, docked = false } = {},
): HistoryItem[] {
  const commitItems: HistoryItem[] = commits.map((commit) => ({
    kind: 'commit',
    key: commit.oid,
    oid: commit.oid,
    parents: commit.fileHistory?.graphParents ?? commit.parents,
    commit,
  }));
  if (!showWorking) return commitItems;
  const headIndex = head ? commits.findIndex((commit) => commit.oid === head.oid) : -1;
  if (!docked && headIndex === -1 && headInScope) return commitItems;
  const working: HistoryItem = {
    kind: 'working',
    key: WORKING_TREE_OID,
    oid: WORKING_TREE_OID,
    parents: head && (headIndex >= 0 || (docked && headInScope)) ? [head.oid] : [],
  };
  commitItems.splice(!docked && headIndex >= 0 ? headIndex : 0, 0, working);
  return commitItems;
}
