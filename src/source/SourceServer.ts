import http from 'node:http';
import { buildReleasePackage } from '../node/NodeStore';
import { sendJson, sendError, listenServer, closeServer, readRawBody } from '../shared/http';
import type { Manifest, RulePack } from '../shared/types';
import { nowIso, sleep } from '../shared/util';

export interface SourceRequestLog {
  index: number;
  at: string;
  bytes: number;
  /** 分段请求到达时刻（epoch ms），挂起注入时用于证明“同伴先于上游响应” */
  arrivedMs?: number;
  /** 上游真正给出响应的时刻（epoch ms）；挂起期间为 undefined */
  respondedAt?: string;
  respondedMs?: number;
  /** 本次请求是否被故障夹具挂起延迟 */
  delayed?: boolean;
}

/**
 * 上游工作模式：
 *  - online：维护窗口内正常供段；
 *  - offline：窗口结束/断源，分段接口直接 503（请求快速失败）；
 *  - hang：接受分段请求但故意不响应（模拟“上游请求还挂着”），
 *    到 hangMs 后再按正常字节应答，用于竞态演练。
 */
export type SourceMode = 'online' | 'offline' | 'hang';

export interface SourceModeConfig {
  mode: SourceMode;
  hangMs?: number;
  /** 仅挂起这些分段下标；不传/空表示挂起全部分段 */
  hangIndexes?: number[];
}

export interface SourceServerOptions {
  pack: RulePack;
  segmentSize: number;
  releaseId?: string;
  port?: number;
  host?: string;
  /** 初始是否在线（夹具可先建离线源再恢复）；与 mode 二选一，mode 优先 */
  online?: boolean;
  mode?: SourceMode;
  hangMs?: number;
  hangIndexes?: number[];
  log?: (line: string) => void;
}

/**
 * 上游规则源：只在维护窗口在线。
 * 提供清单与分段字节；可模拟“源端关停”（在线闸门返回 503）、恢复，
 * 以及“请求挂起”（接受连接但延迟响应）等故障形态，并记录每轮分段请求时间线。
 */
export class SourceServer {
  readonly manifest: Manifest;
  private readonly chunks: Buffer[] = [];
  private server: http.Server | null = null;
  actualPort = 0;
  baseUrl = '';
  mode: SourceMode;
  hangMs: number;
  hangIndexes: Set<number>;
  readonly requests: SourceRequestLog[] = [];
  private readonly log: (line: string) => void;

  constructor(private readonly opts: SourceServerOptions) {
    const releaseId = opts.releaseId ?? 'rel-source';
    const built = buildReleasePackage(releaseId, opts.pack, opts.segmentSize);
    this.manifest = built.manifest;
    // 直接从包字节按清单切分，保证与哈希清单一致
    const packBytes = Buffer.from(JSON.stringify(opts.pack), 'utf8');
    let offset = 0;
    for (const meta of this.manifest.segments) {
      this.chunks.push(packBytes.subarray(offset, offset + meta.size));
      offset += meta.size;
    }
    this.mode = opts.mode ?? (opts.online === false ? 'offline' : 'online');
    this.hangMs = opts.hangMs ?? 8000;
    this.hangIndexes = new Set(opts.hangIndexes ?? []);
    this.log = opts.log ?? (() => {});
  }

  get online(): boolean {
    return this.mode === 'online';
  }

  async start(): Promise<number> {
    this.server = http.createServer((req, res) => this.handle(req, res).catch((err) => {
      if (!res.headersSent) sendError(res, 500, (err as Error).message);
      else res.end();
    }));
    this.actualPort = await listenServer(this.server, this.opts.port ?? 0, this.opts.host ?? '127.0.0.1');
    this.baseUrl = `http://127.0.0.1:${this.actualPort}`;
    this.log(`[source] 规则源在线 ${this.baseUrl}（release=${this.manifest.releaseId}，${this.manifest.segmentCount} 段，模式=${this.mode}）`);
    return this.actualPort;
  }

  async close(): Promise<void> {
    if (this.server) await closeServer(this.server);
    this.server = null;
    this.log('[source] 规则源已关停');
  }

  /** 断源/恢复闸门：不关闭监听端口，直接让数据面不可用（等价源端下线） */
  setOnline(online: boolean): void {
    this.setMode(online ? 'online' : 'offline');
  }

