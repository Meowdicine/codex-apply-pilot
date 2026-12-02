#!/usr/bin/env node

import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import {
  appendJsonLine,
  contentAddressedJsonPath,
  initializeState,
  loadApplication,
  loadApplicationRecords,
  readJson,
  readJsonLines,
  saveContentAddressedJson,
  saveArtifactBytes,
  saveApplication,
  statePaths,
  writeJsonAtomic,
  withStateLock
} from './lib/storage.mjs';
import {
  buildResumeReviewManifest,
  buildSubmitReviewManifest,
  createApplication,
  transition
} from './lib/state.mjs';
import { submissionReceiptBinding } from './lib/review-evidence.mjs';
import {
  flattenQuestions,
  loadQuestionnaire,
  parseAnswer,
  runInteractiveQuestionnaire,
  upsertAnswer
} from './lib/questionnaire.mjs';
import { assertDailySubmitCapacity, assertDomainAllowed, assertKnownPortal, evaluateFullAutoReadiness } from './lib/readiness.mjs';
import { optimizationReleaseBinding, runResumeCommand } from './lib/resume-commands.mjs';
import {
  applyCollisionReview,
  assertArtifactProvenanceManifest,
  assertCandidateAnswerSnapshot,
  assertStructuredFormSnapshot,
  buildArtifactProvenanceManifest,
  buildCandidateAnswerSnapshot,
  candidateIdentityFromRecord,
  createCandidateIdentity,
  runTerminalFirstPreflight,
  sha256Buffer
} from './lib/candidate-integrity.mjs';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, '..');
const defaultStateDir = path.resolve(process.cwd(), '.apply-pilot');

function parseArguments(argv) {
  const positionals = [];
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const [rawKey, inlineValue] = token.slice(2).split(/=(.*)/s, 2);
    if (!rawKey) throw new Error('空的命令行选项');
    if (inlineValue !== undefined) {
      options[rawKey] = inlineValue;
    } else if (argv[index + 1] && !argv[index + 1].startsWith('--')) {
      options[rawKey] = argv[index + 1];
      index += 1;
    } else {
      options[rawKey] = true;
    }
  }
  return { positionals, options };
}

function requireOption(options, name) {
  const value = options[name];
  if (value === undefined || value === true || String(value).trim() === '') {
    throw new Error(`缺少必需选项 --${name}`);
  }
  return String(value);
}

function parseInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw new Error(`--${name} 必须是整数`);
  return parsed;
}

