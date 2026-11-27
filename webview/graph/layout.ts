import {
  getGraphPalette,
  paletteColorDistance,
  type GraphPaletteColors,
  type GraphPaletteId,
} from './palettes';

export interface GraphCommit {
  oid: string;
  parents: readonly string[];
  /** Prefer this commit's first-parent edge when paths join. */
  main?: boolean;
  /** A file history edge can skip hidden first parents or have no continuation. */
  firstParent?: string | null;
  working?: boolean;
}

/** A lane reserves a path to a parent that has not been rendered yet. */
export interface GraphLane {
  oid: string;
  /** Child commit which opened this pending edge. */
  source: string;
  color: number;
  /** Stable across first-parent ancestry, independently of reusable colors. */
  pathId?: string;
}

export interface GraphState {
  lanes: readonly (GraphLane | null)[];
  nextColor: number;
  paletteId?: GraphPaletteId;
  paletteSize?: number;
  paletteKey?: string;
  dockedHead?: string;
  /** The next commit reserved for the leftmost lane, even before HEAD appears. */
  dockTarget?: string;
  /** Color allocations from least to most recent, bounded by palette size. */
  colorHistory?: readonly number[];
}

export interface GraphSegment {
  /** Child endpoint of the real edge, retained through intervening rows. */
  source: string;
  fromLane: number;
  toLane: number;
  from: 'top' | 'middle';
  to: 'middle' | 'bottom';
  color: number;
  kind: 'incoming' | 'parent' | 'through';
  /** The eventual commit at the end of this path. */
  target: string;
  pathId?: string;
}

export interface GraphLayoutRow {
  oid: string;
  lane: number;
  color: number;
  laneCount: number;
  parents: readonly string[];
  hasIncoming: boolean;
  segments: readonly GraphSegment[];
  pathId?: string;
}

export interface GraphLayout {
  rows: GraphLayoutRow[];
  endState: GraphState;
  laneCount: number;
}

/**
 * Lay out newest-first, topologically ordered Git history. Lanes remain in
 * fixed slots, so a virtualized row can render without inspecting its neighbors.
 * Pass endState into the next page; an empty page keeps pending parents intact.
 * Neither commits nor a caller's state is mutated.
 */
