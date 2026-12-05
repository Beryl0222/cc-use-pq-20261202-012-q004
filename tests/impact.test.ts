import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Analyzer } from '../src/analyzer.js';
import { parseGlossary, parseCatalog } from '../src/glossary.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { riskIndex, handlingIndex, exportTable, riskExportKeys, handlingExportKeys } from '../src/review-view.js';
import { digest } from '../src/signature.js';
import type { Caption } from '../src/model.js';

const TIME = '2026-12-05T08:00:00.000Z';

type Raw = any;

function concept(
  id: string, label: string, category: Raw, phrases: Raw[], extra: Raw = {},
): Raw {
  return { id, label, category, required: false, incompatible: [], phrases, ...extra };
}

function phrase(language: string, text: string): Raw {
  return { language, text };
}

/** 基础词表：防泼水 wr / 防水 wp，西语旧形 impermeable 归 wp。 */
function baseGlossary(version = 'g1'): Raw {
  return {
    version,
    concepts: [
      concept('wr', '防泼水', 'property', [
        phrase('zh', '防泼水'),
        phrase('en', 'water resistant'),
        phrase('es', 'resistente al agua'),
      ]),
      concept('wp', '防水', 'property', [
        phrase('zh', '防水'),
        phrase('en', 'waterproof'),
        phrase('es', 'impermeable'),
      ], { required: true }),
    ],
  };
}

function jacketCatalog(required: string[] = ['wp'], allowed: string[] = ['wr', 'wp']): Raw[] {
  return [{
    id: 'jacket', title: '防水外套', requiredConcepts: required,
    allowedConcepts: allowed, quantities: [],
  }];
}

interface Harness {
  dir: string;
  path: string;
  store: Store;
  w: Workflow;
  g1: ReturnType<typeof parseGlossary>;
  c1: ReturnType<typeof parseCatalog>;
}

function harness(t: TestContext, g1Raw: Raw = baseGlossary(), c1Raw: Raw[] = jacketCatalog()): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'market-lingo-impact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = new Store(path);
  const g1 = parseGlossary(g1Raw);
  const c1 = parseCatalog(c1Raw, g1);
  const w = new Workflow(store, new Analyzer(g1, c1), () => TIME);
  w.registerRules({ id: 'r1', glossary: g1Raw, catalog: c1Raw, activate: true });
  return { dir, path, store, w, g1, c1 };
}

function registerR2(
  h: Harness, g2Raw: Raw, c2Raw?: Raw[], id = 'r2',
): ReturnType<Workflow['registerRules']> {
  const c2 = c2Raw ?? jacketCatalog();
  const g2 = parseGlossary(g2Raw);
  parseCatalog(c2, g2);
  return h.w.registerRules({ id, glossary: g2Raw, catalog: c2 });
}

const synonymCaption: Caption = {
  productId: 'jacket',
  sourceLanguage: 'zh',
  sourceText: '防泼水外套。',
  targetLanguage: 'es',
  targetText: 'La chaqueta es resistente al agua.',
};

