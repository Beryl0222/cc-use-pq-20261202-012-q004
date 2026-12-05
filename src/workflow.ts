import { randomUUID } from 'node:crypto';
import {
  type Caption, type CaptionDocument, type DraftRevision,
  type Publication, type State, type Decision, type Finding,
  type ImpactBatch, type ImpactBatchItem, type ImpactRecord,
  type ImpactDisposition, type RulePackRecord,
  asId, asText, fail, SYSTEM_AUDIT_DOCUMENT,
} from './model.js';
import { parseCaption } from './glossary.js';
import { Analyzer } from './analyzer.js';
import { Store } from './store.js';
import { buildRulePack, toRulePackRecord, requireRule, type RegisterRuleInput } from './rules.js';
import { computeImpact } from './impact.js';

type Clock = () => string;

function getDocument(state: State, id: string): CaptionDocument {
  const found = state.documents.find(document => document.id === id);
  if (!found) {
    fail('UNKNOWN_DOCUMENT', '未找到文案 ' + id);
  }
  return found;
}

function checkVersion(doc: CaptionDocument, version: number): void {
  if (!Number.isSafeInteger(version) || version !== doc.revision.version) {
    fail('STALE_VERSION', '文案已经更新，请重新读取当前版本');
  }
}

function checkFingerprint(revision: DraftRevision, fingerprint: string): void {
  if (fingerprint !== revision.report.fingerprint) {
    fail('STALE_ANALYSIS', '复核所依据的分析报告已经变化');
  }
}

function findingById(revision: DraftRevision, id: string): Finding {
  const finding = revision.report.findings.find(item => item.id === id);
  if (!finding) {
    fail('UNKNOWN_FINDING', '报告中不存在该问题');
  }
  return finding;
}

function validateTimestamp(time: string): string {
  if (!Number.isFinite(Date.parse(time))) {
    fail('INVALID_TIME', '操作时间无效');
  }
  return new Date(time).toISOString();
}

export interface ReviewAction {
  version: number;
  fingerprint: string;
  reviewer: string;
  reason: string;
  findingId: string;
}

export interface PublishAction {
  version: number;
  fingerprint: string;
  reviewer: string;
}

export interface ReviewSummary {
  resolutionRequired: string[];
  accepted: string[];
  ready: boolean;
}

export function summarize(revision: DraftRevision): ReviewSummary {
  const accepted: string[] = [];
  const resolutionRequired: string[] = [];
  for (const finding of revision.report.findings) {
    const decision = revision.decisions.find(d => d.findingId === finding.id);
    if (finding.severity === 'blocking' || !decision || decision.disposition !== 'accepted') {
      resolutionRequired.push(finding.id);
    } else {
      accepted.push(finding.id);
    }
  }
  return {
    resolutionRequired,
    accepted,
    ready: resolutionRequired.length === 0,
  };
}

export class Workflow {
  private readonly ruleAnalyzers = new Map<string, Analyzer>();

  constructor(
    private readonly store: Store,
    private readonly analyzer: Analyzer,
    private readonly clock: Clock = () => new Date().toISOString(),
  ) {}

  private now(): string {
    return validateTimestamp(this.clock());
  }

  private analyzeWith(
    analyzer: Analyzer, caption: Caption, version: number, time: string, ruleId?: string,
    impactRef?: DraftRevision['impactRef'],
  ): DraftRevision {
    const report = analyzer.analyze(caption);
    return {
      version,
      caption,
      report,
      createdAt: time,
      decisions: [],
      ...(ruleId ? { ruleId } : {}),
      ...(impactRef ? { impactRef } : {}),
    };
  }

  /** 登记规则包对应的分析器缓存（规则内容不可变，可安全复用）。 */
  private analyzerForPack(pack: RulePackRecord): Analyzer {
    const cacheKey = pack.id + ':' + pack.fingerprint;
    let analyzer = this.ruleAnalyzers.get(cacheKey);
    if (!analyzer) {
      analyzer = new Analyzer(pack.glossary, pack.catalog);
      this.ruleAnalyzers.set(cacheKey, analyzer);
    }
    return analyzer;
  }

