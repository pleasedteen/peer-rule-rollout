import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

// 供存储模块直接从持久化层取用的文件系统原语
export { existsSync, readFileSync, renameSync, readdirSync };

/** 确保目录存在（递归） */
export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

/** 原子写文件：先写临时文件再 rename，避免重启时读到半截状态 */
export function writeFileAtomic(path: string, data: Buffer | string): void {
  ensureDir(dirname(path));
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export function writeJsonAtomic(path: string, value: unknown): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function readJsonOrThrow<T>(path: string): T {
  const value = readJson<T>(path);
  if (value === null) throw new Error(`状态文件不存在: ${path}`);
  return value;
}

export function appendJsonl(path: string, record: unknown): void {
  ensureDir(dirname(path));
  appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
}

export function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim().length > 0);
  return lines.map((line) => JSON.parse(line) as T);
}

export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((name) => join(dir, name));
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 递归列出目录下所有文件 */
export function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full));
    else if (st.isFile()) out.push(full);
  }
  return out;
}
