// Machine check for the saved P3.1 report. Pure read-only; exits 0 only if all assertions pass.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const report = JSON.parse(fs.readFileSync(path.join(HERE, 'report.json'), 'utf8'));
assert.equal(report.allPassed, true);
assert.equal(report.runtime.dshInstalledVersion, '0.3.0-rc.4');
assert.equal(report.summary.total, 13);
assert.equal(report.summary.passed, 13);
assert.equal(report.summary.failed, 0);
assert.equal(report.summary.runtimeDirectoryDeleted, true);
assert.equal(report.syntheticCanaryScan.pass, true);
assert.equal(report.reportSelfScan.pass, true);
assert.equal(report.isolation.productionDatabaseOpened, false);
assert.equal(report.isolation.realProviderImportedOrCalled, false);
assert.equal(report.isolation.networkUsed, false);
assert.equal(report.isolation.dshHomeEntriesObservedBeforeCleanup.length, 0);
assert.equal(report.migrationSnapshot.actualControlSchemaVersion >= 33, true);
assert.deepEqual(
  report.migrationSnapshot.requiredMigrationsApplied.map((row) => row.version),
  [30, 32, 33],
);

const expected = [
  'owner-confirm-normal',
  'auto-allowed-normal',
  'approval-denied',
  'approval-timeout',
  'approval-cancel-mid-flight',
  'cancel-hung-stream',
  'budget-exhausted-second-call',
  'policy-denied-before-approval',
  'tools-restrict-hidden-decoys',
  'allowed-tool-rejects-injected-capability-args',
  'gateway-negative-gates',
  'grant-vault-single-use-binding-expiry',
  'canary-and-log-scan',
];
for (const name of expected) {
  const entry = report.results.find((item) => item.name === name);
  assert.ok(entry, `missing scenario ${name}`);
  assert.equal(entry.status, 'PASS', `scenario not PASS: ${name}`);
}
const evidence = (name) => report.results.find((item) => item.name === name).evidence;

const owner = evidence('owner-confirm-normal');
assert.equal(owner.fakeLlmCalls, 2);
assert.equal(owner.handlerCalls, 1);
assert.equal(owner.readerCalls, 1);
assert.equal(owner.beforeOwnerDecision.pendingApprovals, 1);
assert.equal(owner.beforeOwnerDecision.gatewayAuditRows, 0);
assert.equal(owner.beforeOwnerDecision.systemStatusReaderCalls, 0);
assert.deepEqual(owner.auditRows.map((row) => [row.outcome, row.reasonCode]), [
  ['started', 'OWNER_CONFIRMED'],
  ['executed', 'OWNER_CONFIRMED'],
]);
assert.equal(owner.auditRows[0].attemptId, owner.auditRows[1].attemptId);
assert.equal(owner.auditRows[1].hasResultDigest, true);
assert.equal(owner.grant.issued.singleUse, true);
assert.equal(owner.grant.issued.callId, 'call-p31-owner-normal-1');
assert.equal(owner.grant.issued.capabilityId, owner.capabilityId);
assert.deepEqual(owner.fakeLlmReceivedToolResult.output, {
  service: 'superfish',
  companion: 'online',
  readOnly: true,
});
assert.equal(owner.fakeLlmReceivedToolResult.executedVia, 'owner_confirmed');
assert.deepEqual(owner.replay, {
  toolResultIsError: true,
  toolResultText: 'Error: CALL_ID_REPLAYED',
  handlerCallsAfterReplay: 1,
  gatewayAuditRowsAfterReplay: 2,
  ownerRequestsAfterReplay: 1,
});

const auto = evidence('auto-allowed-normal');
assert.equal(auto.fakeLlmCalls, 2);
assert.equal(auto.handlerCalls, 1);
assert.equal(auto.ownerRequests, 0);
assert.equal(auto.grantsIssued, 0);
assert.deepEqual(auto.auditRows.map((row) => [row.outcome, row.reasonCode]), [
  ['started', 'AUTO_ALLOWED'],
  ['executed', 'AUTO_ALLOWED'],
]);
assert.equal(auto.fakeLlmReceivedToolResult.executedVia, 'auto_allowed');

for (const name of ['approval-denied', 'approval-timeout', 'approval-cancel-mid-flight', 'cancel-hung-stream']) {
  const item = evidence(name);
  assert.equal(item.handlerCalls, 0, `${name} handler`);
  assert.equal(item.readerCalls ?? 0, 0, `${name} reader`);
  assert.equal(item.gatewayAttempts ?? 0, 0, `${name} gateway attempts`);
  assert.deepEqual(item.gatewayAuditRows ?? [], [], `${name} gateway audit`);
  assert.equal(item.grantsIssued ?? 0, 0, `${name} grants`);
  const expectedCalls = (name === 'approval-cancel-mid-flight' || name === 'cancel-hung-stream') ? 1 : 2;
  assert.equal(item.fakeLlmCalls ?? item.adapterCallCount, expectedCalls, `${name} model calls`);
}
assert.equal(evidence('approval-denied').dshApprovalOutcome, 'rejected');
assert.equal(evidence('approval-timeout').dshApprovalOutcome, 'cancelled');
assert.equal(evidence('approval-timeout').timedOut, true);
assert.equal(evidence('approval-cancel-mid-flight').dshApprovalOutcome, 'cancelled');

