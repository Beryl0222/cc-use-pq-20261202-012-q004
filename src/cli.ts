import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { Analyzer } from './analyzer.js';
import { parseCaption, parseCatalog, parseGlossary } from './glossary.js';
import { DomainError, asRecord, asText, fail } from './model.js';
import { Store } from './store.js';
import { Workflow } from './workflow.js';
import {
  reviewView, inventory, publicationIndex, exportPublications,
  riskIndex, handlingIndex, exportTable, riskExportKeys, handlingExportKeys,
} from './review-view.js';
import { diffGlossaryPhrases } from './rules.js';

function read(path: string): unknown {
  return JSON.parse(readFileSync(resolve(path), 'utf8'));
}

function loadAnalyzer(directory: string): Analyzer {
  const glossary = parseGlossary(read(join(directory, 'glossary.json')));
  const catalog = parseCatalog(read(join(directory, 'catalog.json')), glossary);
  return new Analyzer(glossary, catalog);
}

interface Arguments {
  command: string;
  options: Map<string, string>;
}

function parseArgs(raw: string[]): Arguments {
  const [command = 'help', ...others] = raw;
  const options = new Map<string, string>();
  for (let i = 0; i < others.length; i += 2) {
    const name = others[i];
    const value = others[i + 1];
    if (!name.startsWith('--') || value === undefined || value.startsWith('--') ||
        options.has(name.slice(2))) {
      fail('INVALID_ARGUMENT', '参数需用 --名称 值 格式且不可重复');
    }
    options.set(name.slice(2), value);
  }
  return { command, options };
}

function take(args: Arguments, name: string, fallback?: string): string {
  const value = args.options.get(name) ?? fallback;
  if (value === undefined) {
    fail('INVALID_ARGUMENT', '缺少参数 --' + name);
  }
  args.options.delete(name);
  return value;
}

function numberArg(args: Arguments, name: string): number {
  const value = take(args, name);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    fail('INVALID_ARGUMENT', '--' + name + ' 必须是正整数');
  }
  return number;
}

function checked<T>(args: Arguments, operation: () => T): T {
  if (args.options.size) {
    fail('INVALID_ARGUMENT', '未知参数: ' + [...args.options.keys()].join(', '));
  }
  return operation();
}

function help(): string {
  return [
    'market-lingo 多语种商品文案校对',
    '通用参数: --corpus samples --state work/state.json',
    'analyze --input 样例或文案 JSON',
    'create --id 编号 --input 文案 JSON',
    'show --id 编号（附带该文案的词表影响复查现状）',
    'revise --id 编号 --version 当前版本 --input 文案 JSON',
    'review --id 编号 --version 当前版本 --fingerprint 报告指纹',
    'accept-warning --id 编号 --version 当前版本 --fingerprint 报告指纹 --finding 问题编号 --reviewer 姓名 --reason 理由',
    'publish --id 编号 --version 当前版本 --fingerprint 报告指纹 --reviewer 姓名',
    'published --id 编号 [--version 历史版本]',
    'compare --id 编号 --from 旧版本 --to 新版本',
    'rules-register --glossary 词表JSON --catalog 目录JSON [--id 规则编号] [--note 说明] [--activate true]',
    'rules-list',
    'rules-activate --id 规则编号',
    'impact-scan --rule 目标规则编号 [--id 文案编号]',
    'impact-batch --rule 目标规则编号 [--id 文案编号]（仅建批，可中断）',
    'impact-process --batch 批次编号 --id 文案编号',
    'impact-resume --batch 批次编号',
    'impact-list [--rule 规则编号] [--id 文案编号] [--current-only true]',
    'impact-show --id 文案编号 [--rule 规则编号]',
    'recheck --id 编号 --version 当前版本 [--rule 新规则编号]（原文不变，按新规则生成复核新版本）',
    'impact-handle --record 记录编号 --disposition rechecked|republished|accepted-risk|rewritten --reviewer 姓名 --note 说明',
    'audit [--id 编号]',
    'inventory',
    'export [--product 商品编号] [--format json|csv] [--kind publications|risks|handling]',
    'recover-lock',
    'demo',
  ].join('\n');
}

