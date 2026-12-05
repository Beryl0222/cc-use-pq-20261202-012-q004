import {
  type AnalysisReport, type ImpactChange, type ImpactClassification,
  type ImpactRecord, type CorrespondenceChange, type MentionRef, type AmbiguityRef,
  type RulePackRecord, type Language, compareSpans, contains,
} from './model.js';
import { phraseKeys } from './text.js';
import { digest } from './signature.js';

/** 一条报告在某一侧的解释单元：确定术语或多解释歧义。 */
interface InterpretationUnit {
  start: number;
  end: number;
  text: string;
  concepts: string[];
  ambiguous: boolean;
}

function units(report: AnalysisReport, side: 'source' | 'target'): InterpretationUnit[] {
  const analysis = side === 'source' ? report.source : report.target;
  const result: InterpretationUnit[] = [
    ...analysis.mentions.map(mention => ({
      start: mention.start, end: mention.end, text: mention.text,
      concepts: [mention.concept], ambiguous: false,
    })),
    ...analysis.ambiguities.map(item => ({
      start: item.start, end: item.end, text: item.text,
      concepts: [...item.concepts].sort(), ambiguous: true,
    })),
  ];
  return result.sort(compareSpans);
}

function mentionRef(unit: InterpretationUnit): MentionRef {
  return { start: unit.start, end: unit.end, text: unit.text, concept: unit.concepts[0] };
}

function ambiguityRef(unit: InterpretationUnit): AmbiguityRef {
  return { start: unit.start, end: unit.end, text: unit.text, concepts: [...unit.concepts] };
}

function changeId(parts: unknown[]): string {
  return digest(parts).slice(0, 20);
}

interface PairMatch {
  oldIndex: number;
  newIndex: number;
}

