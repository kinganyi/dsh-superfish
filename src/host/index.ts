/**
 * SuperFish v2.3 DSH 0.3.0-alpha.1 Host Plugin Entrypoint (`lib/index.js`).
 *
 * Hard Cordis 4.x lifecycle contracts:
 *  - `apply(ctx, config)` MUST return `undefined` (void).
 *  - Narrow top-level `inject` (`agents`, `sessions`, `tools`, `userQuestions`) so headless
 *    hosts without `webServer` / `skills` / `actionCards` / `llm` never block startup;
 *    optional services mount progressively via `ctx.inject([...], ...)`.
 *  - `createToolsEngineProxy(engine)` physically isolates `EngineForTools` at runtime.
 *  - ALL teardown (routes, SessionRuntime, agent scope guards, outbox, SQLite connections, DirLock)
 *    is registered via `ctx.effect()`.
 *  - `applyForTest()` is exported separately for deterministic in-process tests.
 */
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { HomeService } from "../app/home-service.ts";
import {
  CompanionAttemptRuntimeError,
  companionAttemptHttpStatus,
} from "../app/companion-attempt-runtime.ts";
import { LibraryService } from "../app/library-service.ts";
import { LibraryStore } from "../storage/library-store.ts";
import { createProjectSecretCodec } from "./project-secret.ts";
import { captureLibraryMessage } from "../app/library-capture.ts";
import { CompanionError } from "../domain/companion.ts";
import { CompanionStore } from "../storage/companion-store.ts";
import { CompanionSelfStore } from "../storage/companion-self-store.ts";
import { CompanionActionCapabilityStore } from "../storage/companion-action-store.ts";
import { CompanionSelfService } from "../app/companion-self-service.ts";
import { CompanionCoreMemoryService } from "../app/companion-core-memory-service.ts";
import { CompanionAttemptStore } from "../storage/companion-attempt-store.ts";
import { CompanionCoreMemoryStore } from "../storage/companion-core-memory-store.ts";
import { CompanionThreadSummaryStore } from "../storage/companion-thread-summary-store.ts";
import { CompanionThreadSummaryService } from "../app/companion-thread-summary-service.ts";
import { CompanionSummaryCandidateStore } from "../storage/companion-summary-candidate-store.ts";
import { CompanionSummaryCandidateService } from "../app/companion-summary-candidate-service.ts";
import { createCompanionSummaryCandidateGenerator } from "../app/companion-summary-candidate-generator.ts";
import { CompanionSelfSuggestionStore } from "../storage/companion-self-suggestion-store.ts";
import { CompanionSelfSuggestionService } from "../app/companion-self-suggestion-service.ts";
import { createCompanionSelfSuggestionGenerator } from "../app/companion-self-suggestion-generator.ts";
import { CompanionSummaryAutoPolicyStore } from "../storage/companion-summary-auto-policy-store.ts";
import {
  COMPANION_SUMMARY_AUTO_DEFAULT_TIMEOUT_MS,
  CompanionSummaryAutoScheduler,
} from "../app/companion-summary-auto-scheduler.ts";
import { CompanionAutonomyStore } from "../storage/companion-autonomy-store.ts";
import { CompanionAutonomyPulseScheduler, COMPANION_AUTONOMY_POLL_INTERVAL_MS } from "../app/companion-autonomy-pulse-scheduler.ts";
import { CompanionAutonomyProposalInboxService } from "../app/companion-autonomy-proposal-inbox.ts";
import { createCompanionTastePlanner } from "../app/companion-autonomy-planner.ts";
import { CompanionForgetService } from "../app/companion-forget-service.ts";
import { CompanionForgetAuditStore } from "../storage/companion-forget-audit-store.ts";
import { CompanionModelCallAuditStore } from "../storage/companion-model-call-audit-store.ts";
import { CompanionProvenanceView } from "../app/companion-provenance-view.ts";
import { CompanionChangeLedgerService } from "../app/companion-change-ledger-service.ts";
import { CompanionCapabilityRegistryStore } from "../storage/companion-capability-registry-store.ts";
import { CompanionToolCapabilitiesService } from "../app/companion-tool-capabilities-service.ts";
import { CompanionCapabilityGateway } from "../app/companion-capability-gateway.ts";
import { BudgetReservationLedger } from "../app/capabilities/budget-reservation.ts";
import { CompanionCapabilityGrantStore } from "../storage/companion-capability-grant-store.ts";
import { CompanionCapabilityGrantRequestStore } from "../storage/companion-capability-grant-request-store.ts";
import { CompanionCapabilityGrantRequestService } from "../app/companion-capability-grant-request-service.ts";
import { createCompanionToolLoop, type CompanionToolLoop } from "../app/companion-tool-loop.ts";
import {
  createCompanionToolLoopRunner,
  type CompanionToolLoopRunner,
  type CompanionToolLoopRunnerAgentsLike,
  type CompanionToolLoopRunnerSessionControllerLike,
} from "./companion-tool-loop-runner.ts";
import { CompanionCapabilityInvocationStore } from "../storage/companion-capability-invocation-store.ts";
import { createCarrierAdminService } from "./carrier-admin.ts";
import { ToolCarrierProvisionService, loadToolCarrierProvisionConfig } from "./tool-carrier-provision.ts";
import {
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
  readCompanionBuiltinSystemStatus,
  registerCompanionBuiltinCapabilities,
} from "../app/companion-capability-builtin.ts";
import { createCompanionThreadSummaryGenerator } from "../app/companion-thread-summary-generator.ts";
import {
  CompanionTurnCancellationRegistry,
  CompanionTurnStreamBroker,
} from "../app/companion-stream-broker.ts";
import type { CompanionContextV2Options } from "../app/companion-context-adapter.ts";
import { AiTaskWorker } from "../app/ai-task-worker.ts";
import { AnalysisRunner } from "../app/analysis-runner.ts";
import { AnalysisAutoRunner } from "../app/analysis-auto-runner.ts";
import {
  createDefaultHostAdapters,
  extractDshLiveEvent,
  type DshEventLike,
  type DshSessionMetaLike,
  type DshSessionPersistenceLike,
  type DshSessionQueryLike,
  type DshToolCallMemo,
} from "../app/adapters/index.ts";
import { CorpusBackfillScheduler } from "../app/corpus-backfill-scheduler.ts";
import { CorpusTieringScheduler } from "../app/corpus-tiering-scheduler.ts";
import { createAgentLinkMirror } from "../app/adapters/agent-link-mirror.ts";
import { createAgentLinkHostAssembly, type AcpClientPoolLike } from "./agent-link-host.ts";
import { createWorkBuddyLocalPort } from "./adapters/agent-link-workbuddy-local.ts";
import { createZCodeLocalPort } from "./adapters/agent-link-zcode-local.ts";
import type { AgentLinkSelections } from "./agent-link-runtime.ts";
import type { LinkDiscovery } from "../shared/agent-link.ts";
import type { AgentLinkLocalConnectorsConfig } from "./adapters/agent-link-local-connectors.ts";
// Local import (the `export { … } from` block below only re-exports; it does not bind locally).
import { DEFAULT_CORPUS_TIERING_CONFIG } from "../domain/corpus-v3.ts";
import { CorpusIngestClient } from "../app/corpus-ingest-client.ts";
import { EffectsOutbox } from "../app/effects-outbox.ts";
import { createEngineAutoBrewingRunner } from "../app/evolution/auto-brewing.ts";
import { reconcilePendingRoomMessages } from "../app/outbox-reconcile.ts";
import { DelegationCoordinator } from "../app/delegation-coordinator.ts";
import { M1DelegationsStore } from "../storage/m1-delegations-store.ts";
import { createKrDeliveryVerifier, resolveKrArtifactMaxBytes } from "../app/kr-delivery-verifier.ts";
import { detectSubagentFromHostRecord, extractHostSessionId } from "../app/host-session-identity.ts";
import type {
  DshAgentDefaultModelLike,
  DshAgentsRuntimeLike,
  DshLlmRuntimeLike,
} from "../app/llm-runtime-helper.ts";
import { runWithoutInitiator } from "../app/llm-runtime-helper.ts";
import { SessionRuntime } from "../app/session-runtime.ts";
import { StationProvisioner } from "../app/station-provisioner.ts";
import { StationRelay } from "../app/station-relay.ts";
import { AvatarService } from "../app/avatar-service.ts";
import { AvatarRelay } from "../app/avatar-relay.ts";
import { AvatarRuntimeRunner } from "../app/avatar-runtime-runner.ts";
import { AvatarStationProvisioner } from "../app/avatar-provisioner.ts";
import { resolveAvatarStationAssets, type AvatarStationAssetProvider } from "../app/avatar-assets.ts";
import type { AvatarStationTransport } from "../app/avatar-transport.ts";
import {
  SteeringDispatcher,
  type DshAgentPresetsLike,
  type DshSessionControllerFullLike,
  type DshWorkspaceRegistryFullLike,
} from "../app/steering-dispatcher.ts";
import {
  formatToolSummaryText,
  type CorpusAdapterId,
  type CorpusSegmentInput,
} from "../domain/corpus-v3.ts";
import {
  createToolsEngineProxy,
  ENGINE_FOR_TOOLS_METHODS,
  SuperfishEngine,
  type EngineForPanel,
  type EngineForRuntime,
  type EngineForWorker,
} from "../domain/engine.ts";
import type { HostSessionArchiveHookResult } from "../domain/role-retirement.ts";
import { isRoleRetirementCloseReason } from "../domain/role-retirement.ts";
import { sampleSilentOutcomes } from "../domain/outcome-sampling.ts";
import { DirLockError } from "../storage/dir-lock.ts";
import { SqliteStorage, type MemoryAccessRetentionOptions } from "../storage/sqlite-storage.ts";
import type { SqlDatabase } from "../storage/sqlite-engine.ts";
import {
  ApprovalTicketStore,
  CapabilityExecutionPump,
  DEFAULT_STALE_RUNNING_MS,
  type CapabilityCommandHandlerExecutor,
} from "../storage/approval-ticket-store.ts";
import { installAgentScopeGuards } from "./agent-scope-guard.ts";
import { ChannelNotifier } from "./channel-notifier.ts";
import {
  ExternalExecutorRunner,
  type ExecutorCaptureRecord,
} from "./external-executor-runner.ts";
import { installL1ActionCards, installProposalReadyDispatch } from "./l1-action-cards.ts";
import { createOpenSshTransport } from "./station-ssh.ts";
import { createOpenSshAvatarTransport } from "./avatar-ssh.ts";
import { installSessionGuidance, installProjectRoleContext } from "./project-role-context.ts";
import { installQuestionWaterfall, type QuestionRouterController } from "./question-waterfall.ts";
import {
  installSharedMemoryContext,
  type SharedMemoryInjectionMode,
} from "./shared-memory-context.ts";
import { installSuperfishSkillsProvider } from "./skills-provider.ts";
import {
  DesktopChatError,
  DesktopPresenceExporter,
  admissionStateLookupFromEngine,
  filterStaleAdmissionAttention,
} from "./desktop-presence.ts";
import { loadCompanionV2Config } from "./companion-v2-config.ts";
import { CompanionToolLoopConfigService } from "./companion-tool-loop-config.ts";
import { CompanionRuntimeConfigService } from "./companion-runtime-config.ts";
import { createCompanionV2DesktopStreamCallbacks } from "./companion-v2-stream-adapter.ts";
import { DshSessionAlerts, createDshSessionAlertsPlugin } from "./dsh-session-alerts.ts";
import { SessionOpenTicketStore } from "./session-open-tickets.ts";
import { SessionAnswerTicketStore, sessionAnswerQuestionDigest } from "./session-answer-tickets.ts";
import { SessionAnswerGate } from "./session-answer-gate.ts";
import {
  mountOptionalService,
  readArchivedSessionSet,
  resolveDshHomeDir,
  safeService,
  type HostContextLike,
} from "./host-ctx.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  installPanelRoutes,
  type PanelRequestHandler,
} from "./panel-routes.ts";
import { createN1ExecutionObserver, createN1TurnObserver } from "./routes/n1-project-routes.ts";
import {
  createN1ExecutionDueTicker,
  createWave2ExecutionPorts,
  createWave2Sample3Ports,
} from "./adapters/wave2-production-ports.ts";
import { getCachedSampleV3Runtime } from "./routes/sample-v3-dispatch.ts";
import { createDirectoryGrants } from "../app/onboarding/ingest-directory.ts";
import { disposeOnboardingPhase1MemoryServices } from "./routes/onboarding-phase1-memory.ts";
import {
  FIRST_RUN_GATE_EXPLICIT_TRIGGERS,
  FirstRunGateError,
  allowFirstRunBackground,
  readFirstRunGatePending,
  type FirstRunGateRecord,
} from "../app/onboarding/first-run-gate/index.ts";
import { createFormalIngestPorts } from "../app/ingest-batch/formal-ports.ts";
import { createEvolutionPort, createGrowthSourcePorts } from "../app/one-self/growth.ts";
import { createGrowthSourceSelection } from "../app/one-self/growth-source-selection.ts";
import type { TrustedExecutionEvent } from "../app/orchestration/n1-execution-bridge.ts";
import { installSuperfishTools } from "./tool-registry.ts";
import { readPluginBuildInfo } from "./build-info.ts";
import { PRESET_DEMO_SETTING_KEY, seedPresetDemoOnFirstRun } from "../app/preset-demo/index.ts";

export { runEtlFromFrozen, type EtlOptions, type EtlReceipt } from "../storage/etl-from-frozen.ts";
export {
  VersionedFileStore,
  OptimisticLockError,
  PathSecurityError,
} from "../storage/versioned-file-store.ts";
export { openSqlite, backupSqlite } from "../storage/sqlite-engine.ts";
export {
  SuperfishEngine,
  createToolsEngineProxy,
  ENGINE_FOR_TOOLS_METHODS,
  type EngineForTools,
  type EngineForPanel,
  type EngineForRuntime,
  type EngineForWorker,
} from "../domain/engine.ts";
export { measureAll, type TimelineTaskInput, type TimelineMeasure } from "../domain/timeline.ts";
export {
  evaluateWriteScope,
  detectScopeOverlaps,
  isWriteToolName,
  extractTargetPathsFromArgs,
} from "../domain/presence-scope.ts";
export { computeLineDiff, matchProjectByCwd, normalizePathString, computeHonestProgress } from "../domain/projects.ts";
export { SessionRuntime, SESSION_EVENT_WHITELIST } from "../app/session-runtime.ts";
export { installAgentScopeGuards } from "./agent-scope-guard.ts";
export {
  StationProvisioner,
  buildStationProfilePatch,
  nodeVersionSatisfies,
  dshVersionSatisfies,
  STATION_PROFILE_NAME,
  STATION_TASK_TIMEOUT_MS,
} from "../app/station-provisioner.ts";
export { StationRelay } from "../app/station-relay.ts";
export { AvatarService } from "../app/avatar-service.ts";
export { AvatarRelay } from "../app/avatar-relay.ts";
export { AvatarRuntimeRunner } from "../app/avatar-runtime-runner.ts";
export { createOpenSshAvatarTransport } from "./avatar-ssh.ts";
export { buildRemoteAvatarTool } from "./avatar-tool.ts";
export { buildStationTaskPrompt, STATION_PROMPT_MAX_BYTES } from "../app/station-prompt.ts";
export {
  aggregateSteeringDeliveryStatus,
  persistTargetReceipt,
  persistDispatchReceipts,
} from "../app/steering-receipts.ts";
export {
  createOpenSshTransport,
  buildOpenSshArgs,
  buildOpenSshEnv,
  buildStationBootstrapEncodedCommand,
  buildStationScpArgs,
  buildStationTempQueryEncodedCommand,
  buildStationDeleteEncodedCommand,
  getStationBootstrapLoaderText,
  getStationRemoteScript,
  validateRemoteTempDir,
  isStationRemoteRequestPath,
  STATION_OP_TIMEOUTS_MS,
} from "./station-ssh.ts";
export {
  installSuperfishSkillsProvider,
  SUPERFISH_SKILL_PROVIDER_NAME,
  VALID_SKILL_NAME_RE,
} from "./skills-provider.ts";
export { parseFunctionPackage, serializeFunctionPackage, renderFunctionAsSkillMarkdown, planDynamicDelegation } from "../domain/bots-functions.ts";
export { tokenize, ftsTerms, tokensColumn, buildMatchPlan, passesCoverageFilter } from "../domain/search-provenance.ts";
export { parseVaultMarkdown, buildKvCacheSafePrompt } from "../domain/vault-push.ts";
export {
  resolveMemoryScope,
  AI_REMEMBER_ALLOWED_KINDS,
  isAiRememberAllowedKind,
  defaultDecayClassForMemoryKind,
  type AiRememberAllowedKind,
  type MemoryDecayClass,
  type InjectContextMode,
  type MemoryScopeKind,
  type ResolveMemoryScopeInput,
  type ResolveMemoryScopeResult,
} from "../domain/memory-scope.ts";
export {
  MEMORY_LINK_RELS,
  isValidMemoryLinkRel,
  normalizeBrainGraphDepth,
  type MemoryLinkRel,
  type BrainGraphDepth,
  type DualBrainGraphParams,
  type DualBrainGraphView,
} from "../domain/cognitive-graph.ts";
export {
  installSharedMemoryContext,
  SHARED_MEMORY_CONTEXT_NAME,
  SHARED_MEMORY_CONTEXT_ORDER,
  type SharedMemoryInjectionMode,
  type InstallSharedMemoryContextOptions,
} from "./shared-memory-context.ts";
export {
  installProjectRoleContext,
  PROJECT_ROLE_CONTEXT_NAME,
  PROJECT_ROLE_CONTEXT_ORDER,
  type InstallProjectRoleContextOptions,
} from "./project-role-context.ts";
export {
  SteeringDispatcher,
  DELIVERY_STAGE_HINTS,
  resolveHonestDeliveryStage,
  buildRoomDeliveryClaimKey,
  describeWakeBlockReason,
  InMemoryDeliveryClaims,
  truncateUtf8Bytes,
  presetExistsOnDisk,
  resolveAgentPresetsDir,
  listPresetsOnDisk,
  AGENT_PRESET_ID_RE,
  type DshSessionControllerFullLike,
  type DshWorkspaceRegistryFullLike,
  type DshAgentPresetsLike,
  type DshAgentsInitiatorLike,
  type SteeringDispatcherOptions,
  type SpawnRoleSessionParams,
  type SpawnRoleSessionResult,
  type SpawnGeneralSessionParams,
  type SpawnGeneralSessionResult,
  type RenameSessionResult,
  type PromptSessionParams,
  type PromptSessionResult,
  type DispatchSteeringResult,
  type DeliveryStage,
  type HonestTargetDispatchReceipt,
  type SteeringDeliveryClaimsPort,
  type NotifyEscalatedTicketResult,
  type ProvisionProjectRoleParams,
  type ProvisionProjectRoleResult,
  type RenameBotResult,
  type ProvisionProjectParams,
  type ProvisionProjectResult,
  type ProvisionStreamParams,
  type ProvisionStreamResult,
  type ProvisionStreamLeaderParams,
  type ProvisionStreamLeaderResult,
} from "../app/steering-dispatcher.ts";
export {
  MAX_STEERING_HOPS,
  defaultPresetForProjectRole,
  isHumanResetMessage,
  computeEffectiveBotHop,
  computeHopFromStats,
  resolveCallerProjectRole,
  parseSteeringMentions,
  resolveSteeringRecipients,
  resolveEscalationChain,
  assertRoleCanPerformGovernance,
} from "../domain/project-governance.ts";
export {
  matchActiveSessionMembership,
  resolveRoomMessageMember,
  shortHostSessionId,
  type ActiveSessionMembershipQuery,
  type RoomMessageMemberBasis,
  type RoomMessageMemberResolution,
  type RoomMessageSpeakerLike,
  type SessionMembershipLike,
} from "../domain/session-membership.ts";
export {
  resolveSessionMembership,
  type ResolveSessionMembershipParams,
  type SessionMembershipDenialReason,
  type SessionMembershipEngine,
  type SessionMembershipResolution,
} from "./session-membership.ts";
export {
  MAX_SESSION_TITLE_UTF8_BYTES,
  MAX_BOT_NAME_UTF8_BYTES,
  utf8ByteLength,
  truncateUtf8ToBytes,
  normalizeSessionTitle,
  normalizeBotName,
  replaceBotNameInTitle,
  validateProjectRoleProvisionDraft,
  type NormalizedProjectRoleProvision,
} from "../domain/role-provisioning.ts";
export {
  DEFAULT_KR_ARTIFACT_MAX_BYTES,
  DEFAULT_KR_STALE_AFTER_HOURS,
  KR_DELIVERY_KINDS,
  KR_DELIVERY_LIFECYCLES,
  KR_LIFECYCLES,
  KR_PROPOSAL_KINDS,
  KR_PROPOSAL_STATUSES,
  MAX_KR_LINK_LENGTH,
  canSubmitKrDelivery,
  deriveKrNudgeReason,
  evaluateKrEvidenceAcceptance,
  isValidKrLifecycleTransition,
  krLifecycleAllowsSubmission,
  normalizeDueAt,
  normalizeOpenQuestions,
  parseDeliverableSpec,
  parseStoredDeliverableSpec,
  serializeDeliverableSpec,
  validateArtifactTargetSyntax,
  validateKrDefinitionFields,
  validateLinkTarget,
} from "../domain/kr-governance.ts";
export {
  createKrDeliveryVerifier,
  resolveKrArtifactMaxBytes,
  verifyKrArtifactRoot,
  verifyKrDeliveryTarget,
} from "../app/kr-delivery-verifier.ts";
export { tryHandleProjectsKrRoutes } from "./routes/projects-kr-routes.ts";
export { tryHandleProjectsPatrolRoutes } from "./routes/projects-patrol-routes.ts";
export {
  PATROL_CLOSE_REASONS,
  PATROL_URGE_COOLDOWN_MS,
  PATROL_URGE_MAX_PER_WINDOW,
  PATROL_URGE_WINDOW_MS,
  buildOverlapReminderKey,
  buildPatrolReminders,
  buildStreamReminderKey,
  deriveStreamAlert,
  normalizeCloseReason,
  normalizeExplanation,
  normalizeScopeKey,
} from "../domain/patrol-followups.ts";
export { buildGovernanceToolDefinitions, type GovernanceToolsDeps } from "./governance-tools.ts";
export { buildSessionToolDefinitions, type SessionToolsDeps } from "./session-tools.ts";
export { buildMemoryToolDefinitions, type MemoryToolsDeps } from "./memory-tools.ts";
export { buildFunctionToolDefinitions, type FunctionToolsDeps } from "./function-tools.ts";
export {
  ChannelNotifier,
  formatNotificationBody,
  type ChannelAdapter,
  type ChannelDispatchRequest,
  type ChannelDispatchResult,
  type ChannelNotifierEngineLike,
  type ChannelNotifierOptions,
  type ChannelSendRequest,
  type ChannelSendResult,
  type FetchLike,
  type NotificationStyle,
} from "./channel-notifier.ts";
export { buildNotifyToolDefinitions, type NotifyToolsDeps } from "./notify-tools.ts";
export { runBackgroundPreflight, buildHumanStoryCard, distillEditPreference, parseJudgeVerdict } from "../domain/decision-evolution.ts";
export {
  matchCaseContract,
  matchCasesAgainstText,
  evaluateFunctionRevisionGates,
  summarizeGateBlocking,
  FUNCTION_ADMISSION_POLICY,
  DETERMINISTIC_REPLAY_METHOD,
  type CaseContractInput,
  type CaseContractMatchParams,
  type CaseContractMatchResult,
  type FunctionRevisionStepInput,
  type FunctionRevisionGateRevision,
  type FunctionRevisionLiveBaseline,
  type FunctionRevisionGateInput,
  type FunctionRevisionGateEvaluation,
  type FunctionRevisionGatePolicy,
  type FunctionAdmissionGateName,
  type DeterministicReplayMethod,
} from "../domain/function-admission.ts";
// v2.9: gate primitives exported for the pure-domain verification suite.
export { evaluateGates, evaluateReplayGate, evaluateNoRegressionGate, parseStoredGates } from "../domain/admission-gates.ts";
export {
  compareNoRegression,
  MIN_SAMPLES_FOR_SCORE,
  parseObservedSummary,
  appendOutcome,
  computeUtility,
} from "../domain/function-scorecard.ts";
export { AiTaskWorker } from "../app/ai-task-worker.ts";
export { parseAdmissionJudgeVerdict } from "../app/ai-task-worker.ts";
export { AnalysisRunner } from "../app/analysis-runner.ts";
export { AnalysisAutoRunner } from "../app/analysis-auto-runner.ts";
export { installL1ActionCards, SUPERFISH_DECISION_ACTION } from "./l1-action-cards.ts";
export { installQuestionWaterfall, QuestionRouterController } from "./question-waterfall.ts";
export { DshSessionAlerts, createDshSessionAlertsPlugin } from "./dsh-session-alerts.ts";
export { SessionOpenTicketStore } from "./session-open-tickets.ts";
export { SessionAnswerTicketStore, sessionAnswerQuestionDigest, isSessionAnswerEligible } from "./session-answer-tickets.ts";
export { SessionAnswerGate } from "./session-answer-gate.ts";
export { installSteeringTools, buildSteeringToolDefinitions, resolveTrustedToolActor } from "./steering-tools.ts";
export { installSuperfishTools, buildAllSuperfishToolDefinitions } from "./tool-registry.ts";
export {
  ExternalExecutorRunner,
  buildSanitizedEnv,
  resolveExecutableInPath,
  type ExecutableResolution,
  type ResolveExecutableOptions,
} from "./external-executor-runner.ts";
export { evaluateSixLayerPolicy, validateExecutorCommand, HUMAN_GATED_CAPABILITIES } from "../domain/executors-policy.ts";
export { FLAGSHIP_PM_FUNCTION_PACKAGE, DEFAULT_EXECUTOR_SEEDS } from "../domain/flagship-preset.ts";
export { FACTORY_ROLE_FUNCTIONS } from "../domain/factory-preset.ts";
export { SqliteStorage } from "../storage/sqlite-storage.ts";
export { DirLock, DirLockError } from "../storage/dir-lock.ts";
export { verifyEventChain, computeEventHash, canonicalJson, GENESIS_HASH } from "../domain/events-hashchain.ts";
export { contentHash, bodyHash, normalizeText, verifyHashCaliber } from "../domain/hashing.ts";
export { parseSafeSubpath, createPanelRequestHandler, isVerifiedHumanOwner } from "./panel-routes.ts";
export { panelAttribution } from "./route-helpers.ts";
export { listToolsSafe, hasToolSafe } from "./tool-presence.ts";
// Gate-Sample 3.0: seed helpers re-exported for scripts/seed-3.0-preview.mjs (all idempotent).
export { ensureArtifactSampleSchema } from "../storage/artifact-store.ts";
export { seedSample1Preview } from "../app/artifacts/seed-sample1.ts";
export { ensureSample2Schema, seedSample2Preview } from "../storage/placement-store.ts";
export { ensureSelfAndOnboardingSchema } from "../storage/onboarding-store.ts";
export { seedSample3Preview } from "./routes/one-self-routes.ts";
export {
  DEFAULT_CORPUS_TIERING_CONFIG,
  formatToolSummaryText,
  formatCorpusPointer,
} from "../domain/corpus-v3.ts";
export { redactCorpusText, redactMetaString, REDACT_RULES } from "../domain/redact.ts";
export { validateRelocationPathPair } from "../domain/storage-location.ts";
export { CorpusV3Store } from "../storage/corpus-v3-store.ts";
export {
  StorageLocationManager,
  loadStorageLocations,
  saveStorageLocationsAtomic,
} from "../storage/storage-location-manager.ts";
export { CorpusIngestClient } from "../app/corpus-ingest-client.ts";
export { CorpusBackfillScheduler } from "../app/corpus-backfill-scheduler.ts";
export { CorpusTieringScheduler } from "../app/corpus-tiering-scheduler.ts";
export { createDefaultHostAdapters, extractDshLiveEvent } from "../app/adapters/index.ts";