const budget = evidence('budget-exhausted-second-call');
assert.equal(budget.fakeLlmCalls, 3);
assert.equal(budget.handlerCalls, 2);
assert.equal(budget.readerCalls, 1);
assert.equal(budget.budgetUsed, 1);
assert.deepEqual(budget.auditRows.map((row) => [row.outcome, row.reasonCode]), [
  ['started', 'OWNER_CONFIRMED'],
  ['executed', 'OWNER_CONFIRMED'],
  ['budget_exceeded', 'BUDGET_EXCEEDED'],
]);
assert.equal(budget.gatewayResults[1].code, 'CAPABILITY_BUDGET_EXCEEDED');
assert.equal(budget.secondToolResultIsError, true);
assert.match(budget.secondToolResultText, /CAPABILITY_BUDGET_EXCEEDED/);

const denied = evidence('policy-denied-before-approval');
assert.equal(denied.handlerCalls, 0);
assert.equal(denied.ownerRequests, 0);
assert.deepEqual(denied.gatewayAuditRows, []);
assert.match(denied.toolResultText, /CAPABILITY_POLICY_DENIED:DISABLED/);

const restricted = evidence('tools-restrict-hidden-decoys');
assert.deepEqual(restricted.restrictedVisibleTools, ['superfish_system_status']);
assert.deepEqual(restricted.firstRequestToolNames, ['superfish_system_status']);
assert.deepEqual(restricted.secondRequestToolNames, ['superfish_system_status']);
assert.equal(restricted.toolResultCount, 3);
assert.equal(restricted.allowedToolHandlerCalls, 0);
assert.deepEqual(restricted.decoyHandlerCalls, {});
assert.equal(restricted.gatewayAttempts, 0);
assert.deepEqual(restricted.gatewayAuditRows, []);
assert.equal(restricted.toolResults.every((row) => row.isError && /TOOL_NOT_ALLOWED/.test(row.text)), true);

const injected = evidence('allowed-tool-rejects-injected-capability-args');
assert.equal(injected.handlerCalls, 0);
assert.equal(injected.ownerRequests, 0);
assert.equal(injected.gatewayAttempts, 0);
assert.equal(injected.grantsIssued, 0);
assert.equal(injected.preExecuteDenials[0].reason, 'UNEXPECTED_TOOL_ARGUMENTS');

const negative = evidence('gateway-negative-gates');
assert.equal(negative.autoEntrypoint.outcome, 'approval_required');
assert.equal(negative.autoEntrypoint.auditRows[0].reasonCode, 'OWNER_CONFIRM_REQUIRED');
assert.equal(negative.autoEntrypoint.handlerCalls, 0);
assert.equal(negative.invalidEvidence.every((item) => item.code === 'CAPABILITY_INVALID'), true);
assert.equal(negative.invalidEvidenceAuditRowsAdded, 0);
assert.equal(negative.wrongScope.code, 'CAPABILITY_DENIED');
assert.equal(negative.wrongScope.reasonCode, 'SCOPE_DENIED');
assert.equal(negative.scratchNegativeFixtures.write.resultCode, 'CAPABILITY_UNSUPPORTED');
assert.equal(negative.scratchNegativeFixtures.egress.resultCode, 'CAPABILITY_UNSUPPORTED');
assert.equal(negative.scratchNegativeFixtures.write.handlerCalls, 0);
assert.equal(negative.scratchNegativeFixtures.egress.handlerCalls, 0);
assert.equal(negative.allHandlersStillZero, true);

const vault = evidence('grant-vault-single-use-binding-expiry');
assert.equal(vault.issuedBinding.singleUse, true);
assert.equal(vault.checks.sameGrantReplay, 'GRANT_ALREADY_CONSUMED');
assert.equal(vault.checks.expiredGrant, 'GRANT_EXPIRED');
assert.equal(vault.checks.bindingMismatch, 'GRANT_BINDING_MISMATCH');

const canary = evidence('canary-and-log-scan');
assert.deepEqual(canary.canaryValueHits, []);
assert.deepEqual(canary.logCanaryHits, []);
assert.deepEqual(canary.logCredentialPatternHits, []);
assert.equal(canary.corpusSurfacesWithCredentialPatternHit, 0);

console.log(`verify-report: PASS (${report.summary.passed}/${report.summary.total} scenarios, allPassed=${report.allPassed})`);
