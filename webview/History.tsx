import { HistorySearch } from './HistorySearch';
import { hasHistorySearch, historySearchKey } from '../src/protocol/history-search';
import { TagStatus } from './TagRemoteStatus';
import { GraphRow, GRAPH_LANE_WIDTH, layoutGraph, type GraphCommit } from './graph';
import { Button, Empty, Icon, ResizeHandle } from './ui';

import { uiText } from './text';
import { indexRefs } from './refIndex';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type React from 'react';

import { useSnapshotFields, useWorkbenchFields } from './subscriptions';
import { useTranslation } from './i18n';

import type { ContextHandler } from './Sidebar';
import { selectionForClick } from './commitSelection';
import { effectiveRowHeight } from './appearance';
import { buildHistoryItems, WORKING_TREE_OID, type HistoryItem } from './historyItems';
import { handleSelectionKeyboard } from './selectionKeyboard';
import { useShortcuts } from './shortcuts';
import { shortcutAria, shortcutTitle } from './shortcutKeys';
import { fileHistoryKey } from '../src/protocol/history';
import { fileHistoryChanges } from './refresh';

const sameGraphPrefix = (prior: readonly GraphCommit[], next: readonly GraphCommit[]) =>
  prior.every((commit, index) => {
    const candidate = next[index];
    return (
      candidate?.oid === commit.oid &&
      candidate.main === commit.main &&
      candidate.firstParent === commit.firstParent &&
      candidate.working === commit.working &&
      candidate.parents.length === commit.parents.length &&
      candidate.parents.every((parent, parentIndex) => parent === commit.parents[parentIndex])
    );
  });