// ── Test-seam re-exports (Artifact Truth) ────────────────────────────────────────────────
// Verification suites import the built `lib/index.js` bundle, so every host symbol a suite
// exercises must be part of the shipped host artifact. These are real production exports
// (same modules, same build); no test-only implementation lives here. Pure client-side
// view helpers come from the separate non-shipped `lib/test-exports.js` build artifact.
export {
  ANALYSIS_AUTO_RUN_GROUP_KINDS,
  ANALYSIS_AUTO_RUN_DEFAULT_LIMITS,
  isAnalysisAutoRunGroupKind,
} from "../app/analysis-auto-runner.ts";
export { reconcilePendingRoomMessages } from "../app/outbox-reconcile.ts";
export { DelegationCoordinator } from "../app/delegation-coordinator.ts";
export { M1DelegationsStore } from "../storage/m1-delegations-store.ts";
export { tryHandleEvolutionAnalysisRoutes } from "./routes/evolution-analysis-routes.ts";
export { buildAnalysisToolDefinitions } from "./analysis-tools.ts";
export { createRouteContext } from "./route-helpers.ts";
export { CompanionStore } from "../storage/companion-store.ts";
// Gate1 P1-1a: narrow Companion identity/self-revision authority exports for the ContextAssembler
// and the P1-1 owner service below. They do not include any tool permission or prompt injection.
export {
  COMPANION_CONSTITUTION,
  COMPANION_CONSTITUTION_VERSION,
  COMPANION_SAFE_FALLBACK_PERSONA,
  CompanionSelfError,
} from "../domain/companion-self.ts";
export { CompanionSelfStore } from "../storage/companion-self-store.ts";
// Gate1 P1-1: owner-only self-revision service + authenticated home routes (wired only when
// the opt-in Companion V2 runtime is enabled; never reachable via desktop-presence bearer).
export {
  COMPANION_SELF_CAPABILITY_ACTIONS,
  COMPANION_SELF_SERVICE_OWNER_ID,
  CompanionSelfService,
  companionSelfErrorMessage,
  companionSelfErrorStatus,
  isCompanionSelfCapabilityAction,
} from "../app/companion-self-service.ts";
export { tryHandleCompanionSelfRoutes } from "./routes/companion-self-routes.ts";
// Phase2 P2: owner-only core-memory UI service + authenticated home routes (same opt-in V2
// runtime gate as self routes; never reachable via desktop-presence bearer).
export {
  COMPANION_CORE_MEMORY_CAPABILITY_ACTIONS,
  COMPANION_CORE_MEMORY_HISTORY_PAGE,
  COMPANION_CORE_MEMORY_SERVICE_OWNER_ID,
  CompanionCoreMemoryService,
  companionCoreMemoryErrorMessage,
  companionCoreMemoryErrorStatus,
  isCompanionCoreMemoryCapabilityAction,
} from "../app/companion-core-memory-service.ts";
export { tryHandleCompanionCoreMemoryRoutes } from "./routes/companion-core-memory-routes.ts";
// Phase2 P2: manual owner-triggered thread summaries (real model adapter + owner-gated routes).
// No automatic trigger, no UI, no background ModelRun ledger write in this slice.
export {
  COMPANION_THREAD_SUMMARY_HISTORY_PAGE,
  CompanionThreadSummaryService,
  companionThreadSummaryErrorMessage,
  companionThreadSummaryErrorStatus,
} from "../app/companion-thread-summary-service.ts";
export {
  COMPANION_THREAD_SUMMARY_GENERATOR_DEFAULTS,
  COMPANION_THREAD_SUMMARY_SYSTEM_PROMPT,
  CompanionThreadSummaryGenerationError,
  buildCompanionThreadSummaryPrompt,
  createCompanionThreadSummaryGenerator,
  resolveCompanionThreadSummaryModelRoute,
} from "../app/companion-thread-summary-generator.ts";
export { tryHandleCompanionThreadSummaryRoutes } from "./routes/companion-thread-summary-routes.ts";
// Phase II P2 episodic summary growth: owner-manual pending summary candidates (side table only).
export {
  COMPANION_SUMMARY_CANDIDATE_INVALID_REASONS,
  COMPANION_SUMMARY_CANDIDATE_KINDS,
  COMPANION_SUMMARY_CANDIDATE_LIMITS,
  COMPANION_SUMMARY_CANDIDATE_REVIEW_STATUSES,
  CompanionSummaryCandidateError,
  canonicalSummaryCandidateText,
  companionSummaryCandidateErrorMessage,
  companionSummaryCandidateErrorStatus,
  normalizeSummaryCandidateText,
  summaryCandidateDedupeKey,
} from "../domain/companion-summary-candidate.ts";
export type {
  CompanionSummaryCandidate,
  CompanionSummaryCandidateErrorCode,
  CompanionSummaryCandidateInvalidReason,
  CompanionSummaryCandidateKind,
  CompanionSummaryCandidateReviewStatus,
  CompanionSummaryCandidateView,
} from "../domain/companion-summary-candidate.ts";
export { CompanionSummaryCandidateStore } from "../storage/companion-summary-candidate-store.ts";
export {
  CompanionSummaryCandidateService,
  parseCompanionSummaryCandidateOutput,
} from "../app/companion-summary-candidate-service.ts";
export type {
  CompanionSummaryCandidateExtractOptions,
  CompanionSummaryCandidateExtractResult,
  CompanionSummaryCandidateGenerateContext,
  CompanionSummaryCandidateGenerateInput,
  CompanionSummaryCandidateGenerateOutput,
  CompanionSummaryCandidateListResult,
  CompanionSummaryCandidateReviewResult,
  CompanionSummaryCandidateServiceOptions,
} from "../app/companion-summary-candidate-service.ts";
export {
  COMPANION_SUMMARY_CANDIDATE_GENERATOR_DEFAULTS,
  COMPANION_SUMMARY_CANDIDATE_SYSTEM_PROMPT,
  CompanionSummaryCandidateGenerationError,
  buildCompanionSummaryCandidatePrompt,
  createCompanionSummaryCandidateGenerator,
} from "../app/companion-summary-candidate-generator.ts";
export type {
  CompanionSummaryCandidateGenerationErrorCode,
  CompanionSummaryCandidateGenerator,
  CompanionSummaryCandidateGeneratorOptions,
} from "../app/companion-summary-candidate-generator.ts";
export { tryHandleCompanionSummaryCandidateRoutes } from "./routes/companion-summary-candidate-routes.ts";
// Phase II P2 identity self growth: owner-manual self-revision suggestions (side table only).
export {
  COMPANION_SELF_SUGGESTION_INVALID_REASONS,
  COMPANION_SELF_SUGGESTION_LIMITS,
  COMPANION_SELF_SUGGESTION_REVIEW_STATUSES,
  CompanionSelfSuggestionError,
  canonicalSelfSuggestionContent,
  canonicalSelfSuggestionReason,
  companionSelfSuggestionErrorMessage,
  companionSelfSuggestionErrorStatus,
  normalizeSelfSuggestionField,
  selfSuggestionDedupeKey,
} from "../domain/companion-self-suggestion.ts";
export type {
  CompanionSelfSuggestion,
  CompanionSelfSuggestionErrorCode,
  CompanionSelfSuggestionInvalidReason,
  CompanionSelfSuggestionReviewStatus,
  CompanionSelfSuggestionView,
} from "../domain/companion-self-suggestion.ts";
export { CompanionSelfSuggestionStore } from "../storage/companion-self-suggestion-store.ts";
export {
  CompanionSelfSuggestionService,
  parseCompanionSelfSuggestionOutput,
} from "../app/companion-self-suggestion-service.ts";
export type {
  CompanionSelfSuggestionExtractOptions,
  CompanionSelfSuggestionExtractResult,
  CompanionSelfSuggestionGenerateContext,
  CompanionSelfSuggestionGenerateInput,
  CompanionSelfSuggestionGenerateOutput,
  CompanionSelfSuggestionListResult,
  CompanionSelfSuggestionReviewResult,
  CompanionSelfSuggestionServiceOptions,
  ParsedSelfSuggestion,
  CompanionSelfSuggestionParseResult,
} from "../app/companion-self-suggestion-service.ts";
export {
  COMPANION_SELF_SUGGESTION_GENERATOR_DEFAULTS,
  COMPANION_SELF_SUGGESTION_SYSTEM_PROMPT,
  CompanionSelfSuggestionGenerationError,
  buildCompanionSelfSuggestionPrompt,
  createCompanionSelfSuggestionGenerator,
} from "../app/companion-self-suggestion-generator.ts";
export type {
  CompanionSelfSuggestionGenerationErrorCode,
  CompanionSelfSuggestionGenerator,
  CompanionSelfSuggestionGeneratorOptions,
} from "../app/companion-self-suggestion-generator.ts";
export { tryHandleCompanionSelfSuggestionRoutes } from "./routes/companion-self-suggestion-routes.ts";
// Phase II P2 opt-in automatic summary policy: owner-only policy store + single-flight scheduler.
// Default OFF (no row, no migration seed); no ModelRun ledger accounting in this slice.
export {
  COMPANION_SUMMARY_AUTO_POLICY_DEFAULTS,
  COMPANION_SUMMARY_AUTO_POLICY_LIMITS,
  CompanionSummaryAutoPolicyError,
  companionSummaryAutoPolicyErrorMessage,
  companionSummaryAutoPolicyErrorStatus,
} from "../domain/companion-summary-auto-policy.ts";
export type {
  CompanionSummaryAutoPolicy,
  CompanionSummaryAutoPolicyErrorCode,
} from "../domain/companion-summary-auto-policy.ts";
export { CompanionSummaryAutoPolicyStore } from "../storage/companion-summary-auto-policy-store.ts";
export type {
  CompanionSummaryAutoPolicyConfigureInput,
  CompanionSummaryAutoPolicyStoreOptions,
} from "../storage/companion-summary-auto-policy-store.ts";
export {
  COMPANION_SUMMARY_AUTO_DEFAULT_COOLDOWN_SECONDS,
  CompanionSummaryAutoScheduler,
} from "../app/companion-summary-auto-scheduler.ts";
export type {
  CompanionSummaryAutoSchedulerOptions,
  CompanionSummaryAutoSkipReason,
  CompanionSummaryAutoThreadRef,
  CompanionSummaryAutoTickResult,
} from "../app/companion-summary-auto-scheduler.ts";
// Phase II P3: owner-gated tool-capability configuration (host wiring only; no manifests, no
// discovery, no grants and no executor are created by this slice).
export {
  COMPANION_TOOL_CAPABILITIES_PAGE,
  CompanionToolCapabilitiesService,
  companionCapabilityErrorMessage,
  companionCapabilityErrorStatus,
} from "../app/companion-tool-capabilities-service.ts";
export type {
  CompanionCapabilityAuditPage,
  CompanionCapabilityAuditView,
  CompanionCapabilityConfigureResult,
  CompanionCapabilityHistoryPage,
  CompanionCapabilityOwnerConfigView,
  CompanionCapabilityPageOptions,
  CompanionToolCapabilitiesSnapshot,
  CompanionToolCapabilityLimitsView,
  CompanionToolCapabilityView,
} from "../app/companion-tool-capabilities-service.ts";
export { tryHandleCompanionToolCapabilitiesRoutes } from "./routes/companion-tool-capabilities-routes.ts";
// Phase II P3: first real read-only capability + host-internal Gateway. Only the owner-authenticated
// tool-capabilities route may request one explicit owner-confirmed read-only execution; it is never
// reachable from a model, desktop presence, automatic loop, grant token or carrier.
export {
  COMPANION_BUILTIN_SYSTEM_STATUS_DESCRIPTION,
  COMPANION_BUILTIN_SYSTEM_STATUS_DISPLAY_NAME,
  COMPANION_BUILTIN_SYSTEM_STATUS_INPUT_SCHEMA,
  COMPANION_BUILTIN_SYSTEM_STATUS_MANIFEST,
  COMPANION_BUILTIN_SYSTEM_STATUS_OUTPUT,
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
  readCompanionBuiltinSystemStatus,
  registerCompanionBuiltinCapabilities,
} from "../app/companion-capability-builtin.ts";
export {
  COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
  COMPANION_CAPABILITY_GATEWAY_MESSAGES,
  COMPANION_CAPABILITY_OUTPUT_ALLOWED_KEYS,
  CompanionCapabilityGateway,
  validateCompanionCapabilityOutput,
} from "../app/companion-capability-gateway.ts";
export type {
  CompanionCapabilityExecuteOptions,
  CompanionCapabilityGatewayApprovalRequired,
  CompanionCapabilityGatewayData,
  CompanionCapabilityGatewayExecuted,
  CompanionCapabilityGatewayOptions,
  CompanionCapabilityGatewayOutput,
  CompanionCapabilityHandler,
  CompanionCapabilityOwnerConfirmedExecuteOptions,
  CompanionCapabilityOwnerGrantExecuteOptions,
} from "../app/companion-capability-gateway.ts";
export { CompanionCapabilityGrantStore } from "../storage/companion-capability-grant-store.ts";
export type {
  CompanionCapabilityGrantStoreOptions,
  IssueCompanionCapabilityGrantInput,
  RedeemCompanionCapabilityGrantInput,
  ListCompanionCapabilityGrantsOptions,
} from "../storage/companion-capability-grant-store.ts";
export type {
  CompanionCapabilityGrantIssued,
  CompanionCapabilityGrantOutcome,
  CompanionCapabilityGrantReasonCode,
  CompanionCapabilityGrantRecord,
} from "../domain/companion-capability-grant.ts";
export { CompanionCapabilityGrantRequestStore } from "../storage/companion-capability-grant-request-store.ts";
export type {
  CompanionCapabilityGrantRequestStoreOptions,
  InsertCompanionCapabilityGrantRequestInput,
  CompanionCapabilityGrantRequestListOptions,
  CompanionCapabilityGrantRequestExpireCounts,
  CompanionCapabilityGrantRequestReconcileCounts,
} from "../storage/companion-capability-grant-request-store.ts";
export { CompanionCapabilityGrantRequestService } from "../app/companion-capability-grant-request-service.ts";
export type {
  CompanionCapabilityGrantRequestServiceOptions,
  CompanionCapabilityGrantRequestSubmitInput,
  CompanionCapabilityGrantRequestBinding,
  CompanionCapabilityGrantRequestListResult,
  CompanionCapabilityGrantRequestExpireResult,
} from "../app/companion-capability-grant-request-service.ts";
export type {
  CompanionCapabilityGrantRequestView,
  CompanionCapabilityGrantRequestState,
  CompanionCapabilityGrantRequestCloseReason,
  CompanionCapabilityGrantRequestRecord,
} from "../domain/companion-capability-grant-request.ts";
export {
  COMPANION_TOOL_LOOP_ASK_REASON,
  COMPANION_TOOL_LOOP_DEFAULT_APPROVAL_TIMEOUT_MS,
  COMPANION_TOOL_LOOP_DEFAULT_POLL_INTERVAL_MS,
  COMPANION_TOOL_LOOP_DEFAULT_REQUEST_TTL_MS,
  COMPANION_TOOL_LOOP_ERROR_CODES,
  COMPANION_TOOL_LOOP_SCOPE,
  COMPANION_TOOL_LOOP_TOOL_DESCRIPTION,
  COMPANION_TOOL_LOOP_TOOL_NAME,
  CompanionToolLoop,
  createCompanionToolLoop,
  installCompanionToolLoop,
  isCompanionToolLoopEmptyArgs,
} from "../app/companion-tool-loop.ts";
export type {
  CompanionToolLoopApprovalOutcome,
  CompanionToolLoopApprovalRequest,
  CompanionToolLoopDiagnostics,
  CompanionToolLoopHostLike,
  CompanionToolLoopOptions,
  CompanionToolLoopPendingApproval,
  CompanionToolLoopPreToolDecision,
  CompanionToolLoopToolDefinition,
  CompanionToolLoopToolExecContext,
  CompanionToolLoopToolValue,
} from "../app/companion-tool-loop.ts";
export {
  COMPANION_TOOL_LOOP_RUNNER_DEFAULT_TURN_TIMEOUT_MS,
  COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES,
  COMPANION_TOOL_LOOP_RUNNER_MAX_TURN_TIMEOUT_MS,
  COMPANION_TOOL_LOOP_RUNNER_SYSTEM_PROMPT_SECTION,
  COMPANION_TOOL_LOOP_RUNNER_SYSTEM_PROMPT_TEXT,
  CompanionToolLoopRunner,
  createCompanionToolLoopRunner,
  guardCompanionToolLoopPreDecision,
} from "./companion-tool-loop-runner.ts";
export type {
  CompanionToolLoopRunnerAgentCtxLike,
  CompanionToolLoopRunnerAgentHandleLike,
  CompanionToolLoopRunnerAgentLike,
  CompanionToolLoopRunnerAgentsLike,
  CompanionToolLoopRunnerCreateAgentOptions,
  CompanionToolLoopRunnerDiagnostics,
  CompanionToolLoopRunnerLlmLike,
  CompanionToolLoopRunnerOptions,
  CompanionToolLoopRunnerSessionControllerLike,
  CompanionToolLoopRunnerSessionEventLike,
  CompanionToolLoopRunnerSessionPromptRequest,
  CompanionToolLoopRunnerSessionPromptValue,
  CompanionToolLoopRunnerSessionWaitRequest,
  CompanionToolLoopRunnerSessionWaitValue,
  CompanionToolLoopRunnerToolRestrictionLike,
  CompanionToolLoopRunnerTurnInput,
  CompanionToolLoopRunnerTurnResult,
} from "./companion-tool-loop-runner.ts";
export { CompanionCapabilityInvocationStore } from "../storage/companion-capability-invocation-store.ts";
export type {
  CompanionCapabilityInvocationStoreOptions,
  ListCompanionCapabilityInvocationsOptions,
} from "../storage/companion-capability-invocation-store.ts";
// Phase II P2: owner-triggered forget propagation (wired only with enabled Companion V2).
export {
  COMPANION_FORGET_AUDIT_WARNING,
  COMPANION_FORGET_DEPENDENCY_WARNING,
  COMPANION_FORGET_SERVICE_OWNER_ID,
  COMPANION_FORGET_THREAD_STALE_REASON,
  CompanionForgetService,
} from "../app/companion-forget-service.ts";
export type {
  CompanionForgetErrorCode,
  CompanionForgetOptions,
  CompanionForgetReport,
  CompanionForgottenThreadSummary,
} from "../app/companion-forget-service.ts";
export { CompanionForgetAuditStore } from "../storage/companion-forget-audit-store.ts";
export type {
  CompanionForgetAuditEntry,
  CompanionForgetAuditOutcome,
  CompanionForgetAuditRecord,
  CompanionForgetAuditStoreOptions,
  CompanionForgetAuditThreadRef,
} from "../storage/companion-forget-audit-store.ts";
export { CompanionModelCallAuditStore } from "../storage/companion-model-call-audit-store.ts";
export type {
  CompanionModelCallAuditListOptions,
  CompanionModelCallAuditStoreOptions,
} from "../storage/companion-model-call-audit-store.ts";
export type {
  CompanionModelCallAuditEntry,
  CompanionModelCallAuditRecord,
} from "../domain/companion-model-call-audit.ts";
export { CompanionProvenanceView } from "../app/companion-provenance-view.ts";
export type {
  CompanionProvenanceAcceptedCandidateLink,
  CompanionProvenanceAcceptedSuggestionLink,
  CompanionProvenanceCounts,
  CompanionProvenanceEdge,
  CompanionProvenanceForgottenMessage,
  CompanionProvenanceNode,
  CompanionProvenanceNodeKind,
  CompanionProvenanceRecordMeta,
  CompanionProvenanceSelfTaint,
  CompanionProvenanceStaleSummary,
  CompanionProvenanceViewOptions,
  CompanionProvenanceViewResult,
} from "../app/companion-provenance-view.ts";
// Phase II P2: pure derived, read-only owner change ledger over existing pending proposals,
// active session alerts and non-terminal attention items. No table, write, ack or UI.
export {
  COMPANION_CHANGE_LEDGER_DEFAULT_LIMIT,
  COMPANION_CHANGE_LEDGER_MAX_LIMIT,
  COMPANION_CHANGE_LEDGER_MAX_SUMMARY_CHARS,
  COMPANION_CHANGE_LEDGER_MAX_TITLE_CHARS,
  COMPANION_CHANGE_LEDGER_MIN_LIMIT,
  CompanionChangeLedgerService,
  companionChangeSnapshotCursor,
  compareCompanionChanges,
} from "../app/companion-change-ledger-service.ts";
export type {
  CompanionChange,
  CompanionChangeAttentionSource,
  CompanionChangeLedgerDeps,
  CompanionChangeLedgerPage,
  CompanionChangeLedgerQuery,
  CompanionChangeLedgerWarning,
  CompanionChangeOpenIntent,
  CompanionChangePriority,
  CompanionChangeSource,
} from "../app/companion-change-ledger-service.ts";
export { tryHandleCompanionChangesRoutes } from "./routes/companion-changes-routes.ts";
export { tryHandleCompanionAutonomyRoutes } from "./routes/companion-autonomy-routes.ts";
export type {
  CompanionThreadSummaryGenerateContext,
  CompanionThreadSummaryGenerateInput,
  CompanionThreadSummaryGenerateMessage,
  CompanionThreadSummaryGenerateOutput,
  CompanionThreadSummaryHistoryPage,
  CompanionThreadSummaryPreviousSummary,
  CompanionThreadSummaryRunOptions,
  CompanionThreadSummaryRunResult,
  CompanionThreadSummaryServiceErrorCode,
  CompanionThreadSummaryServiceOptions,
  CompanionThreadSummarySnapshot,
  CompanionThreadSummaryView,
} from "../app/companion-thread-summary-service.ts";
export type {
  CompanionThreadSummaryGenerationErrorCode,
  CompanionThreadSummaryGenerator,
  CompanionThreadSummaryGeneratorOptions,
} from "../app/companion-thread-summary-generator.ts";
export type {
  CompanionCoreMemoryActResult,
  CompanionCoreMemoryBindingView,
  CompanionCoreMemoryCapabilityAction,
  CompanionCoreMemoryEntryView,
  CompanionCoreMemoryHistoryPageInfo,
  CompanionCoreMemoryLimitsView,
  CompanionCoreMemoryServiceOptions,
  CompanionCoreMemorySnapshot,
  CompanionCoreMemoryUsed,
  IssuedCompanionCoreMemoryCapability,
} from "../app/companion-core-memory-service.ts";
export type {
  CompanionSelfActResult,
  CompanionSelfCapabilityAction,
  CompanionSelfServiceOptions,
  CompanionSelfSnapshot,
  IssuedCompanionSelfCapability,
} from "../app/companion-self-service.ts";
export type {
  CompanionIdentity,
  CompanionSelfActor,
  CompanionSelfContent,
  CompanionSelfEffective,
  CompanionSelfRevision,
  CompanionSelfRevisionStatus,
  CompanionSelfSourceRef,
} from "../domain/companion-self.ts";
export type {
  ActivateRevisionInput,
  CompanionSelfStoreOptions,
  CreateOwnerRevisionInput,
  ProposeCompanionRevisionInput,
  ReviewProposalInput,
  RollbackInput,
  WithdrawProposalInput,
} from "../storage/companion-self-store.ts";
// Gate1 P1-1b: narrow short-lived owner-gesture capability primitives. The P1-1 service above
// is the only consumer for the four self_revision.* actions; the remaining actions stay unwired.
// Nothing here grants tools, policies or permissions.
export {
  COMPANION_ACTION_CAPABILITIES,
  COMPANION_ACTION_LIMITS,
  COMPANION_ACTION_TARGET_KINDS,
  CompanionActionCapabilityError,
} from "../domain/companion-action.ts";
export { CompanionActionCapabilityStore } from "../storage/companion-action-store.ts";
export type {
  CompanionActionCapability,
  CompanionActionCapabilityStatus,
  CompanionActionCapabilityView,
  CompanionActionRevision,
  CompanionActionTargetInput,
  CompanionActionTargetKind,
  CompanionActionTargetView,
  CompanionActionTrustedOwner,
  ConsumeCompanionActionCapabilityRequest,
  IssueCompanionActionCapabilityInput,
  IssueCompanionActionCapabilityResult,
} from "../domain/companion-action.ts";
export type {
  CompanionActionCapabilityAuditEvent,
  CompanionActionCapabilityStoreOptions,
  ListCompanionActionCapabilitiesOptions,
  RevokeAllCompanionActionCapabilitiesResult,
} from "../storage/companion-action-store.ts";
// Gate1 P1-3: durable Companion attempt ledger and model-run accounting exports for later host
// wiring. No route, service, model invocation, retry scheduler or prompt retention is wired here.
export {
  COMPANION_ATTEMPT_DELIVERIES,
  COMPANION_ATTEMPT_FINISH_KINDS,
  COMPANION_ATTEMPT_LIMITS,
  COMPANION_ATTEMPT_REASON_CODES,
  COMPANION_ATTEMPT_STATES,
  COMPANION_ATTEMPT_SURFACES,
  COMPANION_ATTEMPT_TERMINAL_STATES,
  COMPANION_MODEL_ENGINES,
  COMPANION_MODEL_FALLBACK_KINDS,
  CompanionAttemptError,
  isCompanionAttemptSuccessful,
} from "../domain/companion-attempt.ts";
export { CompanionAttemptStore } from "../storage/companion-attempt-store.ts";
export type {
  BeginCompanionAttemptInput,
  BeginCompanionAttemptResult,
  CompanionAttemptDelivery,
  CompanionAttemptErrorCode,
  CompanionAttemptFinishKind,
  CompanionAttemptListOptions,
  CompanionAttemptReasonCode,
  CompanionAttemptReasonInput,
  CompanionAttemptRecovery,
  CompanionAttemptRouteMeta,
  CompanionAttemptState,
  CompanionAttemptSurface,
  CompanionAttemptTerminalState,
  CompanionAttemptUsage,
  CompanionAttemptView,
  CompanionModelEngine,
  CompanionModelFallbackKind,
  CompanionModelRunView,
  ExplicitRetryCompanionAttemptInput,
  FinalizeCompanionAttemptInput,
  MarkCompanionAttemptReceivingInput,
  MarkCompanionAttemptSentInput,
  RecordCompanionModelRunInput,
  RecoverStaleCompanionAttemptsInput,
  RecoverStaleCompanionAttemptsResult,
} from "../domain/companion-attempt.ts";
export type { CompanionAttemptStoreOptions } from "../storage/companion-attempt-store.ts";
// Phase2 P2: bounded owner-approved Companion core memory contracts/store. The owner-only API
// service/routes below sit on the same store; effectiveForContext() is consumed by the context
// adapter. There is no model call or migration in this export block.
export {
  COMPANION_CORE_MEMORY_AUTHOR_KINDS,
  COMPANION_CORE_MEMORY_CATEGORIES,
  COMPANION_CORE_MEMORY_LIMITS,
  COMPANION_CORE_MEMORY_STATUSES,
  CompanionCoreMemoryError,
  isCompanionCoreMemoryCategory,
  isCompanionCoreMemoryStatus,
} from "../domain/companion-core-memory.ts";
export { CompanionCoreMemoryStore } from "../storage/companion-core-memory-store.ts";
export type {
  CompanionCoreMemoryAuthorKind,
  CompanionCoreMemoryCategory,
  CompanionCoreMemoryContext,
  CompanionCoreMemoryContextItem,
  CompanionCoreMemoryEntry,
  CompanionCoreMemoryErrorCode,
  CompanionCoreMemoryStatus,
} from "../domain/companion-core-memory.ts";
export type {
  ApproveCoreMemoryProposalOptions,
  CompanionCoreMemoryHistoryOptions,
  CompanionCoreMemoryListOptions,
  CompanionCoreMemoryStoreOptions,
  CreateOwnerCoreMemoryInput,
  ProposeCompanionCoreMemoryInput,
  RejectCoreMemoryProposalOptions,
  RetireCoreMemoryEntryOptions,
  WithdrawCoreMemoryProposalOptions,
} from "../storage/companion-core-memory-store.ts";
export {
  admissionStateLookupFromEngine,
  DesktopChatError,
  DesktopPresenceExporter,
  filterStaleAdmissionAttention,
  isStaleAdmissionAttention,
  projectPresenceFeed,
} from "./desktop-presence.ts";
export {
  CARRIER_ADMIN_ACTOR_ID,
  CARRIER_ADMIN_BODY_LIMITS,
  CARRIER_ADMIN_BOT_NAME,
  CARRIER_ADMIN_DEFAULT_EXPIRES_IN_MS,
  CARRIER_ADMIN_MAX_EXPIRES_IN_MS,
  CarrierAdminError,
  CarrierAdminService,
  createCarrierAdminService,
  parseCarrierAdminGrantRequest,
  parseCarrierAdminInvokeRequest,
  parseCarrierAdminRevokeRequest,
} from "./carrier-admin.ts";
export {
  TOOL_CARRIER_PROVISION_CONFIG_FILENAME,
  TOOL_CARRIER_PROVISION_CONFIG_MAX_BYTES,
  TOOL_CARRIER_PROVISION_DEFAULT_CONFIG,
  TOOL_CARRIER_PROVISION_DEFAULT_GRANT_TTL_MS,
  TOOL_CARRIER_PROVISION_MESSAGES,
  TOOL_CARRIER_PROVISION_PRESET,
  ToolCarrierProvisionService,
  createToolCarrierProvisionService,
  loadToolCarrierProvisionConfig,
  parseToolCarrierProvisionConfigText,
  parseToolCarrierProvisionConfirm,
  toolCarrierProvisionErrorStatus,
  toolCarrierProvisionMessage,
  type ToolCarrierProvisionConfig,
  type ToolCarrierProvisionConfigLoad,
  type ToolCarrierProvisionConfirmData,
  type ToolCarrierProvisionGrayView,
  type ToolCarrierProvisionPreview,
  type ToolCarrierProvisionServiceOptions,
} from "./tool-carrier-provision.ts";
export { readLibraryInputs, captureLibraryMessage } from "../app/library-capture.ts";
export { createProjectSecretCodec } from "./project-secret.ts";
export {
  MigrationForeignKeyError,
  ensureMigrations,
  hasPendingMigrations,
  loadMigrations,
  verifyMigrations,
} from "../storage/migrator.ts";
export {
  RealpathCache,
  resolveSafeSubpath,
  atomicWriteFile,
  renameSyncWithRetry,
} from "../storage/versioned-file-store.ts";
export {
  wrapMutationTrackingDatabase,
  unwrapRawSqliteDb,
  registerSqliteDbAlias,
  inImmediateTx,
} from "../storage/sqlite-engine.ts";
export { policyVeto } from "../domain/executors-policy.ts";
export {
  comparablePathKey,
  hasPathTraversal,
  isAbsolutePathString,
  isSameOrSubPathKey,
  normalizeConstraintPathKey,
  normalizePathKey,
} from "../domain/path-utils.ts";
export { isPathWithinScope, isShellToolName } from "../domain/presence-scope.ts";
export { resolveScopePathWithRealpath } from "./agent-scope-guard.ts";
export {
  ROLE_RETIREMENT_CLOSE_REASONS,
  isRoleRetirementCloseReason,
} from "../domain/role-retirement.ts";
export {
  STATION_REMOTE_POWERSHELL_SCRIPT,
  STATION_BOOTSTRAP_POWERSHELL,
  STATION_TEMP_QUERY_POWERSHELL,
  STATION_DELETE_POWERSHELL,
} from "./station-script.ts";
export {
  COMPANION_V2_CONFIG_FILENAME,
  COMPANION_V2_ESTIMATE_COUNTER_ID,
  COMPANION_V2_DEFAULT_WINDOW_SOURCE,
  loadCompanionV2Config,
  type CompanionV2ConfigErrorCode,
  type CompanionV2ConfigLoadResult,
  type CompanionV2ContextConfig,
  type CompanionV2DisabledLoadResult,
  type CompanionV2EnabledConfig,
  type CompanionV2EnabledLoadResult,
  type CompanionV2ToolLoopConfig,
  type LoadCompanionV2ConfigOptions,
} from "./companion-v2-config.ts";
export {
  CompanionToolLoopConfigService,
  companionToolLoopConfigErrorStatus,
  companionToolLoopConfigMessage,
} from "./companion-tool-loop-config.ts";
export {
  CompanionRuntimeConfigService,
  companionRuntimeConfigErrorStatus,
  companionRuntimeConfigMessage,
  companionRuntimeConfigValidationMessage,
  COMPANION_RUNTIME_CONFIG_LIMITS,
  type CompanionRuntimeConfigContextView,
  type CompanionRuntimeConfigInput,
  type CompanionRuntimeConfigLimits,
  type CompanionRuntimeConfigSnapshot,
  type CompanionRuntimeConfigState,
} from "./companion-runtime-config.ts";
export {
  createCompanionV2DesktopStreamCallbacks,
  type CompanionV2DesktopStreamAdapterOptions,
  type CompanionV2DesktopStreamCallbacks,
} from "./companion-v2-stream-adapter.ts";