/** 场景一：同义扩充 + 无关新词，识别结果完全不变，但仍有新词表核验记录。 */
test('同义扩充无语义变化时仍生成新词表核验记录且结论为无需处理', t => {
  const h = harness(t);
  const g2 = baseGlossary('g2-synonym');
  g2.concepts[0].phrases.push(phrase('es', 'repelente al agua'));
  g2.concepts[0].phrases.push(phrase('en', 'water-repellent'));
  g2.concepts.push(concept('gift-box', '礼盒', 'packaging', [
    phrase('zh', '礼盒'), phrase('en', 'gift box'), phrase('es', 'caja de regalo'),
  ]));
  registerR2(h, g2, jacketCatalog(['wp'], ['wr', 'wp', 'gift-box']));

  const created = h.w.create('syn', synonymCaption);
  const oldFp = created.revision.report.fingerprint;
  assert.equal(created.revision.ruleId, 'r1');

  const { batch, records } = h.w.runImpactScan('r2', { documentId: 'syn' });
  assert.equal(batch.items[0].status, 'done');
  assert.equal(records.length, 1);
  const record = records[0];
  assert.equal(record.classification, 'recognition-unchanged');
  assert.equal(record.requiresAction, false);
  assert.deepEqual(record.changes, []);
  assert.deepEqual(record.correspondence, []);
  assert.equal(record.documentVersion, 1);
  assert.equal(record.baselineRuleId, 'r1');
  assert.equal(record.targetRuleId, 'r2');
  assert.equal(record.targetGlossaryVersion, 'g2-synonym');
  assert.notEqual(record.verification.fingerprint, oldFp);
  assert.equal(record.verification.glossaryVersion, 'g2-synonym');
  assert.equal(record.verification.analyzedAt, TIME);

  // 旧报告与原文保持当时的词表版本，不被新解释覆盖。
  const doc = h.w.get('syn');
  assert.equal(doc.revision.report.fingerprint, oldFp);
  assert.equal(doc.revision.report.glossaryVersion, 'g1');
  assert.deepEqual(doc.revision.report.source.mentions.map(m => [m.concept, m.text]), [['wr', '防泼水']]);

  // 记录已持久化，可按文案与规则查询。
  assert.equal(h.w.listImpactRecords({ documentId: 'syn' }).length, 1);
  assert.equal(h.w.currentImpactForDocument('syn', 'r2')?.id, record.id);
});

/** 场景一补充：文案直接使用新增同义写法时，旧稿当时识别不到，新规则补出同概念提及，仍不算语义改变。 */
test('文案使用新增同义写法时归类为同义识别补充且无需处理', t => {
  const wrCatalog = jacketCatalog(['wr'], ['wr', 'wp']);
  const h = harness(t, baseGlossary('g1'), wrCatalog);
  const g2 = baseGlossary('g2-synonym-in-use');
  g2.concepts[0].phrases.push(phrase('es', 'repelente al agua'));
  registerR2(h, g2, wrCatalog);

  const caption: Caption = {
    productId: 'jacket',
    sourceLanguage: 'zh',
    sourceText: '防泼水外套。',
    targetLanguage: 'es',
    targetText: 'La chaqueta es repelente al agua.',
  };
  const created = h.w.create('syn-use', caption);
  assert.ok(created.revision.report.findings.some(f => f.code === 'missing-term'));

  const { records } = h.w.runImpactScan('r2', { documentId: 'syn-use' });
  const record = records[0];
  assert.equal(record.classification, 'synonym-recognition-added');
  assert.equal(record.requiresAction, false);
  const added = record.changes.find(c => c.kind === 'mention-added')!;
  assert.equal(added.semantic, false);
  assert.equal(added.newMention?.concept, 'wr');
  assert.equal(added.newMention?.text, 'repelente al agua');
  assert.equal(record.verification.blockingCodes.length, 0);
  assert.equal(record.verification.findingCount, 0);
});

