import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Commit, HistoryPage, HostMessage, Repository, Snapshot } from '../src/protocol/types';
import { translate } from '../src/i18n';
const bridge = vi.hoisted(() => ({
  rpc: vi.fn(),
  save: vi.fn(),
  event: undefined as ((message: HostMessage) => void) | undefined,
}));
vi.mock('../webview/rpc', () => ({
  demoMode: false,
  readSession: () =>
    globalThis.window?.__ALWAYGIT_TRANSFER__?.session ??
    globalThis.window?.__ALWAYGIT_SESSION__ ??
    {},
  saveSession: bridge.save,
  rpc: bridge.rpc,
  subscribe: (listener: (message: HostMessage) => void) => {
    bridge.event = listener;
    return () => {};
  },
}));
const a: Repository = { id: 'a', root: '/a', commonDir: '/a/.git', name: 'A' };
const b: Repository = { id: 'b', root: '/b', commonDir: '/b/.git', name: 'B' };
const commit: Commit = {
  oid: 'abc',
  parents: [],
  author: 'Test',
  email: 'test@example.com',
  timestamp: 0,
  subject: 'Example',
};
function snapshot(repository: Repository, version = 1): Snapshot {
  return {
    repository,
    branch: 'main',
    head: commit.oid,
    ahead: 0,
    behind: 0,
    changes: [],
    refs: [],
    stashes: [],
    worktrees: [],
    operation: { conflicts: 0, canContinue: false, canAbort: false, canSkip: false },
    version,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let store: (typeof import('../webview/store'))['useWorkbench'];
beforeEach(async () => {
  vi.resetModules();
  bridge.rpc.mockReset();
  bridge.save.mockReset();
  bridge.rpc.mockImplementation(async (method: string, repoId?: string) => {
    if (method === 'snapshot') return snapshot(repoId === 'b' ? b : a);
    if (method === 'history')
      return { commits: [commit], nextOffset: 1, hasMore: false, tips: ['fixed-tip'] };
    if (method === 'details') return { commit, body: commit.subject, files: [] };
    if (method === 'repositories') return [a, b];
    return undefined;
  });
  store = (await import('../webview/store')).useWorkbench;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe('repository UI consistency', () => {
  it.each(['GIT_TERMINATION_UNCONFIRMED', 'GIT_READ_TERMINATION_UNCONFIRMED'])(
    'reports %s immediately while retaining host write protection during reconciliation',
    async (code) => {
      const recovery = deferred<Snapshot>();
      store.setState({ repoId: a.id, snapshot: snapshot(a) });
      bridge.rpc.mockImplementation((method) => {
        if (method === 'action') {
          bridge.event?.({ type: 'activity', repoId: a.id, busy: true, label: 'fetch' });
          return Promise.reject(
            Object.assign(new Error('Cannot confirm termination'), {
              code,
            }),
          );
        }
        if (method === 'snapshot') return recovery.promise;
        return Promise.resolve();
      });
      await expect(store.getState().execute({ type: 'fetch' })).resolves.toBe(false);
      expect(store.getState()).toMatchObject({
        busy: true,
        error: 'Cannot confirm termination',
        actionFeedback: { status: 'error' },
      });
      recovery.resolve(snapshot(a, 2));
    },
  );
  it('stops a manual refresh without losing the visible snapshot or restarting it through background compensation', async () => {
    const { operationTasks } = await import('../webview/operationTasks');
    const before = snapshot(a);
    store.setState({ repoId: a.id, snapshot: before });
    bridge.rpc.mockImplementation((method, _repo, _payload, options) => {
      if (method === 'snapshot')
        return new Promise((_resolve, reject) =>
          options.signal.addEventListener('abort', () => reject({ code: 'ABORTED' }), {
            once: true,
          }),
        );
      return Promise.resolve();
    });
    const refreshing = store.getState().refresh();
    await store.getState().refresh({ background: true });
    expect(bridge.rpc).toHaveBeenCalledTimes(1);
    operationTasks.snapshot()[0].cancel!();
    await refreshing;
    expect(operationTasks.snapshot()).toEqual([]);
    expect(store.getState()).toMatchObject({ snapshot: before, loading: false });
    expect(store.getState().error).toBeUndefined();
    expect(store.getState().notice).toContain('Refresh stopped');
  });

  it('shares the saved wheel mode across repositories and restores it from preference broadcasts', async () => {
    expect(store.getState().treeWheelMode).toBe('zoom');
    bridge.rpc.mockImplementation(async (_method, _repo, payload) => payload);
    await store.getState().setTreeWheelMode('scroll');
    expect(bridge.rpc).toHaveBeenCalledWith('saveInterfaceSettings', undefined, {
      treeWheelMode: 'scroll',
    });
    store.setState({ repoId: b.id });
    expect(store.getState().treeWheelMode).toBe('scroll');
    bridge.event?.({ type: 'interfaceSettingsChanged', settings: { treeWheelMode: 'zoom' } });
    expect(store.getState().treeWheelMode).toBe('zoom');
  });
  it('restores the previous wheel mode and permits retry when saving fails', async () => {
    bridge.rpc.mockRejectedValueOnce(new Error('save failed'));
    await expect(store.getState().setTreeWheelMode('scroll')).rejects.toThrow('save failed');
    expect(store.getState()).toMatchObject({ treeWheelMode: 'zoom', treeWheelModeSaving: false });
    bridge.rpc.mockResolvedValueOnce({ treeWheelMode: 'scroll' });
    await store.getState().setTreeWheelMode('scroll');
    expect(store.getState()).toMatchObject({ treeWheelMode: 'scroll', treeWheelModeSaving: false });
  });
  it('opens the displayed comparison tree without changing main workbench state or direction', async () => {
    const comparison = {
      left: { ...commit, oid: 'base' },
      right: { ...commit, oid: 'target' },
      files: [],
    };
    store.setState({
      repoId: a.id,
      comparison,
      selectedOids: ['target', 'base'],
      drafts: { a: 'draft' },
    });
    const before = store.getState();
    await before.browseComparisonTree('target', 'base');
    expect(bridge.rpc).toHaveBeenCalledWith('openCommitTree', a.id, {
      revision: 'target',
      baseRevision: 'base',
    });
    expect(bridge.rpc.mock.calls.some(([method]) => method === 'treeCompareOrder')).toBe(false);
    expect(store.getState()).toBe(before);
    await before.browseComparisonTree('target', 'base', true);
    expect(bridge.rpc).toHaveBeenLastCalledWith('openCommitTree', a.id, {
      revision: 'base',
      baseRevision: 'target',
    });
  });
  it('resolves a missing comparison direction once and ignores a response after switching repositories', async () => {
    const pending = deferred<{ left: Commit; right: Commit; files: [] }>();
    bridge.rpc.mockImplementation((method) =>
      method === 'treeCompareOrder' ? pending.promise : Promise.resolve(),
    );
    store.setState({ repoId: a.id });
    const opening = store.getState().browseComparisonTree('target', 'base');
    expect(bridge.rpc).toHaveBeenCalledWith('treeCompareOrder', a.id, {
      left: 'target',
      right: 'base',
    });
    store.setState({ repoId: b.id });
    pending.resolve({
      left: { ...commit, oid: 'base' },
      right: { ...commit, oid: 'target' },
      files: [],
    });
    await opening;
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'treeCompareOrder')).toHaveLength(
      1,
    );
    expect(bridge.rpc.mock.calls.some(([method]) => method === 'openCommitTree')).toBe(false);
  });
  it('opens a normalized comparison in its captured repository without replacing main details', async () => {
    const comparison = {
      left: { ...commit, oid: 'base' },
      right: { ...commit, oid: 'target' },
      files: [],
    };
    bridge.rpc.mockImplementation((method) =>
      Promise.resolve(method === 'treeCompareOrder' ? comparison : undefined),
    );
    store.setState({
      repoId: a.id,
      selectedOids: ['target', 'base'],
      details: { commit, body: 'shown', files: [] },
    });
    const before = store.getState();
    await before.browseComparisonTree('target', 'base');
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual([
      'treeCompareOrder',
      'openCommitTree',
    ]);
    expect(bridge.rpc).toHaveBeenLastCalledWith('openCommitTree', a.id, {
      revision: 'target',
      baseRevision: 'base',
    });
    expect(store.getState()).toBe(before);
  });
  it('opens only the latest repeated comparison-tree request without reporting superseded cancellation', async () => {
    const pending = deferred<{ left: Commit; right: Commit; files: [] }>();
    const latest = deferred<{ left: Commit; right: Commit; files: [] }>();
    bridge.rpc.mockImplementation((method) =>
      method === 'treeCompareOrder' ? pending.promise : Promise.resolve(),
    );
    store.setState({ repoId: a.id });
    const before = store.getState(),
      first = before.browseComparisonTree('target', 'base');
    bridge.rpc.mockImplementation((method) =>
      method === 'treeCompareOrder' ? latest.promise : Promise.resolve(),
    );
    const second = before.browseComparisonTree('target', 'base');
    pending.reject(Object.assign(new Error('Superseded read'), { code: 'ABORTED' }));
    await first;
    expect(store.getState()).toBe(before);
    latest.resolve({
      left: { ...commit, oid: 'base' },
      right: { ...commit, oid: 'target' },
      files: [],
    });
    await second;
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'openCommitTree')).toEqual([
      ['openCommitTree', a.id, { revision: 'target', baseRevision: 'base' }],
    ]);
    expect(store.getState()).toBe(before);
  });
  it.each([undefined, []])(
    'keeps legacy remote grouping and tracking consistent when remotes is %s',
    async (remotes) => {
      const { menuFor } = await import('../webview/menus'),
        { remoteNames, refsForRemote } = await import('../webview/remoteTracking');
      const noop = vi.fn(),
        open = vi.fn(),
        api = {
          startCommit: noop,
          open,
          checkout: noop,
          openDiff: noop,
          editFile: noop,
          host: vi.fn(),
          addRepository: vi.fn(),
          removeRepositories: noop,
          fetchRepositories: noop,
        };
      const ref = {
        name: 'origin/main',
        fullName: 'refs/remotes/origin/main',
        kind: 'remote' as const,
        oid: 'a'.repeat(40),
      };
      const current = { ...snapshot(a), refs: [ref], remotes };
      store.setState({ snapshot: current });
      expect(remoteNames(current)).toEqual(remotes === undefined ? ['origin'] : []);
      expect(refsForRemote(current.refs, remoteNames(current), 'origin')).toEqual(
        remotes === undefined ? [ref] : [],
      );
      const tracking = menuFor({ kind: 'remote', name: 'origin' }, api).items.find(
        (item) => item.icon === 'git-branch',
      )!;
      expect(tracking.disabled).toBe(remotes !== undefined);
      if (!tracking.disabled) {
        await tracking.run();
        expect(open).toHaveBeenCalledWith(expect.objectContaining({ sources: [ref.fullName] }));
      }
    },
  );
  it('limits remote-group tracking to the longest matching configured remote', async () => {
    const { menuFor } = await import('../webview/menus');
    const noop = vi.fn(),
      open = vi.fn(),
      api = {
        startCommit: noop,
        open,
        checkout: noop,
        openDiff: noop,
        editFile: noop,
        host: vi.fn(),
        addRepository: vi.fn(),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    const refs = ['team/main', 'team/mobile/topic'].map((name) => ({
      name,
      fullName: `refs/remotes/${name}`,
      kind: 'remote' as const,
      oid: 'a'.repeat(40),
    }));
    store.setState({ snapshot: { ...snapshot(a), refs, remotes: ['team', 'team/mobile'] } });
    for (const [index, name] of ['team', 'team/mobile'].entries()) {
      const tracking = menuFor({ kind: 'remote', name }, api).items.find(
        (item) => item.icon === 'git-branch',
      )!;
      expect(tracking.disabled).toBe(false);
      await tracking.run();
      expect(open).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'branch.track', sources: [refs[index].fullName] }),
      );
    }
  });
  it.each(['OBJECT_NOT_FOUND', 'TIMEOUT', 'off-page'])(
    'restores saved commit selection safely after %s',
    async (outcome) => {
      const savedOid = 'f'.repeat(40),
        savedParent = 'e'.repeat(40);
      vi.stubGlobal('window', {
        __ALWAYGIT_SESSION__: {
          repoId: 'a',
          views: {
            a: {
              tab: 'history',
              search: '',
              selectedOid: savedOid,
              selectedParent: savedParent,
              selectedFile: 'old.txt',
            },
          },
        },
      });
      const fallback = bridge.rpc.getMockImplementation()!;
      bridge.rpc.mockImplementation((method, repoId, payload) => {
        if (method === 'details' && payload.oid === savedOid) {
          if (outcome !== 'off-page')
            return Promise.reject(Object.assign(new Error(outcome), { code: outcome }));
          return Promise.resolve({
            commit: { ...commit, oid: savedOid },
            parent: savedParent,
            body: 'available',
            files: [],
          });
        }
        return fallback(method, repoId, payload);
      });
      vi.resetModules();
      store = (await import('../webview/store')).useWorkbench;
      await store.getState().initialize();
      await vi.waitFor(() => expect(store.getState().detailsLoading).toBe(false));
      if (outcome === 'OBJECT_NOT_FOUND') {
        expect(store.getState()).toMatchObject({
          tab: 'changes',
          selectedOid: undefined,
          selectedParent: undefined,
          selectedOids: [],
          selectionAnchor: undefined,
          selectedFile: undefined,
          diffTarget: undefined,
        });
        expect(bridge.save.mock.calls.at(-1)?.[0].views.a).toMatchObject({
          tab: 'changes',
          selectedOid: undefined,
          selectedParent: undefined,
          selectedFile: undefined,
        });
        const priorReads = bridge.rpc.mock.calls.filter(([method]) => method === 'details').length;
        await store.getState().loadHistory();
        await store.getState().refresh();
        expect(bridge.rpc.mock.calls.filter(([method]) => method === 'details')).toHaveLength(
          priorReads,
        );
      } else {
        expect(store.getState()).toMatchObject({
          tab: 'history',
          selectedOid: savedOid,
          selectedParent: savedParent,
        });
        if (outcome === 'off-page') expect(store.getState().details?.commit.oid).toBe(savedOid);
        else expect(store.getState().error).toContain('TIMEOUT');
      }
    },
  );
  it('binds network progress to its request and retains it across repository switches', async () => {
    await store.getState().selectRepository('a');
    const pending = deferred<Snapshot>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload, options) => {
      if (method === 'action') {
        options.onRequestId('push-one');
        return pending.promise;
      }
      return fallback(method, repoId, payload);
    });
    const operation = store.getState().execute({ type: 'push', remote: 'origin', branch: 'main' });
    const progress = {
      command: 'push' as const,
      phase: 'sending' as const,
      startedAt: Date.now(),
      lastOutputAt: Date.now(),
      percent: 68,
      completed: 204,
      total: 300,
    };
    bridge.event?.({
      type: 'networkOperationProgress',
      repoId: 'a',
      requestId: 'old-push',
      progress,
    });
    expect(store.getState().actionFeedback?.networkProgress?.phase).toBe('connecting');
    await store.getState().selectRepository('b');
    bridge.event?.({
      type: 'networkOperationProgress',
      repoId: 'a',
      requestId: 'push-one',
      progress,
    });
    expect(store.getState().actionFeedback).toBeUndefined();
    await store.getState().selectRepository('a');
    expect(store.getState().actionFeedback?.networkProgress).toMatchObject({
      phase: 'sending',
      percent: 68,
    });
    pending.resolve(snapshot(a));
    expect(await operation).toBe(true);
    bridge.event?.({
      type: 'networkOperationProgress',
      repoId: 'a',
      requestId: 'push-one',
      progress: { ...progress, percent: 99 },
    });
    expect(store.getState().actionFeedback).toMatchObject({
      status: 'success',
      networkProgress: { percent: 68 },
    });
  });

  it.each(['branch.delete', 'worktree.remove'] as const)(
    'remembers only %s after partial success and keeps save failures separate',
    async (type) => {
      await store.getState().selectRepository('a');
      const { captureActionContext } = await import('../webview/store');
      const context = captureActionContext(),
        action =
          type === 'branch.delete'
            ? { type, names: ['one', 'two'], force: false }
            : { type, paths: ['/one', '/two'], force: false };
      const deletion = {
        kind: 'deletion' as const,
        target: type === 'branch.delete' ? ('branch' as const) : ('worktree' as const),
        succeeded: ['one'],
        failures: [{ target: 'two', message: 'blocked' }],
      };
      const fallback = bridge.rpc.getMockImplementation()!,
        settings = {
          ...store.getState().operationSettings,
          forceDeleteUnmergedBranches: true,
          forceRemoveDirtyWorktrees: true,
        };
      bridge.rpc.mockImplementation((method, _repo, payload) =>
        method === 'action'
          ? Promise.reject(Object.assign(new Error('partial'), { deletionResult: deletion }))
          : method === 'saveOperationSettings'
            ? Promise.resolve({ ...settings, ...(payload as object) })
            : method === 'operationSettings'
              ? Promise.resolve(settings)
              : fallback(method, _repo, payload),
      );
      expect(await store.getState().execute(action, context)).toBe(false);
      await store.getState().rememberDeletionDefault(action, 'workspace', context);
      const key =
        type === 'branch.delete' ? 'forceDeleteUnmergedBranches' : 'forceRemoveDirtyWorktrees';
      expect(bridge.rpc).toHaveBeenCalledWith('saveOperationSettings', undefined, {
        [key]: false,
        scope: 'workspace',
      });
      bridge.rpc.mockImplementation((method, ...args) =>
        method === 'saveOperationSettings'
          ? Promise.reject(new Error('write failed'))
          : fallback(method, ...args),
      );
      await store.getState().rememberDeletionDefault(action, 'user', context);
      expect(store.getState().actionFeedback).toMatchObject({
        status: 'error',
        result: deletion,
        preferenceWarning: expect.stringContaining('write failed'),
      });
    },
  );
  it('does not remember deletion when cancelled, wholly failed, or from a stale repository context', async () => {
    await store.getState().selectRepository('a');
    const { captureActionContext } = await import('../webview/store');
    const context = captureActionContext(),
      action = { type: 'branch.delete' as const, names: ['topic'], force: true },
      fallback = bridge.rpc.getMockImplementation()!;
    for (const error of [
      new Error('cancelled'),
      Object.assign(new Error('failed'), {
        deletionResult: {
          kind: 'deletion',
          target: 'branch',
          succeeded: [],
          failures: [{ target: 'topic', message: 'failed' }],
        },
      }),
    ]) {
      bridge.rpc.mockImplementation((method, ...args) =>
        method === 'action' ? Promise.reject(error) : fallback(method, ...args),
      );
      await store.getState().execute(action, context);
      await store.getState().rememberDeletionDefault(action, 'user', context);
    }
    await store.getState().selectRepository('b');
    await store.getState().rememberDeletionDefault(action, 'user', context);
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'saveOperationSettings'),
    ).toHaveLength(0);
  });
  it('offers exact batch Worktree removal and blocks selections containing protected targets', async () => {
    await store.getState().selectRepository('a');
    const main = { path: '/a', head: 'abc', branch: 'main', bare: false, detached: false };
    const one = { ...main, path: '/one', branch: 'one' },
      two = { ...main, path: '/two', branch: 'two' };
    store.setState({ snapshot: { ...snapshot(a), worktrees: [main, one, two] } });
    const { menuFor } = await import('../webview/menus');
    const noop = vi.fn(),
      open = vi.fn(),
      api = {
        startCommit: noop,
        open,
        checkout: noop,
        openDiff: noop,
        editFile: noop,
        host: vi.fn(),
        addRepository: vi.fn(),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    const removal = menuFor(
      { kind: 'worktree', worktree: one, worktrees: [one, two] },
      api,
    ).items.find((item) => item.icon === 'trash')!;
    expect(removal.disabled).toBe(false);
    removal.run();
    expect(open).toHaveBeenCalledWith({ type: 'worktree.remove', paths: ['/one', '/two'] });
    for (const protectedTree of [main, { ...two, locked: 'keep' }]) {
      const blocked = menuFor(
        { kind: 'worktree', worktree: one, worktrees: [one, protectedTree] },
        api,
      ).items.find((item) => item.icon === 'trash')!;
      expect(blocked.disabled).toBe(true);
      expect(blocked.reason).toContain(protectedTree.path);
    }
  });
  it('keeps structured partial Worktree deletion results in feedback after refresh', async () => {
    await store.getState().selectRepository('a');
    const result = {
      kind: 'deletion' as const,
      target: 'worktree' as const,
      succeeded: ['/one'],
      failures: [{ target: '/two', message: 'uncommitted changes' }],
    };
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'action'
        ? Promise.reject(
            Object.assign(new Error('1 removed; 1 failed'), { deletionResult: result }),
          )
        : fallback(method, ...args),
    );
    expect(
      await store.getState().execute({ type: 'worktree.remove', paths: ['/one', '/two'] }),
    ).toBe(false);
    expect(store.getState().actionFeedback).toMatchObject({ status: 'error', result });
    expect(store.getState().busy).toBe(false);
  });
  it('restores a transferred comparison and its selected file after repository loading', async () => {
    vi.stubGlobal('window', {
      __ALWAYGIT_TRANSFER__: {
        session: { repoId: 'a' },
        selectedOids: ['left', 'right'],
        comparison: { left: 'left', right: 'right' },
        diffTarget: { kind: 'comparison', left: 'left', right: 'right', path: 'same.txt' },
      },
    });
    vi.resetModules();
    const original = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'compare'
        ? Promise.resolve({
            left: { ...commit, oid: 'left' },
            right: { ...commit, oid: 'right' },
            files: [],
          })
        : original(method, ...args),
    );
    store = (await import('../webview/store')).useWorkbench;
    await store.getState().selectRepository('a');
    expect(store.getState()).toMatchObject({
      selectedOids: ['left', 'right'],
      comparison: { left: { oid: 'left' }, right: { oid: 'right' } },
      diffTarget: { kind: 'comparison', left: 'left', right: 'right', path: 'same.txt' },
    });
  });
  it('restores the saved Commit view on initialization while later repository switches open Working Tree', async () => {
    vi.stubGlobal('window', {
      __ALWAYGIT_SESSION__: {
        version: 2,
        repoId: 'a',
        views: { a: { tab: 'history', search: '', selectedOid: commit.oid } },
      },
    });
    vi.resetModules();
    store = (await import('../webview/store')).useWorkbench;
    await store.getState().initialize();
    expect(store.getState()).toMatchObject({
      repoId: 'a',
      tab: 'history',
      selectedOid: commit.oid,
      selectedOids: [commit.oid],
      details: { commit: { oid: commit.oid } },
    });
    await store.getState().selectRepository('b');
    expect(store.getState()).toMatchObject({
      repoId: 'b',
      tab: 'changes',
      selectedOids: [],
      details: undefined,
    });
  });
  it('restores the staged version of a file that also has unstaged changes', async () => {
    vi.stubGlobal('window', {
      __ALWAYGIT_TRANSFER__: {
        session: {
          repoId: 'a',
          views: { a: { tab: 'changes', search: '', selectedFile: 'same.txt' } },
        },
        diffTarget: { kind: 'change', area: 'staged', path: 'same.txt' },
      },
    });
    vi.resetModules();
    const original = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'snapshot'
        ? Promise.resolve({
            ...snapshot(a),
            changes: [
              {
                path: 'same.txt',
                indexStatus: 'M',
                worktreeStatus: 'M',
                conflict: false,
                untracked: false,
              },
            ],
          })
        : original(method, ...args),
    );
    store = (await import('../webview/store')).useWorkbench;
    await store.getState().selectRepository('a');
    expect(store.getState()).toMatchObject({
      tab: 'changes',
      diffTarget: { kind: 'change', area: 'staged', path: 'same.txt' },
    });
  });
  it('captures the live draft, selected commit and path filter before the host-save debounce', async () => {
    await store.getState().selectRepository('a');
    store.setState({
      drafts: { a: 'latest unsaved message' },
      selectedOid: 'chosen',
      search: 'author query',
      workingFilters: { a: 'src/' },
    });
    bridge.event?.({ type: 'captureWorkbench', token: 'handoff' });
    expect(bridge.rpc).toHaveBeenLastCalledWith(
      'captureWorkbench',
      undefined,
      expect.objectContaining({
        token: 'handoff',
        workingFilters: { a: 'src/' },
        session: expect.objectContaining({
          repoId: 'a',
          drafts: { a: 'latest unsaved message' },
          views: expect.objectContaining({
            a: expect.objectContaining({ selectedOid: 'chosen', search: 'author query' }),
          }),
        }),
      }),
    );
  });
  it('keeps only the newest remote request and invalidates pending results on close or repository changes', async () => {
    const { closeRemoteRequest, showRemoteRequest } =
      await import('../webview/RemoteRequestDialog');
    await store.getState().selectRepository('b');
    const remoteLinkCalls = () =>
      bridge.rpc.mock.calls.filter(([method]) => method === 'remoteLinks').length;
    const callsBeforeWrongRepository = remoteLinkCalls();
    await showRemoteRequest('a', 'wrong-repository');
    expect(remoteLinkCalls()).toBe(callsBeforeWrongRepository);
    expect(store.getState().remoteRequest).toBeUndefined();
    await store.getState().selectRepository('a');
    const first = deferred<unknown>(),
      latest = deferred<unknown>(),
      fallback = bridge.rpc.getMockImplementation()!;
    let linkCalls = 0;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'remoteLinks'
        ? ++linkCalls === 1
          ? first.promise
          : latest.promise
        : fallback(method, ...args),
    );
    const olderRequest = showRemoteRequest('a', 'branch-a');
    const newerRequest = showRemoteRequest('a', 'branch-b', undefined, 'upstream', 'local-b');
    latest.resolve({
      repositories: [{ url: 'https://github.com/new/repo', label: 'new/repo', provider: 'github' }],
      defaultBranch: 'trunk',
    });
    await newerRequest;
    expect(store.getState().remoteRequest).toMatchObject({
      repoId: 'a',
      branch: 'branch-b',
      defaultBranch: 'trunk',
    });
    first.resolve({
      repositories: [{ url: 'https://github.com/old/repo', label: 'old/repo', provider: 'github' }],
      defaultBranch: 'main',
    });
    await olderRequest;
    expect(store.getState().remoteRequest?.branch).toBe('branch-b');

    const pendingAfterClose = deferred<unknown>();
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'remoteLinks' ? pendingAfterClose.promise : fallback(method, ...args),
    );
    const closedRequest = showRemoteRequest('a', 'branch-c');
    closeRemoteRequest(store.getState().remoteRequest!.identity);
    pendingAfterClose.resolve({
      repositories: [
        { url: 'https://github.com/closed/repo', label: 'closed/repo', provider: 'github' },
      ],
    });
    await closedRequest;
    expect(store.getState().remoteRequest).toBeUndefined();

    const pendingAcrossSwitch = deferred<unknown>();
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'remoteLinks' ? pendingAcrossSwitch.promise : fallback(method, ...args),
    );
    const switchedRequest = showRemoteRequest('a', 'branch-d');
    await store.getState().selectRepository('b');
    await store.getState().selectRepository('a');
    pendingAcrossSwitch.resolve({
      repositories: [
        { url: 'https://github.com/switched/repo', label: 'switched/repo', provider: 'github' },
      ],
    });
    await switchedRequest;
    expect(store.getState().remoteRequest).toBeUndefined();

    const lateFailure = deferred<unknown>(),
      finalRequest = deferred<unknown>();
    linkCalls = 0;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'remoteLinks'
        ? ++linkCalls === 1
          ? lateFailure.promise
          : finalRequest.promise
        : fallback(method, ...args),
    );
    const failingRequest = showRemoteRequest('a', 'branch-e', {
      url: 'https://gitlab.com/old/repo',
      label: 'old/repo',
      provider: 'gitlab',
    });
    const winningRequest = showRemoteRequest('a', 'branch-f');
    finalRequest.resolve({
      repositories: [
        { url: 'https://github.com/final/repo', label: 'final/repo', provider: 'github' },
      ],
    });
    await winningRequest;
    lateFailure.reject(new Error('late remote failure'));
    await failingRequest;
    expect(store.getState().remoteRequest).toMatchObject({
      branch: 'branch-f',
      repositories: [{ url: 'https://github.com/final/repo' }],
    });
    expect(store.getState().error).toBeUndefined();
  });
  it.each([false, true])(
    'rejects a captured action after switching repositories (switch back=$switchBack)',
    async (switchBack) => {
      const { captureActionContext } = await import('../webview/store');
      await store.getState().selectRepository('a');
      const context = captureActionContext();
      await store.getState().selectRepository('b');
      if (switchBack) await store.getState().selectRepository('a');
      expect(
        await store
          .getState()
          .execute(
            { type: 'push', remote: 'origin', branch: 'main', remoteBranch: 'main' },
            context,
          ),
      ).toBe(false);
      expect(bridge.rpc.mock.calls.filter(([method]) => method === 'action')).toHaveLength(0);
    },
  );
  it('executes a valid captured action only in its original repository', async () => {
    const { captureActionContext } = await import('../webview/store');
    await store.getState().selectRepository('a');
    expect(await store.getState().execute({ type: 'fetch' }, captureActionContext())).toBe(true);
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'action')).toEqual([
      ['action', 'a', { type: 'fetch' }, { onRequestId: expect.any(Function) }],
    ]);
  });
  it('refreshes working Diff without stealing a terminal tab, but explicit file selection activates Diff', async () => {
    const { useDock } = await import('../webview/dock-store');
    await store.getState().selectRepository('a');
    const changes = [
      { path: 'a.txt', indexStatus: ' ', worktreeStatus: 'M', conflict: false, untracked: false },
    ];
    store.setState({ snapshot: { ...snapshot(a), changes } });
    store.getState().selectWorking();
    const target = { kind: 'change' as const, path: 'a.txt', area: 'unstaged' as const };
    useDock.getState().select('terminal-a');
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'snapshot' ? { ...snapshot(a, 2), changes } : fallback(method, ...args),
    );
    await store.getState().refresh({ background: true });
    expect(useDock.getState().activeId).toBe('terminal-a');
    store.getState().selectFile(target);
    expect(useDock.getState().activeId).toBe('diff');
  });
  it('does not validate old displayed rows using a newer snapshot when saving the back view', async () => {
    await store.getState().selectRepository('a');
    store.setState({ snapshot: { ...snapshot(a), head: 'moved-head' } });
    store.getState().setCheckedRefs(['refs/tags/v1']);
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    const reads = bridge.rpc.mock.calls.filter(([method]) => method === 'history').length;
    store.getState().backHistory();
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'history')).toHaveLength(
      reads + 1,
    );
  });
  it('reloads very deep history when going back instead of retaining an unbounded page cache', async () => {
    await store.getState().selectRepository('a');
    store.setState({
      commits: Array.from({ length: 10_001 }, (_, index) => ({ ...commit, oid: `deep-${index}` })),
    });
    store.getState().setCheckedRefs(['refs/tags/v1']);
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    const reads = bridge.rpc.mock.calls.filter(([method]) => method === 'history').length;
    store.getState().backHistory();
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().commits).toEqual([commit]);
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'history')).toHaveLength(
      reads + 1,
    );
  });
  it('does not append old pages into a failed new scope and locates a tag using its own history', async () => {
    await store.getState().selectRepository('a');
    store.setState({ historyError: 'offline', checkedRefs: ['refs/tags/missing'], hasMore: true });
    const count = bridge.rpc.mock.calls.length;
    await store.getState().loadHistory(true);
    expect(bridge.rpc.mock.calls).toHaveLength(count);
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repo, query) =>
      method === 'history'
        ? {
            commits: [{ ...commit, oid: 'tag-tip' }],
            head: commit,
            tips: ['tag-tip'],
            nextOffset: 1,
            hasMore: true,
          }
        : fallback(method, repo, query),
    );
    store.getState().locateRef('refs/tags/v1', 'tag-tip');
    await vi.waitFor(() => expect(store.getState().locatingOid).toBeUndefined());
    expect(store.getState()).toMatchObject({
      checkedRefs: ['refs/tags/v1'],
      search: '',
      selectedOid: 'tag-tip',
      displayedHistory: { refs: ['refs/tags/v1'], search: '' },
    });
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'history')).toHaveLength(2);
    const loadedCount = bridge.rpc.mock.calls.length;
    store.getState().locateRef('refs/tags/v1', 'tag-tip');
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'history')).toHaveLength(2);
    expect(bridge.rpc.mock.calls.slice(loadedCount).some(([method]) => method === 'action')).toBe(
      false,
    );
  });
  it('returns from pending navigation to the successful view and cancels the stale read', async () => {
    const original = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation(async (method, ...args) => {
      const result = await original(method, ...args);
      return method === 'history'
        ? { ...(result as HistoryPage), head: commit, headInScope: true }
        : result;
    });
    await store.getState().selectRepository('a');
    store.getState().setHistoryScroll(640);
    const pending = deferred<HistoryPage>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'history' ? pending.promise : fallback(method, ...args),
    );
    store.getState().setCheckedRefs(['refs/tags/v1']);
    const signal = bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)![3]
      .signal as AbortSignal;
    expect(store.getState().historyBackDepth).toBe(1);
    store.getState().backHistory();
    expect(signal.aborted).toBe(true);
    expect(store.getState()).toMatchObject({
      historyLoading: false,
      historyBackDepth: 0,
      historyScrollTop: 640,
      historyRestoreTop: 640,
      commits: [commit],
      historyHead: commit,
      displayedHistory: { refs: ['HEAD'], search: '', headInScope: true },
    });
    pending.resolve({
      commits: [{ ...commit, oid: 'stale' }],
      tips: ['stale'],
      nextOffset: 1,
      hasMore: false,
    });
    await pending.promise;
    expect(store.getState().commits).toEqual([commit]);
    await store.getState().selectRepository('b');
    expect(store.getState().historyBackDepth).toBe(0);
  });

  it('resets tag and search navigation to the actual branch without executing Git actions', async () => {
    await store.getState().selectRepository('a');
    const main = {
      name: 'main',
      fullName: 'refs/heads/main',
      kind: 'local' as const,
      oid: commit.oid,
    };
    store.setState({
      snapshot: { ...snapshot(a), refs: [main] },
      checkedRefs: ['refs/tags/v1'],
      search: 'needle',
      displayedHistory: { refs: ['refs/tags/v1'], search: 'needle' },
    });
    store.getState().resetHistory();
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState()).toMatchObject({
      checkedRefs: ['refs/heads/main'],
      search: '',
      selectedOid: commit.oid,
      historyBackDepth: 1,
    });
    expect(bridge.rpc.mock.calls.some(([method]) => method === 'action')).toBe(false);
    const count = store.getState().historyBackDepth;
    store.getState().resetHistory();
    expect(store.getState().historyBackDepth).toBe(count);
  });
  it('keeps the displayed scope paired with its rows while a new scope loads or fails', async () => {
    await store.getState().selectRepository('a');
    const displayed = store.getState().displayedHistory;
    const request = deferred<HistoryPage>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'history' ? request.promise : fallback(method, ...args),
    );
    store.getState().setCheckedRefs(['refs/tags/v1']);
    expect(store.getState()).toMatchObject({
      historyLoading: true,
      checkedRefs: ['refs/tags/v1'],
      displayedHistory: displayed,
      commits: [commit],
    });
    request.resolve({
      commits: [{ ...commit, oid: 'tag' }],
      tips: ['tag'],
      nextOffset: 1,
      hasMore: false,
    });
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().displayedHistory).toEqual({ refs: ['refs/tags/v1'], search: '' });
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'history' ? Promise.reject(new Error('offline')) : fallback(method, ...args),
    );
    store.getState().setCheckedRefs(['refs/tags/v2']);
    await vi.waitFor(() => expect(store.getState().historyError).toBe('offline'));
    expect(store.getState().displayedHistory?.refs).toEqual(['refs/tags/v1']);
    expect(store.getState().commits[0].oid).toBe('tag');
  });

  it('ignores stale history responses and avoids reloading an unchanged reference set', async () => {
    await store.getState().selectRepository('a');
    const old = deferred<HistoryPage>(),
      next = deferred<HistoryPage>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repo, payload) =>
      method === 'history'
        ? payload.tips.includes('refs/tags/old')
          ? old.promise
          : next.promise
        : fallback(method, repo, payload),
    );
    store.getState().setCheckedRefs(['refs/tags/old']);
    store.getState().setCheckedRefs(['refs/tags/new']);
    const count = bridge.rpc.mock.calls.length;
    store.getState().setCheckedRefs(['refs/tags/new', 'refs/tags/new']);
    expect(bridge.rpc.mock.calls).toHaveLength(count);
    next.resolve({
      commits: [{ ...commit, oid: 'new' }],
      tips: ['new'],
      nextOffset: 1,
      hasMore: false,
    });
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    old.resolve({ commits: [commit], tips: ['old'], nextOffset: 1, hasMore: false });
    await old.promise;
    expect(store.getState().commits[0].oid).toBe('new');
    expect(store.getState().displayedHistory?.refs).toEqual(['refs/tags/new']);
  });
  it('keeps multi-Tag and mixed reference menus out of branch-only actions', async () => {
    const { menuFor } = await import('../webview/menus');
    const noop = vi.fn(),
      api = {
        startCommit: noop,
        open: noop,
        checkout: noop,
        openDiff: noop,
        editFile: noop,
        host: vi.fn().mockResolvedValue(undefined),
        addRepository: vi.fn().mockResolvedValue(undefined),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    const tags = [1, 2].map((index) => ({
      name: `v${index}`,
      fullName: `refs/tags/v${index}`,
      kind: 'tag' as const,
      oid: String(index).repeat(40),
      refOid: String(index).repeat(40),
    }));
    const local = {
      name: 'main',
      fullName: 'refs/heads/main',
      kind: 'local' as const,
      oid: 'a'.repeat(40),
    };
    store.setState({ snapshot: { ...snapshot(a), refs: [...tags, local] }, language: 'en' });
    const tagMenu = menuFor({ kind: 'ref', ref: tags[0], refs: tags }, api).items;
    expect(tagMenu.some((item) => item.label.includes('Remote Branch'))).toBe(false);
    expect(tagMenu.some((item) => item.label.includes('Delete'))).toBe(false);
    expect(tagMenu.at(-1)?.label).toBe('Copy Tag Names');
    const pushTags = tagMenu.find((item) => item.label === 'Push 2 Tags…')!;
    expect(pushTags.disabled).toBe(false);
    pushTags.run();
    expect(api.open).toHaveBeenCalledWith({
      type: 'tag.push',
      names: ['v1', 'v2'],
      expectedOids: { v1: '1'.repeat(40), v2: '2'.repeat(40) },
    });
    const mixed = menuFor({ kind: 'ref', ref: tags[0], refs: [tags[0], local] }, api).items;
    expect(mixed.some((item) => item.label.includes('Delete'))).toBe(false);
    expect(mixed.at(-1)?.label).toBe('Copy Reference Names');
  });

  it('disables direct Detached Checkout in commit menus while preserving branch creation and local branch switching', async () => {
    await store.getState().selectRepository('a');
    store.setState({ commits: [{ ...commit, oid: 'old' }] });
    const { menuFor } = await import('../webview/menus');
    const open = vi.fn(),
      checkout = vi.fn(),
      noop = vi.fn(),
      api = {
        startCommit: noop,
        open,
        checkout,
        openDiff: noop,
        editFile: noop,
        host: vi.fn().mockResolvedValue(undefined),
        addRepository: vi.fn().mockResolvedValue(undefined),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    const tag = { name: 'v1', fullName: 'refs/tags/v1', kind: 'tag' as const, oid: 'old' };
    const target = { kind: 'commit' as const, oid: 'old' };
    const commitActions = () =>
      menuFor(target, api).items.filter(
        (item) => item.label !== translate(store.getState().language, 'tree.browseRepositoryTree'),
      );
    for (const language of ['en', 'zh-CN'] as const) {
      store.setState({ language });
      expect(menuFor(target, api).items.at(-1)).toMatchObject({
        label: translate(language, 'tree.browseRepositoryTree'),
        separatorBefore: true,
      });
      const menu = commitActions();
      expect(menu[0]).toMatchObject({ disabled: true });
      expect(menu[0].label).toContain('Detached HEAD');
      expect(menu[0].reason).toMatch(/disabled|禁止/);
      expect(menu[1].disabled).toBe(false);
      menu[1].run();
      expect(open).toHaveBeenLastCalledWith({
        type: 'branch.create',
        target: 'old',
        checkout: true,
        requireCheckout: true,
      });
      menu.find((item) => item.label === translate(language, 'menus.createTag'))!.run();
      expect(open).toHaveBeenLastCalledWith({
        type: 'tag.create',
        target: 'old',
        fixedTagTarget: { oid: 'old', subject: 'Example' },
      });
      const tagMenu = menuFor({ kind: 'ref', ref: tag }, api).items;
      expect(tagMenu).toHaveLength(7);
      expect(tagMenu.some((item) => item.label.includes('Detached HEAD'))).toBe(false);
      expect(tagMenu.some((item) => item.label.includes('Create Branch'))).toBe(false);
      expect(tagMenu.some((item) => item.label.includes('Graph Scope'))).toBe(false);
    }
    store.setState({ language: 'en' });
    expect(menuFor({ kind: 'ref', ref: tag }, api).items.map((item) => item.label)).toEqual([
      'Show Only This Tag History',
      'Locate Tag Commit in Graph',
      'Check remote Tag status',
      'Push Tag…',
      'Delete Tag…',
      'Copy Tag Name',
      'Copy Commit ID',
    ]);
    store.setState({
      language: 'en',
      operationSettings: {
        allowDetachedHead: true,
        pushFollowTags: false,
        pushTagAfterCreate: false,
        forceDeleteUnmergedBranches: false,
        forceRemoveDirtyWorktrees: false,
        defaultResetMode: 'mixed',
        defaultPullStrategy: 'rebase' as const,
        scope: 'workspace',
      },
    });
    const enabled = commitActions();
    expect(enabled.filter((item) => item.label.includes('Detached HEAD'))).toHaveLength(1);
    expect(enabled[0].disabled).toBe(false);
    enabled[0].run();
    expect(open).toHaveBeenLastCalledWith({ type: 'commit.checkout', target: 'old' });
    expect(checkout).not.toHaveBeenCalled();
    store.setState({
      operationSettings: {
        allowDetachedHead: false,
        pushFollowTags: false,
        pushTagAfterCreate: false,
        forceDeleteUnmergedBranches: false,
        forceRemoveDirtyWorktrees: false,
        defaultResetMode: 'mixed',
        defaultPullStrategy: 'rebase' as const,
        scope: 'workspace',
      },
      snapshot: {
        ...snapshot(a),
        refs: [{ name: 'topic', fullName: 'refs/heads/topic', kind: 'local', oid: 'old' }],
      },
    });
    const branch = commitActions()[0];
    expect(branch).toMatchObject({ label: 'Switch to Branch "topic"…', disabled: false });
    branch.run();
    expect(checkout).toHaveBeenCalledWith('old');
    store.setState({ snapshot: { ...store.getState().snapshot!, branch: 'topic' } });
    expect(commitActions()[0]).toMatchObject({
      disabled: true,
      reason: 'This is the current branch.',
    });
    store.setState({
      snapshot: {
        ...snapshot(a),
        refs: [
          { name: 'topic', fullName: 'refs/heads/topic', kind: 'local', oid: 'old' },
          { name: 'other', fullName: 'refs/heads/other', kind: 'local', oid: 'old' },
        ],
      },
    });
    expect(commitActions()[0]).toMatchObject({
      label: 'Choose Branch to Checkout…',
      disabled: false,
    });
    store.setState({
      operationSettings: { ...store.getState().operationSettings, allowDetachedHead: true },
    });
    expect(
      commitActions()
        .slice(0, 3)
        .map((item) => item.label),
    ).toEqual(['Checkout to Detached HEAD…', 'Choose Branch to Checkout…', 'Create Branch…']);
    expect(menuFor(target, api).items.at(-1)).toMatchObject({
      label: translate('en', 'tree.browseRepositoryTree'),
      separatorBefore: true,
    });
  });

  it('places the two-commit tree comparison last after a separator and preserves other multi-commit actions', async () => {
    const { menuFor } = await import('../webview/menus');
    const noop = vi.fn(),
      browseComparisonTree = vi.fn(),
      api = {
        startCommit: noop,
        open: noop,
        checkout: noop,
        openDiff: noop,
        editFile: noop,
        host: vi.fn(),
        addRepository: vi.fn(),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    store.setState({
      language: 'en',
      repoId: a.id,
      snapshot: snapshot(a),
      commits: ['base', 'target', 'third'].map((oid) => ({ ...commit, oid })),
      browseComparisonTree,
    });
    const target = { kind: 'commit' as const, oid: 'target', oids: ['target', 'base'] };
    const menu = menuFor(target, api).items;
    expect(menu.map((item) => item.label)).toEqual([
      'Compare Commits',
      expect.stringContaining('Cherry-pick'),
      'Copy Commit IDs',
      translate('en', 'treeCompare.browse'),
    ]);
    expect(menu.at(-1)).toMatchObject({ separatorBefore: true });
    expect(menu.slice(0, -1).some((item) => item.separatorBefore)).toBe(false);
    menu.at(-1)!.run();
    expect(browseComparisonTree).toHaveBeenCalledWith('target', 'base');
    const multiple = menuFor({ ...target, oids: ['target', 'base', 'third'] }, api).items;
    expect(multiple.map((item) => item.label)).toEqual([
      expect.stringContaining('Cherry-pick'),
      'Copy Commit IDs',
    ]);
    expect(multiple.some((item) => item.separatorBefore)).toBe(false);
  });

  it('opens one stable cherry-pick confirmation without querying ancestry from the menu', async () => {
    await store.getState().selectRepository('a');
    store.setState({ commits: [commit, ...['topic', 'old'].map((oid) => ({ ...commit, oid }))] });
    const { menuFor } = await import('../webview/menus');
    const open = vi.fn(),
      noop = vi.fn(),
      api = {
        startCommit: noop,
        open,
        checkout: noop,
        openDiff: noop,
        editFile: noop,
        host: vi.fn().mockResolvedValue(undefined),
        addRepository: vi.fn().mockResolvedValue(undefined),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    const cherry = (oid: string, oids?: string[]) =>
      menuFor({ kind: 'commit', oid, oids }, api).items.find((item) =>
        item.label.startsWith('Cherry-pick'),
      )!;
    const checksBefore = bridge.rpc.mock.calls.filter(
      ([method]) => method === 'cherryPickCheck',
    ).length;
    expect(cherry('abc')).toMatchObject({
      disabled: true,
      reason: 'This commit is the current branch HEAD.',
    });
    for (const oid of ['old', 'topic', 'old']) {
      const entry = cherry(oid);
      expect(entry).toMatchObject({ label: 'Cherry-pick to main…', disabled: false });
      entry.run();
      expect(open).toHaveBeenLastCalledWith({ type: 'cherry-pick', target: oid });
      expect(
        menuFor({ kind: 'commit', oid }, api).items.some((item) =>
          item.label.startsWith('Reapply'),
        ),
      ).toBe(false);
    }
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'cherryPickCheck')).toHaveLength(
      checksBefore,
    );
    expect(cherry('topic', ['topic', 'old']).disabled).toBe(false);
    expect(cherry('topic', ['topic', 'abc']).disabled).toBe(true);
    store.setState({
      commits: [
        ...store.getState().commits,
        { ...commit, oid: 'merged', parents: ['abc', 'other'] },
      ],
    });
    expect(cherry('merged').disabled).toBe(false);
    expect(cherry('topic', ['topic', 'merged']).disabled).toBe(true);
    expect(cherry('missing').disabled).toBe(true);
  });
  it('keeps the newest catalog and active repository when an older initialization finishes late', async () => {
    await store.getState().selectRepository('b');
    const old = deferred<Repository[]>(),
      latest = deferred<Repository[]>(),
      fallback = bridge.rpc.getMockImplementation()!;
    let calls = 0;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'repositories'
        ? ++calls === 1
          ? old.promise
          : latest.promise
        : fallback(method, ...args),
    );
    const first = store.getState().initialize(),
      second = store.getState().initialize();
    expect(store.getState().loading).toBe(false);
    latest.resolve([a, b]);
    await second;
    old.resolve([a]);
    await first;
    expect(store.getState().repositories).toEqual([a, b]);
    expect(store.getState().repoId).toBe('b');
    expect(store.getState().snapshot?.repository.id).toBe('b');
    expect(store.getState().notice).toBeUndefined();
  });
  it('does not clear catalog loading while a newer initialization is pending', async () => {
    const old = deferred<Repository[]>(),
      latest = deferred<Repository[]>(),
      fallback = bridge.rpc.getMockImplementation()!;
    let calls = 0;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'repositories'
        ? ++calls === 1
          ? old.promise
          : latest.promise
        : fallback(method, ...args),
    );
    const first = store.getState().initialize(),
      second = store.getState().initialize();
    old.resolve([a]);
    await first;
    expect(store.getState().loading).toBe(true);
    expect(store.getState().catalogState).toBe('loading');
    latest.resolve([a, b]);
    await second;
    expect(store.getState().loading).toBe(false);
    expect(store.getState().catalogState).toBe('ready');
  });

  it('blocks catalog actions before the first response and distinguishes failure from a confirmed empty catalog', async () => {
    const { menuFor } = await import('../webview/menus'),
      api = {} as Parameters<typeof menuFor>[1];
    expect(store.getState().catalogState).toBe('loading');
    expect(
      menuFor({ kind: 'group', group: 'repositories' }, api).items.every((item) => item.disabled),
    ).toBe(true);
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'repositories'
        ? Promise.reject(new Error('catalog damaged'))
        : fallback(method, ...args),
    );
    await store.getState().initialize();
    expect(store.getState()).toMatchObject({
      catalogState: 'error',
      catalogError: 'catalog damaged',
      repositories: [],
    });
    const failed = menuFor({ kind: 'group', group: 'repositories' }, api).items;
    expect(failed[0].disabled).toBe(true);
    expect(failed[1].disabled).toBe(false);
    const retry = deferred<Repository[]>();
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'repositories' ? retry.promise : fallback(method, ...args),
    );
    const initializing = store.getState().initialize();
    expect(store.getState()).toMatchObject({ catalogState: 'loading', catalogError: undefined });
    retry.resolve([]);
    await initializing;
    expect(store.getState()).toMatchObject({ catalogState: 'ready', repositories: [] });
    expect(
      menuFor({ kind: 'group', group: 'repositories' }, api)
        .items.filter((item) => item.icon !== 'cloud-download')
        .every((item) => !item.disabled),
    ).toBe(true);
  });

  it('starts without choosing the first repository and clears a removed active repository', async () => {
    await store.getState().initialize();
    expect(store.getState().repoId).toBeUndefined();
    expect(bridge.rpc.mock.calls.some(([method]) => method === 'snapshot')).toBe(false);
    await store.getState().selectRepository('a');
    store.setState({ snapshot: undefined, loading: true });
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'repositories' ? Promise.resolve([b]) : fallback(method, ...args),
    );
    await store.getState().initialize();
    expect(store.getState().repoId).toBeUndefined();
    expect(store.getState().snapshot).toBeUndefined();
    expect(store.getState().loading).toBe(false);
    expect(store.getState().notice).toContain('removed');
  });
  it('inspects before Continue or an operation Commit and sends only the confirmed action', async () => {
    await store.getState().selectRepository('a');
    store.setState({
      snapshot: {
        ...snapshot(a),
        operation: {
          kind: 'merge',
          conflicts: 0,
          canContinue: true,
          canAbort: true,
          canSkip: false,
        },
      },
    });
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'operationReview'
        ? Promise.resolve({
            kind: 'merge',
            token: 'review',
            files: [{ path: 'a.txt', lines: [1, 3, 5] }],
          })
        : fallback(method, ...args),
    );
    expect(await store.getState().execute({ type: 'operation.continue', kind: 'merge' })).toBe(
      false,
    );
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'action')).toHaveLength(0);
    expect(store.getState().operationReview?.review.files[0].lines).toEqual([1, 3, 5]);
    const pending = store.getState().operationReview!;
    expect(
      await store.getState().execute({ ...pending.action, reviewToken: pending.review.token }),
    ).toBe(true);
    expect(bridge.rpc.mock.calls.find(([method]) => method === 'action')?.[2]).toMatchObject({
      reviewToken: 'review',
    });
    store.setState({
      snapshot: {
        ...snapshot(a),
        operation: {
          kind: 'merge',
          conflicts: 0,
          canContinue: true,
          canAbort: true,
          canSkip: false,
        },
      },
    });
    await store.getState().execute({ type: 'commit', message: 'bypass' });
    expect(store.getState().operationReview?.action.type).toBe('commit');
    await store.getState().selectRepository('b');
    expect(store.getState().operationReview).toBeUndefined();
  });
  it('ignores a review response after switching repositories', async () => {
    await store.getState().selectRepository('a');
    const response = deferred<unknown>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'operationReview' ? response.promise : fallback(method, ...args),
    );
    const action = store.getState().execute({ type: 'operation.continue', kind: 'merge' });
    await store.getState().selectRepository('b');
    response.resolve({ kind: 'merge', token: 'late', files: [] });
    await action;
    expect(store.getState().operationReview).toBeUndefined();
    expect(store.getState().busy).toBe(false);
  });
  it.each(['success', 'failure', 'cancelled'])(
    'releases Continue inspection after switching away and back (%s)',
    async (outcome) => {
      await store.getState().selectRepository('a');
      const response = deferred<unknown>(),
        fallback = bridge.rpc.getMockImplementation()!;
      bridge.rpc.mockImplementation((method, ...args) =>
        method === 'operationReview'
          ? response.promise.then((value) => {
              if (outcome !== 'success')
                throw new Error(outcome === 'cancelled' ? 'Query cancelled' : 'Review failed');
              return value;
            })
          : fallback(method, ...args),
      );
      const action = store.getState().execute({ type: 'operation.continue', kind: 'merge' });
      await store.getState().selectRepository('b');
      await store.getState().selectRepository('a');
      expect(store.getState().busy).toBe(true);
      response.resolve({ kind: 'merge', token: 'stale', files: [] });
      await action;
      expect(store.getState()).toMatchObject({ busy: false, activity: '' });
      expect(store.getState().operationReview).toBeUndefined();
      expect(store.getState().error).toBeUndefined();
      expect(bridge.rpc.mock.calls.filter(([method]) => method === 'action')).toHaveLength(0);
      // The cleared lock must permit another action immediately, without a host activity event.
      expect(await store.getState().execute({ type: 'fetch' })).toBe(true);
    },
  );
  it('keeps current host activity busy when an obsolete Continue inspection finishes', async () => {
    await store.getState().selectRepository('a');
    const response = deferred<unknown>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'operationReview' ? response.promise : fallback(method, ...args),
    );
    const action = store.getState().execute({ type: 'operation.continue', kind: 'merge' });
    await store.getState().selectRepository('b');
    await store.getState().selectRepository('a');
    bridge.event!({ type: 'activity', repoId: 'a', busy: true, label: 'External Push' });
    response.resolve({ kind: 'merge', token: 'stale', files: [] });
    await action;
    expect(store.getState()).toMatchObject({ busy: true, activity: 'External Push' });
    expect(store.getState().operationReview).toBeUndefined();
    bridge.event!({ type: 'activity', repoId: 'a', busy: false, label: '' });
    expect(store.getState()).toMatchObject({ busy: false, activity: '' });
  });
  it.each(['success', 'failure'])(
    'refreshes branch selections from actual refs after Fetch (%s)',
    async (outcome) => {
      const main = {
        kind: 'local' as const,
        name: 'main',
        fullName: 'refs/heads/main',
        oid: commit.oid,
      };
      const topic = {
        kind: 'remote' as const,
        name: 'origin/topic',
        fullName: 'refs/remotes/origin/topic',
        oid: 'topic-tip',
      };
      let current: Snapshot = { ...snapshot(a), refs: [main, topic] };
      const fallback = bridge.rpc.getMockImplementation()!;
      bridge.rpc.mockImplementation(async (method, ...args) => {
        if (method === 'snapshot') return current;
        if (method === 'action') {
          if (outcome === 'failure') throw new Error('Fetch unavailable');
          current = { ...current, refs: [main], version: 2 };
          return { snapshot: current };
        }
        return fallback(method, ...args);
      });
      await store.getState().selectRepository('a');
      store.setState({
        checkedRefs: [main.fullName, topic.fullName],
        selectedRefs: [topic.fullName],
        refSelectionAnchor: topic.fullName,
      });
      bridge.rpc.mockClear();
      expect(await store.getState().execute({ type: 'fetch', remote: 'origin' })).toBe(
        outcome === 'success',
      );
      if (outcome === 'success') {
        expect(store.getState()).toMatchObject({
          snapshot: { refs: [main] },
          checkedRefs: [main.fullName],
          selectedRefs: [],
          refSelectionAnchor: undefined,
          actionFeedback: { status: 'success' },
        });
        expect(
          bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2],
        ).toMatchObject({ tips: [main.fullName] });
      } else {
        expect(store.getState()).toMatchObject({
          snapshot: { refs: [main, topic] },
          checkedRefs: [main.fullName, topic.fullName],
          selectedRefs: [topic.fullName],
          refSelectionAnchor: topic.fullName,
          error: 'Fetch unavailable',
          actionFeedback: { status: 'error' },
        });
      }
    },
  );
  it('passes a selected ref union and preserves an explicitly empty selection', async () => {
    await store.getState().selectRepository('a');
    store.getState().setCheckedRefs(['refs/heads/main', 'refs/heads/topic', 'refs/heads/main']);
    await store.getState().loadHistory();
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2],
    ).toMatchObject({ tips: ['refs/heads/main', 'refs/heads/topic'] });
    store.getState().setCheckedRefs([]);
    await store.getState().refresh();
    expect(store.getState().checkedRefs).toEqual([]);
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2],
    ).toMatchObject({ tips: [] });
  });
  it('keeps only one non-empty sidebar action-selection scope', () => {
    store.getState().setRemoteTagSelection({ remote: 'origin', fullName: 'refs/tags/remote-only' });
    expect(store.getState()).toMatchObject({
      selectedRemoteTag: { remote: 'origin', fullName: 'refs/tags/remote-only' },
      selectedRepositoryKeys: [],
      selectedRefs: [],
      selectedWorktreePaths: [],
    });
    store.getState().setRepositorySelection(['repository-a'], 'repository-a');
    expect(store.getState()).toMatchObject({
      selectedRepositoryKeys: ['repository-a'],
      repositorySelectionAnchor: 'repository-a',
      selectedRefs: [],
      selectedWorktreePaths: [],
      selectedRemoteTag: undefined,
    });
    store.getState().setRefSelection(['refs/heads/main'], 'refs/heads/main');
    expect(store.getState()).toMatchObject({
      selectedRepositoryKeys: [],
      selectedRefs: ['refs/heads/main'],
      refSelectionAnchor: 'refs/heads/main',
      selectedWorktreePaths: [],
    });
    store.getState().setWorktreeSelection(['/a-worktree'], '/a-worktree');
    expect(store.getState()).toMatchObject({
      selectedRepositoryKeys: [],
      selectedRefs: [],
      selectedWorktreePaths: ['/a-worktree'],
      worktreeSelectionAnchor: '/a-worktree',
    });
    store.getState().setRemoteTagSelection({ remote: 'origin', fullName: 'refs/tags/remote-only' });
    store.getState().setRefSelection(['refs/tags/local'], 'refs/tags/local');
    expect(store.getState()).toMatchObject({
      selectedRefs: ['refs/tags/local'],
      selectedRemoteTag: undefined,
      selectedWorktreePaths: [],
    });
    store.getState().setRemoteTagSelection({ remote: 'origin', fullName: 'refs/tags/remote-only' });
    store.getState().setRefSelection([]);
    expect(store.getState().selectedRemoteTag).toBeUndefined();
    store.getState().setRepositorySelection(['repository-b'], 'repository-b');
    store.getState().setRefSelection([]);
    store.getState().setWorktreeSelection([]);
    expect(store.getState()).toMatchObject({
      selectedRepositoryKeys: ['repository-b'],
      selectedRefs: [],
      selectedWorktreePaths: [],
    });
  });
  it('changes language and layout without mutating repository selection or drafts', async () => {
    await store.getState().selectRepository('a');
    store.getState().setDraft('用户原文');
    const id = store.getState().selectedOid;
    store.getState().setLanguage('zh-CN');
    store.getState().setLayout({ sidebar: 240, details: 320, preset: 'editor' });
    expect(store.getState().selectedOid).toBe(id);
    expect(store.getState().drafts.a).toBe('用户原文');
    expect(bridge.save.mock.calls.at(-1)?.[0]).toMatchObject({
      version: 2,
      language: 'zh-CN',
      layout: { preset: 'workbench', sidebar: 240, details: 320 },
    });
    expect(bridge.rpc.mock.calls.some(([method]) => method === 'action')).toBe(false);
  });
  it('uses host operation settings and keeps failed saves from enabling Detached Checkout', async () => {
    expect(store.getState().operationSettings.allowDetachedHead).toBe(false);
    expect(store.getState().operationSettings.defaultPullStrategy).toBe('rebase');
    bridge.rpc.mockImplementation(async (method: string) => {
      if (method === 'operationSettings')
        return {
          allowDetachedHead: true,
          pushFollowTags: true,
          pushTagAfterCreate: true,
          forceDeleteUnmergedBranches: false,
          forceRemoveDirtyWorktrees: false,
          defaultResetMode: 'soft',
          defaultPullStrategy: 'merge' as const,
          scope: 'workspace',
        };
      throw new Error('Settings write failed');
    });
    await store.getState().loadOperationSettings();
    expect(store.getState().operationSettings.allowDetachedHead).toBe(true);
    expect(store.getState().operationSettings.defaultResetMode).toBe('soft');
    expect(store.getState().operationSettings.defaultPullStrategy).toBe('merge');
    bridge.event?.({
      type: 'operationSettingsChanged',
      settings: {
        allowDetachedHead: false,
        pushFollowTags: false,
        pushTagAfterCreate: false,
        forceDeleteUnmergedBranches: false,
        forceRemoveDirtyWorktrees: false,
        defaultResetMode: 'mixed',
        defaultPullStrategy: 'rebase' as const,
        scope: 'workspace',
      },
    });
    await expect(
      store.getState().saveOperationSettings({
        allowDetachedHead: true,
        pushFollowTags: true,
        pushTagAfterCreate: true,
        forceDeleteUnmergedBranches: false,
        forceRemoveDirtyWorktrees: false,
        defaultResetMode: 'hard',
        defaultPullStrategy: 'rebase' as const,
      }),
    ).rejects.toThrow('Settings write failed');
    expect(store.getState().operationSettings.allowDetachedHead).toBe(false);
    bridge.rpc.mockResolvedValue({
      allowDetachedHead: true,
      pushFollowTags: true,
      pushTagAfterCreate: true,
      forceDeleteUnmergedBranches: false,
      forceRemoveDirtyWorktrees: false,
      defaultResetMode: 'hard',
      defaultPullStrategy: 'rebase' as const,
      scope: 'workspace',
    });
    await store.getState().saveOperationSettings({
      allowDetachedHead: true,
      pushFollowTags: true,
      pushTagAfterCreate: true,
      forceDeleteUnmergedBranches: false,
      forceRemoveDirtyWorktrees: false,
      defaultResetMode: 'hard',
      defaultPullStrategy: 'rebase' as const,
    });
    expect(store.getState().operationSettings.allowDetachedHead).toBe(true);
    expect(store.getState().operationSettings.defaultResetMode).toBe('hard');
    expect(bridge.save.mock.calls.at(-1)?.[0]).not.toHaveProperty('allowDetachedHead');
  });
  it('previews settings without persisting them and rolls back while preserving live data', async () => {
    await store.getState().selectRepository('a');
    store.getState().setDraft('keep my draft');
    const original = store.getState(),
      target = original.diffTarget;
    original.beginSettings();
    expect(original.diffNavigationScope).toBe('commit');
    expect(original.singleKeyShortcuts).toBe(true);
    store.getState().previewSettings({
      changeListMode: 'unified',
      singleKeyShortcuts: false,
      diffNavigationScope: 'file',
      language: 'zh-CN',
      font: 16,
      row: 28,
      appearance: {
        theme: 'light',
        palette: 'extended',
        codeFont: 18,
        codeRowHeight: 24,
        diffRowSeparators: true,
        historyRowSeparators: true,
        historyAlternateRows: true,
        historyDockCurrentBranch: true,
        fileSpacing: 5,
        filePathDisplay: 'inline',
        currentBranchColor: '#00ff99',
        currentRepositoryColor: '#ff4ad4',
      },
    });
    expect(store.getState().changeListMode).toBe('unified');
    expect(bridge.save.mock.calls.at(-1)?.[0].changeListMode).toBe('unified');
    expect(store.getState().diffNavigationScope).toBe('file');
    expect(store.getState().singleKeyShortcuts).toBe(false);
    expect(store.getState().appearance.palette).toBe('extended');
    expect(store.getState().appearance.diffRowSeparators).toBe(true);
    expect(store.getState().appearance.historyDockCurrentBranch).toBe(true);
    expect(store.getState().appearance.filePathDisplay).toBe('inline');
    expect(store.getState().appearance).toMatchObject({
      currentBranchColor: '#00FF99',
      currentRepositoryColor: '#FF4AD4',
    });
    expect(bridge.save.mock.calls.at(-1)?.[0]).toMatchObject({
      singleKeyShortcuts: true,
      diffNavigationScope: 'commit',
      language: original.language,
      layout: original.layout,
      appearance: original.appearance,
    });
    // A background refresh/save during preview must still persist committed settings.
    await store.getState().refresh();
    expect(bridge.save.mock.calls.at(-1)?.[0].appearance).toEqual(original.appearance);
    store.getState().finishSettings(false);
    expect(store.getState().changeListMode).toBe('unified');
    expect(store.getState()).toMatchObject({
      singleKeyShortcuts: true,
      diffNavigationScope: 'commit',
      language: original.language,
      layout: original.layout,
      appearance: original.appearance,
      drafts: { a: 'keep my draft' },
      diffTarget: target,
    });
  });
  it('saves user Git defaults without replacing workspace-effective operation guards', async () => {
    const defaults = {
      allowDetachedHead: true,
      pushFollowTags: true,
      pushTagAfterCreate: false,
      forceDeleteUnmergedBranches: false,
      forceRemoveDirtyWorktrees: false,
      defaultResetMode: 'hard' as const,
      defaultPullStrategy: 'merge' as const,
    };
    bridge.rpc.mockImplementation(async (method) =>
      method === 'saveOperationSettings'
        ? { ...defaults, scope: 'user' }
        : {
            allowDetachedHead: false,
            pushFollowTags: false,
            pushTagAfterCreate: false,
            forceDeleteUnmergedBranches: false,
            forceRemoveDirtyWorktrees: false,
            defaultResetMode: 'mixed',
            defaultPullStrategy: 'ff-only' as const,
            scope: 'workspace',
          },
    );
    await store.getState().saveOperationSettings(defaults, 'user');
    expect(bridge.rpc).toHaveBeenCalledWith('saveOperationSettings', undefined, {
      ...defaults,
      scope: 'user',
    });
    expect(store.getState().operationSettings).toMatchObject({
      allowDetachedHead: false,
      forceDeleteUnmergedBranches: false,
      forceRemoveDirtyWorktrees: false,
      defaultResetMode: 'mixed',
      defaultPullStrategy: 'ff-only' as const,
      scope: 'workspace',
    });
  });
  it('applies settings through host session validation and restores only panel geometry', async () => {
    const { sessionSchema } = await import('../src/protocol/validation');
    store.getState().beginSettings();
    store.getState().previewSettings({
      changeListMode: 'unified',
      singleKeyShortcuts: false,
      diffNavigationScope: 'file',
      language: 'zh-CN',
      font: 15,
      row: 28,
      appearance: {
        theme: 'contrast',
        palette: 'distinct',
        codeFont: 17,
        codeRowHeight: 23,
        diffRowSeparators: true,
        historyRowSeparators: true,
        historyAlternateRows: true,
        historyDockCurrentBranch: true,
        fileSpacing: 6,
        filePathDisplay: 'name-only',
        pullBadgeColor: '#008F5D',
        pushBadgeColor: '#D61F3C',
        currentBranchColor: '#00FF99',
        currentRepositoryColor: '#FF4AD4',
      },
    });
    bridge.rpc.mockImplementation(async (method, _repo, payload) =>
      method === 'saveInterfaceSettings' ? payload : undefined,
    );
    await store.getState().finishSettings(true);
    const saved = bridge.save.mock.calls.at(-1)?.[0];
    expect(sessionSchema.parse(saved).changeListMode).toBe('unified');
    expect(sessionSchema.parse(saved).diffNavigationScope).toBe('file');
    expect(sessionSchema.parse(saved).singleKeyShortcuts).toBe(false);
    expect(sessionSchema.parse(saved).appearance).toMatchObject({
      theme: 'contrast',
      palette: 'distinct',
      codeFont: 17,
      codeRowHeight: 23,
      diffRowSeparators: true,
      historyRowSeparators: true,
      historyAlternateRows: true,
      historyDockCurrentBranch: true,
      fileSpacing: 6,
      filePathDisplay: 'name-only',
      pullBadgeColor: '#008F5D',
      pushBadgeColor: '#D61F3C',
      currentBranchColor: '#00FF99',
      currentRepositoryColor: '#FF4AD4',
    });
    expect(saved.appearance.colors.light).toHaveLength(8);
    expect(saved.appearance.colors.dark).toHaveLength(8);
    store.getState().setLayout({
      sidebar: 260,
      details: 350,
      sidebarCollapsed: true,
      detailsCollapsed: true,
      diff: 900,
      diffCollapsed: true,
    });
    store.getState().restoreLayout();
    expect(store.getState()).toMatchObject({
      singleKeyShortcuts: false,
      diffNavigationScope: 'file',
      language: 'zh-CN',
      layout: {
        sidebar: 210,
        details: 300,
        sidebarCollapsed: false,
        detailsCollapsed: false,
        diff: 220,
        diffCollapsed: false,
        font: 15,
        row: 28,
      },
      appearance: saved.appearance,
    });
    expect(store.getState().settingsBaseline).toBeUndefined();
  });
  it('restores legacy Diff settings without losing the font and validates custom line heights', async () => {
    const { normalizeAppearance } = await import('../webview/appearance');
    const { sessionSchema } = await import('../src/protocol/validation');
    const legacy = { theme: 'light' as const, palette: 'vivid' as const, codeFont: 15 };
    expect(sessionSchema.safeParse({ appearance: legacy }).success).toBe(true);
    expect(normalizeAppearance(legacy)).toMatchObject({
      theme: 'light',
      codeFont: 15,
      codeRowHeight: 18,
      diffRowSeparators: false,
      textWrap: 'adaptive',
      textWrapColumn: 100,
      historyRowSeparators: false,
      historyAlternateRows: false,
      historyDockCurrentBranch: false,
      fileSpacing: 1,
      filePathDisplay: 'stacked',
      currentBranchColor: '#2463C5',
      currentRepositoryColor: '#2463C5',
    });
    for (const codeRowHeight of [15, 37, 19.5]) {
      expect(sessionSchema.safeParse({ appearance: { ...legacy, codeRowHeight } }).success).toBe(
        false,
      );
    }
    expect(normalizeAppearance({ ...legacy, codeRowHeight: NaN }).codeRowHeight).toBe(18);
    expect(normalizeAppearance({ ...legacy, codeRowHeight: 100 }).codeRowHeight).toBe(36);
    for (const textWrap of ['adaptive', 'column', 'off'] as const) {
      expect(
        sessionSchema.parse({ appearance: { ...legacy, textWrap, textWrapColumn: 120 } })
          .appearance,
      ).toMatchObject({ textWrap, textWrapColumn: 120 });
    }
    expect(
      sessionSchema.safeParse({ appearance: { ...legacy, textWrap: 'unknown' } }).success,
    ).toBe(false);
    for (const textWrapColumn of [0, 19, 1001, 100.5]) {
      expect(sessionSchema.safeParse({ appearance: { ...legacy, textWrapColumn } }).success).toBe(
        false,
      );
    }
    expect(normalizeAppearance({ textWrapColumn: NaN }).textWrapColumn).toBe(100);
    for (const fileSpacing of [-1, 9, 1.5]) {
      expect(sessionSchema.safeParse({ appearance: { ...legacy, fileSpacing } }).success).toBe(
        false,
      );
    }
    expect(normalizeAppearance({ ...legacy, fileSpacing: NaN }).fileSpacing).toBe(1);
    expect(normalizeAppearance({ ...legacy, fileSpacing: 100 }).fileSpacing).toBe(8);
    for (const filePathDisplay of ['stacked', 'inline', 'name-only'] as const) {
      expect(
        sessionSchema.parse({ appearance: { ...legacy, filePathDisplay } }).appearance
          ?.filePathDisplay,
      ).toBe(filePathDisplay);
    }
    expect(
      sessionSchema.safeParse({ appearance: { ...legacy, filePathDisplay: 'unknown' } }).success,
    ).toBe(false);
    const { fileRowHeight } = await import('../webview/appearance');
    expect(fileRowHeight(13, 1)).toBe(36);
    expect(fileRowHeight(13, 1, 'inline')).toBe(29);
    expect(fileRowHeight(13, 1, 'name-only')).toBe(29);
  });
  it.each([
    [560, 650],
    [48, 72],
  ])(
    'restores collapsed sidebars at %i / %i px and preserves them across repository switches',
    async (sidebar, details) => {
      await store.getState().selectRepository('a');
      store.getState().setDraft('keep my draft');
      store
        .getState()
        .setLayout({ sidebar, details, sidebarCollapsed: true, detailsCollapsed: true });
      const { sessionSchema } = await import('../src/protocol/session');
      const saved = sessionSchema.parse(bridge.save.mock.calls.at(-1)?.[0]);
      expect(saved.layout).toMatchObject({
        sidebar,
        details,
        sidebarCollapsed: true,
        detailsCollapsed: true,
      });
      vi.stubGlobal('window', { __ALWAYGIT_SESSION__: saved });
      vi.resetModules();
      store = (await import('../webview/store')).useWorkbench;
      await store.getState().selectRepository('b');
      expect(store.getState().layout).toMatchObject({
        sidebar,
        details,
        sidebarCollapsed: true,
        detailsCollapsed: true,
      });
      expect(store.getState().drafts.a).toBe('keep my draft');
      store.getState().setLayout({ sidebarCollapsed: false });
      expect(store.getState().layout).toMatchObject({
        sidebar,
        details,
        sidebarCollapsed: false,
        detailsCollapsed: true,
      });
    },
  );
  it('opens and preserves a comparison when exactly two commits are selected', async () => {
    await store.getState().selectRepository('a');
    const left = { ...commit, oid: 'left', subject: 'Left' },
      right = { ...commit, oid: 'right', subject: 'Right' },
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'compare'
        ? Promise.resolve({ left, right, files: [{ path: 'changed.txt', status: 'M' }] })
        : method === 'details' && (payload as { oid?: string })?.oid === left.oid
          ? Promise.resolve({ commit: left, body: left.subject, files: [] })
          : fallback(method, repoId, payload),
    );
    await store.getState().selectCommit(left.oid);
    store.getState().setCommitSelection([left.oid, right.oid], left.oid, right.oid);
    await vi.waitFor(() =>
      expect(store.getState().comparison).toMatchObject({
        left: { oid: 'left' },
        right: { oid: 'right' },
      }),
    );
    expect(store.getState().comparison).toMatchObject({
      left: { oid: 'left' },
      right: { oid: 'right' },
    });
    expect(store.getState().diffTarget).toEqual({
      kind: 'comparison',
      left: 'left',
      right: 'right',
      path: 'changed.txt',
    });
    await store.getState().loadHistory();
    expect(store.getState().comparison).toMatchObject({
      left: { oid: 'left' },
      right: { oid: 'right' },
    });
    store.getState().setCommitSelection([left.oid], left.oid, left.oid);
    await vi.waitFor(() => expect(store.getState().details?.commit.oid).toBe(left.oid));
    expect(store.getState().comparison).toBeUndefined();
    store.getState().setCommitSelection([]);
    expect(store.getState()).toMatchObject({
      selectedOids: [],
      selectedOid: undefined,
      details: undefined,
      comparison: undefined,
      diffTarget: undefined,
    });
  });
  it.each([
    'search',
    'advanced filters',
    'checked refs',
    'legacy filter',
    'exit file history',
  ] as const)('rejects an obsolete comparison after changing %s', async (transition) => {
    await store.getState().selectRepository('a');
    await store.getState().selectCommit(commit.oid);
    vi.useFakeTimers();
    const old = deferred<unknown>(),
      history = deferred<HistoryPage>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'compare'
        ? old.promise
        : method === 'history'
          ? history.promise
          : fallback(method, ...args),
    );
    store.setState({
      selectedOids: ['left', 'right'],
      selectionAnchor: 'left',
      ...(transition === 'exit file history' ? { fileHistory: { path: 'old-only.txt' } } : {}),
    });
    const pending = store.getState().compareCommits('left', 'right');
    if (transition === 'search') store.getState().setSearch('new-query');
    else if (transition === 'advanced filters')
      store.getState().setHistoryFilters({ author: 'Alice' });
    else if (transition === 'checked refs') store.getState().setCheckedRefs(['refs/heads/other']);
    else if (transition === 'legacy filter') store.getState().setFilter('refs/heads/other');
    else store.getState().clearFileHistory();
    expect(store.getState()).toMatchObject({
      selectedOids: [],
      comparison: undefined,
      detailsLoading: false,
    });
    old.resolve({
      left: { ...commit, oid: 'left' },
      right: { ...commit, oid: 'right' },
      files: [{ path: 'old-only.txt', status: 'M' }],
    });
    await pending;
    history.resolve({ commits: [commit], tips: ['new-tip'], nextOffset: 1, hasMore: false });
    await vi.advanceTimersByTimeAsync(200);
    expect(store.getState()).toMatchObject({
      commits: [commit],
      comparison: undefined,
      detailsLoading: false,
      diffTarget: undefined,
    });
    expect(store.getState().details?.commit.oid).toBe(commit.oid);
  });
  it('clears a displayed comparison Diff and ignores a replaced comparison failure during search', async () => {
    await store.getState().selectRepository('a');
    vi.useFakeTimers();
    const old = deferred<unknown>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'compare' ? old.promise : fallback(method, ...args),
    );
    const pending = store.getState().compareCommits('left', 'right');
    // A visible comparison can also be replaced while another comparison read is pending.
    store.getState().selectFile({
      kind: 'comparison',
      left: 'older-left',
      right: 'older-right',
      path: 'old-only.txt',
    });
    store.getState().setSearch('new-query');
    expect(store.getState()).toMatchObject({
      diffTarget: undefined,
      selectedFile: undefined,
      detailsLoading: false,
    });
    old.reject(new Error('obsolete comparison failed'));
    await pending;
    await vi.advanceTimersByTimeAsync(200);
    expect(store.getState().error).toBeUndefined();
    expect(store.getState().comparison).toBeUndefined();
  });
  it('collapses cached multi-selection when the active commit is clicked without modifiers', async () => {
    await store.getState().selectRepository('a');
    await store.getState().selectCommit(commit.oid);
    await vi.waitFor(() => expect(store.getState().details?.commit.oid).toBe(commit.oid));
    const details = store.getState().details;
    store.setState({
      selectedOids: ['older', 'middle', commit.oid],
      selectionAnchor: 'older',
      selectedOid: commit.oid,
    });
    bridge.rpc.mockClear();
    await store.getState().selectCommit(commit.oid);
    expect(store.getState()).toMatchObject({
      selectedOids: [commit.oid],
      selectionAnchor: commit.oid,
      selectedOid: commit.oid,
      details,
    });
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'details')).toHaveLength(0);
    store.setState({ selectedOids: ['older', 'middle', commit.oid], selectionAnchor: 'older' });
    await store.getState().selectCommit(commit.oid, undefined, undefined, true);
    expect(store.getState().selectedOids).toEqual(['older', 'middle', commit.oid]);
  });
  it('ignores operation success after switching during its refresh', async () => {
    await store.getState().selectRepository('a');
    const delayed = deferred<Snapshot>(),
      started = deferred<void>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) => {
      if (method === 'snapshot' && repoId === 'a') {
        started.resolve();
        return delayed.promise;
      }
      return fallback(method, repoId, payload);
    });
    const operation = store.getState().execute({ type: 'branch.checkout', name: 'topic' });
    await started.promise;
    await store.getState().selectRepository('b');
    delayed.resolve(snapshot(a));
    await operation;
    expect(store.getState().repoId).toBe('b');
    expect(store.getState().notice).toBeUndefined();
    expect(store.getState().busy).toBe(false);
  });
  it('clears busy when returning to a repository while its old operation completes', async () => {
    await store.getState().selectRepository('a');
    const pending = deferred<void>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'action' ? pending.promise : fallback(method, repoId, payload),
    );
    const operation = store.getState().execute({ type: 'fetch' });
    await store.getState().selectRepository('b');
    await store.getState().selectRepository('a');
    expect(store.getState().busy).toBe(true);
    pending.resolve();
    await operation;
    expect(store.getState().busy).toBe(false);
  });
  it('blocks duplicate checkout through the action and refresh phases', async () => {
    await store.getState().selectRepository('a');
    const pending = deferred<void>(),
      refreshed = deferred<Snapshot>(),
      started = deferred<void>();
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) => {
      if (method === 'action') return pending.promise;
      if (method === 'snapshot') {
        started.resolve();
        return refreshed.promise;
      }
      return fallback(method, repoId, payload);
    });
    const operation = store.getState().execute({ type: 'branch.checkout', name: 'topic' });
    const { blocksWorkbench } = await import('../webview/actionFeedback');
    expect(blocksWorkbench(store.getState().actionFeedback!.action)).toBe(true);
    expect(await store.getState().execute({ type: 'branch.checkout', name: 'other' })).toBe(false);
    bridge.event?.({ type: 'activity', repoId: 'a', busy: false, label: 'branch.checkout' });
    expect(store.getState().busy).toBe(true);
    pending.resolve();
    await started.promise;
    expect(store.getState().actionFeedback?.phase).toBe('refreshing');
    expect(store.getState().busy).toBe(true);
    refreshed.resolve({ ...snapshot(a), branch: 'topic' });
    await operation;
    expect(store.getState().busy).toBe(false);
    expect(store.getState().actionFeedback?.status).toBe('success');
  });
  it('clears disappeared Stash selection instead of resurrecting its old details', async () => {
    const fallback = bridge.rpc.getMockImplementation()!;
    let exists = true;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'snapshot'
        ? Promise.resolve({
            ...snapshot(a),
            stashes: exists ? [{ selector: 'stash@{0}', oid: commit.oid, subject: 'WIP' }] : [],
          })
        : fallback(method, repoId, payload),
    );
    await store.getState().selectRepository('a');
    await store.getState().selectCommit(commit.oid, undefined, commit.oid);
    expect(store.getState().selectedStashOid).toBe(commit.oid);
    exists = false;
    await store.getState().refresh();
    expect(store.getState().selectedStashOid).toBeUndefined();
    expect(store.getState().stashDetails).toBeUndefined();
  });
  it('opens the first non-empty Stash section and keeps category counts together', async () => {
    const stash = {
        ...commit,
        oid: 'stash',
        parents: ['base', 'index', 'untracked'],
        subject: 'pause notes',
      },
      index = { ...commit, oid: 'index', parents: ['base'], subject: 'index' },
      untracked = { ...commit, oid: 'untracked', subject: 'untracked' },
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) => {
      if (method === 'snapshot')
        return Promise.resolve({
          ...snapshot(a),
          stashes: [{ selector: 'stash@{0}', oid: stash.oid, subject: stash.subject }],
        });
      if (method === 'stashDetails')
        return Promise.resolve({
          commit: stash,
          body: stash.subject,
          totalFiles: 1,
          sections: {
            working: { commit: stash, body: stash.subject, parent: index.oid, files: [] },
            index: { commit: index, body: index.subject, parent: 'base', files: [] },
            untracked: {
              commit: untracked,
              body: untracked.subject,
              files: [{ path: 'notes.txt', status: 'A' }],
            },
          },
        });
      return fallback(method, repoId, payload);
    });
    await store.getState().selectRepository('a');
    await store.getState().selectCommit(stash.oid, undefined, stash.oid);
    expect(store.getState()).toMatchObject({
      selectedStashOid: 'stash',
      selectedStashSection: 'untracked',
      selectedOid: 'untracked',
      selectedFile: 'notes.txt',
      stashDetails: { totalFiles: 1 },
    });
    store.getState().selectStashSection('working');
    expect(store.getState()).toMatchObject({
      selectedStashSection: 'working',
      selectedOid: 'stash',
      details: { files: [] },
      selectedFile: undefined,
    });
  });
  it('ignores details arriving after Working Tree was selected', async () => {
    await store.getState().selectRepository('a');
    const pending = deferred<{ commit: Commit; body: string; files: [] }>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'details' ? pending.promise : fallback(method, repoId, payload),
    );
    const selecting = store.getState().selectCommit(commit.oid);
    store.getState().selectWorking();
    pending.resolve({ commit, body: 'old', files: [] });
    await selecting;
    expect(store.getState().tab).toBe('changes');
    expect(store.getState().detailsLoading).toBe(false);
  });
  it('keeps incoming counts when repository badges are loaded, refreshed and switched', async () => {
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, ...args) => {
      if (method === 'repositoryStatuses')
        return Promise.resolve([
          {
            repositoryId: a.id,
            branch: 'main',
            upstream: 'origin/main',
            ahead: 0,
            behind: 3,
            unpushed: 0,
          },
          { repositoryId: b.id, branch: 'main', ahead: 0, unpushed: 0 },
        ]);
      if (method === 'snapshot')
        return Promise.resolve({
          ...snapshot(repoId === b.id ? b : a),
          upstream: 'origin/main',
          behind: 3,
        });
      return fallback(method, repoId, ...args);
    });
    await store.getState().initialize();
    expect(store.getState().repositoryStatuses[a.id].behind).toBe(3);
    expect(store.getState().repositoryStatuses[b.id].behind).toBeUndefined();
    await store.getState().selectRepository(a.id);
    await store.getState().loadRepositoryStatuses();
    expect(store.getState().repositoryStatuses[a.id].behind).toBe(3);
    await store.getState().refresh({
      background: true,
      snapshot: { ...snapshot(a), upstream: 'origin/main', behind: 2 },
    });
    expect(store.getState().repositoryStatuses[a.id].behind).toBe(2);
    await store.getState().selectRepository(b.id);
    expect(store.getState().repositoryStatuses[b.id].behind).toBe(3);
  });

  it('ignores delayed status responses after switching repositories', async () => {
    const delayed = deferred<Snapshot>();
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'snapshot' && repoId === 'a' ? delayed.promise : fallback(method, repoId, payload),
    );
    const old = store.getState().selectRepository('a');
    await store.getState().selectRepository('b');
    delayed.resolve(snapshot(a));
    await old;
    expect(store.getState().repoId).toBe('b');
    expect(store.getState().snapshot?.repository.id).toBe('b');
  });
  it('pins appended history to the first page tips even when branches move', async () => {
    await store.getState().selectRepository('a');
    await store.getState().loadHistory(true);
    const calls = bridge.rpc.mock.calls.filter(([method]) => method === 'history');
    expect(calls.at(-1)?.[2]).toMatchObject({ offset: 1, tips: ['fixed-tip'] });
  });
  it('restarts history for a docking preference change and discards a canceled order', async () => {
    await store.getState().selectRepository('a');
    const oldPage = deferred<HistoryPage>();
    const read = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repo, payload, options) =>
      method === 'history' && payload.headFirst && !payload.offset
        ? oldPage.promise
        : read(method, repo, payload, options),
    );
    const calls = () => bridge.rpc.mock.calls.filter(([method]) => method === 'history');
    store.getState().beginSettings();
    store.getState().previewSettings({ appearance: { historyDockCurrentBranch: true } });
    expect(calls().at(-1)?.[2]).toMatchObject({ offset: 0, headFirst: true });
    const pending = calls().at(-1)?.[3].signal as AbortSignal;
    await store.getState().finishSettings(false);
    expect(pending.aborted).toBe(true);
    expect(calls().at(-1)?.[2]).toMatchObject({ offset: 0 });
    expect(calls().at(-1)?.[2].headFirst).toBeUndefined();
    oldPage.resolve({ commits: [], nextOffset: 0, tips: ['stale'], hasMore: false });
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().tips).toEqual(['fixed-tip']);
    expect(store.getState().displayedHistory?.headFirst).toBeUndefined();

    bridge.rpc.mockImplementation(read);
    store.getState().beginSettings();
    store.getState().previewSettings({ appearance: { historyDockCurrentBranch: true } });
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    await store.getState().loadHistory(true);
    expect(calls().at(-1)?.[2]).toMatchObject({ offset: 1, tips: ['fixed-tip'], headFirst: true });
  });
  it('passes selected refs in a stable order without prioritizing either branch or expanding scope', async () => {
    const names = ['zeta', 'main', 'topic', 'alpha'];
    store.setState({
      repoId: a.id,
      snapshot: {
        ...snapshot(a),
        branch: 'topic',
        defaultBranch: 'main',
        refs: names.map((name) => ({
          kind: 'local',
          name,
          fullName: `refs/heads/${name}`,
          oid: name,
        })),
      },
      checkedRefs: names.map((name) => `refs/heads/${name}`),
    });
    await store.getState().loadHistory();
    expect(bridge.rpc.mock.calls.find(([method]) => method === 'history')?.[2]).toMatchObject({
      tips: ['refs/heads/alpha', 'refs/heads/main', 'refs/heads/topic', 'refs/heads/zeta'],
    });
    bridge.rpc.mockClear();
    store.setState({ checkedRefs: ['refs/heads/zeta', 'refs/heads/alpha'] });
    await store.getState().loadHistory();
    expect(bridge.rpc.mock.calls.find(([method]) => method === 'history')?.[2]).toMatchObject({
      tips: ['refs/heads/alpha', 'refs/heads/zeta'],
    });
  });
  it.each(['', 'Example'])(
    'locates a loaded HEAD without reloading history or changing filters (search: %s)',
    async (search) => {
      await store.getState().selectRepository('a');
      const other = { ...commit, oid: 'other' },
        commits = [other, commit],
        checkedRefs = ['refs/heads/topic'],
        tips = ['pinned-topic'];
      store.setState({
        commits,
        historyHead: commit,
        checkedRefs,
        tips,
        search,
        nextOffset: 200,
        hasMore: true,
        selectedOid: other.oid,
        selectedOids: [other.oid],
        details: undefined,
      });
      const token = store.getState().locateToken;
      bridge.rpc.mockClear();
      store.getState().locateHead();
      expect(store.getState()).toMatchObject({
        selectedOid: commit.oid,
        selectedOids: [commit.oid],
        search,
        nextOffset: 200,
        hasMore: true,
        historyLoading: false,
        locateToken: token + 1,
      });
      expect(store.getState().commits).toBe(commits);
      expect(store.getState().historyHead).toBe(commit);
      expect(store.getState().checkedRefs).toBe(checkedRefs);
      expect(store.getState().tips).toBe(tips);
      await vi.waitFor(() => expect(store.getState().detailsLoading).toBe(false));
      store.getState().locateHead();
      expect(store.getState().locateToken).toBe(token + 2);
      expect(store.getState().commits).toBe(commits);
      expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual(['details']);
    },
  );
  it('appends missing HEAD pages without clearing or restarting loaded history', async () => {
    await store.getState().selectRepository('a');
    const other = { ...commit, oid: 'other' },
      commits = [other],
      next = deferred<HistoryPage>(),
      fallback = bridge.rpc.getMockImplementation()!;
    store.setState({
      commits,
      historyHead: commit,
      checkedRefs: ['HEAD'],
      tips: ['pinned-head'],
      nextOffset: 100,
      hasMore: true,
    });
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'history' ? next.promise : fallback(method, repoId, payload),
    );
    bridge.rpc.mockClear();
    store.getState().locateHead();
    expect(store.getState().commits).toBe(commits);
    expect(store.getState()).toMatchObject({
      nextOffset: 100,
      hasMore: true,
      locatingOid: commit.oid,
      selectedOid: commit.oid,
    });
    expect(bridge.rpc).toHaveBeenCalledWith(
      'history',
      'a',
      expect.objectContaining({ offset: 100, tips: ['pinned-head'] }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    next.resolve({
      commits: [commit],
      head: commit,
      tips: ['pinned-head'],
      nextOffset: 101,
      hasMore: false,
    });
    await vi.waitFor(() => expect(store.getState().locatingOid).toBeUndefined());
    expect(store.getState().commits).toEqual([other, commit]);
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'history')).toHaveLength(1);
  });
  it.each(['main', ''])(
    'restores an excluded HEAD and locates it beyond the first page (branch: %s)',
    async (branch) => {
      await store.getState().selectRepository('a');
      const other = { ...commit, oid: 'other' },
        fallback = bridge.rpc.getMockImplementation()!;
      store.setState({
        snapshot: {
          ...snapshot(a),
          branch,
          refs: [{ name: 'main', fullName: 'refs/heads/main', kind: 'local', oid: commit.oid }],
        },
        checkedRefs: [],
        commits: [],
      });
      bridge.rpc.mockImplementation((method, repoId, payload) =>
        method === 'history'
          ? {
              commits: payload.offset ? [commit] : [other],
              head: commit,
              tips: ['fixed-head'],
              nextOffset: payload.offset ? 2 : 1,
              hasMore: !payload.offset,
            }
          : fallback(method, repoId, payload),
      );
      // Locate must cancel a pending search as well as discard its filtered query.
      store.getState().setSearch('no-match');
      bridge.rpc.mockClear();
      store.getState().locateHead();
      expect(store.getState()).toMatchObject({
        search: '',
        locatingOid: commit.oid,
        selectedOid: commit.oid,
      });
      await vi.waitFor(() => expect(store.getState().locatingOid).toBeUndefined());
      expect(store.getState().commits).toEqual([other, commit]);
      const calls = bridge.rpc.mock.calls.filter(([method]) => method === 'history');
      expect(calls).toHaveLength(2);
      expect(calls[0][2]).toMatchObject({ offset: 0, tips: [branch ? 'refs/heads/main' : 'HEAD'] });
      expect(calls[0][2]).not.toHaveProperty('search');
      expect(calls[1][2]).toMatchObject({ offset: 1, tips: ['fixed-head'] });
    },
  );
  it('clears filtered rows immediately and locates an older result across full history pages', async () => {
    await store.getState().selectRepository('a');
    const old = { ...commit, oid: 'old' },
      fallback = bridge.rpc.getMockImplementation()!;
    const first = deferred<{
      commits: Commit[];
      tips: string[];
      nextOffset: number;
      hasMore: boolean;
    }>();
    bridge.rpc.mockImplementation((method, repoId, payload) => {
      if (method !== 'history') return fallback(method, repoId, payload);
      if (payload.search)
        return { commits: [old], tips: ['filtered-tip'], nextOffset: 1, hasMore: false };
      if (!payload.offset) return first.promise;
      return { commits: [old], tips: ['full-tip'], nextOffset: 2, hasMore: false };
    });
    store.getState().setSearch('older');
    expect(store.getState().commits).toEqual([]);
    await vi.waitFor(() => expect(store.getState().commits).toEqual([old]));
    await store.getState().selectCommit(old.oid);
    const locating = store.getState().locateCommit(old.oid);
    expect(store.getState()).toMatchObject({
      search: '',
      commits: [],
      locatingOid: old.oid,
      selectedOid: old.oid,
    });
    first.resolve({ commits: [commit], tips: ['full-tip'], nextOffset: 1, hasMore: true });
    await locating;
    expect(store.getState()).toMatchObject({
      search: '',
      selectedOids: [old.oid],
      locatingOid: undefined,
      commits: [commit, old],
    });
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2],
    ).toMatchObject({ offset: 1, tips: ['full-tip'] });
  });
  it('debounces search and ignores a response already running before the input changed', async () => {
    await store.getState().selectRepository('a');
    vi.useFakeTimers();
    const old = deferred<{
        commits: Commit[];
        tips: string[];
        nextOffset: number;
        hasMore: boolean;
      }>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'history' && !payload.search ? old.promise : fallback(method, repoId, payload),
    );
    const pending = store.getState().loadHistory();
    bridge.rpc.mockClear();
    store.getState().setSearch('a');
    store.getState().setSearch('ab');
    store.getState().setSearch('abc');
    old.resolve({
      commits: [{ ...commit, oid: 'stale' }],
      tips: [],
      nextOffset: 1,
      hasMore: false,
    });
    await pending;
    expect(store.getState().commits).toEqual([]);
    expect(store.getState().historyLoading).toBe(true);
    await vi.advanceTimersByTimeAsync(199);
    expect(bridge.rpc).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'history')).toHaveLength(1);
    expect(bridge.rpc).toHaveBeenCalledWith(
      'history',
      'a',
      expect.objectContaining({ search: 'abc' }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    store.getState().setSearch('cancelled');
    await store.getState().selectRepository('b');
    bridge.rpc.mockClear();
    await vi.advanceTimersByTimeAsync(200);
    expect(bridge.rpc).not.toHaveBeenCalled();
  });
  it('bounds automatic deep locating while retaining loaded history and continuation', async () => {
    await store.getState().selectRepository('a');
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'history'
        ? {
            commits: [{ ...commit, oid: `page-${payload.offset}` }],
            tips: ['fixed'],
            nextOffset: payload.offset + 1,
            hasMore: true,
          }
        : fallback(method, repoId, payload),
    );
    bridge.rpc.mockClear();
    await store.getState().locateCommit('very-old');
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'history')).toHaveLength(20);
    expect(store.getState()).toMatchObject({
      hasMore: true,
      nextOffset: 20,
      locatingOid: undefined,
      selectedOid: 'very-old',
    });
    expect(store.getState().commits).toHaveLength(20);
    expect(store.getState().notice).toContain('Scroll to the bottom');
  });
  it('stops locating when a new search replaces the pending history request', async () => {
    await store.getState().selectRepository('a');
    const delayed = deferred<{
        commits: Commit[];
        tips: string[];
        nextOffset: number;
        hasMore: boolean;
      }>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'history' && !payload.search ? delayed.promise : fallback(method, repoId, payload),
    );
    const locating = store.getState().locateCommit('old');
    store.getState().setSearch('new');
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    delayed.resolve({
      commits: [{ ...commit, oid: 'stale' }],
      tips: ['old-tip'],
      nextOffset: 1,
      hasMore: true,
    });
    await locating;
    expect(store.getState()).toMatchObject({
      search: 'new',
      commits: [commit],
      locatingOid: undefined,
    });
    expect(
      bridge.rpc.mock.calls.filter(
        ([method, , payload]) => method === 'history' && payload.offset > 0,
      ),
    ).toHaveLength(0);
  });
  it('preserves independent drafts and view state across repository switches', async () => {
    await store.getState().selectRepository('a');
    store.getState().setDraft('Draft A');
    store.getState().setWorkingFilter('src/');
    store.setState({ tab: 'changes' });
    await store.getState().selectRepository('b');
    store.getState().setDraft('Draft B');
    store.getState().setWorkingFilter('docs/');
    await store.getState().selectRepository('a');
    expect(store.getState().drafts).toEqual({ a: 'Draft A', b: 'Draft B' });
    expect(store.getState().tab).toBe('changes');
    expect(store.getState().workingFilters).toEqual({ a: 'src/', b: 'docs/' });
    expect(bridge.save.mock.calls.at(-1)?.[0]).toMatchObject({
      repoId: 'a',
      drafts: { a: 'Draft A', b: 'Draft B' },
    });
  });
  it.each([false, true])(
    'clears only the submitted repository draft after Commit, preserving newer text (newer=%s)',
    async (newer) => {
      await store.getState().selectRepository('a');
      store.getState().setDraft('  submitted\n');
      const result = deferred<Snapshot>(),
        fallback = bridge.rpc.getMockImplementation()!;
      bridge.rpc.mockImplementation((method, ...args) =>
        method === 'action' ? result.promise : fallback(method, ...args),
      );
      const action = store.getState().execute({ type: 'commit', message: 'submitted' });
      await store.getState().selectRepository('b');
      store.getState().setDraft('Draft B');
      if (newer) store.setState({ drafts: { ...store.getState().drafts, a: 'new draft A' } });
      result.resolve({ ...snapshot(a), head: 'created' });
      expect(await action).toBe(true);
      expect(store.getState().drafts).toEqual({ a: newer ? 'new draft A' : '', b: 'Draft B' });
      expect(bridge.save.mock.calls.at(-1)?.[0].drafts).toEqual(store.getState().drafts);
    },
  );

  it('preserves the Commit draft when Git rejects the action', async () => {
    await store.getState().selectRepository('a');
    store.getState().setDraft('keep this draft');
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'action' ? Promise.reject(new Error('hook rejected')) : fallback(method, ...args),
    );
    expect(await store.getState().execute({ type: 'commit', message: 'keep this draft' })).toBe(
      false,
    );
    expect(store.getState().drafts.a).toBe('keep this draft');
  });

  it('keeps controls busy when host activity ends before the action response arrives', async () => {
    await store.getState().selectRepository('a');
    const pending = deferred<void>();
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'action' ? pending.promise : fallback(method, repoId, payload),
    );
    const operation = store.getState().execute({ type: 'fetch' });
    bridge.event?.({ type: 'activity', repoId: 'a', busy: false, label: 'fetch' });
    expect(store.getState().busy).toBe(true);
    pending.resolve();
    await operation;
    expect(store.getState().busy).toBe(false);
  });
  it('keeps the frozen Push destination and successful result after a refresh failure', async () => {
    await store.getState().selectRepository('a');
    const pushed = {
      kind: 'push' as const,
      outcome: 'success' as const,
      remote: 'publish',
      localBranch: 'topic',
      output: 'done',
      destinations: [
        {
          label: 'github.com/acme/repo',
          repository: {
            url: 'https://github.com/acme/repo',
            label: 'github.com/acme/repo',
            provider: 'github' as const,
          },
          refs: [
            {
              kind: 'branch' as const,
              name: 'release/x',
              status: 'published' as const,
              url: 'https://github.com/acme/repo/tree/release%2Fx',
            },
          ],
        },
      ],
    };
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'action'
        ? Promise.resolve({ result: pushed, refreshWarning: 'Snapshot unavailable' })
        : method === 'snapshot'
          ? Promise.reject(new Error('Snapshot unavailable'))
          : fallback(method, ...args),
    );
    expect(
      await store
        .getState()
        .execute({ type: 'push', remote: 'publish', branch: 'topic', remoteBranch: 'release/x' }),
    ).toBe(true);
    expect(store.getState().actionFeedback).toMatchObject({
      status: 'success',
      result: pushed,
      refreshWarning: 'Snapshot unavailable',
    });
    expect(store.getState().busy).toBe(false);
  });
  it('retains partial Push results while reporting failure', async () => {
    await store.getState().selectRepository('a');
    const pushed = {
      kind: 'push' as const,
      outcome: 'partial' as const,
      destinations: [
        {
          label: 'mirror',
          refs: [{ kind: 'branch' as const, name: 'topic', status: 'published' as const }],
        },
      ],
      error: 'other remote rejected',
      output: 'partial',
    };
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'action'
        ? Promise.reject(Object.assign(new Error('other remote rejected'), { pushResult: pushed }))
        : fallback(method, ...args),
    );
    expect(await store.getState().execute({ type: 'push', branch: 'topic' })).toBe(false);
    expect(store.getState().actionFeedback).toMatchObject({ status: 'error', result: pushed });
  });

  it('shows Push running with its target, then retains success until dismissed', async () => {
    await store.getState().selectRepository('a');
    const pending = deferred<void>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'action' ? pending.promise : fallback(method, repoId, payload),
    );
    const pushing = store
      .getState()
      .execute({ type: 'push', branch: 'main', remote: 'origin', remoteBranch: 'release' });
    expect(store.getState().actionFeedback).toMatchObject({
      status: 'running',
      target: 'main → origin/release',
    });
    bridge.event?.({ type: 'activity', repoId: 'a', busy: false, label: '' });
    expect(store.getState().actionFeedback?.status).toBe('running');
    store.getState().dismissFeedback();
    expect(store.getState().actionFeedback?.status).toBe('running');
    pending.resolve();
    await pushing;
    expect(store.getState().actionFeedback?.status).toBe('success');
    expect(store.getState().notice).toBe('push ✓');
    await store.getState().refresh({ background: true });
    expect(store.getState().actionFeedback?.status).toBe('success');
    store.getState().dismissFeedback();
    expect(store.getState()).toMatchObject({ actionFeedback: undefined, notice: undefined });
  });
  it('summarizes saved and untracked files after creating a Stash', async () => {
    await store.getState().selectRepository('a');
    const before = {
        ...snapshot(a),
        changes: [
          {
            path: 'notes.txt',
            indexStatus: '?',
            worktreeStatus: '?',
            conflict: false,
            untracked: true,
          },
        ],
      },
      after = {
        ...snapshot(a, 2),
        stashes: [{ selector: 'stash@{0}', oid: 'saved', subject: 'pause notes' }],
      },
      fallback = bridge.rpc.getMockImplementation()!;
    store.setState({ snapshot: before });
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'snapshot' ? Promise.resolve(after) : fallback(method, ...args),
    );
    expect(
      await store
        .getState()
        .execute({ type: 'stash.create', message: 'pause notes', includeUntracked: true }),
    ).toBe(true);
    expect(store.getState().actionFeedback).toMatchObject({
      status: 'success',
      result: { kind: 'stash', files: 1, untracked: 1, clean: true },
    });
  });
  it('counts only the unique selected files and included untracked files in Stash feedback', async () => {
    await store.getState().selectRepository('a');
    const tracked = {
        path: 'both.txt',
        indexStatus: 'M',
        worktreeStatus: 'M',
        conflict: false,
        untracked: false,
      },
      untracked = {
        path: 'notes.txt',
        indexStatus: '?',
        worktreeStatus: '?',
        conflict: false,
        untracked: true,
      },
      other = { ...tracked, path: 'other.txt' },
      fallback = bridge.rpc.getMockImplementation()!;
    for (const includeUntracked of [false, true]) {
      store.setState({ snapshot: { ...snapshot(a), changes: [tracked, untracked, other] } });
      bridge.rpc.mockImplementation((method, ...args) =>
        method === 'snapshot'
          ? Promise.resolve({
              ...snapshot(a, 2),
              changes: [other],
              stashes: [{ selector: 'stash@{0}', oid: 'saved', subject: 'selected' }],
            })
          : fallback(method, ...args),
      );
      expect(
        await store.getState().execute({
          type: 'stash.create',
          paths: ['both.txt', 'both.txt', 'notes.txt'],
          includeUntracked,
        }),
      ).toBe(true);
      expect(store.getState().actionFeedback?.result).toEqual({
        kind: 'stash',
        files: 2,
        untracked: 1,
        clean: false,
      });
    }
  });
  it('opens a whole-file Stash dialog for unique staged and unstaged selections only', async () => {
    const { menuFor } = await import('../webview/menus'),
      open = vi.fn(),
      noop = vi.fn(),
      api = {
        startCommit: noop,
        open,
        checkout: noop,
        openDiff: noop,
        editFile: noop,
        host: vi.fn().mockResolvedValue(undefined),
        addRepository: vi.fn().mockResolvedValue(undefined),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    store.setState({ snapshot: snapshot(a) });
    const staged = {
        path: 'both.txt',
        target: { kind: 'change' as const, path: 'both.txt', area: 'staged' as const },
      },
      unstaged = { ...staged, target: { ...staged.target, area: 'unstaged' as const } },
      untracked = {
        path: 'notes.txt',
        target: { kind: 'change' as const, path: 'notes.txt', area: 'unstaged' as const },
      };
    const item = menuFor(
      { kind: 'files', primary: staged, files: [staged, unstaged, untracked] },
      api,
    ).items.find((item) => item.label === 'Stash Selected Files…')!;
    expect(item.disabled).toBe(false);
    await item.run();
    expect(open).toHaveBeenCalledWith({ type: 'stash.create', paths: ['both.txt', 'notes.txt'] });
    store.setState({
      snapshot: { ...snapshot(a), operation: { ...snapshot(a).operation, conflicts: 1 } },
    });
    expect(
      menuFor({ kind: 'files', primary: staged, files: [staged] }, api).items.find(
        (item) => item.label === 'Stash Selected Files…',
      )?.disabled,
    ).toBe(true);
    const historical = {
      path: 'old.txt',
      target: { kind: 'commit' as const, path: 'old.txt', oid: commit.oid },
    };
    expect(
      menuFor({ kind: 'files', primary: historical, files: [historical] }, api).items.some(
        (item) => item.label === 'Stash Selected Files…',
      ),
    ).toBe(false);
  });

  it('captures the raw Tag identity in its deletion menu before a snapshot refresh', async () => {
    const { menuFor } = await import('../webview/menus'),
      open = vi.fn(),
      noop = vi.fn(),
      api = {
        startCommit: noop,
        open,
        checkout: noop,
        openDiff: noop,
        editFile: noop,
        host: vi.fn().mockResolvedValue(undefined),
        addRepository: vi.fn().mockResolvedValue(undefined),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    const tag = {
      kind: 'tag' as const,
      name: 'v1',
      fullName: 'refs/tags/v1',
      oid: 'a'.repeat(40),
      refOid: 'b'.repeat(40),
    };
    store.setState({ snapshot: { ...snapshot(a), refs: [tag] }, language: 'en' });
    const menu = menuFor({ kind: 'ref', ref: tag }, api).items.find(
      (item) => item.label === 'Delete Tag…',
    )!;
    const push = menuFor({ kind: 'ref', ref: tag }, api).items.find(
      (item) => item.label === 'Push Tag…',
    )!;
    push.run();
    expect(open).toHaveBeenCalledWith({
      type: 'tag.push',
      names: ['v1'],
      expectedOids: { v1: 'b'.repeat(40) },
    });
    store.setState({ snapshot: { ...snapshot(a, 2), refs: [{ ...tag, refOid: 'c'.repeat(40) }] } });
    await menu.run();
    expect(open).toHaveBeenCalledWith({
      type: 'tag.delete',
      target: 'v1',
      expectedOid: 'b'.repeat(40),
    });
    expect(
      menuFor({ kind: 'ref', ref: { ...tag, refOid: undefined } }, api).items.find(
        (item) => item.label === 'Delete Tag…',
      )?.disabled,
    ).toBe(true);
  });

  it('opens remote-only Tag deletion with the captured remote identity and destination', async () => {
    const { menuFor } = await import('../webview/menus'),
      open = vi.fn(),
      noop = vi.fn(),
      api = {
        startCommit: noop,
        open,
        checkout: noop,
        openDiff: noop,
        editFile: noop,
        host: vi.fn().mockResolvedValue(undefined),
        addRepository: vi.fn().mockResolvedValue(undefined),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    const remoteOid = 'b'.repeat(40),
      expectedDestination = 'd'.repeat(64);
    store.setState({
      snapshot: {
        ...snapshot(a),
        remotes: ['origin'],
        remoteDestinations: { origin: expectedDestination },
      },
      language: 'en',
    });
    const target = { kind: 'remote-tag' as const, name: 'v1', remote: 'origin', remoteOid };
    const deletion = menuFor(target, api).items.find(
      (item) => item.label === 'Delete Remote Tag…',
    )!;
    expect(deletion.disabled).toBe(false);
    await deletion.run();
    expect(open).toHaveBeenCalledWith({
      type: 'tag.delete',
      target: 'v1',
      deleteLocal: false,
      remote: 'origin',
      expectedRemoteOid: remoteOid,
      expectedDestination,
    });
    expect(
      menuFor({ ...target, separatePush: true }, api).items.find(
        (item) => item.label === 'Delete Remote Tag…',
      ),
    ).toMatchObject({
      disabled: true,
      reason: expect.stringContaining('matching read and push addresses'),
    });
  });

  it('retains failed action details and refreshes conflicts after failure', async () => {
    await store.getState().selectRepository('a');
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) => {
      if (method === 'action') return Promise.reject(new Error('CONFLICT: resolve a.txt'));
      if (method === 'snapshot')
        return Promise.resolve({
          ...snapshot(a, 2),
          operation: {
            kind: 'cherry-pick',
            conflicts: 1,
            canContinue: false,
            canAbort: true,
            canSkip: true,
          },
        });
      return fallback(method, repoId, payload);
    });
    expect(await store.getState().execute({ type: 'cherry-pick', commits: ['abc'] })).toBe(false);
    expect(store.getState().actionFeedback).toMatchObject({
      status: 'error',
      error: 'CONFLICT: resolve a.txt',
    });
    expect(store.getState().snapshot?.operation.conflicts).toBe(1);
    store.getState().dismissFeedback();
    expect(store.getState().error).toBeUndefined();
  });

  it.each([
    'untracked-path-exists',
    'restore-conflict',
    'restore-blocked',
    'state-changed',
  ] as const)(
    'retains structured Stash restore safety details after refresh: %s',
    async (reason) => {
      await store.getState().selectRepository('a');
      const fallback = bridge.rpc.getMockImplementation()!,
        details = {
          kind: 'stash-apply' as const,
          reason,
          paths: ['notes.txt'],
          selector: 'stash@{0}',
          stashOid: 'saved',
          stashRetained: true as const,
          workingTreeUnchanged: true as const,
        };
      bridge.rpc.mockImplementation((method, ...args) =>
        method === 'action'
          ? Promise.reject(
              Object.assign(new Error('Cannot restore because notes.txt already exists.'), {
                code: 'STASH_UNTRACKED_CONFLICT',
                details,
              }),
            )
          : fallback(method, ...args),
      );
      expect(
        await store
          .getState()
          .execute({ type: 'stash.apply', selector: 'stash@{0}', expectedOid: 'saved' }),
      ).toBe(false);
      expect(store.getState()).toMatchObject({
        stashApplyFailure: details,
        error: 'Cannot restore because notes.txt already exists.',
        checkoutFailure: undefined,
      });
      store.getState().dismissFeedback();
      expect(store.getState()).toMatchObject({ stashApplyFailure: undefined, error: undefined });
      store.setState({ stashApplyFailure: details });
      await store.getState().selectRepository('b');
      expect(store.getState().stashApplyFailure).toBeUndefined();
    },
  );

  it('isolates operation feedback by repository and completes it after returning', async () => {
    await store.getState().selectRepository('a');
    const pending = deferred<void>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'action' ? pending.promise : fallback(method, repoId, payload),
    );
    const operation = store.getState().execute({ type: 'push', remote: 'origin' });
    await store.getState().selectRepository('b');
    expect(store.getState().actionFeedback).toBeUndefined();
    await store.getState().selectRepository('a');
    expect(store.getState().actionFeedback?.status).toBe('running');
    pending.resolve();
    await operation;
    expect(store.getState().actionFeedback?.status).toBe('success');
    expect(store.getState().busy).toBe(false);
  });

  it('keeps historical details, file and Merge Parent when working files or refs change', async () => {
    const merge = { ...commit, parents: ['first', 'second'] },
      fallback = bridge.rpc.getMockImplementation()!;
    let head = commit.oid;
    bridge.rpc.mockImplementation((method, repoId, payload) => {
      if (method === 'snapshot')
        return Promise.resolve({
          ...snapshot(a, 2),
          head,
          refs: [{ name: 'main', fullName: 'refs/heads/main', kind: 'local', oid: head }],
        });
      if (method === 'details')
        return Promise.resolve({
          commit: merge,
          body: 'Merge',
          parent: payload.parent ?? 'first',
          files: [
            { path: 'a.txt', status: 'M' },
            { path: 'b.txt', status: 'M' },
          ],
        });
      return fallback(method, repoId, payload);
    });
    await store.getState().selectRepository('a');
    await store.getState().selectCommit(commit.oid, 'second');
    store
      .getState()
      .selectFile({ kind: 'commit', oid: commit.oid, parent: 'second', path: 'b.txt' });
    const details = store.getState().details,
      target = store.getState().diffTarget;
    bridge.rpc.mockClear();
    await store.getState().refresh({ background: true, changes: { paths: ['unrelated.txt'] } });
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual(['snapshot']);
    head = 'new-head';
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual([
      'snapshot',
      'snapshot',
      'history',
    ]);
    expect(store.getState().details).toBe(details);
    expect(store.getState().diffTarget).toBe(target);
    expect(store.getState().detailsLoading).toBe(false);
    expect(store.getState().selectedParent).toBe('second');
    await store.getState().refresh();
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'details')).toHaveLength(0);
    expect(bridge.save.mock.calls.at(-1)?.[0].views.a.selectedParent).toBe('second');
  });

  it('opens Working Tree after switching repositories and preserves the Merge Parent for explicit reselection', async () => {
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'details'
        ? Promise.resolve({
            commit: { ...commit, parents: ['first', 'second'] },
            body: 'Merge',
            files: [],
            parent: payload.parent ?? 'first',
          })
        : fallback(method, repoId, payload),
    );
    await store.getState().selectRepository('a');
    await store.getState().selectCommit(commit.oid, 'second');
    await store.getState().selectRepository('b');
    bridge.rpc.mockClear();
    await store.getState().selectRepository('a');
    expect(store.getState()).toMatchObject({
      tab: 'changes',
      selectedOids: [],
      selectedOid: commit.oid,
      selectedParent: 'second',
      details: undefined,
    });
    expect(bridge.rpc.mock.calls.some(([method]) => method === 'details')).toBe(false);
    await store.getState().selectCommit(commit.oid);
    expect(bridge.rpc.mock.calls.find(([method]) => method === 'details')?.[2]).toMatchObject({
      parent: 'second',
    });
  });

  it('does not restart details that are still loading during an automatic refresh', async () => {
    const pending = deferred<unknown>(),
      fallback = bridge.rpc.getMockImplementation()!;
    await store.getState().selectRepository('a');
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'details' ? pending.promise : fallback(method, repoId, payload),
    );
    const selecting = store.getState().selectCommit('different');
    bridge.rpc.mockClear();
    await store.getState().refresh();
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'details')).toHaveLength(0);
    pending.resolve({ commit: { ...commit, oid: 'different' }, body: 'body', files: [] });
    await selecting;
    expect(store.getState().selectedOid).toBe('different');
    expect(store.getState().details?.commit.oid).toBe('different');
  });

  async function workingFixture() {
    const fallback = bridge.rpc.getMockImplementation()!;
    const current: Snapshot = {
      ...snapshot(a),
      changes: [
        { path: 'a.txt', indexStatus: 'M', worktreeStatus: 'M', conflict: false, untracked: false },
        { path: 'b.txt', indexStatus: ' ', worktreeStatus: 'M', conflict: false, untracked: false },
      ],
    };
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'snapshot'
        ? Promise.resolve(structuredClone(current))
        : fallback(method, repoId, payload),
    );
    await store.getState().selectRepository('a');
    store.getState().selectWorking();
    bridge.rpc.mockClear();
    return current;
  }

  it('uses the action snapshot without reading the same worktree again', async () => {
    const current = await workingFixture(),
      fallback = bridge.rpc.getMockImplementation()!;
    current.changes[0].indexStatus = 'A';
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'action' ? Promise.resolve(structuredClone(current)) : fallback(method, ...args),
    );
    expect(await store.getState().execute({ type: 'stage', paths: ['a.txt'] })).toBe(true);
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual(['action']);
    expect(store.getState().snapshot?.changes[0].indexStatus).toBe('A');
  });

  it.each([false, true])(
    'binds Commit feedback and its detail target to the action result across overlapping refreshes (amend=%s)',
    async (amend) => {
      await store.getState().selectRepository('a');
      const file = {
        path: 'notes.txt',
        indexStatus: 'M',
        worktreeStatus: 'M',
        conflict: false,
        untracked: false,
      };
      store.setState({ snapshot: { ...snapshot(a), changes: [file] } });
      const returned = {
        ...snapshot(a, 2),
        head: 'committed',
        changes: [{ ...file, indexStatus: ' ' }],
      };
      const later = {
        ...snapshot(a, 3),
        head: 'later-head',
        changes: [file, { ...file, path: 'later.txt' }],
      };
      const history = deferred<HistoryPage>(),
        fallback = bridge.rpc.getMockImplementation()!;
      bridge.rpc.mockImplementation((method, ...args) =>
        method === 'action'
          ? Promise.resolve(returned)
          : method === 'history'
            ? history.promise
            : method === 'snapshot'
              ? Promise.resolve(later)
              : fallback(method, ...args),
      );
      const operation = store.getState().execute({ type: 'commit', message: 'review', amend });
      await vi.waitFor(() => expect(store.getState().snapshot?.head).toBe('committed'));
      const background = store.getState().refresh({ background: true });
      await vi.waitFor(() => expect(store.getState().snapshot?.head).toBe('later-head'));
      history.resolve({ commits: [], tips: [], nextOffset: 0, hasMore: false });
      await Promise.all([operation, background]);
      const result = store.getState().actionFeedback?.result;
      expect(result).toEqual({
        kind: 'commit',
        oid: 'committed',
        files: amend ? undefined : 1,
        remaining: 1,
        amended: amend,
      });
      if (result?.kind !== 'commit') throw new Error('Missing Commit result');
      await store.getState().selectCommit(result.oid);
      expect(bridge.rpc.mock.calls.at(-1)).toMatchObject(['details', 'a', { oid: 'committed' }]);
    },
  );

  it('preserves a successful Commit result when history refresh fails or the user switches repositories', async () => {
    await store.getState().selectRepository('a');
    const pending = deferred<Snapshot>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'action' ? pending.promise : fallback(method, ...args),
    );
    const operation = store.getState().execute({ type: 'commit', message: 'review' });
    await store.getState().selectRepository('b');
    pending.resolve({ ...snapshot(a, 2), head: 'committed' });
    expect(await operation).toBe(true);
    expect(store.getState().actionFeedback).toBeUndefined();
    await store.getState().selectRepository('a');
    expect(store.getState().actionFeedback?.result).toMatchObject({
      oid: 'committed',
      remaining: 0,
    });
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'action'
        ? Promise.resolve({ ...snapshot(a, 3), head: 'next-commit' })
        : method === 'history'
          ? Promise.reject(new Error('History unavailable'))
          : fallback(method, ...args),
    );
    expect(await store.getState().execute({ type: 'commit', message: 'next' })).toBe(true);
    expect(store.getState()).toMatchObject({
      actionFeedback: { status: 'success', result: { oid: 'next-commit', remaining: 0 } },
      error: 'History unavailable',
    });
  });

  it('keeps stable region data and skips history after a working-tree action', async () => {
    const current = await workingFixture(),
      before = store.getState();
    current.changes[0].indexStatus = 'A';
    expect(await store.getState().execute({ type: 'stage', paths: ['a.txt'] })).toBe(true);
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual(['action', 'snapshot']);
    const after = store.getState();
    expect(after.snapshot?.changes).not.toBe(before.snapshot?.changes);
    expect(after.snapshot?.refs).toBe(before.snapshot?.refs);
    expect(after.snapshot?.stashes).toBe(before.snapshot?.stashes);
    expect(after.repositoryStatuses).toBe(before.repositoryStatuses);
    expect(after.checkedRefs).toBe(before.checkedRefs);
    expect(after.selectedOids).toBe(before.selectedOids);
    expect(after.commits).toBe(before.commits);
  });

  it('refreshes pushed markers when an unchecked remote moves and the HEAD node when HEAD changes', async () => {
    const current = await workingFixture();
    current.refs.push({
      kind: 'remote',
      name: 'origin/main',
      fullName: 'refs/remotes/origin/main',
      oid: 'remote-tip',
    });
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    bridge.rpc.mockClear();
    current.refs[0].oid = 'pushed-tip';
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual(['snapshot', 'history']);
    bridge.rpc.mockClear();
    current.head = 'detached-tip';
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual(['snapshot', 'history']);
  });

  it('updates the selected working file even when its dirty status stays unchanged', async () => {
    await workingFixture();
    const revision = store.getState().diffRevision,
      target = store.getState().diffTarget;
    await store.getState().refresh({ background: true, changes: { paths: ['b.txt'] } });
    expect(store.getState().diffRevision).toBe(revision);
    expect(store.getState().diffTarget).toBe(target);
    await store.getState().refresh({ background: true, changes: { paths: ['a.txt'] } });
    expect(store.getState().diffRevision).toBe(revision + 1);
    expect(store.getState().diffTarget).toBe(target);
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual(['snapshot', 'snapshot']);
  });

  it('refreshes revision comparisons on file events and manual refresh while retaining the historical selection', async () => {
    await store.getState().selectRepository('a');
    await store.getState().selectCommit(commit.oid);
    const target = { kind: 'revision' as const, revision: 'a'.repeat(40), path: 'historical.txt' };
    store.getState().selectFile(target, false);
    store.getState().setDetailFileMode('tree');
    const before = store.getState(),
      revision = before.diffRevision;
    await store.getState().refresh({ background: true, changes: { paths: ['other.txt'] } });
    expect(store.getState().diffRevision).toBe(revision);
    await store.getState().refresh({ background: true, changes: { paths: ['historical.txt'] } });
    expect(store.getState().diffRevision).toBe(revision + 1);
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(store.getState().diffRevision).toBe(revision + 1);
    await store.getState().refresh();
    expect(store.getState().diffRevision).toBe(revision + 2);
    expect(store.getState()).toMatchObject({
      tab: 'history',
      detailFileMode: 'tree',
      selectedOid: commit.oid,
    });
    expect(store.getState().diffTarget).toBe(target);
    expect(store.getState().details).toBe(before.details);
  });

  it('keeps a resumed tab usable and preserves history, selection and Diff when only the snapshot version changes', async () => {
    const current = await workingFixture();
    store.getState().setHistoryScroll(640);
    store.getState().setDraft('keep draft');
    const before = store.getState(),
      pending = deferred<Snapshot>();
    bridge.rpc.mockImplementation((method: string) =>
      method === 'snapshot' ? pending.promise : undefined,
    );
    const checking = store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(store.getState()).toMatchObject({
      loading: false,
      historyLoading: false,
      historyScrollTop: 640,
    });
    expect(store.getState().snapshot).toBe(before.snapshot);
    pending.resolve({ ...current, version: current.version + 1 });
    await checking;
    const after = store.getState();
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual(['snapshot']);
    expect(after.commits).toBe(before.commits);
    expect(after.details).toBe(before.details);
    expect(after.diffTarget).toBe(before.diffTarget);
    expect(after.diffRevision).toBe(before.diffRevision);
    expect(after.selectedOid).toBe(before.selectedOid);
    expect(after.selectedFile).toBe(before.selectedFile);
    expect(after.historyScrollTop).toBe(640);
    expect(after.drafts.a).toBe('keep draft');
  });

  it('preserves Staged selection and ignores working-file edits until Index or HEAD changes', async () => {
    const current = await workingFixture();
    store.getState().selectFile({ kind: 'change', path: 'a.txt', area: 'staged' });
    const revision = store.getState().diffRevision;
    await store.getState().refresh({ background: true, changes: { paths: ['a.txt'] } });
    expect(store.getState().diffTarget).toMatchObject({ area: 'staged' });
    expect(store.getState().diffRevision).toBe(revision);
    await store.getState().refresh({ background: true, changes: { paths: [], index: true } });
    expect(store.getState().diffRevision).toBe(revision + 1);
    current.head = 'different';
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(store.getState().diffRevision).toBe(revision + 2);
    expect(store.getState().diffTarget).toMatchObject({ area: 'staged' });
  });

  it('updates poll-detected changes and falls back when the selected comparison disappears', async () => {
    const current = await workingFixture();
    store.getState().selectFile({ kind: 'change', path: 'a.txt', area: 'staged' });
    current.changes[0].indexStatus = ' ';
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(store.getState().diffTarget).toMatchObject({ path: 'a.txt', area: 'unstaged' });
    current.changes.splice(0, 1);
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(store.getState().diffTarget).toMatchObject({ path: 'b.txt' });
    current.changes = [];
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(store.getState().diffTarget).toBeUndefined();
    expect(store.getState().selectedFile).toBeUndefined();
    store.setState({ selectedFile: 'removed-session-file.txt' });
    await store.getState().refresh({ background: true, changes: { paths: [] } });
    expect(store.getState().selectedFile).toBeUndefined();
  });

  it('merges file invalidation across overlapping snapshot requests', async () => {
    await workingFixture();
    const pending = deferred<Snapshot>(),
      fallback = bridge.rpc.getMockImplementation()!;
    let first = true;
    bridge.rpc.mockImplementation((method, repoId, payload) => {
      if (method === 'snapshot' && first) {
        first = false;
        return pending.promise;
      }
      return fallback(method, repoId, payload);
    });
    const revision = store.getState().diffRevision;
    const old = store.getState().refresh({ background: true, changes: { paths: ['a.txt'] } });
    await store.getState().refresh({ background: true, changes: { paths: ['b.txt'] } });
    pending.resolve(snapshot(a));
    await old;
    expect(store.getState().diffRevision).toBe(revision + 1);
  });

  it('merges debounced file events without losing the selected file or unknown changes', async () => {
    await workingFixture();
    vi.useFakeTimers();
    const revision = store.getState().diffRevision;
    bridge.event?.({ type: 'changed', repoId: 'a', changes: { paths: ['a.txt'] } });
    bridge.event?.({ type: 'changed', repoId: 'a', changes: { paths: ['b.txt'] } });
    await vi.advanceTimersByTimeAsync(160);
    expect(bridge.rpc.mock.calls.map(([method]) => method)).toEqual(['snapshot']);
    expect(store.getState().diffRevision).toBe(revision + 1);
    bridge.event?.({ type: 'changed', repoId: 'a' });
    bridge.event?.({ type: 'changed', repoId: 'a', changes: { paths: ['b.txt'] } });
    await vi.advanceTimersByTimeAsync(160);
    expect(store.getState().diffRevision).toBe(revision + 2);
  });

  it('does not apply a debounced repository event to a newly selected repository', async () => {
    await store.getState().selectRepository('a');
    vi.useFakeTimers();
    bridge.event?.({ type: 'changed', repoId: 'a', changes: { paths: ['a.txt'] } });
    await store.getState().selectRepository('b');
    bridge.rpc.mockClear();
    await vi.advanceTimersByTimeAsync(160);
    expect(bridge.rpc).not.toHaveBeenCalled();
  });
});

