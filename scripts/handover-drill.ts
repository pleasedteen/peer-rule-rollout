/**
 * 席位交接演练（一条离线命令：npm run handover）
 *
 * 题目场景：发布中途旧机 d1 需要下线，运维在控制端用【已注册的备用节点 sp1】替换
 * 批次 b-current 中【尚未启用】的目标 d1，沿用原 releaseId / 批次 / 清单。
 *
 * 时间线（全部为 127.0.0.1 真实 HTTP + 真实文件持久化，无外部网络）：
 *  1. 四段等长包：维护窗口内源端播种，d1 独有完好段 #0/#2，c1 持 #1，c2 持 #3；随后断源。
 *  2. 控制端发起席位替换（HTTP）：批次按原槽位 d1→sp1；交接单持久化；旧机收到 seat-replace 决策。
 *  3. 交接冻结：替补启用被 409 seat-handover 拦截；旧机经控制端/直连的迟到启用均被
 *     409 seat-replaced 拦截（控制端闸门 + 旧机本地持久化标记双保险）。
 *  4. 旧机独有段 #0/#2 在节点出站互斥（单路外传）下逐段接力到 sp1；每段经哈希+长度验真、原子落盘，
 *     控制端再回拉字节独立复核。
 *  5. 交接中途重启控制端（同数据目录/端口）与旧机 d1（同数据目录），用【完全相同的原申请】重试：
 *     同一交接单、同一幂等键，同一席位只有 sp1 一个成员，已验真进度不丢。
 *  6. 独有段全部验真落盘后才允许 seat-retire 确认旧机可下线；完成后迟到启用依旧被拒。
 *  7. 旧机进程下线；同一发布继续经接力补齐 c1/sp1/c2；逐台启用，且证明后批闸门必须等
 *     替补 sp1 实际 enabled 才放行 l1；随后补齐并逐台启用后批 l1/l2。
 *
 * 结尾打印可读结论与 RESULT 行；自带 80 秒预算红线，失败/超时退出非 0。
 */
import { rmSync, existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { ClusterHarness } from '../src/harness/ClusterHarness';
import {
  BASELINE_PACK,
  SAME_INPUT_BEFORE_AFTER,
  buildFourSegmentPack,
} from '../src/domain/rules';
import { sha256 } from '../src/shared/util';
import { walkFiles } from '../src/shared/persistence';
import type { RoundReport, SeatHandover } from '../src/shared/types';
import type { HttpResponse } from '../src/shared/http';

let checks = 0;
let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  checks += 1;
  if (cond) console.log(`  [PASS] ${name}`);
  else {
    failures += 1;
    console.log(`  [FAIL] ${name}${detail ? `  → ${detail}` : ''}`);
  }
}

function printRoundTable(report: RoundReport): void {
  console.log(`    第 ${report.round} 轮（${report.elapsedMs}ms）传输明细：`);
  if (report.executed.length === 0) console.log('      （本轮无可安排传输）');
  for (const e of report.executed) {
    console.log(
      `      ${e.ok ? '✅' : '❌'} ${e.from} → ${e.to}  段#${e.index}（${e.reason}）${e.ready ? '  · 接收方已齐包' : ''}${e.error ? `  error=${e.error}` : ''}`,
    );
  }
  for (const u of report.unfulfillable) {
    console.log(`      ⏳ 等待补齐：${u.nodeId} 缺段#${u.index}，集群内暂无完好副本`);
  }
}

/** 调用控制端启用，把“被拒绝”归一化为 { blocked, code, prev }，便于断言错误码 */
async function expectBlocked(
  p: Promise<unknown>,
): Promise<{ blocked: boolean; code?: string; prev?: string }> {
  try {
    await p;
    return { blocked: false };
  } catch (err) {
    const e = err as Error & { code?: string; extra?: { previousNode?: string } };
    return { blocked: true, code: e.code, prev: e.extra?.previousNode };
  }
}

