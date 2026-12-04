/**
 * 本地故障夹具 / 接力演练脚本：npm run fixture
 *
 * 用真实 HTTP 服务在本机拉起 1 个控制端 + 5 个节点 + 1 个规则源，
 * 按题目验收场景注入：源端关停、两后批节点各持一段、等速两轮接力、
 * 逐台启用与切版前后同输入对比、损坏分段补传、缺段等待与源恢复、
 * 暂停/回退、进程重启接续。全程打印可读时间线，结束给出结论与数据目录。
 */
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { ClusterHarness } from '../src/harness/ClusterHarness';
import {
  BASELINE_PACK,
  SAME_INPUT_BEFORE_AFTER,
  buildEqualTwoSegmentPack,
  buildFourSegmentPack,
} from '../src/domain/rules';
import type { RoundReport } from '../src/shared/types';

let checks = 0;
let failures = 0;
function ok(name: string, cond: boolean, detail = ''): void {
  checks += 1;
  if (cond) console.log(`  [PASS] ${name}`);
  else {
    failures += 1;
    console.log(`  [FAIL] ${name} ${detail}`);
  }
}

function printRoundTable(report: RoundReport): void {
  console.log(`    第 ${report.round} 轮（${report.elapsedMs}ms）传输明细：`);
  if (report.executed.length === 0) console.log('      （本轮无可安排传输）');
  for (const e of report.executed) {
    console.log(`      ${e.ok ? '✅' : '❌'} ${e.from} → ${e.to}  段#${e.index}（${e.reason}）${e.ready ? '  · 接收方已齐包' : ''}${e.error ? `  error=${e.error}` : ''}`);
  }
  for (const u of report.unfulfillable) {
    console.log(`      ⏳ 等待补齐：${u.nodeId} 缺段#${u.index}，集群内暂无完好副本`);
  }
}

async function drillEqualSpeedRelay(dataRoot: string): Promise<string> {
  console.log('\n================ 演练一：断源等速接力（验收主场景） ================');
  const { pack, segmentSize } = buildEqualTwoSegmentPack(256);
  const harness = await ClusterHarness.create({
    nodeIds: ['c1', 'c2', 'c3', 'l1', 'l2'],
    dataRoot: resolve(dataRoot, 'equal-speed'),
    transferDelayMs: 25,
    heartbeatIntervalMs: 500,
    quiet: false,
  });
  try {
    const batches = [
      { id: 'batch-current', order: 1, nodeIds: ['c1', 'c2', 'c3'] },
      { id: 'batch-later', order: 2, nodeIds: ['l1', 'l2'] },
    ];
    const submitted = await harness.submit(pack, segmentSize, batches);
    const rid = submitted.releaseId;
    console.log(`\n[时间线] 发布已提交: ${rid} 版本=${pack.version} 每段=${segmentSize}B 共 2 段（两段等大）`);

    const source = await harness.startSource(pack, segmentSize, rid);
    await harness.assignToSourcePrefetch('l1', source, rid, [0]);
    await harness.assignToSourcePrefetch('l2', source, rid, [1]);
    console.log('[时间线] 维护窗口内后批提前收包：l1 持有段#0，l2 持有段#1（合起来是整包）');
    console.log('[故障注入] 源端维护窗口结束，关停规则源（setOnline=false）');
    source.setOnline(false);

    console.log('\n[切版前] 用同一输入调用当前批三节点校验入口：');
    for (const id of ['c1', 'c2', 'c3']) {
      const r = await harness.validateNode(id, SAME_INPUT_BEFORE_AFTER);
      console.log(`   ${id}: version=${r.version} decision=${r.decision} violations=${r.violations.map((v) => v.ruleId).join(',') || '—'}`);
      ok(`${id} 切版前运行旧规则并放行`, r.decision === 'allow' && r.version === BASELINE_PACK.version);
    }

    console.log('\n[接力] 开始等速轮次调度（一段=一轮，每节点每轮最多发一段）');
    const r1 = await harness.runner.runRound(rid, 1);
    printRoundTable(r1);
    const r2 = await harness.runner.runRound(rid, 2);
    printRoundTable(r2);

    const states = await Promise.all(['c1', 'c2', 'c3'].map((id) => harness.nodeState(id, rid)));
    const readyAfter2 = states.every((s) => s.ready);
    ok('第二轮传完后 c1/c2/c3 全部具备启用条件', readyAfter2, states.map((s) => `${s.nodeId}=${s.ready}`).join(','));
    ok('两轮内完成当前批接力（接力速度验收：rounds=2）', r1.executed.length === 2 && r2.executed.length === 4);
    ok('第二轮 c3 同时从 l1/l2 两个对端收段',
      r2.executed.some((e) => e.to === 'c3' && e.index === 0) && r2.executed.some((e) => e.to === 'c3' && e.index === 1));

    console.log('\n[切换] 运维对当前批逐台启用（每台启用后立即用同一输入复验）：');
    for (const id of ['c1', 'c2', 'c3']) {
      await harness.enableNode(rid, id);
      const r = await harness.validateNode(id, SAME_INPUT_BEFORE_AFTER);
      console.log(`   ${id} 启用后: effective=${r.version} decision=${r.decision} violations=${r.violations.map((v) => v.ruleId).join(',')}`);
      ok(`${id} 切版后同一输入被新规则拒绝`, r.decision === 'deny' && r.version === pack.version);
    }

    console.log('\n[后批] 第 3 轮补齐 l1/l2，并在当前批全部生效后切换：');
    const r3 = await harness.runner.runRound(rid, 3);
    printRoundTable(r3);
    await harness.enableNode(rid, 'l1');
    await harness.enableNode(rid, 'l2');
    const l1v = await harness.validateNode('l1', SAME_INPUT_BEFORE_AFTER);
    ok('后批 l1/l2 完成切换且行为已更新', l1v.decision === 'deny');

    console.log('\n[故障注入] 损坏 c3 落盘段#0 → 重启 c3（巡检发现损坏）→ 同伴只补损坏段：');
    harness.corruptSegmentFile('c3', rid, 0);
    await harness.restartNode('c3');
    const afterCorrupt = await harness.nodeState('c3', rid);
    ok('c3 重启后识别段#0 损坏', afterCorrupt.corrupt.includes(0));
    const repair = await harness.runner.runRound(rid, 4);
    printRoundTable(repair);
    const c3Repaired = await harness.nodeState('c3', rid);
    ok('损坏段经接力补传后 c3 恢复 ready（生效版本保持 v2）', c3Repaired.ready && c3Repaired.effectiveVersion === pack.version);

    console.log(`\n[持久化] 本演练数据目录: ${harness.root}`);
    console.log('  可查看 control/releases、nodes/<id>/segments、nodes/<id>/packs 与 state.json；');
    console.log('  重新运行本夹具会重建目录；手动启动的服务可用 scripts/start-demo.sh。');
    return harness.root;
  } finally {
    await harness.closeAll();
  }
}

