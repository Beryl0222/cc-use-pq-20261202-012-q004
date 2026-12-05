import {
  type CatalogEntry, type Glossary, type Language, type RulePackRecord,
  asId, asRecord, asText, fail,
} from './model.js';
import { parseCatalog, parseGlossary } from './glossary.js';
import { digest } from './signature.js';
import { phraseKeys } from './text.js';

export interface RegisterRuleInput {
  /** 登记编号；缺省使用词表版本号。 */
  id?: string;
  glossary: unknown;
  catalog: unknown;
  note?: string;
  activate?: boolean;
}

export interface RulePackDraft {
  id: string;
  glossary: Glossary;
  catalog: CatalogEntry[];
  fingerprint: string;
  note?: string;
}

/** 解析并校验一份规则包（词表 + 目录），计算规则指纹。 */
export function buildRulePack(input: RegisterRuleInput, registeredAt: string): RulePackDraft {
  const glossary = parseGlossary(input.glossary);
  const catalog = parseCatalog(input.catalog, glossary);
  const id = input.id === undefined ? glossary.version : asId(input.id, '规则版本编号');
  const note = input.note === undefined ? undefined : asText(input.note, '规则说明', 1000);
  const fingerprint = digest({ glossary, catalog });
  return { id, glossary, catalog, fingerprint, note };
}

export function toRulePackRecord(draft: RulePackDraft, registeredAt: string): RulePackRecord {
  return {
    id: draft.id,
    glossaryVersion: draft.glossary.version,
    fingerprint: draft.fingerprint,
    glossary: draft.glossary,
    catalog: draft.catalog,
    ...(draft.note === undefined ? {} : { note: draft.note }),
    registeredAt,
  };
}

export interface PhraseChange {
  conceptId: string;
  conceptLabel: string;
  language: string;
  phrase: string;
  change: 'added' | 'removed';
}

function phraseSignature(phrase: { language: Language; text: string }, glossary: Glossary): string {
  return phrase.language + ':' + phraseKeys(phrase.text, phrase.language).join(' ');
}

/**
 * 比较两份词表的词形层面差异（不涉及具体文案）。
 * 同一词形被多个概念共用时，按“词形 → 概念归属”分别报告新增/移除的归属，
 * 因此能暴露“一个词在新版产生多个解释”的词表来源。
 * 文案是否真的受影响由 impact.ts 在具体原文上计算识别差异。
 */
export function diffGlossaryPhrases(baseline: Glossary, target: Glossary): PhraseChange[] {
  interface PhraseEntry { language: Language; text: string; concepts: Map<string, string> }
  const collect = (glossary: Glossary): Map<string, PhraseEntry> => {
    const map = new Map<string, PhraseEntry>();
    for (const concept of glossary.concepts) {
      for (const phrase of concept.phrases) {
        const key = phraseSignature(phrase, glossary);
        let entry = map.get(key);
        if (!entry) {
          entry = { language: phrase.language, text: phrase.text, concepts: new Map() };
          map.set(key, entry);
        }
        entry.concepts.set(concept.id, concept.label);
      }
    }
    return map;
  };
  const baselinePhrases = collect(baseline);
  const targetPhrases = collect(target);
  const changes: PhraseChange[] = [];
  for (const [key, targetEntry] of targetPhrases) {
    const baselineEntry = baselinePhrases.get(key);
    for (const [conceptId, conceptLabel] of targetEntry.concepts) {
      if (!baselineEntry?.concepts.has(conceptId)) {
        changes.push({
          conceptId, conceptLabel, language: targetEntry.language,
          phrase: targetEntry.text, change: 'added',
        });
      }
    }
  }
  for (const [key, baselineEntry] of baselinePhrases) {
    const targetEntry = targetPhrases.get(key);
    for (const [conceptId, conceptLabel] of baselineEntry.concepts) {
      if (!targetEntry?.concepts.has(conceptId)) {
        changes.push({
          conceptId, conceptLabel, language: baselineEntry.language,
          phrase: baselineEntry.text, change: 'removed',
        });
      }
    }
  }
  return changes.sort((a, b) =>
    a.change.localeCompare(b.change) || a.conceptId.localeCompare(b.conceptId)
    || a.language.localeCompare(b.language) || a.phrase.localeCompare(b.phrase));
}

/** 从状态中按编号取规则包，缺失时给出可操作错误。 */
export function requireRule(rules: RulePackRecord[], id: string): RulePackRecord {
  const pack = rules.find(item => item.id === id);
  if (!pack) {
    fail('UNKNOWN_RULE', '未登记的规则版本: ' + id + '，请先用 rules-register 登记词表与目录');
  }
  return pack;
}

export function asRuleInput(value: unknown): RegisterRuleInput {
  const raw = asRecord(value, '规则登记');
  if (raw.glossary === undefined || raw.catalog === undefined) {
    fail('INVALID_INPUT', '规则登记必须包含 glossary 与 catalog');
  }
  return {
    id: typeof raw.id === 'string' ? raw.id : undefined,
    glossary: raw.glossary,
    catalog: raw.catalog,
    note: typeof raw.note === 'string' ? raw.note : undefined,
    activate: raw.activate === true,
  };
}