function parseCsvOption(value) {
  if (!value || value === true) return [];
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

function print(value, json = false) {
  if (json || typeof value !== 'string') {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  } else {
    process.stdout.write(`${value}\n`);
  }
}

async function ensureInitialized(stateDir) {
  const paths = statePaths(stateDir);
  try {
    await access(paths.policy);
  } catch {
    throw new Error(`尚未初始化：请先运行 apply-pilot init --state-dir "${stateDir}"`);
  }
  return paths;
}

async function loadReadinessInputs(paths) {
  const [policy, catalog, answers, consent, resumeCatalog, applicationIndex, records, receipts] = await Promise.all([
    readJson(paths.policy),
    loadQuestionnaire(path.join(projectRoot, 'config', 'questionnaire.zh-CN.json')),
    readJson(paths.answers),
    readJson(paths.consent),
    readJson(paths.resumeCatalog),
    readJson(paths.applicationsIndex),
    loadApplicationRecords(paths),
    readJsonLines(paths.receiptLedger)
  ]);
  return { policy, catalog, answers, consent, resumeCatalog,
    applicationIndex: { ...applicationIndex, applications: [...applicationIndex.applications, ...records] }, receipts };
}

async function assertFullAutoAuthority(paths, application, { submitCapacity = false } = {}) {
  if (application.mode !== 'full-auto') return;
  const inputs = await loadReadinessInputs(paths);
  const readiness = evaluateFullAutoReadiness(inputs);
  if (!readiness.ready) throw new Error(`全自动准入未通过：${readiness.checks.filter((entry) => !entry.passed).map((entry) => entry.id).join(', ')}`);
  assertDomainAllowed(inputs.consent, application.officialUrl);
  assertKnownPortal(inputs, application);
  if (submitCapacity) assertDailySubmitCapacity(inputs);
}

async function readEventPayload(options) {
  if (options['payload-json'] && options['payload-file']) {
    throw new Error('--payload-json 与 --payload-file 只能使用一个');
  }
  if (options['payload-file']) {
    return JSON.parse(await readFile(path.resolve(String(options['payload-file'])), 'utf8'));
  }
  if (options['payload-json']) return JSON.parse(String(options['payload-json']));
  return {};
}

function identityFromOptions(options) {
  return createCandidateIdentity({
    company: requireOption(options, 'company'),
    role: requireOption(options, 'role'),
    location: options.location ? String(options.location) : null,
    officialUrl: requireOption(options, 'official-url'),
    employerJobId: options['job-id'] ? String(options['job-id']) : null,
    employerKey: options['employer-key'] === undefined ? null : requireOption(options, 'employer-key'),
    companyAliases: parseCsvOption(options['company-aliases']),
    roleAliases: parseCsvOption(options['role-aliases']),
    locationAliases: parseCsvOption(options['location-aliases'])
  });
}

async function evaluatePreflight(paths, identity, currentApplication = null) {
  const [applicationIndex, receipts, records] = await Promise.all([
    readJson(paths.applicationsIndex),
    readJsonLines(paths.receiptLedger),
    loadApplicationRecords(paths)
  ]);
  const report = runTerminalFirstPreflight({
    identity,
    applicationIndex: [...applicationIndex.applications, ...records],
    receipts,
    currentApplication
  });
  if (report.decision === 'review-collision' && currentApplication?.preflight?.collisionReview) {
    return applyCollisionReview(report, currentApplication.preflight.collisionReview);
  }
  return report;
}

async function maybeApplyCollisionReview(report, options) {
  if (!options['collision-review-file']) return report;
  return applyCollisionReview(report, await readJson(path.resolve(String(options['collision-review-file']))));
}

function assertPreflightSafe(report) {
  if (report.safeToProceed) return;
  const codes = report.findings.map((item) => item.code).join(', ') || 'no-finding-code';
  throw new Error(`terminal-first preflight 阻止继续：${report.decision} (${codes})`);
}

async function persistPreflight(paths, report) {
  return saveContentAddressedJson(
    paths.preflightDir,
    report.candidateId,
    report.preflightReportSha256,
    report
  );
}

async function transitionAndPersist(paths, application, type, payload, options = {}) {
  const result = transition(application, {
    type,
    payload,
    actor: options.actor || 'codex',
    idempotencyKey: options.idempotencyKey
  }, { expectedStateVersion: application.stateVersion });
  await saveApplication(paths, result.application);
  await appendJsonLine(paths.receiptLedger, result.receipt);
  return result;
}

async function validateLockedArtifacts(paths, application) {
  const snapshot = await readJson(contentAddressedJsonPath(
    paths.answerSnapshotsDir, application.applicationId, application.answerSnapshotSha
  ));
  assertCandidateAnswerSnapshot(snapshot, application);
  const manifest = await readJson(contentAddressedJsonPath(
    paths.artifactManifestsDir, application.applicationId, application.artifactManifestSha
  ));
  assertArtifactProvenanceManifest(manifest, application);
  for (const artifact of manifest.artifacts) {
    if (!/^[a-f0-9]{64}$/.test(artifact.contentSha256 || '')) throw new Error('artifact content hash 无效');
    const bytes = await readFile(path.join(paths.artifactBlobsDir, artifact.contentSha256));
    if (sha256Buffer(bytes) !== artifact.contentSha256 || bytes.byteLength !== artifact.byteLength) {
      throw new Error('artifact frozen bytes 已漂移');
    }
    if (artifact.kind === 'form-snapshot') assertStructuredFormSnapshot(bytes, application, snapshot, manifest.artifacts);
  }
}

function helpText() {
  return `codex-apply-pilot 0.1.0

中文优先、本地优先的求职申请状态机。它不控制 Simplify DOM，也不会绕过任何安全验证。

用法：
  apply-pilot init [--state-dir PATH]
  apply-pilot questionnaire [--mode semi-auto|full-auto] [--required-only|--all]
  apply-pilot set-answer --id QUESTION_ID --value VALUE [--explicit]
  apply-pilot status [--application APPLICATION_ID] [--json]
  apply-pilot readiness [--json]
  apply-pilot mode --set semi-auto|full-auto
  apply-pilot preflight --application APPLICATION_ID [--collision-review-file PATH] [--json]
  apply-pilot preflight --company NAME --role ROLE --official-url HTTPS_URL
      [--job-id ID] [--employer-key OFFICIAL_EMPLOYER_KEY] [--location LOCATION] [--company-aliases CSV] [--role-aliases CSV]
  apply-pilot new-application --company NAME --role ROLE --official-url HTTPS_URL
      [--job-id ID] [--employer-key OFFICIAL_EMPLOYER_KEY] [--location LOCATION] [--portal-family NAME] [--mode semi-auto|full-auto]
      [--company-aliases CSV] [--role-aliases CSV] [--location-aliases CSV]
      [--collision-review-file PATH]
  apply-pilot snapshot-answers --application APPLICATION_ID --questions-file PATH
  apply-pilot lock-artifacts --application APPLICATION_ID --artifacts-file PATH
  apply-pilot resume-optimize-start --application APPLICATION_ID
      --baseline-file PATH --jd-file PATH --plan-file PATH
  apply-pilot resume-optimize-step --application APPLICATION_ID --feedback-file PATH --scored-artifact-file PATH [--recheck]
  apply-pilot resume-optimize-status --application APPLICATION_ID
  apply-pilot event --application APPLICATION_ID --type EVENT_TYPE
      --expected-version N [--payload-json JSON|--payload-file PATH] [--idempotency-key KEY]
  apply-pilot manifest --application APPLICATION_ID [--gate resume|submit] [--button-label LABEL] [--expires-minutes N]
  apply-pilot approve --application APPLICATION_ID --manifest-file PATH --confirmation-file PATH
  apply-pilot submit-receipt-binding --application APPLICATION_ID
  apply-pilot record-submit-receipt --application APPLICATION_ID --expected-version N --receipt-file PATH
  apply-pilot reopen-review --application APPLICATION_ID --expected-version N
  apply-pilot doctor [--json]

默认状态目录：当前目录的 .apply-pilot（已被 .gitignore 忽略）。`;
}

async function commandInit(stateDir, options) {
  const defaultPolicy = await readJson(path.join(projectRoot, 'config', 'default-policy.json'));
  const paths = await initializeState(stateDir, defaultPolicy);
  print({ status: 'initialized', stateDirectory: paths.root, mode: defaultPolicy.mode }, Boolean(options.json));
}

async function commandQuestionnaire(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const catalog = await loadQuestionnaire(path.join(projectRoot, 'config', 'questionnaire.zh-CN.json'));
  const answerDocument = await readJson(paths.answers);
  const mode = options.mode ? String(options.mode) : (await readJson(paths.policy)).mode;
  if (!['semi-auto', 'full-auto'].includes(mode)) throw new Error('--mode 必须是 semi-auto 或 full-auto');
  if (options['required-only'] && options.all) throw new Error('--required-only 与 --all 只能使用一个');
  await runInteractiveQuestionnaire({
    catalog,
    answerDocument,
    mode,
    requiredOnly: Boolean(options['required-only']),
    includeAll: Boolean(options.all)
  });
  await writeJsonAtomic(paths.answers, answerDocument);
  print({ status: 'saved', answerCount: answerDocument.answers.length, stateDirectory: paths.root }, Boolean(options.json));
}

async function commandSetAnswer(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const catalog = await loadQuestionnaire(path.join(projectRoot, 'config', 'questionnaire.zh-CN.json'));
  const questionId = requireOption(options, 'id');
  const question = flattenQuestions(catalog).find((item) => item.id === questionId);
  if (!question) throw new Error(`未知问题：${questionId}`);
  const answerDocument = await readJson(paths.answers);
  const value = parseAnswer(question, requireOption(options, 'value'));
  const answer = upsertAnswer(answerDocument, question, value, {
    explicit: Boolean(options.explicit),
    source: 'user-explicit'
  });
  await writeJsonAtomic(paths.answers, answerDocument);
  print({ status: 'saved', answer }, Boolean(options.json));
}

async function commandStatus(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  if (options.application) {
    print(await loadApplication(paths, String(options.application)), true);
    return;
  }
  const [policy, index] = await Promise.all([readJson(paths.policy), readJson(paths.applicationsIndex)]);
  const summary = {
    stateDirectory: paths.root,
    mode: policy.mode,
    applicationCount: index.applications.length,
    applications: index.applications
  };
  print(summary, Boolean(options.json));
}

async function commandReadiness(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const inputs = await loadReadinessInputs(paths);
  const result = evaluateFullAutoReadiness(inputs);
  print(result, Boolean(options.json));
  if (!result.ready) process.exitCode = 2;
}

async function commandMode(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const nextMode = requireOption(options, 'set');
  if (!['semi-auto', 'full-auto'].includes(nextMode)) throw new Error('--set 必须是 semi-auto 或 full-auto');
  const policy = await readJson(paths.policy);
  if (nextMode === 'full-auto') {
    const readiness = evaluateFullAutoReadiness(await loadReadinessInputs(paths));
    if (!readiness.ready) {
      const failed = readiness.checks.filter((item) => !item.passed).map((item) => item.id);
      throw new Error(`全自动准入未通过：${failed.join(', ')}`);
    }
  }
  policy.mode = nextMode;
  policy.updatedAt = new Date().toISOString();
  await writeJsonAtomic(paths.policy, policy);
  print({ status: 'mode-updated', mode: nextMode }, Boolean(options.json));
}

async function commandPreflight(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  let application = null;
  let identity;
  if (options.application) {
    application = await loadApplication(paths, String(options.application));
    identity = candidateIdentityFromRecord(application);
  } else {
    identity = identityFromOptions(options);
  }
  const report = await maybeApplyCollisionReview(
    await evaluatePreflight(paths, identity, application),
    options
  );
  print(report, true);
  if (!report.safeToProceed) process.exitCode = 2;
}

async function commandNewApplication(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const policy = await readJson(paths.policy);
  const mode = options.mode ? String(options.mode) : policy.mode;
  const identity = identityFromOptions(options);
  const preflightReport = await maybeApplyCollisionReview(
    await evaluatePreflight(paths, identity),
    options
  );
  assertPreflightSafe(preflightReport);
  await persistPreflight(paths, preflightReport);
  const application = createApplication({
    company: requireOption(options, 'company'),
    role: requireOption(options, 'role'),
    location: options.location ? String(options.location) : null,
    officialUrl: requireOption(options, 'official-url'),
    employerJobId: options['job-id'] ? String(options['job-id']) : null,
    employerKey: identity.official.employerKey,
    portalFamily: options['portal-family'] ? String(options['portal-family']) : 'unknown',
    mode,
    candidateIdentity: identity,
    preflight: {
      decision: preflightReport.decision,
      safeToProceed: true,
      reportSha256: preflightReport.preflightReportSha256,
      checkedAt: preflightReport.checkedAt,
      collisionReview: preflightReport.collisionReview
    }
  });
  const index = await readJson(paths.applicationsIndex);
  if (index.applications.some((item) => item.candidateId === application.candidateId)) {
    throw new Error(`候选已存在，拒绝重复创建：${application.candidateId}`);
  }
  await assertFullAutoAuthority(paths, application);
  await saveApplication(paths, application);
  print({
    status: 'created',
    applicationId: application.applicationId,
    candidateId: application.candidateId,
    identityVersion: application.candidateIdentity.identityVersion,
    preflightReportSha256: application.preflight.reportSha256,
    state: application.state,
    mode: application.mode
  }, Boolean(options.json));
}

async function commandSnapshotAnswers(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const application = await loadApplication(paths, requireOption(options, 'application'));
  const identity = candidateIdentityFromRecord(application);
  const preflight = await maybeApplyCollisionReview(
    await evaluatePreflight(paths, identity, application),
    options
  );
  assertPreflightSafe(preflight);
  await assertFullAutoAuthority(paths, application);
  await persistPreflight(paths, preflight);
  const [answerDocument, questionSet, catalog] = await Promise.all([
    readJson(paths.answers),
    readJson(path.resolve(requireOption(options, 'questions-file'))),
    loadQuestionnaire(path.join(projectRoot, 'config', 'questionnaire.zh-CN.json'))
  ]);
  const snapshot = buildCandidateAnswerSnapshot({ application, answerDocument, questionSet, catalog });
  if (!snapshot.readyForStaging) {
    throw new Error(`candidate answer snapshot 尚有未解决问题：${snapshot.unresolved.map((item) => item.semanticKey).join(', ')}`);
  }
  const snapshotPath = await saveContentAddressedJson(
    paths.answerSnapshotsDir,
    application.applicationId,
    snapshot.answerSnapshotSha256,
    snapshot
  );
  const result = await transitionAndPersist(paths, application, 'ANSWER_SNAPSHOT_LOCKED', {
    candidateId: application.candidateId,
    candidateIdentitySha256: snapshot.candidateIdentitySha256,
    answerSnapshotSha: snapshot.answerSnapshotSha256,
    readyForStaging: true,
    preflightReportSha256: preflight.preflightReportSha256
  }, {
    idempotencyKey: options['idempotency-key'] ? String(options['idempotency-key']) : undefined
  });
  print({
    status: 'answer-snapshot-locked',
    applicationId: application.applicationId,
    stateVersion: result.application.stateVersion,
    answerSnapshotSha256: snapshot.answerSnapshotSha256,
    snapshotPath
  }, true);
}

async function commandLockArtifacts(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const application = await loadApplication(paths, requireOption(options, 'application'));
  if (!application.answerSnapshotSha) throw new Error('必须先运行 snapshot-answers');
  const identity = candidateIdentityFromRecord(application);
  const preflight = await maybeApplyCollisionReview(
    await evaluatePreflight(paths, identity, application),
    options
  );
  assertPreflightSafe(preflight);
  await assertFullAutoAuthority(paths, application);
  await persistPreflight(paths, preflight);
  const artifactsFile = path.resolve(requireOption(options, 'artifacts-file'));
  const artifactPlan = await readJson(artifactsFile);
  artifactPlan.artifacts = (artifactPlan.artifacts || []).map((item) => ({
    ...item,
    file: item.file ? path.resolve(path.dirname(artifactsFile), item.file) : item.file
  }));
  const answerSnapshot = await readJson(contentAddressedJsonPath(
    paths.answerSnapshotsDir,
    application.applicationId,
    application.answerSnapshotSha
  ));
  const manifest = await buildArtifactProvenanceManifest({
    application,
    answerSnapshot,
    artifactPlan,
    artifactSink: (digest, bytes) => saveArtifactBytes(paths.artifactBlobsDir, digest, bytes)
  });
  const manifestPath = await saveContentAddressedJson(
    paths.artifactManifestsDir,
    application.applicationId,
    manifest.artifactManifestSha256,
    manifest
  );
  const result = await transitionAndPersist(paths, application, 'ARTIFACT_PROVENANCE_LOCKED', {
    candidateId: application.candidateId,
    candidateIdentitySha256: manifest.candidateIdentitySha256,
    officialUrlSha256: manifest.officialUrlSha256,
    resumeVersionSha: manifest.resumeVersionSha256,
    answerSnapshotSha: manifest.answerSnapshotSha256,
    formSnapshotSha: manifest.formSnapshotSha256,
    artifactManifestSha: manifest.artifactManifestSha256,
    preflightReportSha256: preflight.preflightReportSha256
  }, {
    idempotencyKey: options['idempotency-key'] ? String(options['idempotency-key']) : undefined
  });
  print({
    status: 'artifact-provenance-locked',
    applicationId: application.applicationId,
    stateVersion: result.application.stateVersion,
    artifactManifestSha256: manifest.artifactManifestSha256,
    formSnapshotSha256: manifest.formSnapshotSha256,
    manifestPath
  }, true);
}

async function commandEvent(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const applicationId = requireOption(options, 'application');
  const current = await loadApplication(paths, applicationId);
  let payload = await readEventPayload(options);
  const eventType = requireOption(options, 'type');
  if (['ANSWER_SNAPSHOT_LOCKED', 'ARTIFACT_PROVENANCE_LOCKED'].includes(eventType)) {
    throw new Error('请使用 snapshot-answers 或 lock-artifacts 创建并核验实际内容，禁止手工注入 lock event');
  }
  if (['RESUME_APPROVED', 'SUBMIT_APPROVED'].includes(eventType)) throw new Error('审批必须使用 approve 并提供独立用户确认文件');
  if (['OFFICIAL_SUCCESS', 'OFFICIAL_SUCCESS_RECONCILE'].includes(eventType)) throw new Error('成功回执必须使用 record-submit-receipt');
  if (eventType === 'REOPEN_REVIEW') throw new Error('请使用 reopen-review');
  const preflightEvents = new Set([
    'SOURCE_VERIFIED',
    'ELIGIBILITY_PASSED',
    'RESUME_STARTED',
    'RESUME_READY',
    'ACCOUNT_READY',
    'FORM_STAGED',
    'SUBMIT_INTENT'
  ]);
  if (preflightEvents.has(eventType)) {
    const preflight = await evaluatePreflight(paths, candidateIdentityFromRecord(current), current);
    assertPreflightSafe(preflight);
    await assertFullAutoAuthority(paths, current, { submitCapacity: ['FORM_STAGED', 'SUBMIT_INTENT'].includes(eventType) });
    await persistPreflight(paths, preflight);
    payload = { ...payload, preflightReportSha256: preflight.preflightReportSha256 };
    if (current.mode === 'full-auto') payload.fullAutoReadinessPassed = true;
  }
  if (['FORM_STAGED', 'SUBMIT_INTENT'].includes(eventType)) {
    if (current.schemaVersion < 2) throw new Error('旧 schema 缺少当前表单证据，不能继续提交');
    await validateLockedArtifacts(paths, current);
  }
  if (eventType === 'RESUME_READY') {
    payload = { ...payload, resumeOptimization: await optimizationReleaseBinding(paths, current, payload) };
  }
  const expectedStateVersion = parseInteger(requireOption(options, 'expected-version'), 'expected-version');
  const event = {
    type: eventType,
    payload,
    idempotencyKey: options['idempotency-key'] ? String(options['idempotency-key']) : undefined,
    actor: options.actor ? String(options.actor) : 'codex'
  };
  const result = transition(current, event, { expectedStateVersion });
  await saveApplication(paths, result.application);
  await appendJsonLine(paths.receiptLedger, result.receipt);
  print({
    status: 'transitioned',
    applicationId,
    state: result.application.state,
    stateVersion: result.application.stateVersion,
    receipt: result.receipt
  }, Boolean(options.json));
}

async function commandManifest(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const application = await loadApplication(paths, requireOption(options, 'application'));
  const gate = options.gate === undefined ? 'submit' : requireOption(options, 'gate');
  if (!['resume', 'submit'].includes(gate)) throw new Error('--gate 必须是 resume 或 submit');
  if (application.schemaVersion < 2) throw new Error('旧 schema 缺少当前审批证据');
  const expiresInMinutes = options['expires-minutes'] === undefined ? 30 : parseInteger(requireOption(options, 'expires-minutes'), 'expires-minutes');
  if (gate === 'submit') await validateLockedArtifacts(paths, application);
  const manifest = gate === 'resume' ? buildResumeReviewManifest(application, { expiresInMinutes })
    : buildSubmitReviewManifest(application, {
      finalButtonLabel: options['button-label'] === undefined ? undefined : requireOption(options, 'button-label'),
      expiresInMinutes
    });
  print(manifest, true);
}

async function commandAdvanceReview(stateDir, options, command) {
  const paths = await ensureInitialized(stateDir);
  const application = await loadApplication(paths, requireOption(options, 'application'));
  if (application.schemaVersion < 2) throw new Error('旧 schema 缺少当前审批证据');
  const preflight = await evaluatePreflight(paths, candidateIdentityFromRecord(application), application);
  assertPreflightSafe(preflight);
  let type = 'REOPEN_REVIEW';
  let payload = { preflightReportSha256: preflight.preflightReportSha256 };
  let actor = 'codex';
  if (command === 'approve') {
    const [manifest, confirmation] = await Promise.all([
      readJson(path.resolve(requireOption(options, 'manifest-file'))),
      readJson(path.resolve(requireOption(options, 'confirmation-file')))
    ]);
    if (!['resume', 'submit'].includes(manifest?.gate) || application.mode !== 'semi-auto') {
      throw new Error('approve 只接受半自动 resume 或 submit 清单');
    }
    if (manifest.gate === 'submit') await validateLockedArtifacts(paths, application);
    type = manifest.gate === 'resume' ? 'RESUME_APPROVED' : 'SUBMIT_APPROVED';
    payload = { ...payload, manifest, confirmation };
    actor = 'user';
  } else if (parseInteger(requireOption(options, 'expected-version'), 'expected-version') !== application.stateVersion) {
    throw new Error('stale stateVersion');
  }
  await persistPreflight(paths, preflight);
  const result = await transitionAndPersist(paths, application, type, payload, { actor });
  print({ status: 'transitioned', applicationId: application.applicationId, state: result.application.state,
    stateVersion: result.application.stateVersion, receipt: result.receipt }, true);
}

async function commandSubmitReceipt(stateDir, options, command) {
  const paths = await ensureInitialized(stateDir);
  const application = await loadApplication(paths, requireOption(options, 'application'));
  if (command === 'submit-receipt-binding') {
    print({ schemaVersion: 1, ...submissionReceiptBinding(application), stateVersion: application.stateVersion }, true);
    return;
  }
  if (parseInteger(requireOption(options, 'expected-version'), 'expected-version') !== application.stateVersion) {
    throw new Error('stale stateVersion');
  }
  const receipt = await readJson(path.resolve(requireOption(options, 'receipt-file')));
  const type = application.state === 'unknown-submit-state-no-repeat' ? 'OFFICIAL_SUCCESS_RECONCILE' : 'OFFICIAL_SUCCESS';
  const result = await transitionAndPersist(paths, application, type, { receipt }, { actor: 'user' });
  print({ status: 'transitioned', applicationId: application.applicationId, state: result.application.state,
    stateVersion: result.application.stateVersion, officialReceiptSha256: result.application.officialReceipt.receiptSha256 }, true);
}

async function commandDoctor(stateDir, options) {
  const paths = await ensureInitialized(stateDir);
  const policy = await readJson(paths.policy);
  const findings = [];
  if (policy.simplify?.allowDomAutomation !== false || policy.simplify?.allowPrivateApi !== false || policy.simplify?.allowScraping !== false) {
    findings.push('Simplify 安全策略被放宽；此构建要求三项都为 false');
  }
  if (policy.telemetry !== false) findings.push('telemetry 应保持关闭，除非用户明确配置');
  const readiness = evaluateFullAutoReadiness(await loadReadinessInputs(paths));
  print({
    healthy: findings.length === 0,
    findings,
    mode: policy.mode,
    stateDirectory: paths.root,
    fullAutoReady: readiness.ready
  }, Boolean(options.json));
  if (findings.length) process.exitCode = 2;
}

async function main() {
  const { positionals, options } = parseArguments(process.argv.slice(2));
  const command = positionals[0] || 'help';
  const stateDir = path.resolve(options['state-dir'] ? String(options['state-dir']) : defaultStateDir);

  if (['help', '--help', '-h'].includes(command)) {
    print(helpText());
    return;
  }

  await withStateLock(stateDir, async () => {
  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      print(helpText());
      break;
    case 'init':
      await commandInit(stateDir, options);
      break;
    case 'questionnaire':
      await commandQuestionnaire(stateDir, options);
      break;
    case 'set-answer':
      await commandSetAnswer(stateDir, options);
      break;
    case 'status':
      await commandStatus(stateDir, options);
      break;
    case 'readiness':
      await commandReadiness(stateDir, options);
      break;
    case 'mode':
      await commandMode(stateDir, options);
      break;
    case 'preflight':
      await commandPreflight(stateDir, options);
      break;
    case 'new-application':
      await commandNewApplication(stateDir, options);
      break;
    case 'snapshot-answers':
      await commandSnapshotAnswers(stateDir, options);
      break;
    case 'lock-artifacts':
      await commandLockArtifacts(stateDir, options);
      break;
    case 'resume-optimize-start':
    case 'resume-optimize-step':
    case 'resume-optimize-status': {
      const paths = await ensureInitialized(stateDir);
      print(await runResumeCommand({
        command, paths, options,
        preflight: async (application) => {
          const report = await evaluatePreflight(paths, candidateIdentityFromRecord(application), application);
          assertPreflightSafe(report);
          await assertFullAutoAuthority(paths, application);
          await persistPreflight(paths, report);
        }
      }), true);
      break;
    }
    case 'event':
      await commandEvent(stateDir, options);
      break;
    case 'manifest':
      await commandManifest(stateDir, options);
      break;
    case 'approve':
    case 'reopen-review':
      await commandAdvanceReview(stateDir, options, command);
      break;
    case 'submit-receipt-binding':
    case 'record-submit-receipt':
      await commandSubmitReceipt(stateDir, options, command);
      break;
    case 'doctor':
      await commandDoctor(stateDir, options);
      break;
    default:
      throw new Error(`未知命令：${command}\n\n${helpText()}`);
  }
  });
}

main().catch((error) => {
  process.stderr.write(`错误：${error.message}\n`);
  process.exitCode = 1;
});
