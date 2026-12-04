/**
 * 园区规则发布中间件 · 本地验收测试（一条命令：npm test）
 *
 * 覆盖：
 *  1. 等速接力：断源时两个后批节点各持一段（等大、合为整包），当前批三节点为空；
 *     每节点每轮最多发一段、可边发边收、可同时多收；第二轮后当前批全部 ready 并逐台切换；
 *     切版前后用同一输入调用各节点校验入口，行为按预期变化；批次闸门与后批提前收包。
 *  2. 缺段无副本 → 继续旧规则并显示等待补齐；源恢复后同一次发布续跑，只补缺失段。
 *  3. 损坏分段只补损坏；控制端/节点重启后凭本地文件接续同一次发布。
 *  4. 暂停确认后可继续收包但不能切换；恢复确认后才能切换。
 *  5. 回退以节点确认收到决定为界；回退后恢复发布前规则；离线节点重连补做回退；
 *     控制端失联时节点仍可凭本地快照切回。
 *  6. 发布中途席位交接：已注册备用节点替换尚未启用的旧目标（同发布/批次/清单）；
 *     旧机独有段在单路外传下接力到替补并验真落盘后才确认下线；交接中席位冻结；
 *     重启控制端/旧机并重试原申请后同席仅一个成员（幂等）；旧机迟到启用在控制端与
 *     节点本地均被拒；旧机下线后同发布继续补齐、逐台启用，后批闸门等替补实际生效。
 *
 * 运行：npm test（先 tsc 构建，再 node dist/test/acceptance.js）。
 */
import { ClusterHarness } from '../src/harness/ClusterHarness';
import { ApiError } from '../src/control/ControlServer';
import { walkFiles } from '../src/shared/persistence';
import { buildReleasePackage } from '../src/node/NodeStore';
import { sha256 } from '../src/shared/util';
import { readFileSync } from 'node:fs';
import {
  BASELINE_PACK,
  HEALTHY_INPUT,
  LEGACY_TYPE_INPUT,
  SAME_INPUT_BEFORE_AFTER,
  buildEqualTwoSegmentPack,
  buildFourSegmentPack,
} from '../src/domain/rules';
import type { RoundReport, SeatHandover, ValidateResult } from '../src/shared/types';

const startedAt = Date.now();
let passed = 0;
let failed = 0;
const failureNames: string[] = [];

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failureNames.push(name);
    console.log(`  ✗ ${name}${detail ? `  → ${detail}` : ''}`);
  }
}

async function section(title: string, fn: () => Promise<void>): Promise<void> {
  console.log(`\n────────────────────────────────────────────────────────`);
  console.log(`▌ ${title}`);
  console.log(`────────────────────────────────────────────────────────`);
  try {
    await fn();
  } catch (err) {
    failed += 1;
    failureNames.push(`${title}（场景异常）`);
    console.log(`  💥 场景抛出异常: ${(err as Error).message}`);
    console.log((err as Error).stack?.split('\n').slice(0, 6).join('\n'));
  }
}

function edgeKeys(report: RoundReport): string[] {
  return report.executed.map((e) => `${e.from}>${e.to}:${e.index}`).sort();
}

async function expectApiCode(p: Promise<unknown>, code: string, label: string): Promise<void> {
  try {
    await p;
    check(label, false, '应当被拒绝但调用成功');
  } catch (err) {
    const apiErr = err as ApiError;
    check(label, apiErr.code === code, `期望错误码 ${code}，实际 ${apiErr.code ?? (err as Error).message}`);
  }
}