  /**
   * 选择某个文案版本应使用的分析器：
   * 优先版本上钉住的 ruleId；其次按报告记录的词表版本匹配已登记规则；
   * 都没有时回退到构造 Workflow 时注入的当前分析器（兼容旧状态与旧测试）。
   */
  private analyzerForRevision(state: State, revision: DraftRevision): Analyzer {
    if (revision.ruleId) {
      const pack = state.rules.find(item => item.id === revision.ruleId);
      if (pack) {
        return this.analyzerForPack(pack);
      }
    }
    const versionMatches = state.rules.filter(pack => pack.glossaryVersion === revision.report.glossaryVersion);
    if (versionMatches.length === 1) {
      return this.analyzerForPack(versionMatches[0]);
    }
    if (versionMatches.length > 1) {
      const active = state.activeRuleId
        ? versionMatches.find(pack => pack.id === state.activeRuleId)
        : undefined;
      if (active) {
        return this.analyzerForPack(active);
      }
    }
    return this.analyzer;
  }

  /** 新编辑/新建使用的当前规则：已激活的登记包优先，否则用注入分析器。 */
  private activeAnalysis(state: State): { analyzer: Analyzer; ruleId?: string } {
    const active = state.activeRuleId
      ? state.rules.find(pack => pack.id === state.activeRuleId)
      : undefined;
    return active ? { analyzer: this.analyzerForPack(active), ruleId: active.id } : { analyzer: this.analyzer };
  }

  // ---- 规则版本登记 -------------------------------------------------------

  registerRules(input: RegisterRuleInput): RulePackRecord {
    const time = this.now();
    const draft = buildRulePack(input, time);
    const record = toRulePackRecord(draft, time);
    return this.store.transact(state => {
      if (state.rules.some(rule => rule.id === record.id)) {
        fail('DUPLICATE_RULE', '规则版本编号已登记: ' + record.id);
      }
      if (state.rules.some(rule => rule.fingerprint === record.fingerprint)) {
        fail('DUPLICATE_RULE', '相同词表与目录内容已登记为其他规则版本');
      }
      state.rules.push(record);
      if (input.activate === true || state.rules.length === 1) {
        state.activeRuleId = record.id;
      }
      return {
        output: record,
        action: 'register-rules',
        documentId: SYSTEM_AUDIT_DOCUMENT,
        version: 0,
        time,
        kind: 'system',
      };
    });
  }

  listRules(): RulePackRecord[] {
    return this.store.read().rules;
  }

  activeRuleId(): string | undefined {
    return this.store.read().activeRuleId;
  }

  getRule(id: string): RulePackRecord {
    return requireRule(this.store.read().rules, id);
  }

  setActiveRule(id: string): RulePackRecord {
    const time = this.now();
    return this.store.transact(state => {
      const pack = requireRule(state.rules, id);
      state.activeRuleId = pack.id;
      return {
        output: pack,
        action: 'activate-rule',
        documentId: SYSTEM_AUDIT_DOCUMENT,
        version: 0,
        time,
        kind: 'system',
      };
    });
  }

  // ---- 文案生命周期 -------------------------------------------------------

  create(id: string, input: unknown): CaptionDocument {
    const documentId = asId(id, '文案编号');
    const caption = parseCaption(input);
    const time = this.now();
    return this.store.transact(state => {
      if (state.documents.some(doc => doc.id === documentId)) {
        fail('DUPLICATE_DOCUMENT', '文案编号已存在');
      }
      const active = this.activeAnalysis(state);
      const document: CaptionDocument = {
        id: documentId,
        revision: this.analyzeWith(active.analyzer, caption, 1, time, active.ruleId),
        history: [],
        publications: [],
        status: 'editing',
        updatedAt: time,
      };
      state.documents.push(document);
      return {
        output: document,
        action: 'create',
        documentId,
        version: 1,
        time,
      };
    });
  }