export const name = "dsh-superfish";

/**
 * v2.6 backfill throttling defaults. The old `3_000 ms` startup trigger fired while DSH was still
 * booting (UI, plugins, MCP, session replay) and `60_000 ms` re-swept all five hosts every minute —
 * together the single largest source of the 200+ CPU-second burn. 15 s and 5 min keep gap recovery
 * intact while letting the first screen finish undisturbed.
 * `config.corpusBackfillDelayMs` still overrides the delay explicitly (tests are unaffected).
 */
export const DEFAULT_BACKFILL_STARTUP_DELAY_MS = 15_000;
export const DEFAULT_BACKFILL_WATCH_INTERVAL_MS = 300_000;

/**
 * Narrow required host services; optional services (`webServer`, `skills`, `actionCards`, `llm`,
 * `agentDefaultModel`) attach progressively via `ctx.inject([...], ...)` when available.
 */
export const inject = [
  "agents",
  "sessions",
  "tools",
  "userQuestions",
] as const;

export interface SuperfishPluginConfig {
  readonly dataDir?: string;
  readonly mode?: "unified" | "readonly";
  readonly flagshipBotName?: string;
  readonly panelApiPrefix?: string;
  readonly aiWorkerEnabled?: boolean;
  readonly quietMode?: boolean;
  readonly sessionBatchDelayMs?: number;
  readonly pendingQuestionTimeoutMs?: number;
  readonly allowUnauthenticatedLocalOwner?: boolean;
  /** Static guidance for root conversations. Independent of project membership and memory access. */
  readonly mainBrainGuidance?: boolean;
  readonly sharedMemoryInjection?: SharedMemoryInjectionMode;
  readonly sharedMemoryMaxItems?: number;
  /** Whether to schedule startup gap backfill + periodic watch (default true in production, false in `applyForTest`). */
  readonly corpusBackfillOnBoot?: boolean;
  /** Delay in ms before startup backfill begins (default 15000). */
  readonly corpusBackfillDelayMs?: number;
  /** Use in-process single-writer fallback instead of spawning worker_threads (default false in production, true in `applyForTest`). */
  readonly corpusPreferDirect?: boolean;
  /** Strictly require >= 1 registered project root for `cwd_policy=project_root` executors (default true in production, false in `applyForTest`). */
  readonly strictExecutorProjectRoots?: boolean;
  /** Seed the factory preset (10 BOTs / functions / executors / deciders / budget) on a brand-new empty data dir (default true in production, false in `applyForTest`). */
  readonly factoryPresetOnBoot?: boolean;
  /** v3.1: max bytes for one artifacts-area KR delivery file (default 100 MiB; env SUPERFISH_KR_ARTIFACT_MAX_BYTES). */
  readonly krArtifactMaxBytes?: number;
  /** v3.2: start the remote-station relay background poller on boot (default true in production, false in `applyForTest`). */
  readonly stationRelayOnBoot?: boolean;
  /** v3.8 Remote Avatar Phase1A core: feature flag DEFAULT OFF; when false old local/v1 behavior is unchanged. */
  readonly avatarEnabled?: boolean;
  /** Runtime revision: inject a fake/recording AvatarStationTransport in tests (default OpenSSH). */
  readonly avatarTransport?: AvatarStationTransport;
  /** Production enable: optional injected provisioner / build asset provider (tests). */
  readonly avatarProvisioner?: AvatarStationProvisioner;
  readonly avatarAssets?: AvatarStationAssetProvider;
  /** Override the default asset directory (dirname(import.meta.url) of the running bundle). */
  readonly avatarAssetRoot?: string;
  /** Runtime revision: start the Avatar runtime timer on boot (default true in production, false in applyForTest). */
  readonly avatarRunnerOnBoot?: boolean;
  readonly avatarRunnerIntervalMs?: number;
  /** Wave2 Y-01: bounded mem_access telemetry retention (defaults 30 days / 250k rows; false disables). */
  readonly memoryAccessRetention?: false | MemoryAccessRetentionOptions;
  /** Wave2 Y-01: periodic mem_access retention interval in ms (default 3_600_000; 0 disables timer). */
  readonly memoryAccessRetentionIntervalMs?: number;
  /** Wave2: hard cap on model calls for one analysis batch (default 64; anti-runaway budget gate). */
  readonly analysisMaxLlmCallsPerBatch?: number;
  /** Wave2: AnalysisAutoRunner circuit-breaker ceilings (defaults 50 batches / 3 no-progress / 30 min). */
  readonly analysisAutoMaxBatches?: number;
  readonly analysisAutoMaxNoProgressBatches?: number;
  readonly analysisAutoMaxDurationMs?: number;
  /** ADR-2: allow the delegation coordinator to deliver due automatic follow-ups (default true). */
  readonly delegationAutoWake?: boolean;
  /** ADR-2: wire the event observer + startup reconciliation + periodic pump on boot
   *  (default true in production, false in `applyForTest`). */
  readonly delegationCoordinatorOnBoot?: boolean;
  /** ADR-2: safety-net pump interval in ms (default 2000; 0 disables the timer only). */
  readonly delegationTickIntervalMs?: number;
  /** Wave 2 W1-C: host-owned ACP launch config. Absent = the acp port honestly fails, never a fake success. */
  readonly acpLaunch?: import("./acp-prototype/PersistentAcpClientPool.ts").AcpLaunch;
  /**
   * Host-trusted registry of explicitly installed local background connectors
   * (WorkBuddy / ZCode only). Default absent = unconfigured and never started. Commands,
   * arguments, scripts, environment variables and trust claims are never accepted from HTTP,
   * messages or frontend candidates.
   */
  readonly agentLinkLocalConnectors?: AgentLinkLocalConnectorsConfig;
  /** Wave 2 W1-C: start the N1 execution due-collection timer on boot (default true; false in applyForTest). */
  readonly n1ExecutionOnBoot?: boolean;
  /** Wave 2 W1-C: N1 execution due-collection interval in ms (default 5000; 0 disables). */
  readonly n1ExecutionTickIntervalMs?: number;
}

export interface SuperfishRuntimeHandle {
  readonly dataDir: string;
  readonly engine: SuperfishEngine;
  readonly outbox: EffectsOutbox;
  /** ADR-2: thin delegation ledger coordinator (event-driven single-session follow-ups). */
  readonly delegations: DelegationCoordinator;
  readonly sessionRuntime: SessionRuntime;
  readonly steeringDispatcher: SteeringDispatcher;
  readonly aiWorker: AiTaskWorker;
  readonly analysisRunner: AnalysisRunner;
  readonly analysisAutoRunner: AnalysisAutoRunner;
  readonly executorRunner: ExternalExecutorRunner;
  readonly stationProvisioner: StationProvisioner;
  readonly stationRelay: StationRelay;
  /** v3.8 Remote Avatar Phase1A core service (feature flag default off inside the service). */
  readonly avatar: AvatarService;
  /** Runtime revision: present only when avatarEnabled=true (off means zero runtime/network). */
  readonly avatarRelay?: AvatarRelay;
  readonly avatarRuntimeRunner?: AvatarRuntimeRunner;
  readonly channelNotifier: ChannelNotifier;
  readonly questionRouter: QuestionRouterController;
  /** 内存中的 DSH 主会话提醒快照（供认证导出/测试读取；不落库）。 */
  readonly sessionAlerts: DshSessionAlerts;
  readonly panelHandler: PanelRequestHandler;
  readonly corpusIngestClient: CorpusIngestClient;
  readonly backfillScheduler: CorpusBackfillScheduler;
  /** Gate1 P1-1 owner-only self-revision service; absent unless Companion V2 is enabled. */
  readonly companionSelf?: CompanionSelfService;
  /** Owner-approved standing core-memory store; present only when Companion V2 is enabled. */
  readonly companionCoreMemory?: CompanionCoreMemoryStore;
  /** Owner-only core-memory API service; present only when Companion V2 is enabled. */
  readonly companionCoreMemoryService?: CompanionCoreMemoryService;
  /** Host-written thread-summary store; present only when Companion V2 is enabled. */
  readonly companionThreadSummaries?: CompanionThreadSummaryStore;
  /** Owner-triggered manual summary service; present only when Companion V2 is enabled. */
  readonly companionThreadSummaryService?: CompanionThreadSummaryService;
  /** Owner-manual summary-candidate service; present only when Companion V2 is enabled. */
  readonly companionSummaryCandidateService?: CompanionSummaryCandidateService;
  /** Owner-manual summary-candidate store; present only when Companion V2 is enabled. */
  readonly companionSummaryCandidateStore?: CompanionSummaryCandidateStore;
  /** Owner-manual self-revision suggestion service; present only when Companion V2 is enabled. */
  readonly companionSelfSuggestionService?: CompanionSelfSuggestionService;
  /** Owner-manual self-revision suggestion store; present only when Companion V2 is enabled. */
  readonly companionSelfSuggestionStore?: CompanionSelfSuggestionStore;
  /** Owner-only opt-in auto-summary policy store; present only when Companion V2 is enabled. */
  readonly companionSummaryAutoPolicy?: CompanionSummaryAutoPolicyStore;
  /** Single-flight auto-summary scheduler; present only when Companion V2 is enabled. */
  readonly companionSummaryAutoScheduler?: CompanionSummaryAutoScheduler;
  /** Owner-triggered forget propagation service; present only when Companion V2 is enabled. */
  readonly companionForgetService?: CompanionForgetService;
  /** Append-only forget audit store; present only when Companion V2 is enabled. */
  readonly companionForgetAuditStore?: CompanionForgetAuditStore;
  /** Append-only model-call audit store; present only when Companion V2 is enabled. */
  readonly companionModelCallAuditStore?: CompanionModelCallAuditStore;
  /** Read-only provenance view; present only when Companion V2 is enabled. */
  readonly companionProvenanceView?: CompanionProvenanceView;
  /** Pure derived, read-only owner change ledger (always present; empty when sources are empty). */
  readonly companionChangeLedger: CompanionChangeLedgerService;
  /** Companion tool-capability registry store; present only when Companion V2 is enabled. */
  readonly companionCapabilityRegistry?: CompanionCapabilityRegistryStore;
  /** Host-internal read-only capability Gateway; present only when Companion V2 is enabled. */
  readonly companionCapabilityGateway?: CompanionCapabilityGateway;
  /** Owner-approval request service (pending capability grant requests); present only when Companion V2 is enabled. */
  readonly companionCapabilityGrantRequestService?: CompanionCapabilityGrantRequestService;
  /** 3.0 P0-06 persistent ticket execution pump runtime; present only when the ticket tables exist. */
  readonly companionCapabilityTicketRuntime?: CompanionCapabilityTicketExecutionRuntime;
  /** Companion read-only tool loop; present only when Companion V2 and companion-v2.json toolLoop.enabled are both true. */
  readonly companionToolLoop?: CompanionToolLoop;
  /** Companion tool-loop host runner (real DSH AgentLoop); present only with the loop, same switch. */
  readonly companionToolLoopRunner?: CompanionToolLoopRunner;
  /** P5-A-0 shadow-proposal store; present only when Companion V2 is enabled and autonomy.enabled is true. */
  readonly companionAutonomyStore?: CompanionAutonomyStore;
  /** P5-A-0 shadow-proposal scheduler; present only when Companion V2 is enabled and autonomy.enabled is true. */
  readonly companionAutonomyScheduler?: CompanionAutonomyPulseScheduler;
  /** P5-A-0 owner-only ProposalInbox service; present only when Companion V2 is enabled and autonomy.enabled is true. */
  readonly companionAutonomyInbox?: CompanionAutonomyProposalInboxService;
  /** P3 read-only tool carrier owner-only provisioning entry (always constructed in host runtime). */
  readonly toolCarrierProvisionService?: ToolCarrierProvisionService;
  readonly toolRegistrationErrors: readonly string[];
  /** Optional local desktop-shell export; present only when SUPERFISH_DESKTOP_PRESENCE=1. */
  readonly desktopPresence?: DesktopPresenceExporter;
  /** Phase II P4 in-memory session-open ticket store; present only with desktopPresence. */
  readonly sessionOpenTickets?: SessionOpenTicketStore;
  /** Phase II P4-A1 in-memory session-answer ticket store; present only with desktopPresence. */
  readonly sessionAnswerTickets?: SessionAnswerTicketStore;
  /** Phase II P4-A1 per-request answer gate; present only with desktopPresence. */
  readonly sessionAnswerGate?: SessionAnswerGate;
  dispose(): void;
  disposeAsync(): Promise<void>;
}

export interface DshSessionListItemLike {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly blank?: boolean;
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly running?: boolean;
  readonly header?: {
    readonly origin?: string;
    readonly delegationDepth?: number;
  };
  readonly session?: {
    readonly origin?: string;
    readonly delegationDepth?: number;
    readonly header?: {
      readonly origin?: string;
      readonly delegationDepth?: number;
    };
  };
  readonly projections?: {
    readonly values?: {
      readonly title?: string | null;
    };
  };
}

export interface DshSessionControllerLike {
  list?(
    filter?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly items?: readonly DshSessionListItemLike[] } | readonly DshSessionListItemLike[]>;
}

