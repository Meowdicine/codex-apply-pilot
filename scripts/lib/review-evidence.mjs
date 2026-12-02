import { hashCanonical, hashDocument, sha256 } from './candidate-integrity.mjs';

const SHA256 = /^[a-f0-9]{64}$/;
export const MAX_REVIEW_MINUTES = 60;

function timestamp(value) {
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

export function reviewManifest(application, gate, expiresInMinutes, bindings = {}) {
  if (!Number.isInteger(expiresInMinutes) || expiresInMinutes <= 0 || expiresInMinutes > MAX_REVIEW_MINUTES) {
    throw new Error(`审批有效期必须是 1-${MAX_REVIEW_MINUTES} 分钟`);
  }
  const now = Date.now();
  const manifest = {
    schemaVersion: 1,
    gate,
    applicationId: application.applicationId,
    candidateId: application.candidateId,
    officialUrlHash: sha256(application.officialUrl),
    resumeVersionSha: application.resumeVersionSha,
    stateVersion: application.stateVersion,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + expiresInMinutes * 60_000).toISOString(),
    ...bindings
  };
  manifest.reviewSha256 = hashDocument(manifest, 'reviewSha256');
  return manifest;
}

export function validateReviewConfirmation(application, gate, manifest, confirmation, now = Date.now()) {
  if (manifest?.schemaVersion !== 1 || manifest.gate !== gate || manifest.applicationId !== application.applicationId
      || manifest.stateVersion !== application.stateVersion) {
    throw new Error('审批清单 gate、applicationId 或 stateVersion 已漂移');
  }
  const allowed = ['schemaVersion', 'gate', 'applicationId', 'candidateId', 'officialUrlHash', 'resumeVersionSha',
    'stateVersion', 'createdAt', 'expiresAt', 'reviewSha256'];
  if (gate === 'submit') allowed.push('answerSnapshotSha', 'artifactManifestSha', 'formSnapshotSha', 'finalButtonLabel');
  if (Object.keys(manifest).some((key) => !allowed.includes(key))) throw new Error('审批清单含未知字段');
  if (manifest.candidateId !== application.candidateId || manifest.officialUrlHash !== sha256(application.officialUrl)
      || manifest.resumeVersionSha !== application.resumeVersionSha) {
    throw new Error('审批清单 candidate、officialUrl 或 resumeVersionSha 已漂移');
  }
  const created = timestamp(manifest.createdAt);
  const expires = timestamp(manifest.expiresAt);
  if (!Number.isFinite(created) || !Number.isFinite(expires) || created > now || expires <= now
      || expires <= created || expires - created > MAX_REVIEW_MINUTES * 60_000) {
    throw new Error('审批清单已过期或有效期无效');
  }
  const confirmed = timestamp(confirmation?.confirmedAt);
  if (confirmation?.schemaVersion !== 1 || confirmation.decision !== 'approve' || confirmation.confirmedBy !== 'user'
      || !Number.isFinite(confirmed) || confirmed < created || confirmed > now
      || manifest.reviewSha256 !== hashDocument(manifest, 'reviewSha256')
      || confirmation.reviewSha256 !== manifest.reviewSha256) {
    throw new Error('必须提供匹配当前清单 hash 的独立用户确认');
  }
  return {
    schemaVersion: 1, decision: 'approve', confirmedBy: 'user',
    confirmedAt: new Date(confirmed).toISOString(), reviewSha256: manifest.reviewSha256
  };
}

export function submissionReceiptBinding(application) {
  if (application.submitAttemptCount !== 1 || !application.submitIntent
      || !Number.isFinite(timestamp(application.submitIntent.writtenAt))
      || typeof application.submitIntent.idempotencyKey !== 'string' || !application.submitIntent.idempotencyKey) {
    throw new Error('官方成功回执必须绑定已经持久化的 submit intent');
  }
  return {
    applicationId: application.applicationId,
    candidateId: application.candidateId,
    officialUrlSha256: sha256(application.officialUrl),
    submitIntentSha256: hashCanonical(application.submitIntent)
  };
}

export function validateSubmissionReceipt(application, receipt, now = Date.now()) {
  const binding = submissionReceiptBinding(application);
  const observed = timestamp(receipt?.observedAt);
  const sourceHost = receipt?.sourceHost;
  if (receipt?.schemaVersion !== 1 || receipt.verifiedBy !== 'user'
      || !['portal-confirmation', 'official-email'].includes(receipt.kind)
      || typeof sourceHost !== 'string' || !/^[a-z0-9]+(?:[-.][a-z0-9]+)*\.[a-z0-9]+$/.test(sourceHost)
      || (receipt.kind === 'portal-confirmation' && sourceHost !== new URL(application.officialUrl).hostname)
      || !Number.isFinite(observed) || observed < timestamp(application.submitIntent.writtenAt) || observed > now
      || typeof receipt.evidenceSha256 !== 'string' || !SHA256.test(receipt.evidenceSha256)
      || Object.entries(binding).some(([key, value]) => receipt[key] !== value)) {
    throw new Error('官方成功回执缺失，或候选、intent、来源、证据 hash、时间不匹配');
  }
  const minimal = {
    schemaVersion: 1, ...binding, kind: receipt.kind, sourceHost, verifiedBy: 'user',
    observedAt: new Date(observed).toISOString(), evidenceSha256: receipt.evidenceSha256
  };
  return { ...minimal, receiptSha256: hashCanonical(minimal) };
}