/** 场景二：新增长词形遮盖旧短词，具体提及与对应关系被替换，触发重新复核与再发布回写。 */
test('最长词形遮盖旧短词时标记语义改变并支持受影响文案重新复核发布', t => {
  const h = harness(t);
  const g2 = baseGlossary('g2-mask');
  g2.concepts.push(concept('wpf', '完全防水', 'property', [
    phrase('zh', '完全防水'),
    phrase('en', 'fully waterproof'),
    phrase('es', 'impermeable total'),
  ]));
  const c2 = jacketCatalog(['wpf'], ['wp', 'wpf']);
  registerR2(h, g2, c2);

  const caption: Caption = {
    productId: 'jacket',
    sourceLanguage: 'zh',
    sourceText: '涂层完全防水。',
    targetLanguage: 'es',
    targetText: 'El recubrimiento es impermeable total.',
  };
  const created = h.w.create('mask', caption);
  const fp1 = created.revision.report.fingerprint;
  h.w.requestReview('mask', 1, fp1);
  const pub1 = h.w.publish('mask', { version: 1, fingerprint: fp1, reviewer: '运营复核' });
  assert.equal(pub1.version, 1);

  const { records } = h.w.runImpactScan('r2', { documentId: 'mask' });
  const record = records[0];
  assert.equal(record.scope, 'published');
  assert.equal(record.classification, 'longest-form-mask');
  assert.equal(record.requiresAction, true);
  const masks = record.changes.filter(change => change.kind === 'span-extended-mask');
  assert.equal(masks.length, 2);
  const sourceMask = masks.find(change => change.side === 'source')!;
  assert.equal(sourceMask.oldMention?.concept, 'wp');
  assert.equal(sourceMask.oldMention?.text, '防水');
  assert.equal(sourceMask.newMention?.concept, 'wpf');
  assert.equal(sourceMask.newMention?.text, '完全防水');
  assert.deepEqual(sourceMask.sourceQuotes, ['防水', '完全防水']);
  const targetMask = masks.find(change => change.side === 'target')!;
  assert.equal(targetMask.oldMention?.text, 'impermeable');
  assert.equal(targetMask.newMention?.text, 'impermeable total');
  assert.deepEqual(targetMask.targetQuotes, ['impermeable', 'impermeable total']);

  const corrConcepts = record.correspondence.flatMap(item =>
    [item.source?.concept, item.target?.concept].filter((value): value is string => Boolean(value)));
  assert.ok(corrConcepts.includes('wp'));
  assert.ok(corrConcepts.includes('wpf'));
  assert.ok(record.correspondence.some(item => item.kind === 'pairing-removed'));
  assert.ok(record.correspondence.some(item => item.kind === 'pairing-added'));

  // 旧发布报告仍保留旧短词识别。
  const oldPublished = h.w.published('mask', 1);
  assert.equal(oldPublished.reportFingerprint, fp1);
  const frozen = h.w.get('mask');
  assert.equal(frozen.revision.report.source.mentions.find(m => m.text === '防水')?.concept, 'wp');

  // 针对受影响文案按新规则重新复核：原文不变，生成新版本并关联复查记录。
  const rechecked = h.w.recheck('mask', 1, { ruleId: 'r2' });
  assert.equal(rechecked.revision.version, 2);
  assert.equal(rechecked.revision.ruleId, 'r2');
  assert.equal(rechecked.status, 'editing');
  assert.equal(rechecked.revision.caption.targetText, caption.targetText);
  assert.equal(rechecked.revision.impactRef?.recordId, record.id);
  assert.equal(rechecked.history[0].report.glossaryVersion, 'g1');

  const fp2 = rechecked.revision.report.fingerprint;
  assert.notEqual(fp2, fp1);
  h.w.requestReview('mask', 2, fp2);
  const pub2 = h.w.publish('mask', { version: 2, fingerprint: fp2, reviewer: '运营复核' });
  assert.equal(pub2.version, 2);
  assert.equal(pub2.reportFingerprint, fp2);

  const handled = h.w.getImpactRecord(record.id);
  assert.equal(handled.handling?.disposition, 'republished');
  assert.equal(handled.handling?.publicationVersion, 2);
  const handlingRows = handlingIndex(h.w.list(), h.w.listImpactRecords());
  assert.ok(handlingRows.some(row => row.documentId === 'mask' && row.disposition === 'republished'));
  const riskRows = riskIndex(h.w.list(), h.w.listImpactRecords());
  assert.equal(riskRows.some(row => row.documentId === 'mask'), false);
});