it('keeps shortcut previews out of recovery saves, rolls back on Cancel and persists Apply', async () => {
  const overrides = {
    fetch: [{ key: 'f', modifiers: ['primary' as const, 'shift' as const] }],
    push: [],
  };
  store.setState({ drafts: { a: 'keep draft' } });
  store.getState().beginSettings();
  store.getState().previewSettings({ shortcutOverrides: overrides });
  expect(store.getState().shortcutOverrides).toEqual(overrides);
  expect(bridge.save.mock.calls.at(-1)?.[0].shortcutOverrides).toEqual({});
  store.getState().finishSettings(false);
  expect(store.getState().shortcutOverrides).toEqual({});
  store.getState().beginSettings();
  store.getState().previewSettings({ shortcutOverrides: overrides });
  bridge.rpc.mockImplementation(async (method, _repo, payload) =>
    method === 'saveInterfaceSettings' ? payload : undefined,
  );
  await store.getState().finishSettings(true);
  expect(bridge.save.mock.calls.at(-1)?.[0]).toMatchObject({
    shortcutOverrides: overrides,
    drafts: { a: 'keep draft' },
  });
});

it('synchronizes applied user settings while keeping a local preview and cancelling to the latest shared baseline', async () => {
  store.setState({ drafts: { a: 'keep' } });
  store.getState().beginSettings();
  store.getState().previewSettings({ appearance: { theme: 'paper' } });
  bridge.event?.({
    type: 'interfaceSettingsChanged',
    settings: {
      language: 'zh-CN',
      font: 15,
      appearance: { theme: 'forest', palette: 'vivid', codeFont: 16 },
    },
  });
  expect(store.getState()).toMatchObject({
    language: 'zh-CN',
    layout: { font: 15 },
    appearance: { theme: 'paper', codeFont: 16 },
    drafts: { a: 'keep' },
  });
  await store.getState().finishSettings(false);
  expect(store.getState().appearance.theme).toBe('forest');
  expect(store.getState().drafts.a).toBe('keep');
  store.getState().beginSettings();
  store
    .getState()
    .previewSettings({ appearance: { ...store.getState().appearance, theme: 'paper' } });
  bridge.rpc.mockRejectedValue(new Error('user settings unavailable'));
  await expect(store.getState().finishSettings(true)).rejects.toThrow('user settings unavailable');
  expect(store.getState().settingsBaseline?.appearance.theme).toBe('forest');
  expect(bridge.save.mock.calls.at(-1)?.[0].appearance.theme).toBe('forest');
});

