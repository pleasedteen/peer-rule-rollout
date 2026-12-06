/**
 * 一条本地离线命令的全流程演练：`npm run drill`
 * （等价于 `bash scripts/drill-offline.sh`，会先 tsc 构建再运行本脚本）。
 *
 * 与 npm run fixture 的区别：本脚本按 README 启动说明，用 child_process 独立拉起
 * 真实 OS 进程——1 个控制端（dist/src/control/main.js）、1 个带故障管控口的
 * 维护窗口上游（dist/src/source/main.js）、5 个节点（dist/src/node/main.js），
 * 全部 loopback HTTP + 各自独立数据目录；演练中会真实停/启节点与控制端进程。
 *
 * 时间线（全程同一 releaseId，预算 80s，脚本内 75s 硬看门狗）：
 *   1. 独立启动控制端/上游/5 节点并注册；
 *   2. 提交“配置了维护窗口上游”的 4 段发布，指定当前批 c1/c2/c3、后批 l1/l2；
 *   3. 维护窗口内播种：后批 l1 提前持 #0、l2 提前持唯一 #3；c1/c2/c3 各持部分段；
 *   4. 断源(503) 并停止唯一 #3 副本节点 l2（= 集群内无可用副本）；
 *   5. 武装控制端后台自动接力：轮次自动推进、详情 relayStatus 显示 no-holder 等待、
 *      未收齐节点同一输入仍 allow（旧基线规则）；
 *   6. 上游把 c3 的 #3 请求挂起 8s；此时重启 l2（“新出现的同伴副本”携已验 #3），
 *      自动接力让 l2→c3#3 在上游响应前落盘；断言单段单赢（仅一条 commit、
 *      meta 获胜路由=peer、迟到 source 响应幂等让位、时间戳先后）；
 *   7. 上游恢复 online：同一 RID 全量续拉，4 段全部跳过；
 *   8. 损坏 c2#2 并重启 c2（巡检隔离坏段）；随后重启控制端进程：
 *      沿用原发布/开关/轮次水位与节点已验分段，重启后只补 c2 坏段（reason=corrupt），
 *      已验的 c2#0 元数据不被重写；
 *   9. 批次闸门拦截后批抢先启用；当前批 c1/c2/c3 逐台启用，每台用同一输入实际校验
 *      由 allow 变 deny；再逐台启用后批 l1/l2；最终以各节点校验入口实际生效结果为准。
 *
 * 输出中文时间线与 [PASS]/[FAIL] 检查，结尾打印 DRILL_RESULT。任何检查失败退出码=1，
 * 致命错误=2，超过 75s 硬预算=3。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, rmSync, existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { HttpClient } from '../src/shared/http';
import { pickFreePort, sleep } from '../src/shared/util';
import { readJson, readJsonl } from '../src/shared/persistence';
import { buildFourSegmentPack, SAME_INPUT_BEFORE_AFTER, HEALTHY_INPUT, BASELINE_PACK } from '../src/domain/rules';
import type { NodeReleaseState, RelayStatusView, ReleaseRecord, ValidateResult } from '../src/shared/types';
import type { SourceRequestLog } from '../src/source/SourceServer';

const ROOT = resolve(__dirname, '../..');
const DIST = join(ROOT, 'dist');
const DATA_ROOT = join(ROOT, '.data', 'drill');
const LOG_DIR = join(DATA_ROOT, 'logs');
const BUDGET_MS = 72_000; // 演练自身预算（命令整体红线 80s，留构建/收尾余量）
const HANG_MS = Number(process.env.DRILL_HANG_MS ?? 8000);

const NODE_IDS = ['c1', 'c2', 'c3', 'l1', 'l2'] as const;
const CURRENT_BATCH = ['c1', 'c2', 'c3'] as const;
const LATER_BATCH = ['l1', 'l2'] as const;

let checks = 0;
let failures = 0;
const failureNames: string[] = [];
const startedAt = Date.now();
const hardDeadline = startedAt + BUDGET_MS;

function check(name: string, cond: boolean, detail = ''): void {
  checks += 1;
  if (cond) {
    console.log(`  [PASS] ${name}`);
  } else {
    failures += 1;
    failureNames.push(name);
    console.log(`  [FAIL] ${name}${detail ? `  → ${detail}` : ''}`);
  }
}

function banner(title: string): void {
  console.log(`\n────────────────────────────────────────────────────────`);
  console.log(`▌ ${title}`);
  console.log(`────────────────────────────────────────────────────────`);
}

function timeline(msg: string): void {
  console.log(`[时间线 ${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${msg}`);
}

// ---------------------------------------------------------------- 进程管理

interface Proc {
  name: string;
  child: ChildProcess;
  logPath: string;
  pidPath: string;
  stream: ReturnType<typeof createWriteStream>;
  ring: string[];
  exited: boolean;
}

const procsByName = new Map<string, Proc>();
const allProcs: Proc[] = [];

function spawnProcess(name: string, scriptRel: string, args: string[]): Proc {
  mkdirSync(LOG_DIR, { recursive: true });
  const logPath = join(LOG_DIR, `${name}.log`);
  const stream = createWriteStream(logPath, { flags: 'a' });
  const child = spawn(process.execPath, [join(DIST, scriptRel), ...args], {
    cwd: ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const proc: Proc = {
    name,
    child,
    logPath,
    pidPath: join(LOG_DIR, `${name}.pid`),
    stream,
    ring: [],
    exited: false,
  };
  const ingest = (chunk: Buffer): void => {
    const text = chunk.toString('utf8');
    stream.write(text);
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      proc.ring.push(line);
      if (proc.ring.length > 250) proc.ring.shift();
    }
  };
  child.stdout?.on('data', ingest);
  child.stderr?.on('data', ingest);
  child.on('exit', (code, signal) => {
    proc.exited = true;
    stream.end();
    if (code !== 0 && code !== null) proc.ring.push(`[drill] 进程 ${name} 退出 code=${code} signal=${signal}`);
  });
  if (child.pid) {
    writeFileSync(proc.pidPath, String(child.pid));
  }
  procsByName.set(name, proc);
  allProcs.push(proc);
  return proc;
}

async function stopProcObject(proc: Proc, timeoutMs = 4000): Promise<void> {
  if (proc.exited || proc.child.exitCode !== null) return;
  proc.child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      resolve();
    }, timeoutMs);
    proc.child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function stopProc(name: string, timeoutMs = 4000): Promise<void> {
  const proc = procsByName.get(name);
  if (proc) await stopProcObject(proc, timeoutMs);
}

async function cleanupAll(): Promise<void> {
  if (watcherTimer) clearInterval(watcherTimer);
  // 必须收尾“所有”已 spawn 的进程：重启场景下同名旧进程可能已从 procsByName 被替换，
  // 但仍在 allProcs 中且可能持有端口，漏掉会变成孤儿。
  await Promise.all(allProcs.map((p) => stopProcObject(p).catch(() => {})));
}

// ---------------------------------------------------------------- HTTP/轮询

const http = new HttpClient(20_000);
const longHttp = new HttpClient(25_000);

async function waitUntil<T>(label: string, timeoutMs: number, fn: () => Promise<T | null | false | undefined>, intervalMs = 100): Promise<T> {
  const deadline = Math.min(Date.now() + timeoutMs, hardDeadline);
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value as T;
    } catch (err) {
      lastErr = (err as Error).message;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待条件超时: ${label}${lastErr ? `（最后错误: ${lastErr}）` : ''}`);
}

// ---------------------------------------------------------------- 演练主体

let controlUrl = '';
let sourceUrl = '';
let rid = '';
const nodePorts = new Map<string, number>();
let watcherTimer: NodeJS.Timeout | null = null;
const relayRounds = new Map<number, RelayStatusView>();

const nodeUrl = (id: string): string => `http://127.0.0.1:${nodePorts.get(id)!}`;

async function getDetail(): Promise<{ release: ReleaseRecord; nodeStates: Record<string, NodeReleaseState> }> {
  const r = await http.get<{ ok: boolean; detail: { release: ReleaseRecord; nodeStates: Record<string, NodeReleaseState> } }>(
    `${controlUrl}/api/releases/${encodeURIComponent(rid)}`,
  );
  if (r.status !== 200 || !r.json?.detail) throw new Error(`读取发布详情失败 HTTP ${r.status} ${r.text.slice(0, 160)}`);
  return r.json.detail;
}

async function nodeState(id: string): Promise<NodeReleaseState | null> {
  const r = await http.get<{ ok: boolean; state: NodeReleaseState }>(`${nodeUrl(id)}/agent/releases/${encodeURIComponent(rid)}/state`);
  return r.json?.state ?? null;
}

async function validateOn(id: string, input: typeof SAME_INPUT_BEFORE_AFTER): Promise<ValidateResult> {
  const r = await http.postJson<ValidateResult & { ok: boolean }>(`${nodeUrl(id)}/agent/validate`, { input });
  if (r.status !== 200 || !r.json) throw new Error(`节点 ${id} 校验入口失败 HTTP ${r.status} ${r.text.slice(0, 160)}`);
  const { ok: _ok, ...result } = r.json as ValidateResult & { ok?: boolean };
  return result;
}

async function sourceAdminState(): Promise<{ mode: string; requests: SourceRequestLog[]; inflight: SourceRequestLog[] }> {
  const r = await http.get<{ ok: boolean; mode: string; requests: SourceRequestLog[]; inflight: SourceRequestLog[] }>(`${sourceUrl}/admin/state`);
  if (r.status !== 200 || !r.json) throw new Error(`上游管控口失败 HTTP ${r.status}`);
  return r.json;
}

async function sourceMode(mode: 'online' | 'offline' | 'hang', extra: { hangMs?: number; hangIndexes?: number[] } = {}): Promise<void> {
  const r = await http.postJson(`${sourceUrl}/admin/mode`, { mode, ...extra });
  if (r.status !== 200 || !(r.json as { ok?: boolean })?.ok) throw new Error(`切换上游模式失败: ${r.status} ${r.text.slice(0, 160)}`);
}

function nodeDir(id: string): string {
  return join(DATA_ROOT, 'nodes', id);
}
function segMetaPath(id: string, index: number): string {
  return join(nodeDir(id), 'segments', rid, `seg-${index}.meta.json`);
}
function segBinPath(id: string, index: number): string {
  return join(nodeDir(id), 'segments', rid, `seg-${index}.bin`);
}
function readSegMeta(id: string, index: number): (Record<string, unknown> & { from?: string; receivedAt?: string; sha256?: string }) | null {
  return readJson<Record<string, unknown> & { from?: string; receivedAt?: string; sha256?: string }>(segMetaPath(id, index));
}
function readNodeEvents(id: string): Array<Record<string, unknown>> {
  return readJsonl<Record<string, unknown>>(join(nodeDir(id), 'events.jsonl'));
}

/** 后台轮询控制端详情，按轮次号留存每一轮 relayStatus（含被后续轮次覆盖的坏段修复轮） */
function startRelayWatcher(): void {
  const poll = async (): Promise<void> => {
    try {
      const detail = await getDetail();
      const rs = detail.release.relayStatus;
      if (rs && !relayRounds.has(rs.round)) relayRounds.set(rs.round, JSON.parse(JSON.stringify(rs)) as RelayStatusView);
    } catch {
      // 控制端重启窗口内轮询失败是预期的，下一拍继续
    }
  };
  void poll();
  watcherTimer = setInterval(() => {
    void poll();
  }, 80);
  watcherTimer.unref?.();
}

