import type {
  Manifest,
  PlannedTransfer,
  UnfulfillableNeed,
} from '../shared/types';

/** 规划器看到的节点收包实况（来自节点本地状态） */
export interface PlannerNodeState {
  nodeId: string;
  batchOrder: number;
  have: number[];
  corrupt: number[];
}

interface Candidate {
  from: string;
  to: string;
  index: number;
  reason: 'missing' | 'corrupt';
  needKey: string;
}

interface Need {
  nodeId: string;
  index: number;
  reason: 'missing' | 'corrupt';
  batchOrder: number;
  key: string;
}

export interface PlanRoundResult {
  transfers: PlannedTransfer[];
  unfulfillable: UnfulfillableNeed[];
  /** 本轮因发送能力不足未安排的需求（下一轮继续） */
  deferred: Need[];
}

const SEARCH_LIMIT = 200_000;

/**
 * 单轮接力规划。
 *
 * 硬规则：
 *  - 每个发送节点本轮最多选择一段、一个对端（DFS 按发送节点决策，含“空闲”）；
 *  - 每个 (接收节点, 分段) 需求本轮至多投递一次；接收方可同时从多个对端收段；
 *  - 只投递接收方缺失或哈希损坏的分段，且发送方必须持有完好副本；
 *  - 优先把最早未收齐批次作为本轮主目标，剩余发送能力再服务后批（后批可提前收包）。
 *
 * 目标（字典序）：本轮覆盖的不同接收节点数最多 → 投递段数最多 →
 * 本轮后具备整包条件的节点最多 → 传输清单字典序最小（确定性）。
 * 小规模集群用 DFS 求精确最优；超大规模退化为确定性贪心。
 */
export function planRound(manifest: Manifest, states: PlannerNodeState[]): PlanRoundResult {
  const stateById = new Map(states.map((s) => [s.nodeId, s]));
  const needs: Need[] = [];
  const holderByIndex = new Map<number, string[]>();

  for (const s of states) {
    const good = new Set(s.have.filter((i) => !s.corrupt.includes(i)));
    for (const meta of manifest.segments) {
      const isCorrupt = s.corrupt.includes(meta.index);
      if (isCorrupt || !good.has(meta.index)) {
        needs.push({
          nodeId: s.nodeId,
          index: meta.index,
          reason: isCorrupt ? 'corrupt' : 'missing',
          batchOrder: s.batchOrder,
          key: `${s.nodeId}#${meta.index}`,
        });
      }
    }
    for (const i of good) {
      if (!holderByIndex.has(i)) holderByIndex.set(i, []);
      holderByIndex.get(i)!.push(s.nodeId);
    }
  }

  const unfulfillable: UnfulfillableNeed[] = [];
  const candidateEdges: Candidate[] = [];
  for (const need of needs) {
    const holders = (holderByIndex.get(need.index) ?? []).filter((h) => h !== need.nodeId);
    if (holders.length === 0) {
      unfulfillable.push({ nodeId: need.nodeId, index: need.index, reason: 'no-holder' });
      continue;
    }
    for (const from of holders) {
      candidateEdges.push({
        from,
        to: need.nodeId,
        index: need.index,
        reason: need.reason,
        needKey: need.key,
      });
    }
  }

  if (candidateEdges.length === 0) return { transfers: [], unfulfillable, deferred: needs };

  const minOrder = Math.min(...needs.map((n) => n.batchOrder));
  const primaryNeeds = new Set(needs.filter((n) => n.batchOrder === minOrder).map((n) => n.key));
  const primaryEdges = candidateEdges.filter((c) => primaryNeeds.has(c.needKey));
  const primarySelected = optimizeSelection(primaryEdges, states, manifest);

  const usedSenders = new Set(primarySelected.map((t) => t.from));
  const servedNeeds = new Set(primarySelected.map((t) => `${t.to}#${t.index}`));
  const secondaryEdges = candidateEdges.filter(
    (c) => !primaryNeeds.has(c.needKey) && !usedSenders.has(c.from) && !servedNeeds.has(c.needKey),
  );
  const secondarySelected = optimizeSelection(secondaryEdges, states, manifest);

  const transfers = [...primarySelected, ...secondarySelected].sort((a, b) =>
    a.from === b.from ? (a.to === b.to ? a.index - b.index : a.to.localeCompare(b.to)) : a.from.localeCompare(b.from),
  );
  const servedKeys = new Set(transfers.map((t) => `${t.to}#${t.index}`));
  const deferred = needs.filter((n) => !unfulfillable.some((u) => u.nodeId === n.nodeId && u.index === n.index) && !servedKeys.has(n.key));
  return { transfers, unfulfillable, deferred };
}

interface Objective {
  receivers: number;
  edges: number;
  completed: number;
  signature: string;
  edgesList: PlannedTransfer[];
}