/** 场景三：一个词在新版产生多个解释，旧通过承诺不得延续，新证据阻断重新发布。 */
test('新词表引入歧义时旧发布不能直接延续，重新发布被阻断并可登记处理结论', t => {
  const h = harness(t);
  const g2 = baseGlossary('g2-ambiguity');
  g2.concepts.push(concept('wpf', '完全防水', 'property', [
    phrase('zh', '完全防水'),
    phrase('es', 'impermeable'),
  ]));
  registerR2(h, g2, jacketCatalog(['wp'], ['wr', 'wp']));

  const caption: Caption = {
    productId: 'jacket',
    sourceLanguage: 'zh',
    sourceText: '防水外套。',
    targetLanguage: 'es',
    targetText: 'Es impermeable.',
  };
  const created = h.w.create('amb', caption);
  const fp1 = created.revision.report.fingerprint;
  h.w.requestReview('amb', 1, fp1);
  const pub1 = h.w.publish('amb', { version: 1, fingerprint: fp1, reviewer: '复核人' });

  const { records } = h.w.runImpactScan('r2', { documentId: 'amb' });
  const record = records[0];
  assert.equal(record.classification, 'ambiguity-introduced');
  assert.equal(record.requiresAction, true);
  const added = record.changes.find(change => change.kind === 'ambiguity-added')!;
  assert.equal(added.severity, 'blocking');
  assert.deepEqual(added.newAmbiguity?.concepts, ['wp', 'wpf']);
  assert.equal(added.oldMention?.concept, 'wp');
  assert.ok(record.verification.blockingCodes.includes('ambiguous-term'));

  // 旧发布记录与当时报告可独立回读，说明当时为何能发布。
  assert.deepEqual(h.w.published('amb', 1), pub1);
  assert.equal(h.w.get('amb').history.length, 0);

  // 按新规则重新复核后，新报告含阻断歧义；不能走旧承诺发布。
  const v2 = h.w.recheck('amb', 1, { ruleId: 'r2' });
  const fp2 = v2.revision.report.fingerprint;
  assert.ok(v2.revision.report.findings.some(f => f.code === 'ambiguous-term' && f.severity === 'blocking'));
  h.w.requestReview('amb', 2, fp2);
  assert.throws(
    () => h.w.publish('amb', { version: 2, fingerprint: fp2, reviewer: '复核人' }),
    (error: unknown) => (error as { code?: string }).code === 'UNRESOLVED_FINDINGS',
  );
  assert.equal(h.w.get('amb').status, 'review');
  assert.equal(h.w.published('amb').version, 1);

  // 人工登记风险接受结论，进入处理结果导出；风险清单仍保留该条直到有复核动作。
  const handled = h.w.handleImpact(record.id, {
    disposition: 'accepted-risk', reviewer: '商品运营主管', note: '已确认该西语词在本商品语境指防水，留档',
  });
  assert.equal(handled.handling?.disposition, 'accepted-risk');
  const rows = handlingIndex(h.w.list(), h.w.listImpactRecords());
  const row = rows.find(item => item.documentId === 'amb')!;
  assert.equal(row.reviewer, '商品运营主管');
  const csv = exportTable(rows, handlingExportKeys as string[]);
  assert.ok(csv.includes('accepted-risk'));
});