function demo(corpus: string): object {
  const root = mkdtempSync(join(tmpdir(), 'market-lingo-'));
  try {
    const analyzer = loadAnalyzer(corpus);
    const statePath = join(root, 'state.json');
    const service = new Workflow(new Store(statePath), analyzer);
    const broken = parseCaption(read(join(corpus, 'incorrect.json')));
    const corrected = parseCaption(read(join(corpus, 'correct.json')));
    const created = service.create('sample', broken);
    const bad = created.revision.report.findings;
    assert.ok(bad.some(finding => finding.code === 'quantity-changed'));
    assert.ok(bad.some(finding => finding.code === 'missing-term'));
    service.requestReview('sample', 1, created.revision.report.fingerprint);
    assert.throws(
      () => service.publish('sample', {
        version: 1,
        fingerprint: created.revision.report.fingerprint,
        reviewer: '示例复核人',
      }),
      (error: unknown) => error instanceof DomainError && error.code === 'UNRESOLVED_FINDINGS',
    );
    const current = service.revise('sample', 1, corrected);
    const fingerprint = current.revision.report.fingerprint;
    service.requestReview('sample', 2, fingerprint);
    for (const finding of current.revision.report.findings) {
      assert.equal(finding.severity, 'warning');
      service.acceptWarning('sample', {
        version: 2,
        fingerprint,
        findingId: finding.id,
        reviewer: '示例复核人',
        reason: '已核对译文与商品语义',
      });
    }
    const publication = service.publish('sample', {
      version: 2,
      fingerprint,
      reviewer: '示例复核人',
    });
    const restored = new Workflow(new Store(statePath), analyzer);
    assert.deepEqual(restored.published('sample'), publication);
    assert.equal(restored.get('sample').history[0].caption.targetText, broken.targetText);
    assert.equal(restored.get('sample').status, 'published');
    const comparison = restored.compare('sample', 1, 2);
    assert.ok(comparison.removed.some(finding => finding.code === 'quantity-changed'));
    const csv = exportPublications(publicationIndex(restored.list()));
    assert.ok(csv.includes(corrected.targetText));
    const restoredInventory = inventory(restored.list());

    // ---- 词表升级：登记新旧规则包，计算语义影响，重启后查询旧复查记录 ----
    service.registerRules({
      id: 'r1-2026-12',
      glossary: read(join(corpus, 'glossary.json')),
      catalog: read(join(corpus, 'base-catalog.json')),
      note: '升级前词表（含防泼水外套商品）',
      activate: true,
    });
    service.registerRules({
      id: 'r2-water-split',
      glossary: read(join(corpus, 'upgrade-glossary.json')),
      catalog: read(join(corpus, 'upgrade-catalog.json')),
      note: '西语防水语义拆分与同义扩充',
    });
    const water = parseCaption(read(join(corpus, 'water-caption.json')));
    const waterDoc = service.create('water-demo', water);
    const scan = service.runImpactScan('r2-water-split');
    const sampleRecord = scan.records.find(record => record.documentId === 'sample')!;
    const waterRecord = scan.records.find(record => record.documentId === 'water-demo')!;
    assert.equal(sampleRecord.classification, 'recognition-unchanged');
    assert.equal(sampleRecord.requiresAction, false);
    assert.notEqual(sampleRecord.verification.fingerprint, service.get('sample').revision.report.fingerprint);
    const waterKinds = waterRecord.changes.map(change => change.kind);
    assert.ok(waterKinds.includes('span-extended-mask'), '应检出最长词形遮盖: ' + waterKinds.join(','));
    assert.ok(waterKinds.includes('ambiguity-added'), '应检出新增歧义: ' + waterKinds.join(','));
    assert.ok(waterRecord.requiresAction);

    // 模拟处理中断后继续：批次可恢复，且规则版本与目标规则不变。
    const batch = service.startImpactBatch('r2-water-split', ['water-demo']);
    const resumed = service.resumeImpactBatch(batch.id);
    assert.equal(resumed.length, 1);
    assert.equal(service.getBatch(batch.id).status, 'completed');

    // 重启进程：规则包、影响记录、批次和已发布内容均可读回；重复处理不产生重复记录。
    const restarted = new Workflow(new Store(statePath), analyzer);
    const restartedRecords = restarted.listImpactRecords();
    assert.equal(restartedRecords.length, scan.records.length);
    const waterAfterRestart = restarted.listImpactRecords({
      documentId: 'water-demo', targetRuleId: 'r2-water-split',
    }).find(record => record.documentVersion === waterDoc.revision.version)!;
    assert.equal(waterAfterRestart.classification, waterRecord.classification);
    assert.deepEqual(
      waterAfterRestart.changes.map(change => change.kind).sort(),
      waterRecord.changes.map(change => change.kind).sort(),
    );
    assert.equal(restarted.published('sample').version, 2);
    const risks = riskIndex(restarted.list(), restarted.listImpactRecords());
    assert.ok(risks.some(row => row.documentId === 'water-demo'));
    const riskCsv = exportTable(risks, riskExportKeys as string[]);
    assert.ok(riskCsv.includes('water-demo'));
    const handlingRows = handlingIndex(restarted.list(), restarted.listImpactRecords());

    return {
      blockedBeforeCorrection: bad.map(item => item.code),
      published: publication,
      historicalVersion: comparison.before.version,
      removedFindings: comparison.removed.map(item => item.code),
      export: csv,
      restoredInventory,
      ruleUpgrade: {
        registeredRules: restarted.listRules().map(rule => ({ id: rule.id, version: rule.glossaryVersion })),
        sampleImpact: {
          classification: sampleRecord.classification,
          requiresAction: sampleRecord.requiresAction,
          newFingerprint: sampleRecord.verification.fingerprint,
        },
        waterImpact: {
          classification: waterRecord.classification,
          requiresAction: waterRecord.requiresAction,
          changeKinds: waterKinds,
          correspondence: waterRecord.correspondence.map(item => item.kind),
          messages: waterRecord.messages,
        },
        recordsAfterRestart: restartedRecords.length,
        currentRisks: risks.map(row => ({ documentId: row.documentId, classification: row.classification })),
        handlingRows,
        riskExportCsv: riskCsv,
      },
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function run(raw: string[]): unknown {
  const args = parseArgs(raw);
  if (args.command === 'help') {
    return checked(args, help);
  }
  const corpus = take(args, 'corpus', 'samples');
  const state = take(args, 'state', 'work/state.json');
  if (args.command === 'demo') {
    return checked(args, () => demo(corpus));
  }
  const analyzer = loadAnalyzer(corpus);
  if (args.command === 'analyze') {
    const input = take(args, 'input');
    return checked(args, () => analyzer.analyze(parseCaption(read(input))));
  }
  const store = new Store(state);
  const workflow = new Workflow(store, analyzer);
  switch (args.command) {
    case 'create': {
      const id = take(args, 'id');
      const input = take(args, 'input');
      return checked(args, () => reviewView(workflow.create(id, read(input))));
    }
    case 'show': {
      const id = take(args, 'id');
      return checked(args, () => ({
        ...reviewView(workflow.get(id)),
        impact: workflow.impactOverview(id),
      }));
    }
    case 'revise': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const input = take(args, 'input');
      return checked(args, () => reviewView(workflow.revise(id, version, read(input))));
    }
    case 'review': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      return checked(args, () => reviewView(workflow.requestReview(id, version, fingerprint)));
    }
    case 'accept-warning': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const findingId = take(args, 'finding');
      const reviewer = take(args, 'reviewer');
      const reason = take(args, 'reason');
      return checked(args, () => reviewView(workflow.acceptWarning(id, {
        version, fingerprint, findingId, reviewer, reason,
      })));
    }
    case 'publish': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const reviewer = take(args, 'reviewer');
      return checked(args, () => workflow.publish(id, { version, fingerprint, reviewer }));
    }
    case 'published': {
      const id = take(args, 'id');
      const version = args.options.has('version') ? numberArg(args, 'version') : undefined;
      return checked(args, () => workflow.published(id, version));
    }
    case 'compare': {
      const id = take(args, 'id');
      const before = numberArg(args, 'from');
      const after = numberArg(args, 'to');
      return checked(args, () => workflow.compare(id, before, after));
    }
    case 'audit': {
      const id = take(args, 'id', '');
      return checked(args, () => store.audit(id || undefined));
    }
    case 'rules-register': {
      const glossaryPath = take(args, 'glossary');
      const catalogPath = take(args, 'catalog');
      const id = take(args, 'id', '');
      const note = take(args, 'note', '');
      const activate = take(args, 'activate', 'false') === 'true';
      return checked(args, () => workflow.registerRules({
        ...(id ? { id } : {}),
        glossary: read(glossaryPath),
        catalog: read(catalogPath),
        ...(note ? { note } : {}),
        activate,
      }));
    }
    case 'rules-list': {
      const activeId = workflow.activeRuleId();
      return checked(args, () => workflow.listRules().map(rule => ({
        id: rule.id,
        glossaryVersion: rule.glossaryVersion,
        fingerprint: rule.fingerprint,
        concepts: rule.glossary.concepts.length,
        catalogProducts: rule.catalog.length,
        registeredAt: rule.registeredAt,
        note: rule.note ?? null,
        active: rule.id === activeId,
      })));
    }
    case 'rules-activate': {
      const id = take(args, 'id');
      return checked(args, () => workflow.setActiveRule(id));
    }
    case 'impact-scan': {
      const rule = take(args, 'rule');
      const id = take(args, 'id', '');
      return checked(args, () => workflow.runImpactScan(rule, id ? { documentId: id } : {}));
    }
    case 'impact-batch': {
      const rule = take(args, 'rule');
      const id = take(args, 'id', '');
      return checked(args, () => workflow.startImpactBatch(rule, id ? [id] : undefined));
    }
    case 'impact-process': {
      const batch = take(args, 'batch');
      const id = take(args, 'id');
      return checked(args, () => workflow.processImpactItem(batch, id));
    }
    case 'impact-resume': {
      const batch = take(args, 'batch');
      return checked(args, () => {
        const records = workflow.resumeImpactBatch(batch);
        return { batch: workflow.getBatch(batch), records };
      });
    }
    case 'impact-list': {
      const rule = take(args, 'rule', '');
      const id = take(args, 'id', '');
      const currentOnly = take(args, 'current-only', 'false') === 'true';
      return checked(args, () => workflow.listImpactRecords({
        ...(rule ? { targetRuleId: rule } : {}),
        ...(id ? { documentId: id } : {}),
        currentOnly,
      }));
    }
    case 'impact-show': {
      const id = take(args, 'id');
      const rule = take(args, 'rule', '');
      return checked(args, () => {
        const overview = workflow.impactOverview(id);
        const record = rule
          ? overview.records.find(item => item.targetRuleId === rule && !item.stale) ?? null
          : overview.current;
        if (!record) {
          return { documentId: id, record: null, phraseChanges: [] };
        }
        const rules = workflow.listRules();
        const baseline = rules.find(item => item.id === (record.baselineRuleId ?? ''))
          ?? rules.find(item => item.glossaryVersion === record.baselineGlossaryVersion);
        const target = rules.find(item => item.id === record.targetRuleId);
        const phraseChanges = baseline && target
          ? diffGlossaryPhrases(baseline.glossary, target.glossary)
          : [];
        return { documentId: id, record, phraseChanges };
      });
    }
    case 'recheck': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const rule = take(args, 'rule', '');
      return checked(args, () => reviewView(workflow.recheck(id, version, rule ? { ruleId: rule } : {})));
    }
    case 'impact-handle': {
      const record = take(args, 'record');
      const disposition = take(args, 'disposition') as Parameters<Workflow['handleImpact']>[1]['disposition'];
      const reviewer = take(args, 'reviewer');
      const note = take(args, 'note');
      return checked(args, () => workflow.handleImpact(record, { disposition, reviewer, note }));
    }
    case 'inventory':
      return checked(args, () => inventory(workflow.list(), workflow.listImpactRecords()));
    case 'export': {
      const product = take(args, 'product', '');
      const format = take(args, 'format', 'json');
      const kind = take(args, 'kind', 'publications');
      return checked(args, () => {
        const documents = workflow.list();
        const records = workflow.listImpactRecords();
        if (kind === 'publications') {
          const rows = publicationIndex(documents, product || undefined);
          if (format === 'json') {
            return rows;
          }
          if (format === 'csv') {
            return exportPublications(rows);
          }
          fail('INVALID_ARGUMENT', '导出格式必须为 JSON 或 CSV');
        }
        if (kind === 'risks') {
          const rows = riskIndex(documents, records).filter(row => !product || row.productId === product);
          if (format === 'json') {
            return rows;
          }
          if (format === 'csv') {
            return exportTable(rows, riskExportKeys as string[]);
          }
          fail('INVALID_ARGUMENT', '导出格式必须为 JSON 或 CSV');
        }
        if (kind === 'handling') {
          const rows = handlingIndex(documents, records).filter(row => !product || row.productId === product);
          if (format === 'json') {
            return rows;
          }
          if (format === 'csv') {
            return exportTable(rows, handlingExportKeys as string[]);
          }
          fail('INVALID_ARGUMENT', '导出格式必须为 JSON 或 CSV');
        }
        fail('INVALID_ARGUMENT', '导出类别必须为 publications、risks 或 handling');
      });
    }
    case 'recover-lock':
      return checked(args, () => ({ recovered: store.recoverLock() }));
    default:
      fail('INVALID_COMMAND', '未知命令: ' + args.command);
  }
}

try {
  const output = run(process.argv.slice(2));
  console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));
} catch (error) {
  if (error instanceof DomainError) {
    console.error(error.code + ': ' + error.message);
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 1;
}