describe('Tag remote queries', () => {
  const tagSnapshot = () => ({
    ...snapshot(a),
    remotes: ['origin', 'upstream'],
    remoteReadDestinations: { origin: 'read-origin', upstream: 'read-upstream' },
    remoteDestinations: { origin: 'push-origin', upstream: 'push-upstream' },
  });
  it('restores each repository selection without overwriting the repository being left', async () => {
    await store.getState().selectRepository('a');
    store.setState({ tagRemote: 'upstream' });
    await store.getState().selectRepository('b');
    store.setState({ tagRemote: 'origin' });
    await store.getState().selectRepository('a');
    expect(store.getState().tagRemote).toBe('upstream');
    await store.getState().selectRepository('b');
    expect(store.getState().tagRemote).toBe('origin');
  });
  it('reuses the last successful query regardless of age and retains it when a forced check fails', async () => {
    await store.getState().selectRepository('a');
    store.setState({ snapshot: tagSnapshot() });
    const result = {
      remote: 'origin',
      destination: 'read-origin',
      refs: { 'refs/tags/v1': 'abc' },
      separatePush: false,
      checkedAt: 0,
    };
    bridge.rpc.mockResolvedValue(result);
    await store.getState().loadTagStatuses();
    await store.getState().loadTagStatuses();
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'remoteTags')).toHaveLength(1);
    bridge.rpc.mockRejectedValue(new Error('offline'));
    await store.getState().loadTagStatuses(true);
    const query = Object.values(store.getState().tagQueries)[0];
    expect(query).toMatchObject({ result, error: 'offline', loading: false });
    expect(store.getState().error).toBeUndefined();
  });

  it('ignores an obsolete remote response and remembers the chosen comparison remote', async () => {
    await store.getState().selectRepository('a');
    store.setState({ snapshot: tagSnapshot() });
    const old = deferred<unknown>();
    bridge.rpc.mockImplementation((method, _repoId, payload) =>
      method === 'remoteTags' && payload.remote === 'origin'
        ? old.promise
        : Promise.resolve({
            remote: 'upstream',
            destination: 'read-upstream',
            refs: {},
            separatePush: false,
            checkedAt: Date.now(),
          }),
    );
    const pending = store.getState().loadTagStatuses();
    store.getState().setTagRemote('upstream');
    await vi.waitFor(() =>
      expect(
        Object.values(store.getState().tagQueries).some(
          (query) => query.result?.remote === 'upstream',
        ),
      ).toBe(true),
    );
    old.resolve({
      remote: 'origin',
      destination: 'read-origin',
      refs: {},
      separatePush: false,
      checkedAt: Date.now(),
    });
    await pending;
    expect(
      Object.values(store.getState().tagQueries).some((query) => query.result?.remote === 'origin'),
    ).toBe(false);
    expect(Object.values(store.getState().tagQueries).every((query) => !query.loading)).toBe(true);
    expect(bridge.save.mock.calls.at(-1)?.[0].views.a.tagRemote).toBe('upstream');
  });

  it('cannot apply a result after the read address changes or the repository is switched', async () => {
    await store.getState().selectRepository('a');
    store.setState({ snapshot: tagSnapshot() });
    const old = deferred<unknown>();
    bridge.rpc.mockReturnValueOnce(old.promise);
    const pending = store.getState().loadTagStatuses();
    store.setState({
      snapshot: {
        ...tagSnapshot(),
        remoteReadDestinations: { origin: 'new-address', upstream: 'read-upstream' },
      },
    });
    old.resolve({
      remote: 'origin',
      destination: 'read-origin',
      refs: {},
      separatePush: false,
      checkedAt: Date.now(),
    });
    await pending;
    expect(Object.values(store.getState().tagQueries).some((query) => query.result)).toBe(false);
    const next = deferred<unknown>();
    bridge.rpc.mockReturnValueOnce(next.promise);
    const request = store.getState().loadTagStatuses();
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, ...args) =>
      method === 'snapshot' ? Promise.resolve(snapshot(b)) : fallback(method, repoId, ...args),
    );
    await store.getState().selectRepository('b');
    next.resolve({
      remote: 'origin',
      destination: 'new-address',
      refs: {},
      separatePush: false,
      checkedAt: Date.now(),
    });
    await request;
    expect(store.getState().repoId).toBe('b');
    expect(Object.values(store.getState().tagQueries).some((query) => query.result)).toBe(false);
  });
});

