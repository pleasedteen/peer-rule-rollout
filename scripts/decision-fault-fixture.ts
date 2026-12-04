/**
 * 决策投递故障复现夹具：npm run reproduce:decisions
 *
 * 用一条本地命令在 80 秒内复现并验证两件事：
 *   A. 同一发布发给同一节点的决定乱序到达 → 按下发顺序生效
 *      - 后发的决定先到：节点暂存、不执行，控制端保持 pending；
 *      - 先发的决定再到：节点先执行它，再按序补执行已暂存的后续决定；
 *      - 控制端逐条确认节点真实执行结果（含回退当时恢复的版本）。
 *   B. 回执丢失 + 两端先后重启 → 补回每条真实结果；已执行的回退只补回执
 *      - 控制端关停期间节点直接执行回退，回执无法送达（丢失）；
 *      - 先后重启控制端与节点后，凭节点持久化执行日志补回执、恢复真实版本，
 *        回退不再重复执行。
 *
 * 全程真实 loopback HTTP + 独立文件持久化，结束打印 PASS/FAIL 与耗时。
 */
import { resolve } from 'node:path';
import { rmSync } from 'node:fs';
import { ClusterHarness } from '../src/harness/ClusterHarness';
import { BASELINE_PACK, SAME_INPUT_BEFORE_AFTER, buildEqualTwoSegmentPack } from '../src/domain/rules';
import type { SourceServer } from '../src/source/SourceServer';

let checks = 0;
let failures = 0;
function ok(name: string, cond: boolean, detail = ''): void {
  checks += 1;
  if (cond) console.log(`  [PASS] ${name}${detail ? `  (${detail})` : ''}`);
  else {
    failures += 1;
    console.log(`  [FAIL] ${name}${detail ? `  (${detail})` : ''}`);
  }
}

/** 让节点就绪并切到新版，作为回退/暂停的起点 */
async function prepareNode(
  harness: ClusterHarness,
  id: string,
  rid: string,
  source: SourceServer,
  packVersion: string,
): Promise<void> {
  await harness.assignToSourcePrefetch(id, source, rid, [0, 1]);
  await harness.enableNode(rid, id);
  const v = await harness.validateNode(id, SAME_INPUT_BEFORE_AFTER);
  ok(`${id} 初始已切到新版 ${packVersion} 并拒绝旧输入`, v.decision === 'deny' && v.version === packVersion, `version=${v.version}`);
}

