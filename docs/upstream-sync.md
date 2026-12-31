# Papers 的上游同步

从 3.14.8-papers.9 开始，`codex/papers` 用合并提交保留上游 `main` 的提交历史。本次合并的上游提交为 [6a124469](https://github.com/yilewang/llm-for-zotero/commit/6a124469495c67b44759cdc14da7572588e2d59c)。Papers 使用独立的版本和更新地址。

## 模块入口

| 功能 | 主要实现 | 同步时检查 |
| --- | --- | --- |
| 论文来源、历史按钮 | `src/modules/contextPanel/papers/` 和 `addon/content/papers.css` | buildUI 挂载、setupHandlers 的来源选择与会话切换、窄面板 |
| 批注与便签 | `src/services/pdf/annotation*.ts`、`annotationReplyController.ts`、`src/utils/annotationReplyStore.ts` | 页码、局部图与问题编号顺序、写回前版本校验、关联笔记去重 |
| 批注 Agent | `src/agent/context/annotation*.ts` 和 `src/agent/model/strictResponses.ts` | messageBuilder 的独立提示、只读工具限制、完整结束事件 |
| Magpie | `src/modelCapabilities/magpie.ts`、`src/utils/providerPresets.ts`、`src/agent/model/openaiResponses.ts`、`src/utils/llmClient.ts` | 回环地址、显式协议覆盖、无密钥请求、原件内联、实际 reasoning.effort 与档位同步 |
| CPR 和 Web | `src/utils/papers/transport.ts`、`src/utils/cpr*.ts`、`src/webchat/` | 远端会话身份、上传去重、失败时防重传 |
| 历史恢复 | `src/utils/papers/historySnapshots.ts`、`src/utils/conversationRestorePoint.ts` | chatStore 注入的事务操作、附件引用、删除和并发写保护 |

## 操作流程

1. 在完整克隆中执行 `npm run check:upstream`。它读取上游 main，列出 HEAD 尚未合并的提交和双方都修改的文件。离线复查可加 `-- --offline`。
2. 从最新的 `codex/papers` 建分支，执行 `git merge --no-ff --no-commit refs/papers/upstream-main`。保留上游的 Agent、数据库和测试框架演进，逐项复核表中接入点。保持插件 ID、更新地址、版本和发布工作流。提交后再跑检查。合并 PR 时使用 merge commit，压缩提交会丢失上游祖先关系。
3. 使用 Node 24 和 `npm ci`，运行 `npm run typecheck`、`npm run check:architecture`、`npm run check:cycles`、`npm run check:pref-classification`、`npm run test:papers:unit`、`npm run test:papers`。原生工作流使用专用测试配置。上游需要真实论文样本的可选测试在缺少样本时跳过。
4. 执行 `npm run build`。在 Gamma 隐藏桌面使用隔离配置和合成论文测试正式构建。验证设置页、普通 Chat、Agent、原件选择与批注跨页取证。历史检查使用独立的数据库副本，关闭同步和网络，逐列比较原有记录。禁止将真实论文、聊天内容、密钥或数据库提交到仓库。
5. 确认测试通过后合入 `codex/papers`，版本变化会触发预发布。核对发布 XPI 的内容与验收构建、更新清单中的下载地址和 SHA-512。
