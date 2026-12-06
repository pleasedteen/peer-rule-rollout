#!/usr/bin/env node
/**
 * 维护窗口规则源 · 独立进程入口（npm run drill 会按启动说明方式 spawn 它）。
 *
 * 与测试夹具里的 SourceServer 同一实现，但作为真实 OS 进程运行，
 * 支持故障管控口：
 *   GET  /health            健康检查（含当前模式）
 *   GET  /admin/state       请求时间线 / 在途挂起请求
 *   POST /admin/mode        { "mode": "online" | "offline" | "hang",
 *                             "hangMs": 8000, "hangIndexes": [3] }
 *   GET  /segments/:i       分段字节（offline→503；hang→延迟后响应）
 *
 * 用法：
 *   node dist/src/source/main.js --port 19200 \
 *     --pack-file .data/drill/upstream-pack.json \
 *     --segment-size 512 --release-id rel-drill-xxxx
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SourceServer } from './SourceServer';
import type { RulePack } from '../shared/types';

function parseArgs(argv: string[]): Record<string, string> {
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
  return Object.fromEntries(args);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const packFile = args['pack-file'];
  if (!packFile) throw new Error('缺少 --pack-file（规则包 JSON）');
  const pack = JSON.parse(readFileSync(resolve(process.cwd(), packFile), 'utf8')) as RulePack;
  const segmentSize = Number(args['segment-size'] ?? 256 * 1024);
  const releaseId = args['release-id'] ?? 'rel-source';
  const port = Number(args.port ?? process.env.SOURCE_PORT ?? 0);
  const initialMode = (args.mode as 'online' | 'offline' | 'hang' | undefined) ?? 'online';
  const hangMs = Number(args['hang-ms'] ?? 8000);
  const hangIndexes = args['hang-indexes']
    ? args['hang-indexes'].split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n))
    : [];

  const source = new SourceServer({
    pack,
    segmentSize,
    releaseId,
    port,
    mode: initialMode,
    hangMs,
    hangIndexes,
    log: (line) => console.log(line),
  });
  await source.start();
  console.log('');
  console.log('园区规则发布中间件 · 维护窗口上游源已启动');
  console.log(`  地址:       ${source.baseUrl}`);
  console.log(`  管控口:     ${source.baseUrl}/admin/state`);
  console.log(`  发布:       ${releaseId}（${source.manifest.segmentCount} 段，每段 ${segmentSize}B 量级）`);
  console.log('');

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n[source] 收到 ${signal}，正在关闭...`);
    await source.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('规则源启动失败:', err);
  process.exit(1);
});