/** 以区间重叠把旧、新解释单元配对；完全同区间优先，其次包含关系。 */
function pairUnits(oldUnits: InterpretationUnit[], newUnits: InterpretationUnit[]): PairMatch[] {
  interface Candidate { oldIndex: number; newIndex: number; score: number }
  const candidates: Candidate[] = [];
  for (let oi = 0; oi < oldUnits.length; oi++) {
    const o = oldUnits[oi];
    for (let ni = 0; ni < newUnits.length; ni++) {
      const n = newUnits[ni];
      const inter = Math.min(o.end, n.end) - Math.max(o.start, n.start);
      if (inter <= 0) {
        continue;
      }
      const exact = o.start === n.start && o.end === n.end ? 1 : 0;
      const containment = contains(o, n) || contains(n, o) ? 1 : 0;
      candidates.push({ oldIndex: oi, newIndex: ni, score: exact * 1000 + containment * 100 + inter });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.oldIndex - b.oldIndex || a.newIndex - b.newIndex);
  const usedOld = new Set<number>();
  const usedNew = new Set<number>();
  const matches: PairMatch[] = [];
  for (const candidate of candidates) {
    if (usedOld.has(candidate.oldIndex) || usedNew.has(candidate.newIndex)) {
      continue;
    }
    usedOld.add(candidate.oldIndex);
    usedNew.add(candidate.newIndex);
    matches.push({ oldIndex: candidate.oldIndex, newIndex: candidate.newIndex });
  }
  return matches;
}

function sameConceptSet(a: string[], b: string[]): boolean {
  return a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');
}

function phraseKeySet(pack: RulePackRecord | undefined, language: Language): Set<string> | undefined {
  if (!pack) {
    return undefined;
  }
  const keys = new Set<string>();
  for (const concept of pack.glossary.concepts) {
    for (const phrase of concept.phrases) {
      if (phrase.language !== language) {
        continue;
      }
      keys.add(language + ':' + phraseKeys(phrase.text, language).join(' '));
    }
  }
  return keys;
}

function unitChange(
  side: 'source' | 'target',
  oldUnit: InterpretationUnit | undefined,
  newUnit: InterpretationUnit | undefined,
  baselinePhrases: Set<string> | undefined,
  targetPhrases: Set<string> | undefined,
  language: Language,
): ImpactChange | null {
  const sideName = side === 'source' ? '原文' : '译文';
  const quotes = (text: string): { sourceQuotes: string[]; targetQuotes: string[] } =>
    side === 'source' ? { sourceQuotes: [text], targetQuotes: [] } : { sourceQuotes: [], targetQuotes: [text] };
  if (oldUnit && newUnit) {
    const sameSpan = oldUnit.start === newUnit.start && oldUnit.end === newUnit.end;
    if (!oldUnit.ambiguous && !newUnit.ambiguous) {
      if (oldUnit.concepts[0] === newUnit.concepts[0] && sameSpan) {
        return null;
      }
      if (oldUnit.concepts[0] === newUnit.concepts[0]) {
        return {
          id: changeId(['span-realigned', side, oldUnit.start, oldUnit.end, newUnit.start, newUnit.end, newUnit.concepts[0]]),
          kind: 'span-realigned', side, severity: 'info', semantic: false,
          title: `${sideName}同一术语的匹配词形区间变化`,
          detail: `“${oldUnit.text}”仍对应术语 ${newUnit.concepts[0]}，但匹配区间由 [${oldUnit.start},${oldUnit.end}) 变为 [${newUnit.start},${newUnit.end})。`,
          oldMention: mentionRef(oldUnit), newMention: mentionRef(newUnit),
          ...quotes(newUnit.text), related: [newUnit.concepts[0]],
        };
      }
      const oldLen = oldUnit.end - oldUnit.start;
      const newLen = newUnit.end - newUnit.start;
      if (newLen > oldLen && contains(newUnit, oldUnit)) {
        return {
          id: changeId(['mask', side, oldUnit.start, newUnit.end, oldUnit.concepts[0], newUnit.concepts[0]]),
          kind: 'span-extended-mask', side, severity: 'review', semantic: true,
          title: `新增长词形遮盖旧短词（${sideName}）`,
          detail: `旧规则把“${oldUnit.text}”解释为 ${oldUnit.concepts[0]}；新规则中更长的词形“${newUnit.text}”归属 ${newUnit.concepts[0]}，最长匹配优先使原短词不再单独成立，语义解释被替换。`,
          oldMention: mentionRef(oldUnit), newMention: mentionRef(newUnit),
          sourceQuotes: side === 'source' ? [oldUnit.text, newUnit.text] : [],
          targetQuotes: side === 'target' ? [oldUnit.text, newUnit.text] : [],
          related: [oldUnit.concepts[0], newUnit.concepts[0]],
        };
      }
      if (oldLen > newLen && contains(oldUnit, newUnit)) {
        return {
          id: changeId(['shrink', side, oldUnit.start, oldUnit.end, newUnit.start, newUnit.concepts[0]]),
          kind: 'span-shrunk', side, severity: 'review', semantic: true,
          title: `长词形不再覆盖旧区间，解释收缩（${sideName}）`,
          detail: `旧规则把“${oldUnit.text}”解释为 ${oldUnit.concepts[0]}；新规则只在更短区间“${newUnit.text}”上识别为 ${newUnit.concepts[0]}。`,
          oldMention: mentionRef(oldUnit), newMention: mentionRef(newUnit),
          sourceQuotes: side === 'source' ? [oldUnit.text, newUnit.text] : [],
          targetQuotes: side === 'target' ? [oldUnit.text, newUnit.text] : [],
          related: [oldUnit.concepts[0], newUnit.concepts[0]],
        };
      }
      return {
        id: changeId(['reassign', side, oldUnit.start, oldUnit.end, newUnit.start, newUnit.end]),
        kind: 'concept-changed', side, severity: 'review', semantic: true,
        title: `同一表达的术语归属改变（${sideName}）`,
        detail: `“${oldUnit.text}”在旧规则下对应 ${oldUnit.concepts[0]}，在新规则下对应 ${newUnit.concepts[0]}。`,
        oldMention: mentionRef(oldUnit), newMention: mentionRef(newUnit),
        ...quotes(oldUnit.text), related: [oldUnit.concepts[0], newUnit.concepts[0]],
      };
    }
    if (!oldUnit.ambiguous && newUnit.ambiguous) {
      return {
        id: changeId(['amb-add', side, newUnit.start, newUnit.end, newUnit.concepts.join(',')]),
        kind: 'ambiguity-added', side, severity: 'blocking', semantic: true,
        title: `一个表达在新词表下产生多个解释（${sideName}）`,
        detail: `“${newUnit.text}”旧规则确定对应 ${oldUnit.concepts[0]}；新规则下同时指向 ${newUnit.concepts.join('、')}，文本未变但原确定性承诺不能继续视为确认。`,
        oldMention: mentionRef(oldUnit), newAmbiguity: ambiguityRef(newUnit),
        ...quotes(newUnit.text), related: [...newUnit.concepts].sort(),
      };
    }
    if (oldUnit.ambiguous && !newUnit.ambiguous) {
      const resolvedKnown = oldUnit.concepts.includes(newUnit.concepts[0]);
      return {
        id: changeId(['amb-res', side, oldUnit.start, oldUnit.end, newUnit.concepts[0]]),
        kind: 'ambiguity-removed', side,
        severity: resolvedKnown ? 'info' : 'review',
        semantic: !resolvedKnown,
        title: `原多解释表达在新词表下收敛为单一术语（${sideName}）`,
        detail: `“${oldUnit.text}”旧规则候选为 ${oldUnit.concepts.join('、')}；新规则确定为 ${newUnit.concepts[0]}${resolvedKnown ? '，属于原候选之一' : '，不在原候选集合中'}。`,
        oldAmbiguity: ambiguityRef(oldUnit), newMention: mentionRef(newUnit),
        ...quotes(oldUnit.text), related: [newUnit.concepts[0], ...oldUnit.concepts],
      };
    }
    if (!sameConceptSet(oldUnit.concepts, newUnit.concepts) || !sameSpan) {
      return {
        id: changeId(['amb-chg', side, oldUnit.start, newUnit.end, newUnit.concepts.join(',')]),
        kind: 'ambiguity-concepts-changed', side, severity: 'blocking', semantic: true,
        title: `多解释的候选术语发生变化（${sideName}）`,
        detail: `“${newUnit.text}”的候选解释由 ${oldUnit.concepts.join('、')} 变为 ${newUnit.concepts.join('、')}。`,
        oldAmbiguity: ambiguityRef(oldUnit), newAmbiguity: ambiguityRef(newUnit),
        ...quotes(newUnit.text), related: [...newUnit.concepts].sort(),
      };
    }
    return null;
  }
  if (newUnit) {
    if (newUnit.ambiguous) {
      return {
        id: changeId(['amb-new', side, newUnit.start, newUnit.end, newUnit.concepts.join(',')]),
        kind: 'ambiguity-added', side, severity: 'blocking', semantic: true,
        title: `新词表在${sideName}新增歧义表达`,
        detail: `“${newUnit.text}”在新规则下同时指向 ${newUnit.concepts.join('、')}，需要人工确定含义。`,
        newAmbiguity: ambiguityRef(newUnit),
        ...quotes(newUnit.text), related: [...newUnit.concepts].sort(),
      };
    }
    const key = language + ':' + phraseKeys(newUnit.text, language).join(' ');
    const isNewWriting = targetPhrases?.has(key) === true
      && (baselinePhrases === undefined || !baselinePhrases.has(key));
    return {
      id: changeId(['add', side, newUnit.start, newUnit.end, newUnit.concepts[0]]),
      kind: 'mention-added', side, severity: 'info',
      semantic: !isNewWriting,
      title: `${sideName}在新词表下新识别出具体提及`,
      detail: `“${newUnit.text}”在旧报告中没有对应识别，新规则将其解释为 ${newUnit.concepts[0]}${isNewWriting ? '（属于为既有概念新增的词形）' : ''}。`,
      newMention: mentionRef(newUnit),
      ...quotes(newUnit.text), related: [newUnit.concepts[0]],
    };
  }
  if (oldUnit) {
    if (oldUnit.ambiguous) {
      return {
        id: changeId(['amb-gone', side, oldUnit.start, oldUnit.end]),
        kind: 'ambiguity-removed', side, severity: 'info', semantic: false,
        title: `${sideName}原歧义在新词表下不再出现`,
        detail: `“${oldUnit.text}”旧规则的多解释候选 ${oldUnit.concepts.join('、')} 在新规则分析中不再构成歧义。`,
        oldAmbiguity: ambiguityRef(oldUnit),
        ...quotes(oldUnit.text), related: [...oldUnit.concepts].sort(),
      };
    }
    return {
      id: changeId(['remove', side, oldUnit.start, oldUnit.end, oldUnit.concepts[0]]),
      kind: 'mention-removed', side, severity: 'review', semantic: true,
      title: `${sideName}旧提及在新词表下消失`,
      detail: `“${oldUnit.text}”曾被确定解释为 ${oldUnit.concepts[0]}，新规则不再在该位置给出同一识别。`,
      oldMention: mentionRef(oldUnit),
      ...quotes(oldUnit.text), related: [oldUnit.concepts[0]],
    };
  }
  return null;
}

interface Edge {
  key: string;
  source?: MentionRef;
  target?: MentionRef;
}

function correspondenceEdges(report: AnalysisReport): Edge[] {
  const edges: Edge[] = [];
  const mentionLocations = (side: 'source' | 'target') => {
    const analysis = side === 'source' ? report.source : report.target;
    return analysis.mentions.map(mention => ({
      mention,
      sentenceIndex: analysis.sentences.findIndex(sentence => contains(sentence, mention)),
    }));
  };
  const sourceMentions = mentionLocations('source');
  const targetMentions = mentionLocations('target');
  report.alignment.pairs.forEach(pair => {
    const left = sourceMentions.filter(item => item.sentenceIndex >= 0 && pair.source.includes(item.sentenceIndex));
    const right = targetMentions.filter(item => item.sentenceIndex >= 0 && pair.target.includes(item.sentenceIndex));
    // 只记录真正的原文提及 ↔ 译文提及对应；缺失侧由报告的 missing/unaligned 问题承载。
    for (const item of left) {
      const sRef: MentionRef = {
        start: item.mention.start, end: item.mention.end,
        text: item.mention.text, concept: item.mention.concept,
      };
      for (const targetItem of right) {
        const tRef: MentionRef = {
          start: targetItem.mention.start, end: targetItem.mention.end,
          text: targetItem.mention.text, concept: targetItem.mention.concept,
        };
        edges.push({
          key: `${sRef.concept}@${sRef.start}-${sRef.end}=>${tRef.concept}@${tRef.start}-${tRef.end}`,
          source: sRef, target: tRef,
        });
      }
    }
  });
  return edges;
}

function pairStructure(report: AnalysisReport): string {
  return report.alignment.pairs.map(pair => `${pair.source.join('.')}=>${pair.target.join('.')}`).join('|');
}

function buildCorrespondenceChanges(oldReport: AnalysisReport, newReport: AnalysisReport): CorrespondenceChange[] {
  const oldEdges = new Map(correspondenceEdges(oldReport).map(edge => [edge.key, edge]));
  const newEdges = new Map(correspondenceEdges(newReport).map(edge => [edge.key, edge]));
  const result: CorrespondenceChange[] = [];
  for (const [key, edge] of oldEdges) {
    if (!newEdges.has(key)) {
      result.push({
        id: changeId(['corr-removed', key]),
        kind: 'pairing-removed',
        description: edge.source && edge.target
          ? `原对应关系“${edge.source.text}”（${edge.source.concept}）↔“${edge.target.text}”（${edge.target.concept}）在新词表下不再成立`
          : edge.source
            ? `原文提及“${edge.source.text}”（${edge.source.concept}）在原对齐中没有译文对应`
            : `译文提及“${edge.target?.text}”（${edge.target?.concept}）在原对齐中没有原文对应`,
        source: edge.source, target: edge.target,
      });
    }
  }
  for (const [key, edge] of newEdges) {
    if (!oldEdges.has(key)) {
      result.push({
        id: changeId(['corr-added', key]),
        kind: 'pairing-added',
        description: edge.source && edge.target
          ? `新词表下建立对应关系“${edge.source.text}”（${edge.source.concept}）↔“${edge.target.text}”（${edge.target.concept}）`
          : edge.source
            ? `新词表下原文提及“${edge.source.text}”（${edge.source.concept}）缺少译文对应`
            : `新词表下译文提及“${edge.target?.text}”（${edge.target?.concept}）缺少原文对应`,
        source: edge.source, target: edge.target,
      });
    }
  }
  if (pairStructure(oldReport) !== pairStructure(newReport)) {
    result.push({
      id: changeId(['align-struct', pairStructure(oldReport), pairStructure(newReport)]),
      kind: 'alignment-restructured',
      description: '句段对齐分组因术语证据变化而重新组合，需要按新的句段对应复核。',
    });
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

function classify(changes: ImpactChange[], correspondence: CorrespondenceChange[]): {
  classification: ImpactClassification;
  requiresAction: boolean;
  messages: string[];
} {
  const kinds = new Set(changes.map(change => change.kind));
  const messages: string[] = [];
  const blocking = changes.some(change => change.severity === 'blocking');
  const mask = kinds.has('span-extended-mask');
  const ambiguity = kinds.has('ambiguity-added') || kinds.has('ambiguity-concepts-changed');
  const reassigned = kinds.has('concept-changed') || kinds.has('span-shrunk');
  const removedMention = kinds.has('mention-removed');
  const pairingChanged = correspondence.some(item => item.kind === 'pairing-added' || item.kind === 'pairing-removed');
  const restructured = correspondence.some(item => item.kind === 'alignment-restructured');

  // 全部新增提及都只是既有概念的新写法，且对应关系仅为同概念配对的补建，
  // 属于“同义扩充”，不构成语义改变。
  const addedChanges = changes.filter(change => change.kind === 'mention-added');
  const synonymOnly = addedChanges.length > 0
    && changes.every(change => change.kind === 'mention-added' && !change.semantic);
  const benignSynonymCorrespondence = synonymOnly
    && correspondence.every(item =>
      item.kind === 'pairing-added'
      && Boolean(item.source?.concept) && item.source?.concept === item.target?.concept);

  let classification: ImpactClassification;
  if (mask && (ambiguity || reassigned)) {
    classification = 'mixed-semantic-change';
    messages.push('词表升级同时造成长词形遮盖与其他语义解释变化，需要逐项重新复核。');
  } else if (mask) {
    classification = 'longest-form-mask';
    messages.push('新增长词形改变了最长匹配结果，旧短词的语义承诺被长词形覆盖，原通过结论不能继续确认。');
  } else if (ambiguity) {
    classification = 'ambiguity-introduced';
    messages.push('新词表使同一文本表达产生多个术语解释，需要人工确定含义后才能继续发布。');
  } else if (reassigned) {
    classification = 'concept-reassigned';
    messages.push('具体提及的术语归属发生变化，需要按新语义重新核对。');
  } else if (removedMention) {
    classification = 'mention-removed';
    messages.push('旧报告中的具体提及在新词表下不再被识别，需要确认是词形调整还是语义丢失。');
  } else if (synonymOnly && (correspondence.length === 0 || benignSynonymCorrespondence)) {
    classification = 'synonym-recognition-added';
    messages.push('新识别来自为既有概念补充的同义写法，概念含义与对应关系未变；已留存新词表核验记录。');
  } else if (pairingChanged || restructured) {
    classification = 'correspondence-changed';
    messages.push('术语对应的句段关系发生变化，需要重新检查原文与译文的对应。');
  } else if (kinds.has('mention-added')) {
    classification = 'mention-added';
    messages.push('新词表在本文案中识别出旧报告没有的提及，需要确认商品约束与对应关系。');
  } else if (changes.length === 0 && correspondence.length === 0) {
    classification = 'recognition-unchanged';
    messages.push('新旧词表对本文案的术语识别、歧义与句段对应完全一致；词表新增内容未改变该文案的语义结果，仍已在新词表下留存核验记录。');
  } else {
    classification = 'mixed-semantic-change';
    messages.push('识别区间或对齐结构存在变化，请查看具体提及差异。');
  }

  const actionClassifications = new Set<ImpactClassification>([
    'longest-form-mask', 'ambiguity-introduced', 'concept-reassigned',
    'correspondence-changed', 'mention-removed', 'mention-added', 'mixed-semantic-change',
  ]);
  const requiresAction = blocking || actionClassifications.has(classification)
    || changes.some(change => change.semantic && change.severity === 'review');
  for (const change of changes) {
    if (change.severity !== 'info' || change.semantic) {
      messages.push(`[${change.title}] ${change.detail}`);
    }
  }
  for (const item of correspondence) {
    messages.push(item.description);
  }
  return { classification, requiresAction, messages: [...new Set(messages)] };
}

export interface ComputeImpactInput {
  documentId: string;
  documentVersion: number;
  sourceLanguage: Language;
  targetLanguage: Language;
  baselineRuleId?: string;
  baselinePack?: RulePackRecord;
  baselineReport: AnalysisReport;
  targetRuleId: string;
  targetPack: RulePackRecord;
  targetReport: AnalysisReport;
  analyzedAt: string;
  batchId?: string;
  scope: ImpactRecord['scope'];
}

/** 计算单篇钉住版本从基线规则到目标规则的具体提及与对应关系影响。 */
export function computeImpact(input: ComputeImpactInput): ImpactRecord {
  const { baselineReport, targetReport, targetPack, analyzedAt } = input;
  const changes: ImpactChange[] = [];
  const sides: Array<{ side: 'source' | 'target'; language: Language }> = [
    { side: 'source', language: input.sourceLanguage },
    { side: 'target', language: input.targetLanguage },
  ];
  for (const { side, language } of sides) {
    const baselinePhrases = phraseKeySet(input.baselinePack, language);
    const targetPhrases = phraseKeySet(targetPack, language);
    const oldUnits = units(baselineReport, side);
    const newUnits = units(targetReport, side);
    const matches = pairUnits(oldUnits, newUnits);
    const matchedOld = new Set(matches.map(match => match.oldIndex));
    const matchedNew = new Set(matches.map(match => match.newIndex));
    for (const match of matches) {
      const change = unitChange(side, oldUnits[match.oldIndex], newUnits[match.newIndex],
        baselinePhrases, targetPhrases, language);
      if (change) {
        changes.push(change);
      }
    }
    oldUnits.forEach((unit, index) => {
      if (!matchedOld.has(index)) {
        const change = unitChange(side, unit, undefined, baselinePhrases, targetPhrases, language);
        if (change) {
          changes.push(change);
        }
      }
    });
    newUnits.forEach((unit, index) => {
      if (!matchedNew.has(index)) {
        const change = unitChange(side, undefined, unit, baselinePhrases, targetPhrases, language);
        if (change) {
          changes.push(change);
        }
      }
    });
  }
  const correspondence = buildCorrespondenceChanges(baselineReport, targetReport);
  const derived = classify(changes, correspondence);
  const blockingCodes = [...new Set(targetReport.findings.filter(f => f.severity === 'blocking').map(f => f.code))].sort();
  const warningCodes = [...new Set(targetReport.findings.filter(f => f.severity === 'warning').map(f => f.code))].sort();
  const id = digest({ documentId: input.documentId, version: input.documentVersion, targetRuleId: input.targetRuleId }).slice(0, 24);
  return {
    id,
    ...(input.batchId ? { batchId: input.batchId } : {}),
    documentId: input.documentId,
    documentVersion: input.documentVersion,
    ...(input.baselineRuleId ? { baselineRuleId: input.baselineRuleId } : {}),
    baselineGlossaryVersion: baselineReport.glossaryVersion,
    targetRuleId: input.targetRuleId,
    targetGlossaryVersion: targetReport.glossaryVersion,
    scope: input.scope,
    classification: derived.classification,
    requiresAction: derived.requiresAction,
    changes: changes.sort((a, b) =>
      Number(b.severity === 'blocking') - Number(a.severity === 'blocking')
      || Number(b.semantic) - Number(a.semantic) || a.id.localeCompare(b.id)),
    correspondence,
    messages: derived.messages,
    verification: {
      fingerprint: targetReport.fingerprint,
      glossaryVersion: targetReport.glossaryVersion,
      analyzedAt,
      blockingCodes,
      warningCodes,
      findingCount: targetReport.findings.length,
    },
    createdAt: analyzedAt,
    computedAt: analyzedAt,
  };
}

/** 判断一条记录是否对应当前文案版本（旧钉住记录不能代表新编辑后的结论）。 */
export function isRecordCurrent(record: ImpactRecord, currentVersion: number): boolean {
  return !record.stale && record.documentVersion === currentVersion;
}