function optimizeSelection(edges: Candidate[], states: PlannerNodeState[], manifest: Manifest): PlannedTransfer[] {
  if (edges.length === 0) return [];
  const bySender = new Map<string, Candidate[]>();
  for (const e of edges) {
    if (!bySender.has(e.from)) bySender.set(e.from, []);
    bySender.get(e.from)!.push(e);
  }
  const senders = [...bySender.keys()].sort();
  // 估计搜索规模：每个发送者可选“任一候选段”或空闲
  let combos = 1;
  for (const s of senders) combos *= bySender.get(s)!.length + 1;
  if (combos > SEARCH_LIMIT) return greedySelect(edges, states, manifest);

  const stateById = new Map(states.map((s) => [s.nodeId, s]));
  const bestRef: { current: Objective | null } = { current: null };
  const chosen: PlannedTransfer[] = [];
  const servedNeeds = new Set<string>();

  const evaluate = (): Objective => {
    const receivers = new Set(chosen.map((t) => t.to));
    let completed = 0;
    const byReceiver = new Map<string, Set<number>>();
    for (const t of chosen) {
      if (!byReceiver.has(t.to)) {
        const st = stateById.get(t.to);
        byReceiver.set(t.to, new Set((st?.have ?? []).filter((i) => !(st?.corrupt ?? []).includes(i))));
      }
      byReceiver.get(t.to)!.add(t.index);
    }
    for (const [nodeId, got] of byReceiver) {
      const st = stateById.get(nodeId);
      const goodNow = new Set([...(st?.have ?? []).filter((i) => !(st?.corrupt ?? []).includes(i)), ...got]);
      if (manifest.segments.every((m) => goodNow.has(m.index))) completed += 1;
    }
    const signature = chosen
      .map((t) => `${t.from}>${t.to}:${t.index}`)
      .sort()
      .join('|');
    return { receivers: receivers.size, edges: chosen.length, completed, signature, edgesList: [...chosen] };
  };

  const better = (candidate: Objective, current: Objective | null): boolean => {
    if (!current) return true;
    if (candidate.receivers !== current.receivers) return candidate.receivers > current.receivers;
    if (candidate.edges !== current.edges) return candidate.edges > current.edges;
    if (candidate.completed !== current.completed) return candidate.completed > current.completed;
    return candidate.signature < current.signature;
  };

  const dfs = (senderIdx: number): void => {
    if (senderIdx === senders.length) {
      const obj = evaluate();
      if (better(obj, bestRef.current)) bestRef.current = obj;
      return;
    }
    const sender = senders[senderIdx];
    const options = bySender.get(sender)!;
    // 分支：该发送者本轮空闲
    dfs(senderIdx + 1);
    // 分支：发送一个候选段
    for (const e of options) {
      if (servedNeeds.has(e.needKey)) continue;
      servedNeeds.add(e.needKey);
      chosen.push({ from: e.from, to: e.to, index: e.index, reason: e.reason });
      dfs(senderIdx + 1);
      chosen.pop();
      servedNeeds.delete(e.needKey);
    }
  };
  dfs(0);
  return bestRef.current
    ? bestRef.current.edgesList.sort((a, b) => (a.from === b.from ? a.index - b.index : a.from.localeCompare(b.from)))
    : [];
}

/** 大规模兜底：动态贪心，每步选当前收益最高的可行投递 */
function greedySelect(edges: Candidate[], states: PlannerNodeState[], manifest: Manifest): PlannedTransfer[] {
  const stateById = new Map(states.map((s) => [s.nodeId, s]));
  const usedSenders = new Set<string>();
  const servedNeeds = new Set<string>();
  const selected: PlannedTransfer[] = [];
  const servedReceivers = new Set<string>();
  for (let guard = 0; guard < edges.length + 1; guard += 1) {
    let bestEdge: Candidate | null = null;
    let bestScore = -Infinity;
    for (const e of edges) {
      if (usedSenders.has(e.from) || servedNeeds.has(e.needKey)) continue;
      const st = stateById.get(e.to);
      const good = new Set((st?.have ?? []).filter((i) => !(st?.corrupt ?? []).includes(i)));
      const after = new Set(good);
      after.add(e.index);
      const completes = manifest.segments.every((m) => after.has(m.index)) ? 1 : 0;
      const spread = servedReceivers.has(e.to) ? 0 : 1;
      const progress = good.size / Math.max(1, manifest.segmentCount);
      const score = completes * 100 + spread * 10 + progress;
      if (score > bestScore) {
        bestScore = score;
        bestEdge = e;
      }
    }
    if (!bestEdge) break;
    usedSenders.add(bestEdge.from);
    servedNeeds.add(bestEdge.needKey);
    servedReceivers.add(bestEdge.to);
    selected.push({ from: bestEdge.from, to: bestEdge.to, index: bestEdge.index, reason: bestEdge.reason });
  }
  return selected;
}
