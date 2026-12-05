export type Language = 'zh' | 'en' | 'es';

export const languages: readonly Language[] = ['zh', 'en', 'es'];

export interface Span {
  start: number;
  end: number;
}

export interface Token extends Span {
  surface: string;
  key: string;
  kind: 'word' | 'han' | 'number' | 'punctuation';
}

export interface Sentence extends Span {
  index: number;
  text: string;
  tokens: Token[];
}

export interface Phrase {
  text: string;
  language: Language;
}

export interface Concept {
  id: string;
  label: string;
  phrases: Phrase[];
  category: 'material' | 'product' | 'property' | 'packaging' | 'shipping';
  required: boolean;
  incompatible: string[];
}

export interface Glossary {
  version: string;
  concepts: Concept[];
}

export interface CatalogEntry {
  id: string;
  title: string;
  requiredConcepts: string[];
  allowedConcepts: string[];
  quantities: ExpectedQuantity[];
}

export type QuantityKind = 'count' | 'length' | 'mass' | 'duration';

export interface ExpectedQuantity {
  slot: string;
  kind: QuantityKind;
  value: number;
}

export interface Quantity extends Span {
  kind: QuantityKind;
  unit: string;
  value: number;
  normalized: number;
  text: string;
}

export interface Mention extends Span {
  concept: string;
  text: string;
  tokenStart: number;
  tokenEnd: number;
}

export interface TermAnalysis {
  matches: Mention[];
  ambiguities: TermAmbiguity[];
}

export interface TermAmbiguity extends Span {
  text: string;
  concepts: string[];
}

export interface SegmentAnalysis {
  sentences: Sentence[];
  mentions: Mention[];
  ambiguities: TermAmbiguity[];
  quantities: Quantity[];
}

export interface SegmentPair {
  source: number[];
  target: number[];
  similarity: number;
  cost: number;
}

export interface Alignment {
  pairs: SegmentPair[];
  score: number;
}

export type IssueCode =
  | 'missing-term'
  | 'unexpected-term'
  | 'ambiguous-term'
  | 'incompatible-term'
  | 'quantity-missing'
  | 'quantity-unexpected'
  | 'quantity-changed'
  | 'unaligned-source'
  | 'unaligned-target'
  | 'weak-alignment'
  | 'catalog-source-mismatch';

export interface Finding {
  id: string;
  code: IssueCode;
  severity: 'warning' | 'blocking';
  message: string;
  source: Span[];
  target: Span[];
  related: string[];
}

export interface Caption {
  productId: string;
  sourceLanguage: Language;
  sourceText: string;
  targetLanguage: Language;
  targetText: string;
}

export interface AnalysisReport {
  fingerprint: string;
  glossaryVersion: string;
  source: SegmentAnalysis;
  target: SegmentAnalysis;
  alignment: Alignment;
  findings: Finding[];
}

export interface Decision {
  findingId: string;
  disposition: 'accepted' | 'resolved';
  reviewer: string;
  reason: string;
  at: string;
}

export interface DraftRevision {
  version: number;
  caption: Caption;
  report: AnalysisReport;
  createdAt: string;
  decisions: Decision[];
  /** 生成该版本报告所使用的登记规则版本；旧数据可能缺失，此时按报告中的 glossaryVersion 回退匹配。 */
  ruleId?: string;
  /** 该版本由哪一条词表影响复查记录触发重新复核。 */
  impactRef?: {
    recordId: string;
    targetRuleId: string;
    pinnedVersion: number;
  };
}

export interface Publication {
  documentId: string;
  version: number;
  productId: string;
  language: Language;
  text: string;
  reportFingerprint: string;
  publishedAt: string;
  reviewer: string;
}

export type DocumentStatus = 'editing' | 'review' | 'published';

export interface CaptionDocument {
  id: string;
  revision: DraftRevision;
  history: DraftRevision[];
  status: DocumentStatus;
  publications: Publication[];
  updatedAt: string;
}

/** 一次登记的规则版本：完整词表 + 对应商品目录，长期保存在状态中，供旧文案按原规则复算。 */
export interface RulePackRecord {
  id: string;
  glossaryVersion: string;
  fingerprint: string;
  glossary: Glossary;
  catalog: CatalogEntry[];
  note?: string;
  registeredAt: string;
}

export type ImpactSide = 'source' | 'target';

export interface MentionRef {
  start: number;
  end: number;
  text: string;
  concept: string;
}

export interface AmbiguityRef {
  start: number;
  end: number;
  text: string;
  concepts: string[];
}

export type ImpactChangeKind =
  | 'mention-added'
  | 'mention-removed'
  | 'concept-changed'
  | 'span-extended-mask'
  | 'span-shrunk'
  | 'span-realigned'
  | 'ambiguity-added'
  | 'ambiguity-removed'
  | 'ambiguity-concepts-changed'
  | 'correspondence-added'
  | 'correspondence-removed';

export interface ImpactChange {
  id: string;
  kind: ImpactChangeKind;
  side: ImpactSide | 'alignment';
  severity: 'info' | 'review' | 'blocking';
  /** 是否改变了该文案具体提及的语义解释；false 表示仅写法/位置变化或新增无关识别。 */
  semantic: boolean;
  title: string;
  detail: string;
  oldMention?: MentionRef;
  newMention?: MentionRef;
  oldAmbiguity?: AmbiguityRef;
  newAmbiguity?: AmbiguityRef;
  sourceQuotes: string[];
  targetQuotes: string[];
  related: string[];
}