describe('advanced history search', () => {
  it('cancels replaced and explicitly cancelled queries, rejects stale responses and blocks cross-filter append', async () => {
    await store.getState().selectRepository('a');
    const old = deferred<HistoryPage>(),
      next = deferred<HistoryPage>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'history'
        ? payload.filters?.author === 'old'
          ? old.promise
          : next.promise
        : fallback(method, repoId, payload),
    );
    store.getState().setHistoryFilters({ author: 'old' });
    const signal = bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)![3]
      .signal as AbortSignal;
    store.getState().setHistoryFilters({ author: 'new', code: 'literal[0]' });
    expect(signal.aborted).toBe(true);
    expect(store.getState().commits).toEqual([]);
    old.resolve({
      commits: [{ ...commit, oid: 'stale' }],
      tips: ['old-tip'],
      nextOffset: 1,
      hasMore: true,
    });
    await old.promise;
    expect(store.getState().commits).toEqual([]);
    const currentSignal = bridge.rpc.mock.calls
      .filter(([method]) => method === 'history')
      .at(-1)![3].signal as AbortSignal;
    store.getState().cancelHistory();
    expect(currentSignal.aborted).toBe(true);
    next.resolve({ commits: [commit], tips: ['new-tip'], nextOffset: 1, hasMore: true });
    await next.promise;
    expect(store.getState()).toMatchObject({
      historyLoading: false,
      commits: [],
      historyFilters: { author: 'new' },
    });
    const reads = bridge.rpc.mock.calls.filter(([method]) => method === 'history').length;
    await store.getState().loadHistory(true);
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'history')).toHaveLength(reads);
    bridge.rpc.mockImplementation(fallback);
    await store.getState().loadHistory();
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2].filters,
    ).toEqual({ author: 'new', code: 'literal[0]' });
    expect(store.getState().displayedHistory?.historyFilters?.author).toBe('new');
  });

  it('persists conditions, restores them across repositories and Back, then clears them for full-history locating', async () => {
    const filters = { author: 'Alice', committerAfter: '2024-01-01', path: 'src' };
    vi.stubGlobal('window', {
      __ALWAYGIT_SESSION__: {
        version: 2,
        views: { a: { tab: 'history', search: 'message', historyFilters: filters } },
      },
    });
    vi.resetModules();
    store = (await import('../webview/store')).useWorkbench;
    await store.getState().selectRepository('a', { restoreView: true });
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2],
    ).toMatchObject({ search: 'message', filters });
    await store.getState().selectRepository('b');
    expect(store.getState().historyFilters).toBeUndefined();
    await store.getState().selectRepository('a');
    expect(store.getState().historyFilters).toEqual(filters);
    expect(bridge.save.mock.calls.at(-1)?.[0].views.a.historyFilters).toEqual(filters);
    store.getState().setHistoryFilters({ code: 'replacement' });
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    store.getState().backHistory();
    expect(store.getState().historyFilters).toEqual(filters);
    await store.getState().locateCommit(commit.oid);
    expect(store.getState().historyFilters).toBeUndefined();
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2],
    ).not.toHaveProperty('filters');
  });
});