async function drillOutOfOrder(): Promise<void> {
  console.log('\n================ 复现一：决定乱序到达 → 按下发顺序生效 ================');
  const { pack, segmentSize } = buildEqualTwoSegmentPack(256);
  // 心跳拉得很长：避免节点自动补拉替我们“排好序”，乱序完全由本夹具控制
  const harness = await ClusterHarness.create({ nodeIds: ['o1', 'o2'], transferDelayMs: 0, heartbeatIntervalMs: 60_000, quiet: true });
  try {
    const rid = (await harness.submit(pack, segmentSize, [{ id: 'b1', order: 1, nodeIds: ['o1', 'o2'] }])).releaseId;
    const source = await harness.startSource(pack, segmentSize, rid);
    await prepareNode(harness, 'o1', rid, source, pack.version);
    await prepareNode(harness, 'o2', rid, source, pack.version);
    source.setOnline(false);

    // ---------- o1：rollback(下发序号1) 后 resume(2)，先把 resume 送到 ----------
    const o1Rollback = harness.recordDecisionOnly(rid, { type: 'rollback', targetNodeId: 'o1', reason: '先发：回退' })[0];
    const o1Resume = harness.recordDecisionOnly(rid, { type: 'resume', targetNodeId: 'o1', reason: '后发：恢复' })[0];
    ok('o1 两条决定分配了下发序号 1/2', o1Rollback.targetSeq === 1 && o1Resume.targetSeq === 2,
      `targetSeq=${o1Rollback.targetSeq}/${o1Resume.targetSeq}`);

    console.log('[乱序投递] 先送达后发的 resume(#2)：');
    const staged = await harness.dispatchDecisionRecord(o1Resume);
    ok('resume(#2) 因缺前序未被执行（推送未确认）', staged === false);
    const o1StagedState = await harness.nodeRawState('o1', rid);
    ok('节点暂存 resume 且水位不前进（仍等待 rollback #1）',
      Object.keys(o1StagedState.stagedDecisions ?? {}).length === 1 && o1StagedState.lastDecisionSeq === 0,
      `lastDecisionSeq=${o1StagedState.lastDecisionSeq}, staged=${Object.keys(o1StagedState.stagedDecisions ?? {}).join(',')}`);
    ok('乱序未执行期间节点仍运行新版（未被提前恢复）',
      o1StagedState.effectiveVersion === pack.version && o1StagedState.phase === 'enabled',
      `phase=${o1StagedState.phase}, effective=${o1StagedState.effectiveVersion}`);
    const resumeDeliveryTooEarly = harness.control.detail(rid).decisions.find((d) => d.seq === o1Resume.seq)!.delivery.o1;
    ok('控制端对未执行的 resume 保持待确认 pending', resumeDeliveryTooEarly.status === 'pending', JSON.stringify(resumeDeliveryTooEarly));

    console.log('[乱序投递] 再送达先发的 rollback(#1)：');
    const applied = await harness.dispatchDecisionRecord(o1Rollback);
    ok('rollback(#1) 到达后被执行并确认', applied === true);
    const o1Final = await harness.nodeRawState('o1', rid);
    ok('两条决定按 1→2 顺序生效：先回退再恢复，最终回到发布前规则',
      o1Final.phase === 'rolled-back' && o1Final.effectiveVersion === BASELINE_PACK.version && o1Final.lastDecisionSeq === 2,
      `phase=${o1Final.phase}, effective=${o1Final.effectiveVersion}, lastDecisionSeq=${o1Final.lastDecisionSeq}`);
    const o1Validate = await harness.validateNode('o1', SAME_INPUT_BEFORE_AFTER);
    ok('o1 实际校验入口恢复旧规则（乱序后仍按序生效）', o1Validate.decision === 'allow' && o1Validate.version === BASELINE_PACK.version);

    const o1Decisions = harness.control.detail(rid).decisions;
    const dRb = o1Decisions.find((d) => d.seq === o1Rollback.seq)!.delivery.o1;
    const dRs = o1Decisions.find((d) => d.seq === o1Resume.seq)!.delivery.o1;
    ok('控制端逐条确认两条决定真实执行结果', dRb.status === 'confirmed' && dRs.status === 'confirmed', JSON.stringify({ rb: dRb, rs: dRs }));
    ok('回退决定的确认带节点实际恢复的版本', dRb.restoredVersion === BASELINE_PACK.version && dRb.phase === 'rolled-back',
      `restored=${dRb.restoredVersion}, phase=${dRb.phase}`);

    // 重复送达：保留原执行结果，不重复执行、不改写已确认内容
    console.log('[重复送达] 再次推送已确认的 rollback(#1)：');
    const appliedAtBefore = o1Final.decisionLog?.[String(o1Rollback.seq)]?.appliedAt;
    const again = await harness.deliverDecisionDirect('o1', o1Rollback);
    ok('重复送达返回“已执行”标记，且不重新执行回退', again.alreadyApplied === true && again.applied === true);
    const o1AfterDup = await harness.nodeRawState('o1', rid);
    ok('重复送达保留原执行结果（appliedAt 不变）',
      o1AfterDup.decisionLog?.[String(o1Rollback.seq)]?.appliedAt === appliedAtBefore,
      `${appliedAtBefore} → ${o1AfterDup.decisionLog?.[String(o1Rollback.seq)]?.appliedAt}`);
    const dRbAfterDup = harness.control.detail(rid).decisions.find((d) => d.seq === o1Rollback.seq)!.delivery.o1;
    ok('重复送达后控制端确认状态与执行结果不被改写',
      dRbAfterDup.status === 'confirmed' && dRbAfterDup.restoredVersion === BASELINE_PACK.version,
      JSON.stringify(dRbAfterDup));

    // 迟到回执：已确认后又来一条“未执行”回执，不得把已确认退回 pending
    const lateAck = await harness.http.postJson<{ ok: boolean; delivery: { status: string } }>(
      `${harness.control.baseUrl}/api/releases/${encodeURIComponent(rid)}/decisions/ack`,
      { nodeId: 'o1', seq: o1Rollback.seq, applied: false, error: 'stale-receipt' },
    );
    ok('迟到的未执行回执被接受但不使已确认决定退回',
      lateAck.status === 200 && lateAck.json?.delivery.status === 'confirmed',
      JSON.stringify(lateAck.json));
    const afterLate = harness.control.detail(rid).decisions.find((d) => d.seq === o1Rollback.seq)!.delivery.o1;
    ok('迟到回执后仍保留原确认与恢复版本',
      afterLate.status === 'confirmed' && afterLate.restoredVersion === BASELINE_PACK.version,
      JSON.stringify(afterLate));

    // ---------- o2：pause(#3) 后 resume(#4)，先把 resume 送到 ----------
    const o2Pause = harness.recordDecisionOnly(rid, { type: 'pause', targetNodeId: 'o2', reason: '先发：暂停' })[0];
    const o2Resume = harness.recordDecisionOnly(rid, { type: 'resume', targetNodeId: 'o2', reason: '后发：恢复' })[0];
    ok('o2 两条决定的下发序号按节点独立从 1 递增为 1/2',
      o2Pause.targetSeq === 1 && o2Resume.targetSeq === 2, `targetSeq=${o2Pause.targetSeq}/${o2Resume.targetSeq}`);
    const staged2 = await harness.dispatchDecisionRecord(o2Resume);
    ok('后发 resume(#2) 先到 → 暂存未执行（控制端 pending）', staged2 === false);
    ok('暂存期间 o2 尚未被暂停（决定未提前生效）', (await harness.nodeRawState('o2', rid)).paused === false);
    const applied2 = await harness.dispatchDecisionRecord(o2Pause);
    ok('先发 pause(#1) 到达 → 先暂停，再按序补执行 resume(#2)', applied2 === true);
    const o2Final = await harness.nodeRawState('o2', rid);
    ok('按 1→2 顺序生效：暂停后紧接着恢复，最终回到暂停前已启用阶段',
      o2Final.paused === false && o2Final.phase === 'enabled' && o2Final.lastDecisionSeq === 2,
      `paused=${o2Final.paused}, phase=${o2Final.phase}, lastDecisionSeq=${o2Final.lastDecisionSeq}`);
    const d2p = harness.control.detail(rid).decisions.find((d) => d.seq === o2Pause.seq)!.delivery.o2;
    const d2r = harness.control.detail(rid).decisions.find((d) => d.seq === o2Resume.seq)!.delivery.o2;
    ok('o2 的 pause/resume 均被逐条确认', d2p.status === 'confirmed' && d2r.status === 'confirmed', JSON.stringify({ p: d2p, r: d2r }));
  } finally {
    await harness.closeAll();
  }
}