  /** 切换故障模式（供演练脚本/管理口调用） */
  setMode(mode: SourceMode, config: Omit<SourceModeConfig, 'mode'> = {}): void {
    this.mode = mode;
    if (typeof config.hangMs === 'number') this.hangMs = config.hangMs;
    if (config.hangIndexes) this.hangIndexes = new Set(config.hangIndexes);
    const detail =
      mode === 'hang'
        ? `hang ${this.hangMs}ms，挂起段=[${[...this.hangIndexes].sort((a, b) => a - b).join(',') || '全部'}]`
        : mode === 'offline'
          ? '分段请求将失败(503)'
          : '正常供段';
    this.log(`[source] 规则源模式切换 → ${mode}（${detail}）`);
  }

  adminState(): { mode: SourceMode; hangMs: number; hangIndexes: number[]; requests: SourceRequestLog[]; inflight: SourceRequestLog[] } {
    return {
      mode: this.mode,
      hangMs: this.hangMs,
      hangIndexes: [...this.hangIndexes].sort((a, b) => a - b),
      requests: this.requests.map((r) => ({ ...r })),
      inflight: this.requests.filter((r) => r.respondedMs === undefined),
    };
  }

  requestIndexes(): number[] {
    return this.requests.map((r) => r.index);
  }

  /** 等待指定分段的请求到达（可指定仍未响应），用于竞态演练的同步点 */
  async waitForRequest(index: number, opts: { inflight?: boolean; timeoutMs?: number } = {}): Promise<SourceRequestLog> {
    const deadline = Date.now() + (opts.timeoutMs ?? 5000);
    while (Date.now() < deadline) {
      const found = [...this.requests].reverse().find(
        (r) => r.index === index && (!opts.inflight || r.respondedMs === undefined),
      );
      if (found) return found;
      await sleep(20);
    }
    throw new Error(`等待上游分段 #${index} 请求${opts.inflight ? '（挂起中）' : ''}超时`);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && p === '/health') {
      sendJson(res, 200, { ok: true, role: 'source', mode: this.mode, baseUrl: this.baseUrl, releaseId: this.manifest.releaseId });
      return;
    }

    // 故障管控口（仅本地演练使用）
    if (method === 'GET' && p === '/admin/state') {
      sendJson(res, 200, { ok: true, ...this.adminState() });
      return;
    }
    if (method === 'POST' && p === '/admin/mode') {
      const body = (await readRawBody(req)).toString('utf8');
      const cfg = (body ? JSON.parse(body) : {}) as SourceModeConfig;
      this.setMode(cfg.mode ?? this.mode, cfg);
      sendJson(res, 200, { ok: true, ...this.adminState() });
      return;
    }

    if (this.mode === 'offline') return sendError(res, 503, '源端已关停（维护窗口外）');

    if (method === 'GET' && (p === '/manifest' || p === '/source/manifest')) {
      sendJson(res, 200, { ok: true, manifest: this.manifest });
      return;
    }
    let m: RegExpMatchArray | null;
    if (method === 'GET' && (m = p.match(/^\/(?:source\/)?segments\/(\d+)$/))) {
      const index = Number(m[1]);
      const meta = this.manifest.segments[index];
      const bytes = this.chunks[index];
      if (!meta || !bytes) return sendError(res, 404, `源端没有分段 ${index}`);
      const log: SourceRequestLog = {
        index,
        at: nowIso(),
        bytes: bytes.length,
        arrivedMs: Date.now(),
      };
      this.requests.push(log);

      const shouldHang = this.mode === 'hang' && (this.hangIndexes.size === 0 || this.hangIndexes.has(index));
      if (shouldHang) {
        log.delayed = true;
        // 故意挂起：不写任何响应字节，直到 hangMs 结束（模拟上游响应迟迟不到）
        await sleep(this.hangMs);
      }

      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-release-id': this.manifest.releaseId,
        'x-segment-index': String(index),
        'x-segment-sha256': meta.sha256,
        'x-segment-size': String(meta.size),
      });
      res.end(bytes);
      log.respondedAt = nowIso();
      log.respondedMs = Date.now();
      return;
    }
    sendError(res, 404, `未知源端路由 ${req.method} ${p}`);
  }
}