export interface DshWorkspaceRegistryLike {
  readonly archivedSessionIds?: readonly string[];
}

/**
 * v3.1 P1-1: DSH rc.2 throws `WorkspaceUnknownSessionError` when archiving a session that is
 * neither live nor in session persistence. That is a definite benign miss (nothing to archive),
 * not an archive failure; storage faults still propagate as themselves.
 */
function isUnknownHostSessionArchiveError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { readonly name?: unknown; readonly code?: unknown; readonly message?: unknown };
  if (rec.name === "WorkspaceUnknownSessionError") return true;
  if (rec.code === "WORKSPACE_UNKNOWN_SESSION" || rec.code === "SESSION_NOT_FOUND") return true;
  return (
    typeof rec.message === "string"
    && /cannot archive session '.+': live sessions and session persistence hold no such session/.test(rec.message)
  );
}

export interface SyncHostSessionsResult {
  readonly synced: number;
  readonly skippedArchived: number;
  readonly skippedSubagentOrBlank: number;
  /**
   * v3.1 P1-1: locally retired role sessions (closed + role-retirement reason, no active
   * membership) that are still visible on the host. They are never resurrected to active/idle
   * nor auto-attached to a project by cwd; `host_archived` stays truthful.
   */
  readonly skippedRetired?: number;
  /**
   * v2.6: sessions whose `(status, title, cwd)` already matched the store, so the per-boot
   * `upsertSession` write transaction (117 × `BEGIN IMMEDIATE` in production) was skipped.
   */
  readonly skippedUnchanged?: number;
}

/**
 * Synchronizes existing unarchived normal DSH primary sessions into SuperFish (read-only on DSH,
 * never wakes agents). Excludes blank, subagent, side, and archived sessions to match the DSH sidebar.
 *
 * v2.6: before writing, each candidate session is diffed against its persisted
 * `(status, title, cwd)` triple via `getSessionByHostId` (one indexed read, no write transaction).
 * Completely unchanged sessions are skipped, which removes the 117 redundant write transactions per
 * DSH boot/re-sync while still refreshing any session whose status, title or cwd actually changed.
 */
export async function syncExistingHostSessions(
  ctx: HostContextLike,
  engine: Pick<
    EngineForRuntime,
    | "upsertSession"
    | "getSessionByHostId"
    | "resolveProjectIdByCwd"
    | "markSessionHostFlags"
    | "findMembershipsBySessionUid"
  >,
  signal?: AbortSignal,
): Promise<SyncHostSessionsResult> {
  const sessionController = safeService<DshSessionControllerLike>(ctx, "sessionController");
  if (!sessionController || typeof sessionController.list !== "function") {
    return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0, skippedRetired: 0, skippedUnchanged: 0 };
  }
  const workspaceRegistry = safeService<DshWorkspaceRegistryLike>(ctx, "workspaceRegistry");
  const archivedSet = readArchivedSessionSet(workspaceRegistry);

  let rawRes: { readonly items?: readonly DshSessionListItemLike[] } | readonly DshSessionListItemLike[];
  try {
    rawRes = await sessionController.list({}, signal);
  } catch {
    return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0, skippedRetired: 0, skippedUnchanged: 0 };
  }
  if (signal?.aborted) {
    return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0, skippedRetired: 0, skippedUnchanged: 0 };
  }

  const items: readonly DshSessionListItemLike[] = Array.isArray(rawRes)
    ? rawRes
    : rawRes && typeof rawRes === "object" && "items" in rawRes && Array.isArray(rawRes.items)
      ? rawRes.items
      : [];

  let synced = 0;
  let skippedArchived = 0;
  let skippedSubagentOrBlank = 0;
  let skippedRetired = 0;
  let skippedUnchanged = 0;

  const readExisting = typeof engine.getSessionByHostId === "function"
    ? (sessionId: string): {
      readonly sessionUid: string;
      readonly status: string;
      readonly title: string | null;
      readonly cwd: string | null;
      readonly projectId: string | null;
      readonly closeReason: string | null;
      readonly hostArchived: boolean;
      readonly hostBlank: boolean;
    } | null => {
      try {
        const existingRes = engine.getSessionByHostId("dsh", sessionId);
        if (!existingRes || !existingRes.ok || !existingRes.data) return null;
        return {
          sessionUid: existingRes.data.sessionUid,
          status: existingRes.data.status,
          title: existingRes.data.title,
          cwd: existingRes.data.cwd,
          projectId: existingRes.data.projectId,
          closeReason: existingRes.data.closeReason ?? null,
          hostArchived: existingRes.data.hostArchived === true,
          hostBlank: existingRes.data.hostBlank === true,
        };
      } catch {
        return null;
      }
    }
    : () => null;

  // v2.8 会话身份分级：把 DSH 侧栏的可见性（已归档 / 空壳）镜像到 `sf_sessions` 两列。
  // 只对已存在的根会话行生效（`WHERE host='dsh'`），从不为子代理或从未入库的会话造行。
  const markHostFlags = (
    sessionId: string,
    flags: { readonly archived?: boolean; readonly blank?: boolean },
  ): boolean => {
    if (typeof engine.markSessionHostFlags !== "function") return false;
    try {
      const res = engine.markSessionHostFlags(sessionId, flags);
      return Boolean(res && res.ok);
    } catch {
      return false;
    }
  };

  // `upsertSession` auto-adopts a project by `cwd` while `project_id` is still empty, so a session
  // whose cwd now matches an existing project is NOT in sync even when its three projected fields
  // are unchanged — otherwise a project created after the first sync would never adopt its sessions.
  const resolveProjectId = (cwd: string | undefined): string | null => {
    if (!cwd || typeof engine.resolveProjectIdByCwd !== "function") return null;
    try {
      return engine.resolveProjectIdByCwd(cwd);
    } catch {
      return null;
    }
  };

  // v3.1 P1-1: explicit re-binding lifts the retirement tombstone only when an ACTIVE membership
  // currently points at the session (e.g. bindMembershipSession). No binding => tombstone holds.
  const hasActiveMembership = (sessionUid: string): boolean => {
    if (!sessionUid || typeof engine.findMembershipsBySessionUid !== "function") return false;
    try {
      const res = engine.findMembershipsBySessionUid(sessionUid);
      return Boolean(res && res.ok && Array.isArray(res.data) && res.data.length > 0);
    } catch {
      return false;
    }
  };

  for (const item of items) {
    if (signal?.aborted) break;
    if (!item || typeof item !== "object") continue;
    const sid = typeof item.sessionId === "string" ? item.sessionId.trim() : "";
    if (!sid) continue;
    // v2.8: 子代理行一律不碰（数据保留，分类由 host 承担；不复活、不写任何 flag）。
    if (detectSubagentFromHostRecord(item).isSubagent) {
      skippedSubagentOrBlank += 1;
      continue;
    }
    // 空壳根会话：不入库、不复活；历史已同步过的行镜像为 host_blank=1，默认读路径隐藏。
    if (item.blank === true) {
      const existingBlank = readExisting(sid);
      if (existingBlank && existingBlank.hostBlank !== true) {
        markHostFlags(sid, { blank: true });
      }
      skippedSubagentOrBlank += 1;
      continue;
    }
    // 已归档根会话：同上，镜像为 host_archived=1。
    if (archivedSet.has(sid)) {
      const existingArchived = readExisting(sid);
      if (existingArchived && existingArchived.hostArchived !== true) {
        markHostFlags(sid, { archived: true });
      }
      skippedArchived += 1;
      continue;
    }
    const rawTitle = item.projections?.values?.title;
    const title = typeof rawTitle === "string" && rawTitle.trim().length > 0 ? rawTitle.trim() : undefined;
    const cwd = typeof item.cwd === "string" && item.cwd.trim().length > 0 ? item.cwd.trim() : undefined;
    const desiredStatus = item.running ? "active" : "idle";

    // v2.6 zero-write fast path: only write when one of the three projected fields really changed.
    const existing = readExisting(sid);
    // v3.1 P1-1: a locally retired role session is a tombstone. Even if its DSH session is still
    // live (archive failed / not synced yet / user unarchived it), NEVER write status active/idle
    // and never let upsertSession auto-adopt a project by cwd. Keep the local closed row (and clear
    // a stale host_archived mirror so we never claim it is archived when the host says it is not).
    if (
      existing
      && existing.status === "closed"
      && isRoleRetirementCloseReason(existing.closeReason)
      && !hasActiveMembership(existing.sessionUid)
    ) {
      if (existing.hostArchived) markHostFlags(sid, { archived: false });
      skippedRetired += 1;
      continue;
    }
    if (existing && (existing.hostArchived || existing.hostBlank)) {
      // 会话重新可见：先清掉可见性标志，再走正常 upsert 刷新投影字段（不跳过写）。
      markHostFlags(sid, { archived: false, blank: false });
    } else if (
      existing
      && existing.status === desiredStatus
      && (existing.title ?? null) === (title ?? null)
      && (existing.cwd ?? null) === (cwd ?? null)
      && (existing.projectId !== null || resolveProjectId(cwd) === null)
    ) {
      skippedUnchanged += 1;
      synced += 1;
      continue;
    }

    const res = engine.upsertSession({
      host: "dsh",
      sessionId: sid,
      cwd,
      title,
      status: desiredStatus,
    });
    if (res.ok) synced += 1;
  }

  return { synced, skippedArchived, skippedSubagentOrBlank, skippedRetired, skippedUnchanged };
}

/**
 * Resolves the canonical SuperFish data directory without splitting across junctioned home paths:
 *  1. explicit `config.dataDir`
 *  2. `process.env.SUPERFISH_DATA_DIR`
 *  3. `process.env.DSH_HOME` -> `join(dirname(resolve(DSH_HOME)), ".dsh-data", "superfish")`
 *  4. `realpathSync(join(homedir(), ".dsh"))` -> `join(dirname(realDshDir), ".dsh-data", "superfish")`
 *     (automatically follows `~/.dsh` NTFS junction to the real DSH root parent)
 *  5. fallback `join(homedir(), ".dsh-data", "superfish")`
 */
export function resolveDefaultDataDir(explicit?: string): string {
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return resolve(explicit);
  }
  const envDir = process.env.SUPERFISH_DATA_DIR;
  if (typeof envDir === "string" && envDir.trim().length > 0) {
    return resolve(envDir);
  }
  return join(dirname(resolveDshHomeDir()), ".dsh-data", "superfish");
}

/** Existing host-authenticated human actor id used by the MIT app elsewhere. */
const COMPANION_V2_OWNER_ID = "owner";
/**
 * Host-side auto-summary poll cadence. The timer is allocated only when an owner policy row is
 * explicitly enabled, always `.unref()`ed, and cleared on dispose/disable. Each tick performs at
 * most one generation and re-reads the policy, so disabling takes effect without a restart.
 */
export const COMPANION_SUMMARY_AUTO_POLL_INTERVAL_MS = 60_000;

interface CompanionV2HostRuntime {
  readonly contextV2: CompanionContextV2Options;
  /** Gate1 P1-1 owner-only self-revision service over the same opt-in V2 stores. */
  readonly self: CompanionSelfService;
  /** Owner-approved core memory over the same control DB / owner; wired into contextV2. */
  readonly coreMemory: CompanionCoreMemoryStore;
  /** Host-written thread summaries over the same control DB / owner; wired into contextV2. */
  readonly threadSummaries: CompanionThreadSummaryStore;
  /** Owner-gated read/write/capability service over the same stores. */
  readonly coreMemoryService: CompanionCoreMemoryService;
  /** Manual owner-triggered summary orchestration over the summary/companion stores. */
  readonly threadSummaryService: CompanionThreadSummaryService;
  /** Owner-manual summary-candidate store (side table; never context). */
  readonly summaryCandidateStore: CompanionSummaryCandidateStore;
  /** Owner-manual summary-candidate orchestration over the candidate/summary/companion stores. */
  readonly summaryCandidateService: CompanionSummaryCandidateService;
  /** Owner-manual self-revision suggestion store (side table; never context). */
  readonly selfSuggestionStore: CompanionSelfSuggestionStore;
  /** Owner-manual self-revision suggestion orchestration over the suggestion/summary/self stores. */
  readonly selfSuggestionService: CompanionSelfSuggestionService;
  /** Owner-only opt-in auto-summary policy store over the same control DB / bound owner. */
  readonly summaryAutoPolicy: CompanionSummaryAutoPolicyStore;
  /** Single-flight auto-summary scheduler; reads policy on each tick and is in-memory only. */
  readonly summaryAutoScheduler: CompanionSummaryAutoScheduler;
  /** Owner-triggered forget propagation over the same control DB / owner stores. */
  readonly forgetService: CompanionForgetService;
  /** Append-only forget audit (ids/counts/codes only) over the same control DB. */
  readonly forgetAuditStore: CompanionForgetAuditStore;
  /** Append-only model-call audit over the same control DB (ids/enums/counts/times only). */
  readonly modelCallAuditStore: CompanionModelCallAuditStore;
  /** Read-only provenance view over the same control DB (no writes, no migration). */
  readonly provenanceView: CompanionProvenanceView;
  /** Tool-capability registry over the same control DB / bound owner (catalog starts empty). */
  readonly capabilityRegistry: CompanionCapabilityRegistryStore;
  /** Safe owner-configuration projection over the capability registry; no executor. */
  readonly toolCapabilitiesService: CompanionToolCapabilitiesService;
  /** Host-internal read-only Gateway over the registry; never wired to HTTP or a model loop. */
  readonly capabilityGateway: CompanionCapabilityGateway;
  /** Host-internal capability grant ledger (single-use grant store backed by control DB). */
  readonly capabilityGrantStore: CompanionCapabilityGrantStore;
  /** Host-internal owner-approval request ledger store (control database, migration 0043 / v58). */
  readonly capabilityGrantRequestStore: CompanionCapabilityGrantRequestStore;
  /** Owner-approval request service; the only submit/decide/redeem orchestrator for grant requests. */
  readonly capabilityGrantRequestService: CompanionCapabilityGrantRequestService;
  /** 3.0 P0-06 persistent ticket execution pump runtime over the same control DB. */
  readonly capabilityTicketRuntime?: CompanionCapabilityTicketExecutionRuntime;
  /** Optional read-only tool loop; constructed only when companion-v2.json sets toolLoop.enabled:true. */
  readonly companionToolLoop?: CompanionToolLoop;
  /** Optional host runner paired with the tool loop; constructed only together with it. */
  readonly companionToolLoopRunner?: CompanionToolLoopRunner;
  /** P5-A-0 shadow-proposal slice; constructed only when companion-v2.json autonomy.enabled:true. */
  readonly companionAutonomyStore?: CompanionAutonomyStore;
  readonly companionAutonomyScheduler?: CompanionAutonomyPulseScheduler;
  readonly companionAutonomyInbox?: CompanionAutonomyProposalInboxService;
  readonly stream?: {
    readonly broker: CompanionTurnStreamBroker;
    readonly cancellation: CompanionTurnCancellationRegistry;
  };
}

/**
 * 3.0 P0-06 — host-side assembly for the persistent capability execution pump.
 *
 * `CompanionCapabilityGrantRequestService` only enqueues a durable
 * `sf_capability_execution_commands` row when an owner-approved ticket is consumed; the command
 * is executed exactly once by this pump. The handler executor is a controlled PEP:
 * `gateway.executeTicketAuthorized` re-checks the live manifest/policy and the shared budget
 * before calling the capability handler with the ticket's persisted arguments.
 */
export interface CompanionCapabilityTicketExecutionRuntimeOptions {
  readonly db: SqlDatabase;
  readonly registryStore: CompanionCapabilityRegistryStore;
  readonly gateway: CompanionCapabilityGateway;
  readonly now?: () => string;
}

export interface CompanionCapabilityTicketExecutionRuntime {
  readonly ticketStore: ApprovalTicketStore;
  readonly pump: CapabilityExecutionPump;
  runOnce(): Promise<{ claimed: number; succeeded: number; failed: number }>;
  tick(): Promise<{ claimed: number; succeeded: number; failed: number }>;
  startup(): Promise<void>;
  kick(): void;
  dispose(): void;
  isDisposed(): boolean;
}

export function createCompanionCapabilityTicketExecutionRuntime(
  options: CompanionCapabilityTicketExecutionRuntimeOptions,
): CompanionCapabilityTicketExecutionRuntime {
  const now = options.now ?? (() => new Date().toISOString());
  const ticketStore = new ApprovalTicketStore(options.db, { now });
  let disposed = false;
  // C1 (N-01/N-02): `legacyRunningAtBoot` is a small per-runtime snapshot, captured synchronously
  // at the top of startup() before this runtime's pump can claim anything. The 2s tick may only
  // converge rows in this set (single-row targeted UPDATE) — never a whole-table age scan, so a
  // command this runtime claimed and is still running can never be aged out mid-flight.
  const legacyRunningAtBoot = new Map<string, number>();
  let legacyRunningBootCaptured = false;
  const captureLegacyRunningAtBoot = (): void => {
    if (legacyRunningBootCaptured) return;
    legacyRunningBootCaptured = true;
    try {
      for (const snapshot of ticketStore.listRunningCommandSnapshots()) {
        legacyRunningAtBoot.set(snapshot.commandId, snapshot.updatedAtMs);
      }
    } catch { /* snapshot best-effort; startup's reconcile call still runs */ }
  };
  const sweepLegacyRunningAtBoot = (): void => {
    if (legacyRunningAtBoot.size === 0) return;
    const nowMs = Date.parse(now());
    if (!Number.isFinite(nowMs)) return;
    for (const [commandId, updatedAtMs] of Array.from(legacyRunningAtBoot.entries())) {
      const current = ticketStore.getCommand(commandId);
      if (!current || current.state !== "running") {
        legacyRunningAtBoot.delete(commandId);
        continue;
      }
      if (nowMs - updatedAtMs < DEFAULT_STALE_RUNNING_MS) continue;
      let changed = 0;
      try {
        changed = ticketStore.reconcileLegacyRunningCommand(commandId, now(), DEFAULT_STALE_RUNNING_MS);
      } catch { continue; /* next tick retries */ }
      if (changed > 0) legacyRunningAtBoot.delete(commandId);
    }
  };
  const handlerExecutor: CapabilityCommandHandlerExecutor = async (args, context) => {
    const result = await options.gateway.executeTicketAuthorized(context.capabilityId, {
      scope: context.scope ?? "",
      args,
      now: now(),
    });
    if (!result.ok) {
      const error = new Error(result.code) as Error & { code: string };
      error.code = result.code;
      throw error;
    }
    if (result.data.outcome !== "executed") {
      const error = new Error("CAPABILITY_UNSUPPORTED") as Error & { code: string };
      error.code = "CAPABILITY_UNSUPPORTED";
      throw error;
    }
    return result.data.output;
  };
  const pump = new CapabilityExecutionPump({ store: ticketStore, handlerExecutor, now, shouldStop: () => disposed });

  // Y1: single in-flight Promise mutex — the 2s timer, kick() and startup() all go through
  // runOnce(); a tick that arrives while a pass is running joins that same Promise (never a
  // second concurrent pump.runOnce over the same store).
  let inFlight: Promise<{ claimed: number; succeeded: number; failed: number }> | null = null;
  const runOnce = (): Promise<{ claimed: number; succeeded: number; failed: number }> => {
    if (disposed) return Promise.resolve({ claimed: 0, succeeded: 0, failed: 0 });
    if (inFlight !== null) return inFlight;
    let current: Promise<{ claimed: number; succeeded: number; failed: number }> | null = null;
    current = (async () => {
      try {
        return await pump.runOnce();
      } finally {
        if (inFlight === current) inFlight = null;
      }
    })();
    inFlight = current;
    return current;
  };
  const tick = async (): Promise<{ claimed: number; succeeded: number; failed: number }> => {
    if (disposed) return { claimed: 0, succeeded: 0, failed: 0 };
    try { sweepLegacyRunningAtBoot(); } catch { /* next tick retries */ }
    try { ticketStore.sweepExpiredTickets(now()); } catch { /* next tick retries */ }
    return await runOnce();
  };
  let startupJob: Promise<void> | null = null;
  const startup = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    // C1: synchronous and before any claim this runtime could start — every running row seen
    // here belongs to the previous (exited) runtime and enters the bounded legacy set only.
    captureLegacyRunningAtBoot();
    if (startupJob === null) {
      startupJob = (async () => {
        if (disposed) return;
        ticketStore.reconcileStaleRunningCommands(now());
        ticketStore.sweepExpiredTickets(now());
        ticketStore.cleanupLegacyOpenGrants(now());
        await runOnce();
      })();
    }
    return startupJob;
  };
  const kick = (): void => {
    if (disposed) return;
    queueMicrotask(() => {
      if (disposed) return;
      void runOnce().catch(() => { /* surfaced by next tick */ });
    });
  };
  const dispose = (): void => { disposed = true; };
  return { ticketStore, pump, runOnce, tick, startup, kick, dispose, isDisposed: () => disposed };
}

/** Synthetic side-effect-free seams accepted only by `applyForTest` (never by plugin config). */
export interface AgentLinkHostTestSeams {
  readonly acpPool?: AcpClientPoolLike;
  readonly discoverMetadata?: (
    selections: AgentLinkSelections,
  ) => Promise<readonly LinkDiscovery[]> | readonly LinkDiscovery[];
}