async function drillLostReceipt(): Promise<void> {
  console.log('\n================ 复现二：回执丢失 + 两端先后重启 → 补回真实结果 ================');
  const { pack, segmentSize } = buildEqualTwoSegmentPack(256);
  const harness = await ClusterHarness.create({ nodeIds: ['x'], transferDelayMs: 0, heartbeatIntervalMs: 300, quiet: true });
  try {
    const rid = (await harness.submit(pack, segmentSize, [{ id: 'b1', order: 1, nodeIds: ['x'] }])).releaseId;
    const source = await harness.startSource(pack, segmentSize, rid);
    await prepareNode(harness, 'x', rid, source, pack.version);
    source.setOnline(false);

    // 1) 节点离线时记录两条决定（只落盘、不推送）→ 控制端 pending
    await harness.stopNode('x');
    const pause = harness.recordDecisionOnly(rid, { type: 'pause', targetNodeId: 'x', reason: '丢回执复现：先暂停' })[0];
    const rb = harness.recordDecisionOnly(rid, { type: 'rollback', targetNodeId: 'x', reason: '丢回执复现：再回退' })[0];
    const pend1 = harness.control.detail(rid).decisions.find((d) => d.seq === pause.seq)!.delivery.x;
    const pend2 = harness.control.detail(rid).decisions.find((d) => d.seq === rb.seq)!.delivery.x;
    ok('两条决定均已记录且控制端待确认 pending',
      pend1.status === 'pending' && pend2.status === 'pending' && pause.targetSeq === 1 && rb.targetSeq === 2,
      `p1=${pend1.status}, p2=${pend2.status}, targetSeq=${pause.targetSeq}/${rb.targetSeq}`);

    // 2) 控制端关停（回执无处送达）；节点带原数据目录重启并按序直接执行两条决定
    await harness.control.close();
    await harness.startNode('x', { waitForControl: false });
    const d1 = await harness.deliverDecisionDirect('x', pause);
    const d2 = await harness.deliverDecisionDirect('x', rb);
    ok('控制端失联时节点仍能按序直接执行两条决定', d1.applied === true && d2.applied === true);
    const xState = await harness.nodeRawState('x', rid);
    ok('节点本地先暂停再回退，最终回退到发布前版本',
      xState.phase === 'rolled-back' && xState.effectiveVersion === BASELINE_PACK.version && xState.lastDecisionSeq === 2,
      `phase=${xState.phase}, effective=${xState.effectiveVersion}`);
    const logPause = xState.decisionLog?.[String(pause.seq)];
    const logRb = xState.decisionLog?.[String(rb.seq)];
    ok('节点逐条持久化真实执行结果（暂停=paused，回退=带恢复版本）',
      logPause?.phase === 'paused' && logRb?.phase === 'rolled-back' && logRb?.restoredVersion === BASELINE_PACK.version,
      JSON.stringify({ pause: logPause, rb: logRb }));
    const appliedAtPause = logPause?.appliedAt;
    const appliedAtRb = logRb?.appliedAt;
    // 此时节点会尝试回执但控制端已关停 → 两条回执均丢失
    const stillPending = harness.control.store.decisions.get(rid) ?? [];
    ok('控制端两条决定仍停留在 pending（回执确实丢失，未被确认）',
      stillPending.find((d) => d.seq === pause.seq)?.delivery.x?.status === 'pending' &&
      stillPending.find((d) => d.seq === rb.seq)?.delivery.x?.status === 'pending');

    // 3) 两端先后重启：先重启控制端（旧回执状态从磁盘恢复 pending），再重启节点
    await harness.restartControl();
    await harness.waitFor(
      () => Promise.resolve(harness.control.detail(rid).decisions.filter((d) => d.targetNodeId === 'x').every((d) => d.delivery.x?.status === 'confirmed')),
      6000,
      '控制端重启后节点逐条补回执',
    );
    const afterControlRestart = harness.control.detail(rid).decisions;
    const cPause = afterControlRestart.find((d) => d.seq === pause.seq)!.delivery.x;
    const cRb = afterControlRestart.find((d) => d.seq === rb.seq)!.delivery.x;
    ok('控制端重启后逐条补回真实结果（pause=paused，rollback=恢复版本）',
      cPause.status === 'confirmed' && cPause.phase === 'paused' &&
      cRb.status === 'confirmed' && cRb.restoredVersion === BASELINE_PACK.version && cRb.phase === 'rolled-back',
      JSON.stringify({ pause: cPause, rb: cRb }));

    await harness.restartNode('x');
    await harness.waitFor(
      () => Promise.resolve(harness.control.detail(rid).decisions.filter((d) => d.targetNodeId === 'x').every((d) => d.delivery.x?.status === 'confirmed')),
      6000,
      '节点重启后回执仍为真实结果',
    );
    const afterNodeRestart = harness.control.detail(rid).decisions;
    const nPause = afterNodeRestart.find((d) => d.seq === pause.seq)!.delivery.x;
    const nRb = afterNodeRestart.find((d) => d.seq === rb.seq)!.delivery.x;
    ok('节点重启后控制端仍逐条确认真实结果（未退回 pending）',
      nPause.status === 'confirmed' && nRb.status === 'confirmed' && nRb.restoredVersion === BASELINE_PACK.version,
      JSON.stringify({ pause: nPause, rb: nRb }));

    // 4) 已执行决定只补回执，不重复执行
    const xAfterRestart = await harness.nodeRawState('x', rid);
    const logAfterPause = xAfterRestart.decisionLog?.[String(pause.seq)];
    const logAfterRb = xAfterRestart.decisionLog?.[String(rb.seq)];
    ok('已执行的两条决定只补回执：执行时刻不变（未重复执行）',
      logAfterPause?.appliedAt === appliedAtPause && logAfterRb?.appliedAt === appliedAtRb &&
      logAfterRb?.restoredVersion === BASELINE_PACK.version,
      `${appliedAtRb} → ${logAfterRb?.appliedAt}`);
    ok('两端重启后节点仍运行发布前规则',
      (await harness.validateNode('x', SAME_INPUT_BEFORE_AFTER)).version === BASELINE_PACK.version);
  } finally {
    await harness.closeAll();
  }
}

async function main(): Promise<void> {
  const dataRoot = resolve(process.cwd(), '.data', 'decision-fault');
  rmSync(dataRoot, { recursive: true, force: true });
  const t0 = Date.now();
  console.log('################################################################');
  console.log('#  决策投递故障复现：乱序到达 / 回执丢失 + 两端先后重启');
  console.log(`#  数据根目录: ${dataRoot}`);
  console.log('################################################################');
  await drillOutOfOrder();
  await drillLostReceipt();
  const elapsed = Date.now() - t0;
  console.log('\n################################################################');
  console.log(`#  复现完成：检查 ${checks} 项，失败 ${failures} 项，耗时 ${(elapsed / 1000).toFixed(2)}s（预算 80s）`);
  console.log(`#  RESULT: ${failures === 0 && elapsed < 80_000 ? 'PASS —— 乱序与丢回执均按预期处理' : 'FAIL'}`);
  console.log('################################################################');
  process.exit(failures === 0 && elapsed < 80_000 ? 0 : 1);
}

main().catch((err) => {
  console.error('故障复现夹具致命错误:', err);
  process.exit(2);
});
