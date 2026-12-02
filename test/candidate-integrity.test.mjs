import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  applyCollisionReview,
  assertStructuredFormSnapshot,
  buildArtifactProvenanceManifest,
  buildCandidateAnswerSnapshot,
  createCandidateIdentity,
  createCandidateIdV2,
  hashCanonical,
  hashDocument,
  runTerminalFirstPreflight,
  sha256Buffer
} from '../scripts/lib/candidate-integrity.mjs';
import { createApplication } from '../scripts/lib/state.mjs';
import { structuredForm } from './helpers.mjs';

const NOW = '2026-01-15T00:00:00.000Z';
const PREFLIGHT = {
  decision: 'proceed',
  safeToProceed: true,
  reportSha256: 'e'.repeat(64),
  checkedAt: NOW
};

function identity(overrides = {}) {
  return createCandidateIdentity({
    company: 'Example Systems',
    role: 'Platform Intern',
    location: 'Example City',
    officialUrl: 'https://jobs.example.test/openings/123?utm_source=demo&team=cloud',
    employerJobId: ' req-123 ',
    companyAliases: ['Example Systems Inc.'],
    roleAliases: ['Cloud Platform Internship'],
    ...overrides
  });
}

function application() {
  return createApplication({
    company: 'Example Systems',
    role: 'Platform Intern',
    location: 'Example City',
    officialUrl: 'https://jobs.example.test/openings/123?team=cloud',
    employerJobId: 'REQ-123',
    portalFamily: 'example',
    preflight: PREFLIGHT
  });
}

function candidateSnapshot(candidate) {
  return buildCandidateAnswerSnapshot({
    application: candidate,
    answerDocument: { schemaVersion: 1, answers: [] },
    questionSet: {
      reviewedBy: 'user',
      reviewedAt: NOW,
      questions: [{
        prompt: 'Which technical area interests you?',
        semanticKey: 'preferences.technical-area',
        decision: 'candidate-confirmed',
        value: 'platform'
      }]
    },
    createdAt: NOW
  });
}

test('supplied candidate identities cannot forge hashes or contradict application facts', () => {
  const baseline = application();
  for (const mutate of [
    (value) => { value.candidateId = 'f'.repeat(64); },
    (value) => { value.matchKeys.officialUrl = 'f'.repeat(64); },
    (value) => { value.labels.role.canonical = 'Different role'; }
  ]) {
    const supplied = structuredClone(baseline.candidateIdentity);
    mutate(supplied);
    assert.throws(() => createApplication({
      ...baseline,
      candidateIdentity: supplied
    }), /identity/);
  }
});

test('loaded answer snapshots reject tampering and foreign application bindings', async () => {
  const candidate = application();
  const snapshot = candidateSnapshot(candidate);
  candidate.answerSnapshotSha = snapshot.answerSnapshotSha256;
  const tampered = structuredClone(snapshot);
  tampered.questions[0].prompt = 'Changed question';
  await assert.rejects(() => buildArtifactProvenanceManifest({
    application: candidate, answerSnapshot: tampered, artifactPlan: { artifacts: [] }, createdAt: NOW
  }), /snapshot.*hash/);
  const foreign = structuredClone(snapshot);
  foreign.applicationId = 'DEMO-FOREIGN-APPLICATION';
  foreign.answerSnapshotSha256 = hashDocument(foreign, 'answerSnapshotSha256');
  await assert.rejects(() => buildArtifactProvenanceManifest({
    application: { ...candidate, answerSnapshotSha: foreign.answerSnapshotSha256 },
    answerSnapshot: foreign, artifactPlan: { artifacts: [] }, createdAt: NOW
  }), /snapshot.*applicationId/);
});

test('candidate identity is stable across tracking parameters, aliases, and requisition formatting', () => {
  const left = identity();
  const right = identity({
    officialUrl: 'https://JOBS.EXAMPLE.TEST/openings/123/?team=cloud&utm_campaign=x',
    employerJobId: 'REQ-123',
    companyAliases: [],
    roleAliases: []
  });
  assert.equal(left.candidateId, right.candidateId);
  assert.equal(left.matchKeys.officialRequisition, null);
  assert.equal(left.matchKeys.officialUrl, right.matchKeys.officialUrl);
  assert.ok(left.labels.company.normalizedAliases.includes('example systems inc'));
  assert.equal(left.candidateId, identity({ officialUrl: 'https://jobs.example.test./openings/123?team=cloud' }).candidateId);
});