async function main(): Promise<void> {
  console.log('============================================================');
  console.log(' 园区设备接入 · 规则包分批发布 / 断源接力 本地验收');
  console.log(` 时间: ${new Date().toISOString()}`);
  console.log('============================================================');

  // ============================================================
  // 场景 1：等速接力核心验收
  // ============================================================
  await section('场景 1 ｜ 等速接力：第二轮传完，当前批三节点全部具备启用条件并完成切换', async () => {
    const { pack, segmentSize } = buildEqualTwoSegmentPack(256);
    const built = buildReleasePackage('rel-fixture', pack, segmentSize);
    check(`规则包被切成 2 段且两段等大（各 ${segmentSize}B，合起来 ${built.packBytes.length}B 整包）`,
      built.manifest.segmentCount === 2 &&
      built.manifest.segments[0].size === segmentSize &&
      built.manifest.segments[1].size === segmentSize &&
      built.packBytes.length === segmentSize * 2,
      `segments=${built.manifest.segmentCount}, sizes=${built.manifest.segments.map((s) => s.size).join('/')}`);

    const harness = await ClusterHarness.create({
      nodeIds: ['c1', 'c2', 'c3', 'l1', 'l2'],
      transferDelayMs: 12, // 本地等速：每传一段固定一轮耗时
      heartbeatIntervalMs: 300,
      quiet: true,
    });
    let rid = '';
    try {
      const batches = [
        { id: 'batch-current', order: 1, nodeIds: ['c1', 'c2', 'c3'], label: '当前批（逐台启用）' },
        { id: 'batch-later', order: 2, nodeIds: ['l1', 'l2'], label: '后批（可提前收包）' },
      ];
      const submitted = await harness.submit(pack, segmentSize, batches);
      rid = submitted.releaseId;
      check('控制端提交成功并向 5 个节点下发清单', submitted.assignments.every((a) => a.ok),
        submitted.assignments.filter((a) => !a.ok).map((a) => `${a.nodeId}:${a.error}`).join('; '));

      // 维护窗口内源端在线：后批两节点提前收包，各持一段
      const source = await harness.startSource(pack, segmentSize, rid);
      const pre1 = await harness.assignToSourcePrefetch('l1', source, rid, [0]);
      const pre2 = await harness.assignToSourcePrefetch('l2', source, rid, [1]);
      check('后批 l1 已校验落盘段#0', pre1.fetched.includes(0));
      check('后批 l2 已校验落盘段#1', pre2.fetched.includes(1));

      // 源端关停
      source.setOnline(false);
      check('源端关停后分段接口返回 503', (await harness.http.get(`${source.baseUrl}/segments/0`)).status === 503);

      // 切版前：同一输入调用三个当前批节点的校验入口，均为发布前旧规则
      const before: ValidateResult[] = await Promise.all(
        ['c1', 'c2', 'c3'].map((id) => harness.validateNode(id, SAME_INPUT_BEFORE_AFTER)),
      );
      check('切版前同一输入在 c1/c2/c3 上全部 allow（基线 ' + BASELINE_PACK.version + '）',
        before.every((r) => r.decision === 'allow' && r.version === BASELINE_PACK.version),
        JSON.stringify(before.map((r) => `${r.version}:${r.decision}`)));
      for (const id of ['c1', 'c2', 'c3']) {
        const st = await harness.nodeState(id, rid);
        check(`断源瞬间当前批 ${id} 未收到任何内容`, st.have.length === 0 && !st.ready, `have=[${st.have}]`);
      }

      // 批次闸门：当前批尚未全部实际生效时，后批 l1 即使想切换也被拒
      await expectApiCode(harness.enableNode(rid, 'l1'), 'batch-gate', '前批未全部生效时禁止切换后批（批次闸门）');

      // —— 第一轮 ——
      const r1 = await harness.runner.runRound(rid, 1);
      check('第 1 轮执行 2 段传输且全部成功', r1.executed.length === 2 && r1.executed.every((e) => e.ok),
        JSON.stringify(r1.executed.map((e) => `${e.from}->${e.to}#${e.index}/${e.ok}`)));
      check('第 1 轮按“分散播种”调度：l1→c1#0、l2→c2#1',
        JSON.stringify(edgeKeys(r1)) === JSON.stringify(['l1>c1:0', 'l2>c2:1']),
        edgeKeys(r1).join(' | '));
      const sendersR1 = new Set(r1.executed.map((e) => e.from));
      check('第 1 轮每个发送节点最多发一段（2 个发送者）', sendersR1.size === 2 && r1.executed.length === 2);

      // —— 第二轮 ——
      const r2 = await harness.runner.runRound(rid, 2);
      check('第 2 轮执行 4 段传输且全部成功', r2.executed.length === 4 && r2.executed.every((e) => e.ok),
        JSON.stringify(r2.executed.map((e) => `${e.from}->${e.to}#${e.index}/${e.ok}`)));
      const relayView2 = harness.control.detail(rid).release.relayStatus;
      check('控制端持久化第 2 轮接力视图且无等待缺段', relayView2?.round === 2 && (relayView2?.unfulfillable.length ?? -1) === 0,
        JSON.stringify(relayView2?.unfulfillable));
      check('第 2 轮接力路径：c1↔c2 互换补齐，l1/l2 向 c3 各推一段',
        JSON.stringify(edgeKeys(r2)) === JSON.stringify(['c1>c2:0', 'c2>c1:1', 'l1>c3:0', 'l2>c3:1']),
        edgeKeys(r2).join(' | '));
      check('c3 在同一轮同时从 l1、l2 两个对端收齐两段（可同时多收）',
        r2.executed.some((e) => e.to === 'c3' && e.from === 'l1' && e.index === 0 && e.ok) &&
        r2.executed.some((e) => e.to === 'c3' && e.from === 'l2' && e.index === 1 && e.ok));
      const sendersR2 = new Set(r2.executed.map((e) => e.from));
      check('第 2 轮 4 个发送者各只发一段（每节点每轮最多发一段）', sendersR2.size === 4);
      const roundWallMs = r1.elapsedMs + r2.elapsedMs;
      console.log(`    ℹ 等速两轮逻辑轮次=2；两轮实测墙钟 ${roundWallMs}ms（每段固定 ${12}ms 等速延迟，轮内并发）`);

      // 第二轮传完：当前批三节点全部具备启用条件
      const after2 = await Promise.all(['c1', 'c2', 'c3'].map((id) => harness.nodeState(id, rid)));
      check('第二轮传完后 c1/c2/c3 全部 ready（分段齐 + 整包哈希校验通过）',
        after2.every((s) => s.ready && s.have.length === 2 && s.phase === 'ready'),
        after2.map((s) => `${s.nodeId}:ready=${s.ready},have=[${s.have}]`).join('; '));
      check('此时三节点实际生效版本仍是旧规则（未启用不切版）',
        after2.every((s) => s.effectiveVersion === BASELINE_PACK.version));

      // —— 当前批逐台启用，每台切换后立刻用同一输入验证 ——
      for (const id of ['c1', 'c2', 'c3']) {
        const en = await harness.enableNode(rid, id);
        check(`运维逐台启用 ${id} → 实际生效 ${pack.version}`, en.effectiveVersion === pack.version && en.phase === 'enabled',
          JSON.stringify(en));
        const afterSame = await harness.validateNode(id, SAME_INPUT_BEFORE_AFTER);
        check(`同一输入在 ${id} 切版后由 allow 变 deny（命中新规则 min-firmware-2）`,
          afterSame.decision === 'deny' &&
          afterSame.version === pack.version &&
          afterSame.violations.some((v) => v.ruleId === 'min-firmware-2'),
          JSON.stringify(afterSame.violations));
        const healthy = await harness.validateNode(id, HEALTHY_INPUT);
        check(`回归输入在 ${id} 新版下仍 allow`, healthy.decision === 'allow' && healthy.version === pack.version);
        const legacy = await harness.validateNode(id, LEGACY_TYPE_INPUT);
        check(`新规则对 legacy- 旧型号在 ${id} 上拦截`, legacy.decision === 'deny' && legacy.violations.some((v) => v.ruleId === 'deny-legacy-type'));
      }

      // 运维视图：控制端详情可分别看到各节点进度与实际生效版本
      const detail = harness.control.detail(rid);
      const viewOk = ['c1', 'c2', 'c3'].every((id) => detail.release.reported[id]?.phase === 'enabled' && detail.release.reported[id]?.effectiveVersion === pack.version);
      check('控制端可分别查看 c1/c2/c3 收包进度与实际生效版本', viewOk);
      const httpDetail = await harness.http.get(`${harness.control.baseUrl}/api/releases/${rid}`);
      check('控制端 HTTP 详情接口可读', httpDetail.status === 200 && (httpDetail.json as { ok: boolean }).ok === true);

      // —— 后批提前收包的剩余段：第 3 轮补齐 l1/l2；前批已全部生效，闸门放行 ——
      const r3 = await harness.runner.runRound(rid, 3);
      check('第 3 轮补齐后批 l1/l2 缺失段（c1→l1#1、c2→l2#0）',
        edgeKeys(r3).includes('c1>l1:1') && edgeKeys(r3).includes('c2>l2:0') && r3.executed.every((e) => e.ok),
        edgeKeys(r3).join(' | '));
      const l1st = await harness.nodeState('l1', rid);
      const l2st = await harness.nodeState('l2', rid);
      check('后批 l1/l2 也已收齐并具备启用条件（后批可提前收包）', l1st.ready && l2st.ready);
      const enL1 = await harness.enableNode(rid, 'l1');
      const enL2 = await harness.enableNode(rid, 'l2');
      check('前批全部实际生效后，后批 l1/l2 逐台切换成功', enL1.effectiveVersion === pack.version && enL2.effectiveVersion === pack.version);
      const lValidate = await harness.validateNode('l1', SAME_INPUT_BEFORE_AFTER);
      check('后批节点 l1 切换后同一输入行为同步变化', lValidate.decision === 'deny' && lValidate.version === pack.version);

      // 持久化产物确实落盘
      const files = walkFiles(harness.root);
      check('各节点分段文件与规则包快照已持久化到本地',
        files.some((f) => f.includes('c3') && f.includes('segments') && f.endsWith('seg-0.bin')) &&
        files.some((f) => f.includes('packs') && f.includes(pack.version)) &&
        files.some((f) => f.includes('control') && f.includes('releases') && f.endsWith('.json')),
        `root=${harness.root}`);
      console.log(`    ℹ 夹具持久化目录: ${harness.root}`);

      // 资源约束：同一节点并发收到两个外传请求时，节点侧出站互斥保证“同时最多向一个对端传包”
      const concurrentSends = await Promise.all([0, 1].map((index) =>
        harness.http.postJson<{ ok: boolean }>(`${harness.baseUrlOf('c1')}/agent/relay/send`, {
          toBaseUrl: harness.baseUrlOf('c2'),
          releaseId: rid,
          index,
        }),
      ));
      check('c1 并发两个外传任务被出站互斥串行化且均成功（每服务同时至多一个传包）',
        concurrentSends.every((r) => r.status === 200 && r.json?.ok === true),
        concurrentSends.map((r) => `${r.status}:${r.text.slice(0, 80)}`).join(' | '));
      const c1Health = await harness.http.get(`${harness.baseUrlOf('c1')}/health`);
      check('传包结束后 c1 出站占用标志复位，日常校验入口不受影响',
        c1Health.status === 200 && (c1Health.json as { outboundActive: boolean }).outboundActive === false);
    } finally {
      await harness.closeAll();
    }
    void rid;
  });

  // ============================================================
  // 场景 2：缺段无副本 → 等待；源恢复 → 同一次发布续跑
  // ============================================================
  await section('场景 2 ｜ 缺段暂无副本：继续旧规则并等待补齐；来源恢复后接续同一次发布', async () => {
    const { pack, segmentSize } = buildFourSegmentPack(128);
    const harness = await ClusterHarness.create({ nodeIds: ['w1', 'w2'], transferDelayMs: 0, heartbeatIntervalMs: 300, quiet: true });
    try {
      const batches = [{ id: 'b1', order: 1, nodeIds: ['w1', 'w2'] }];
      const submitted = await harness.submit(pack, segmentSize, batches);
      const rid = submitted.releaseId;
      const source = await harness.startSource(pack, segmentSize, rid);
      await harness.assignToSourcePrefetch('w1', source, rid, [0]); // 只有 w1 持段#0
      source.setOnline(false);

      const r1 = await harness.runner.runRound(rid, 1);
      const waiting = r1.unfulfillable;
      check('集群内无副本的缺段被标记为等待补齐（w1#1/#2/#3、w2#1/#2/#3）',
        waiting.some((u) => u.nodeId === 'w1' && u.index === 2 && u.reason === 'no-holder') &&
        waiting.filter((u) => u.reason === 'no-holder').length >= 6,
        JSON.stringify(waiting));
      check('控制端详情持久化“等待补齐”接力视图，运维可直接查看',
        (harness.control.detail(rid).release.relayStatus?.unfulfillable.length ?? 0) >= 6);
      check('本轮仅能接力唯一有副本的 w1→w2#0',
        r1.executed.length === 1 && edgeKeys(r1)[0] === 'w1>w2:0' && r1.executed[0].ok,
        edgeKeys(r1).join('|'));

      const w1Before = await harness.validateNode('w1', SAME_INPUT_BEFORE_AFTER);
      const w2Before = await harness.validateNode('w2', SAME_INPUT_BEFORE_AFTER);
      check('未收齐节点继续运行发布前旧规则（同一输入 allow）',
        w1Before.decision === 'allow' && w2Before.decision === 'allow' && w1Before.version === BASELINE_PACK.version);
      const w1st = await harness.nodeState('w1', rid);
      check('w1 状态保持收包中（界面语义：等待补齐）', !w1st.ready && w1st.have.length === 1);

      // 来源恢复：同一次发布、同一 releaseId，只补缺失段
      source.setOnline(true);
      const requestsAtRecovery = source.requests.length;
      const fetchW1 = await harness.assignToSourcePrefetch('w1', source, rid, [1, 2, 3]);
      check('源恢复后 w1 仅拉取缺失的 1/2/3 段', fetchW1.fetched.sort().join(',') === '1,2,3' && fetchW1.ready, JSON.stringify(fetchW1));
      const fetchW2 = await harness.assignToSourcePrefetch('w2', source, rid, [1, 2, 3]);
      check('w2 经同伴已得段#0，源恢复后只补 1/2/3', fetchW2.fetched.sort().join(',') === '1,2,3' && fetchW2.ready, JSON.stringify(fetchW2));
      const recoverySeg0Requests = source.requests.slice(requestsAtRecovery).filter((r) => r.index === 0).length;
      check('源恢复后的续传没有重复拉取完好的段#0', recoverySeg0Requests === 0, `恢复期段#0请求次数=${recoverySeg0Requests}`);

      const reFetch = await harness.assignToSourcePrefetch('w1', source, rid); // 再跑一次：全部跳过
      check('重复续传幂等：已校验落盘的 4 段全部跳过', reFetch.fetched.length === 0 && reFetch.skipped.length === 4, JSON.stringify(reFetch));

      await harness.enableNode(rid, 'w1');
      await harness.enableNode(rid, 'w2');
      const after = await Promise.all(['w1', 'w2'].map((id) => harness.validateNode(id, SAME_INPUT_BEFORE_AFTER)));
      check('补齐并启用后，同一输入在 w1/w2 上切换为新版拒绝',
        after.every((r) => r.decision === 'deny' && r.version === pack.version), JSON.stringify(after));
      check('始终是同一次发布（控制端只有 1 个 release，id 不变）', harness.control.store.releases.size === 1 && harness.control.detail(rid).release.version === pack.version);
    } finally {
      await harness.closeAll();
    }
  });

  // ============================================================
  // 场景 3：损坏段补传 + 控制端/节点重启接续
  // ============================================================
  await section('场景 3 ｜ 损坏分段只补损坏；控制端与节点重启后接续同一次发布', async () => {
    const { pack, segmentSize } = buildEqualTwoSegmentPack(256);
    const harness = await ClusterHarness.create({ nodeIds: ['p1', 'p2', 'p3'], transferDelayMs: 0, heartbeatIntervalMs: 300, quiet: true });
    try {
      const batches = [{ id: 'b1', order: 1, nodeIds: ['p1', 'p2', 'p3'] }];
      const submitted = await harness.submit(pack, segmentSize, batches);
      const rid = submitted.releaseId;
      const source = await harness.startSource(pack, segmentSize, rid);
      await harness.assignToSourcePrefetch('p1', source, rid, [0]); // p1 持段0（后被损坏）
      await harness.assignToSourcePrefetch('p3', source, rid, [0]); // p3 持完好段0
      await harness.assignToSourcePrefetch('p2', source, rid, [1]); // p2 持段1
      source.setOnline(false);

      // 注入磁盘损坏并重启 p1：启动巡检必须发现哈希不符并隔离
      harness.corruptSegmentFile('p1', rid, 0);
      await harness.restartNode('p1');
      const p1AfterRestart = await harness.nodeState('p1', rid);
      check('p1 重启后巡检发现段#0 损坏并移出可用集合',
        p1AfterRestart.corrupt.includes(0) && !p1AfterRestart.have.includes(0) && !p1AfterRestart.ready,
        `have=[${p1AfterRestart.have}] corrupt=[${p1AfterRestart.corrupt}]`);

      const r1 = await harness.runner.runRound(rid, 1);
      check('第 1 轮传输全部成功', r1.executed.every((e) => e.ok), edgeKeys(r1).join(' | '));

      // 控制端重启（同一持久化目录与端口），随后重启持有关键分段的 p2
      await harness.restartControl();
      await harness.restartNode('p2');
      await harness.waitForRegistry(['p1', 'p2', 'p3'], 5000);
      const detailAfterRestart = harness.control.detail(rid);
      check('控制端重启后发布记录与清单完整恢复，仍是同一次发布',
        detailAfterRestart.release.releaseId === rid && detailAfterRestart.release.manifest.segmentCount === 2);

      const r2 = await harness.runner.runRound(rid, 2);
      const repair = r2.executed.find((e) => e.to === 'p1' && e.index === 0);
      check('第 2 轮把损坏的 p1#0 按 corrupt 原因重新补传且成功',
        !!repair && repair.reason === 'corrupt' && repair.ok,
        JSON.stringify(r2.executed.map((e) => ({ k: `${e.from}>${e.to}:${e.index}`, reason: e.reason, ok: e.ok }))));
      check('第 2 轮同时补齐 p1 缺失的段#1',
        r2.executed.some((e) => e.to === 'p1' && e.index === 1 && e.ok));

      const finalStates = await Promise.all(['p1', 'p2', 'p3'].map((id) => harness.nodeState(id, rid)));
      check('重启与补传后 p1/p2/p3 全部 ready', finalStates.every((s) => s.ready),
        finalStates.map((s) => `${s.nodeId}:${s.ready}[${s.have}]c=[${s.corrupt}]`).join('; '));

      for (const id of ['p1', 'p2', 'p3']) {
        await harness.enableNode(rid, id);
        const r = await harness.validateNode(id, SAME_INPUT_BEFORE_AFTER);
        check(`${id} 重启接续后启用，同一输入切版为 deny`, r.decision === 'deny' && r.version === pack.version);
      }
      check('p2 重启后原有分段文件仍在（未要求重传整包）',
        walkFiles(harness.root).some((f) => f.includes(`nodes/p2/segments/${rid}`) && f.endsWith('seg-1.bin')));
    } finally {
      await harness.closeAll();
    }
  });

  // ============================================================
  // 场景 4：暂停/恢复语义
  // ============================================================
  await section('场景 4 ｜ 暂停以确认收到为界：确认后仍可收包，恢复后才能切换', async () => {
    const { pack, segmentSize } = buildEqualTwoSegmentPack(256);
    const harness = await ClusterHarness.create({ nodeIds: ['q1', 'q2'], transferDelayMs: 0, heartbeatIntervalMs: 300, quiet: true });
    try {
      const batches = [{ id: 'b1', order: 1, nodeIds: ['q1', 'q2'] }];
      const submitted = await harness.submit(pack, segmentSize, batches);
      const rid = submitted.releaseId;
      const source = await harness.startSource(pack, segmentSize, rid);
      await harness.assignToSourcePrefetch('q1', source, rid, [0, 1]);
      await harness.assignToSourcePrefetch('q2', source, rid, [0, 1]);
      source.setOnline(false);
      check('q1/q2 均已 ready', (await harness.nodeState('q1', rid)).ready && (await harness.nodeState('q2', rid)).ready);

      // 暂停 q1：推送并以节点回执为确认界
      const pauseRecs = await harness.decision(rid, { type: 'pause', targetNodeId: 'q1', reason: '维护窗口内人工暂停' });
      check('暂停决定已被 q1 确认收到（delivery=confirmed）',
        pauseRecs[0]?.delivery.q1?.status === 'confirmed' && pauseRecs[0].seq >= 1,
        JSON.stringify(pauseRecs[0]?.delivery));
      const q1Paused = await harness.nodeState('q1', rid);
      check('q1 进入已确认暂停状态', q1Paused.paused === true && q1Paused.phase === 'paused');

      await expectApiCode(harness.enableNode(rid, 'q1'), 'paused', '暂停确认后 q1 的启用被拒绝');
      const q1StillOld = await harness.validateNode('q1', SAME_INPUT_BEFORE_AFTER);
      check('暂停期间 q1 实际仍跑旧规则', q1StillOld.decision === 'allow' && q1StillOld.version === BASELINE_PACK.version);

      // q2 不受影响，可逐台切换
      await harness.enableNode(rid, 'q2');
      const q2New = await harness.validateNode('q2', SAME_INPUT_BEFORE_AFTER);
      check('未暂停的 q2 正常切换到新版并按新规则拒绝', q2New.decision === 'deny' && q2New.version === pack.version);

      // 暂停期间 q1 仍可继续收包：损坏一段 → 重启巡检 → 同伴补传修复
      harness.corruptSegmentFile('q1', rid, 0);
      await harness.restartNode('q1');
      const q1AfterCorrupt = await harness.nodeState('q1', rid);
      check('q1 重启后损坏段被识别，且暂停标记持久保留', q1AfterCorrupt.corrupt.includes(0) && q1AfterCorrupt.paused === true);
      const repairRound = await harness.runner.runRound(rid, 1);
      const repair = repairRound.executed.find((e) => e.to === 'q1' && e.index === 0);
      check('暂停状态下 q1 仍通过接力补回损坏段（收包不中断）',
        !!repair && repair.ok && repair.reason === 'corrupt', edgeKeys(repairRound).join(' | '));
      const q1Repaired = await harness.nodeState('q1', rid);
      check('补传后 q1 重新 ready，但仍保持暂停、未切版', q1Repaired.ready && q1Repaired.paused && q1Repaired.phase === 'paused');
      const q1OldDuringPause = await harness.validateNode('q1', SAME_INPUT_BEFORE_AFTER);
      check('暂停期间校验入口依旧返回旧规则结果', q1OldDuringPause.decision === 'allow');

      // 恢复决定确认后才允许切换
      const resumeRecs = await harness.decision(rid, { type: 'resume', targetNodeId: 'q1', reason: '恢复发布' });
      check('恢复决定已被 q1 确认', resumeRecs[0]?.delivery.q1?.status === 'confirmed');
      const q1Resumed = await harness.nodeState('q1', rid);
      check('q1 暂停标记清除并回到 ready', q1Resumed.paused === false && q1Resumed.phase === 'ready');
      await harness.enableNode(rid, 'q1');
      const q1New = await harness.validateNode('q1', SAME_INPUT_BEFORE_AFTER);
      check('收到恢复决定并启用后，q1 同一输入切换为 deny', q1New.decision === 'deny' && q1New.version === pack.version);
    } finally {
      await harness.closeAll();
    }
  });

  // ============================================================
  // 场景 5：回退 / 离线补做 / 失联本地切回
  // ============================================================
  await section('场景 5 ｜ 回退确认后恢复发布前规则；离线重连补做；失联也能本地切回', async () => {
    const { pack, segmentSize } = buildEqualTwoSegmentPack(256);
    const harness = await ClusterHarness.create({ nodeIds: ['r1', 'r2', 'r3', 'r4'], transferDelayMs: 0, heartbeatIntervalMs: 300, quiet: true });
    try {
      const batches = [{ id: 'b1', order: 1, nodeIds: ['r1', 'r2', 'r3', 'r4'] }];
      const submitted = await harness.submit(pack, segmentSize, batches);
      const rid = submitted.releaseId;
      const source = await harness.startSource(pack, segmentSize, rid);
      for (const id of ['r1', 'r2', 'r3', 'r4']) {
        await harness.assignToSourcePrefetch(id, source, rid, [0, 1]);
        await harness.enableNode(rid, id);
        const r = await harness.validateNode(id, SAME_INPUT_BEFORE_AFTER);
        check(`基线准备：${id} 已切到新版并拒绝旧输入`, r.decision === 'deny' && r.version === pack.version);
      }
      source.setOnline(false);

      // r2 在回退前删除分段目录：回退只依赖本地发布前快照，无需重写整包
      const { rmSync } = await import('node:fs');
      rmSync(harness.segmentFilePath('r2', rid, 0).replace(`seg-0.bin`, ''), { recursive: true, force: true });

      const rb1 = await harness.decision(rid, { type: 'rollback', targetNodeId: 'r1', reason: '规则误拦，回退' });
      const rb2 = await harness.decision(rid, { type: 'rollback', targetNodeId: 'r2', reason: '规则误拦，回退' });
      check('r1/r2 回退决定均以节点确认收到为界',
        rb1[0]?.delivery.r1?.status === 'confirmed' && rb2[0]?.delivery.r2?.status === 'confirmed' &&
        rb2[0]?.delivery.r2?.restoredVersion === BASELINE_PACK.version,
        JSON.stringify({ r1: rb1[0]?.delivery.r1, r2: rb2[0]?.delivery.r2 }));
      const v1 = await harness.validateNode('r1', SAME_INPUT_BEFORE_AFTER);
      const v2 = await harness.validateNode('r2', SAME_INPUT_BEFORE_AFTER);
      check('r1 回退后恢复并保持发布前规则（同一输入重新 allow）', v1.decision === 'allow' && v1.version === BASELINE_PACK.version);
      check('r2 即使分段目录已删除，仍凭本地快照完成回退（无需重写整包）', v2.decision === 'allow' && v2.version === BASELINE_PACK.version);
      check('r2 本地基线规则快照文件仍在', walkFiles(harness.root).some((f) => f.includes('r2') && f.includes('packs') && f.includes(BASELINE_PACK.version)));

      // r3 离线期间下发回退：投递 pending；重连后补做
      await harness.stopNode('r3');
      const rb3 = await harness.decision(rid, { type: 'rollback', targetNodeId: 'r3', reason: '离线节点补做回退' });
      check('r3 离线时回退决定挂起为 pending（不丢失）', rb3[0]?.delivery.r3?.status === 'pending', JSON.stringify(rb3[0]?.delivery.r3));
      await harness.restartNode('r3');
      await harness.waitFor(async () => {
        const st = await harness.control.fetchNodeState('r3', rid);
        return st?.phase === 'rolled-back' && st.effectiveVersion === BASELINE_PACK.version;
      }, 6000, 'r3 重连补做回退');
      const v3 = await harness.validateNode('r3', SAME_INPUT_BEFORE_AFTER);
      check('离线 r3 重连后自动补做回退，校验入口恢复旧规则', v3.decision === 'allow' && v3.version === BASELINE_PACK.version);
      const rb3After = harness.control.detail(rid).decisions.find((d) => d.seq === rb3[0].seq);
      check('控制端收到 r3 的回退回执并标记 confirmed', rb3After?.delivery.r3?.status === 'confirmed');

      // r4：控制端失联，节点仅凭本地能力切回
      await harness.control.close();
      const localRb = await harness.http.postJson(`${harness.baseUrlOf('r4')}/agent/releases/${rid}/local-rollback`, {});
      check('控制端关闭后，r4 本地回退入口仍可用', localRb.status === 200 && (localRb.json as { ok: boolean; restoredVersion: string }).restoredVersion === BASELINE_PACK.version,
        `${localRb.status} ${localRb.text.slice(0, 120)}`);
      const v4 = await harness.validateNode('r4', SAME_INPUT_BEFORE_AFTER);
      check('r4 失联后本地切回发布前规则并保持', v4.decision === 'allow' && v4.version === BASELINE_PACK.version);

      // 控制端恢复后，状态重新对账
      await harness.restartControl();
      await harness.waitFor(() => Promise.resolve(harness.control.detail(rid).release.reported.r4?.phase === 'rolled-back'), 6000, '控制端恢复后 r4 状态对账');
      check('控制端重启恢复后，r4 的 rolled-back 状态已上报对账',
        harness.control.detail(rid).release.reported.r4?.phase === 'rolled-back');
    } finally {
      await harness.closeAll();
    }
  });

  // ============================================================
  // 场景 6：发布中途席位交接（旧机 → 已注册备用节点）
  // ============================================================
  await section('场景 6 ｜ 席位交接：替补替换未启用目标、独有段单路接力验真、重启重试同席唯一成员、旧机迟到启用被拒、后批等替补生效', async () => {
    const { pack, segmentSize } = buildFourSegmentPack(128);
    const harness = await ClusterHarness.create({
      nodeIds: ['c1', 'd1', 'c2', 'l1', 'l2', 'sp1'],
      transferDelayMs: 6,
      heartbeatIntervalMs: 300,
      quiet: true,
    });
    try {
      const rid = (await harness.submit(pack, segmentSize, [
        { id: 'b-current', order: 1, nodeIds: ['c1', 'd1', 'c2'], label: '当前批（席位 d1）' },
        { id: 'b-later', order: 2, nodeIds: ['l1', 'l2'], label: '后批' },
      ])).releaseId;
      const ctl = harness.control.baseUrl;

      // 播种：d1 独有 #0/#2，c1 持 #1，c2 持 #3；随后断源
      const source = await harness.startSource(pack, segmentSize, rid);
      await harness.assignToSourcePrefetch('d1', source, rid, [0, 2]);
      await harness.assignToSourcePrefetch('c1', source, rid, [1]);
      await harness.assignToSourcePrefetch('c2', source, rid, [3]);
      source.setOnline(false);

      // 未注册的“备用节点”不允许替换
      const badReg = await harness.http.postJson<{ code?: string }>(`${ctl}/api/releases/${rid}/seat-replace`, {
        oldNodeId: 'd1',
        standbyNodeId: 'ghost-spare',
      });
      check('用未注册节点替换 → 404 standby-not-registered', badReg.status === 404 && badReg.json?.code === 'standby-not-registered', `${badReg.status} ${badReg.text.slice(0, 100)}`);

      // 原申请：控制端用已注册 sp1 替换尚未启用的 d1，沿用发布/批次/清单
      const replaceBody = { oldNodeId: 'd1', standbyNodeId: 'sp1', requestKey: 'acc-seat-handover-1', reason: '验收：旧机下线' };
      const rep = await harness.http.postJson<{ ok: boolean; handover: SeatHandover; replayed: boolean }>(
        `${ctl}/api/releases/${rid}/seat-replace`,
        replaceBody,
      );
      check('席位替换 HTTP 200 且返回交接单', rep.status === 200 && rep.json?.ok === true && !!rep.json.handover, `${rep.status} ${rep.text.slice(0, 160)}`);
      const h = rep.json!.handover;
      check('交接单锁定旧机独有段 [0,2] 与原槽位 b-current#1',
        h.status === 'requested' && h.uniqueIndexes.join(',') === '0,2' && h.seatId.endsWith('b-current#1'), JSON.stringify({ s: h.status, u: h.uniqueIndexes, seat: h.seatId }));
      const bc1 = harness.control.detail(rid).release.batches.find((b) => b.id === 'b-current')!;
      check('沿用原 release/批次 id/order/清单，席位按原槽位移交为 [c1,sp1,c2]',
        bc1.order === 1 && bc1.nodeIds.join(',') === 'c1,sp1,c2' && harness.control.detail(rid).release.manifest.segmentCount === 4,
        bc1.nodeIds.join(','));
      check('替补 sp1 收到同一清单与批次指派', (await harness.nodeState('sp1', rid)).batchId === 'b-current');
      const seatDecision = harness.control.detail(rid).decisions.find((d) => d.type === 'seat-replace');
      check('旧机 d1 收到 seat-replace 单调决策并确认，本地写入替换标记',
        !!seatDecision && seatDecision.delivery.d1?.status === 'confirmed' &&
        (await harness.nodeState('d1', rid)).seatReplaced === true &&
        (await harness.nodeState('d1', rid)).seatReplacedBy === 'sp1');

      // 交接冻结：席位不能切版（替补与旧机都被拦）
      await expectApiCode(harness.enableNode(rid, 'sp1'), 'seat-handover', '交接完成前替补启用被拒 seat-handover');
      await expectApiCode(harness.enableNode(rid, 'd1'), 'seat-replaced', '交接期间旧机经控制端启用被拒 seat-replaced');
      const directOld = await harness.http.postJson<{ code?: string }>(`${harness.baseUrlOf('d1')}/agent/releases/${rid}/enable`, {});
      check('旧机直连启用被本地持久化标记拦截（409 seat-replaced）', directOld.status === 409 && directOld.json?.code === 'seat-replaced', `${directOld.status}`);
      const earlyRetire = await harness.http.postJson<{ code?: string }>(`${ctl}/api/releases/${rid}/seat-retire`, { handoverId: h.handoverId });
      check('独有段未验真落盘前确认下线 → 409 handover-not-verified',
        earlyRetire.status === 409 && earlyRetire.json?.code === 'handover-not-verified', `${earlyRetire.status} ${earlyRetire.text.slice(0, 120)}`);

      // 旧机独有段在单路外传（节点出站互斥 + 逐段调用）下接力到替补
      for (const index of [0, 2]) {
        const send = await harness.http.postJson<{ ok: boolean }>(`${harness.baseUrlOf('d1')}/agent/relay/send`, {
          toBaseUrl: harness.baseUrlOf('sp1'),
          releaseId: rid,
          index,
        });
        check(`旧机独有段 #${index} 经 P2P 单路接力到替补并验真落盘`, send.status === 200 && send.json?.ok === true, send.text.slice(0, 140));
        harness.control.markHandoverRelayed(rid, h.handoverId, index);
      }
      const verified = await harness.control.refreshHandoverVerification(rid, h.handoverId);
      check('控制端回拉替补磁盘字节复核 [0,2] 哈希通过，交接进入 verified',
        verified.status === 'verified' && verified.verifiedIndexes.join(',') === '0,2', JSON.stringify({ s: verified.status, v: verified.verifiedIndexes }));
      const manifest = harness.control.detail(rid).release.manifest;
      check('替补磁盘上独有段文件长度/sha256 与清单完全一致',
        [0, 2].every((i) => {
          const p = harness.segmentFilePath('sp1', rid, i);
          const bytes = readFileSync(p);
          const meta = manifest.segments.find((m) => m.index === i)!;
          return bytes.length === meta.size && sha256(bytes) === meta.sha256;
        }));

      // 交接中途重启控制端与旧机，然后重试“原申请”
      await harness.restartControl();
      await harness.restartNode('d1');
      await harness.waitForRegistry(['c1', 'd1', 'c2', 'l1', 'l2', 'sp1'], 6000);
      const retry = await harness.http.postJson<{ ok: boolean; handover: SeatHandover; replayed: boolean }>(
        `${ctl}/api/releases/${rid}/seat-replace`,
        replaceBody,
      );
      check('重启后重试同一原申请：replayed=true 且返回同一交接单/幂等键',
        retry.status === 200 && retry.json?.replayed === true && retry.json.handover.handoverId === h.handoverId &&
        retry.json.handover.requestKey === replaceBody.requestKey,
        `${retry.status} ${retry.text.slice(0, 140)}`);
      const afterRetry = harness.control.detail(rid);
      const bc2 = afterRetry.release.batches.find((b) => b.id === 'b-current')!;
      check('★ 重启+重试后同一席位只留下一个成员（sp1×1，d1 移出，交接单 1 份）',
        (afterRetry.release.handovers ?? []).length === 1 &&
        bc2.nodeIds.join(',') === 'c1,sp1,c2' &&
        bc2.nodeIds.filter((x) => x === 'sp1').length === 1 &&
        !bc2.nodeIds.includes('d1'),
        `handovers=${(afterRetry.release.handovers ?? []).length} roster=[${bc2.nodeIds.join(',')}]`);
      check('旧机重启后 seatReplaced 标记与独有段库存持久保留，直连启用仍被拒',
        (await harness.nodeState('d1', rid)).seatReplaced === true &&
        (await harness.nodeState('d1', rid)).have.join(',') === '0,2');
      const directAfterRestart = await harness.http.postJson<{ code?: string }>(`${harness.baseUrlOf('d1')}/agent/releases/${rid}/enable`, {});
      check('旧机重启后迟到启用直连仍返回 409 seat-replaced', directAfterRestart.status === 409 && directAfterRestart.json?.code === 'seat-replaced');

      // 验真完成 → 确认旧机可下线；完成后迟到启用依旧被拒
      const retire = await harness.http.postJson<{ handover: SeatHandover }>(`${ctl}/api/releases/${rid}/seat-retire`, { handoverId: h.handoverId });
      const retireH = retire.json?.handover;
      check('seat-retire 确认旧机可下线，交接 completed',
        retire.status === 200 && retireH?.status === 'completed' && retireH.oldDecommissioned === true,
        `${retire.status} ${retire.text.slice(0, 120)}`);
      await expectApiCode(harness.enableNode(rid, 'd1'), 'seat-replaced', '交接完成后控制端仍拒绝旧机迟到启用');
      const directLate = await harness.http.postJson<{ code?: string }>(`${harness.baseUrlOf('d1')}/agent/releases/${rid}/enable`, {});
      check('交接完成后旧机直连迟到启用仍被本地拒绝', directLate.status === 409 && directLate.json?.code === 'seat-replaced');
      const d1Validate = await harness.validateNode('d1', SAME_INPUT_BEFORE_AFTER);
      check('旧机全程未切版：同一输入始终 allow 基线规则', d1Validate.decision === 'allow' && d1Validate.version === BASELINE_PACK.version);

      // 旧机真正下线
      await harness.stopNode('d1');
      await expectApiCode(harness.enableNode(rid, 'd1'), 'seat-replaced', '旧机离线后其启用仍被席位闸门拒绝');

      // 同一发布继续补齐当前批（不新建 release）
      const curResult = await harness.runner.runUntilReady(rid, { maxRounds: 10, roundGapMs: 2, targetNodeIds: ['c1', 'sp1', 'c2'] });
      const curStates = await Promise.all(['c1', 'sp1', 'c2'].map((id) => harness.nodeState(id, rid)));
      check('★ 旧机下线后同一发布继续补齐，c1/sp1/c2 全部 ready（4/4 + 整包校验）',
        curStates.every((s) => s.ready && s.have.length === 4),
        curStates.map((s) => `${s.nodeId}:ready=${s.ready}[${s.have}]`).join('; '));
      check('补齐在少量轮次内收敛（≤6 轮）', curResult.rounds <= 6, `rounds=${curResult.rounds}`);

      // 逐台启用 c1/c2；替补未生效前，后批闸门必须拦截并点名 sp1
      await harness.enableNode(rid, 'c1');
      await harness.enableNode(rid, 'c2');
      let gateCode = '';
      let gatePrev: unknown = null;
      try {
        await harness.enableNode(rid, 'l1');
        check('替补未实际生效时后批 l1 启用应被 batch-gate 拦截', false, '调用成功');
      } catch (err) {
        const e = err as ApiError;
        gateCode = e.code;
        gatePrev = e.extra?.previousNode;
        check('替补未实际生效时后批 l1 启用被 batch-gate 拦截', gateCode === 'batch-gate', `code=${gateCode}`);
        check('批次闸门点名等待中的替补 sp1', gatePrev === 'sp1', `previousNode=${String(gatePrev)}`);
      }

      const enSp = await harness.enableNode(rid, 'sp1');
      check('★ 替补 sp1 逐台启用成功并实际运行目标版本', enSp.effectiveVersion === pack.version && enSp.phase === 'enabled', JSON.stringify(enSp));
      const vSp = await harness.validateNode('sp1', SAME_INPUT_BEFORE_AFTER);
      check('替补切版后同一输入由 allow 变 deny（min-firmware-2）',
        vSp.decision === 'deny' && vSp.version === pack.version && vSp.violations.some((v) => v.ruleId === 'min-firmware-2'));
      const vSpHealthy = await harness.validateNode('sp1', HEALTHY_INPUT);
      check('替补新版健康输入仍 allow', vSpHealthy.decision === 'allow' && vSpHealthy.version === pack.version);

      // 后批补齐、逐台启用（闸门此刻应放行）
      await harness.runner.runUntilReady(rid, { maxRounds: 8, roundGapMs: 2, targetNodeIds: ['l1', 'l2'] });
      await harness.enableNode(rid, 'l1');
      await harness.enableNode(rid, 'l2');
      const finalStates = await Promise.all(['c1', 'sp1', 'c2', 'l1', 'l2'].map((id) => harness.nodeState(id, rid)));
      check('终态 5 个在册成员（含替补 sp1）全部 enabled 且实际运行目标版本',
        finalStates.every((s) => s.phase === 'enabled' && s.effectiveVersion === pack.version),
        finalStates.map((s) => `${s.nodeId}:${s.phase}/${s.effectiveVersion}`).join('; '));
      check('始终是同一次发布（控制端仅 1 个 release）且交接单持久为 completed',
        harness.control.store.releases.size === 1 &&
        harness.control.detail(rid).release.handovers?.[0]?.status === 'completed');
      const files = walkFiles(harness.root);
      check('替补 sp1 分段与目标包快照落盘、旧机 d1 数据目录保留（可审计）',
        files.some((f) => f.includes('sp1') && f.includes('segments') && f.endsWith('seg-3.bin')) &&
        files.some((f) => f.includes('sp1') && f.includes('packs') && f.includes(pack.version)) &&
        files.some((f) => f.includes(`nodes/d1/state.json`)));
    } finally {
      await harness.closeAll();
    }
  });

  // ============================================================
  // 汇总
  // ============================================================
  const totalMs = Date.now() - startedAt;
  console.log('\n============================================================');
  console.log(` 验收结果：通过 ${passed} 项，失败 ${failed} 项，耗时 ${(totalMs / 1000).toFixed(2)}s（预算 80s）`);
  if (failed > 0) {
    console.log(' 失败项：');
    for (const n of failureNames) console.log(`   - ${n}`);
  }
  console.log('============================================================');
  if (failed > 0 || totalMs > 80_000) {
    console.log(failed > 0 ? 'RESULT: FAIL' : 'RESULT: TIMEOUT-BUDGET');
    process.exit(1);
  }
  console.log('RESULT: PASS —— 全部验收项通过');
  process.exit(0);
}

main().catch((err) => {
  console.error('验收测试运行器致命错误:', err);
  process.exit(2);
});
