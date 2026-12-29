# Papers 上游同步记录 · v3.9.25

本轮从 Papers 分支 `1ef03858` 出发，核对 [yilewang/llm-for-zotero 的 main](https://github.com/yilewang/llm-for-zotero/commit/6a124469495c67b44759cdc14da7572588e2d59c) 至 2026-12-27。双方最近的共同祖先为 `52c1604e`，当时上游有 1,262 条独有提交，Papers 有 86 条。延续[此前的选择性移植方式](upstream-sync-20261027.md)，保留 Papers 会话登记、去重上传、远端记录恢复、插件 ID 和更新地址。上游其余变更仍在各自的提交历史中。

## 本轮采用的修复

| 上游提交 | 在 Papers 中的应用 |
| --- | --- |
| [1179db74](https://github.com/yilewang/llm-for-zotero/commit/1179db74cbeb1cf23779bf787a1e0aefa88dfed0) | 自定义 Responses 端点、兼容协议系统消息、模型设置测试与实际请求保持一致。保留 Papers 的只读模型探测。 |
| [7f615a40](https://github.com/yilewang/llm-for-zotero/commit/7f615a40cc26f5961f9fa5378acbbcc3f27b0378) | 预加载论文正文作为 Responses 输入数据，避免把原文当成系统指令。 |
| [a67b26f9](https://github.com/yilewang/llm-for-zotero/commit/a67b26f9ae1a6e9575b017e3786dd8ddd2a933d0) | 识别截断流，清理无对应调用的推理片段。批注回答还要求完整的结束信号，禁止自动重发不确定批次。 |
| [fcc0e775](https://github.com/yilewang/llm-for-zotero/commit/fcc0e775a3e8c83894ddb4333d9c077a2fba6e16) | 用 Zotero 原生附件能力判断存储文件是否存在。 |
| [2e9670e6](https://github.com/yilewang/llm-for-zotero/commit/2e9670e609463790aa4e189eeb8931588317a3f2) | 在后台读取和渲染指定 PDF，保持活动标签页、阅读位置与用户的翻页操作。 |
| [a5aa05ed](https://github.com/yilewang/llm-for-zotero/commit/a5aa05ed4f09ffb9db70fb3be2d9f0b66dc45690) | 接受页码字符串，工具使用从 1 开始的物理页码，内部转换为从 0 开始的页面索引。 |
| [2940b5a7](https://github.com/yilewang/llm-for-zotero/commit/2940b5a759ca1e2119c7051dcb0797d6e87ef1b0) | 答案保存为笔记时保留已有链接，并链接同段落中的 PDF 引用。 |
| [deebd1b3](https://github.com/yilewang/llm-for-zotero/commit/deebd1b38f3e08e16c7a3e0ebe7e035a3b77c57f) | 升级 parse5 到 8.1.1 并更新依赖锁文件。 |

## 下次同步

1. 在完整克隆中执行 `npm run check:upstream`。它仅更新独立引用 `refs/papers/upstream-main`，不切换分支、不改工作树。已有缓存时可执行 `npm run check:upstream -- --offline`。
2. 对照脚本列出的新提交与双方共同修改的路径，用 `git show <SHA>` 检查候选变更。计数从上次核对点开始，零条表示该点以后没有新提交。历史上的未合并改动不会计入。
3. 在独立分支移植所需代码和测试。检查 Papers 专用通道、权限、同步恢复、附件身份、更新链接，以及已有对话的兼容性。核对完后在记录中注明移植与保留的范围，并将 `scripts/check-upstream.mjs` 的 `checkpoint` 更新到此次核对的提交。
4. 用下列命令验证。合入 `codex/papers` 时修改 `package.json` 会触发预发布，请先检查版本号与发布范围。

```sh
npm ci
npm run test:unit
npm run check:architecture && npm run check:cycles && npm run check:tool-vocabulary
npm run test:papers
npm run build
```

原生工作流使用 scaffold 的隔离测试库及临时 PDF。模型响应由本地测试替身提供，不需要个人密钥。Linux 本地无界面执行时，设置 `MOZ_HEADLESS=1` 和 `ZOTERO_PLUGIN_ZOTERO_BIN_PATH` 为 Zotero 可执行文件的路径。此时 GTK 日志保存在 `.scaffold/zotero-stderr.log`。运行原生工作流后再执行生产构建，避免把测试版插件用于安装。
