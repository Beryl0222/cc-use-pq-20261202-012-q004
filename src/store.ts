import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  type AuditEntry, type CaptionDocument, type State, type DraftRevision,
  type ImpactBatch, type ImpactRecord, type RulePackRecord,
  SYSTEM_AUDIT_DOCUMENT, fail,
} from './model.js';
import { digest } from './signature.js';

interface Journal {
  state: State;
  events: AuditEntry[];
}

interface Envelope {
  payload: Journal;
  checksum: string;
}

interface LockOwner {
  pid: number;
  token: string;
  createdAt: string;
}

export interface Mutation<T> {
  output: T;
  action: string;
  documentId: string;
  version: number;
  time: string;
  kind?: AuditEntry['kind'];
}

function empty(): Journal {
  return {
    state: {
      schemaVersion: 2, sequence: 0, documents: [],
      rules: [], impactBatches: [], impactRecords: [],
    },
    events: [],
  };
}

/** 旧状态惰性升级：不重写历史文案与报告，只补齐新集合。 */
function migrateState(state: State): void {
  if (state.schemaVersion === 1) {
    state.schemaVersion = 2;
  }
  if (!Array.isArray(state.rules)) {
    state.rules = [];
  }
  if (!Array.isArray(state.impactBatches)) {
    state.impactBatches = [];
  }
  if (!Array.isArray(state.impactRecords)) {
    state.impactRecords = [];
  }
}

function errno(error: unknown): string {
  return (error as NodeJS.ErrnoException).code || '';
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (errno(error)) {
      throw error;
    }
    fail('CORRUPT_STATE', '持久化文件不是有效 JSON: ' + path);
  }
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function assertRevision(revision: DraftRevision): void {
  if (!revision || !isInteger(revision.version) || revision.version === 0 ||
    !revision.caption || !revision.report || !Array.isArray(revision.decisions) ||
    typeof revision.report.fingerprint !== 'string' || !Array.isArray(revision.report.findings)) {
    fail('CORRUPT_STATE', '保存的文案版本结构无效');
  }
  const findings = new Set(revision.report.findings.map(finding => finding.id));
  const decisions = new Set<string>();
  for (const decision of revision.decisions) {
    if (!findings.has(decision.findingId) || decisions.has(decision.findingId)) {
      fail('CORRUPT_STATE', '复核记录未对应唯一问题');
    }
    decisions.add(decision.findingId);
  }
}

function assertDocument(doc: CaptionDocument): void {
  if (!doc || typeof doc.id !== 'string' || !Array.isArray(doc.history) ||
      !Array.isArray(doc.publications) || !['editing', 'review', 'published'].includes(doc.status)) {
    fail('CORRUPT_STATE', '文案记录结构无效');
  }
  const versions = [...doc.history, doc.revision];
  for (const [i, version] of versions.entries()) {
    assertRevision(version);
    if (version.version !== i + 1) {
      fail('CORRUPT_STATE', '保存的文案版本不连续');
    }
  }
  let previous = 0;
  for (const published of doc.publications) {
    const version = versions[published.version - 1];
    if (!version || published.version <= previous || published.documentId !== doc.id ||
        published.reportFingerprint !== version.report.fingerprint ||
        published.text !== version.caption.targetText ||
        published.language !== version.caption.targetLanguage ||
        published.productId !== version.caption.productId) {
      fail('CORRUPT_STATE', '已发布记录与历史文案版本不一致');
    }
    previous = published.version;
  }
  if (doc.status === 'published' && previous !== doc.revision.version) {
    fail('CORRUPT_STATE', '当前已发布状态缺少对应发布记录');
  }
}

function assertRulePack(rule: RulePackRecord): void {
  if (!rule || typeof rule.id !== 'string' || typeof rule.glossaryVersion !== 'string'
    || typeof rule.fingerprint !== 'string' || !rule.glossary || !Array.isArray(rule.glossary.concepts)
    || !Array.isArray(rule.catalog) || typeof rule.registeredAt !== 'string') {
    fail('CORRUPT_STATE', '登记的规则版本结构无效');
  }
}