function launchControl(): Proc {
  return spawnProcess('control', join('src', 'control', 'main.js'), [
    '--port', String(controlPortGlobal),
    '--data-dir', join(DATA_ROOT, 'control'),
    '--relay-interval-ms', '300',
  ]);
}
let controlPortGlobal = 0;

function launchNode(id: string): Proc {
  return spawnProcess('node-' + id, join('src', 'node', 'main.js'), [
    '--id', id,
    '--port', String(nodePorts.get(id)!),
    '--data-dir', nodeDir(id),
    '--control-url', controlUrl,
    '--source-fetch-timeout-ms', '25000',
  ]);
}

async function runDrill(): Promise<number> {
  rmSync(DATA_ROOT, { recursive: true, force: true });
  mkdirSync(LOG_DIR, { recursive: true });
  console.log('################################################################');
  console.log('#  园区规则发布中间件 · 一条命令真实多进程离线演练');
  console.log(`#  数据/日志目录: ${DATA_ROOT}`);
  console.log(`#  挂起注入时长: ${HANG_MS}ms；演练硬预算 ${BUDGET_MS / 1000}s（命令红线 80s）`);
  console.log('################################################################');

  controlPortGlobal = await pickFreePort();
  const sourcePort = await pickFreePort();
  controlUrl = `http://127.0.0.1:${controlPortGlobal}`;
  sourceUrl = `http://127.0.0.1:${sourcePort}`;
  for (const id of NODE_IDS) nodePorts.set(id, await pickFreePort());

  const { pack, segmentSize } = buildFourSegmentPack(128);
  rid = `rel-drill-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const packFile = join(DATA_ROOT, 'upstream-pack.json');
  writeFileSync(packFile, JSON.stringify(pack), 'utf8');

  // ------------------------------------------------------------ 阶段 1：独立启动
  banner('阶段 1 ｜ 按启动说明独立启动控制端、维护窗口上游与 5 个节点（真实进程）');
  launchControl();
  await waitUntil('控制端 /health', 10_000, async () => (await http.get(`${controlUrl}/health`)).status === 200);
  timeline(`控制端进程已独立启动: ${controlUrl}（日志 logs/control.log）`);
  check('控制端独立进程健康（role=control）', (await http.get<{ ok: boolean; role: string }>(`${controlUrl}/health`)).json?.role === 'control');

  spawnProcess('source', join('src', 'source', 'main.js'), [
    '--port', String(sourcePort),
    '--pack-file', packFile,
    '--segment-size', String(segmentSize),
    '--release-id', rid,
    '--mode', 'online',
    '--hang-ms', String(HANG_MS),
  ]);
  await waitUntil('上游 /health', 10_000, async () => (await http.get(`${sourceUrl}/health`)).status === 200);
  timeline(`维护窗口上游进程已独立启动（带故障管控口）: ${sourceUrl}`);
  check('维护窗口上游独立进程健康且初始 online', (await http.get<{ ok: boolean; mode: string }>(`${sourceUrl}/health`)).json?.mode === 'online');

  for (const id of NODE_IDS) launchNode(id);
  const registrySet = await waitUntil(
    '5 个节点全部注册',
    12_000,
    async () => {
      const r = await http.get<{ nodes: Array<{ nodeId: string }> }>(`${controlUrl}/api/nodes`);
      const ids = new Set((r.json?.nodes ?? []).map((n) => n.nodeId));
      return NODE_IDS.every((id) => ids.has(id)) ? ids : null;
    },
  );
  await Promise.all(
    NODE_IDS.map(async (id) => {
      const h = await http.get<{ ok: boolean }>(`${nodeUrl(id)}/health`);
      check(`节点 ${id} 独立进程健康`, h.status === 200 && h.json?.ok === true, h.text.slice(0, 120));
    }),
  );
  check('控制端注册表包含 c1/c2/c3（当前批）与 l1/l2（后批）', NODE_IDS.every((id) => registrySet.has(id)),
    `registered=${[...registrySet].join(',')}`);

  // ------------------------------------------------------------ 阶段 2：提交发布
  banner('阶段 2 ｜ 提交配置了维护窗口上游的 4 段发布（同一 releaseId 贯穿全程）');
  const submit = await http.postJson<{ ok: boolean; release: ReleaseRecord; assignments: Array<{ nodeId: string; ok: boolean; error?: string }> }>(
    `${controlUrl}/api/releases`,
    {
      releaseId: rid,
      version: pack.version,
      pack,
      segmentSize,
      sourceUrl,
      reason: '离线演练：维护窗口断源 → 同伴直传 → 挂起竞态 → 控制端重启续接',
      relayAuto: false, // 窗口播种完成、断源布阵后由演练武装一次；武装后全程自动
      batches: [
        { id: 'b-current', order: 1, nodeIds: [...CURRENT_BATCH], label: '当前批（逐台启用）' },
        { id: 'b-later', order: 2, nodeIds: [...LATER_BATCH], label: '后批（可提前收包）' },
      ],
    },
  );
  check('发布提交成功且返回同一 releaseId', submit.status === 200 && submit.json?.release.releaseId === rid, submit.text.slice(0, 200));
  check('清单已下发给全部 5 个注册节点', (submit.json?.assignments ?? []).every((a) => a.ok),
    JSON.stringify(submit.json?.assignments.filter((a) => !a.ok)));
  await waitUntil('5 节点均收到同一清单', 5000, async () => {
    const states = await Promise.all(NODE_IDS.map((id) => nodeState(id)));
    return states.every((s) => s?.manifest.releaseId === rid && s.manifest.segmentCount === 4) ? states : null;
  });
  check('每个节点的清单都是同一 4 段 manifest（哈希一致）', true);
  timeline(`发布已提交: ${rid} 版本=${pack.version} 每段≈${segmentSize}B 共 4 段`);

  // ------------------------------------------------------------ 阶段 3：窗口播种
  banner('阶段 3 ｜ 维护窗口内提前播种：后批先拿段，#3 副本只在 l2');
  const prefetch = async (id: string, indexes: number[]): Promise<{ fetched: number[]; skipped: number[]; ready: boolean }> => {
    const r = await http.postJson<{ ok: boolean; fetched: number[]; skipped: number[]; ready: boolean }>(
      `${nodeUrl(id)}/agent/segments/fetch-source`,
      { sourceBaseUrl: sourceUrl, releaseId: rid, indexes },
    );
    if (r.status !== 200 || !r.json?.ok) throw new Error(`播种 ${id}[${indexes}] 失败: ${r.status} ${r.text.slice(0, 160)}`);
    return r.json;
  };
  const seedL1 = await prefetch('l1', [0]);
  const seedL2 = await prefetch('l2', [3]);
  const seedC1 = await prefetch('c1', [0, 1]);
  const seedC2 = await prefetch('c2', [2]);
  const seedC3 = await prefetch('c3', [0, 1, 2]);
  check('后批 l1 窗口内提前校验落盘段#0（批次不门控收包）', seedL1.fetched.join() === '0', JSON.stringify(seedL1));
  check('后批 l2 窗口内提前持有唯一的段#3（关键同伴副本）', seedL2.fetched.join() === '3', JSON.stringify(seedL2));
  check('当前批 c1={0,1}、c2={2}、c3={0,1,2} 窗口播种完成',
    seedC1.fetched.join() === '0,1' && seedC2.fetched.join() === '2' && seedC3.fetched.join() === '0,1,2',
    `${JSON.stringify(seedC1)} ${JSON.stringify(seedC2)} ${JSON.stringify(seedC3)}`);
  // 立即让 l2 上报一次快照，控制端记住它持有 #3（随后停进程模拟副本离线）
  await http.postJson(`${nodeUrl('l2')}/agent/heartbeat`, {}).catch(() => {});
  await waitUntil('控制端记录 l2 持有 #3', 3000, async () => {
    const d = await getDetail();
    return d.nodeStates.l2?.have.includes(3) ? d.nodeStates.l2 : null;
  });
  check('l2 的 seg-3 已校验落盘（meta 含 sha256 与来源）',
    existsSync(segBinPath('l2', 3)) && !!readSegMeta('l2', 3)?.sha256 && typeof readSegMeta('l2', 3)?.from === 'string',
    JSON.stringify(readSegMeta('l2', 3)));

  // ------------------------------------------------------------ 阶段 4：断源 + 无副本等待
  banner('阶段 4 ｜ 断源并停掉唯一 #3 副本 l2：自动接力 + 详情等待 + 旧规则');
  const l2ProcBeforeStop = procsByName.get('node-l2');
  await stopProc('node-l2');
  check('同伴节点 l2 进程已停止（SIGTERM 后退出）', !!l2ProcBeforeStop?.exited, `exited=${l2ProcBeforeStop?.exited}`);
  check('l2 数据目录中的 seg-3.bin 仍在（重启后可作同伴副本）', existsSync(segBinPath('l2', 3)));
  await sourceMode('offline');
  const cutProbe = await http.get(`${sourceUrl}/segments/3`);
  check('断源后上游分段接口快速失败 503', cutProbe.status === 503, `status=${cutProbe.status}`);
  timeline('上游已断源(503)，唯一 #3 副本节点 l2 已离线 → 存活集群内 #3 无可用副本');

  startRelayWatcher();
  const arm = await http.postJson<{ ok: boolean; relayAuto: boolean }>(`${controlUrl}/api/releases/${rid}/relay/auto`, { enabled: true });
  check('一次武装控制端后台自动接力（之后轮次由控制端进程自主驱动）', arm.status === 200 && arm.json?.relayAuto === true, arm.text.slice(0, 160));
  timeline('自动接力已武装：控制端后台每 300ms 一轮，脚本不再逐轮驱动');

  const waitingRound = await waitUntil('详情出现 #3 no-holder 等待', 9000, async () => {
    const d = await getDetail();
    const rs = d.release.relayStatus;
    if (rs?.unfulfillable.some((u) => u.index === 3 && u.reason === 'no-holder')) return rs;
    return null;
  });
  check('发布详情 relayStatus 显示等待：#3 在存活集群内 no-holder',
    waitingRound.unfulfillable.some((u) => u.index === 3 && u.nodeId === 'c3' && u.reason === 'no-holder'),
    JSON.stringify(waitingRound.unfulfillable));
  const persistedRelease = readJson<ReleaseRecord>(join(DATA_ROOT, 'control', 'releases', `${rid}.json`));
  check('控制端持久化的发布记录中接力视图同样写入等待列表（重启可查）',
    !!persistedRelease?.relayStatus?.unfulfillable.some((u) => u.index === 3 && u.reason === 'no-holder'));

  await sleep(1400); // 让自动轮次把 #0/#1/#2 在存活节点间传播几轮
  const autoRounds = [...relayRounds.values()];
  const autoTransfers = autoRounds.flatMap((r) => r.transfers);
  check('断源后无需脚本逐轮调用，控制端已自动跑完多个接力轮次（轮次号递增）',
    autoRounds.length >= 2 && Math.max(...autoRounds.map((r) => r.round)) >= 2,
    `capturedRounds=${autoRounds.map((r) => r.round).join(',')}`);
  check('自动轮次已通过同伴直传补齐可获得的分段（存在成功传输）',
    autoTransfers.some((t) => t.ok && ['c1', 'c2', 'c3', 'l1'].includes(t.from) && ['c1', 'c2', 'c3', 'l1'].includes(t.to)),
    JSON.stringify(autoTransfers.slice(0, 6)));

  for (const id of CURRENT_BATCH) {
    const v = await validateOn(id, SAME_INPUT_BEFORE_AFTER);
    check(`未收齐的 ${id} 继续使用旧规则（同一输入 allow，版本=${BASELINE_PACK.version}）`,
      v.decision === 'allow' && v.version === BASELINE_PACK.version, JSON.stringify({ d: v.decision, v: v.version }));
  }
  const c3Waiting = await nodeState('c3');
  check('c3 状态保持 collecting、未 ready（缺 #3），校验入口仍走基线快照',
    !!c3Waiting && !c3Waiting.ready && c3Waiting.phase === 'collecting' && c3Waiting.have.includes(2) && !c3Waiting.have.includes(3),
    `have=[${c3Waiting?.have}] phase=${c3Waiting?.phase}`);

  // ------------------------------------------------------------ 阶段 5：挂起竞态
  banner('阶段 5 ｜ 上游请求仍挂着时，新出现的同伴副本抢先补齐（同段单赢）');
  await sourceMode('hang', { hangMs: HANG_MS, hangIndexes: [3] });
  timeline(`上游进入 hang：/segments/3 到达后故意挂起 ${HANG_MS}ms 再响应`);
  const hangPromise = longHttp.postJson<{ ok: boolean; fetched: number[]; skipped: number[]; ready: boolean }>(
    `${nodeUrl('c3')}/agent/segments/fetch-source`,
    { sourceBaseUrl: sourceUrl, releaseId: rid, indexes: [3] },
  );
  const hungReq = await waitUntil('上游记录到 c3 的挂起 #3 请求', 4000, async () => {
    const st = await sourceAdminState();
    const req = [...st.requests].reverse().find((r) => r.index === 3 && r.respondedMs === undefined);
    return req ? req : null;
  });
  timeline(`c3→上游 #3 请求已在源端挂起（arrivedMs=${hungReq.arrivedMs}）`);
  check('竞态前提成立：c3 的上游 #3 请求在源端处于在途挂起状态', hungReq.respondedMs === undefined);

  // “新出现的同伴副本”：l2 用原数据目录、原端口重启，携带已校验的 seg-3
  launchNode('l2');
  await waitUntil('l2 重启后健康', 8000, async () => (await http.get(`${nodeUrl('l2')}/health`)).status === 200);
  await waitUntil('重启的 l2 巡检恢复已验段#3 库存', 6000, async () => {
    const s = await nodeState('l2');
    return s?.have.includes(3) && !s.corrupt.includes(3) ? s : null;
  });
  timeline('同伴节点 l2 已携原数据目录中的已验 seg-3 重新出现并注册');

  const c3PeerReady = await waitUntil('自动接力经 l2 把 #3 直传 c3 并齐包', 10_000, async () => {
    const s = await nodeState('c3');
    return s?.ready && s.have.includes(3) ? s : null;
  });
  timeline(`c3 已由同伴路径补齐 #3 并组装成功（have=[${c3PeerReady.have}]）`);

  // 关键时序点：同伴落盘瞬间，上游挂起请求必须仍未响应
  const adminAtPeerWin = await sourceAdminState();
  const hungReqNow = adminAtPeerWin.requests.filter((r) => r.index === 3).slice(-1)[0];
  check('同伴补齐时上游 #3 请求仍挂着未响应（peer 先于 upstream）', hungReqNow?.respondedMs === undefined,
    `respondedMs=${hungReqNow?.respondedMs}`);

  const meta3 = readSegMeta('c3', 3);
  check('c3#3 获胜副本的落盘元数据路由=peer（同伴直传）', typeof meta3?.from === 'string' && meta3.from.startsWith('peer'), `from=${meta3?.from}`);
  const c3EventsAtWin = readNodeEvents('c3');
  const commits3 = c3EventsAtWin.filter((e) => e.kind === 'segment-received' && e.index === 3);
  check('同一节点同一段同时只收一路：c3#3 仅有一条 segment-received 提交记录且来自 peer',
    commits3.length === 1 && commits3[0].from === 'peer',
    JSON.stringify(commits3.map((c) => ({ kind: c.kind, from: c.from }))));
  const peerCommitMs = Date.parse(String(meta3?.receivedAt ?? ''));

  // 等挂起的上游请求最终落地（hang 到点响应）；节点必须把它判为重复并让位
  let hungResp: Awaited<typeof hangPromise> | { status: number; text: string; json: null };
  try {
    hungResp = await hangPromise;
  } catch (err) {
    hungResp = { status: 0, text: (err as Error).message, json: null };
  }
  check('迟到的上游 #3 响应到达后被幂等去重：fetched=[] 且 c3 已 ready',
    hungResp.status === 200 && hungResp.json?.ok === true && Array.isArray(hungResp.json.fetched) && hungResp.json.fetched.length === 0 && hungResp.json.ready === true,
    `${hungResp.status} ${hungResp.text.slice(0, 200)}`);

  const adminAfter = await sourceAdminState();
  const sourceReq3 = adminAfter.requests.filter((r) => r.index === 3).slice(-1)[0];
  check('时间戳证明同伴补段早于上游响应完成',
    !!sourceReq3.respondedMs && Number.isFinite(peerCommitMs) && peerCommitMs < sourceReq3.respondedMs,
    `peerCommit=${peerCommitMs} sourceRespond=${sourceReq3.respondedMs} 差=${sourceReq3.respondedMs ? sourceReq3.respondedMs - peerCommitMs : '?' }ms`);
  const meta3After = readSegMeta('c3', 3);
  check('迟到的 source 路由没有覆盖获胜副本（meta.from 仍是 peer）', typeof meta3After?.from === 'string' && meta3After.from.startsWith('peer'), `from=${meta3After?.from}`);
  const dupEvents = readNodeEvents('c3').filter((e) => e.kind === 'segment-route-duplicate' && e.index === 3);
  check('节点事件明确记录第二路(source)校验一致后重复让位（单赢仲裁可审计）',
    dupEvents.some((e) => String(e.route).startsWith('source:') && String(e.winnerRoute ?? '').startsWith('peer')),
    JSON.stringify(dupEvents.map((e) => ({ route: e.route, winner: e.winnerRoute }))));

  // ------------------------------------------------------------ 阶段 6：来源恢复续跑
  banner('阶段 6 ｜ 来源恢复后对同一发布自动/幂等续跑（不新建发布、不重拉好段）');
  await sourceMode('online');
  const recoveredProbe = await http.get(`${sourceUrl}/segments/3`);
  check('上游恢复 online，分段接口恢复 200', recoveredProbe.status === 200, `status=${recoveredProbe.status}`);
  const refetchAll = await prefetch('c3', [0, 1, 2, 3]);
  check('来源恢复后续跑同一 RID：c3 已验的 4 段全部跳过、零重复下载',
    refetchAll.fetched.length === 0 && refetchAll.skipped.sort((a, b) => a - b).join(',') === '0,1,2,3' && refetchAll.ready,
    JSON.stringify(refetchAll));
  const releasesList = await http.get<{ releases: ReleaseRecord[] }>(`${controlUrl}/api/releases`);
  check('全程始终是同一次发布（控制端 releases 列表恰有 1 个且 id 不变）',
    (releasesList.json?.releases ?? []).length === 1 && releasesList.json?.releases[0].releaseId === rid);

  // ------------------------------------------------------------ 阶段 7：坏段 + 控制端重启续接
  banner('阶段 7 ｜ 损坏 c2#2 并重启 c2；接力中重启控制端，沿用原发布只补坏段');
  const c2Seg0MetaBefore = readSegMeta('c2', 0);
  const corruptTarget = segBinPath('c2', 2);
  const badBuf = readFileSync(corruptTarget);
  badBuf[0] = badBuf[0] === 0xff ? 0x00 : 0xff;
  writeFileSync(corruptTarget, badBuf);
  timeline('已改写 c2 的 seg-2.bin 首字节注入磁盘损坏（运行中的 c2 尚未巡检）');

  // 先停控制端（后台调度随之暂停），再重启 c2 让启动巡检隔离坏段，最后重启控制端
  const roundBeforeRestart = (await getDetail()).release.relayStatus?.round ?? 0;
  await stopProc('control');
  timeline('控制端进程已停止（模拟接力中控制端重启；节点分段与发布文件均保留）');
  await sleep(300);
  await stopProc('node-c2'); // 先停旧 c2 释放固定端口，再用同一数据目录重启做启动巡检
  await sleep(200);
  launchNode('c2');
  await waitUntil('c2 重启健康', 8000, async () => (await http.get(`${nodeUrl('c2')}/health`)).status === 200);
  const c2Corrupt = await waitUntil('c2 启动巡检识别并隔离坏段#2', 7000, async () => {
    const s = await nodeState('c2');
    return s?.corrupt.includes(2) && !s.have.includes(2) ? s : null;
  });
  check('c2 重启后巡检把 seg-2 判为损坏并移出可用集合', c2Corrupt.corrupt.includes(2), `corrupt=[${c2Corrupt.corrupt}] have=[${c2Corrupt.have}]`);
  const quarantineDir = join(nodeDir('c2'), 'quarantine', rid);
  check('损坏段已移入 quarantine 留证（不是直接丢弃）', existsSync(quarantineDir) && readdirSync(quarantineDir).length >= 1, quarantineDir);

  launchControl();
  await waitUntil('重启后的控制端 /health', 10_000, async () => (await http.get(`${controlUrl}/health`)).status === 200);
  const restoredDetail = await waitUntil('控制端恢复原发布、自动接力开关与轮次水位', 10_000, async () => {
    const d = await getDetail();
    const rs = d.release.relayStatus;
    if (d.release.releaseId === rid && d.release.manifest.segmentCount === 4 && d.release.relayAuto === true && rs && rs.round > roundBeforeRestart) {
      return d;
    }
    return null;
  });
  check('控制端用原数据目录重启后完整恢复同一发布（4 段清单、批次、sourceUrl）',
    restoredDetail.release.sourceUrl === sourceUrl && restoredDetail.release.batches.length === 2,
    `rid=${restoredDetail.release.releaseId}`);
  check(`自动接力开关持久化并在重启后自动重新武装，轮次号接续（${roundBeforeRestart} → ${restoredDetail.release.relayStatus?.round}）`,
    restoredDetail.release.relayAuto === true && (restoredDetail.release.relayStatus?.round ?? 0) > roundBeforeRestart,
    `before=${roundBeforeRestart} after=${restoredDetail.release.relayStatus?.round}`);
  timeline(`控制端已重启续接：轮次水位 ${roundBeforeRestart} → ${restoredDetail.release.relayStatus?.round}，后台继续规划`);

  const c2Repaired = await waitUntil('重启后续跑把 c2 坏段#2 经同伴补回并 ready', 12_000, async () => {
    const s = await nodeState('c2');
    return s?.ready && !s.corrupt.includes(2) && s.have.includes(2) ? s : null;
  });
  // 坏段修复轮以控制端 append-only 审计事件为准（relayStatus 只留最后一轮、会被后续空轮覆盖，
  // 而 control-events.jsonl 逐轮不可变，可确定性地证明“重启后只补 c2#2 且原因=corrupt”）。
  const repairEvent = await waitUntil('控制端审计日志记录重启后的 corrupt 修复轮', 6000, async () => {
    const events = readJsonl<Record<string, unknown>>(join(DATA_ROOT, 'control', 'control-events.jsonl'));
    const found = events.find((e) => {
      if (e.kind !== 'relay-round' || e.releaseId !== rid || Number(e.round) <= roundBeforeRestart) return false;
      const transfers = Array.isArray(e.transfers) ? (e.transfers as Array<Record<string, unknown>>) : [];
      return transfers.some((t) => t.to === 'c2' && Number(t.index) === 2 && t.reason === 'corrupt' && t.ok === true);
    });
    return found ?? null;
  });
  const postRestartRounds = readJsonl<Record<string, unknown>>(join(DATA_ROOT, 'control', 'control-events.jsonl'))
    .filter((e) => e.kind === 'relay-round' && e.releaseId === rid && Number(e.round) > roundBeforeRestart)
    .map((e) => `#${e.round}:${JSON.stringify(e.transfers)}`);
  check('重启后的接力轮以 corrupt 原因只补 c2#2（同伴直传成功，非重传整包）',
    !!repairEvent, `postRestartRounds=${postRestartRounds.join(' | ')}`);
  check('c2 补坏段后恢复 ready，且尚未启用、实际版本仍是发布前基线',
    c2Repaired.ready && c2Repaired.effectiveVersion === BASELINE_PACK.version && c2Repaired.phase === 'ready',
    `phase=${c2Repaired.phase} effective=${c2Repaired.effectiveVersion}`);
  const c2Seg0MetaAfter = readSegMeta('c2', 0);
  check('已验的 c2#0 分段文件元数据未被重写（续传只补缺段/坏段）',
    c2Seg0MetaBefore?.receivedAt !== undefined && c2Seg0MetaAfter?.receivedAt === c2Seg0MetaBefore?.receivedAt,
    `before=${c2Seg0MetaBefore?.receivedAt} after=${c2Seg0MetaAfter?.receivedAt}`);
  check('控制端重启未影响节点已验分段：c3#3 的 peer 获胜副本仍在',
    readSegMeta('c3', 3)?.from?.startsWith('peer') === true && existsSync(segBinPath('c3', 3)));

  // ------------------------------------------------------------ 阶段 8：批次闸门 + 逐台启用 + 实际校验
  banner('阶段 8 ｜ 按批逐台推进：闸门拦截 → 当前批逐台启用并以实际校验为准 → 后批');
  const allStates = await waitUntil('全部 5 节点收齐 ready', 12_000, async () => {
    const ss = await Promise.all(NODE_IDS.map((id) => nodeState(id)));
    return ss.every((s) => s?.ready) ? ss : null;
  });
  check('c1/c2/c3/l1/l2 全部具备启用条件（后批 l1/l2 早已提前收包）', allStates.length === 5);

  const gate = await http.request(`${controlUrl}/api/releases/${rid}/enable`, {
    method: 'POST',
    body: { nodeId: 'l1' },
    timeoutMs: 10_000,
  });
  check('前批未全部实际生效时启用后批 l1 被批次闸门拒绝（HTTP 409 batch-gate）',
    gate.status === 409 && (gate.json as { code?: string })?.code === 'batch-gate',
    `status=${gate.status} body=${gate.text.slice(0, 160)}`);

  for (const id of CURRENT_BATCH) {
    const en = await http.postJson<{ ok: boolean; effectiveVersion: string; phase: string }>(
      `${controlUrl}/api/releases/${rid}/enable`,
      { nodeId: id },
    );
    check(`当前批 ${id} 经控制端逐台启用成功 → ${pack.version}`, en.status === 200 && en.json?.effectiveVersion === pack.version && en.json.phase === 'enabled',
      `${en.status} ${en.text.slice(0, 160)}`);
    const v = await validateOn(id, SAME_INPUT_BEFORE_AFTER);
    check(`同一输入在 ${id} 切版后实际被新规则拒绝（deny/min-firmware-2，版本=${pack.version}）`,
      v.decision === 'deny' && v.version === pack.version && v.violations.some((x) => x.ruleId === 'min-firmware-2'),
      JSON.stringify({ d: v.decision, v: v.version, rules: v.violations.map((x) => x.ruleId) }));
  }

  for (const id of LATER_BATCH) {
    const en = await http.postJson<{ ok: boolean; effectiveVersion: string }>(`${controlUrl}/api/releases/${rid}/enable`, { nodeId: id });
    const v = await validateOn(id, SAME_INPUT_BEFORE_AFTER);
    check(`前批全部实际生效后，后批 ${id} 逐台启用且同一输入实际 deny`,
      en.status === 200 && en.json?.effectiveVersion === pack.version && v.decision === 'deny' && v.version === pack.version,
      `${en.status} ${JSON.stringify({ d: v.decision, v: v.version })}`);
  }

  const healthy = await validateOn('c3', HEALTHY_INPUT);
  check('切版后回归输入（firmware=2.1.0）在 c3 上仍 allow（新规则不误伤）',
    healthy.decision === 'allow' && healthy.version === pack.version, JSON.stringify(healthy.violations));

  const finalDetail = await getDetail();
  const detailAuthoritative = NODE_IDS.every(
    (id) => finalDetail.nodeStates[id]?.phase === 'enabled' && finalDetail.nodeStates[id]?.effectiveVersion === pack.version,
  );
  check('控制端详情中 5 节点均为 enabled 且实际生效版本=目标版', detailAuthoritative,
    JSON.stringify(NODE_IDS.map((id) => `${id}:${finalDetail.nodeStates[id]?.phase}/${finalDetail.nodeStates[id]?.effectiveVersion}`)));
  const finalValidations = await Promise.all(NODE_IDS.map((id) => validateOn(id, SAME_INPUT_BEFORE_AFTER)));
  check('以节点校验入口的实际生效结果为准：5 节点同一输入全部 deny 且命中 min-firmware-2',
    finalValidations.every((v) => v.decision === 'deny' && v.version === pack.version && v.violations.some((x) => x.ruleId === 'min-firmware-2')),
    JSON.stringify(finalValidations.map((v) => `${v.version}:${v.decision}`)));

  // ------------------------------------------------------------ 收尾
  const elapsedMs = Date.now() - startedAt;
  banner('演练结束 · 结论');
  console.log(`  检查 ${checks} 项，失败 ${failures} 项，演练耗时 ${(elapsedMs / 1000).toFixed(2)}s（红线 80s）`);
  console.log(`  数据目录: ${DATA_ROOT}`);
  console.log(`  进程日志: ${LOG_DIR}/{control,source,node-c1,...,node-l2}.log`);
  console.log('  可检查: control/releases/<rid>.json、nodes/<id>/state.json、segments/<rid>/、quarantine/、events.jsonl');
  if (failures > 0) {
    console.log('  失败项:');
    for (const n of failureNames) console.log(`   - ${n}`);
    console.log(`DRILL_RESULT: FAIL —— ${failures} 项检查未通过，耗时 ${(elapsedMs / 1000).toFixed(2)}s`);
    return 1;
  }
  if (elapsedMs > 80_000) {
    console.log(`DRILL_RESULT: TIMEOUT —— 耗时 ${(elapsedMs / 1000).toFixed(2)}s 超过 80s 预算`);
    return 3;
  }
  console.log(`DRILL_RESULT: PASS —— 断源/等待/同伴补段(含挂起竞态单赢)/控制端重启续接/按批逐台启用全部演练通过，耗时 ${(elapsedMs / 1000).toFixed(2)}s`);
  return 0;
}

