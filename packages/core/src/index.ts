/**
 * @ai-dossier/core - Core verification and parsing logic for dossier automation standard
 *
 * This package provides:
 * - Dossier parsing (frontmatter + body extraction)
 * - Checksum verification (SHA256 integrity checks)
 * - Signature verification (Minisign and AWS KMS)
 * - Output coherence validation
 * - Headless-agent usage parsing (token/cost from claude/opencode JSON results)
 * - runs.jsonl entry schema and path (shared by cli + sched)
 * - TypeScript type definitions
 */

// Agent usage exports (headless-agent JSON result parsing, shared by cli + sched)
export type { AgentRunUsage, AnnouncedWaitEvidence, DispatchApiError } from './agent-usage';
export {
  isOpenCodeUsageStream,
  parseAgentUsage,
  parseAnnouncedWait,
  parseDispatchApiError,
  parseLastToolUse,
  parseOpenCodeUsage,
  SCHED_DISPATCH_EVENT,
  usageParserFor,
} from './agent-usage';
// Checksum exports
export { calculateChecksum, verifyIntegrity } from './checksum';
// Coherence validation exports
export type {
  CoherenceContext,
  CoherenceDiagnostic,
  CoherenceResult,
  CoherenceSeverity,
  DeclaredOutputSchema,
  StepOutput,
} from './coherence';
export { validateCoherence, validateStepCoherence } from './coherence';
// Dry-run (static preview) exports
export type {
  DryRunCommand,
  DryRunEnv,
  DryRunFile,
  DryRunKind,
  DryRunLevel,
  DryRunNetwork,
  DryRunPlan,
  DryRunScoreComponent,
} from './dry-run';
export {
  analyzeDryRun,
  DRY_RUN_DISCLAIMER,
  DRY_RUN_SCHEMA_VERSION,
  levelForScore,
} from './dry-run';
// Evidence exports
export type { EvidenceEntry, EvidenceRecord, EvidenceRef } from './evidence';
export {
  createEvidenceRecord,
  EVIDENCE_MAX_BYTES,
  EVIDENCE_MAX_RATIONALE_CHARS,
  EVIDENCE_SCHEMA_VERSION,
  evidenceMatchesDossier,
  parseEvidence,
  validateEvidence,
} from './evidence';
export type { FormatOptions, FormatResult } from './formatter';
// Formatter exports
export { formatDossierContent, formatDossierFile } from './formatter';
export type {
  LintConfig,
  LintDiagnostic,
  LintResult,
  LintRule,
  LintRuleContext,
  LintSeverity,
  RuleSeverityOverride,
} from './linter';
// Linter exports
export {
  defaultRules,
  LintRuleRegistry,
  lintDossier,
  lintDossierFile,
  loadLintConfig,
} from './linter';
// Portable local paths — keep home directories out of posted comments (#1085)
export type { LocalPathOptions } from './local-path';
export {
  anchorFromCommonDir,
  containsHomePath,
  isPortablePath,
  LOCAL_PATH_TOKEN,
  parseWorktreePorcelain,
  REPO_PATH_TOKEN,
  redactHomePaths,
  resolvePortablePath,
  toPortablePath,
} from './local-path';
// Parser exports
export {
  parseDossierContent,
  parseDossierFile,
  RECOMMENDED_FIELDS,
  REQUIRED_FIELDS,
  VALID_RISK_LEVELS,
  VALID_STATUSES,
  validateFrontmatter,
} from './parser';
export type {
  ChecksumStatus,
  ContentRiskResult,
  SignatureStatus,
  VerificationRiskLevel,
  VerificationRiskResult,
} from './risk-assessment';
// Risk assessment exports
export { assessContentRisk, assessVerificationRisk } from './risk-assessment';
// runs.jsonl entry schema (shared by cli + sched)
export type { RunLogEntry } from './run-log-entry';
export { runsLogPath } from './run-log-entry';
// Security scanner exports
export type {
  SecurityCategory,
  SecurityFinding,
  SecurityReport,
  SecurityRule,
  SecurityRuleContext,
  SecurityRuleSeverityOverride,
  SecurityScanConfig,
  SecuritySeverity,
} from './security-scanner';
export {
  buildReport,
  defaultSecurityRules,
  SecurityRuleRegistry,
  scanDossier,
  scanDossierFile,
  scanMarkdown,
} from './security-scanner';
// Signature exports
export type { TrustedKeyEntry, TrustedKeyProblem } from './signature';
export {
  findTrustedIdentifier,
  isKmsKeyIdentifier,
  loadTrustedKeys,
  parseTrustedKeys,
  reportTrustedKeyProblems,
  trustedKeysFromContent,
  verifySignature,
  verifyWithEd25519,
  verifyWithKms,
} from './signature';
// Signer/Verifier interfaces and implementations
export {
  Ed25519Signer,
  Ed25519Verifier,
  getVerifierRegistry,
  KmsSigner,
  KmsVerifier,
  SignatureResult,
  Signer,
  Verifier,
  VerifierRegistry,
  VerifyResult,
} from './signers';
// Signing payload exports (key normalization + canonical signed payload)
export type { SignatureCoverage } from './signing-payload';
export {
  buildSignedPayload,
  buildVerificationPayload,
  canonicalizeFrontmatter,
  canonicalizeSpecFrontmatter,
  isSupportedPublicKey,
  normalizePublicKey,
  publicKeysMatch,
  SIGNATURE_COVERAGES,
  SIGNATURE_PAYLOAD_TAG_V2,
  SIGNATURE_PAYLOAD_TAG_V3,
  signatureCoverage,
  toSpkiPem,
} from './signing-payload';
// Spec-shape adapter (Agent Skills frontmatter layout, #1088)
export type { FrontmatterShape } from './spec-shape';
export {
  DOSSIER_METADATA_PREFIX,
  decodeSpecValue,
  encodeSpecValue,
  fromSpecFrontmatter,
  isSpecShapedFrontmatter,
  SPEC_SHAPE_WRITE_UNSUPPORTED,
  SPEC_TOP_LEVEL_FIELDS,
  SpecShapeError,
  toSpecFrontmatter,
} from './spec-shape';
export {
  buildSpecFrontmatter,
  deriveSkillName,
  foreignMetadata,
  renderSpecDossier,
  serializeSpecDossier,
  withSkillIdentity,
  withSpecField,
} from './spec-writer';
// Trace config resolver (precedence: env > project > user > defaults)
export type {
  ConfigLayer as TraceConfigLayer,
  ResolvedTraceConfig,
  TraceConfigOptions,
  TraceConfigSource,
} from './trace-config';
export { resolveTraceConfig } from './trace-config';
// Trace recorder exports (opt-in execution tracing — see registry /api/v1/traces)
export type {
  DossierTraceInfo,
  StepInput as TraceStepInput,
  TraceInput,
  TraceRecorder,
  TraceRecorderOptions,
  TraceStatus,
  TraceUpdate,
} from './trace-recorder';
export { createTraceRecorder, VALID_TRACE_STATUSES } from './trace-recorder';
// Trusted comment-author check shared by every issue-artifact reader (#808)
export {
  type AppAuthorship,
  isTrustedAuthorAssociation,
  isTrustedComment,
  parseTrustedApps,
  TRUSTED_APPS_CONFIG_FILE,
  TRUSTED_APPS_HINT,
  TRUSTED_APPS_KEY,
  TRUSTED_AUTHOR_ASSOCIATIONS,
  trustedAppFor,
} from './trusted-author';
// Type exports
export * from './types';
// Crypto utilities
export { sha256Hash, sha256Hex } from './utils/crypto';
// Error utilities
export { getErrorMessage, getErrorStack } from './utils/errors';
// File system utilities
export { readFileIfExists } from './utils/fs';
// URL scanning utilities
export {
  collectDeclaredUrls,
  findStaleReferences,
  findUndeclaredUrls,
  isPlaceholderUrl,
  isUrlCoveredByDeclared,
  scanBodyForUrls,
} from './utils/url-scanner';
// Verification utilities
export { createDefaultVerificationResult } from './utils/verification';