async function drillWaitingAndRecovery(dataRoot: string): Promise<void> {
  console.log('\n================ 演练二：缺段等待 → 源恢复续跑同一发布 ================');
  const { pack, segmentSize } = buildFourSegmentPack(128);
  const harness = await ClusterHarness.create({
    nodeIds: ['w1', 'w2'],
    dataRoot: resolve(dataRoot, 'wait-recover'),
    transferDelayMs: 0,
    heartbeatIntervalMs: 500,
    quiet: false,
  });
  try {
    const rid = (await harness.submit(pack, segmentSize, [{ id: 'b1', order: 1, nodeIds: ['w1', 'w2'] }])).releaseId;
    const source = await harness.startSource(pack, segmentSize, rid);
    await harness.assignToSourcePrefetch('w1', source, rid, [0]);
    console.log('[时间线] 源端在线时仅 w1 收到段#0；随后源端关停');
    source.setOnline(false);

    const r1 = await harness.runner.runRound(rid, 1);
    printRoundTable(r1);
    ok('无副本缺段进入等待补齐列表', r1.unfulfillable.length >= 6);
    const oldRule = await harness.validateNode('w1', SAME_INPUT_BEFORE_AFTER);
    ok('未收齐节点继续跑旧规则', oldRule.decision === 'allow' && oldRule.version === BASELINE_PACK.version);

    console.log('[故障恢复] 规则源恢复在线，接着跑同一次发布（不新建 release）');
    source.setOnline(true);
    const f1 = await harness.assignToSourcePrefetch('w1', source, rid, [1, 2, 3]);
    const f2 = await harness.assignToSourcePrefetch('w2', source, rid, [1, 2, 3]);
    ok('w1/w2 只补缺失段 1/2/3 并齐包', f1.ready && f2.ready && f1.fetched.join() === '1,2,3' && f2.fetched.join() === '1,2,3');
    await harness.enableNode(rid, 'w1');
    await harness.enableNode(rid, 'w2');
    const after = await harness.validateNode('w2', SAME_INPUT_BEFORE_AFTER);
    ok('同一次发布补齐切换后行为更新', after.decision === 'deny' && after.version === pack.version);
  } finally {
    await harness.closeAll();
  }
}