function bootRuntime(
  ctx: HostContextLike,
  config: SuperfishPluginConfig = {},
  defaultAllowLocalOwner: boolean = false,
  testSeams?: AgentLinkHostTestSeams,
): SuperfishRuntimeHandle {
  const dataDir = resolveDefaultDataDir(config.dataDir);
  // Default OFF: a missing / disabled / invalid local file leaves the legacy runtime byte-code
  // path untouched. Warnings carry only a fixed code, never raw file text or the file path.
  const companionV2Config = loadCompanionV2Config(dataDir);
  const companionToolLoopConfigService = new CompanionToolLoopConfigService(dataDir);
  const companionRuntimeConfigService = new CompanionRuntimeConfigService(dataDir);
  if (!companionV2Config.enabled && companionV2Config.reason === "invalid") {
    ctx.logger?.warn?.(
      `[dsh-superfish] Companion V2 本地配置无效（${companionV2Config.code ?? "invalid"}），已保持旧路径。`,
    );
  }
  const prefix = config.panelApiPrefix ?? DEFAULT_PANEL_API_PREFIX;
  // Wave2 outbox reconciliation boundary: only rows created before this boot can be orphans.
  const outboxBootIso = new Date().toISOString();
  const allowUnauthenticatedLocalOwner =
    config.allowUnauthenticatedLocalOwner ?? defaultAllowLocalOwner;
  try {
    const pluginBuild = readPluginBuildInfo();
    ctx.logger?.info?.(
      `[dsh-superfish] plugin v${pluginBuild.packageVersion} · build ${pluginBuild.buildId} · commit ${pluginBuild.gitCommit} · dirty=${pluginBuild.gitDirty === null ? "unknown" : String(pluginBuild.gitDirty)} · builtAt=${pluginBuild.builtAt}`,
    );
  } catch {
    /* build identity logging must never block boot */
  }

  let storage: SqliteStorage;
  try {
    storage = SqliteStorage.open({
      dataDir,
      ...(config.memoryAccessRetention !== undefined ? { memoryAccessRetention: config.memoryAccessRetention } : {}),
    });
  } catch (err) {
    if (err instanceof DirLockError) {
      const holderPid = err.holder?.pid ?? "未知";
      const holderHost = err.holder?.host ?? "未知";
      const holderAt = err.holder?.acquiredAt ?? "未知";
      const hint =
        `[dsh-superfish] 数据目录锁冲突（${dataDir}）：当前被另一进程占用（PID=${String(holderPid)}，主机=${holderHost}，加锁时间=${holderAt}）。`
        + `请先关闭占用该目录的其他 DSH / 预览进程，避免双进程并发写库损坏数据。`;
      if (typeof ctx.logger?.error === "function") {
        ctx.logger.error(hint);
      } else {
        console.error(hint);
      }
    }
    throw err;
  }

  let disposed = false;
  const isDisposed = (): boolean => disposed;

  /**
   * v3.1 P1-1 host retirement bridge: durably archive the DSH session and ask providers to stop
   * its activity (`workspaceRegistry.archiveSession(id, { stopActivity: true })`, DSH 0.3.0-rc.2).
   * Runs inside `agents.withoutInitiator` when available so background compensations never inherit
   * an active caller turn. Unknown sessions resolve as `missing` (benign); real failures throw and
   * are recorded by the engine as outcome `failed` without rolling back the local tombstone.
   */
  const archiveHostSessionForRoleRetirement = async (
    hostSessionId: string,
    reason: string,
  ): Promise<HostSessionArchiveHookResult> => {
    const clean = typeof hostSessionId === "string" ? hostSessionId.trim() : "";
    if (!clean) return { status: "missing" };
    const registry = safeService<DshWorkspaceRegistryFullLike>(ctx, "workspaceRegistry");
    if (!registry || typeof registry.archiveSession !== "function") {
      return { status: "unavailable", detail: "workspaceRegistry.archiveSession unavailable" };
    }
    const agents = safeService<DshAgentsRuntimeLike>(ctx, "agents");
    try {
      await runWithoutInitiator({ agents }, async () => {
        await registry.archiveSession!(clean, { stopActivity: true });
      });
      return { status: "archived" };
    } catch (err) {
      if (isUnknownHostSessionArchiveError(err)) return { status: "missing", detail: clean };
      const msg = err instanceof Error ? err.message : String(err);
      try {
        ctx.logger?.warn?.(
          `[dsh-superfish] role-session retirement: host archive failed (${clean}, reason=${reason}): ${msg}`,
        );
      } catch {
        /* logger must never mask the archive failure */
      }
      throw err;
    }
  };

  const engine = new SuperfishEngine(storage, {
    krDeliveryVerifier: createKrDeliveryVerifier({
      maxFileSizeBytes: resolveKrArtifactMaxBytes(config.krArtifactMaxBytes),
    }),
    retireHostSession: archiveHostSessionForRoleRetirement,
  });

  // First-run factory preset: on a brand-new empty data directory, seed the 10 BOTs,
  // their functions, executor seeds, deciders and budget once. Existing databases are untouched.
  // Process-level fail-closed bit for THIS boot: set only when the fresh-DB seed attempt fails
  // (or its fresh-DB probe could not complete). Legacy databases (`already_applied` /
  // `non_empty_db`) never set it. An explicit allow clears it and resumes background once.
  let firstRunGateFailedClosed = false;
  let firstRunFactoryApplied = false;
  const isFirstRunGateBlocked = (): boolean => firstRunGateFailedClosed || readFirstRunGatePending(storage);
  const safeSeedErrorCode = (value: unknown): string => {
    const raw = typeof value === "string" ? value.trim() : "";
    return /^[A-Z][A-Z0-9_]{1,63}$/.test(raw) ? raw : "FACTORY_PRESET_FAILED";
  };
  if (config.factoryPresetOnBoot !== false) {
    try {
      const seeded = engine.applyFactoryPresetOnFirstRun();
      if (!seeded.ok) {
        firstRunGateFailedClosed = true;
        ctx.logger?.warn?.(
          `[dsh-superfish] first-run factory seed failed code=${safeSeedErrorCode(seeded.code)}`,
        );
      } else if (seeded.data.reason === "probe_failed") {
        firstRunGateFailedClosed = true;
        ctx.logger?.warn?.(
          "[dsh-superfish] first-run factory seed failed code=FACTORY_PRESET_PROBE_FAILED",
        );
      } else if (seeded.data.applied) {
        firstRunFactoryApplied = true;
        ctx.logger?.info?.(
          `[dsh-superfish] 出厂预置已应用：${String(seeded.data.bots)} 个 BOT、${String(seeded.data.functionsPublished)} 项已发布职能、${String(seeded.data.functionsDraft)} 项未发布职能、${String(seeded.data.executorsSeeded)} 个执行器、${String(seeded.data.decidersSeeded)} 个决策器`,
        );
      }
    } catch (err) {
      firstRunGateFailedClosed = true;
      const code = safeSeedErrorCode(
        err !== null && typeof err === "object" ? (err as { readonly code?: unknown }).code : undefined,
      );
      ctx.logger?.warn?.(
        `[dsh-superfish] first-run factory seed failed code=${code}`,
      );
    }
  }
  const outbox = new EffectsOutbox();
  // IN-010: background auto-preflight for brewing proposals so mature proposals flow into triage automatically.
  const autoBrewingRunner = createEngineAutoBrewingRunner(engine, { flushEffects: (effects) => outbox.flush(effects) });
  if (typeof ctx.effect === "function") {
    // First-run gate: read live (never a boot snapshot) so an explicit allow resumes without restart.
    ctx.effect(() => { if (!isFirstRunGateBlocked()) autoBrewingRunner.start(); return () => autoBrewingRunner.stop(); }, "dsh-superfish:evolution-auto-brewing");
  }
  const panelEngine: EngineForPanel = engine;
  const runtimeEngine: EngineForRuntime = engine;
  const workerEngine: EngineForWorker = engine;
  const projectSecrets = createProjectSecretCodec();
  let library: LibraryService | undefined;
  try {
    library = new LibraryService(new LibraryStore(storage.controlDb, storage.memoryDb), storage, projectSecrets);
  } catch {
    ctx.logger?.error?.("[dsh-superfish] 项目资料初始化失败，请检查控制库状态。");
  }
  const toolsEngineProxy = createToolsEngineProxy(engine);

  // v3.2 Remote Stations: one production OpenSSH transport shared by the provisioner (probe /
  // initialize) and the relay (enqueue / status / fetch_artifact / ack). applyForTest defaults the
  // relay timer off; tests swapped the transport via setTransport(fake) and call pollAllOnce().
  const stationTransport = createOpenSshTransport({ logger: ctx.logger });
  const stationProvisioner = new StationProvisioner({
    transport: stationTransport,
    engine: runtimeEngine,
    logger: ctx.logger,
  });
  const stationRelay = new StationRelay({
    engine: runtimeEngine,
    transport: stationTransport,
    logger: ctx.logger,
    artifactsRoot: join(dataDir, "station-artifacts"),
  });
  // v3.8 Remote Avatar Phase1A core: feature flag defaults OFF. Worker v2/Relay inject their
  // AvatarRelayPort in the next milestone; with no relay the service still persists queued jobs
  // and outbox rows deterministically (pumpDispatchOnce reports TRANSPORT_UNAVAILABLE).
  const avatarService = new AvatarService({
    storage,
    config: { enabled: config.avatarEnabled === true, avatarRoot: join(dataDir, "avatar") },
  });
  // Runtime revision: only when the flag is ON do we construct the SSH transport port / background
  // runner. With the default OFF there is zero network, timer, or v1-path side effect.
  let avatarRelay: AvatarRelay | undefined;
  let avatarRuntimeRunner: AvatarRuntimeRunner | undefined;
  let avatarProvisioner: AvatarStationProvisioner | undefined;
  let avatarAssets: AvatarStationAssetProvider | undefined;
  if (config.avatarEnabled === true) {
    const avatarTransport = config.avatarTransport ?? createOpenSshAvatarTransport({ logger: ctx.logger });
    avatarProvisioner = config.avatarProvisioner ?? new AvatarStationProvisioner({ transport: avatarTransport });
    avatarAssets = config.avatarAssets ?? (() => resolveAvatarStationAssets(
      typeof config.avatarAssetRoot === "string" && config.avatarAssetRoot.trim()
        ? { assetRoot: config.avatarAssetRoot }
        : undefined,
    ));
    avatarRelay = new AvatarRelay({
      service: avatarService,
      transport: avatarTransport,
      avatarRoot: join(dataDir, "avatar"),
      logger: ctx.logger,
      resolveNode: (nodeId) => {
        const res = engine.getRuntimeNode(nodeId);
        if (!res.ok) return null;
        return {
          nodeId: res.data.nodeId, host: res.data.host, sshUser: res.data.sshUser,
          port: res.data.port, workDir: res.data.workDir, enabled: res.data.enabled,
        };
      },
    });
    avatarService.setRelay(avatarRelay);
    avatarRuntimeRunner = new AvatarRuntimeRunner({
      service: avatarService,
      relay: avatarRelay,
      logger: ctx.logger,
      ...(typeof config.avatarRunnerIntervalMs === "number" ? { intervalMs: config.avatarRunnerIntervalMs } : {}),
    });
  }

  // ── Corpus v3 Single-Writer Client & Multi-Host Backfill Scheduler ────────
  const initialLocations = storage.getStorageLocations();
  const corpusIngestClient = new CorpusIngestClient({
    corpusRoot: initialLocations.corpusRoot,
    preferDirect: config.corpusPreferDirect === true,
    // v2.6 cross-thread cache coherence: a committed corpus write bumps `corpusGen` immediately, so
    // every corpus-derived panel view (overview / analysis / graph / reconcile) is invalidated with
    // zero TTL guessing instead of waiting for the `PRAGMA data_version` fallback probe.
    onCorpusMutated: (writeSeq?: number) => {
      panelEngine.notifyCorpusMutated(writeSeq);
    },
  });

  let liveSessionPersistence: DshSessionPersistenceLike | null =
    safeService<DshSessionPersistenceLike>(ctx, "sessionPersistence");
  let liveSessionQuery: DshSessionQueryLike | null =
    safeService<DshSessionQueryLike>(ctx, "sessionQuery");

  const dynamicSessionPersistence: DshSessionPersistenceLike = {
    list() {
      if (liveSessionPersistence && typeof liveSessionPersistence.list === "function") {
        return liveSessionPersistence.list();
      }
      return [];
    },
    open(sessionId: string, mode?: "read" | "write" | string) {
      if (liveSessionPersistence && typeof liveSessionPersistence.open === "function") {
        return liveSessionPersistence.open(sessionId, mode);
      }
      return null;
    },
  };

  const dynamicSessionQuery: DshSessionQueryLike = {
    listSessions() {
      if (liveSessionQuery && typeof liveSessionQuery.listSessions === "function") {
        return liveSessionQuery.listSessions();
      }
      return [];
    },
    observeSession(sessionId: string, options?: { readonly projectionMode?: string }) {
      if (liveSessionQuery && typeof liveSessionQuery.observeSession === "function") {
        return liveSessionQuery.observeSession(sessionId, options);
      }
      return null;
    },
  };

  const savedTieringRes = panelEngine.getCorpusTieringConfig();
  const initialTiering = savedTieringRes.ok ? savedTieringRes.data : undefined;
  const savedAdaptersRes = panelEngine.listAdapterStates();
  const persistedAdapterStates = savedAdaptersRes.ok ? savedAdaptersRes.data : [];
  const persistedCustomPaths: Partial<Record<CorpusAdapterId, readonly string[]>> = {};
  const disabledAdapterIds = new Set<string>();
  for (const row of persistedAdapterStates) {
    if (!row.enabled) disabledAdapterIds.add(row.adapterId);
    const rawPaths = row.config?.customPaths;
    if (Array.isArray(rawPaths) && rawPaths.length > 0) {
      persistedCustomPaths[row.adapterId as CorpusAdapterId] = rawPaths.map(String).filter(Boolean);
    }
  }

  const agentLinkMirror = createAgentLinkMirror(storage.controlDb);
  const defaultHostAdapters = createDefaultHostAdapters({
    dsh: {
      sessionPersistence: dynamicSessionPersistence,
      sessionQuery: dynamicSessionQuery,
      agentLinkMirror,
    },
  });
  const initialEnabledAdapters = defaultHostAdapters
    .map((a) => a.id)
    .filter((id) => !disabledAdapterIds.has(id));

  const backfillScheduler = new CorpusBackfillScheduler(
    {
      adapters: defaultHostAdapters,
      resolveProjectIdByCwd: (cwd) => storage.resolveProjectIdByCwd(cwd),
      isAnalystSession: (_host, sessionId, parentSessionId) =>
        storage.isAnalystSessionId(sessionId)
        || (parentSessionId ? storage.isAnalystSessionId(parentSessionId) : false),
      isTombstoned: (host, sessionId) => storage.isCorpusSessionTombstoned(host, sessionId),
      // v2.6: one query per round (memoized per generation inside `SqliteStorage`) replaces the
      // ~4,500 per-file `sf_sessions` + `corpus_session` full scans that ate 200+ CPU seconds.
      getAnalystSessionKeySet: () => storage.getAnalystSessionKeySet(),
      getTombstoneKeySet: () => storage.getTombstoneKeySet(),
      listWatermarks: (host) => storage.listCorpusSourceWatermarks(host),
      emitBatch: (batch, priority) =>
        priority === "live"
          ? corpusIngestClient.enqueueLive(batch)
          : corpusIngestClient.enqueueBackfill(batch),
      markSessionShadowed: (host, sessionId, locs) =>
        corpusIngestClient.markSessionShadowed(host, sessionId, locs),
      // v2.7: persist per-adapter runtime counters. Before this, `sf_corpus_adapters` was written
      // only when a human edited adapter config, so every restart reset the panel's
      // "segments ingested / last sync" readings to zero while adapters kept scanning.
      onAdapterStatsPersist: (snap) => {
        panelEngine.upsertAdapterState({
          adapterId: snap.adapterId,
          displayName: snap.displayName,
          channelKind: snap.channelKind,
          status: snap.status,
          lastSyncAt: snap.lastSyncAt,
          lastError: snap.lastError ?? undefined,
          sessionsTracked: snap.sessionsTracked,
          segmentsIngested: snap.segmentsIngested,
        });
      },
    },
    {
      config: {
        includeReasoning: initialTiering?.includeReasoning ?? false,
        includeToolSummaries: true,
        customPaths: persistedCustomPaths,
      },
      enabledAdapters: initialEnabledAdapters,
    },
  );

  // v2.7: the missing executor for Route A's four-tier storage. `foldExpiredToolSummaries()` and
  // `rollColdVolume()` were only reachable through the human-triggered `POST /corpus/tiering`
  // route, so `corpus_volumes` stayed at 0 rows and no cold volume was ever sealed. This drives
  // the same primitives on a low-priority timer through the single-writer ingest client.
  const tieringScheduler = new CorpusTieringScheduler(
    {
      ingestClient: corpusIngestClient,
      getConfig: () => {
        const res = panelEngine.getCorpusTieringConfig();
        return res.ok ? res.data : DEFAULT_CORPUS_TIERING_CONFIG;
      },
      warn: (message) => {
        ctx.logger?.warn?.(message);
      },
      onRoundComplete: (summary) => {
        ctx.logger?.info?.(
          `[corpus-tiering] rolled=${summary.rolled?.rolled === true}`
            + ` volume=${summary.rolled?.volume?.volumeId ?? "-"}`
            + ` foldedSegments=${summary.folded?.segmentsDeleted ?? 0}`
            + (summary.failure ? ` failure=${summary.failure}` : ""),
        );
      },
    },
    {
      enabled: true,
    },
  );

  // Wire managed storage relocation hooks so moving `corpusRoot` cleanly quiesces
  // both backfill scheduler and single-writer worker with zero file lock contention.
  storage.setCorpusRelocationHooks({
    onQuiesce: async () => {
      await backfillScheduler.pauseForRelocation();
      // Stop tiering before the single writer closes: an in-flight cold-volume copy owns the
      // worker, so quiescing order matters (schedulers first, writer last).
      await tieringScheduler.pauseForRelocation();
      await corpusIngestClient.pauseAndCloseForRelocation();
    },
    onResume: async (newCorpusRoot: string) => {
      await corpusIngestClient.resumeAtNewRoot(newCorpusRoot);
      backfillScheduler.resumeAfterRelocation();
      tieringScheduler.resumeAfterRelocation();
    },
  });

  // Per-session ephemeral live extraction state (capped to prevent unbounded memory growth)
  const liveToolCallCaches = new Map<string, Map<string, DshToolCallMemo>>();
  const liveToolResultSeqs = new Map<string, Set<number>>();
  const liveDialogueSeqs = new Map<string, Set<number>>();
  const getLiveSessionState = (sessionId: string): {
    readonly toolCallCache: Map<string, DshToolCallMemo>;
    readonly toolResultSeqs: Set<number>;
    readonly dialogueSeqs: Set<number>;
  } => {
    let toolCallCache = liveToolCallCaches.get(sessionId);
    if (!toolCallCache) {
      if (liveToolCallCaches.size >= 500) {
        const oldest = liveToolCallCaches.keys().next().value;
        if (oldest !== undefined) {
          liveToolCallCaches.delete(oldest);
          liveToolResultSeqs.delete(oldest);
          liveDialogueSeqs.delete(oldest);
        }
      }
      toolCallCache = new Map();
      liveToolCallCaches.set(sessionId, toolCallCache);
      liveToolResultSeqs.set(sessionId, new Set());
      liveDialogueSeqs.set(sessionId, new Set());
    }
    return {
      toolCallCache,
      toolResultSeqs: liveToolResultSeqs.get(sessionId)!,
      dialogueSeqs: liveDialogueSeqs.get(sessionId)!,
    };
  };

  const sessionRuntime = new SessionRuntime({
    engine: runtimeEngine,
    outbox,
    batchDelayMs: config.sessionBatchDelayMs,
    logger: ctx.logger,
    isAnalystSession: (hostSid, parentHostSid) =>
      storage.isAnalystSessionId(hostSid)
      || (parentHostSid ? storage.isAnalystSessionId(parentHostSid) : false),
    onCorpusLiveEvent: (sessionMeta: DshSessionMetaLike, event: DshEventLike) => {
      if (disposed) return;
      const sid = sessionMeta.sessionId.trim();
      if (!sid || storage.isCorpusSessionTombstoned("dsh", sid)) return;
      const { toolCallCache, toolResultSeqs, dialogueSeqs } = getLiveSessionState(sid);
      const tierCfg = panelEngine.getCorpusTieringConfig();
      const includeReasoning = tierCfg.ok ? tierCfg.data.includeReasoning : false;
      const extracted = extractDshLiveEvent(sessionMeta, event, {
        includeReasoning,
        includeToolSummaries: true,
        ingestMode: "live",
        toolCallCache,
        toolResultSeqs,
        dialogueSeqs,
        agentLinkMirror,
      });
      if (extracted.shadowLocs.length > 0) {
        void corpusIngestClient.markSessionShadowed("dsh", sid, extracted.shadowLocs).catch((err) => {
          ctx.logger?.warn?.(
            `[dsh-superfish] markSessionShadowed failed (${sid}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      if (extracted.segments.length === 0) return;
      if (library && event.type === "user/message") {
        // Only live DSH entries are eligible. Neither backfill nor a caller-provided
        // projectId / inferred cwd may authorize capture.
        void captureLibraryMessage(library, sessionMeta, event, extracted.segments[0]!, () => sessionRuntime.flushNow()).catch(() => {
          ctx.logger?.warn?.("[dsh-superfish] 项目资料自动收录失败，请检查项目归属和本机凭据保护服务。");
        });
      }
      const sessView = runtimeEngine.getSessionByHostId("dsh", sid);
      const liveSess = sessView.ok ? sessView.data : null;
      const resolvedCwd = extracted.cwdUpdate ?? sessionMeta.cwd ?? liveSess?.cwd ?? null;
      const resolvedProjectId = liveSess?.projectId ?? storage.resolveProjectIdByCwd(resolvedCwd);
      void corpusIngestClient
        .enqueueLive({
          session: {
            host: "dsh",
            sessionId: sid,
            title: extracted.titleUpdate ?? sessionMeta.title ?? liveSess?.title ?? null,
            cwd: resolvedCwd,
            projectId: resolvedProjectId,
            botId: liveSess?.botId ?? null,
            sessionUid: liveSess?.sessionUid ?? null,
            origin: sessionMeta.origin ?? (sessionMeta.parentSession ? "subagent" : "main"),
            parentSession: sessionMeta.parentSession ?? null,
            delegationDepth: sessionMeta.delegationDepth ?? (sessionMeta.parentSession ? 1 : 0),
            channelKind: "host_native",
            privacyTier: "owner_private",
            isAnalyst: false,
            startedAt: sessionMeta.createdAt ?? extracted.segments[0]!.occurredAt,
            lastEventAt: extracted.segments[extracted.segments.length - 1]!.occurredAt,
          },
          segments: extracted.segments,
          ingestMode: "live",
        })
        .catch((err) => {
          ctx.logger?.warn?.(
            `[dsh-superfish] live corpus enqueue failed (${sid}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    },
  });

  const onAnalystSessionMarked = (info: {
    readonly host: string;
    readonly sessionId: string;
    readonly sessionUid: string | null;
  }): void => {
    sessionRuntime.markAnalystSessionInMemory(info.sessionId);
    if (info.sessionUid) sessionRuntime.markAnalystSessionInMemory(info.sessionUid);
    void corpusIngestClient
      .markSessionAnalystMirror(info.host || "dsh", info.sessionId, true)
      .catch(() => {});
  };

  // Dynamic service holders so `AiTaskWorker` works seamlessly whether `llm` / `agentDefaultModel`
  // are present synchronously at boot or injected lazily via `ctx.inject(...)`.
  let liveLlm: DshLlmRuntimeLike | null = safeService<DshLlmRuntimeLike>(ctx, "llm");
  let liveDefaultModel: DshAgentDefaultModelLike | null = safeService<DshAgentDefaultModelLike>(ctx, "agentDefaultModel");
  const agentsSvc = safeService<DshAgentsRuntimeLike>(ctx, "agents");

  const dynamicLlm: DshLlmRuntimeLike = {
    get stream() {
      return typeof liveLlm?.stream === "function" ? liveLlm.stream.bind(liveLlm) : undefined;
    },
    get listProviders() {
      return typeof liveLlm?.listProviders === "function" ? liveLlm.listProviders.bind(liveLlm) : undefined;
    },
    get listModels() {
      return typeof liveLlm?.listModels === "function" ? liveLlm.listModels.bind(liveLlm) : undefined;
    },
    get isModelInCatalog() {
      return typeof liveLlm?.isModelInCatalog === "function" ? liveLlm.isModelInCatalog.bind(liveLlm) : undefined;
    },
    get withoutInitiator() {
      return typeof liveLlm?.withoutInitiator === "function" ? liveLlm.withoutInitiator.bind(liveLlm) : undefined;
    },
  };

  const dynamicDefaultModel: DshAgentDefaultModelLike = {
    get currentSelection() {
      return typeof liveDefaultModel?.currentSelection === "function"
        ? liveDefaultModel.currentSelection.bind(liveDefaultModel)
        : undefined;
    },
  };

  const aiWorker = new AiTaskWorker({
    engine: workerEngine,
    llm: dynamicLlm,
    agents: agentsSvc,
    agentDefaultModel: dynamicDefaultModel,
    outbox,
  });

  const analysisRunner = new AnalysisRunner({
    engine: workerEngine,
    llm: dynamicLlm,
    agents: agentsSvc,
    agentDefaultModel: dynamicDefaultModel,
    outbox,
    maxLlmCallsPerBatch: config.analysisMaxLlmCallsPerBatch,
  });
  // Reap any orphaned `running` batches left behind by a prior host exit
  analysisRunner.reapStaleRunningBatches();

  const analysisAutoRunner = new AnalysisAutoRunner({
    engine: panelEngine,
    analysisRunner,
    maxBatches: config.analysisAutoMaxBatches,
    maxNoProgressBatches: config.analysisAutoMaxNoProgressBatches,
    maxDurationMs: config.analysisAutoMaxDurationMs,
  });

  const channelNotifier = new ChannelNotifier({ engine: panelEngine });
  let liveSessionController: DshSessionControllerFullLike | null = safeService<DshSessionControllerFullLike>(
    ctx,
    "sessionController",
  );
  let liveWorkspaceRegistry: DshWorkspaceRegistryFullLike | null = safeService<DshWorkspaceRegistryFullLike>(
    ctx,
    "workspaceRegistry",
  );
  let liveAgentPresets: DshAgentPresetsLike | null = safeService<DshAgentPresetsLike>(ctx, "agentPresets");

  const getSessionController = (): DshSessionControllerFullLike | null =>
    liveSessionController ?? safeService<DshSessionControllerFullLike>(ctx, "sessionController");
  const getWorkspaceRegistry = (): DshWorkspaceRegistryFullLike | null =>
    liveWorkspaceRegistry ?? safeService<DshWorkspaceRegistryFullLike>(ctx, "workspaceRegistry");
  // Agent Link host assembly: one construction per boot; mirrors/relay/command/runtime share
  // the same control DB and the same mirror instance used by corpus extraction/backfill.
  const agentLinkHost = createAgentLinkHostAssembly({
    ctx,
    controlDb: storage.controlDb,
    engine,
    getSessionController,
    getWorkspaceRegistry,
    remoteAccessAllows: (sessionId) => {
      const remoteAccess = safeService<{ allows?: (query: { kind: "session"; id: string }) => boolean }>(ctx, "remoteAccess");
      return remoteAccess !== null && typeof remoteAccess.allows === "function"
        ? remoteAccess.allows({ kind: "session", id: sessionId }) === true
        : true;
    },
    mirror: agentLinkMirror,
    ...(config.agentLinkLocalConnectors !== undefined
      ? { localConnectors: config.agentLinkLocalConnectors }
      : {}),
    // Production wiring only: test seams keep the legacy connector tests untouched. The ports
    // are inert until an explicit owner probe/pairing; nothing is created at boot.
    ...(testSeams === undefined
      ? {
          localPorts: {
            workbuddy: createWorkBuddyLocalPort({ root: join(dataDir, "agent-link", "workbuddy") }),
            zcode: createZCodeLocalPort({ root: join(dataDir, "agent-link", "zcode") }),
          },
        }
      : {}),
    ...(testSeams !== undefined && (testSeams.acpPool !== undefined || testSeams.discoverMetadata !== undefined)
      ? {
          drivers: {
            ...(testSeams.acpPool !== undefined ? { acpPool: testSeams.acpPool } : {}),
            ...(testSeams.discoverMetadata !== undefined
              ? {
                  discoverMetadata: async (selections: AgentLinkSelections) =>
                    await testSeams.discoverMetadata!(selections),
                }
              : {}),
          },
        }
      : {}),
  });
  const getAgentPresets = (): DshAgentPresetsLike | null =>
    liveAgentPresets ?? safeService<DshAgentPresetsLike>(ctx, "agentPresets");
  const getAgents = (): DshAgentsRuntimeLike | null =>
    agentsSvc ?? safeService<DshAgentsRuntimeLike>(ctx, "agents");
  const getLlmCatalog = (): DshLlmRuntimeLike | null =>
    (liveLlm ?? safeService<DshLlmRuntimeLike>(ctx, "llm")) ? dynamicLlm : null;

  // ADR-2 thin delegation ledger coordinator (zero UI / zero new form). Delivery reuses the ONE
  // existing local session prompt path (`steeringDispatcher.promptSession`: archived / model
  // readiness / initiator guards stay in force). No room broadcast and no remote channel.
  // Constructed before the dispatcher so the dispatcher's optional `delegationIntake` bridge can
  // be wired at construction; the promptSession closure is only invoked after boot completes.
  const delegationStore = new M1DelegationsStore(storage.controlDb);
  const delegationCoordinator: DelegationCoordinator = new DelegationCoordinator({
    store: delegationStore,
    promptSession: (params) => steeringDispatcher.promptSession(params),
    appendEvent: (input) => storage.appendEvent({
      type: input.type,
      actor: input.actor,
      subject: input.subject,
      payload: input.payload,
      refs: input.refs,
      traceId: input.traceId,
    }),
    // ADR-4 silent real-outcome sampling on delegation settlement (best-effort, never blocks).
    onDelegationSettled: (info) => {
      if (!info.botId) return;
      try {
        sampleSilentOutcomes(storage, {
          projectId: info.projectId,
          botIds: [info.botId],
          success: info.success,
          cause: "delegation_done",
          executionId: info.executionId,
          record: (functionId, success, note, actor, options) =>
            engine.recordFunctionOutcome(functionId, success, note, actor, options),
        });
      } catch (err) {
        ctx.logger?.warn?.(
          `[dsh-superfish] silent outcome sampling failed for delegation ${info.delegationId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    logger: ctx.logger,
    autoWakeEnabled: config.delegationAutoWake !== false,
  });

  const steeringDispatcher: SteeringDispatcher = new SteeringDispatcher({
    getSessionController,
    getWorkspaceRegistry,
    getAgentPresets,
    getAgents,
    getLlm: getLlmCatalog,
    subscribeSessionEvents: (handler) => {
      if (typeof ctx.on !== "function") return () => {};
      try {
        const off = ctx.on("session/event", (session: unknown, event: unknown) => {
          try {
            const sessionId = extractHostSessionId(session);
            if (!sessionId || !event || typeof event !== "object") return;
            const ev = event as Record<string, unknown>;
            const type = typeof ev.type === "string" ? ev.type : "";
            if (!type) return;
            const seq = typeof ev.seq === "number" ? ev.seq : undefined;
            const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : {};
            handler({ sessionId, type, seq, data });
          } catch {
            /* observer failures must never affect the host event bus */
          }
        });
        return typeof off === "function" ? off : () => {};
      } catch {
        return () => {};
      }
    },
    engine: runtimeEngine,
    outbox,
    logger: ctx.logger,
    onRemoteTaskEnqueued: (task) => {
      try {
        stationRelay.kick(task.nodeId ?? undefined);
      } catch {
        /* a wake-up hint must never break dispatch */
      }
    },
    // ADR-2: deterministic auto-intake + event-sourced dispatch/receipt outcomes for the ledger.
    // Fire-and-record only; recipient resolution / hop limit / permissions are unchanged.
    delegationIntake: delegationCoordinator,
    getAvatarEndpointRoute: (membershipId) => avatarService.getEndpointRoutingSnapshot(membershipId),
    // P0-13 wiring: SQLite-backed atomic delivery claims (M1DelegationsStore implements the port).
    deliveryClaims: delegationStore,
  });

  const collectAllowedProjectRoots = (): readonly string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    const pushRoot = (p: string | null | undefined): void => {
      const clean = typeof p === "string" ? p.trim() : "";
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      out.push(clean);
    };
    const projsRes = panelEngine.listProjects();
    if (projsRes.ok) {
      for (const proj of projsRes.data) {
        pushRoot(proj.rootPath);
        const detail = panelEngine.getProjectDetail(proj.key);
        if (detail.ok) {
          for (const root of detail.data.roots ?? []) {
            pushRoot(root.path);
          }
        }
      }
    }
    return out;
  };

  const captureExecutorTurnToCorpus = (record: ExecutorCaptureRecord): void => {
    if (disposed) return;
    const host = `cli:${record.kind}`;
    const sessionId = `exec_${record.executorId}_${record.traceId}`;
    const projectId = storage.resolveProjectIdByCwd(record.cwd);
    const segments: CorpusSegmentInput[] = [];

    const cmdText = [record.command, ...record.args].join(" ").trim();
    if (cmdText) {
      segments.push({
        host,
        sessionId,
        loc: "cmd=1",
        part: 0,
        role: "user",
        occurredAt: record.startedAt,
        text: `CLI 执行器派发指令：${cmdText}`,
        recordKind: "dialogue",
        sourceKind: "cli_dispatch",
        speakerId: record.actorId,
        ingestMode: "live",
      });
    }
    const outputParts: string[] = [];
    if (record.stdout.trim()) outputParts.push(record.stdout.trim());
    if (record.stderr.trim()) outputParts.push(`[stderr]\n${record.stderr.trim()}`);
    const combinedOutput = outputParts.join("\n\n").trim();
    if (combinedOutput) {
      segments.push({
        host,
        sessionId,
        loc: "out=1",
        part: 0,
        role: "assistant",
        occurredAt: record.finishedAt,
        text: combinedOutput,
        recordKind: "dialogue",
        sourceKind: "cli_output",
        speakerId: record.executorId,
        ingestMode: "live",
      });
    }
    segments.push({
      host,
      sessionId,
      loc: "tool=1",
      part: 0,
      role: "tool",
      occurredAt: record.finishedAt,
      text: formatToolSummaryText({
        toolName: record.kind,
        status: record.exitCode === 0 ? "ok" : "error",
        target: record.cwd ?? record.command,
        argsSummary: record.args.join(" "),
        resultSummary: combinedOutput.slice(0, 100) || null,
        durationMs: record.durationMs,
        errorCode: record.exitCode !== null && record.exitCode !== 0 ? `exit_${String(record.exitCode)}` : null,
      }),
      recordKind: "tool_summary",
      sourceKind: "cli_executor",
      toolName: record.kind,
      toolStatus: record.exitCode === 0 ? "ok" : "error",
      ingestMode: "live",
    });

    void corpusIngestClient
      .enqueueLive({
        session: {
          host,
          sessionId,
          title: `外部执行器 ${record.executorId}`,
          cwd: record.cwd,
          projectId,
          botId: record.actorId,
          channelKind: "cli_executor",
          privacyTier: "project_shared",
          isAnalyst: false,
          startedAt: record.startedAt,
          lastEventAt: record.finishedAt,
        },
        segments,
        ingestMode: "live",
      })
      .catch((err) => {
        ctx.logger?.warn?.(
          `[dsh-superfish] CLI executor corpus capture failed (${record.executorId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  };

  const executorRunner = new ExternalExecutorRunner(panelEngine, {
    ...(config.strictExecutorProjectRoots !== false
      ? { allowedProjectRoots: collectAllowedProjectRoots }
      : {}),
    onExecutionComplete: captureExecutorTurnToCorpus,
  });
  const sessionSyncAbort = new AbortController();
  const syncCtxProxy: HostContextLike = {
    get(name: string): unknown {
      if (name === "sessionController") return getSessionController();
      if (name === "workspaceRegistry") return getWorkspaceRegistry();
      return safeService(ctx, name);
    },
  };
  let inFlightSessionSync: Promise<SyncHostSessionsResult> | null = null;
  let pendingSessionResync = false;
  const syncHostSessions = (scheduleFollowUpOnBusy: boolean = false): Promise<SyncHostSessionsResult> => {
    if (disposed) {
      return Promise.resolve({ synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0, skippedRetired: 0 });
    }
    if (inFlightSessionSync) {
      if (scheduleFollowUpOnBusy) pendingSessionResync = true;
      return inFlightSessionSync;
    }
    const run = (async (): Promise<SyncHostSessionsResult> => {
      let latest = await syncExistingHostSessions(syncCtxProxy, runtimeEngine, sessionSyncAbort.signal);
      while (pendingSessionResync && !disposed && !sessionSyncAbort.signal.aborted) {
        pendingSessionResync = false;
        latest = await syncExistingHostSessions(syncCtxProxy, runtimeEngine, sessionSyncAbort.signal);
      }
      return latest;
    })().finally(() => {
      if (inFlightSessionSync === run) {
        inFlightSessionSync = null;
      }
    });
    inFlightSessionSync = run;
    return run;
  };

  const disposeSessionRuntime = sessionRuntime.attach(ctx);
  const disposeAgentGuards = installAgentScopeGuards({ ctx, engine: runtimeEngine });
  const questionRouter = installQuestionWaterfall({
    ctx,
    engine: runtimeEngine,
    outbox,
    steeringDispatcher,
    pendingTimeoutMs: config.pendingQuestionTimeoutMs,
  });
  // 只旁听根 ctx 事件；不改变 waterfall 放行语义，也不把提醒正文写入数据库。
  // 仅桌宠导出启用时挂载：未启用时不注册任何告警监听、不产生告警/内存累积。
  // 提问不注册 user-questions/request 钩子，改为观察 questionRouter 真正放行给人类的请求
  // （observeHumanQuestions），绝不抢在治理路由前把 Leader/PM 静默拦截的提问误报为 waiting_answer。
  const sessionAlerts = new DshSessionAlerts();
  const sessionAlertsPlugin = process.env.SUPERFISH_DESKTOP_PRESENCE === "1"
    ? createDshSessionAlertsPlugin(ctx, sessionAlerts, { humanQuestionSource: questionRouter })
    : undefined;
  const disposeSteeringTools = installSuperfishTools({
    ctx,
    library,
    avatarService,
    engine: toolsEngineProxy,
    questionRouter,
    steeringDispatcher,
    channelNotifier,
    getWorkspaceRegistry,
    outbox,
    corpusIngestClient,
    onAnalystSessionMarked,
    isAnalysisAutoRunActive: () => analysisAutoRunner.hasActiveRun(),
    canReadOwnerPrivateCorpus: (actorId: string) => {
      const check = panelEngine.evaluatePolicy({
        actorKind: "bot",
        actorId,
        capability: "corpus.read.owner_private",
        scopeKind: "global",
        scopeId: "*",
        writeAudit: false,
      });
      return check.ok && check.data.allowed;
    },
  });
  const disposeSharedMemoryContext = installSharedMemoryContext({
    ctx,
    engine: runtimeEngine,
    mode: config.sharedMemoryInjection ?? "off",
    maxMemories: config.sharedMemoryMaxItems,
    logger: ctx.logger,
    controlDb: storage.controlDb,
  });
  const disposeSessionGuidance = config.mainBrainGuidance === false ? undefined : installSessionGuidance(ctx);
  const disposeProjectRoleContext = installProjectRoleContext({
    ctx,
    library,
    engine: runtimeEngine,
    // P0-13 wiring: fold room bodies already delivered via promptSession to this target session.
    deliveryClaims: delegationStore,
    logger: ctx.logger,
  });

  // Immediate wake-up on `schedule_ai_task` (e.g. `taste_distill` queued by edit-adopt)
  const disposeScheduleAiTask = outbox.on("schedule_ai_task", () => {
    if (disposed || config.aiWorkerEnabled === false || isFirstRunGateBlocked()) return;
    void aiWorker.tick().catch(() => {});
  });
  const disposeDispatchSteering = outbox.on("dispatch_steering_message", async (eff) => {
    if (disposed) return;
    await steeringDispatcher.dispatchSteeringMessage(eff);
  });
  const disposeNotifyEscalated = outbox.on("notify_ticket_escalated", async (eff) => {
    if (disposed) return;
    await steeringDispatcher.notifyEscalatedTicket(eff);
  });
  // v2.7 B1 — deliver "熟件 ready" to a live L1 card, or degrade to the `sf_attention` queue.
  // Registered independently of the optional `actionCards` mount so the attention fallback works
  // even when that service is absent.
  const disposeProposalReady = installProposalReadyDispatch({
    ctx,
    engine: panelEngine,
    outbox,
  });

  // Build single shared `panelHandler` instance (zero duplicate construction)
  // Wave2 startup reconciliation: the in-memory outbox loses effects when a host crashes between a
  // room-message commit (`delivery_status='pending'`) and its outbox flush. Re-drive only rows
  // created before this boot, once, asynchronously — never blocking startup and never racing the
  // normal in-process dispatch path for newer messages.
  // ADR-2 — delegation coordinator wiring (production boot; `applyForTest` defaults it off so
  // tests drive `handle.delegations.tick()` deterministically). The event observer only schedules
  // a microtask: engine writes append `sf_events` inside a synchronous outer transaction, so the
  // coordinator must read/commit strictly after that transaction has returned (bind-then-deliver).
  let delegationTickTimer: ReturnType<typeof setInterval> | null = null;
  let disposeDelegationEventObserver: (() => void) | null = null;
  if (config.delegationCoordinatorOnBoot !== false) {
    try {
      disposeDelegationEventObserver = storage.onEventAppended(() => {
        if (disposed) return;
        queueMicrotask(() => {
          if (disposed) return;
          void delegationCoordinator.tick().catch((err: unknown) => {
            ctx.logger?.warn?.(
              `[dsh-superfish] delegation pump failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        });
      });
    } catch (err) {
      ctx.logger?.warn?.(
        `[dsh-superfish] delegation event observer unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const rawDelegationInterval = config.delegationTickIntervalMs;
    const delegationIntervalMs =
      typeof rawDelegationInterval === "number" && Number.isFinite(rawDelegationInterval)
        ? Math.max(0, Math.trunc(rawDelegationInterval))
        : 2_000;
    if (delegationIntervalMs > 0) {
      delegationTickTimer = setInterval(() => {
        if (disposed) return;
        void delegationCoordinator.tick().catch(() => {});
      }, delegationIntervalMs);
      delegationTickTimer.unref?.();
    }
  }

  const outboxReconcileTimer = setTimeout(() => {
    if (disposed) return;
    void reconcilePendingRoomMessages({
      listPendingMessages: (limit, createdBefore) =>
        panelEngine.listPendingRoomMessages(limit, createdBefore),
      getRoomById: (roomId) => panelEngine.getRoomById(roomId),
      dispatchSteeringMessage: (params) => steeringDispatcher.dispatchSteeringMessage(params),
      logger: ctx.logger,
      createdBefore: outboxBootIso,
      isDisposed: () => disposed,
    }).catch((err: unknown) => {
      ctx.logger?.warn?.(
        `[dsh-superfish] outbox reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    if (config.delegationCoordinatorOnBoot !== false) {
      // Startup reconciliation: recovers stale `delivering` wakeups as uncertain and delivers
      // pending slots left by a previous boot (never re-delivers an admitted prompt).
      void delegationCoordinator.tick().catch((err: unknown) => {
        ctx.logger?.warn?.(
          `[dsh-superfish] delegation reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }, 0);
  outboxReconcileTimer.unref?.();

  // A damaged optional journal must not take down project and memory management.
  let home: HomeService | undefined;
  let companionV2Runtime: CompanionV2HostRuntime | undefined;
  // W24-W2-B: one ledger shared by the capability gateway and the owner capability governance route.
  const w24BudgetReservations = new BudgetReservationLedger();
  let companionSummaryAutoTimer: ReturnType<typeof setInterval> | null = null;
  let companionSummaryAutoTickAbort: AbortController | null = null;
  let companionCapabilityTicketTimer: ReturnType<typeof setInterval> | null = null;
  const stopCompanionCapabilityTicketTimer = (): void => {
    if (companionCapabilityTicketTimer) {
      clearInterval(companionCapabilityTicketTimer);
      companionCapabilityTicketTimer = null;
    }
  };
  try {
    const companionStore = new CompanionStore(storage.controlDb);
    if (companionV2Config.enabled) {
      try {
        const profile = companionStore.profile();
        if (profile.id === COMPANION_V2_OWNER_ID) throw new Error("companion-v2 owner conflicts with profile");
        // The attempt store performs no data writes on construction; create it before binding the
        // self identity so a failure cannot leave a partial opt-in setup behind.
        const attemptStore = companionV2Config.config.attempt
          ? new CompanionAttemptStore(storage.controlDb, { ownerId: COMPANION_V2_OWNER_ID })
          : undefined;
        const selfStore = new CompanionSelfStore(storage.controlDb, { ownerId: COMPANION_V2_OWNER_ID });
        const actionStore = new CompanionActionCapabilityStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
        });
        const self = new CompanionSelfService({
          selfStore,
          actionStore,
          ownerId: COMPANION_V2_OWNER_ID,
        });
        let stream: CompanionV2HostRuntime["stream"];
        if (attemptStore && companionV2Config.config.context.stream) {
          stream = {
            broker: new CompanionTurnStreamBroker(),
            cancellation: new CompanionTurnCancellationRegistry(),
          };
        }
        // Created only inside the explicit opt-in V2 path. Construction uses the existing
        // control DB migrations/binding; a read/write through it happens per turn.
        const coreMemoryStore = new CompanionCoreMemoryStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
          companionId: profile.id,
        });
        // Host-written thread summaries, created only inside the explicit opt-in V2 path over
        // the same control DB / owner. No summary is generated here; the store is injected so
        // Context V2 can read the usable active summary for a real thread before each model call.
        const threadSummaryStore = new CompanionThreadSummaryStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
        });
        // Phase II P2 model-call audit: append-only side ledger for the three auxiliary
        // generators. Construction is read-only (no seed, no timer); same opt-in V2 gate.
        const modelCallAuditStore = new CompanionModelCallAuditStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
        });
        const coreMemoryService = new CompanionCoreMemoryService({
          coreStore: coreMemoryStore,
          actionStore,
          ownerId: COMPANION_V2_OWNER_ID,
        });
        // Manual-only real model adapter: constructed only inside the explicit opt-in V2 path.
        // No generation runs here; ask/commit never call this service. Live llm/default model
        // getters are used so a later-mounted DSH llm becomes available without a reboot.
        const threadSummaryService = new CompanionThreadSummaryService({
          summaryStore: threadSummaryStore,
          companionStore,
          generate: createCompanionThreadSummaryGenerator({
            llm: dynamicLlm,
            agents: agentsSvc,
            agentDefaultModel: dynamicDefaultModel,
            modelCallAudit: modelCallAuditStore,
          }),
        });
        // Phase II P2 episodic summary growth: candidate side table + owner-manual service.
        // Constructed only inside the explicit opt-in V2 path. No timer, no automatic call:
        // only an explicit owner POST .../candidates/extract may invoke the generator once.
        const summaryCandidateStore = new CompanionSummaryCandidateStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
        });
        const summaryCandidateService = new CompanionSummaryCandidateService({
          candidateStore: summaryCandidateStore,
          summaryStore: threadSummaryStore,
          companionStore,
          generate: createCompanionSummaryCandidateGenerator({
            llm: dynamicLlm,
            agents: agentsSvc,
            agentDefaultModel: dynamicDefaultModel,
            modelCallAudit: modelCallAuditStore,
          }),
        });
        // Phase II P2 identity self growth: manual-only self-revision suggestion side table.
        // Constructed only inside the explicit opt-in V2 path. No timer, no automatic call:
        // only an explicit owner POST .../self/suggestions/extract may invoke the generator once.
        const selfSuggestionStore = new CompanionSelfSuggestionStore(storage.controlDb, {
          companionId: selfStore.getIdentity().id,
        });
        const selfSuggestionService = new CompanionSelfSuggestionService({
          suggestionStore: selfSuggestionStore,
          summaryStore: threadSummaryStore,
          selfStore,
          companionStore,
          generate: createCompanionSelfSuggestionGenerator({
            llm: dynamicLlm,
            agents: agentsSvc,
            agentDefaultModel: dynamicDefaultModel,
            modelCallAudit: modelCallAuditStore,
          }),
        });
        // Phase II P2 opt-in auto-summary policy: constructed only inside the explicit V2 path.
        // Construction is read-only (never seeds a row); defaults are disabled/version 0, and no
        // timer or model call starts here. The scheduler is pure/in-memory and single-flight.
        const summaryAutoPolicy = new CompanionSummaryAutoPolicyStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
        });
        const summaryAutoScheduler = new CompanionSummaryAutoScheduler({
          policyStore: summaryAutoPolicy,
          threadSummaryStore,
          summaryService: threadSummaryService,
          listThreads: () => companionStore.threads({ limit: 100 }),
          // Live owner privacy switches: an enabled policy never overrides allowContext/quiet.
          profile: () => companionStore.profile(),
        });
        // Phase II P3: capability registry + owner configuration service, created only inside the
        // explicit opt-in V2 block over the same control DB / bound owner. The catalog starts
        // EMPTY: this wiring registers no manifest, discovers no tools, issues no grant and starts
        // no timer; a future Host Gateway is not connected here.
        const capabilityRegistry = new CompanionCapabilityRegistryStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
        });
        // Phase II P3: register the single built-in, zero-egress read-only manifest idempotently,
        // then construct the host-internal Gateway with the fixed safe reader. No owner policy is
        // auto-enabled: without an explicit owner config the resolver denies and nothing executes.
        const builtinRegistration = registerCompanionBuiltinCapabilities(capabilityRegistry);
        if (!builtinRegistration.ok) throw new Error("builtin companion capability registration failed");
        // Phase II P3 owner-approval flow: one explicit single-use grant ledger + request ledger
        // and the host-internal request service. Construction performs no write and starts no timer.
        const capabilityGrantStore = new CompanionCapabilityGrantStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
        });
        // One shared invocation audit store: the Gateway's budget enforcement and the tool
        // loop's read-only preflight (preExecute) must read the exact same sliding window.
        const capabilityInvocationsStore = new CompanionCapabilityInvocationStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
        });
        const capabilityGateway = new CompanionCapabilityGateway({
          registryStore: capabilityRegistry,
          grantsStore: capabilityGrantStore,
          invocationsStore: capabilityInvocationsStore,
          budgetReservations: w24BudgetReservations,
          handlers: {
            [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: readCompanionBuiltinSystemStatus,
          },
        });
        const toolCapabilitiesService = new CompanionToolCapabilitiesService(capabilityRegistry);
        const capabilityGrantRequestStore = new CompanionCapabilityGrantRequestStore(storage.controlDb, {
          ownerId: COMPANION_V2_OWNER_ID,
        });
        // 3.0 P0-06: only when the approval-ticket tables exist (they are created by the
        // formal migration) does the ticket-mode service switch on. In a pre-migration DB the
        // legacy path stays byte-for-byte the same.
        const capabilityApprovalTicketTablesReady = (() => {
          try {
            const row = storage.controlDb.prepare(
              "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('sf_capability_approval_tickets', 'sf_capability_execution_commands')",
            ).get() as { n?: number } | undefined;
            return Number(row?.n ?? 0) === 2;
          } catch {
            return false;
          }
        })();
        const capabilityTicketRuntime = capabilityApprovalTicketTablesReady
          ? createCompanionCapabilityTicketExecutionRuntime({
              db: storage.controlDb,
              registryStore: capabilityRegistry,
              gateway: capabilityGateway,
            })
          : undefined;
        const capabilityGrantRequestService = new CompanionCapabilityGrantRequestService({
          requestStore: capabilityGrantRequestStore,
          grantStore: capabilityGrantStore,
          registryStore: capabilityRegistry,
          gateway: capabilityGateway,
          ...(capabilityTicketRuntime
            ? {
                approvalTicketStore: capabilityTicketRuntime.ticketStore,
                onCommandEnqueued: () => { capabilityTicketRuntime.kick(); },
              }
            : {}),
        });
        if (capabilityTicketRuntime) {
          companionCapabilityTicketTimer = setInterval(() => {
            if (disposed) return;
            void capabilityTicketRuntime.tick().catch((err: unknown) => {
              ctx.logger?.warn?.(
                `[dsh-superfish] capability ticket pump tick failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
          }, 2_000);
          companionCapabilityTicketTimer.unref?.();
          queueMicrotask(() => {
            if (disposed) return;
            void capabilityTicketRuntime.startup().catch((err: unknown) => {
              ctx.logger?.warn?.(
                `[dsh-superfish] capability ticket startup cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
          });
        }
        // Phase II P3 接续: default-off host wiring for the read-only companion tool loop.
        // The loop is constructed only when the explicit `toolLoop.enabled === true` config switch
        // is present inside an enabled Companion V2 document (absent/false never reaches here).
        // It reuses the existing gateway / grant-request service / registry; nothing is written,
        // no timer starts, no model/provider is called, and no route, host hook or owner policy is
        // auto-enabled. The returned handle is only reachable to a host caller.
        const companionToolLoop = companionV2Config.config.toolLoop.enabled
          ? createCompanionToolLoop({
            enabled: true,
            gateway: capabilityGateway,
            grantRequestService: capabilityGrantRequestService,
            registryStore: capabilityRegistry,
            invocationsStore: capabilityInvocationsStore,
          })
          : undefined;
        // Phase II P3 接续 (real provider tool loop): the host runner pairs with the loop and is
        // constructed ONLY when both Companion V2 and toolLoop.enabled are true (same switch;
        // default false -> no runner object, no agent, no hook, no model call). Per turn it uses
        // the real DSH ctx.agents.create + agentCtx-scoped tools/pre-execute + approval/request,
        // then sessionController.prompt -> wait -> dispose. It reuses the live agentDefaultModel
        // selection (no new provider config) and refuses any auto_allowed policy path.
        const companionToolLoopRunner = companionToolLoop
          ? createCompanionToolLoopRunner({
            enabled: true,
            loop: companionToolLoop,
            getAgents: () => getAgents() as unknown as CompanionToolLoopRunnerAgentsLike | null,
            getSessionController: () =>
              getSessionController() as unknown as CompanionToolLoopRunnerSessionControllerLike | null,
            llm: dynamicLlm,
            agentDefaultModel: dynamicDefaultModel,
            onDiagnostics: (code) => ctx.logger?.warn?.(`[dsh-superfish] companion tool loop runner failed: ${code}`),
          })
          : undefined;
        // P5-A-0 shadow-proposal slice: constructed ONLY when the enabled Companion V2 document
        // also sets autonomy.enabled === true. Default false -> no store/scheduler/timer at all.
        // The host planner is the deterministic no-op (always no_action): no model, no provider.
        const companionAutonomyStore = companionV2Config.config.autonomy.enabled
          ? new CompanionAutonomyStore(storage.controlDb)
          : undefined;
        const companionAutonomyInbox = companionAutonomyStore
          ? new CompanionAutonomyProposalInboxService(companionAutonomyStore)
          : undefined;
        const companionAutonomyScheduler = companionAutonomyStore
          ? new CompanionAutonomyPulseScheduler({
            isEnabled: () => companionV2Config.config.autonomy.enabled === true,
            store: companionAutonomyStore,
            planner: createCompanionTastePlanner({
              periodicReview: (messageId: string) => {
                const runtime = getCachedSampleV3Runtime(storage.controlDb);
                const p = runtime?.sample3.oneSelf.periodicReview(messageId) ?? null;
                return p ? { proposalId: p.proposalId, status: p.status, evidenceQuote: p.evidenceQuote } : null;
              },
            }),
          })
          : undefined;
        // Phase II P2: forget propagation is wired only inside this explicit opt-in V2 block,
        // over the same control DB / owner stores already required above. Construction performs
        // no writes and starts no timers; disabled V2 never reaches this line.
        const forgetAuditStore = new CompanionForgetAuditStore(storage.controlDb);
        const provenanceView = new CompanionProvenanceView(storage.controlDb);
        const forgetService = new CompanionForgetService({
          recordStore: companionStore,
          coreMemoryStore,
          threadSummaryStore,
          selfRevisionStore: selfStore,
          summaryCandidateStore,
          selfSuggestionStore,
          auditStore: forgetAuditStore,
        });
        const contextV2: CompanionContextV2Options = {
          selfStore,
          coreMemoryStore,
          threadSummaryStore,
          tokenBudget: companionV2Config.tokenBudget,
          ...(attemptStore ? { attemptStore } : {}),
          ...(stream ? { stream: { broker: stream.broker, cancellation: stream.cancellation } } : {}),
          // Phase II P3 real-provider tool loop: same literal switch as the runner (default off).
          // Only an explicitly enabled document plus a constructed runner reaches the Direct
          // inquiry seam; otherwise the field is absent and the path is byte-for-byte the same.
          ...(companionV2Config.config.toolLoop.enabled && companionToolLoopRunner
            ? { toolLoopRunner: companionToolLoopRunner }
            : {}),
        };
        companionV2Runtime = {
          contextV2,
          self,
          coreMemory: coreMemoryStore,
          coreMemoryService,
          threadSummaries: threadSummaryStore,
          threadSummaryService,
          summaryCandidateStore,
          summaryCandidateService,
          selfSuggestionStore,
          selfSuggestionService,
          summaryAutoPolicy,
          summaryAutoScheduler,
          forgetService,
          forgetAuditStore,
          modelCallAuditStore,
          provenanceView,
          capabilityRegistry,
          capabilityGateway,
          capabilityGrantStore,
          capabilityGrantRequestStore,
          capabilityGrantRequestService,
          ...(capabilityTicketRuntime ? { capabilityTicketRuntime } : {}),
          toolCapabilitiesService,
          ...(companionToolLoop ? { companionToolLoop } : {}),
          ...(companionToolLoopRunner ? { companionToolLoopRunner } : {}),
          ...(companionAutonomyStore ? { companionAutonomyStore, companionAutonomyInbox, companionAutonomyScheduler } : {}),
          ...(stream ? { stream } : {}),
        };
        ctx.logger?.info?.(
          `[dsh-superfish] Companion V2 已启用（attempt=${String(Boolean(attemptStore))} stream=${String(Boolean(stream))} toolLoop=${String(Boolean(companionToolLoop))}；token 计数为确定性字符估计，非 provider 精确 tokenizer）。`,
        );
      } catch {
        // Never expose file content, paths or raw store errors; leave the legacy path intact.
        companionV2Runtime = undefined;
        ctx.logger?.warn?.("[dsh-superfish] Companion V2 初始化失败，已保持旧路径。");
      }
    }
    const contextV2Runtime = companionV2Runtime;
    home = new HomeService(companionStore, {
      engine: panelEngine, llm: dynamicLlm, agentDefaultModel: dynamicDefaultModel, agents: agentsSvc,
      ...(contextV2Runtime ? { resolveContextV2: () => contextV2Runtime.contextV2 } : {}),
    });
  } catch {
    ctx.logger?.error?.("[dsh-superfish] 个人档案初始化失败，请检查控制库状态。");
  }
  const companionSelf = companionV2Runtime?.self;
  const companionCoreMemory = companionV2Runtime?.coreMemory;
  const companionCoreMemoryService = companionV2Runtime?.coreMemoryService;
  const companionThreadSummaries = companionV2Runtime?.threadSummaries;
  const companionThreadSummaryService = companionV2Runtime?.threadSummaryService;
  const companionSummaryCandidateService = companionV2Runtime?.summaryCandidateService;
  const companionSummaryCandidateStore = companionV2Runtime?.summaryCandidateStore;
  const companionSelfSuggestionService = companionV2Runtime?.selfSuggestionService;
  const companionSelfSuggestionStore = companionV2Runtime?.selfSuggestionStore;
  const companionSummaryAutoPolicy = companionV2Runtime?.summaryAutoPolicy;
  const companionSummaryAutoScheduler = companionV2Runtime?.summaryAutoScheduler;
  const companionForgetService = companionV2Runtime?.forgetService;
  const companionForgetAuditStore = companionV2Runtime?.forgetAuditStore;
  const companionModelCallAuditStore = companionV2Runtime?.modelCallAuditStore;
  const companionProvenanceView = companionV2Runtime?.provenanceView;
  const companionCapabilityRegistry = companionV2Runtime?.capabilityRegistry;
  const companionCapabilityGateway = companionV2Runtime?.capabilityGateway;
  const companionCapabilityGrantRequestService = companionV2Runtime?.capabilityGrantRequestService;
  const companionCapabilityTicketRuntime = companionV2Runtime?.capabilityTicketRuntime;
  const companionToolCapabilitiesService = companionV2Runtime?.toolCapabilitiesService;
  const companionToolLoop = companionV2Runtime?.companionToolLoop;
  const companionToolLoopRunner = companionV2Runtime?.companionToolLoopRunner;
  const companionAutonomyStore = companionV2Runtime?.companionAutonomyStore;
  const companionAutonomyScheduler = companionV2Runtime?.companionAutonomyScheduler;
  const companionAutonomyInbox = companionV2Runtime?.companionAutonomyInbox;
  // Opt-in auto-summary timer lifecycle: only a stored owner policy with enabled=true starts an
  // interval. Disabled/default (no row) allocates no timer at all. A successful owner POST
  // invokes the refresh hook; a disabled tick also clears the timer. It is unref'ed and cleared
  // synchronously on dispose, and it never ticks immediately on boot or on enable.
  const stopCompanionSummaryAutoTimer = (): void => {
    if (companionSummaryAutoTimer) {
      clearInterval(companionSummaryAutoTimer);
      companionSummaryAutoTimer = null;
    }
    if (companionSummaryAutoTickAbort) {
      try { companionSummaryAutoTickAbort.abort(); } catch { /* ignore */ }
      companionSummaryAutoTickAbort = null;
    }
  };
  const refreshCompanionSummaryAutoTimer = (): void => {
    if (disposed || !companionSummaryAutoPolicy || !companionSummaryAutoScheduler) {
      stopCompanionSummaryAutoTimer();
      return;
    }
    let enabled = false;
    try {
      enabled = companionSummaryAutoPolicy.get().enabled === true;
    } catch {
      enabled = false;
    }
    if (!enabled) {
      stopCompanionSummaryAutoTimer();
      return;
    }
    if (companionSummaryAutoTimer) return;
    companionSummaryAutoTimer = setInterval(() => {
      if (disposed || !companionSummaryAutoScheduler) {
        stopCompanionSummaryAutoTimer();
        return;
      }
      // Per-tick abort controller: dispose/disable aborts an in-flight generation instead of
      // letting a hung provider pin the single-flight flag; the scheduler also bounds the wait.
      const controller = new AbortController();
      companionSummaryAutoTickAbort = controller;
      void companionSummaryAutoScheduler.tick({
        signal: controller.signal,
        timeoutMs: COMPANION_SUMMARY_AUTO_DEFAULT_TIMEOUT_MS,
      }).then((result) => {
        if (disposed) return;
        if (result.skipped === "disabled") stopCompanionSummaryAutoTimer();
      }).catch(() => {
        stopCompanionSummaryAutoTimer();
      }).finally(() => {
        if (companionSummaryAutoTickAbort === controller) companionSummaryAutoTickAbort = null;
      });
    }, COMPANION_SUMMARY_AUTO_POLL_INTERVAL_MS);
    companionSummaryAutoTimer.unref?.();
  };
  refreshCompanionSummaryAutoTimer();
  // P5-A-0 shadow-proposal host timer: only constructed when Companion V2 AND autonomy.enabled
  // are both true (companionAutonomyScheduler exists only then). unref'ed, 60s, never ticks on boot.
  let companionAutonomyTimer: ReturnType<typeof setInterval> | null = null;
  const stopCompanionAutonomyTimer = (): void => {
    if (companionAutonomyTimer) {
      clearInterval(companionAutonomyTimer);
      companionAutonomyTimer = null;
    }
  };
  if (companionAutonomyScheduler) {
    companionAutonomyTimer = setInterval(() => {
      if (disposed) return;
      void companionAutonomyScheduler.tick().catch(() => {});
    }, COMPANION_AUTONOMY_POLL_INTERVAL_MS);
    companionAutonomyTimer.unref?.();
  }
  // Phase II P2 change ledger: pure read-only snapshot over three existing sources. No new
  // store/table/timer/write/model call: every provider reads the already-constructed instance
  // only when an owner requests the route. Pending proposals come from the same CompanionStore
  // the HomeService already holds; session alerts are the single in-memory tracker; attention
  // uses the existing storage-forwarded M5 reader (no new store/connection is constructed).
  const pendingProposalHome = home;
  const CHANGE_LEDGER_ATTENTION_STATUSES = ["open", "delivered", "snoozed", "escalated"] as const;
  const companionChangeLedger = new CompanionChangeLedgerService({
    ...(pendingProposalHome
      ? { pendingProposals: () => pendingProposalHome.store.pendingProposals({ limit: 50 }) }
      : {}),
    sessionAlerts: () => sessionAlerts.activeItems(),
    attention: {
      // `listAttentionItems` accepts one status filter and caps a single read at 200; query each
      // non-terminal status separately so a busy status cannot hide another behind the cap.
      list: () => CHANGE_LEDGER_ATTENTION_STATUSES.flatMap((status) =>
        storage.listAttentionItems({ status, limit: 200 })),
    },
  });
  let desktopPresence: DesktopPresenceExporter | undefined;
  let sessionOpenTickets: SessionOpenTicketStore | undefined;
  let sessionAnswerTickets: SessionAnswerTicketStore | undefined;
  let sessionAnswerGate: SessionAnswerGate | undefined;
  if (process.env.SUPERFISH_DESKTOP_PRESENCE === "1") {
    const presenceLog = (level: "info" | "warn", event: string, fields: Record<string, unknown> = {}) => {
      if (level === "info") ctx.logger?.info?.(`[dsh-superfish] ${event}`, fields);
      else ctx.logger?.warn?.(`[dsh-superfish] ${event}`, fields);
    };
    try {
      const rawPort = process.env.SUPERFISH_DESKTOP_PRESENCE_PORT?.trim();
      const port = rawPort ? Number(rawPort) : 4317;
      // Phase II P4-A1: the per-request gate that only a redeemed answerTicket may settle.
      // Installed only with desktop presence on; cleared on every failure path below.
      const answerGate = new SessionAnswerGate();
      sessionAnswerGate = answerGate;
      questionRouter.setHumanQuestionGate((observation) => answerGate.offer(observation));
      // Admission-sourced reminders are verified against authoritative `mem_admissions` state
      // through the engine's existing read-only SQLite facade; only terminal ones are dropped.
      const admissionStateLookup = admissionStateLookupFromEngine(engine);
      const streamCallbacks = home && companionV2Runtime?.stream
        ? createCompanionV2DesktopStreamCallbacks({
            home,
            broker: companionV2Runtime.stream.broker,
            cancellation: companionV2Runtime.stream.cancellation,
          })
        : undefined;
      // Phase II P4: one in-memory ticket store shared by the presence projection (issuer) and
      // the owner-only renderer bridge routes. No DB/table: a host restart forgets all tickets.
      const sessionOpenInstanceId = randomUUID();
      const openTickets = new SessionOpenTicketStore({
        serverInstanceId: sessionOpenInstanceId,
        isAlertCurrent: (ticket) => {
          const alert = sessionAlerts.getAlert(ticket.alertId);
          return alert !== undefined && alert.status === "active" && alert.revision === ticket.alertRevision;
        },
        isSessionArchived: (sessionId) => {
          const archived = getWorkspaceRegistry()?.archivedSessionIds;
          return Array.isArray(archived) && archived.includes(sessionId);
        },
      });
      // Phase II P4-A1: separate from the open-ticket store (never reused). A ticket is bound
      // to the full alert snapshot + pendingRef; isAlertCurrent re-checks live state at redeem.
      const answerTickets = new SessionAnswerTicketStore({
        serverInstanceId: sessionOpenInstanceId,
        isAlertCurrent: (ticket) => {
          const alert = sessionAlerts.getAlert(ticket.alertId);
          if (alert === undefined || alert.status !== "active" || alert.revision !== ticket.alertRevision) return false;
          if (alert.kind !== "waiting_answer") return false;
          if (alert.pendingRef !== ticket.pendingRef) return false;
          return sessionAnswerQuestionDigest(alert.questions) === ticket.questionDigest;
        },
        answer: (input) => answerGate.answer(input).ok,
      });
      const exporter = new DesktopPresenceExporter({
        stateDirectory: join(dataDir, "desktop-presence"),
        port,
        serverInstanceId: sessionOpenInstanceId,
        sessionOpenTickets: openTickets,
        sessionAnswerTickets: answerTickets,
        ...(streamCallbacks
          ? { streamChat: streamCallbacks.streamChat, resumeChatStream: streamCallbacks.resumeChatStream }
          : {}),
        log: presenceLog,
        chat: home ? async (input, signal) => {
          try {
            const turn = await home.ask(input, signal);
            return {
              threadId: turn.thread.id,
              threadTitle: turn.thread.title,
              userId: turn.user.id,
              assistantId: turn.assistant.id,
              createdAt: turn.assistant.createdAt,
              text: turn.assistant.text,
              model: turn.assistant.model ?? null,
              localOnly: turn.assistant.localOnly === true,
              sources: (turn.assistant.sources ?? []).map((source) => ({ kind: source.kind, title: source.title, excerpt: source.excerpt })),
              proposal: turn.assistant.proposal ?? null,
              notice: turn.assistant.notice ?? null,
            };
          } catch (err) {
            if (err instanceof CompanionAttemptRuntimeError) {
              throw new DesktopChatError(companionAttemptHttpStatus(err.code), err.code, err.message);
            }
            if (err instanceof CompanionError) {
              const status = err.code === "NOT_FOUND" ? 404 : err.code === "CONFLICT" ? 409 : err.code === "INVALID" ? 400 : 400;
              throw new DesktopChatError(status, err.code, err.message);
            }
            if (signal.aborted || (err instanceof Error && err.name === "AbortError")) throw new DesktopChatError(499, "ABORTED", "对话请求已取消");
            throw new DesktopChatError(502, "CHAT_UNAVAILABLE", "SuperFish 暂时无法回答，请稍后再试");
          }
        } : undefined,
        feed: () => {
          const attention = engine.listAttentionItems();
          return {
            attention: attention.ok ? filterStaleAdmissionAttention(attention.data, admissionStateLookup) : [],
            commitments: home?.store.dueCommitments(30) ?? [],
            sessionAlerts: sessionAlerts.activeItems(),
          };
        },
      });
      desktopPresence = exporter;
      sessionOpenTickets = openTickets;
      sessionAnswerTickets = answerTickets;
      void exporter.start().then((address) => {
        ctx.logger?.info?.(`[dsh-superfish] 桌宠提醒导出已启动：${address.baseUrl}；配对文件 ${exporter.pairingFile}`);
      }).catch((err: unknown) => {
        if (desktopPresence === exporter) {
          desktopPresence = undefined;
          sessionOpenTickets = undefined;
          sessionAnswerTickets = undefined;
          sessionAnswerGate = undefined;
          questionRouter.setHumanQuestionGate(undefined);
        }
        ctx.logger?.warn?.(`[dsh-superfish] 桌宠提醒导出启动失败：${err instanceof Error ? err.message : String(err)}`);
      });
    } catch (err) {
      desktopPresence = undefined;
      sessionOpenTickets = undefined;
      sessionAnswerTickets = undefined;
      sessionAnswerGate = undefined;
      questionRouter.setHumanQuestionGate(undefined);
      presenceLog("warn", "桌面提醒导出未启动", { error: err instanceof Error ? err.message : String(err) });
    }
  }
  // P3 read-only tool carrier: the only formal owner-only provisioning entry. It reuses the
  // existing control handle (no new connection, no timer) and reads dataDir-local config
  // (tool-carrier-provision.json; default gray gate off). Construction performs no DB write.
  let toolCarrierProvisionService: ToolCarrierProvisionService | undefined;
  try {
    const carrierAdmin = createCarrierAdminService({
      engine,
      storage,
      resolveOwnerId: () => new CompanionStore(storage.controlDb).profile().id,
    });
    toolCarrierProvisionService = new ToolCarrierProvisionService({
      admin: carrierAdmin,
      audit: storage,
      config: loadToolCarrierProvisionConfig(dataDir),
      readAudit: () => storage.toolCarrier.listAudit({ limit: 1000 }),
    });
  } catch {
    ctx.logger?.warn?.("[dsh-superfish] 工具载体开通入口初始化失败，已保持不可用。");
  }
  // ── Wave 2 production wiring: real host ports for N1 execution + One Self / onboarding ──
  // ACP pool is host-owned; an absent launch config or a spawn/connect failure stays an honest
  // failed result. Trusted execution events only enter via this host-owned callback path.
  let n1TrustedEventHandler: ((event: TrustedExecutionEvent) => unknown) | undefined;
  const wave2Execution = createWave2ExecutionPorts({
    acpLaunch: () => config.acpLaunch,
    acpCwd: dataDir,
    reportEvent: (event) => n1TrustedEventHandler?.(event),
    logger: ctx.logger,
  });
  // ── First-run privacy gate: runtime resume after an explicit owner allow ──────────────
  // Every boot guard reads `readFirstRunGatePending(storage)` live at call time; while pending,
  // automatic background work stays off. `resumeFirstRunBackground` releases the gate through
  // the domain service and then starts whichever services the boot configuration would have
  // started, idempotently (repeated allow calls never create a second timer).
  let aiWorkerPollingStop: (() => void) | null = null;
  let backfillTimersStarted = false;
  const backfillStartupDelayMs =
    typeof config.corpusBackfillDelayMs === "number" && Number.isFinite(config.corpusBackfillDelayMs)
      ? Math.max(0, Math.trunc(config.corpusBackfillDelayMs))
      : DEFAULT_BACKFILL_STARTUP_DELAY_MS;
  const startAiWorkerPollingIfNeeded = (): void => {
    if (disposed || config.aiWorkerEnabled === false || liveLlm === null || aiWorkerPollingStop !== null) return;
    aiWorkerPollingStop = aiWorker.startPolling(15_000);
  };
  const startBackfillTimersIfNeeded = (): void => {
    if (disposed || config.corpusBackfillOnBoot === false || backfillTimersStarted) return;
    if (isFirstRunGateBlocked()) return;
    backfillTimersStarted = true;
    try {
      backfillScheduler.scheduleStartupBackfill(backfillStartupDelayMs);
      backfillScheduler.startPeriodicWatch(DEFAULT_BACKFILL_WATCH_INTERVAL_MS);
    } catch (err) {
      backfillTimersStarted = false;
      throw err;
    }
  };
  const resumeFirstRunBackground = async (
    triggeredBy: string,
  ): Promise<{ readonly changed: boolean; readonly pending: false; readonly record: FirstRunGateRecord | null }> => {
    if (
      triggeredBy !== FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask
      && triggeredBy !== FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground
    ) {
      throw new FirstRunGateError(
        "FIRST_RUN_GATE_TRIGGER_NOT_ALLOWED",
        "Only explicit start-task or allow-background actions may release the first-run gate.",
      );
    }
    const released = allowFirstRunBackground(storage, { triggeredBy });
    // Explicit allow succeeded: clear this boot's in-memory fail-closed bit so the guards below
    // (and live reads afterwards) are released and background resumes exactly once.
    firstRunGateFailedClosed = false;
    if (!disposed) {
      const failures: string[] = [];
      try {
        autoBrewingRunner.start();
      } catch (err) {
        failures.push(`auto-brewing: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        startAiWorkerPollingIfNeeded();
      } catch (err) {
        failures.push(`ai-worker: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        startBackfillTimersIfNeeded();
      } catch (err) {
        failures.push(`corpus-backfill: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (failures.length > 0) {
        throw new Error(`First-run background resume failed (${failures.join("; ")})`);
      }
    }
    return { changed: released.changed, pending: false, record: released.record };
  };
  const directoryGrants = createDirectoryGrants();
  const growthSourceSelection = createGrowthSourceSelection(storage.controlDb);
  const wave2Sample3Ports = () => ({
    ...createWave2Sample3Ports({
      engine,
      controlDb: storage.controlDb,
      llm: dynamicLlm,
      agentDefaultModel: dynamicDefaultModel,
      tools: safeService(ctx, "tools"),
      getTools: () => safeService(ctx, "tools"),
      hostContext: ctx,
      directoryHandles: directoryGrants.handles,
      getAgents: () => getAgents(),
      getSessionController: () => getSessionController(),
      getToolSchemas: () => {
        const toolsSvc = safeService<{
          getAll?: () => readonly { name?: unknown; description?: unknown; parameters?: unknown; inputSchema?: unknown }[];
        }>(ctx, "tools");
        if (!toolsSvc || typeof toolsSvc.getAll !== "function") return [];
        try {
          return toolsSvc.getAll().map((tool) => {
            const parameters = tool.parameters && typeof tool.parameters === "object" && !Array.isArray(tool.parameters)
              ? tool.parameters as Record<string, unknown>
              : tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
                ? tool.inputSchema as Record<string, unknown>
                : { type: "object", properties: {} };
            return {
              name: typeof tool.name === "string" ? tool.name : "",
              description: typeof tool.description === "string" ? tool.description : "",
              parameters,
            };
          }).filter((tool) => tool.name.length > 0);
        } catch {
          return [];
        }
      },
      hasTool: (name: string) => {
        const toolsSvc = safeService<{
          get?: (toolName: string) => unknown;
          getAll?: () => readonly { name?: unknown }[];
        }>(ctx, "tools");
        if (!toolsSvc) return false;
        try {
          if (typeof toolsSvc.get === "function" && toolsSvc.get(name)) return true;
          if (typeof toolsSvc.getAll === "function") {
            return toolsSvc.getAll().some((tool) => tool.name === name);
          }
        } catch { return false; }
        return false;
      },
    }),
    ingestPorts: createFormalIngestPorts(storage.controlDb, engine, undefined, storage.memoryDb),
    evolutionPort: createEvolutionPort(engine, undefined, storage.memoryDb),
    growthSources: {
      ...createGrowthSourcePorts(engine, growthSourceSelection, storage.controlDb),
      evidenceProvider: growthSourceSelection.evidenceProvider,
    },
  });
  const routeDeps = {
    library,
    home,
    ...(companionSelf ? { companionSelf } : {}),
    ...(companionCoreMemoryService ? { companionCoreMemoryService } : {}),
    ...(companionThreadSummaryService ? { companionThreadSummaryService } : {}),
    ...(companionSummaryCandidateService ? { companionSummaryCandidateService } : {}),
    ...(companionSelfSuggestionService ? { companionSelfSuggestionService } : {}),
    ...(companionSummaryAutoPolicy ? { companionSummaryAutoPolicy } : {}),
    ...(companionSummaryAutoScheduler
      ? { onCompanionSummaryAutoPolicyChanged: refreshCompanionSummaryAutoTimer }
      : {}),
    ...(companionForgetService ? { companionForgetService } : {}),
    ...(companionForgetAuditStore ? { companionForgetAuditStore } : {}),
    ...(companionModelCallAuditStore ? { companionModelCallAuditStore } : {}),
    ...(companionProvenanceView ? { companionProvenanceView } : {}),
    ...(companionToolCapabilitiesService ? { companionToolCapabilitiesService } : {}),
    companionToolLoopConfigService,
    companionRuntimeConfigService,
    ...(toolCarrierProvisionService ? { toolCarrierProvisionService } : {}),
    ...(companionCapabilityGateway ? { companionCapabilityGateway } : {}),
    ...(companionCapabilityGrantRequestService ? { companionCapabilityGrantRequestService } : {}),
    companionChangeLedger,
    ...(companionAutonomyStore ? { companionAutonomyStore } : {}),
    ...(companionAutonomyInbox ? { companionAutonomyInbox } : {}),
    prefix,
    engine: panelEngine,
    ctx,
    outbox,
    triggerWorkerTick: () => aiWorker.tick(),
    analysisRunner,
    analysisAutoRunner,
    llm: dynamicLlm,
    agentDefaultModel: dynamicDefaultModel,
    syncHostSessions,
    executorRunner,
    stationProvisioner,
    stationRelay,
    avatarService,
    ...(avatarRelay ? { avatarRelay } : {}),
    ...(avatarProvisioner ? { avatarProvisioner } : {}),
    ...(avatarAssets ? { avatarAssets } : {}),
    channelNotifier,
    questionRouter,
    sessionAlerts,
    ...(sessionOpenTickets ? { sessionOpenTickets } : {}),
    steeringDispatcher,
    agentLinkRoutes: agentLinkHost.routePorts,
    agentLinkForward: agentLinkHost.agentLinkForward,
    getWorkspaceRegistry,
    corpusIngestClient,
    backfillScheduler,
    directoryGrants,
    firstRunGate: {
      readPending: () => isFirstRunGateBlocked(),
      allowExplicit: (trigger: string) => resumeFirstRunBackground(trigger),
    },
    onAnalystSessionMarked,
    // v2.6 UI-priority: every panel HTTP request marks activity so automatic backfill rounds step
    // aside for 5 s, guaranteeing a user click never competes with a background sweep.
    onPanelActivity: () => {
      backfillScheduler.markPanelActivity();
    },
    allowUnauthenticatedLocalOwner,
    controlDb: storage.controlDb,
    memoryDb: storage.memoryDb,
    w24BudgetReservations,
    dataDir,
    n1Execution: wave2Execution.n1Execution,
    sample3Ports: wave2Sample3Ports,
  };
  const panelHandler = createPanelRequestHandler(routeDeps);
  // First-install preset demo projects and prompt notes: async, single-flight, old databases never seeded.
  let presetDemoSeedInFlight = false;
  const schedulePresetDemoSeed = (): void => {
    if (disposed || presetDemoSeedInFlight) return;
    let marker: Record<string, unknown> | null = null;
    try { marker = storage.getSetting(PRESET_DEMO_SETTING_KEY); } catch { marker = null; }
    const pending = Boolean(marker && marker.status === "pending");
    if (!firstRunFactoryApplied && !pending) return;
    presetDemoSeedInFlight = true;
    void Promise.resolve()
      .then(() => seedPresetDemoOnFirstRun({
        storage,
        engine,
        dataDir,
        factoryApplied: firstRunFactoryApplied,
        ...(library ? { library } : {}),
        sessionProvisioner: steeringDispatcher,
        getSessionController,
        logger: ctx.logger,
      }))
      .catch((err: unknown) => {
        ctx.logger?.warn?.(`[dsh-superfish] 首装演示预置未完成：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => { presetDemoSeedInFlight = false; });
  };
  const presetDemoSeedTimer = setTimeout(schedulePresetDemoSeed, 0);
  presetDemoSeedTimer.unref?.();
  // Stage N1 outcome follow turn-end observer: owned by bootRuntime lifecycle (never a panel-factory side effect).
  let disposeN1TurnObserver: (() => void) | null = null;
  try {
    const ctxOn = (ctx as unknown as { on?: (ev: string, fn: (...args: unknown[]) => unknown) => unknown }).on;
    if (typeof ctxOn === "function") {
      const offN1 = ctxOn.call(ctx, "session/event", createN1TurnObserver(routeDeps) as (...args: unknown[]) => unknown);
      disposeN1TurnObserver = typeof offN1 === "function" ? (offN1 as () => void) : null;
    }
  } catch {
    disposeN1TurnObserver = null;
  }
  // Wave 2 W1-C: due K1 steps (nudges/timeouts) need a driving tick. Single-flight, try/catch,
  // unref'ed; production starts it, applyForTest leaves it to explicit tests.
  const n1ExecutionObserver = createN1ExecutionObserver(routeDeps);
  n1TrustedEventHandler = (event) => n1ExecutionObserver.onExecutionEvent(event);
  const n1ExecutionTicker = createN1ExecutionDueTicker({
    collectDue: () => n1ExecutionObserver.collectDue(),
    ...(typeof config.n1ExecutionTickIntervalMs === "number" ? { intervalMs: config.n1ExecutionTickIntervalMs } : {}),
    logger: ctx.logger,
  });
  if (config.n1ExecutionOnBoot !== false) n1ExecutionTicker.start();
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      try { n1ExecutionTicker.stop(); } catch { /* ignore */ }
      try { disposeOnboardingPhase1MemoryServices(storage.controlDb, storage.dataDir); } catch { /* ignore */ }
      try { void wave2Execution.dispose().catch(() => {}); } catch { /* ignore */ }
    }, "dsh-superfish:n1-execution-wave2");
  }

  // Progressive optional service mounting (eliminates startup ordering races & headless blocks)
  const disposeRoutes = mountOptionalService(
    ctx,
    "webServer",
    (subCtx) => installPanelRoutes({ ...routeDeps, ctx: subCtx, handler: panelHandler }),
    isDisposed,
  );
  const disposeSkills = mountOptionalService(
    ctx,
    "skills",
    (subCtx) => installSuperfishSkillsProvider({ ctx: subCtx, engine: runtimeEngine, outbox, controlDb: storage.controlDb }),
    isDisposed,
  );
  const disposeActionCards = mountOptionalService(
    ctx,
    "actionCards",
    (subCtx) => installL1ActionCards({ ctx: subCtx, engine: panelEngine, outbox }),
    isDisposed,
  );
  const disposeDefaultModel = mountOptionalService(
    ctx,
    "agentDefaultModel",
    (subCtx) => {
      liveDefaultModel = safeService<DshAgentDefaultModelLike>(subCtx, "agentDefaultModel");
      return () => {
        liveDefaultModel = null;
      };
    },
    isDisposed,
  );
  const disposeLlmMount = mountOptionalService(
    ctx,
    "llm",
    (subCtx) => {
      liveLlm = safeService<DshLlmRuntimeLike>(subCtx, "llm");
      if (config.aiWorkerEnabled !== false && liveLlm && !isFirstRunGateBlocked()) {
        startAiWorkerPollingIfNeeded();
      }
      return () => {
        liveLlm = null;
        const stopPoll = aiWorkerPollingStop;
        aiWorkerPollingStop = null;
        try {
          stopPoll?.();
        } catch {
          /* ignore */
        }
      };
    },
    isDisposed,
  );
  const disposeAgentPresetsMount = mountOptionalService(
    ctx,
    "agentPresets",
    (subCtx) => {
      liveAgentPresets = safeService<DshAgentPresetsLike>(subCtx, "agentPresets");
      return () => {
        liveAgentPresets = null;
      };
    },
    isDisposed,
  );
  const disposeWorkspaceRegistryMount = mountOptionalService(
    ctx,
    "workspaceRegistry",
    (subCtx) => {
      liveWorkspaceRegistry = safeService<DshWorkspaceRegistryFullLike>(subCtx, "workspaceRegistry");
      // Fix startup sync race: if sessionController arrived before workspaceRegistry, re-sync now
      // with complete `archivedSessionIds` filtering (coalesced through single-flight `syncHostSessions`).
      if (liveSessionController && !disposed) {
        void syncHostSessions(true).catch(() => {});
      }
      return () => {
        liveWorkspaceRegistry = null;
      };
    },
    isDisposed,
  );
  const disposeSessionControllerMount = mountOptionalService(
    ctx,
    "sessionController",
    (subCtx) => {
      liveSessionController = safeService<DshSessionControllerFullLike>(subCtx, "sessionController");
      void syncHostSessions().catch(() => {});
      schedulePresetDemoSeed();
      return () => {
        liveSessionController = null;
      };
    },
    isDisposed,
  );

  const disposeSessionPersistenceMount = mountOptionalService(
    ctx,
    "sessionPersistence",
    (subCtx) => {
      liveSessionPersistence = safeService<DshSessionPersistenceLike>(subCtx, "sessionPersistence");
      return () => {
        liveSessionPersistence = null;
      };
    },
    isDisposed,
  );
  const disposeSessionQueryMount = mountOptionalService(
    ctx,
    "sessionQuery",
    (subCtx) => {
      liveSessionQuery = safeService<DshSessionQueryLike>(subCtx, "sessionQuery");
      return () => {
        liveSessionQuery = null;
      };
    },
    isDisposed,
  );
  // Note: DSH 0.3.0-alpha.1 has no `connector` Cordis service (its IM bridge is `imConnector` with a
  // different contract). IM corpus messages are ingested via official `POST /superfish/api/corpus/im-webhook/:ch`.

  // Schedule non-blocking startup gap backfill + low-frequency periodic watch in production mode
  // (deferred while the first-run privacy gate is pending; resumed by an explicit owner allow).
  if (config.corpusBackfillOnBoot !== false && !isFirstRunGateBlocked()) {
    startBackfillTimersIfNeeded();
  }

  // v3.2: production boot starts the station relay poller (unref timer; applyForTest defaults off).
  if (config.stationRelayOnBoot !== false) {
    try {
      stationRelay.start();
    } catch (err) {
      ctx.logger?.warn?.(
        `[dsh-superfish] 远程驻点轮询启动失败（不影响本机功能）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // Remote Avatar runtime: startup reconciliation never re-runs claimed jobs; the timer is
  // single-flight and is only started when the feature flag is ON.
  if (avatarService.enabled) {
    try { avatarService.recoverOnStartup(); } catch (err) {
      ctx.logger?.warn?.(`[dsh-superfish] Avatar 启动对账失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (avatarRuntimeRunner && config.avatarRunnerOnBoot !== false) {
    try { avatarRuntimeRunner.start(); } catch (err) {
      ctx.logger?.warn?.(`[dsh-superfish] Avatar runtime 启动失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // v2.7: automatic four-tier housekeeping runs independently of the backfill switch —
  // sealing cold volumes and folding expired tool summaries are separate concerns.
  tieringScheduler.start();

  // Wave2 Y-01: rolling mem_access retention runs incrementally on boot (inside SqliteStorage.open)
  // and then hourly. The timer is unref'ed and cleared on teardown; a retention failure is
  // diagnostic only and must never take down the host or block chat.
  let memoryRetentionTimer: ReturnType<typeof setInterval> | null = null;
  if (config.memoryAccessRetention !== false) {
    const rawInterval = config.memoryAccessRetentionIntervalMs;
    const retentionIntervalMs = typeof rawInterval === "number" && Number.isFinite(rawInterval)
      ? Math.max(0, Math.trunc(rawInterval))
      : 3_600_000;
    if (retentionIntervalMs > 0) {
      memoryRetentionTimer = setInterval(() => {
        if (disposed) return;
        try {
          storage.runMemoryAccessRetention(
            typeof config.memoryAccessRetention === "object" && config.memoryAccessRetention !== null
              ? config.memoryAccessRetention
              : {},
          );
        } catch (err) {
          ctx.logger?.warn?.(
            `[dsh-superfish] memory access retention skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }, retentionIntervalMs);
      memoryRetentionTimer.unref?.();
    }
  }

  let disposePromise: Promise<void> | null = null;
  let shutdownStarted = false;
  let storageClosed = false;
  let pendingDrainPromise: Promise<void> | null = null;

  const closeStorageOnce = (): void => {
    if (storageClosed) return;
    storageClosed = true;
    try { storage.setCorpusRelocationHooks(null); } catch { /* ignore */ }
    try { engine.close(); } catch { /* ignore */ }
  };

  const teardownServicesSync = (): void => {
    stopCompanionSummaryAutoTimer();
    stopCompanionAutonomyTimer();
    stopCompanionCapabilityTicketTimer();
    if (memoryRetentionTimer) {
      clearInterval(memoryRetentionTimer);
      memoryRetentionTimer = null;
    }
    try { clearTimeout(outboxReconcileTimer); } catch { /* ignore */ }
    try { clearTimeout(presetDemoSeedTimer); } catch { /* ignore */ }
    if (delegationTickTimer) {
      clearInterval(delegationTickTimer);
      delegationTickTimer = null;
    }
    try { n1ExecutionTicker.stop(); } catch { /* ignore */ }
    try { disposeOnboardingPhase1MemoryServices(storage.controlDb, storage.dataDir); } catch { /* ignore */ }
    try { void wave2Execution.dispose().catch(() => {}); } catch { /* ignore */ }
    try { disposeDelegationEventObserver?.(); } catch { /* ignore */ }
    try { disposeN1TurnObserver?.(); } catch { /* ignore */ }
    disposeN1TurnObserver = null;
    disposeDelegationEventObserver = null;
    try { delegationCoordinator.dispose(); } catch { /* ignore */ }
    home?.dispose();
    // In-memory replay buffers have no timer; expire and remove every known session at teardown.
    // Active inquiries observe the HomeService abort above and unregister their cancel handles.
    try { companionV2Runtime?.stream?.broker.sweep(Number.MAX_SAFE_INTEGER); } catch { /* ignore */ }
    try { companionV2Runtime?.companionToolLoopRunner?.dispose(); } catch { /* ignore */ }
    try { companionV2Runtime?.companionToolLoop?.dispose(); } catch { /* ignore */ }
    try { companionCapabilityTicketRuntime?.dispose(); } catch { /* ignore */ }
    try { sessionSyncAbort.abort(); } catch { /* ignore */ }
    try { disposeRoutes(); } catch { /* ignore */ }
    try { disposeScheduleAiTask(); } catch { /* ignore */ }
    try { disposeDispatchSteering(); } catch { /* ignore */ }
    try { disposeNotifyEscalated(); } catch { /* ignore */ }
    try { disposeProposalReady(); } catch { /* ignore */ }
    try { stationRelay.dispose(); } catch { /* ignore */ }
    try { avatarRuntimeRunner?.stop(); } catch { /* ignore */ }
    try { steeringDispatcher.dispose(); } catch { /* ignore */ }
    try { void agentLinkHost.dispose().catch(() => {}); } catch { /* ignore */ }
    try { disposeSessionQueryMount(); } catch { /* ignore */ }
    try { disposeSessionPersistenceMount(); } catch { /* ignore */ }
    try { disposeSessionControllerMount(); } catch { /* ignore */ }
    try { disposeWorkspaceRegistryMount(); } catch { /* ignore */ }
    try { disposeAgentPresetsMount(); } catch { /* ignore */ }
    try { disposeLlmMount(); } catch { /* ignore */ }
    try { disposeDefaultModel(); } catch { /* ignore */ }
    try { aiWorker.dispose(); } catch { /* ignore */ }
    try { disposeSteeringTools(); } catch { /* ignore */ }
    try { questionRouter.dispose(); } catch { /* ignore */ }
    try { sessionAlertsPlugin?.dispose(); } catch { /* ignore */ }
    try { sessionAlerts.clear(); } catch { /* ignore */ }
    try { sessionOpenTickets?.clear(); } catch { /* ignore */ }
    try { sessionAnswerTickets?.clear(); } catch { /* ignore */ }
    try { sessionAnswerGate?.clear(); } catch { /* ignore */ }
    try { disposeActionCards(); } catch { /* ignore */ }
    try { disposeSkills(); } catch { /* ignore */ }
    try { disposeSessionGuidance?.(); } catch { /* ignore */ }
    try { disposeProjectRoleContext(); } catch { /* ignore */ }
    try { disposeSharedMemoryContext(); } catch { /* ignore */ }
    try { disposeAgentGuards(); } catch { /* ignore */ }
    try { outbox.clear(); } catch { /* ignore */ }
  };

  const beginShutdownOnce = (): Promise<void> => {
    if (shutdownStarted && pendingDrainPromise) {
      return pendingDrainPromise;
    }
    shutdownStarted = true;
    disposed = true;
    projectSecrets.dispose();
    teardownServicesSync();
    const backfillDone = backfillScheduler.dispose().catch(() => {});
    // Tiering must settle BEFORE the ingest client is disposed (it drives the single writer).
    const tieringDone = tieringScheduler.dispose().catch(() => {});
    const presenceDone = desktopPresence?.stop().catch(() => {}) ?? Promise.resolve();
    try { analysisAutoRunner.dispose(); } catch { /* ignore */ }
    try { analysisRunner.dispose(); } catch { /* ignore */ }
    try { sessionRuntime.flushNow(); } catch { /* ignore */ }
    try { disposeSessionRuntime(); } catch { /* ignore */ }
    const ingestDone = corpusIngestClient.dispose().catch(() => {});
    const stationDone = stationRelay.drain().catch(() => {});
    const avatarDone = avatarRuntimeRunner?.dispose().catch(() => {}) ?? Promise.resolve();
    pendingDrainPromise = Promise.allSettled([backfillDone, tieringDone, ingestDone, stationDone, presenceDone, avatarDone]).then(() => undefined);
    return pendingDrainPromise;
  };

  const disposeAsync = async (): Promise<void> => {
    if (disposePromise) return disposePromise;
    const drain = beginShutdownOnce();
    // Cordis async teardown waits up to 3s for backfill & corpus worker drain BEFORE closing SQLite/DirLock
    // so adapter tail callbacks never hit a closed DatabaseSync.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<void>((resolveTimer) => {
      timer = setTimeout(resolveTimer, 3_000);
      (timer as { unref?: () => void }).unref?.();
    });
    disposePromise = Promise.race([drain, timeout])
      .finally(() => {
        if (timer) clearTimeout(timer);
        closeStorageOnce();
      })
      .then(() => undefined);
    return disposePromise;
  };

  const dispose = (): void => {
    // Synchronous teardown closes SQLite & DirLock immediately (preserves Windows sync test rmSync safety)
    const drain = beginShutdownOnce();
    closeStorageOnce();
    if (!disposePromise) {
      disposePromise = drain;
    }
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      dispose();
      return disposePromise ?? Promise.resolve();
    }, "dsh-superfish:runtime");
  }

  return {
    dataDir,
    engine,
    outbox,
    delegations: delegationCoordinator,
    sessionRuntime,
    steeringDispatcher,
    aiWorker,
    analysisRunner,
    analysisAutoRunner,
    executorRunner,
    stationProvisioner,
    stationRelay,
    avatar: avatarService,
    ...(avatarRelay ? { avatarRelay } : {}),
    ...(avatarRuntimeRunner ? { avatarRuntimeRunner } : {}),
    channelNotifier,
    questionRouter,
    sessionAlerts,
    panelHandler,
    corpusIngestClient,
    backfillScheduler,
    ...(companionSelf ? { companionSelf } : {}),
    ...(companionCoreMemory ? { companionCoreMemory } : {}),
    ...(companionCoreMemoryService ? { companionCoreMemoryService } : {}),
    ...(companionThreadSummaries ? { companionThreadSummaries } : {}),
    ...(companionThreadSummaryService ? { companionThreadSummaryService } : {}),
    ...(companionSummaryCandidateStore ? { companionSummaryCandidateStore } : {}),
    ...(companionSummaryCandidateService ? { companionSummaryCandidateService } : {}),
    ...(companionSelfSuggestionStore ? { companionSelfSuggestionStore } : {}),
    ...(companionSelfSuggestionService ? { companionSelfSuggestionService } : {}),
    ...(companionSummaryAutoPolicy ? { companionSummaryAutoPolicy } : {}),
    ...(companionSummaryAutoScheduler ? { companionSummaryAutoScheduler } : {}),
    ...(companionForgetService ? { companionForgetService } : {}),
    ...(companionForgetAuditStore ? { companionForgetAuditStore } : {}),
    ...(companionModelCallAuditStore ? { companionModelCallAuditStore } : {}),
    ...(companionProvenanceView ? { companionProvenanceView } : {}),
    companionChangeLedger,
    ...(companionCapabilityRegistry ? { companionCapabilityRegistry } : {}),
    ...(companionCapabilityGateway ? { companionCapabilityGateway } : {}),
    ...(companionCapabilityGrantRequestService ? { companionCapabilityGrantRequestService } : {}),
    ...(companionCapabilityTicketRuntime ? { companionCapabilityTicketRuntime } : {}),
    ...(companionToolLoop ? { companionToolLoop } : {}),
    ...(companionToolLoopRunner ? { companionToolLoopRunner } : {}),
    ...(companionAutonomyStore ? { companionAutonomyStore } : {}),
    ...(companionAutonomyScheduler ? { companionAutonomyScheduler } : {}),
    ...(companionAutonomyInbox ? { companionAutonomyInbox } : {}),
    ...(toolCarrierProvisionService ? { toolCarrierProvisionService } : {}),
    desktopPresence,
    ...(sessionOpenTickets ? { sessionOpenTickets } : {}),
    ...(sessionAnswerTickets ? { sessionAnswerTickets } : {}),
    ...(sessionAnswerGate ? { sessionAnswerGate } : {}),
    toolRegistrationErrors: disposeSteeringTools.registrationErrors,
    dispose,
    disposeAsync,
  };
}

/**
 * Cordis 4.x plugin entrypoint. MUST return `undefined` (void).
 */
export function apply(ctx: HostContextLike, config?: SuperfishPluginConfig): void {
  bootRuntime(ctx, config, false);
}

/**
 * Test & offline-preview entrypoint returning the full runtime handle for deterministic verification.
 */
export function applyForTest(
  ctx: HostContextLike,
  config?: SuperfishPluginConfig,
  testSeams?: AgentLinkHostTestSeams,
): SuperfishRuntimeHandle {
  return bootRuntime(
    ctx,
    {
      corpusBackfillOnBoot: false,
      corpusPreferDirect: true,
      strictExecutorProjectRoots: false,
      factoryPresetOnBoot: false,
      stationRelayOnBoot: false,
      avatarRunnerOnBoot: false,
      delegationCoordinatorOnBoot: false,
      n1ExecutionOnBoot: false,
      ...config,
    },
    true,
    testSeams,
  );
}