/** 场景四：复查期间发生编辑，中断批次恢复时钉住版本漂移，旧复查结果不能把新编辑标成通过。 */
test('复查期间编辑后恢复批次按新版本计算，旧版本记录失效且旧指纹不能通过新稿', t => {
  const h = harness(t);
  const g2 = baseGlossary('g2-synonym-2');
  g2.concepts[0].phrases.push(phrase('es', 'repelente al agua'));
  registerR2(h, g2);

  const edited: Caption = {
    ...synonymCaption,
    sourceText: synonymCaption.sourceText + '欢迎选购。',
    targetText: synonymCaption.targetText + ' ¡Bienvenido!',
  };

  // (a) 建批后中断：批次停在 running、条目 pending；期间文案被编辑到 v2。
  h.w.create('edit-during', synonymCaption);
  const v1 = h.w.get('edit-during');
  h.w.requestReview('edit-during', 1, v1.revision.report.fingerprint);
  const batch = h.w.startImpactBatch('r2', ['edit-during']);
  assert.equal(batch.status, 'running');
  assert.equal(batch.items[0].status, 'pending');

  const revised = h.w.revise('edit-during', 1, edited);
  assert.equal(revised.revision.version, 2);
  assert.equal(revised.revision.ruleId, 'r1'); // 编辑仍依据当前激活的旧规则
  assert.equal(revised.revision.decisions.length, 0);

  const resumed = h.w.resumeImpactBatch(batch.id);
  assert.equal(resumed.length, 1);
  const record = resumed[0];
  assert.equal(record.documentVersion, 2);
  assert.equal(record.classification, 'recognition-unchanged');
  const refreshedBatch = h.w.getBatch(batch.id);
  assert.equal(refreshedBatch.status, 'completed');
  assert.equal(refreshedBatch.items[0].status, 'drifted');
  assert.deepEqual(refreshedBatch.items[0].drift, { pinnedVersion: 1, currentVersion: 2, at: TIME });
  const recordsForDoc = h.w.listImpactRecords({ documentId: 'edit-during', targetRuleId: 'r2' });
  assert.equal(recordsForDoc.length, 1);
  assert.equal(recordsForDoc[0].documentVersion, 2);

  // (b) 先有 v1 复查记录，编辑后旧记录对当前版本不再有效；重新扫描才产生 v2 核验。
  h.w.create('stale-trap', synonymCaption);
  const trapV1 = h.w.get('stale-trap');
  const oldFp = trapV1.revision.report.fingerprint;
  const firstScan = h.w.runImpactScan('r2', { documentId: 'stale-trap' });
  const oldRecord = firstScan.records[0];
  assert.equal(oldRecord.documentVersion, 1);
  assert.equal(h.w.currentImpactForDocument('stale-trap', 'r2')?.id, oldRecord.id);

  h.w.revise('stale-trap', 1, edited);
  assert.equal(h.w.currentImpactForDocument('stale-trap', 'r2'), null);
  const currentOnly = h.w.listImpactRecords({ documentId: 'stale-trap', targetRuleId: 'r2', currentOnly: true });
  assert.deepEqual(currentOnly.map(r => r.documentVersion), []);

  // 用 v1 指纹发布 v2 必须被拒绝。
  assert.throws(
    () => h.w.publish('stale-trap', { version: 2, fingerprint: oldFp, reviewer: '复核人' }),
    /分析报告已经变化/,
  );

  const secondScan = h.w.runImpactScan('r2', { documentId: 'stale-trap' });
  const newRecord = secondScan.records[0];
  assert.equal(newRecord.documentVersion, 2);
  assert.notEqual(newRecord.id, oldRecord.id);
  const oldAfter = h.w.getImpactRecord(oldRecord.id);
  assert.equal(oldAfter.stale, true);
  assert.match(oldAfter.staleReason ?? '', /版本 2/);
  assert.equal(h.w.currentImpactForDocument('stale-trap', 'r2')?.id, newRecord.id);
  assert.equal(h.w.listImpactRecords({ currentOnly: true }).filter(r => r.documentId === 'stale-trap').length, 1);

  // v2 新增欢迎语产生弱对齐警告，未复核前不能发布。
  const v2doc = h.w.get('stale-trap');
  assert.ok(v2doc.revision.report.findings.some(f => f.code === 'weak-alignment'));
  assert.throws(
    () => h.w.publish('stale-trap', {
      version: 2, fingerprint: v2doc.revision.report.fingerprint, reviewer: '复核人',
    }),
    /只有复核中/,
  );
});