async function drillPauseRollback(dataRoot: string): Promise<void> {
  console.log('\n================ 演练三：暂停 / 回退 / 离线补做 ================');
  const { pack, segmentSize } = buildEqualTwoSegmentPack(256);
  const harness = await ClusterHarness.create({
    nodeIds: ['z1', 'z2', 'z3'],
    dataRoot: resolve(dataRoot, 'pause-rollback'),
    transferDelayMs: 0,
    heartbeatIntervalMs: 500,
    quiet: false,
  });
  try {
    const rid = (await harness.submit(pack, segmentSize, [{ id: 'b1', order: 1, nodeIds: ['z1', 'z2', 'z3'] }])).releaseId;
    const source = await harness.startSource(pack, segmentSize, rid);
    for (const id of ['z1', 'z2', 'z3']) await harness.assignToSourcePrefetch(id, source, rid, [0, 1]);
    source.setOnline(false);
    for (const id of ['z1', 'z2', 'z3']) await harness.enableNode(rid, id);
    console.log('[时间线] 三节点均已切到新版');

    console.log('[操作] 对 z1 下发暂停并等待确认：');
    const pause = await harness.decision(rid, { type: 'pause', targetNodeId: 'z1', reason: '夹具演练暂停' });
    ok('z1 确认暂停决定', pause[0].delivery.z1.status === 'confirmed');
    const pausedResult: { blocked: boolean; code?: string } = await harness
      .enableNode(rid, 'z1')
      .then(() => ({ blocked: false }))
      .catch((e: Error & { code?: string }) => ({ blocked: true, code: e.code }));
    ok('暂停期间 z1 启用被拦截（paused）', pausedResult.blocked && pausedResult.code === 'paused', JSON.stringify(pausedResult));

    console.log('[操作] 对 z2 下发回退；z3 先离线再下发回退，重连后补做：');
    const rb2 = await harness.decision(rid, { type: 'rollback', targetNodeId: 'z2' });
    ok('z2 确认回退并恢复基线版本', rb2[0].delivery.z2.status === 'confirmed' && rb2[0].delivery.z2.restoredVersion === BASELINE_PACK.version);
    const v2 = await harness.validateNode('z2', SAME_INPUT_BEFORE_AFTER);
    ok('z2 校验入口恢复旧规则（同一输入 allow）', v2.decision === 'allow');

    await harness.stopNode('z3');
    const rb3 = await harness.decision(rid, { type: 'rollback', targetNodeId: 'z3' });
    ok('z3 离线时回退决定 pending', rb3[0].delivery.z3.status === 'pending');
    await harness.restartNode('z3');
    await harness.waitFor(async () => (await harness.nodeState('z3', rid)).phase === 'rolled-back', 6000, 'z3 补做回退');
    const v3 = await harness.validateNode('z3', SAME_INPUT_BEFORE_AFTER);
    ok('z3 重连补做回退后恢复旧规则', v3.decision === 'allow');

    console.log('[操作] 恢复 z1 暂停并重新启用：');
    await harness.decision(rid, { type: 'resume', targetNodeId: 'z1' });
    await harness.enableNode(rid, 'z1');
    const v1 = await harness.validateNode('z1', SAME_INPUT_BEFORE_AFTER);
    ok('z1 恢复后切回新版并拒绝旧输入', v1.decision === 'deny');
  } finally {
    await harness.closeAll();
  }
}

async function main(): Promise<void> {
  const dataRoot = resolve(process.cwd(), '.data', 'fixture');
  rmSync(dataRoot, { recursive: true, force: true });
  console.log('################################################################');
  console.log('#  园区设备接入服务 · 规则包分批发布 本地故障夹具演练');
  console.log(`#  数据根目录: ${dataRoot}`);
  console.log('################################################################');
  const t0 = Date.now();
  await drillEqualSpeedRelay(dataRoot);
  await drillWaitingAndRecovery(dataRoot);
  await drillPauseRollback(dataRoot);
  console.log('\n################################################################');
  console.log(`#  夹具演练完成：检查 ${checks} 项，失败 ${failures} 项，耗时 ${((Date.now() - t0) / 1000).toFixed(2)}s`);
  console.log('#  接下来可运行 npm test 查看完整验收；或 bash scripts/start-demo.sh 手动启动');
  console.log('################################################################');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('夹具演练致命错误:', err);
  process.exit(2);
});