describe('file history navigation', () => {
  it('opens the right-clicked file, binds its revision and auto-selects its historical Diff', async () => {
    await store.getState().selectRepository('a');
    const fallback = bridge.rpc.getMockImplementation()!,
      parent = 'actual-parent';
    const matching = {
      ...commit,
      oid: 'file-edit',
      parents: [parent],
      fileHistory: { paths: ['old-name.txt'], graphParents: ['file-root'], parent },
    };
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'history'
        ? {
            commits: [matching],
            filePaths: ['current.txt'],
            tips: ['fixed-tip'],
            nextOffset: 1,
            hasMore: false,
          }
        : method === 'details'
          ? {
              commit: matching,
              parent,
              body: '',
              files: [
                { path: 'unrelated.txt', status: 'M' },
                { path: 'old-name.txt', status: 'M' },
              ],
            }
          : fallback(method, repoId, payload),
    );
    store.getState().setHistoryScroll(420);
    store.setState({
      search: 'prior search',
      displayedHistory: { refs: ['HEAD'], search: 'prior search' },
    });
    const { menuFor } = await import('../webview/menus');
    const noop = vi.fn(),
      api = {
        startCommit: noop,
        open: noop,
        checkout: noop,
        openDiff: noop,
        editFile: noop,
        host: vi.fn(),
        addRepository: vi.fn(),
        removeRepositories: noop,
        fetchRepositories: noop,
      };
    const primary = {
      path: 'current.txt',
      target: { kind: 'commit' as const, oid: 'origin-commit', path: 'current.txt' },
    };
    const entry = menuFor({ kind: 'files', primary, files: [primary] }, api).items.find(
      (item) => item.label === 'Show File History',
    )!;
    expect(entry).toBeDefined();
    entry.run();
    await vi.waitFor(() =>
      expect(store.getState().diffTarget).toMatchObject({
        oid: matching.oid,
        parent,
        path: 'old-name.txt',
      }),
    );
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2],
    ).toMatchObject({ tips: ['HEAD'], file: { path: 'current.txt', revision: 'origin-commit' } });
    expect(store.getState()).toMatchObject({
      search: '',
      fileHistory: { path: 'current.txt', revision: 'origin-commit' },
      historyFilePaths: ['current.txt'],
    });
    store.getState().backHistory();
    expect(store.getState()).toMatchObject({
      fileHistory: undefined,
      search: 'prior search',
      historyRestoreTop: 420,
    });
    expect(
      menuFor(
        {
          kind: 'files',
          primary,
          files: [primary, { path: 'other.txt', target: { ...primary.target, path: 'other.txt' } }],
        },
        api,
      ).items.some((item) => item.label === 'Show File History'),
    ).toBe(false);
  });

  it('cancels stale file reads, blocks cross-file pagination after failure and retains the successful displayed scope', async () => {
    await store.getState().selectRepository('a');
    const old = deferred<HistoryPage>(),
      next = deferred<HistoryPage>(),
      fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, repoId, payload) =>
      method === 'history'
        ? payload.file?.path === 'old.txt'
          ? old.promise
          : next.promise
        : fallback(method, repoId, payload),
    );
    store.getState().showFileHistory({ kind: 'change', area: 'unstaged', path: 'old.txt' });
    const signal = bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)![3]
      .signal as AbortSignal;
    store.getState().showFileHistory({ kind: 'change', area: 'unstaged', path: 'new.txt' });
    expect(signal.aborted).toBe(true);
    next.resolve({
      commits: [commit],
      tips: ['pinned'],
      nextOffset: 1,
      hasMore: true,
      filePaths: ['new.txt'],
    });
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    old.resolve({
      commits: [{ ...commit, oid: 'stale' }],
      tips: ['old-tip'],
      nextOffset: 1,
      hasMore: false,
    });
    await old.promise;
    expect(store.getState()).toMatchObject({
      commits: [commit],
      displayedHistory: { fileHistory: { path: 'new.txt' } },
    });
    bridge.rpc.mockImplementation((method, ...args) =>
      method === 'history' ? Promise.reject(new Error('read failed')) : fallback(method, ...args),
    );
    store.getState().showFileHistory({ kind: 'change', area: 'unstaged', path: 'broken.txt' });
    await vi.waitFor(() => expect(store.getState().historyError).toBe('read failed'));
    const reads = bridge.rpc.mock.calls.filter(([method]) => method === 'history').length;
    await store.getState().loadHistory(true);
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'history')).toHaveLength(reads);
    expect(store.getState().displayedHistory?.fileHistory?.path).toBe('new.txt');
    expect(store.getState().commits).toEqual([commit]);
  });

  it('restores file scope across repositories and saved sessions, and leaves it when locating in full history', async () => {
    vi.stubGlobal('window', {
      __ALWAYGIT_SESSION__: {
        version: 2,
        repoId: 'a',
        views: {
          a: {
            tab: 'history',
            search: '',
            fileHistory: { path: 'renamed.txt', anchorPath: 'old.txt', revision: 'saved-head' },
          },
        },
      },
    });
    vi.resetModules();
    store = (await import('../webview/store')).useWorkbench;
    await store.getState().selectRepository('a', { restoreView: true });
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2].file,
    ).toEqual({ path: 'renamed.txt', anchorPath: 'old.txt', revision: 'saved-head' });
    await store.getState().selectRepository('b');
    expect(store.getState().fileHistory).toBeUndefined();
    await store.getState().selectRepository('a');
    expect(store.getState().fileHistory?.path).toBe('renamed.txt');
    expect(bridge.save.mock.calls.at(-1)?.[0].views.a.fileHistory?.path).toBe('renamed.txt');
    await store.getState().locateCommit(commit.oid);
    expect(store.getState().fileHistory).toBeUndefined();
    expect(
      bridge.rpc.mock.calls.filter(([method]) => method === 'history').at(-1)?.[2],
    ).not.toHaveProperty('file');
  });

  it('selects only the tracked current pathname and its uncommitted rename in Working Tree', async () => {
    const { fileHistoryChanges } = await import('../webview/refresh');
    const changes = [
      {
        path: 'renamed.txt',
        originalPath: 'current.txt',
        indexStatus: 'R',
        worktreeStatus: ' ',
        conflict: false,
        untracked: false,
      },
      { path: 'old.txt', indexStatus: 'M', worktreeStatus: ' ', conflict: false, untracked: false },
    ];
    expect(
      fileHistoryChanges({ changes }, { path: 'old.txt', revision: 'past' }, ['current.txt']),
    ).toEqual([changes[0]]);
    expect(fileHistoryChanges({ changes }, { path: 'old.txt', anchorPath: 'old.txt' }, [])).toEqual(
      [changes[1]],
    );
    await store.getState().selectRepository('a');
    store.setState({
      snapshot: { ...snapshot(a), changes },
      fileHistory: { path: 'old.txt', revision: 'past' },
      displayedHistory: {
        refs: ['HEAD'],
        search: '',
        fileHistory: { path: 'old.txt', revision: 'past' },
      },
      historyFilePaths: ['current.txt'],
    });
    store.getState().selectWorking();
    expect(store.getState().diffTarget).toMatchObject({ path: 'renamed.txt', area: 'staged' });
  });
});