export function layoutGraph<T extends GraphCommit>(
  commits: readonly T[],
  previousState?: GraphState,
  paletteId: GraphPaletteId = previousState?.paletteId ?? 'vivid',
  colors?: GraphPaletteColors,
  dockedHead?: string,
): GraphLayout {
  const paletteSize = colors?.light.length ?? getGraphPalette(paletteId).light.length;
  const paletteKey = colors ? `${colors.light.join(',')}|${colors.dark.join(',')}` : paletteId;
  const prior =
    previousState &&
    (!previousState.paletteId || previousState.paletteId === paletteId) &&
    (!previousState.paletteSize || previousState.paletteSize === paletteSize) &&
    (!previousState.paletteKey || previousState.paletteKey === paletteKey) &&
    previousState.dockedHead === dockedHead
      ? previousState
      : undefined;
  const lanes: (GraphLane | null)[] = prior
    ? prior.lanes.map((lane) =>
        lane ? { ...lane, color: lane.color % paletteSize, pathId: lane.pathId ?? lane.oid } : null,
      )
    : [];
  let dockTarget = prior ? prior.dockTarget : dockedHead;
  if (dockTarget && !lanes.length) lanes.push(null);
  let nextColor = (prior?.nextColor ?? 0) % paletteSize;
  let laneCount = lanes.length;
  const rows: GraphLayoutRow[] = [];
  const colorHistory = [
    ...new Set(prior?.colorHistory ?? lanes.flatMap((lane) => (lane ? [lane.color] : []))),
  ];

  const allocateColor = (slot: number, source?: { lane: number; color: number }): number => {
    const active = lanes.flatMap((lane, index) =>
      lane ? [{ lane: index, color: lane.color }] : [],
    );
    if (source) active.push(source);
    const used = new Set(active.map((lane) => lane.color));
    const free = Array.from({ length: paletteSize }, (_, index) => index).filter(
      (color) => !used.has(color),
    );
    const fresh = free.filter((color) => !colorHistory.includes(color));
    // Try every unused color before recycling a retired one. Once all colors
    // have appeared, recycle the least recently allocated free color.
    const candidates = fresh.length
      ? fresh
      : free.length
        ? [colorHistory.find((color) => !used.has(color))!]
        : undefined;
    const left = active.filter((lane) => lane.lane < slot).sort((a, b) => b.lane - a.lane)[0];
    const right = active.filter((lane) => lane.lane > slot).sort((a, b) => a.lane - b.lane)[0];
    const neighbors = [left, right, source].filter(
      (lane): lane is { lane: number; color: number } => !!lane,
    );
    const crossing = source
      ? active.filter(
          (lane) =>
            lane.lane >= Math.min(slot, source.lane) && lane.lane <= Math.max(slot, source.lane),
        )
      : [];
    const relevant = [...neighbors, ...crossing];
    let best = nextColor,
      bestScore = -Infinity;
    for (let offset = 0; offset < paletteSize; offset++) {
      const candidate = (nextColor + offset) % paletteSize;
      if (candidates && !candidates.includes(candidate)) continue;
      const separation = relevant.length
        ? Math.min(
            ...relevant.map((lane) =>
              paletteColorDistance(paletteId, candidate, lane.color, colors),
            ),
          )
        : 0;
      const average = active.length
        ? active.reduce(
            (sum, lane) => sum + paletteColorDistance(paletteId, candidate, lane.color, colors),
            0,
          ) / active.length
        : 0;
      // Separate fresh colors perceptually in both themes. When every color is
      // active, avoid equal neighbors and crossings before maximizing distance.
      const equalNeighbors = neighbors.filter((lane) => lane.color === candidate).length;
      const score =
        (used.has(candidate) ? 0 : 1000) - equalNeighbors * 100 + separation * 10 + average;
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    nextColor = (best + 1) % paletteSize;
    const previousUse = colorHistory.indexOf(best);
    if (previousUse !== -1) colorHistory.splice(previousUse, 1);
    colorHistory.push(best);
    return best;
  };

  for (const commit of commits) {
    const top = lanes.slice();
    const firstRegularLane = dockTarget ? 1 : 0;
    const docked =
      !!dockTarget &&
      (commit.oid === dockTarget || (commit.working === true && commit.parents[0] === dockTarget));
    const targetLanes = new Map<string, number>();
    lanes.forEach((lane, index) => {
      if (lane && index >= firstRegularLane) targetLanes.set(lane.oid, index);
    });
    const expectedLane = targetLanes.get(commit.oid) ?? -1;
    const hasIncoming = expectedLane !== -1 || (docked && !!top[0]);
    let nodeLane = docked ? 0 : expectedLane;
    if (nodeLane === -1) {
      nodeLane = lanes.indexOf(null, firstRegularLane);
      if (nodeLane === -1) nodeLane = lanes.length;
    }
    if (!lanes[nodeLane]) {
      lanes[nodeLane] = {
        oid: commit.oid,
        source: commit.oid,
        color: allocateColor(nodeLane),
        pathId: commit.oid,
      };
    }
    const nodeColor = lanes[nodeLane]!.color;
    const nodePathId = lanes[nodeLane]!.pathId ?? commit.oid;
    lanes[nodeLane] = null;
    if (expectedLane !== -1) lanes[expectedLane] = null;
    targetLanes.delete(commit.oid);
    const freeSlots: number[] = [];
    lanes.forEach((lane, index) => {
      if (!lane && index >= firstRegularLane) freeSlots.push(index);
    });
    let nextFreeSlot = 0;
    const parents = [...new Set(commit.parents)];
    const parentSegments: GraphSegment[] = [];
    if (docked) {
      const firstParent = commit.firstParent === undefined ? parents[0] : commit.firstParent;
      dockTarget = firstParent && parents.includes(firstParent) ? firstParent : undefined;
    }

    for (let parentIndex = 0; parentIndex < parents.length; parentIndex++) {
      const parent = parents[parentIndex];
      const keepLeft = docked && parent === dockTarget;
      const continues = docked ? keepLeft : parentIndex === 0;
      // Side edges to a docked ancestor approach on the right until its row.
      let parentLane = keepLeft ? -1 : (targetLanes.get(parent) ?? -1);
      if (parentLane === -1) {
        // The first-parent path stays in the node's lane when possible.
        if (continues) {
          parentLane = nodeLane;
        } else {
          while (nextFreeSlot < freeSlots.length && lanes[freeSlots[nextFreeSlot]]) nextFreeSlot++;
          parentLane = freeSlots[nextFreeSlot++] ?? lanes.length;
        }
        lanes[parentLane] = {
          oid: parent,
          source: commit.oid,
          color: continues
            ? nodeColor
            : allocateColor(parentLane, { lane: nodeLane, color: nodeColor }),
          pathId: continues ? nodePathId : parent,
        };
        if (!keepLeft) targetLanes.set(parent, parentLane);
      } else if (continues && commit.main) {
        // Once the mainline joins a previously reserved side path, its edge
        // owns the shared continuation. Keep the top snapshot unchanged.
        lanes[parentLane] = { ...lanes[parentLane]!, source: commit.oid };
      }
      parentSegments.push({
        source: commit.oid,
        fromLane: nodeLane,
        toLane: parentLane,
        from: 'middle',
        to: 'bottom',
        // A first-parent connector retains its source lineage until it joins
        // an already reserved path. Other parents use the destination lineage.
        color: continues ? nodeColor : lanes[parentLane]!.color,
        kind: 'parent',
        target: parent,
        pathId: continues ? nodePathId : lanes[parentLane]!.pathId,
      });
    }

    const compacted: (GraphLane | null)[] = [];
    const compactedLane = new Map<number, number>();
    lanes.forEach((lane, index) => {
      if (!lane && !(dockTarget && index === 0)) return;
      compactedLane.set(index, compacted.length);
      compacted.push(lane);
    });
    const segments: GraphSegment[] = [];
    for (let lane = 0; lane < top.length; lane++) {
      const pending = top[lane];
      if (!pending) continue;
      const incoming = lane === nodeLane || lane === expectedLane;
      segments.push({
        source: pending.source,
        fromLane: lane,
        toLane: incoming ? nodeLane : (compactedLane.get(lane) ?? lane),
        from: 'top',
        to: incoming ? 'middle' : 'bottom',
        color: pending.color,
        kind: incoming ? 'incoming' : 'through',
        target: pending.oid,
        pathId: pending.pathId,
      });
    }
    segments.push(
      ...parentSegments.map((segment) => ({
        ...segment,
        toLane: compactedLane.get(segment.toLane) ?? segment.toLane,
      })),
    );

    const rowLaneCount = Math.max(top.length, lanes.length, nodeLane + 1);
    laneCount = Math.max(laneCount, rowLaneCount);
    rows.push({
      oid: commit.oid,
      lane: nodeLane,
      color: nodeColor,
      laneCount: rowLaneCount,
      parents,
      hasIncoming,
      segments,
      pathId: nodePathId,
    });
    // Close gaps as soon as a path ends. Curved through segments above keep
    // the bottom endpoints aligned with the compact state used by the next row.
    lanes.splice(0, lanes.length, ...compacted);
  }

  return {
    rows,
    endState: {
      lanes,
      nextColor,
      paletteId,
      paletteSize,
      paletteKey,
      colorHistory,
      ...(dockedHead ? { dockedHead, dockTarget } : {}),
    },
    laneCount,
  };
}