function HistoryPanel({
  context,
  checkout,
  checkoutBranch,
}: {
  context: ContextHandler;
  checkout(oid: string): void;
  checkoutBranch(name: string, remote?: boolean): void;
}) {
  const state = {
      ...useWorkbenchFields(
        'historyFilters',
        'setHistoryFilters',
        'cancelHistory',
        'shortcutOverrides',
        'singleKeyShortcuts',
        'appearance',
        'checkedRefs',
        'commits',
        'hasMore',
        'historyHead',
        'historyLoading',
        'language',
        'layout',
        'loadHistory',
        'locateCommit',
        'locateToken',
        'locatingOid',
        'repoId',
        'search',
        'selectCommit',
        'selectWorking',
        'selectedOid',
        'selectedOids',
        'selectionAnchor',
        'setCommitSelection',
        'setLayout',
        'setSearch',
        'tab',
      ),
      snapshot: useSnapshotFields('head', 'branch', 'defaultBranch', 'refs', 'changes'),
    },
    t = useTranslation(),
    viewport = useRef<HTMLDivElement>(null),
    header = useRef<HTMLDivElement>(null),
    pendingSelection = useRef<string | undefined>(undefined),
    pendingRowFocus = useRef<string | undefined>(undefined),
    cached = useRef<
      | {
          commits: GraphCommit[];
          paletteKey: string;
          dockedHead?: string;
          graph: ReturnType<typeof layoutGraph>;
        }
      | undefined
    >(undefined);
  const [filtersOpen, setFiltersOpen] = useState(hasHistorySearch(state.historyFilters));
  const stopLabel =
    state.search.trim() || hasHistorySearch(state.historyFilters)
      ? t('history.search.cancel')
      : t('history.stopLoading');
  useEffect(() => {
    if (hasHistorySearch(state.historyFilters)) setFiltersOpen(true);
  }, [state.historyFilters]);
  const searchInput = useRef<HTMLInputElement>(null);
  useShortcuts({
    search: {
      enabled: true,
      run: () => {
        searchInput.current?.focus();
        searchInput.current?.select();
      },
    },
  });
  const [hoveredPath, setHoveredPath] = useState<string | undefined>(undefined);
  const {
    displayedHistory,
    historyError,
    fileHistory,
    historyFilePaths,
    clearFileHistory,
    setCheckedRefs,
  } = useWorkbenchFields(
    'displayedHistory',
    'historyError',
    'fileHistory',
    'historyFilePaths',
    'clearFileHistory',
    'setCheckedRefs',
  );
  const navigation = useWorkbenchFields(
    'historyRestoreToken',
    'historyRestoreTop',
    'setHistoryScroll',
    'historyBackDepth',
    'backHistory',
    'resetHistory',
    'busy',
  );
  const canAppend =
    !historyError &&
    !!displayedHistory &&
    displayedHistory.search === state.search &&
    historySearchKey(displayedHistory.historyFilters) === historySearchKey(state.historyFilters) &&
    fileHistoryKey(displayedHistory.fileHistory) === fileHistoryKey(fileHistory) &&
    displayedHistory.refs.join('\0') === (state.checkedRefs ?? []).join('\0');
  const searching =
    (displayedHistory?.search ?? state.search).length > 0 ||
    hasHistorySearch(displayedHistory ? displayedHistory.historyFilters : state.historyFilters);
  const displayedFile = displayedHistory ? displayedHistory.fileHistory : fileHistory;
  const workingChanges = state.snapshot
    ? fileHistoryChanges({ changes: state.snapshot.changes }, displayedFile, historyFilePaths)
    : [];
  const working = !displayedFile || workingChanges.length > 0;
  const refIndex = indexRefs(state.snapshot?.refs);
  const refByName = useMemo(
    () => new Map(state.snapshot?.refs.map((ref) => [ref.fullName, ref])),
    [state.snapshot?.refs],
  );
  const describeRefs = (refs: readonly string[]) =>
    refs
      .map((name) => {
        const ref = refByName.get(name);
        return ref
          ? t(
              ref.kind === 'tag'
                ? 'history.locationTag'
                : ref.kind === 'remote'
                  ? 'history.locationRemote'
                  : 'history.locationBranch',
              { name: ref.name },
            )
          : name;
      })
      .join(' · ') || t('history.locationNoRefs');
  const requestedRefs = state.checkedRefs ?? [],
    requestedScope =
      (fileHistory ? `${fileHistory.path} · ` : '') +
      describeRefs(requestedRefs.slice(0, 2)) +
      (requestedRefs.length > 2
        ? ` · ${t('history.locationOtherRefs', { count: requestedRefs.length - 2 })}`
        : '');
  const currentRef =
    state.snapshot?.refs.find((ref) => ref.kind === 'local' && ref.name === state.snapshot?.branch)
      ?.fullName ?? 'HEAD';
  const currentScope = requestedRefs.length === 1 && requestedRefs[0] === currentRef;
  const showResetHistory =
    !!state.snapshot?.head &&
    !!state.checkedRefs &&
    (!!state.search || hasHistorySearch(state.historyFilters) || !!fileHistory || !currentScope);
  const headOid = state.historyHead?.oid;
  const headInScope = displayedHistory?.headInScope;
  const docked = displayedHistory?.headFirst === true;
  const dockedHead =
    docked && headOid && (headInScope ?? state.commits.some((commit) => commit.oid === headOid))
      ? headOid
      : undefined;
  const items = useMemo(
    () =>
      buildHistoryItems(state.commits, state.historyHead, working, {
        headInScope: !searching && headInScope,
        docked,
      }),
    [state.commits, state.historyHead, working, searching, headInScope, docked],
  );
  const mainOids = useMemo(() => {
    const result = new Set<string>(),
      all = state.historyHead ? [state.historyHead, ...state.commits] : state.commits,
      byOid = new Map(all.map((commit) => [commit.oid, commit])),
      name = state.snapshot?.defaultBranch;
    if (!name) return result;
    let oid =
      state.snapshot?.refs.find((ref) => ref.kind === 'local' && ref.name === name)?.oid ??
      state.snapshot?.refs.find((ref) => ref.kind === 'remote' && ref.name.endsWith(`/${name}`))
        ?.oid;
    while (oid && !result.has(oid)) {
      result.add(oid);
      oid = byOid.get(oid)?.parents[0];
    }
    return result;
  }, [state.commits, state.historyHead, state.snapshot?.defaultBranch, state.snapshot?.refs]);
  const mainParents = useMemo(() => {
    const result = new Map<string, string>();
    for (const item of items) {
      const parent = item.parents[0];
      if (parent && (mainOids.has(item.oid) || (item.kind === 'working' && mainOids.has(parent))))
        result.set(item.oid, parent);
    }
    return result;
  }, [items, mainOids]);
  const graphCommits = useMemo<GraphCommit[]>(
    () =>
      items.map((item) => ({
        oid: item.oid,
        parents: item.parents,
        main: mainParents.has(item.oid),
        working: item.kind === 'working',
        firstParent: item.kind === 'commit' ? item.commit.fileHistory?.graphFirstParent : undefined,
      })),
    [items, mainParents],
  );
  const paletteKey = `${state.appearance.palette}:${state.appearance.colors.light.join(',')}:${state.appearance.colors.dark.join(',')}`;
  const graph = useMemo(() => {
    if (searching) {
      cached.current = undefined;
      return undefined;
    }
    const prior = cached.current;
    let result: ReturnType<typeof layoutGraph>;
    if (
      prior &&
      prior.paletteKey === paletteKey &&
      prior.dockedHead === dockedHead &&
      graphCommits.length > prior.commits.length &&
      sameGraphPrefix(prior.commits, graphCommits)
    ) {
      const tail = layoutGraph(
        graphCommits.slice(prior.commits.length),
        prior.graph.endState,
        state.appearance.palette,
        state.appearance.colors,
        dockedHead,
      );
      result = {
        rows: [...prior.graph.rows, ...tail.rows],
        endState: tail.endState,
        laneCount: Math.max(prior.graph.laneCount, tail.laneCount),
      };
    } else
      result = layoutGraph(
        graphCommits,
        undefined,
        state.appearance.palette,
        state.appearance.colors,
        dockedHead,
      );
    cached.current = { commits: graphCommits, paletteKey, dockedHead, graph: result };
    return result;
  }, [graphCommits, paletteKey, dockedHead, searching]);
  const rowHeight = effectiveRowHeight(state.layout),
    width = graph ? Math.max(state.layout.graph, graph.laneCount * GRAPH_LANE_WIDTH + 8) : 0;
  const previousRowHeight = useRef(rowHeight);
  const lastScrollTop = useRef(0);
  const virtual = useVirtualizer({
    count: items.length,
    getScrollElement: () => viewport.current,
    estimateSize: () => rowHeight,
    overscan: 10,
  });
  const rows = virtual.getVirtualItems();
  useLayoutEffect(() => {
    const anchor = lastScrollTop.current / previousRowHeight.current;
    virtual.measure();
    if (previousRowHeight.current !== rowHeight) {
      lastScrollTop.current = anchor * rowHeight;
      virtual.scrollToOffset(lastScrollTop.current);
    }
    previousRowHeight.current = rowHeight;
  }, [rowHeight, state.layout.font]);
  useEffect(
    () => setHoveredPath(undefined),
    [state.repoId, paletteKey, dockedHead, state.search, fileHistoryKey(fileHistory)],
  );
  useEffect(() => {
    const last = rows.at(-1);
    if (
      canAppend &&
      last &&
      last.index >= items.length - 10 &&
      state.hasMore &&
      !state.historyLoading &&
      !state.locatingOid
    )
      void state.loadHistory(true);
  }, [
    rows.at(-1)?.index,
    items.length,
    state.hasMore,
    state.historyLoading,
    state.locatingOid,
    canAppend,
  ]);
  const refsKey = (displayedHistory?.refs ?? state.checkedRefs ?? []).join('\0');
  useEffect(() => {
    viewport.current?.scrollTo({ top: 0, left: 0 });
  }, [state.repoId, refsKey, state.search, fileHistoryKey(displayedFile), docked]);
  useEffect(() => {
    pendingSelection.current = state.tab === 'changes' ? WORKING_TREE_OID : state.selectedOid;
  }, [state.selectedOid, state.locateToken, state.repoId, state.tab]);
  useEffect(() => {
    const key = pendingSelection.current;
    if (!key) return;
    const index = items.findIndex((item) => item.key === key);
    if (index >= 0) {
      const target =
        items[index].kind === 'commit' &&
        items[index].oid === state.snapshot?.head &&
        items[index - 1]?.kind === 'working'
          ? index - 1
          : index;
      virtual.scrollToIndex(target, { align: 'auto' });
      pendingSelection.current = undefined;
    }
  }, [items, state.selectedOid, state.locateToken, state.repoId, state.tab]);
  useEffect(() => {
    if (!navigation.historyRestoreToken) return;
    pendingSelection.current = undefined;
    virtual.scrollToOffset(navigation.historyRestoreTop);
  }, [navigation.historyRestoreToken]);
  useEffect(() => {
    const key = pendingRowFocus.current;
    if (!key) return;
    const target = [
      ...(viewport.current?.querySelectorAll<HTMLElement>('[data-history-key]') ?? []),
    ].find((element) => element.dataset.historyKey === key);
    if (target) {
      target.focus();
      pendingRowFocus.current = undefined;
    }
  }, [rows.at(0)?.index, rows.at(-1)?.index, state.selectedOid, state.tab]);
  useEffect(() => {
    pendingRowFocus.current = undefined;
  }, [state.repoId]);
  const columns = {
    gridTemplateColumns: `${searching ? '' : `${width}px `}minmax(180px,1fr) ${state.layout.author}px ${state.layout.date}px`,
  };
  const locateOid =
    state.selectedOids.length === 1 &&
    state.commits.some((commit) => commit.oid === state.selectedOids[0])
      ? state.selectedOids[0]
      : undefined;
  const choose = (
    event: React.MouseEvent | React.KeyboardEvent,
    item: Extract<HistoryItem, { kind: 'commit' }>,
  ) => {
    const oid = item.oid;
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey) {
      void state.selectCommit(oid);
      return;
    }
    const next = selectionForClick(
        state.commits.map((commit) => commit.oid),
        state.selectedOids,
        state.selectionAnchor,
        oid,
        { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey },
      ),
      primary = next.selected.includes(oid) ? oid : next.selected.at(-1);
    state.setCommitSelection(next.selected, next.anchor, primary);
  };
  const openContext = (event: React.MouseEvent | React.KeyboardEvent, oid: string) => {
    const selected = state.selectedOids.includes(oid) ? state.selectedOids : [oid];
    if (!state.selectedOids.includes(oid)) state.setCommitSelection([oid], oid, oid);
    context(event, { kind: 'commit', oid, oids: selected });
  };
  const selectItem = (item: HistoryItem) => {
    if (item.kind === 'working') state.selectWorking();
    else void state.selectCommit(item.oid);
  };
  const move = (index: number, direction: -1 | 1) => {
    const next = Math.min(items.length - 1, Math.max(0, index + direction)),
      item = items[next];
    if (item && next !== index) {
      pendingRowFocus.current = item.key;
      virtual.scrollToIndex(next, { align: 'auto' });
      selectItem(item);
    }
  };
  const keyboard = (event: React.KeyboardEvent, index: number, item: HistoryItem) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (item.kind === 'working') state.selectWorking();
      else choose(event, item);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      move(index, event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      event.stopPropagation();
      if (item.kind === 'working') context(event, { kind: 'working-tree' });
      else openContext(event, item.oid);
    }
  };
  const conflictCount = workingChanges.filter((change) => change.conflict).length,
    changeCount = workingChanges.length,
    branch = state.snapshot?.branch || uiText('history.detachedHEAD');
  const selectionKeys = (event: React.KeyboardEvent<HTMLElement>) => {
    const oids = items.flatMap((item) => (item.kind === 'commit' ? [item.oid] : [])),
      primary = state.selectedOid && oids.includes(state.selectedOid) ? state.selectedOid : oids[0];
    handleSelectionKeyboard(
      event,
      () => state.setCommitSelection(oids, primary, primary),
      () => state.setCommitSelection([]),
    );
  };
  return (
    <section className="history-panel" data-testid="history" onKeyDownCapture={selectionKeys}>
      <div className="pane-heading">
        <strong>
          {searching
            ? t('history.commitSearchResults')
            : t('history.graphHeading', {
                heading: t(displayedFile ? 'history.fileHistory' : 'history.commitHistory'),
              })}
        </strong>
        <div className="inline-actions history-heading-actions">
          <Button
            icon="arrow-left"
            className="icon-only"
            title={t('history.locationBack')}
            aria-label={t('history.locationBack')}
            disabled={!navigation.historyBackDepth || navigation.busy}
            onClick={navigation.backHistory}
          />
          {showResetHistory && (
            <Button
              icon="target"
              className="icon-only"
              title={t(
                state.snapshot?.branch ? 'history.locationReset' : 'history.locationResetHead',
              )}
              aria-label={t(
                state.snapshot?.branch ? 'history.locationReset' : 'history.locationResetHead',
              )}
              disabled={navigation.busy}
              onClick={navigation.resetHistory}
            />
          )}
          <label className="search">
            <Icon name="search" />
            <input
              ref={searchInput}
              title={shortcutTitle(
                t('history.searchCommitHistory'),
                'search',
                state.singleKeyShortcuts,
                state.shortcutOverrides,
              )}
              aria-keyshortcuts={shortcutAria(
                'search',
                state.singleKeyShortcuts,
                state.shortcutOverrides,
              )}
              aria-label={uiText('history.searchCommitHistoryVariant2')}
              placeholder={t('history.filterCommitMessages')}
              value={state.search}
              onChange={(e) => state.setSearch(e.target.value)}
            />
          </label>
          <Button
            icon="filter"
            className="icon-only"
            title={t('history.search.advanced')}
            aria-label={t('history.search.advanced')}
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen(!filtersOpen)}
          />
        </div>
      </div>
      {filtersOpen && (
        <HistorySearch value={state.historyFilters} onApply={state.setHistoryFilters} />
      )}
      {state.historyLoading && (
        <Button
          icon="primitive-square"
          className="history-search-cancel stop-operation-button"
          title={stopLabel}
          aria-label={stopLabel}
          onClick={state.cancelHistory}
        >
          {stopLabel}
        </Button>
      )}
      {fileHistory && (
        <div className="history-file-scope" role="group" aria-label={t('history.fileHistory')}>
          <Icon name="history" />
          <span className="truncate" title={fileHistory.path}>
            {fileHistory.path}
          </span>
          <span className="history-file-refs truncate" title={describeRefs(requestedRefs)}>
            {describeRefs(requestedRefs.slice(0, 2))}
            {requestedRefs.length > 2 ? '…' : ''}
          </span>
          <Button
            className="icon-only"
            icon="git-branch"
            title={t('history.allBranches')}
            aria-label={t('history.allBranches')}
            disabled={navigation.busy}
            onClick={() =>
              setCheckedRefs([
                ...new Set([
                  ...(state.snapshot?.refs
                    .filter((ref) => ref.kind === 'local' || ref.kind === 'remote')
                    .map((ref) => ref.fullName) ?? []),
                  ...(state.snapshot?.head ? ['HEAD'] : []),
                ]),
              ])
            }
          />
          <Button
            className="icon-only"
            icon="close"
            title={t('history.exitFileHistory')}
            aria-label={t('history.exitFileHistory')}
            onClick={clearFileHistory}
          />
        </div>
      )}
      <div className="history-caption selection-summary">
        {state.historyLoading ? (
          <span className="history-read-status" role="status" aria-live="polite">
            <Icon name="loading" className="feedback-spinner" />
            <span className="truncate">
              {t(state.locatingOid ? 'history.locationLocating' : 'history.locationLoading', {
                scope: requestedScope,
                oid: state.locatingOid?.slice(0, 12) ?? '—',
              })}
              {state.search && ` · ${t('history.locationSearch', { search: state.search })}`}
            </span>
          </span>
        ) : historyError ? (
          <span className="history-read-status" role="status" aria-live="polite">
            <Icon name="warning" />
            <span className="truncate">
              {t('history.locationFailed', { scope: requestedScope, error: historyError })}
            </span>
            <Button
              icon="refresh"
              className="icon-only"
              title={t('history.locationRetry')}
              aria-label={t('history.locationRetry')}
              onClick={() => void state.loadHistory()}
            />
          </span>
        ) : (
          <span>
            {displayedHistory?.refs.length ?? state.checkedRefs?.length ?? 0} {t('history.refs')} ·{' '}
            {`${state.commits.length}${state.hasMore ? '+' : ''} ${searching ? t('history.matchingCommits') : uiText('history.commit')}`}
            {!searching &&
              ` · ${t(displayedFile ? 'history.fileGraphHint' : 'history.sharedAncestryShownOnce')}`}
            {state.locatingOid && ` · ${t('history.locatingCommit')}`}
            {state.selectedOids.length > 1
              ? ` · ${state.selectedOids.length} ${t('history.commitsSelected')}`
              : ''}
          </span>
        )}
        <div
          className="push-state-legend"
          title={t('tags.commitLegend')}
          aria-label={t('history.commitPushStatusLegend')}
        >
          <span>
            <i className="push-node pushed" />
            {t('history.pushed')}
          </span>
          <span>
            <i className="push-node local" />
            {t('history.localOnly')}
          </span>
        </div>
        {(searching || !!displayedFile) && (
          <Button
            icon="go-to-file"
            aria-label={t('history.locateInFullHistory')}
            title={t('history.locateInFullHistory')}
            disabled={!locateOid || state.historyLoading}
            onClick={() => {
              if (locateOid) void state.locateCommit(locateOid);
            }}
          />
        )}
        {state.selectedOids.length > 1 && (
          <Button icon="close" onClick={() => state.setCommitSelection([])}>
            {t('history.clear')}
          </Button>
        )}
      </div>
      <div
        className="history-table"
        role="table"
        aria-label={uiText('history.commitHistoryVariant2')}
        aria-multiselectable="true"
        aria-rowcount={items.length + 1}
      >
        <div ref={header} className="history-header-scroll">
          <div
            className="history-columns"
            style={{ ...columns, minWidth: width + 180 + state.layout.author + state.layout.date }}
            role="row"
          >
            {!searching && (
              <span role="columnheader" className="resizable-column-end">
                {uiText('history.graph')}
                <ResizeHandle
                  axis="x"
                  label={uiText('history.resizeGraphColumn')}
                  className="column-grip column-grip-end"
                  value={state.layout.graph}
                  min={48}
                  max={180}
                  onChange={(graph) => state.setLayout({ graph })}
                />
              </span>
            )}
            <span role="columnheader">{t('history.messageRefs')}</span>
            <span role="columnheader" className="resizable-column-start">
              {t('history.author')}
              <ResizeHandle
                axis="x"
                label={uiText('history.resizeAuthorColumn')}
                className="column-grip column-grip-start"
                value={state.layout.author}
                min={64}
                max={220}
                reverse
                onChange={(author) => state.setLayout({ author })}
              />
            </span>
            <span role="columnheader" className="resizable-column-start">
              {t('history.date')}
              <ResizeHandle
                axis="x"
                label={uiText('history.resizeDateColumn')}
                className="column-grip column-grip-start"
                value={state.layout.date}
                min={82}
                max={220}
                reverse
                onChange={(date) => state.setLayout({ date })}
              />
            </span>
          </div>
        </div>
        <div
          className="history-viewport"
          ref={viewport}
          role="rowgroup"
          tabIndex={0}
          onMouseLeave={() => setHoveredPath(undefined)}
          onScroll={(event) => {
            lastScrollTop.current = event.currentTarget.scrollTop;
            navigation.setHistoryScroll(event.currentTarget.scrollTop);
            if (header.current) header.current.scrollLeft = event.currentTarget.scrollLeft;
          }}
          onKeyDown={(event) => {
            if (
              !['ArrowUp', 'ArrowDown'].includes(event.key) ||
              event.target !== event.currentTarget
            )
              return;
            event.preventDefault();
            const index =
              state.tab === 'changes'
                ? items.findIndex((item) => item.kind === 'working')
                : items.findIndex(
                    (item) => item.kind === 'commit' && item.oid === state.selectedOid,
                  );
            move(index < 0 ? 0 : index, event.key === 'ArrowDown' ? 1 : -1);
          }}
        >
          <div
            className="history-rows"
            style={{
              height: virtual.getTotalSize(),
              minWidth: width + 180 + state.layout.author + state.layout.date,
            }}
          >
            {rows.map((row) => {
              const item = items[row.index],
                graphRow = graph?.rows[row.index],
                selected =
                  item.kind === 'working'
                    ? state.tab === 'changes'
                    : state.tab === 'history' && state.selectedOids.includes(item.oid);
              if (item.kind === 'working')
                return (
                  <div
                    key={item.key}
                    data-history-key={item.key}
                    data-working-tree
                    title={shortcutTitle(
                      t('history.viewWorkingTree'),
                      'working',
                      state.singleKeyShortcuts,
                      state.shortcutOverrides,
                    )}
                    aria-keyshortcuts={shortcutAria(
                      'working',
                      state.singleKeyShortcuts,
                      state.shortcutOverrides,
                    )}
                    role="row"
                    tabIndex={0}
                    aria-rowindex={row.index + 2}
                    aria-selected={selected}
                    aria-label={`${t('history.workingTree')}, ${changeCount} ${t('history.changes')}, ${branch}, ${t('history.uncommitted')}`}
                    className={`commit-row commit-row-interactive working-tree-row ${selected ? 'selected' : ''} ${row.index % 2 ? 'alternate' : ''}`}
                    style={{
                      ...columns,
                      position: 'absolute',
                      transform: `translateY(${row.start}px)`,
                      height: rowHeight,
                      width: '100%',
                    }}
                    onClick={(event) => {
                      event.currentTarget.focus();
                      state.selectWorking();
                    }}
                    onContextMenu={(event) => {
                      event.currentTarget.focus({ preventScroll: true });
                      context(event, { kind: 'working-tree' });
                    }}
                    onKeyDown={(event) => keyboard(event, row.index, item)}
                  >
                    {graphRow && (
                      <div
                        className="graph-cell"
                        role="cell"
                        aria-label={t('history.workingTreeVirtualNode')}
                      >
                        <GraphRow
                          compressed={!!displayedFile}
                          row={graphRow}
                          width={width}
                          height={rowHeight}
                          working
                          selected={selected}
                          mainParents={mainParents}
                          paletteId={state.appearance.palette}
                          paletteSize={state.appearance.colors.light.length}
                          hoveredPath={hoveredPath}
                          onHoverPath={setHoveredPath}
                        />
                      </div>
                    )}
                    <div className="commit-subject working-tree-subject" role="cell">
                      <Icon name="files" />
                      <strong>{t('history.workingTree')}</strong>
                      <span className="working-change-badge">
                        {changeCount} {t('history.changes')}
                      </span>
                      {conflictCount > 0 && (
                        <span
                          className="working-conflict-badge"
                          title={t('history.unresolvedConflicts')}
                        >
                          {conflictCount} {t('history.conflicts')}
                        </span>
                      )}
                      <span className="working-branch">
                        <Icon name="git-branch" />
                        <span className="truncate">
                          {t('history.on')} {branch}
                        </span>
                      </span>
                    </div>
                    <span role="cell" className="history-author" aria-hidden="true" />
                    <span role="cell" className="history-date working-state">
                      <span>{t('history.uncommitted')}</span>
                      <Icon name="chevron-right" />
                    </span>
                  </div>
                );
              const commit = item.commit,
                refs = refIndex.byOid.get(commit.oid) ?? [],
                head = commit.oid === state.snapshot?.head,
                pushed = commit.pushed !== false;
              return (
                <div
                  key={item.key}
                  data-history-key={item.key}
                  data-oid={commit.oid}
                  data-head-commit={head || undefined}
                  role="row"
                  tabIndex={0}
                  aria-rowindex={row.index + 2}
                  aria-selected={selected}
                  aria-label={`${commit.subject}, ${commit.author}, ${pushed ? t('history.availableOnRemote') : t('history.localOnlyVariant2')}`}
                  className={`commit-row commit-row-interactive ${pushed ? 'pushed-commit' : 'local-commit'} ${selected ? 'selected' : ''} ${row.index % 2 ? 'alternate' : ''}`}
                  style={{
                    ...columns,
                    position: 'absolute',
                    transform: `translateY(${row.start}px)`,
                    height: rowHeight,
                    width: '100%',
                  }}
                  onClick={(event) => {
                    event.currentTarget.focus();
                    choose(event, item);
                  }}
                  onDoubleClick={() => checkout(commit.oid)}
                  onContextMenu={(event) => {
                    event.currentTarget.focus();
                    openContext(event, commit.oid);
                  }}
                  onKeyDown={(event) => keyboard(event, row.index, item)}
                >
                  {graphRow && (
                    <div
                      className="graph-cell"
                      role="cell"
                      aria-label={uiText('history.commitNode', { oid: commit.oid })}
                    >
                      <GraphRow
                        compressed={!!displayedFile}
                        row={graphRow}
                        width={width}
                        height={rowHeight}
                        head={head}
                        selected={selected}
                        pushed={pushed}
                        main={mainOids.has(commit.oid)}
                        mainParents={mainParents}
                        paletteId={state.appearance.palette}
                        paletteSize={state.appearance.colors.light.length}
                        hoveredPath={hoveredPath}
                        onHoverPath={setHoveredPath}
                      />
                    </div>
                  )}
                  <div className="commit-subject" role="cell">
                    {searching && (
                      <i
                        className={`push-node search-push-state ${pushed ? 'pushed' : 'local'}`}
                        role="img"
                        aria-label={pushed ? t('history.pushed') : t('history.localOnly')}
                        title={pushed ? t('history.pushed') : t('history.localOnly')}
                      />
                    )}{' '}
                    {refs.map((ref) => {
                      const current = ref.kind === 'local' && ref.name === state.snapshot?.branch;
                      return (
                        <button
                          key={ref.fullName}
                          className={`ref-badge ${ref.kind}`}
                          aria-current={current ? 'true' : undefined}
                          title={ref.fullName}
                          onClick={(event) => {
                            event.stopPropagation();
                            void state.selectCommit(commit.oid);
                          }}
                          onDoubleClick={(event) => {
                            event.stopPropagation();
                            if (ref.kind === 'local') checkoutBranch(ref.name);
                            else if (ref.kind === 'remote') checkoutBranch(ref.fullName, true);
                          }}
                          onContextMenu={(event) => {
                            event.stopPropagation();
                            context(event, { kind: 'ref', ref });
                          }}
                          onKeyDown={(event) => {
                            event.stopPropagation();
                            if (
                              event.key === 'ContextMenu' ||
                              (event.shiftKey && event.key === 'F10')
                            ) {
                              event.preventDefault();
                              context(event, { kind: 'ref', ref });
                            }
                          }}
                        >
                          <span className="ref-badge-name">{ref.name}</span>
                          {ref.kind === 'tag' && (
                            <TagStatus
                              entry={{
                                name: ref.name,
                                fullName: ref.fullName,
                                local: ref,
                                state: 'unknown',
                              }}
                              compact
                            />
                          )}
                        </button>
                      );
                    })}
                    {head && !state.snapshot?.branch && (
                      <span className="ref-badge">{uiText('history.detachedHEAD')}</span>
                    )}
                    <span
                      className="commit-message-button truncate"
                      title={`${commit.subject}
${commit.oid}`}
                    >
                      {commit.subject}
                    </span>
                  </div>
                  <span
                    role="cell"
                    className="history-author truncate"
                    title={`${commit.author} <${commit.email}>`}
                  >
                    {commit.author}
                  </span>
                  <span
                    role="cell"
                    className="history-date truncate"
                    title={`${t('history.search.authorDate')}: ${new Date(commit.timestamp * 1000).toLocaleString()}`}
                  >
                    {new Date(commit.timestamp * 1000).toLocaleString(state.language, {
                      month: '2-digit',
                      day: '2-digit',
                      hour: '2-digit',
                      minute: '2-digit',
                      hour12: false,
                    })}
                  </span>
                </div>
              );
            })}
          </div>
          {!state.commits.length && (
            <Empty
              title={
                state.historyLoading
                  ? t('history.loadingHistory')
                  : !state.checkedRefs?.length
                    ? t('history.noBranchesSelected')
                    : t('history.noMatchingCommits')
              }
            >
              {t(
                displayedFile
                  ? 'history.noFileHistoryHint'
                  : 'history.theWorkingTreeStaysVisibleSelectBranchesOnThe',
              )}
            </Empty>
          )}
        </div>
      </div>
    </section>
  );
}

export const History = memo(HistoryPanel);