test('v3 scopes shared platform requisitions to the verified employer and retains legacy no-repeat', () => {
  const left = identity({ employerKey: 'Example-A', officialUrl: 'https://jobs.example.test/a/openings/123' });
  const same = identity({ employerKey: 'example-a', officialUrl: 'https://jobs.example.test/a/jobs/123' });
  const right = identity({ employerKey: 'example-b', company: 'Example Services',
    companyAliases: [], officialUrl: 'https://jobs.example.test/b/openings/123' });
  assert.equal(left.candidateId, same.candidateId);
  assert.notEqual(left.candidateId, right.candidateId);
  const prior = createApplication({ company: left.labels.company.canonical, role: left.labels.role.canonical,
    location: left.labels.location.canonical, officialUrl: left.official.normalizedUrl,
    employerJobId: left.official.requisitionId, employerKey: left.official.employerKey });
  Object.assign(prior, { state: 'submitted-verified', terminal: true, submitAttemptCount: 1 });
  const preflight = (value, applicationIndex = [prior], receipts = []) => runTerminalFirstPreflight({
    identity: value, applicationIndex, receipts, checkedAt: NOW
  });
  assert.equal(preflight(same).decision, 'stop-no-repeat');
  assert.equal(preflight(right).decision, 'proceed');
  assert.equal(preflight(identity({ officialUrl: left.official.normalizedUrl })).decision, 'stop-no-repeat');
  assert.equal(preflight(same, [], [{ candidateId: prior.candidateId, eventType: 'SUBMIT_INTENT' }]).decision, 'stop-no-repeat');
  const legacy = identity({ identityVersion: 2 });
  const oldRecord = createApplication({ company: legacy.labels.company.canonical, role: legacy.labels.role.canonical,
    location: legacy.labels.location.canonical, officialUrl: legacy.official.normalizedUrl,
    employerJobId: legacy.official.requisitionId, candidateIdentity: legacy });
  Object.assign(oldRecord, { state: 'submitted-verified', terminal: true, submitAttemptCount: 1 });
  assert.equal(preflight(same, [oldRecord]).decision, 'stop-no-repeat');
  const legacyKey = createCandidateIdV2({
    officialUrl: same.official.normalizedUrl, employerJobId: same.official.requisitionId
  });
  const oldReceipt = { candidateId: legacyKey, eventType: 'SUBMIT_INTENT' };
  assert.equal(preflight(same, [], [oldReceipt]).decision, 'stop-no-repeat');
  const receipt = { candidateId: left.candidateId, legacyRequisitionMatchSha256: legacyKey, eventType: 'SUBMIT_INTENT' };
  assert.equal(preflight(identity({ officialUrl: 'https://jobs.example.test/demo/unknown-scope' }), [], [receipt]).decision, 'stop-no-repeat');
});

test('terminal-first preflight blocks receipt evidence and cannot collision-review it away', () => {
  const candidate = identity();
  const report = runTerminalFirstPreflight({
    identity: candidate,
    applicationIndex: { applications: [] },
    receipts: [{
      eventId: 'synthetic-event',
      applicationId: 'synthetic-application',
      candidateId: candidate.candidateId,
      eventType: 'SUBMIT_INTENT',
      resultingState: 'submitting'
    }],
    checkedAt: NOW
  });
  assert.equal(report.decision, 'stop-no-repeat');
  assert.equal(report.safeToProceed, false);
  assert.throws(() => applyCollisionReview(report, {}), /不能覆盖 terminal\/no-repeat/);
});

test('context collision requires a report-bound direct user review', () => {
  const candidate = identity({ employerJobId: 'REQ-NEW', officialUrl: 'https://jobs.example.test/openings/new' });
  const existingIdentity = identity({ employerJobId: 'REQ-OLD', officialUrl: 'https://jobs.example.test/openings/old' });
  const report = runTerminalFirstPreflight({
    identity: candidate,
    applicationIndex: {
      applications: [{
        applicationId: 'existing-application',
        candidateId: existingIdentity.candidateId,
        candidateIdentity: existingIdentity,
        company: 'Example Systems',
        role: 'Platform Intern',
        location: 'Example City',
        officialUrl: existingIdentity.official.normalizedUrl,
        state: 'eligible',
        terminal: false,
        submitAttemptCount: 0
      }]
    },
    checkedAt: NOW
  });
  assert.equal(report.decision, 'review-collision');
  const reviewed = applyCollisionReview(report, {
    preflightReportSha256: report.preflightReportSha256,
    candidateId: report.candidateId,
    reviewedBy: 'user',
    reviewedAt: NOW,
    decision: 'distinct-candidate',
    reason: 'Official requisition IDs are different.'
  });
  assert.equal(reviewed.decision, 'proceed-reviewed-collision');
  assert.equal(reviewed.safeToProceed, true);
  const refreshed = runTerminalFirstPreflight({
    identity: candidate,
    applicationIndex: {
      applications: [{
        applicationId: 'existing-application', candidateId: existingIdentity.candidateId,
        candidateIdentity: existingIdentity, company: 'Example Systems', role: 'Platform Intern',
        location: 'Example City', officialUrl: existingIdentity.official.normalizedUrl,
        state: 'eligible', terminal: false, submitAttemptCount: 0
      }]
    },
    checkedAt: '2026-01-15T00:01:00.000Z'
  });
  assert.equal(applyCollisionReview(refreshed, {
    ...reviewed.collisionReview, candidateId: candidate.candidateId
  }).safeToProceed, true);
});

