import { createHash, randomBytes } from 'node:crypto';

export function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256Short(buf: Buffer | string): string {
  return sha256(buf).slice(0, 12);
}

/** 稳定 JSON 序列化：键排序、无空白，保证打包/校验字节一致 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** 按固定大小切分字节；最后一段可能较短 */
export function chunkBuffer(buf: Buffer, segmentSize: number): Buffer[] {
  if (segmentSize <= 0) throw new Error('segmentSize must be positive');
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < buf.length; offset += segmentSize) {
    chunks.push(buf.subarray(offset, Math.min(offset + segmentSize, buf.length)));
  }
  return chunks;
}

/** 把缓冲精确切成 n 个等长分段（长度必须能整除 n） */
export function splitEqualSegments(buf: Buffer, n: number): Buffer[] {
  if (n <= 0) throw new Error('segment count must be positive');
  if (buf.length % n !== 0) {
    throw new Error(`buffer length ${buf.length} is not divisible by ${n}`);
  }
  const size = buf.length / n;
  return chunkBuffer(buf, size);
}

export function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 取一个当前空闲的本地端口（探测后释放，存在极小竞争，测试夹具可接受） */
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const net = require('node:net') as typeof import('node:net');
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('cannot pick port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}