  get(id: string): CaptionDocument {
    return getDocument(this.store.read(), id);
  }

  list(): CaptionDocument[] {
    return this.store.read().documents;
  }

  revise(id: string, version: number, caption: unknown): CaptionDocument {
    const parsed = parseCaption(caption);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, version);
      const previous = doc.revision;
      if (parsed.productId !== previous.caption.productId ||
          parsed.sourceLanguage !== previous.caption.sourceLanguage ||
          parsed.targetLanguage !== previous.caption.targetLanguage) {
        fail('IMMUTABLE_DOCUMENT_IDENTITY', '文案所属商品和语言对不能修改');
      }
      const active = this.activeAnalysis(state);
      const next = this.analyzeWith(active.analyzer, parsed, version + 1, time, active.ruleId);
      doc.history.push(previous);
      doc.revision = next;
      doc.status = 'editing';
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'revise',
        documentId: id,
        version: next.version,
        time,
      };
    });
  }

  /**
   * 规则升级后的重新复核：原文不变，按指定（或当前激活）规则重新分析并生成新版本。
   * 旧版本及其报告、决策原样保留；新版本必须重新进入复核与发布流程。
   */
  recheck(id: string, version: number, options: { ruleId?: string } = {}): CaptionDocument {
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, version);
      const targetId = options.ruleId ?? state.activeRuleId;
      if (!targetId) {
        fail('NO_ACTIVE_RULE', '尚未登记或激活任何规则版本，无法按新词表重新复核');
      }
      const pack = requireRule(state.rules, targetId);
      const impactRecord = [...state.impactRecords]
        .filter(record => record.documentId === id && record.targetRuleId === pack.id
          && record.documentVersion === version)
        .sort((a, b) => b.computedAt.localeCompare(a.computedAt))[0];
      const next = this.analyzeWith(
        this.analyzerForPack(pack), doc.revision.caption, version + 1, time, pack.id,
        impactRecord ? { recordId: impactRecord.id, targetRuleId: pack.id, pinnedVersion: version } : undefined,
      );
      doc.history.push(doc.revision);
      doc.revision = next;
      doc.status = 'editing';
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'recheck',
        documentId: id,
        version: next.version,
        time,
      };
    });
  }

  requestReview(id: string, version: number, fingerprint: string): CaptionDocument {
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, version);
      checkFingerprint(doc.revision, fingerprint);
      if (doc.status !== 'editing') {
        fail('INVALID_TRANSITION', '只有编辑中的文案可以进入复核');
      }
      doc.status = 'review';
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'request-review',
        documentId: id,
        version,
        time,
      };
    });
  }

  acceptWarning(id: string, action: ReviewAction): CaptionDocument {
    const reviewer = asText(action.reviewer, '复核人', 100);
    const reason = asText(action.reason, '复核依据', 1000);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, action.version);
      checkFingerprint(doc.revision, action.fingerprint);
      if (doc.status !== 'review') {
        fail('INVALID_TRANSITION', '当前文案未进入复核状态');
      }
      const finding = findingById(doc.revision, action.findingId);
      if (finding.severity === 'blocking') {
        fail('BLOCKING_FINDING', '阻断问题必须修正文案后重新分析');
      }
      if (doc.revision.decisions.some(item => item.findingId === finding.id)) {
        fail('DUPLICATE_DECISION', '此问题已经复核');
      }
      const decision: Decision = {
        findingId: finding.id,
        disposition: 'accepted',
        reviewer,
        reason,
        at: time,
      };
      doc.revision.decisions.push(decision);
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'accept-warning',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  publish(id: string, action: PublishAction): Publication {
    const reviewer = asText(action.reviewer, '发布复核人', 100);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, action.version);
      checkFingerprint(doc.revision, action.fingerprint);
      if (doc.status !== 'review') {
        fail('INVALID_TRANSITION', '只有复核中的文案可发布');
      }
      const analyzer = this.analyzerForRevision(state, doc.revision);
      const current = analyzer.analyze(doc.revision.caption);
      if (current.fingerprint !== doc.revision.report.fingerprint) {
        fail('STALE_ANALYSIS', '术语或商品约束已变更，请建立并复核新版本');
      }
      const summary = summarize(doc.revision);
      if (!summary.ready) {
        fail('UNRESOLVED_FINDINGS', '仍有未解决或未接受的校对问题: ' +
          summary.resolutionRequired.join(', '));
      }
      const publication: Publication = {
        documentId: id,
        version: action.version,
        productId: doc.revision.caption.productId,
        language: doc.revision.caption.targetLanguage,
        text: doc.revision.caption.targetText,
        reportFingerprint: current.fingerprint,
        publishedAt: time,
        reviewer,
      };
      doc.publications.push(publication);
      doc.status = 'published';
      doc.updatedAt = time;
      // 若该新版本由某条词表影响复查触发，自动把处理结果回写到复查记录。
      const impactRef = doc.revision.impactRef;
      if (impactRef) {
        const record = state.impactRecords.find(item => item.id === impactRef.recordId);
        if (record) {
          record.handling = {
            disposition: 'republished',
            reviewer,
            note: `已按规则 ${impactRef.targetRuleId} 的新语义证据重新复核并发布版本 ${action.version}`,
            at: time,
            documentVersion: action.version,
            publicationVersion: action.version,
          };
          record.stale = false;
        }
      }
      return {
        output: publication,
        action: 'publish',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  published(id: string, version?: number): Publication {
    const doc = this.get(id);
    const result = version === undefined
      ? doc.publications.at(-1)
      : doc.publications.find(p => p.version === version);
    if (!result) {
      fail('NOT_PUBLISHED', '所请求的文案版本尚未发布');
    }
    return result;
  }

  compare(id: string, earlier: number, later: number): {
    before: DraftRevision; after: DraftRevision; added: Finding[]; removed: Finding[];
  } {
    const doc = this.get(id);
    const revisions = [...doc.history, doc.revision];
    const before = revisions.find(r => r.version === earlier);
    const after = revisions.find(r => r.version === later);
    if (!before || !after || before.version >= after.version) {
      fail('INVALID_VERSION_RANGE', '需要两个先后存在的文案版本');
    }
    const left = new Set(before.report.findings.map(f => f.id));
    const right = new Set(after.report.findings.map(f => f.id));
    return {
      before,
      after,
      added: after.report.findings.filter(f => !left.has(f.id)),
      removed: before.report.findings.filter(f => !right.has(f.id)),
    };
  }

  // ---- 词表升级影响复查 ---------------------------------------------------

  /** 建立一个钉住目标规则版本与各文案当前版本的复查批次（可中断后继续）。 */
  startImpactBatch(targetRuleId: string, documentIds?: string[]): ImpactBatch {
    const time = this.now();
    return this.store.transact(state => {
      const target = requireRule(state.rules, targetRuleId);
      const docs = documentIds === undefined
        ? state.documents
        : documentIds.map(id => getDocument(state, id));
      const known = new Set<string>();
      const items: ImpactBatchItem[] = docs.map(doc => {
        if (known.has(doc.id)) {
          fail('INVALID_ARGUMENT', '复查批次中文案重复: ' + doc.id);
        }
        known.add(doc.id);
        return { documentId: doc.id, pinnedVersion: doc.revision.version, status: 'pending' };
      });
      const batch: ImpactBatch = {
        id: 'imp-' + randomUUID().slice(0, 12),
        targetRuleId: target.id,
        createdAt: time,
        status: items.length ? 'running' : 'completed',
        items,
      };
      state.impactBatches.push(batch);
      return {
        output: batch,
        action: 'start-impact-batch',
        documentId: SYSTEM_AUDIT_DOCUMENT,
        version: 0,
        time,
        kind: 'system',
      };
    });
  }

  private findBatch(state: State, batchId: string): ImpactBatch {
    const batch = state.impactBatches.find(item => item.id === batchId);
    if (!batch) {
      fail('UNKNOWN_BATCH', '未找到影响复查批次: ' + batchId);
    }
    return batch;
  }

  /**
   * 处理批次中的一条文案。每次调用都是独立事务，进程中断后可对同一批次继续。
   * 若建批后该文案被编辑，钉住版本漂移：旧钉住不再有效，按当前版本计算并记录 drift，
   * 同时把同文案同目标规则的旧记录标记为 stale。
   */
  processImpactItem(batchId: string, documentId: string): ImpactRecord {
    const time = this.now();
    return this.store.transact(state => {
      const batch = this.findBatch(state, batchId);
      const item = batch.items.find(candidate => candidate.documentId === documentId);
      if (!item) {
        fail('UNKNOWN_BATCH_ITEM', '批次中没有该文案: ' + documentId);
      }
      const doc = getDocument(state, documentId);
      const targetPack = requireRule(state.rules, batch.targetRuleId);
      const currentVersion = doc.revision.version;
      const drifted = item.pinnedVersion !== currentVersion;

      const baselinePack = doc.revision.ruleId
        ? state.rules.find(rule => rule.id === doc.revision.ruleId)
        : state.rules.find(rule => rule.glossaryVersion === doc.revision.report.glossaryVersion);
      const targetReport = this.analyzerForPack(targetPack).analyze(doc.revision.caption);
      const scope: ImpactRecord['scope'] =
        doc.status === 'published' && doc.publications.at(-1)?.version === currentVersion ? 'published' : 'current';
      const record = computeImpact({
        documentId,
        documentVersion: currentVersion,
        sourceLanguage: doc.revision.caption.sourceLanguage,
        targetLanguage: doc.revision.caption.targetLanguage,
        baselineRuleId: doc.revision.ruleId ?? baselinePack?.id,
        baselinePack,
        baselineReport: doc.revision.report,
        targetRuleId: targetPack.id,
        targetPack,
        targetReport,
        analyzedAt: time,
        batchId: batch.id,
        scope,
      });

      const existingIndex = state.impactRecords.findIndex(candidate => candidate.id === record.id);
      if (existingIndex >= 0) {
        record.createdAt = state.impactRecords[existingIndex].createdAt;
        record.handling = state.impactRecords[existingIndex].handling;
        state.impactRecords[existingIndex] = record;
      } else {
        state.impactRecords.push(record);
      }
      for (const old of state.impactRecords) {
        if (old.documentId === documentId && old.targetRuleId === targetPack.id
            && old.documentVersion < currentVersion && old.id !== record.id) {
          old.stale = true;
          old.staleReason = `文案已在版本 ${currentVersion} 重新编辑，版本 ${old.documentVersion} 的复查结论不再代表当前稿`;
        }
      }

      item.status = drifted ? 'drifted' : 'done';
      item.recordId = record.id;
      item.currentVersion = currentVersion;
      if (drifted) {
        item.drift = { pinnedVersion: item.pinnedVersion, currentVersion, at: time };
      }
      if (batch.items.every(candidate => candidate.status === 'done' || candidate.status === 'drifted')) {
        batch.status = 'completed';
      }
      return {
        output: record,
        action: 'process-impact-item',
        documentId,
        version: currentVersion,
        time,
      };
    });
  }

  /** 继续处理批次中所有未完成条目；规则版本与批次钉住目标保持不变。 */
  resumeImpactBatch(batchId: string): ImpactRecord[] {
    const batch = this.store.read().impactBatches.find(item => item.id === batchId);
    if (!batch) {
      fail('UNKNOWN_BATCH', '未找到影响复查批次: ' + batchId);
    }
    const pending = batch.items.filter(item => item.status === 'pending').map(item => item.documentId);
    return pending.map(documentId => this.processImpactItem(batchId, documentId));
  }

  /** 一次性建立并执行整批（或单篇）影响复查。 */
  runImpactScan(targetRuleId: string, options: { documentId?: string } = {}): {
    batch: ImpactBatch; records: ImpactRecord[];
  } {
    const batch = this.startImpactBatch(targetRuleId, options.documentId ? [options.documentId] : undefined);
    const records = batch.items.map(item => this.processImpactItem(batch.id, item.documentId));
    return { batch: this.getBatch(batch.id), records };
  }

  getBatch(batchId: string): ImpactBatch {
    const batch = this.store.read().impactBatches.find(item => item.id === batchId);
    if (!batch) {
      fail('UNKNOWN_BATCH', '未找到影响复查批次: ' + batchId);
    }
    return batch;
  }

  listBatches(): ImpactBatch[] {
    return this.store.read().impactBatches;
  }

  listImpactRecords(filter: {
    documentId?: string;
    targetRuleId?: string;
    currentOnly?: boolean;
  } = {}): ImpactRecord[] {
    const state = this.store.read();
    const versionByDoc = new Map(state.documents.map(doc => [doc.id, doc.revision.version]));
    return state.impactRecords
      .filter(record => (!filter.documentId || record.documentId === filter.documentId)
        && (!filter.targetRuleId || record.targetRuleId === filter.targetRuleId)
        && (!filter.currentOnly
          || (!record.stale && record.documentVersion === versionByDoc.get(record.documentId))))
      .sort((a, b) => b.computedAt.localeCompare(a.computedAt)
        || a.documentId.localeCompare(b.documentId) || b.documentVersion - a.documentVersion);
  }

  getImpactRecord(recordId: string): ImpactRecord {
    const record = this.store.read().impactRecords.find(item => item.id === recordId);
    if (!record) {
      fail('UNKNOWN_IMPACT_RECORD', '未找到词表影响复查记录: ' + recordId);
    }
    return record;
  }

  /** 某文案在指定目标规则下对应当前版本的最新有效记录；旧版本记录视为过期。 */
  currentImpactForDocument(documentId: string, targetRuleId?: string): ImpactRecord | null {
    const doc = this.get(documentId);
    const current = this.listImpactRecords({ documentId, targetRuleId, currentOnly: true });
    return current.find(record => record.documentVersion === doc.revision.version) ?? null;
  }

  impactOverview(documentId: string): { current: ImpactRecord | null; records: ImpactRecord[] } {
    const doc = this.get(documentId);
    const records = this.listImpactRecords({ documentId });
    const current = records.find(record => !record.stale && record.documentVersion === doc.revision.version) ?? null;
    return { current, records };
  }

  /** 人工登记处理结果（接受风险、改写完成等）；重新复核并发布时会自动登记 republished。 */
  handleImpact(
    recordId: string,
    action: { disposition: ImpactDisposition; reviewer: string; note: string },
  ): ImpactRecord {
    const reviewer = asText(action.reviewer, '处理人', 100);
    const note = asText(action.note, '处理说明', 1000);
    const dispositions = ['rechecked', 'republished', 'accepted-risk', 'rewritten'] as const;
    if (!dispositions.includes(action.disposition)) {
      fail('INVALID_ARGUMENT', '处理结果必须为 rechecked、republished、accepted-risk 或 rewritten');
    }
    const time = this.now();
    return this.store.transact(state => {
      const record = state.impactRecords.find(item => item.id === recordId);
      if (!record) {
        fail('UNKNOWN_IMPACT_RECORD', '未找到词表影响复查记录: ' + recordId);
      }
      record.handling = {
        disposition: action.disposition,
        reviewer,
        note,
        at: time,
        ...(record.handling?.documentVersion ? { documentVersion: record.handling.documentVersion } : {}),
        ...(record.handling?.publicationVersion ? { publicationVersion: record.handling.publicationVersion } : {}),
      };
      return {
        output: record,
        action: 'handle-impact',
        documentId: record.documentId,
        version: record.documentVersion,
        time,
      };
    });
  }
}