function assertImpactRecord(record: ImpactRecord, documentIds: Set<string>, ruleIds: Set<string>): void {
  if (!record || typeof record.id !== 'string' || !documentIds.has(record.documentId)
    || !Number.isSafeInteger(record.documentVersion) || record.documentVersion < 1
    || !ruleIds.has(record.targetRuleId) || !Array.isArray(record.changes)
    || !Array.isArray(record.correspondence) || !record.verification
    || typeof record.requiresAction !== 'boolean') {
    fail('CORRUPT_STATE', '词表影响复查记录结构无效');
  }
}

function assertImpactBatch(batch: ImpactBatch, ruleIds: Set<string>): void {
  if (!batch || typeof batch.id !== 'string' || !ruleIds.has(batch.targetRuleId)
    || !Array.isArray(batch.items) || !['running', 'completed'].includes(batch.status)) {
    fail('CORRUPT_STATE', '影响复查批次结构无效');
  }
  const seen = new Set<string>();
  for (const item of batch.items) {
    if (!item || typeof item.documentId !== 'string' || !Number.isSafeInteger(item.pinnedVersion)
      || !['pending', 'done', 'drifted'].includes(item.status) || seen.has(item.documentId)) {
      fail('CORRUPT_STATE', '影响复查批次条目结构无效');
    }
    seen.add(item.documentId);
  }
}

function validate(journal: Journal): void {
  if (!journal || !journal.state ||
      !Array.isArray(journal.state.documents) || !Array.isArray(journal.events) ||
      !isInteger(journal.state.sequence) || journal.state.sequence !== journal.events.length) {
    fail('CORRUPT_STATE', '持久化版本、序号或记录清单无效');
  }
  // 旧版本状态先惰性补齐新集合并升级版本号，再做结构校验。
  migrateState(journal.state);
  if (![1, 2].includes(journal.state.schemaVersion) ||
      !Array.isArray(journal.state.rules) ||
      !Array.isArray(journal.state.impactBatches) ||
      !Array.isArray(journal.state.impactRecords)) {
    fail('CORRUPT_STATE', '持久化版本、序号或记录清单无效');
  }
  const ids = new Set<string>();
  for (const doc of journal.state.documents) {
    assertDocument(doc);
    if (ids.has(doc.id)) {
      fail('CORRUPT_STATE', '出现重复文案编号');
    }
    ids.add(doc.id);
  }
  const ruleIds = new Set<string>();
  for (const rule of journal.state.rules) {
    assertRulePack(rule);
    if (ruleIds.has(rule.id)) {
      fail('CORRUPT_STATE', '出现重复规则版本编号');
    }
    ruleIds.add(rule.id);
  }
  if (journal.state.activeRuleId !== undefined && !ruleIds.has(journal.state.activeRuleId)) {
    fail('CORRUPT_STATE', '当前规则版本未登记');
  }
  const recordIds = new Set<string>();
  for (const record of journal.state.impactRecords) {
    assertImpactRecord(record, ids, ruleIds);
    if (recordIds.has(record.id)) {
      fail('CORRUPT_STATE', '出现重复影响复查记录');
    }
    recordIds.add(record.id);
  }
  for (const batch of journal.state.impactBatches) {
    assertImpactBatch(batch, ruleIds);
    for (const item of batch.items) {
      if (!ids.has(item.documentId)) {
        fail('CORRUPT_STATE', '复查批次引用未知文案');
      }
      if (item.recordId !== undefined && !recordIds.has(item.recordId)) {
        fail('CORRUPT_STATE', '复查批次引用未知影响记录');
      }
    }
  }
  for (let i = 0; i < journal.events.length; i++) {
    const event = journal.events[i];
    const systemEvent = event.kind === 'system' && event.documentId === SYSTEM_AUDIT_DOCUMENT;
    if (event.sequence !== i + 1 || (!ids.has(event.documentId) && !systemEvent) || !isInteger(event.version)) {
      fail('CORRUPT_STATE', '审计流水不连续或引用未知文案');
    }
  }
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errno(error) === 'ESRCH') {
      return false;
    }
    return true;
  }
}