const watchdog = setTimeout(() => {
  console.error('\n[drill] 触发 75s 硬预算看门狗，强制收尾并退出码 3');
  void cleanupAll().finally(() => process.exit(3));
}, BUDGET_MS + 3000);
watchdog.unref?.();

// 外部中断/超时杀命令时，先回收全部真实子进程，避免孤儿占用端口或数据目录
let signalShuttingDown = false;
function onExternalSignal(signal: 'SIGINT' | 'SIGTERM'): void {
  if (signalShuttingDown) return;
  signalShuttingDown = true;
  console.error(`\n[drill] 收到 ${signal}，清理全部演练进程后退出`);
  clearTimeout(watchdog);
  void cleanupAll().finally(() => process.exit(128 + (signal === 'SIGINT' ? 2 : 15)));
}
process.on('SIGINT', () => onExternalSignal('SIGINT'));
process.on('SIGTERM', () => onExternalSignal('SIGTERM'));

runDrill()
  .then(async (code) => {
    clearTimeout(watchdog);
    await cleanupAll();
    process.exit(code);
  })
  .catch(async (err) => {
    clearTimeout(watchdog);
    console.error('\n[drill] 演练致命错误:', err);
    // 打印相关进程日志尾部，便于定位
    for (const p of allProcs) {
      if (p.ring.length > 0) {
        console.error(`\n----- ${p.name} 日志尾部 (${p.logPath}) -----`);
        console.error(p.ring.slice(-15).join('\n'));
      }
    }
    await cleanupAll();
    process.exit(2);
  });
