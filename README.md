# Market Lingo 多语种商品文案校对
该工具协助外贸运营人员校对中文商品介绍及英文、西班牙文译文。输入本地商品目录、术语表和成对文案，输出可追溯的句段对应、术语和数量差异及审核记录。它不翻译文本，不连接在线模型，也不自动确认语义不清楚的内容。
## 使用
环境为 Node.js 22 和 TypeScript。锁文件包含编译器及 Node 类型定义。依赖准备完毕后，`npm run build` 编译，`npm test` 运行测试（含 `tests/impact.test.ts` 的同义扩充、最长词形遮盖、新增歧义、复查期间编辑、重启查询五类场景），`npm run accept` 运行从错误译文到修订、发布、词表升级影响复查与重启查询的本地验收。所有命令支持离线执行。
`npm start -- help` 查看命令及参数。默认读取 samples 中的 glossary.json、catalog.json，保存状态至 work/state.json。analyze 只分析输入；create 建立初稿；show 显示原文和译文对应关系、问题原文位置与复核状态，并附带该文案的词表影响复查现状。revise 创建新版本并重新分析。进入 review 后，accept-warning 可记录低置信对应的人工核对，严重问题必须通过编辑文案解决。publish 需要当前版本号和报告指纹，发布前重新核验商品及术语。
published 可读指定发布版本。compare 比较两版问题。audit 查看操作流水，inventory 按商品查看处理状态（含待处理词表影响数），export 输出每条文案最近一次已发布内容，可选择 JSON 或 CSV；`--kind risks` 导出当前词表语义风险，`--kind handling` 导出影响复查处理结果。若编辑了新稿但尚未发布，导出仍使用原发布版本。

## 多份词表登记与语义影响复查
运营升级词表（例如把西语旧称“防泼水”的表达拆成“防泼水”与“完全防水”，或给同一概念增加同义写法）后，旧报告只冻结了当时的词表版本与指纹，不能把新解释覆盖到旧报告上。本项目把“词表 + 目录”作为不可变的**规则版本**登记进状态，支持多份并存：
- `rules-register --glossary 新词表.json --catalog 新目录.json [--id 规则编号] [--note 说明] [--activate true]` 登记规则包并校验；首个规则包自动激活，新 create/revise 默认使用激活规则；`rules-list` 查看全部规则，`rules-activate --id` 切换当前规则。
- `impact-scan --rule 目标规则 [--id 文案]` 对全部（或单篇）文案，按其**各自钉住的文案版本与原规则报告**、同一原文重新分析，逐侧比较具体提及、歧义与句段对应，产出 `ImpactRecord`：`recognition-unchanged`（识别完全没变，含纯同义扩充或新增无关词，仍留存新词表下的核验指纹）、`longest-form-mask`（新增长词形遮盖旧短词）、`ambiguity-introduced`（一个词在新版产生多个解释）、`concept-reassigned`、`correspondence-changed` 等，并给出 `requiresAction` 与逐条证据。
- `impact-batch` 建批后可用 `impact-process --batch --id` 逐条处理、`impact-resume --batch` 继续；批次钉住目标规则编号与各文案版本。处理期间文案被编辑时，该条目记为 `drifted` 并按当前版本计算，旧版本记录自动标 `stale`，查询与导出只承认对应当前版本的记录——旧复查结果不能把新编辑标成通过。
- `impact-list [--rule] [--id] [--current-only true]`、`impact-show --id [--rule]`（含词形层面的新增/移除归属）查询记录。
- 对受影响文案执行 `recheck --id --version --rule 新规则`：原文不变，按新规则生成下一复核版本并关联影响记录，旧版本报告与决策原样保留；之后走 review/accept-warning/publish，发布仍须通过当前商品约束与新报告指纹校验，阻断歧义等问题无法人工接受绕过；成功再发布会把对应影响记录自动回写为 `republished`。也可用 `impact-handle --record ... --disposition rechecked|republished|accepted-risk|rewritten` 登记处理结论。
- 已发布内容始终可经 `published`/原 `show`/`export --kind publications` 回读当时的发布版本、报告指纹与复核结论；`export --kind risks|handling` 分别查看新版下待处理承诺与处理结果。重启进程后规则包、批次、影响记录与审计流水均从状态文件恢复。
## 输入与语义约定
文本位置为原始 JavaScript 字符串的 UTF-16 半开区间。词表用精确归一化词形映射概念，支持中文、英文和西班牙文。概念可拥有不同语言的多个表达及互斥关系。匹配优先保留更完整的连续词形，同一句中相同词形指向不同概念时交给人工复核。
商品目录的 requiredConcepts 必须在原文出现，allowedConcepts 限制可出现的内容，quantities 中的值按件、毫米、克、天登记。双按两件、打按十二件，带双的打按二十四件计算。中文整数及按语言选择的阿拉伯数字小数格式均可解析。当前仅处理肯定式、单一明确值及连续文字，遇到歧义文案请人工改写后复核。没有术语或数量锚点的对应关系会被标为低置信。
分析按句段顺序建立单对单、单对双、双对单和缺失侧的对应。术语与数量分别按对应组检查。问题报告列出定位区间和相关概念，不保证自然语言完整翻译准确性。
## 持久化
每次更新需要取得本地状态锁，写入独立临时文件后原子替换状态文件。状态包含当前文案、完整历史、每次发布版本与审计序号，并通过摘要和版本关系校验。当前编辑、复核和发布的版本必须一致；旧版发布可独立回读。状态文件 schema 为 2，新增登记规则包、影响批次与影响记录；读到 schema 1 旧状态时只做惰性补齐，不重写任何历史文案或报告。状态被占用时等待其他操作结束再重试；进程异常退出遗留锁时，由一名管理员在无并发恢复操作的情况下执行 recover-lock。
词表影响复查的每条记录以“文案编号 + 文案版本 + 目标规则编号”确定性编号，重复处理同钉住版本会更新同一记录并保留处理结论；文案更新到新版本后旧记录标记 stale，不能代表当前稿。
样例为合成商品及文案，所有数据仅供本地使用。