export class Store {
  readonly path: string;
  private readonly lockPath: string;

  constructor(path: string) {
    this.path = resolve(path);
    this.lockPath = this.path + '.lock';
    mkdirSync(dirname(this.path), { recursive: true });
  }

  private readJournal(): Journal {
    if (!existsSync(this.path)) {
      return empty();
    }
    const value = readJson(this.path) as Envelope;
    if (!value || typeof value.checksum !== 'string' || !value.payload ||
        digest(value.payload) !== value.checksum) {
      fail('CORRUPT_STATE', '状态摘要校验失败，避免继续覆盖');
    }
    validate(value.payload);
    return value.payload;
  }

  private persist(payload: Journal): void {
    validate(payload);
    const envelope: Envelope = {
      payload,
      checksum: digest(payload),
    };
    const temp = this.path + '.' + randomUUID() + '.tmp';
    let fd: number | undefined;
    try {
      fd = openSync(temp, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify(envelope), 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temp, this.path);
      const parent = openSync(dirname(this.path), 'r');
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
      }
      if (existsSync(temp)) {
        unlinkSync(temp);
      }
    }
  }

  private lock(): LockOwner {
    const owner: LockOwner = {
      pid: process.pid,
      token: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    let fd: number;
    try {
      fd = openSync(this.lockPath, 'wx', 0o600);
    } catch (error) {
      if (errno(error) === 'EEXIST') {
        fail('STATE_BUSY', '另一个文案操作正在占用状态文件');
      }
      throw error;
    }
    try {
      writeFileSync(fd, JSON.stringify(owner));
      fsyncSync(fd);
    } catch (error) {
      unlinkSync(this.lockPath);
      throw error;
    } finally {
      closeSync(fd);
    }
    return owner;
  }

  private unlock(owner: LockOwner): void {
    const current = readJson(this.lockPath) as LockOwner;
    if (current.token !== owner.token) {
      fail('LOCK_CHANGED', '状态锁所有者已变化');
    }
    unlinkSync(this.lockPath);
  }

  recoverLock(): boolean {
    // Recovery is an explicit operator action. Normal writers never remove a lock.
    if (!existsSync(this.lockPath)) {
      return false;
    }
    const original = statSync(this.lockPath);
    const owner = readJson(this.lockPath) as LockOwner;
    if (!owner || typeof owner.token !== 'string' || !Number.isSafeInteger(owner.pid)) {
      fail('INVALID_LOCK', '状态锁内容不完整，需要核对原文件');
    }
    if (alive(owner.pid)) {
      fail('STATE_BUSY', '锁所有者进程仍存在');
    }
    const current = statSync(this.lockPath);
    if (current.ino !== original.ino || current.dev !== original.dev) {
      fail('LOCK_CHANGED', '状态锁已变化，请重新核对');
    }
    this.readJournal();
    unlinkSync(this.lockPath);
    return true;
  }

  read(): State {
    return structuredClone(this.readJournal().state);
  }

  audit(documentId?: string): AuditEntry[] {
    const events = this.readJournal().events;
    return structuredClone(documentId ? events.filter(e => e.documentId === documentId) : events);
  }

  transact<T>(operation: (state: State) => Mutation<T>): T {
    const owner = this.lock();
    try {
      const journal = this.readJournal();
      const result = operation(journal.state);
      journal.state.sequence++;
      journal.events.push({
        sequence: journal.state.sequence,
        action: result.action,
        documentId: result.documentId,
        version: result.version,
        time: result.time,
        ...(result.kind ? { kind: result.kind } : {}),
      });
      this.persist(journal);
      return structuredClone(result.output);
    } finally {
      this.unlock(owner);
    }
  }
}