/** 场景五：重启进程后旧影响记录、规则包与已发布内容均可查询，导出入口可看到风险。 */
test('重启后旧复查记录与已发布上下文可查询并可导出风险', t => {
  const wrCatalog = jacketCatalog(['wr'], ['wr', 'wp']);
  const h = harness(t, baseGlossary('g1'), wrCatalog);
  const g2 = baseGlossary('g2-restart');
  g2.concepts[0].phrases.push(phrase('es', 'repelente al agua'));
  registerR2(h, g2, wrCatalog);

  const created = h.w.create('pub', synonymCaption);
  const fp = created.revision.report.fingerprint;
  h.w.requestReview('pub', 1, fp);
  const publication = h.w.publish('pub', { version: 1, fingerprint: fp, reviewer: '重启验收' });
  h.w.create('draft', synonymCaption);
  const scan = h.w.runImpactScan('r2');
  assert.equal(scan.records.length, 2);
  const pubRecord = scan.records.find(r => r.documentId === 'pub')!;

  // 重启：新 Workflow/Store 指向同一状态文件。
  const restartedStore = new Store(h.path);
  const w2 = new Workflow(restartedStore, new Analyzer(h.g1, h.c1), () => TIME);
  assert.deepEqual(w2.published('pub'), publication);
  assert.equal(w2.published('pub').reportFingerprint, fp);
  assert.equal(w2.get('pub').revision.report.glossaryVersion, 'g1');
  assert.equal(w2.listRules().map(r => r.id).join(','), 'r1,r2');

  const restoredRecords = w2.listImpactRecords();
  assert.equal(restoredRecords.length, 2);
  const restoredPub = w2.getImpactRecord(pubRecord.id);
  assert.deepEqual(restoredPub, pubRecord);
  const queried = w2.listImpactRecords({ documentId: 'pub', targetRuleId: 'r2' });
  assert.equal(queried[0].classification, 'recognition-unchanged');
  assert.equal(queried[0].verification.glossaryVersion, 'g2-restart');

  // 审计流水包含系统级规则登记事件与文案事件。
  const audit = restartedStore.audit();
  assert.ok(audit.some(e => e.action === 'register-rules' && e.kind === 'system' && e.documentId === '@system'));
  assert.ok(audit.some(e => e.action === 'publish' && e.documentId === 'pub'));

  // 原有查询/导出入口分别查看已发布内容与当前风险。
  const publishedRows = w2.list().flatMap(doc => doc.publications.at(-1) ? [{
    productId: doc.publications.at(-1)!.productId,
    language: doc.publications.at(-1)!.language,
    documentId: doc.id, version: doc.publications.at(-1)!.version,
    text: doc.publications.at(-1)!.text, publishedAt: doc.publications.at(-1)!.publishedAt,
  }] : []);
  assert.equal(publishedRows[0].documentId, 'pub');
  const risks = riskIndex(w2.list(), w2.listImpactRecords());
  assert.equal(risks.length, 0); // 同义扩充无 action
  const riskCsv = exportTable(risks, riskExportKeys as string[]);
  assert.ok(riskCsv.startsWith('documentId,productId,status,'));
});

/** 旧版（schema 1）状态不需手工迁移：打开时惰性补齐新集合，历史文案仍可继续操作。 */
test('schema v1 历史状态惰性升级且不改动历史文案报告', t => {
  const dir = mkdtempSync(join(tmpdir(), 'market-lingo-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = new Store(path);
  const g1 = parseGlossary(baseGlossary());
  const c1 = parseCatalog(jacketCatalog(), g1);
  const w = new Workflow(store, new Analyzer(g1, c1), () => TIME);
  w.create('old-doc', synonymCaption);

  const raw = JSON.parse(readFileSync(path, 'utf8'));
  raw.payload.state.schemaVersion = 1;
  delete raw.payload.state.rules;
  delete raw.payload.state.impactBatches;
  delete raw.payload.state.impactRecords;
  delete raw.payload.state.activeRuleId;
  raw.checksum = digest(raw.payload);
  writeFileSync(path, JSON.stringify(raw));

  const reopened = new Store(path);
  const state = reopened.read();
  assert.equal(state.schemaVersion, 2);
  assert.deepEqual(state.rules, []);
  assert.deepEqual(state.impactRecords, []);
  assert.equal(state.documents[0].id, 'old-doc');
  assert.equal(state.documents[0].revision.report.glossaryVersion, 'g1');

  const w2 = new Workflow(reopened, new Analyzer(g1, c1), () => TIME);
  const next = w2.create('new-doc', synonymCaption);
  assert.equal(next.revision.version, 1);
  assert.equal(reopened.read().schemaVersion, 2);
  assert.equal(reopened.audit().length, 2);
});

/** 规则登记校验：重复编号、重复指纹与无效目录引用被拒绝且不留脏数据。 */
test('重复或无效规则包登记被拒绝', t => {
  const h = harness(t);
  const g2 = baseGlossary('g1'); // 与 r1 内容相同、版本相同
  assert.throws(() => registerR2(h, g2), /重复规则版本编号|相同词表与目录/);
  const badCatalog = jacketCatalog(['missing'], ['wr', 'wp', 'missing']);
  assert.throws(() => registerR2(h, baseGlossary('g3-bad'), badCatalog, 'r3'), /未登记的术语/);
  assert.equal(h.w.listRules().length, 1);
  assert.equal(h.store.read().sequence, 1); // 只有首次 create? 注意 harness 只登记了 r1
});