async function main(): Promise<void> {
  const budgetMs = 80_000;
  const t0 = Date.now();
  const dataRoot = resolve(process.cwd(), '.data', 'handover');
  rmSync(dataRoot, { recursive: true, force: true });

  console.log('################################################################');
  console.log('#  园区设备接入服务 · 发布中途席位交接（旧机下线 → 已注册备用节点）演练');
  console.log(`#  离线命令: npm run handover   数据根目录: ${dataRoot}`);
  console.log('#  预算红线: 80s；全部链路为 127.0.0.1 loopback 真实 HTTP + 本地持久化');
  console.log('################################################################');

  const { pack, segmentSize } = buildFourSegmentPack(128);
  const harness = await ClusterHarness.create({
    nodeIds: ['c1', 'd1', 'c2', 'l1', 'l2', 'sp1'],
    dataRoot,
    transferDelayMs: 18, // 等速链路：每段固定传输耗时，用于观察单路串行
    heartbeatIntervalMs: 200,
    quiet: true,
  });

  try {
    const ctl = harness.control.baseUrl;
    const batches = [
      { id: 'b-current', order: 1, nodeIds: ['c1', 'd1', 'c2'], label: '当前批（席位 b-current#1：旧机 d1）' },
      { id: 'b-later', order: 2, nodeIds: ['l1', 'l2'], label: '后批' },
    ];

    // ------------------------------------------------------------- 0. 提交 + 播种 + 断源
    console.log('\n========== 阶段 0 ｜ 提交同一发布，维护窗口播种后断源 ==========');
    const submitted = await harness.submit(pack, segmentSize, batches);
    const rid = submitted.releaseId;
    console.log(`[时间线] 发布已提交: ${rid} 版本=${pack.version} 共 4 段、每段约 ${segmentSize}B；批次不变`);
    check('提交向 5 个批次目标下发清单全部成功（sp1 仅注册、不在批次）',
      submitted.assignments.every((a) => a.ok),
      submitted.assignments.filter((a) => !a.ok).map((a) => `${a.nodeId}:${a.error}`).join('; '));

    const source = await harness.startSource(pack, segmentSize, rid);
    await harness.assignToSourcePrefetch('d1', source, rid, [0, 2]); // 旧机独有 #0/#2
    await harness.assignToSourcePrefetch('c1', source, rid, [1]);
    await harness.assignToSourcePrefetch('c2', source, rid, [3]);
    source.setOnline(false);
    console.log('[时间线] 源端维护窗口结束 → 断源（分段接口 503）。播种库存：d1={0,2}（独有）、c1={1}、c2={3}、l1/l2=∅、sp1=未指派');

    const holdings: Record<string, number[]> = {};
    for (const id of ['c1', 'd1', 'c2', 'l1', 'l2', 'sp1']) {
      const st = await harness.control.fetchNodeState(id, rid);
      holdings[id] = st ? [...st.have].sort((a, b) => a - b) : [];
    }
    console.log(`[库存] ${JSON.stringify(holdings)}`);
    check('旧机 d1 持有独有完好段 #0/#2', JSON.stringify(holdings.d1) === JSON.stringify([0, 2]), JSON.stringify(holdings.d1));
    check('段 #0/#2 在集群内除 d1 外无完好副本（旧机独有）',
      [0, 2].every((i) => ['c1', 'c2', 'l1', 'l2', 'sp1'].every((id) => !holdings[id].includes(i))));
    check('c1 持 #1、c2 持 #3（其余段各有同伴副本）',
      JSON.stringify(holdings.c1) === JSON.stringify([1]) && JSON.stringify(holdings.c2) === JSON.stringify([3]));
    for (const id of ['c1', 'd1', 'c2']) {
      const st = await harness.nodeState(id, rid);
      check(`交接前 ${id} 实际生效版本仍是基线 ${BASELINE_PACK.version}（未启用不切版）`,
        st.effectiveVersion === BASELINE_PACK.version && st.phase !== 'enabled', `${st.effectiveVersion}/${st.phase}`);
    }
    const spBefore = await harness.control.fetchNodeState('sp1', rid);
    check('备用节点 sp1 已注册但尚未收到本发布清单（纯备用）', spBefore === null);

    // ------------------------------------------------------------- 1. 原申请：席位替换
    console.log('\n========== 阶段 1 ｜ 控制端发起席位替换（原申请，HTTP） ==========');
    const replaceBody = {
      oldNodeId: 'd1',
      standbyNodeId: 'sp1',
      reason: '旧机 d1 硬件巡检异常，发布中途申请下线，由已注册备用 sp1 接替',
      requestKey: 'handover-drill-seat-b-current-1',
    };
    const rep = await harness.http.postJson<{ ok: boolean; handover: SeatHandover; replayed: boolean }>(
      `${ctl}/api/releases/${rid}/seat-replace`,
      replaceBody,
    );
    check('席位替换申请返回 200 且 ok', rep.status === 200 && rep.json?.ok === true, `${rep.status} ${rep.text.slice(0, 160)}`);
    const h0 = rep.json?.handover;
    if (!h0) throw new Error(`席位替换未返回交接单: HTTP ${rep.status} ${rep.text.slice(0, 200)}`);
    check('交接单创建：状态 requested、唯一段=[0,2]、席位槽位 b-current#1',
      h0.status === 'requested' && h0.uniqueIndexes.join(',') === '0,2' && h0.seatId.endsWith('b-current#1'),
      JSON.stringify(h0));
    const bcAfterReplace = harness.control.detail(rid).release.batches.find((b) => b.id === 'b-current')!;
    console.log(`[席位名册] ${h0?.seatId} 当前成员 = [${bcAfterReplace.nodeIds.join(', ')}]（原槽位 d1 已由 sp1 原位替换；发布/批次/清单未变）`);
    check('批次沿用原 id/order，nodeIds 按原槽位变为 [c1,sp1,c2]',
      bcAfterReplace.id === 'b-current' && bcAfterReplace.order === 1 && bcAfterReplace.nodeIds.join(',') === 'c1,sp1,c2',
      bcAfterReplace.nodeIds.join(','));
    check('同一席位上替补只出现一次、旧机已移出批次',
      bcAfterReplace.nodeIds.filter((x) => x === 'sp1').length === 1 && !bcAfterReplace.nodeIds.includes('d1'));
    check('发布聚合中只有 1 份交接单', (harness.control.detail(rid).release.handovers ?? []).length === 1);

    const spAssigned = await harness.nodeState('sp1', rid);
    check('替补 sp1 沿用同一清单/批次被指派（collecting，0/4）',
      spAssigned.batchId === 'b-current' && spAssigned.batchOrder === 1 && spAssigned.manifest.releaseId === rid &&
      spAssigned.manifest.segmentCount === 4 && spAssigned.have.length === 0,
      `${spAssigned.batchId}/${spAssigned.manifest.segmentCount}`);
    const seatDecision = harness.control.detail(rid).decisions.find((d) => d.type === 'seat-replace');
    check('seat-replace 决策以单调 seq 投递给旧机 d1 并回执 confirmed',
      !!seatDecision && seatDecision.targetNodeId === 'd1' && seatDecision.delivery.d1?.status === 'confirmed' &&
      seatDecision.seat?.standbyNodeId === 'sp1',
      JSON.stringify(seatDecision?.delivery));
    const d1Flag = await harness.nodeState('d1', rid);
    check('旧机 d1 本地持久化 seatReplaced 标记（迟到启用的本地拦截锚点）',
      d1Flag.seatReplaced === true && d1Flag.seatReplacedBy === 'sp1' && d1Flag.handoverId === h0?.handoverId);

    // ------------------------------------------------------------- 2. 交接冻结：切版拦截
    console.log('\n========== 阶段 2 ｜ 交接期间该席位不能切版；其他节点照常 ==========');
    const lockSp = await expectBlocked(harness.enableNode(rid, 'sp1'));
    check('交接未完成时启用替补 sp1 → 409 seat-handover（席位冻结）', lockSp.blocked && lockSp.code === 'seat-handover', JSON.stringify(lockSp));
    const lockOldCtl = await expectBlocked(harness.enableNode(rid, 'd1'));
    check('控制端对旧机 d1 的启用指令 → 409 seat-replaced', lockOldCtl.blocked && lockOldCtl.code === 'seat-replaced', JSON.stringify(lockOldCtl));
    const lockOldDirect = await harness.http.postJson<{ ok: boolean; code?: string }>(
      `${harness.baseUrlOf('d1')}/agent/releases/${rid}/enable`, {},
    );
    check('绕过控制端直连旧机启用 → 旧机本地 409 seat-replaced',
      lockOldDirect.status === 409 && lockOldDirect.json?.code === 'seat-replaced', `${lockOldDirect.status} ${lockOldDirect.text.slice(0, 120)}`);
    const d1BeforeCut = await harness.validateNode('d1', SAME_INPUT_BEFORE_AFTER);
    check('冻结期间旧机校验入口仍跑基线规则（同一输入 allow）',
      d1BeforeCut.decision === 'allow' && d1BeforeCut.version === BASELINE_PACK.version);

    const earlyRetire = await harness.http.postJson<{ ok: boolean; code?: string }>(
      `${ctl}/api/releases/${rid}/seat-retire`, { handoverId: h0!.handoverId },
    );
    check('独有段尚未验真落盘时确认旧机下线 → 409 handover-not-verified',
      earlyRetire.status === 409 && earlyRetire.json?.code === 'handover-not-verified', `${earlyRetire.status} ${earlyRetire.text.slice(0, 140)}`);

    // ------------------------------------------------------------- 3. 单路接力旧机独有段（先传 #0）
    console.log('\n========== 阶段 3 ｜ 断源接力：旧机独有段在单路外传限制下逐段到替补 ==========');
    const relayOne = async (fromId: string, toId: string, index: number, label: string): Promise<HttpResponse<{ ok: boolean }>> => {
      const fromBase = harness.baseUrlOf(fromId);
      const toBase = harness.baseUrlOf(toId);
      const t = Date.now();
      const resp = await harness.http.postJson<{ ok: boolean; receiver?: { have?: number[]; ready?: boolean } }>(
        `${fromBase}/agent/relay/send`,
        { toBaseUrl: toBase, releaseId: rid, index },
      );
      const ms = Date.now() - t;
      console.log(`    ${label}: ${fromId} → ${toId} 段#${index}  HTTP ${resp.status} ok=${resp.json?.ok === true}  墙钟 ${ms}ms（发送方出站互斥，同一时刻仅一路外传）`);
      if (resp.status === 200 && resp.json?.ok) {
        harness.control.markHandoverRelayed(rid, h0!.handoverId, index);
      }
      return resp as HttpResponse<{ ok: boolean }>;
    };

    const h1send = await relayOne('d1', 'sp1', 0, '交接轮 H1');
    check('H1：旧机 d1 独有段 #0 经 P2P 直推替补成功（接收端哈希+长度验真、原子落盘）', h1send.status === 200 && h1send.json?.ok === true, h1send.text.slice(0, 140));
    const spAfter0 = await harness.nodeState('sp1', rid);
    check('替补 sp1 状态已含验真落盘的段 #0', spAfter0.have.includes(0) && !spAfter0.ready, `have=[${spAfter0.have}]`);
    const hAfter1 = await harness.control.refreshHandoverVerification(rid, h0.handoverId);
    check('控制端回拉 sp1 磁盘字节独立复核 #0 哈希通过，交接进入 relaying',
      hAfter1.verifiedIndexes.join(',') === '0' && hAfter1.status === 'relaying', JSON.stringify({ v: hAfter1.verifiedIndexes, s: hAfter1.status }));

    // ------------------------------------------------------------- 4. 交接中重启 + 重试原申请
    console.log('\n========== 阶段 4 ｜ 交接中途重启控制端与旧机，重试原申请（幂等） ==========');
    console.log('[重启] 控制端用同一数据目录/端口重建；旧机 d1 用同一分段与 state 目录重启...');
    await harness.restartControl();
    await harness.restartNode('d1');
    await harness.waitForRegistry(['c1', 'd1', 'c2', 'l1', 'l2', 'sp1'], 6000);

    const detailHttp = await harness.http.get<{ ok: boolean; detail: { release: { handovers?: SeatHandover[]; batches: typeof batches } } }>(
      `${ctl}/api/releases/${rid}`,
    );
    const dh = detailHttp.json?.detail;
    const hLoaded = dh?.release.handovers?.find((x) => x.handoverId === h0.handoverId);
    check('控制端重启后交接单/幂等键/已验真进度(#0)完整恢复',
      !!hLoaded && hLoaded.requestKey === replaceBody.requestKey && hLoaded.verifiedIndexes.join(',') === '0' && hLoaded.status === 'relaying',
      JSON.stringify(hLoaded ? { id: hLoaded.handoverId, key: hLoaded.requestKey, v: hLoaded.verifiedIndexes, s: hLoaded.status } : '交接单丢失'));
    const bcLoaded = dh?.release.batches.find((b) => b.id === 'b-current');
    check('重启后批次名册仍为原批次，席位唯一成员是 sp1', bcLoaded?.nodeIds.join(',') === 'c1,sp1,c2', bcLoaded?.nodeIds.join(','));
    const d1RestartFlag = await harness.nodeState('d1', rid);
    check('旧机重启后 seatReplaced 标记与独有分段库存持久保留（#0/#2 仍在）',
      d1RestartFlag.seatReplaced === true && JSON.stringify(d1RestartFlag.have.sort((a, b) => a - b)) === '[0,2]',
      `flag=${d1RestartFlag.seatReplaced} have=[${d1RestartFlag.have}]`);
    const directOldRestart = await harness.http.postJson<{ code?: string }>(
      `${harness.baseUrlOf('d1')}/agent/releases/${rid}/enable`, {},
    );
    check('旧机重启后直连启用仍被本地拒绝（seat-replaced）',
      directOldRestart.status === 409 && directOldRestart.json?.code === 'seat-replaced', `${directOldRestart.status} ${directOldRestart.text.slice(0, 120)}`);

    console.log('[重试] 用与阶段 1 完全相同的请求体（含同一 requestKey）再次调用席位替换...');
    const retry = await harness.http.postJson<{ ok: boolean; handover: SeatHandover; replayed: boolean }>(
      `${ctl}/api/releases/${rid}/seat-replace`,
      replaceBody,
    );
    const hRetry = retry.json?.handover;
    check('重试原申请被幂等受理：replayed=true 且返回同一交接单',
      retry.status === 200 && retry.json?.replayed === true && hRetry?.handoverId === h0.handoverId,
      `${retry.status} replayed=${retry.json?.replayed} id=${hRetry?.handoverId}`);
    const detailAfterRetry = harness.control.detail(rid);
    const bcRetry = detailAfterRetry.release.batches.find((b) => b.id === 'b-current')!;
    check('★ 重启+重试后同一席位只留下一个成员：sp1 恰好 1 个、d1 不在名册、交接单仍 1 份',
      (detailAfterRetry.release.handovers ?? []).length === 1 &&
      bcRetry.nodeIds.join(',') === 'c1,sp1,c2' &&
      bcRetry.nodeIds.filter((x) => x === 'sp1').length === 1 &&
      !bcRetry.nodeIds.includes('d1'),
      `handovers=${(detailAfterRetry.release.handovers ?? []).length} roster=[${bcRetry.nodeIds.join(',')}]`);

    // 不带 requestKey 的重试（模拟客户端丢键重试）：按 old+standby 仍应命中同一交接单
    const retryNoKey = await harness.http.postJson<{ handover: SeatHandover; replayed: boolean }>(
      `${ctl}/api/releases/${rid}/seat-replace`,
      { oldNodeId: 'd1', standbyNodeId: 'sp1', reason: replaceBody.reason },
    );
    check('不带幂等键的重复申请仍按 旧席位+替补 去重（同一交接单、不新增成员）',
      retryNoKey.json?.replayed === true && retryNoKey.json?.handover.handoverId === h0.handoverId &&
      (harness.control.detail(rid).release.handovers ?? []).length === 1);

    // ------------------------------------------------------------- 5. 续传 #2 + 单路并发证据
    console.log('\n========== 阶段 5 ｜ 交接续传 #2；出站互斥单路证据；替补验真落盘 ==========');
    const h2send = await relayOne('d1', 'sp1', 2, '交接轮 H2');
    check('H2：旧机独有段 #2 在重启后续传成功（同一发布、同一交接单）', h2send.status === 200 && h2send.json?.ok === true, h2send.text.slice(0, 140));
    const hVerified = await harness.control.refreshHandoverVerification(rid, h0.handoverId);
    check('★ 旧机全部独有完好段 #0/#2 已在替补侧验真并原子落盘，交接状态 verified',
      hVerified.status === 'verified' && hVerified.verifiedIndexes.join(',') === '0,2',
      JSON.stringify({ status: hVerified.status, verified: hVerified.verifiedIndexes }));
    for (const i of [0, 2]) {
      const p = harness.segmentFilePath('sp1', rid, i);
      const segMeta = harness.control.detail(rid).release.manifest.segments.find((s) => s.index === i)!;
      const onDisk = existsSync(p) ? readFileSync(p) : null;
      check(`替补磁盘证据 seg-${i}.bin：长度 ${segMeta.size}、sha256 与清单一致`,
        !!onDisk && onDisk.length === segMeta.size && sha256(onDisk) === segMeta.sha256,
        onDisk ? `len=${onDisk.length} sha=${sha256(onDisk).slice(0, 12)}` : '文件不存在');
    }

    // 单路外传限制的硬证据：对旧机 d1 并发发起两个外传，节点出站互斥必须串行化
    const mutexT0 = Date.now();
    const concurrent = await Promise.all([0, 2].map((i) =>
      harness.http.postJson<{ ok: boolean }>(`${harness.baseUrlOf('d1')}/agent/relay/send`, {
        toBaseUrl: harness.baseUrlOf('sp1'), releaseId: rid, index: i,
      }),
    ));
    const concurrentMs = Date.now() - mutexT0;
    const d1Health = await harness.http.get<{ outboundActive: boolean }>(`${harness.baseUrlOf('d1')}/health`);
    check('旧机并发两个外传任务被出站互斥串行化且均幂等成功（单路外传限制）',
      concurrent.every((r) => r.status === 200 && r.json?.ok === true) && concurrentMs >= 30,
      `wall=${concurrentMs}ms statuses=${concurrent.map((r) => r.status).join('/')}`);
    check('外传结束后旧机出站占用标志复位，校验入口不受影响', d1Health.json?.outboundActive === false);

    // 交接期间其他节点照常推进：跑一轮“交接感知”调度（旧机 d1 仍作为在途发送者纳入规划，
    // 但每发送者每轮至多一段；席位冻结只影响启用，不影响收包/接力）
    console.log('\n[并行推进] 交接未收尾期间，调度器照常为批次内节点（含旧机在途副本）规划一轮接力：');
    const parallelRound = await harness.runner.runHandoverRound(rid, h0, 1, { roundGapMs: 5, onRound: printRoundTable });
    check('交接期间其他节点的接力轮全部传输成功（席位冻结不影响其他节点）',
      parallelRound.executed.length > 0 && parallelRound.executed.every((e) => e.ok),
      parallelRound.executed.map((e) => `${e.from}>${e.to}#${e.index}:${e.ok}`).join(' | '));
    check('交接感知轮遵守单路约束：旧机 d1 本轮最多外发一段',
      parallelRound.executed.filter((e) => e.from === 'd1').length <= 1,
      `d1 外发=${parallelRound.executed.filter((e) => e.from === 'd1').length} 段`);

    // ------------------------------------------------------------- 6. 确认旧机可下线
    console.log('\n========== 阶段 6 ｜ 验真通过 → 控制端确认旧机可下线 ==========');
    const retire = await harness.http.postJson<{ ok: boolean; handover: SeatHandover }>(
      `${ctl}/api/releases/${rid}/seat-retire`, { handoverId: h0.handoverId },
    );
    check('seat-retire 确认成功：交接 completed、oldDecommissioned=true',
      retire.status === 200 && retire.json?.handover.status === 'completed' && retire.json.handover.oldDecommissioned === true,
      `${retire.status} ${retire.text.slice(0, 160)}`);
    const retireAgain = await harness.http.postJson<{ handover: SeatHandover }>(
      `${ctl}/api/releases/${rid}/seat-retire`, { handoverId: h0.handoverId },
    );
    check('重复下线确认幂等（仍 completed，不产生新事件链异常）', retireAgain.json?.handover.status === 'completed');

    const oldLateCtl = await expectBlocked(harness.enableNode(rid, 'd1'));
    check('★ 交接完成后迟到的启用指令经控制端仍不能让旧机切版（seat-replaced）', oldLateCtl.blocked && oldLateCtl.code === 'seat-replaced', JSON.stringify(oldLateCtl));
    const oldLateDirect = await harness.http.postJson<{ code?: string }>(`${harness.baseUrlOf('d1')}/agent/releases/${rid}/enable`, {});
    check('★ 交接完成后迟到的启用指令直连旧机也被本地拒绝（seat-replaced，无需控制端）',
      oldLateDirect.status === 409 && oldLateDirect.json?.code === 'seat-replaced', `${oldLateDirect.status} ${oldLateDirect.text.slice(0, 120)}`);
    const d1StillOld = await harness.validateNode('d1', SAME_INPUT_BEFORE_AFTER);
    check('旧机自始至终未切版：同一输入始终 allow（基线规则）',
      d1StillOld.decision === 'allow' && d1StillOld.version === BASELINE_PACK.version);

    // ------------------------------------------------------------- 7. 旧机下线 + 同一发布继续补齐、逐台启用
    console.log('\n========== 阶段 7 ｜ 旧机 d1 下线；同一发布继续补齐、逐台启用 ==========');
    await harness.stopNode('d1');
    check('旧机进程已停止（harness 节点表移除 d1，数据目录保留可审计）', !harness.nodes.has('d1'));
    const oldAfterStop = await expectBlocked(harness.enableNode(rid, 'd1'));
    check('旧机离线后控制端对其启用仍被席位替换闸门拒绝（不依赖旧机在线）', oldAfterStop.blocked && oldAfterStop.code === 'seat-replaced', JSON.stringify(oldAfterStop));
    console.log('[续跑] 不新建发布、不改批次/清单：RelayRunner 继续轮次，直到 c1/sp1/c2 全部收齐...');
    const curResult = await harness.runner.runUntilReady(rid, {
      maxRounds: 10,
      roundGapMs: 5,
      targetNodeIds: ['c1', 'sp1', 'c2'],
      onRound: printRoundTable,
    });
    const curStates = await Promise.all(['c1', 'sp1', 'c2'].map((id) => harness.nodeState(id, rid)));
    check('★ 旧机下线后同一发布继续补齐：c1/sp1/c2 全部 ready（分段齐 + 整包哈希通过）',
      curStates.every((s) => s.ready && s.have.length === 4),
      curStates.map((s) => `${s.nodeId}=ready:${s.ready},have:[${s.have}]`).join('; '));
    const spReady = curStates.find((s) => s.nodeId === 'sp1')!;
    check('替补 sp1 收齐 #0/#1/#2/#3（含从旧机接力的独有段）并组装目标版快照',
      spReady.have.join(',') === '0,1,2,3' && spReady.targetVersion === pack.version);
    console.log(`[接力] 补齐轮次=${curResult.rounds}`);

    console.log('\n[逐台启用] 当前批按 c1 → c2 → 替补 sp1 逐台切换，每台后用同一输入复验：');
    await harness.enableNode(rid, 'c1');
    const vC1 = await harness.validateNode('c1', SAME_INPUT_BEFORE_AFTER);
    check('c1 逐台启用后同一输入由 allow 变 deny（min-firmware-2）', vC1.decision === 'deny' && vC1.version === pack.version);
    await harness.enableNode(rid, 'c2');
    const vC2 = await harness.validateNode('c2', SAME_INPUT_BEFORE_AFTER);
    check('c2 逐台启用后同一输入变 deny', vC2.decision === 'deny' && vC2.version === pack.version);

    const gateBeforeSp = await expectBlocked(harness.enableNode(rid, 'l1'));
    check('★ 后批闸门等待替补实际生效：c1/c2 已启用、sp1 尚未 enabled 时 l1 被 batch-gate 拦截并点名 sp1',
      gateBeforeSp.blocked && gateBeforeSp.code === 'batch-gate' && gateBeforeSp.prev === 'sp1',
      JSON.stringify(gateBeforeSp));

    const enSp = await harness.enableNode(rid, 'sp1');
    check('★ 替补 sp1 实际启用成功（席位交接的最终落点）→ effectiveVersion=目标版本',
      enSp.effectiveVersion === pack.version && enSp.phase === 'enabled', JSON.stringify(enSp));
    const vSp = await harness.validateNode('sp1', SAME_INPUT_BEFORE_AFTER);
    check('替补 sp1 切版后同一输入 deny 且命中 min-firmware-2（交接席位完成版本切换）',
      vSp.decision === 'deny' && vSp.version === pack.version && vSp.violations.some((v) => v.ruleId === 'min-firmware-2'),
      JSON.stringify(vSp.violations));
    const vSpHealthy = await harness.validateNode('sp1', { deviceId: 'DEV-9', firmware: '2.2.0', payload: {} });
    check('替补新版对健康输入仍 allow（规则引擎行为与原批次一致）', vSpHealthy.decision === 'allow' && vSpHealthy.version === pack.version);

    console.log('\n[后批] 闸门已放行（当前批含替补全部实际生效）：继续补齐 l1/l2 并逐台启用');
    await harness.runner.runUntilReady(rid, { maxRounds: 8, roundGapMs: 5, targetNodeIds: ['l1', 'l2'], onRound: printRoundTable });
    const lStates = await Promise.all(['l1', 'l2'].map((id) => harness.nodeState(id, rid)));
    check('后批 l1/l2 同一发布补齐 ready', lStates.every((s) => s.ready && s.have.length === 4), lStates.map((s) => `${s.nodeId}:${s.ready}`).join(','));
    const enL1 = await harness.enableNode(rid, 'l1');
    const enL2 = await harness.enableNode(rid, 'l2');
    check('后批 l1/l2 逐台启用成功（batch-gate 已按替补实际生效放行）',
      enL1.effectiveVersion === pack.version && enL2.effectiveVersion === pack.version);
    const vL1 = await harness.validateNode('l1', SAME_INPUT_BEFORE_AFTER);
    check('l1 切版后同一输入变 deny', vL1.decision === 'deny' && vL1.version === pack.version);

    // ------------------------------------------------------------- 8. 终态与持久化证据
    console.log('\n========== 阶段 8 ｜ 终态名册与持久化证据 ==========');
    const finalIds = ['c1', 'sp1', 'c2', 'l1', 'l2'];
    const finalStates = await Promise.all(finalIds.map((id) => harness.nodeState(id, rid)));
    for (const s of finalStates) {
      console.log(`    席位成员 ${s.nodeId.padEnd(4)} 批次 ${s.batchId}  phase=${s.phase.padEnd(8)} 生效版本=${s.effectiveVersion}  收段=${s.have.length}/4`);
    }
    check('最终 5 个在册成员（c1/sp1/c2/l1/l2）全部 phase=enabled 且实际运行目标版本',
      finalStates.every((s) => s.phase === 'enabled' && s.effectiveVersion === pack.version),
      finalStates.map((s) => `${s.nodeId}:${s.phase}/${s.effectiveVersion}`).join('; '));
    const files = walkFiles(harness.root);
    check('替补 sp1 的 4 个分段文件与目标版规则包快照均落盘',
      [0, 1, 2, 3].every((i) => files.some((f) => f.includes(join('sp1', 'segments', rid)) && f.endsWith(`seg-${i}.bin`))) &&
      files.some((f) => f.includes(join('sp1', 'packs')) && f.includes(pack.version)));
    const releaseJsonPath = join(harness.controlDataDir, 'releases', `${rid}.json`);
    const releaseOnDisk = JSON.parse(readFileSync(releaseJsonPath, 'utf8')) as { handovers?: SeatHandover[]; batches: { nodeIds: string[] }[] };
    check('控制端发布聚合 JSON 中交接单 completed 且批次名册持久为 [c1,sp1,c2]',
      releaseOnDisk.handovers?.[0]?.status === 'completed' &&
      releaseOnDisk.batches.find((b) => b.nodeIds.includes('sp1'))?.nodeIds.join(',') === 'c1,sp1,c2');
    console.log(`\n[持久化] 演练数据目录: ${harness.root}`);
    console.log('  可检查 control/releases/<rid>.json 的 handovers、nodes/sp1/segments 与 packs、nodes/d1/state.json 的 seatReplaced。');
  } finally {
    await harness.closeAll();
  }

  const elapsedMs = Date.now() - t0;
  const budgetOk = elapsedMs <= budgetMs;
  console.log('\n################################################################');
  console.log(`#  席位交接演练完成：检查 ${checks} 项，失败 ${failures} 项，耗时 ${(elapsedMs / 1000).toFixed(2)}s（预算 80s，${budgetOk ? '未超预算' : '超出预算'}）`);
  if (failures === 0 && budgetOk) {
    console.log('#  RESULT: PASS —— 重启重试同席仅一个成员；独有段单路接力验真落盘；旧机迟到启用被拒；');
    console.log('#          旧机下线后同一发布补齐并逐台启用，后批等待替补实际生效后放行。');
  } else {
    console.log('#  RESULT: FAIL —— 存在失败项或超出 80 秒预算，请查看上方 [FAIL] 行。');
  }
  console.log('################################################################');
  process.exit(failures === 0 && budgetOk ? 0 : 1);
}

main().catch((err) => {
  console.error('席位交接演练致命错误:', err);
  process.exit(2);
});
