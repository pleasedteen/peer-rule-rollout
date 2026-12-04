import type { RulePack, ValidateInput, ValidateResult, RuleViolation } from '../shared/types';
import { nowIso } from '../shared/util';

/**
 * 发布前在所有节点本地生效的基线规则（v1）。
 * 节点首次启动时把它写入本地不可变 pack 快照，回退时直接切回，无需重写整包。
 */
export const BASELINE_PACK: RulePack = {
  format: 'park-access-rules/v1',
  version: 'rules-v1-2026-11-01',
  releasedAt: '2026-11-01T00:00:00.000Z',
  rules: [
    { id: 'req-deviceId', kind: 'required', field: 'deviceId', message: '缺少设备标识 deviceId' },
    { id: 'req-firmware', kind: 'required', field: 'firmware', message: '缺少固件版本 firmware' },
    { id: 'len-payload', kind: 'maxLength', field: 'payload', value: 4096, message: '上报载荷超过 4096 字节' },
    { id: 'deny-blocked-prefix', kind: 'prefixDeny', field: 'deviceId', value: 'BLOCKED-', message: '设备已被封禁' },
  ],
};

function compareVersion(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = Number.isNaN(pa[i] ?? 0) ? 0 : (pa[i] ?? 0);
    const y = Number.isNaN(pb[i] ?? 0) ? 0 : (pb[i] ?? 0);
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function byteLength(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (value === undefined || value === null) return 0;
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** 用当前生效规则包校验同一输入；纯函数，便于测试与节点 HTTP 入口共用 */
export function validateWithPack(pack: RulePack, input: ValidateInput, releaseId?: string): ValidateResult {
  const violations: RuleViolation[] = [];
  for (const rule of pack.rules) {
    const raw = input[rule.field];
    let violated = false;
    switch (rule.kind) {
      case 'required':
        violated = raw === undefined || raw === null || raw === '';
        break;
      case 'maxLength':
        violated = byteLength(raw) > Number(rule.value ?? 0);
        break;
      case 'prefixDeny':
        violated = typeof raw === 'string' && typeof rule.value === 'string' && raw.startsWith(rule.value);
        break;
      case 'containsDeny':
        violated = typeof raw === 'string' && typeof rule.value === 'string' && raw.includes(rule.value);
        break;
      case 'minFirmware':
        if (typeof raw === 'string' && /^\d+(\.\d+)*$/.test(raw)) {
          violated = compareVersion(raw, String(rule.value)) < 0;
        } else {
          violated = true; // 固件版本缺失或格式不可解析，按新规则拒绝
        }
        break;
      default:
        break;
    }
    if (violated) violations.push({ ruleId: rule.id, message: rule.message, field: rule.field });
  }
  return {
    decision: violations.length === 0 ? 'allow' : 'deny',
    version: pack.version,
    releaseId,
    violations,
    evaluatedAt: nowIso(),
  };
}

/** 切版前后用于对比的同一输入：旧规则放行，新规则因固件过低拒绝 */
export const SAME_INPUT_BEFORE_AFTER: ValidateInput = {
  deviceId: 'DEV-7788',
  firmware: '1.9.0',
  deviceType: 'gateway',
  siteId: 'SITE-A',
  payload: { temperature: 26.5, online: true },
};

/** 回归输入：新旧版本都应放行 */
export const HEALTHY_INPUT: ValidateInput = {
  deviceId: 'DEV-8899',
  firmware: '2.1.0',
  deviceType: 'gateway',
  siteId: 'SITE-A',
  payload: { temperature: 24.0 },
};

/** 新规则额外拦截的旧型号输入 */
export const LEGACY_TYPE_INPUT: ValidateInput = {
  deviceId: 'DEV-1024',
  firmware: '3.0.0',
  deviceType: 'legacy-gateway',
  payload: { pong: true },
};

/**
 * 构造验收用新规则包，并通过 padding 把序列化字节精确补成 2 * segmentSize，
 * 从而得到“两段等大、合起来是整包”的确定性场景。
 * segmentSize 作为“每段最小字节数”，实际大小会随中文消息的 UTF-8 长度自动放大。
 */
export function buildEqualTwoSegmentPack(minSegmentSize = 256): { pack: RulePack; segmentSize: number } {
  const base: RulePack = {
    format: 'park-access-rules/v1',
    version: 'rules-v2-2026-12-04',
    releasedAt: '2026-12-04T02:00:00.000Z',
    rules: [
      ...BASELINE_PACK.rules,
      {
        id: 'req-site-id',
        kind: 'required',
        field: 'siteId',
        message: '新版规则要求上报必须携带 siteId',
      },
      {
        id: 'min-firmware-2',
        kind: 'minFirmware',
        field: 'firmware',
        value: '2.0.0',
        message: '固件版本过低，新版准入要求 firmware >= 2.0.0',
      },
      {
        id: 'deny-legacy-type',
        kind: 'prefixDeny',
        field: 'deviceType',
        value: 'legacy-',
        message: 'legacy- 前缀的旧型号网关不再允许接入',
      },
    ],
  };
  const baseLen = Buffer.byteLength(JSON.stringify(base), 'utf8');
  const segmentSize = Math.max(minSegmentSize, Math.ceil(baseLen / 2) + 64);
  const targetTotal = segmentSize * 2;
  return padToLength(base, targetTotal, 'P', 20000, segmentSize);
}

/** 普通多段夹具包（用于缺段等待 / 损坏补传场景），4 段等长 */
export function buildFourSegmentPack(minSegmentSize = 128): { pack: RulePack; segmentSize: number } {
  const base: RulePack = {
    format: 'park-access-rules/v1',
    version: 'rules-v2-2026-12-04-multi',
    releasedAt: '2026-12-04T02:05:00.000Z',
    rules: [
      ...BASELINE_PACK.rules,
      {
        id: 'min-firmware-2',
        kind: 'minFirmware',
        field: 'firmware',
        value: '2.0.0',
        message: '固件版本过低，新版准入要求 firmware >= 2.0.0',
      },
    ],
  };
  const baseLen = Buffer.byteLength(JSON.stringify(base), 'utf8');
  const segmentSize = Math.max(minSegmentSize, Math.ceil(baseLen / 4) + 64);
  const targetTotal = segmentSize * 4;
  return padToLength(base, targetTotal, 'Q', 20000, segmentSize);
}

/** 用 ASCII padding 把规则包序列化字节精确补到 targetTotal（每个填充字符 1 字节） */
function padToLength(
  base: RulePack,
  targetTotal: number,
  fillChar: string,
  maxPad: number,
  segmentSize: number,
): { pack: RulePack; segmentSize: number } {
  for (let n = 0; n <= maxPad; n += 1) {
    const pack: RulePack = { ...base, padding: fillChar.repeat(n) };
    const len = Buffer.byteLength(JSON.stringify(pack), 'utf8');
    if (len === targetTotal) return { pack, segmentSize };
    if (len > targetTotal) break;
  }
  throw new Error(`无法把规则包补成 ${targetTotal} 字节等长分段`);
}