test('answer snapshot preserves exact prompt and hashes protected values', () => {
  const candidate = application();
  const snapshot = buildCandidateAnswerSnapshot({
    application: candidate,
    answerDocument: {
      schemaVersion: 1,
      answers: [{
        questionId: 'legal.sponsorship-required',
        questionRevision: 2,
        answerScope: 'profile',
        value: 'no',
        source: 'user-explicit',
        sensitivity: 'legal-material',
        automationPolicy: 'ask-until-verified',
        verifiedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-02-01T00:00:00.000Z'
      }]
    },
    questionSet: {
      reviewedBy: 'user',
      reviewedAt: NOW,
      questions: [{
        portalQuestionId: 'demo-q1',
        prompt: 'Will you now or in the future require sponsorship?',
        semanticKey: 'legal.sponsorship.required',
        answerQuestionId: 'legal.sponsorship-required',
        answerQuestionRevision: 2,
        decision: 'use-stored-answer'
      }]
    },
    createdAt: NOW
  });
  assert.equal(snapshot.readyForStaging, true);
  assert.equal(snapshot.questions[0].prompt, 'Will you now or in the future require sponsorship?');
  assert.equal(snapshot.questions[0].answer.storage, 'hash-only');
  assert.equal(Object.hasOwn(snapshot.questions[0].answer, 'value'), false);
  assert.equal(snapshot.questions[0].answer.questionRevision, 2);
});

test('artifact provenance hashes actual files and binds resume, form, answers, and candidate', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'apply-pilot-provenance-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const resumePath = path.join(directory, 'resume.pdf');
  const formPath = path.join(directory, 'form.json');
  const resumeBytes = Buffer.from('synthetic resume artifact');
  const candidate = application();
  candidate.resumeVersionSha = sha256Buffer(resumeBytes);
  const answerSnapshot = candidateSnapshot(candidate);
  candidate.answerSnapshotSha = answerSnapshot.answerSnapshotSha256;
  const form = structuredForm(answerSnapshot, candidate.resumeVersionSha);
  form.attachments[0].logicalName = 'candidate-resume.pdf';
  const formBytes = Buffer.from(JSON.stringify(form));
  await Promise.all([
    writeFile(resumePath, resumeBytes),
    writeFile(formPath, formBytes)
  ]);
  const manifest = await buildArtifactProvenanceManifest({
    application: candidate,
    answerSnapshot,
    artifactPlan: {
      artifacts: [
        {
          kind: 'resume',
          logicalName: 'candidate-resume.pdf',
          mediaType: 'application/pdf',
          file: resumePath,
          sourceType: 'candidate-generated',
          sourceArtifactSha256: 'b'.repeat(64),
          sourceId: 'software-baseline-v1'
        },
        {
          kind: 'form-snapshot',
          logicalName: 'form-snapshot.json',
          mediaType: 'application/json',
          file: formPath,
          sourceType: 'portal-form'
        }
      ]
    },
    createdAt: NOW
  });
  assert.equal(manifest.resumeVersionSha256, sha256Buffer(resumeBytes));
  assert.equal(manifest.formSnapshotSha256, sha256Buffer(formBytes));
  assert.equal(manifest.answerSnapshotSha256, candidate.answerSnapshotSha);
  assert.equal(manifest.candidateId, candidate.candidateId);
  assert.equal(manifest.artifacts.find((item) => item.kind === 'resume').byteLength, resumeBytes.byteLength);
  for (const mutate of [
    (entry) => { entry.fields[0].valueSha256 = 'f'.repeat(64); },
    (entry) => { entry.fields.push(entry.fields[0]); },
    (entry) => { entry.fields[0].value = 'unnecessary plaintext'; },
    (entry) => { entry.fields[0].promptSha256 = 'f'.repeat(64); },
    (entry) => { entry.attachments = []; },
    (entry) => { entry.attachments[0].contentSha256 = 'f'.repeat(64); },
    (entry) => { entry.answerSnapshotSha256 = 'f'.repeat(64); }
  ]) {
    const changed = structuredClone(form);
    mutate(changed);
    assert.throws(() => assertStructuredFormSnapshot(Buffer.from(JSON.stringify(changed)),
      candidate, answerSnapshot, manifest.artifacts), /form-snapshot/);
  }
});

test('stored answer snapshots reject empty, never-store, and inferred legal answers', () => {
  for (const change of [{ value: '' }, { value: null }, { automationPolicy: 'never-store' },
    { sensitivity: 'legal-material', source: 'approved-resume' }]) {
    assert.throws(() => buildCandidateAnswerSnapshot({
      application: application(), createdAt: NOW,
      answerDocument: { schemaVersion: 1, answers: [{
        questionId: 'demo.answer', questionRevision: 1, answerScope: 'profile', value: 'yes',
        source: 'user-explicit', sensitivity: 'ordinary', automationPolicy: 'auto-fill', verifiedAt: NOW,
        ...change
      }] },
      questionSet: { reviewedBy: 'user', reviewedAt: NOW, questions: [{
        prompt: 'Demo question?', semanticKey: 'demo.answer', decision: 'use-stored-answer',
        answerQuestionId: 'demo.answer', answerQuestionRevision: 1
      }] }
    }), JSON.stringify(change));
  }
});
