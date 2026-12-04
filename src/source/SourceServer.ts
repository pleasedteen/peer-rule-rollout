import http from 'node:http';
import { buildReleasePackage } from '../node/NodeStore';
import { sendJson, sendError, listenServer, closeServer } from '../shared/http';
import type { Manifest, RulePack } from '../shared/types';
import { nowIso } from '../shared/util';

export interface SourceRequestLog {
  index: number;
  at: string;
  bytes: number;
}

export interface SourceServerOptions {
  pack: RulePack;
  segmentSize: number;
  releaseId?: string;
  port?: number;
  host?: string;
  /** 初始是否在线（夹具可先建离线源再恢复） */
  online?: boolean;
  log?: (line: string) => void;
}

/**
 * 上游规则源：只在维护窗口在线。
 * 提供清单与分段字节；可模拟“源端关停”（在线闸门返回 503）与恢复。
 */
export class SourceServer {
  readonly manifest: Manifest;
  private readonly chunks: Buffer[] = [];
  private server: http.Server | null = null;
  actualPort = 0;
  baseUrl = '';
  online: boolean;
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
    this.online = opts.online ?? true;
    this.log = opts.log ?? (() => {});
  }

  async start(): Promise<number> {
    this.server = http.createServer((req, res) => this.handle(req, res).catch((err) => {
      if (!res.headersSent) sendError(res, 500, (err as Error).message);
      else res.end();
    }));
    this.actualPort = await listenServer(this.server, this.opts.port ?? 0, this.opts.host ?? '127.0.0.1');
    this.baseUrl = `http://127.0.0.1:${this.actualPort}`;
    this.log(`[source] 规则源在线 ${this.baseUrl}（release=${this.manifest.releaseId}，${this.manifest.segmentCount} 段）`);
    return this.actualPort;
  }

  async close(): Promise<void> {
    if (this.server) await closeServer(this.server);
    this.server = null;
    this.log('[source] 规则源已关停');
  }

  /** 断源/恢复闸门：不关闭监听端口，直接让数据面不可用（等价源端下线） */
  setOnline(online: boolean): void {
    this.online = online;
    this.log(`[source] 规则源 ${online ? '恢复在线' : '已断源（分段请求将失败）'}`);
  }

  requestIndexes(): number[] {
    return this.requests.map((r) => r.index);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = url.pathname;
    if (!this.online) return sendError(res, 503, '源端已关停（维护窗口外）');

    if (req.method === 'GET' && (p === '/manifest' || p === '/source/manifest')) {
      sendJson(res, 200, { ok: true, manifest: this.manifest });
      return;
    }
    let m: RegExpMatchArray | null;
    if (req.method === 'GET' && (m = p.match(/^\/(?:source\/)?segments\/(\d+)$/))) {
      const index = Number(m[1]);
      const meta = this.manifest.segments[index];
      const bytes = this.chunks[index];
      if (!meta || !bytes) return sendError(res, 404, `源端没有分段 ${index}`);
      this.requests.push({ index, at: nowIso(), bytes: bytes.length });
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-release-id': this.manifest.releaseId,
        'x-segment-index': String(index),
        'x-segment-sha256': meta.sha256,
        'x-segment-size': String(meta.size),
      });
      res.end(bytes);
      return;
    }
    sendError(res, 404, `未知源端路由 ${req.method} ${p}`);
  }
}
