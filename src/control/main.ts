#!/usr/bin/env node
import { ControlServer } from './ControlServer';
import { resolve } from 'node:path';

function parseArgs(argv: string[]): { dataDir: string; port: number; relayIntervalMs: number } {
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
  return {
    dataDir: resolve(process.cwd(), args.get('data-dir') ?? '.data/control'),
    port: Number(args.get('port') ?? process.env.CONTROL_PORT ?? 8787),
    relayIntervalMs: Number(args.get('relay-interval-ms') ?? process.env.RELAY_INTERVAL_MS ?? 300),
  };
}

async function main(): Promise<void> {
  const { dataDir, port, relayIntervalMs } = parseArgs(process.argv.slice(2));
  const control = new ControlServer({ dataDir, port, relayIntervalMs, log: (line) => console.log(line) });
  await control.start();
  console.log('');
  console.log('园区规则发布中间件 · 控制端已启动');
  console.log(`  健康检查:   ${control.baseUrl}/health`);
  console.log(`  发布列表:   ${control.baseUrl}/api/releases`);
  console.log(`  节点注册表: ${control.baseUrl}/api/nodes`);
  console.log(`  自动接力节拍: ${relayIntervalMs}ms（发布经 /relay/auto 武装后生效，重启自动恢复）`);
  console.log(`  持久化目录: ${dataDir}`);
  console.log('');

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n[control] 收到 ${signal}，正在关闭...`);
    await control.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('控制端启动失败:', err);
  process.exit(1);
});