describe('repository batch Fetch', () => {
  it.each([1, 4, 8])(
    'uses %i concurrent requests and refreshes only affected worktrees',
    async (concurrency) => {
      const { fetchRepositories } = await import('../webview/repositoryFetch');
      const repositories = Array.from({ length: 9 }, (_, i) => ({
        ...a,
        id: `repo-${i}`,
        commonDir: `/repo-${i}/.git`,
      }));
      const linked = { ...repositories[0], id: 'linked', root: '/linked' };
      const previous = { repositoryId: b.id, branch: 'main', ahead: 3, unpushed: 3 };
      store.setState({
        repositories: [...repositories, linked, b],
        repoId: b.id,
        repositoryStatuses: { [b.id]: previous },
        operationSettings: {
          ...store.getState().operationSettings,
          batchFetchConcurrency: concurrency,
        },
      });
      const pending = deferred<void>();
      bridge.rpc.mockImplementation((method) =>
        method === 'action' ? pending.promise : Promise.resolve([]),
      );
      const run = fetchRepositories(repositories);
      expect(bridge.rpc.mock.calls.filter(([method]) => method === 'action')).toHaveLength(
        concurrency,
      );
      pending.resolve();
      await run;
      const actions = bridge.rpc.mock.calls.filter(([method]) => method === 'action');
      expect(actions).toHaveLength(9);
      expect(actions.every(([, , payload]) => payload.deferRefresh === true)).toBe(true);
      expect(bridge.rpc).toHaveBeenCalledWith('repositoryStatuses', undefined, {
        repositoryIds: [...repositories.map((repo) => repo.id), linked.id],
      });
      expect(bridge.rpc.mock.calls.some(([method]) => method === 'snapshot')).toBe(false);
      expect(store.getState().repositoryStatuses[b.id]).toEqual(previous);
    },
  );
  it('fetches collection membership including hidden worktrees once and disables empty collections', async () => {
    const { menuFor } = await import('../webview/menus');
    const selected = vi.fn();
    const api = { fetchRepositories: selected } as unknown as Parameters<typeof menuFor>[1];
    const linked = { ...a, id: 'linked', root: '/linked', collectionIds: ['group'] };
    store.setState({
      catalogState: 'ready',
      repoId: linked.id,
      repositories: [a, b, linked],
    });
    const target = {
      kind: 'repository-collection',
      collection: { id: 'group', name: 'Group' },
    } as const;
    const entry = menuFor(target, api).items[0];
    expect(entry.disabled).toBe(false);
    entry.run?.();
    expect(selected).toHaveBeenCalledWith([linked]);
    expect(
      menuFor({ ...target, collection: { id: 'empty', name: 'Empty' } }, api).items[0].disabled,
    ).toBe(true);
    menuFor({ kind: 'group', group: 'repositories' }, api)
      .items.find((item) => item.icon === 'cloud-download')!
      .run?.();
    expect(selected).toHaveBeenLastCalledWith([a, b, linked]);
  });

  it('bounds concurrency, isolates failures and refreshes the active snapshot before repository badges', async () => {
    const { fetchRepositories, useRepositoryFetch } = await import('../webview/repositoryFetch');
    const repositories = Array.from({ length: 6 }, (_, i) => ({
      ...a,
      id: `repo-${i}`,
      commonDir: `/repo-${i}/.git`,
    }));
    const pending = repositories.map(() => deferred<void>());
    store.setState({ repositories, repoId: repositories[0].id });
    const fallback = bridge.rpc.getMockImplementation()!;
    bridge.rpc.mockImplementation((method, id, ...args) =>
      method === 'action'
        ? pending[repositories.findIndex((repo) => repo.id === id)].promise
        : fallback(method, id, ...args),
    );
    const run = fetchRepositories([...repositories, { ...repositories[0], id: 'linked' }]);
    await fetchRepositories([b]);
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'action')).toHaveLength(4);
    pending[0].resolve();
    pending[1].reject(new Error('network unavailable'));
    await vi.waitFor(() =>
      expect(bridge.rpc.mock.calls.filter(([method]) => method === 'action')).toHaveLength(6),
    );
    pending.slice(2).forEach((item) => item.resolve());
    await run;
    expect(useRepositoryFetch.getState()).toMatchObject({ running: false });
    expect(useRepositoryFetch.getState().entries.map((entry) => entry.status)).toEqual([
      'success',
      'error',
      'success',
      'success',
      'success',
      'success',
    ]);
    expect(store.getState().repoId).toBe(repositories[0].id);
    const methods = bridge.rpc.mock.calls.map(([method]) => method);
    expect(methods.lastIndexOf('repositoryStatuses')).toBeGreaterThan(
      methods.lastIndexOf('snapshot'),
    );
  });

  it('stops queued repositories and cancels only requests belonging to this batch', async () => {
    const { fetchRepositories, useRepositoryFetch } = await import('../webview/repositoryFetch');
    const { operationTasks } = await import('../webview/operationTasks');
    const repositories = Array.from({ length: 6 }, (_, i) => ({
      ...a,
      id: `repo-${i}`,
      commonDir: `/repo-${i}/.git`,
    }));
    const pending = deferred<void>();
    bridge.rpc.mockImplementation((method, id, _payload, options) => {
      if (method !== 'action') return Promise.resolve();
      options.onRequestId(`request-${id}`);
      return pending.promise;
    });
    const run = fetchRepositories(repositories);
    const task = operationTasks
      .snapshot()
      .find((entry) => entry.id === useRepositoryFetch.getState().taskId)!;
    await task.cancel?.();
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'cancelOperation')).toHaveLength(
      4,
    );
    pending.resolve();
    await run;
    expect(bridge.rpc.mock.calls.filter(([method]) => method === 'action')).toHaveLength(4);
    expect(useRepositoryFetch.getState().entries.map((entry) => entry.status)).toEqual([
      'success',
      'success',
      'success',
      'success',
      'skipped',
      'skipped',
    ]);
    expect(operationTasks.snapshot()).toEqual([]);
  });
});