export interface CorrespondenceChange {
  id: string;
  kind: 'pairing-added' | 'pairing-removed' | 'alignment-restructured';
  description: string;
  source?: MentionRef;
  target?: MentionRef;
}

export type ImpactClassification =
  | 'recognition-unchanged'
  | 'synonym-recognition-added'
  | 'mention-added'
  | 'mention-removed'
  | 'concept-reassigned'
  | 'longest-form-mask'
  | 'ambiguity-introduced'
  | 'correspondence-changed'
  | 'mixed-semantic-change';

export type ImpactDisposition =
  | 'rechecked'
  | 'republished'
  | 'accepted-risk'
  | 'rewritten';

export interface ImpactHandling {
  disposition: ImpactDisposition;
  reviewer: string;
  note: string;
  at: string;
  /** 处理时文案的当前版本（重新复核产生的新版本）。 */
  documentVersion?: number;
  /** 若已重新发布，对应的发布版本号。 */
  publicationVersion?: number;
}

/** 一条文案在某个被固定的文案版本上、从基线规则到目标规则的语义影响核验记录。 */
export interface ImpactRecord {
  id: string;
  batchId?: string;
  documentId: string;
  /** 复查所依据的文案版本，恢复操作必须与此一致。 */
  documentVersion: number;
  /** 该版本当时使用的规则；缺失时由 baselineGlossaryVersion 回退匹配。 */
  baselineRuleId?: string;
  baselineGlossaryVersion: string;
  targetRuleId: string;
  targetGlossaryVersion: string;
  scope: 'current' | 'published';
  classification: ImpactClassification;
  requiresAction: boolean;
  changes: ImpactChange[];
  correspondence: CorrespondenceChange[];
  messages: string[];
  /** 新词表下对同一原文重新核验的报告指纹与问题摘要（即使识别结果完全不变也会记录）。 */
  verification: {
    fingerprint: string;
    glossaryVersion: string;
    analyzedAt: string;
    blockingCodes: string[];
    warningCodes: string[];
    findingCount: number;
  };
  createdAt: string;
  computedAt: string;
  /** 同一文案出现更新版本后，旧钉住记录被标记为过期，不能再代表当前复查结论。 */
  stale?: boolean;
  staleReason?: string;
  handling?: ImpactHandling;
}

export type ImpactItemStatus = 'pending' | 'done' | 'drifted';

export interface ImpactBatchItem {
  documentId: string;
  /** 建批时钉住的文案版本。 */
  pinnedVersion: number;
  status: ImpactItemStatus;
  recordId?: string;
  /** 处理时发现文案已被编辑，记录实际计算的版本。 */
  currentVersion?: number;
  drift?: { pinnedVersion: number; currentVersion: number; at: string };
}

export interface ImpactBatch {
  id: string;
  targetRuleId: string;
  createdAt: string;
  status: 'running' | 'completed';
  items: ImpactBatchItem[];
}

export interface State {
  schemaVersion: 1 | 2;
  sequence: number;
  documents: CaptionDocument[];
  rules: RulePackRecord[];
  impactBatches: ImpactBatch[];
  impactRecords: ImpactRecord[];
  /** 新编辑/重新复核默认使用的规则版本。 */
  activeRuleId?: string;
}

export type AuditKind = 'document' | 'system';

export interface AuditEntry {
  sequence: number;
  action: string;
  documentId: string;
  version: number;
  time: string;
  kind?: AuditKind;
}

export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

/** 词表登记、影响批次等不隶属于单篇文案的审计事件使用的保留编号。 */
export const SYSTEM_AUDIT_DOCUMENT = '@system';

export function fail(code: string, message: string): never {
  throw new DomainError(code, message);
}

export function isLanguage(value: unknown): value is Language {
  return languages.includes(value as Language);
}

export function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是对象');
  }
  return value as Record<string, unknown>;
}

export function asText(value: unknown, context: string, max = 20000): string {
  if (typeof value !== 'string') {
    fail('INVALID_INPUT', context + ' 必须是文本');
  }
  if (!value.trim() || value.length > max || value.includes('\u0000')) {
    fail('INVALID_INPUT', context + ' 为空、过长或含无效字符');
  }
  return value;
}

export function asId(value: unknown, context: string): string {
  const id = asText(value, context, 100);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) {
    fail('INVALID_INPUT', context + ' 包含不支持的字符');
  }
  return id;
}

export function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是数组');
  }
  return value;
}

export function asBoolean(value: unknown, context: string): boolean {
  if (typeof value !== 'boolean') {
    fail('INVALID_INPUT', context + ' 必须是布尔值');
  }
  return value;
}

export function asPositive(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail('INVALID_INPUT', context + ' 必须是正有限数');
  }
  return value;
}

export function asLanguage(value: unknown, context: string): Language {
  if (!isLanguage(value)) {
    fail('INVALID_INPUT', context + ' 语言不受支持');
  }
  return value;
}

export function spanOf(value: Span): Span {
  return { start: value.start, end: value.end };
}

export function contains(outer: Span, inner: Span): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

export function overlaps(left: Span, right: Span): boolean {
  return left.start < right.end && right.start < left.end;
}

export function compareSpans(left: Span, right: Span): number {
  return left.start - right.start || left.end - right.end;
}

export function checkUnique<T>(items: T[], key: (item: T) => string, context: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) {
      fail('INVALID_INPUT', context + ' 重复: ' + id);
    }
    seen.add(id);
  }
}

export function flatUnique(values: string[]): string[] {
  return [...new Set(values)];
}
