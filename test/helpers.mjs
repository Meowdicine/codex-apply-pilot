import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildResumeReviewManifest, hashCanonical, sha256, transition } from '../scripts/lib/state.mjs';

export const SHA_A = 'a'.repeat(64);
export const SHA_B = 'b'.repeat(64);
export const SHA_C = 'c'.repeat(64);
export const SHA_D = 'd'.repeat(64);

export function confirmReview(manifest) {
  return { schemaVersion: 1, decision: 'approve', confirmedBy: 'user',
    confirmedAt: new Date().toISOString(), reviewSha256: manifest.reviewSha256 };
}

export async function approveViaCli(invoke, directory, id, gate) {
  const generated = await invoke(directory, 'manifest', '--application', id, '--gate', gate);
  if (!generated.ok) return generated;
  const reviewPath = path.join(directory, 'review.json');
  const confirmationPath = path.join(directory, 'confirmation.json');
  await writeFile(reviewPath, JSON.stringify(generated.value));
  await writeFile(confirmationPath, JSON.stringify(confirmReview(generated.value)));
  return invoke(directory, 'approve', '--application', id, '--manifest-file', reviewPath,
    '--confirmation-file', confirmationPath);
}

export function structuredForm(snapshot, resumeSha) {
  return {
    schemaVersion: 1, applicationId: snapshot.applicationId, candidateId: snapshot.candidateId,
    answerSnapshotSha256: snapshot.answerSnapshotSha256,
    fields: snapshot.questions.filter((question) => question.answer).map((question) => ({
      semanticKey: question.semanticKey, promptSha256: question.promptSha256, portalQuestionId: question.portalQuestionId,
      valueSha256: question.answer.valueSha256
    })),
    attachments: [{ kind: 'resume', logicalName: 'resume.pdf', contentSha256: resumeSha }]
  };
}

export function applyEvent(application, type, payload = {}, extra = {}) {
  return transition(
    application,
    {
      type,
      payload,
      actor: extra.actor || 'codex',
      idempotencyKey: extra.idempotencyKey
    },
    { expectedStateVersion: application.stateVersion }
  ).application;
}

export function advanceToResumeReview(application) {
  let current = application;
  current = applyEvent(current, 'SOURCE_VERIFIED', { officialUrl: current.officialUrl });
  current = applyEvent(current, 'ELIGIBILITY_PASSED', { verified: true });
  current = applyEvent(current, 'RESUME_STARTED');
  return applyEvent(current, 'RESUME_READY', { resumeVersionSha: SHA_A });
}

export function advanceSemiAutoToSubmitReview(application) {
  let current = advanceToResumeReview(application);
  const manifest = buildResumeReviewManifest(current);
  current = applyEvent(current, 'RESUME_APPROVED', { manifest, confirmation: confirmReview(manifest) }, { actor: 'user' });
  current = applyEvent(current, 'ACCOUNT_READY', { userConfirmed: true }, { actor: 'user' });
  current = applyEvent(current, 'ANSWER_SNAPSHOT_LOCKED', {
    candidateId: current.candidateId,
    candidateIdentitySha256: hashCanonical(current.candidateIdentity),
    answerSnapshotSha: SHA_C,
    readyForStaging: true
  });
  current = applyEvent(current, 'ARTIFACT_PROVENANCE_LOCKED', {
    candidateId: current.candidateId,
    candidateIdentitySha256: hashCanonical(current.candidateIdentity),
    officialUrlSha256: sha256(current.officialUrl),
    resumeVersionSha: current.resumeVersionSha,
    answerSnapshotSha: current.answerSnapshotSha,
    formSnapshotSha: SHA_B,
    artifactManifestSha: SHA_D
  });
  return applyEvent(current, 'FORM_STAGED', { formSnapshotSha: SHA_B });
}

export function advanceFullAutoToSubmitAuthorized(application) {
  let current = application;
  current = applyEvent(current, 'SOURCE_VERIFIED', { officialUrl: current.officialUrl });
  current = applyEvent(current, 'ELIGIBILITY_PASSED', { verified: true });
  current = applyEvent(current, 'RESUME_STARTED');
  current = applyEvent(current, 'RESUME_READY', {
    resumeVersionSha: SHA_A,
    fullAutoReadinessPassed: true
  });
  current = applyEvent(current, 'ACCOUNT_READY');
  current = applyEvent(current, 'ANSWER_SNAPSHOT_LOCKED', {
    candidateId: current.candidateId,
    candidateIdentitySha256: hashCanonical(current.candidateIdentity),
    answerSnapshotSha: SHA_C,
    readyForStaging: true
  });
  current = applyEvent(current, 'ARTIFACT_PROVENANCE_LOCKED', {
    candidateId: current.candidateId,
    candidateIdentitySha256: hashCanonical(current.candidateIdentity),
    officialUrlSha256: sha256(current.officialUrl),
    resumeVersionSha: current.resumeVersionSha,
    answerSnapshotSha: current.answerSnapshotSha,
    formSnapshotSha: SHA_B,
    artifactManifestSha: SHA_D
  });
  return applyEvent(current, 'FORM_STAGED', { formSnapshotSha: SHA_B });
}
