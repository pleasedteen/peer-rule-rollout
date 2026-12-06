#!/usr/bin/env node
import { NodeAgent } from './NodeAgent';
import { resolve } from 'node:path';

function parseArgs(argv: string[]): {
  nodeId: string;
  dataDir: string;
  controlUrl: string;
  port: number;
  transferDelayMs: number;
  sourceFetchTimeoutMs: number;
} {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args.set(key, next);
        i += 1;
      } else {
        args.set(key, 'true');
      }
    }
  }
  const nodeId = args.get('id') ?? process.env.NODE_ID ?? 'node-1';
  return {
    nodeId,
    dataDir: resolve(process.cwd(), args.get('data-dir') ?? `.data/nodes/${nodeId}`),
    controlUrl: args.get('control-url') ?? process.env.CONTROL_URL ?? 'http://127.0.0.1:8787',
    port: Number(args.get('port') ?? process.env.NODE_PORT ?? 0),
    transferDelayMs: Number(args.get('transfer-delay-ms') ?? process.env.TRANSFER_DELAY_MS ?? 0),
    sourceFetchTimeoutMs: Number(args.get('source-fetch-timeout-ms') ?? process.env.SOURCE_FETCH_TIMEOUT_MS ?? 20_000),
  };
}

async function main(): Promise<void> {
  const cfg = parseArgs(process.argv.slice(2));
  const agent = new NodeAgent({
    nodeId: cfg.nodeId,
    dataDir: cfg.dataDir,
    controlUrl: cfg.controlUrl,
    port: cfg.port,
    transferDelayMs: cfg.transferDelayMs,
    sourceFetchTimeoutMs: cfg.sourceFetchTimeoutMs,
    heartbeatIntervalMs: 1000,
    log: (line) => console.log(line),
  });
  await agent.start();
  console.log('');
  console.log(`园区规则发布中间件 · 节点 ${cfg.nodeId} 已启动`);
  console.log(`  校验入口:   POST ${agent.baseUrl}/agent/validate  body: {"input":{...}}`);
  console.log(`  节点状态:   GET  ${agent.baseUrl}/agent/state`);
  console.log(`  控制端:     ${cfg.controlUrl}`);
  console.log(`  持久化目录: ${cfg.dataDir}`);
  console.log('');

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n[node ${cfg.nodeId}] 收到 ${signal}，正在关闭...`);
    await agent.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('节点启动失败:', err);
  process.exit(1);
});
