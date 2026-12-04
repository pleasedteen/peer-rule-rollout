import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface HttpResponse<T = unknown> {
  status: number;
  headers: http.IncomingHttpHeaders;
  json: T | null;
  text: string;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** 极简 HTTP 客户端：JSON 自动序列化，也支持原始字节（分段传输） */
export class HttpClient {
  constructor(private readonly defaultTimeoutMs = 15_000) {}

  async request<T = unknown>(url: string, opts: RequestOptions = {}): Promise<HttpResponse<T>> {
    const method = opts.method ?? 'GET';
    const body = opts.body === undefined ? null : opts.body;
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    let payload: Buffer | undefined;
    if (body !== null && body !== undefined) {
      if (Buffer.isBuffer(body)) payload = body;
      else if (typeof body === 'string') payload = Buffer.from(body, 'utf8');
      else {
        payload = Buffer.from(JSON.stringify(body), 'utf8');
        headers['content-type'] = headers['content-type'] ?? 'application/json; charset=utf-8';
      }
      headers['content-length'] = String(payload.length);
    }
    const u = new URL(url);
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    return await new Promise<HttpResponse<T>>((resolve, reject) => {
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json: T | null = null;
            if (text) {
              try {
                json = JSON.parse(text) as T;
              } catch {
                json = null;
              }
            }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error(`HTTP 请求超时: ${method} ${url}`)));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async get<T = unknown>(url: string, headers?: Record<string, string>): Promise<HttpResponse<T>> {
    return this.request<T>(url, { method: 'GET', headers });
  }

  async postJson<T = unknown>(url: string, body: unknown, headers?: Record<string, string>): Promise<HttpResponse<T>> {
    return this.request<T>(url, { method: 'POST', body: body ?? {}, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
  }

  async putRaw<T = unknown>(url: string, body: Buffer, headers: Record<string, string>): Promise<HttpResponse<T>> {
    return this.request<T>(url, { method: 'PUT', body, headers });
  }

  /** 拉取原始字节（分段验真用）：不做 UTF-8/JSON 解码，返回状态码与完整 Buffer */
  getBuffer(url: string, timeoutMs = 15_000): Promise<{ status: number; bytes: Buffer }> {
    const u = new URL(url);
    return new Promise<{ status: number; bytes: Buffer }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method: 'GET',
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, bytes: Buffer.concat(chunks) }));
        },
      );
      req.on('timeout', () => req.destroy(new Error(`HTTP 字节拉取超时: ${url}`)));
      req.on('error', reject);
      req.end();
    });
  }
}

/** 读取请求原始字节，带大小上限（规则分段很小，上限给足 64MB） */
export function readRawBody(req: http.IncomingMessage, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error(`请求体超过上限 ${maxBytes} 字节`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

export function sendError(res: http.ServerResponse, status: number, message: string, extra?: Record<string, unknown>): void {
  sendJson(res, status, { ok: false, error: message, ...extra });
}

export function listenServer(server: http.Server, port: number, host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address() as AddressInfo | null;
      resolve(addr ? addr.port : port);
    });
  });
}

export function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    // 强制释放保持连接的 socket，避免测试进程挂住
    server.closeAllConnections?.();
  });
}
