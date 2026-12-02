# 半自动模式：两道候选绑定 Gate

半自动是默认和推荐入口。用户掌握简历审核、新账号注册及最终提交决定，Codex 负责可逆准备、版本绑定和一致性检查。

## 状态路径

```text
discovered
  -> source-verified
  -> eligible
  -> resume-preparing
  -> resume-review-required       Gate 1
  -> account-registration-required
  -> form-staging
  -> ANSWER_SNAPSHOT_LOCKED
  -> ARTIFACT_PROVENANCE_LOCKED
  -> submit-review-required       Gate 2
  -> submit-authorized
  -> submitting
  -> submitted-verified
```

任一步都可能进入 `parked`、`skipped` 或 Hard Stop。`unknown-submit-state-no-repeat` 是不可盲目重试的终态，只能在后来获得官方成功回执时做只读 reconcile。

## Gate 1：精修简历审核

进入 Gate 1 前必须：

- 官方 HTTPS 职位源已核验；
- 用户自定义筛选规则已通过；
- 候选专用简历来自不可变基准的副本；
- 所有关键词和技能均有真实材料支持；
- PDF/可选格式、可读性和内容 QA 已完成；
- `resumeVersionSha` 已计算并展示。

用户批准的是这个确切 hash。批准后若简历被修改，旧批准失效，必须生成新的 Gate 1。

用 `manifest --application APPLICATION_ID --gate resume` 生成短期审批清单。用户应检查候选和简历文件，在本地单独写确认 JSON。确认文件包含 `schemaVersion: 1`、`decision: "approve"`、`confirmedBy: "user"`、`confirmedAt`（ISO 日期时间）和清单所示 `reviewSha256`。通过 `approve --application APPLICATION_ID --manifest-file PATH --confirmation-file PATH` 记录批准。文件是本地用户确认记录。状态目录和确认文件由用户控制。

## 用户完成账号注册

首次雇主账号注册、密码输入、邮箱验证、OTP/2FA、OAuth/account linking 和密码重置由用户完成。Codex 不读取、转发、记录或猜测任何秘密。用户只确认“账号已可正常登录”；系统随后重新核验当前候选绑定。

## 表单暂存

只使用已验证问卷答案与已锁定简历。先冻结 exact prompt、semantic key、answer source/revision 和 review decision，再从实际文件 bytes 生成 provenance manifest。普通事实可以按其 `automationPolicy` 填写；法律、protected 或每次询问项不得被自动推断。完成后生成 `formSnapshotSha`，但不点击最终提交。

## Gate 2：最终提交审核

Gate 2 manifest 至少绑定：

- `candidateId`；
- 官方 URL 的 hash；
- Gate 1 的 `resumeVersionSha`；
- 当前 `answerSnapshotSha`；
- 当前 `artifactManifestSha`；
- 当前 `formSnapshotSha`；
- 当前 `stateVersion`；
- 最终按钮标签；
- 短期 `expiresAt`。

任何候选、简历、表单、状态版本或有效期漂移都会使授权失效。普通“继续”不等于提交授权。

用 `manifest --application APPLICATION_ID --gate submit --button-label LABEL` 生成清单。用户核对页面、附件和按钮后，为这份清单单独写确认 JSON，再执行 `approve`。两道清单默认有效 30 分钟，最多 60 分钟。`event` 命令不接受审批事件。

## 最终点击

1. 运行 terminal-first preflight，核验 `submitAttemptCount=0`、没有 terminal/no-repeat 证据、没有安全挑战。
2. 在本地持久化 `SUBMIT_INTENT`。
3. 最多点击一次准确的最终按钮。
4. 用户核验官方成功页或官方邮件后，使用提交回执命令记录 `submitted-verified`。
5. 若点击后状态不明确，记录 `unknown-submit-state-no-repeat`，绝不自动再点。

## 提交回执

`submit-receipt-binding --application APPLICATION_ID` 输出候选、官方 URL 和 submit intent 的绑定字段。用户独立核验官方证据后，在本地补齐 [回执 schema](../schemas/submit-receipt.schema.json) 要求的 `kind`、`sourceHost`、`verifiedBy`、`observedAt` 和 `evidenceSha256`，再运行 `record-submit-receipt --application APPLICATION_ID --expected-version N --receipt-file PATH`。回执引用本地证据的 SHA-256。不要把页面或邮件正文、完整 URL、验证码或原始确认编号写入回执。官网成功页的 host 必须与候选官方 host 一致；官方邮件只记录已核验发送方的域名。

回执命令也可用于后来获得证据时的对账。它保留已消费的 intent 和原有提交次数。

## 何时不要继续

- 当前网站条款未验证或域名不在用户允许范围。
- CAPTCHA、Cloudflare、OTP/2FA、OAuth/account linking。
- 密码重置、付款、合同、政府/移民表单。
- 缺失工作资格、资历、经历、薪酬、protected 或其他重要事实。
- 页面或文档无法证明仍绑定同一候选。
