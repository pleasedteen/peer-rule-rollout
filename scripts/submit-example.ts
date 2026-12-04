/**
 * 手动演示：向已启动的控制端提交“等长两段”验收规则包，
 * 并让已注册的 5 个演示节点从控制端发布源各拉取整包。
 *
 * 用法：
 *   bash scripts/start-demo.sh        # 另开终端
 *   npm run submit:example            # 默认 http://127.0.0.1:8787
 *   CONTROL_URL=http://127.0.0.1:8787 npm run submit:example
 */
import { HttpClient } from '../src/shared/http';
import { buildEqualTwoSegmentPack, SAME_INPUT_BEFORE_AFTER } from '../src/domain/rules';
import type { RegisteredNode } from '../src/shared/types';

async function main(): Promise<void> {
  const controlUrl = (process.env.CONTROL_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
  const http = new HttpClient(10_000);
  const { pack, segmentSize } = buildEqualTwoSegmentPack(256);
  const batchNodeIds = ['c1', 'c2', 'c3', 'l1', 'l2'];

  const health = await http.get(`${controlUrl}/health`);
  if (health.status !== 200) {
    console.error(`控制端不可达: ${controlUrl}/health → ${health.status}。请先运行 bash scripts/start-demo.sh`);
    process.exit(1);
  }

  const submitResp = await http.postJson<{ ok: boolean; release: { releaseId: string; version: string }; assignments: { nodeId: string; ok: boolean; error?: string }[] }>(
    `${controlUrl}/api/releases`,
    {
      version: pack.version,
      pack,
      segmentSize,
      reason: '本地演示：等长两段规则包',
      batches: [
        { id: 'batch-current', order: 1, nodeIds: ['c1', 'c2', 'c3'], label: '当前批' },
        { id: 'batch-later', order: 2, nodeIds: ['l1', 'l2'], label: '后批' },
      ],
    },
  );
  if (submitResp.status !== 200 || !submitResp.json?.ok) {
    console.error('提交失败:', submitResp.status, submitResp.text);
    process.exit(1);
  }
  const rid = submitResp.json.release.releaseId;
  console.log(`✓ 已提交发布 ${rid}（版本 ${pack.version}，2 个等长分段）`);
  for (const a of submitResp.json.assignments) {
    console.log(`  清单下发 ${a.nodeId}: ${a.ok ? 'ok' : `失败 ${a.error}`}`);
  }

  const nodesResp = await http.get<{ nodes: RegisteredNode[] }>(`${controlUrl}/api/nodes`);
  const nodes = nodesResp.json?.nodes ?? [];
  const targetNodes = nodes.filter((n) => batchNodeIds.includes(n.nodeId));
  if (targetNodes.length === 0) {
    console.log('⚠ 还没有节点注册；请先运行 scripts/start-demo.sh 启动节点。');
  }
  const sourceBaseUrl = `${controlUrl}/api/releases/${rid}/source`;
  for (const n of targetNodes) {
    const fetchResp = await http.postJson<{ ok: boolean; fetched: number[]; skipped: number[]; ready: boolean }>(
      `${n.baseUrl}/agent/segments/fetch-source`,
      { sourceBaseUrl, releaseId: rid },
    );
    const j = fetchResp.json;
    console.log(`  节点 ${n.nodeId} 从控制端收包: ready=${j?.ready} fetched=[${j?.fetched ?? []}] skipped=[${j?.skipped ?? []}]`);
  }

  console.log('\n下一步（逐台启用当前批，每台后用同一输入验证切版行为）：');
  for (const id of ['c1', 'c2', 'c3']) {
    console.log(`  curl -s -X POST ${controlUrl}/api/releases/${rid}/enable -H 'content-type: application/json' -d '{"nodeId":"${id}"}'`);
    console.log(`  curl -s -X POST http://127.0.0.1:910${id[1]}/agent/validate -H 'content-type: application/json' -d @examples/validate-same-input.json`);
  }
  console.log(`\n同一输入（切版前应 allow，启用 c1-c3 后应 deny/min-firmware-2）:`);
  console.log(`  ${JSON.stringify(SAME_INPUT_BEFORE_AFTER)}`);
  console.log('\n查看各节点进度与生效版本：');
  console.log(`  curl -s ${controlUrl}/api/releases/${rid} | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const d=JSON.parse(s).detail;for(const [id,st] of Object.entries(d.nodeStates))console.log(id,st.phase,st.effectiveVersion,'have='+st.have.length+'/'+st.manifest.segmentCount)})"`);
  console.log('\n断源接力/故障演练请运行: npm run fixture');
}

main().catch((err) => {
  console.error('submit-example 失败:', err);
  process.exit(1);
});
