#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import * as prescreenModule from '../cli/src/prescreen.ts';

const { prescreenIssue, PRESCREEN_SCHEMA } = prescreenModule.default ?? prescreenModule;
const VERSION = 'lifecycle-profile:v1';
const profiles = ['micro', 'standard', 'current-defaults', 'critical'];
const mandatoryChecks = [
  'blind-conformance',
  'repository-test-and-ci-gates',
  'commit-bound-verdict-and-release-evidence',
  'existing-merge-and-deploy-authorization',
];
const POLICIES = {
  micro: {
    planning: 'short-plan-with-acceptance-criteria-and-risk-check',
    review: 'conformance-plus-all-existing-path-and-dimension-triggers',
    model: 'repository-mechanical-tier-for-routine-work; strongest-for-conformance',
    testing: 'focused-reproduction-plus-existing-required-gates',
    evidence: 'reproduction-and-results-bound-to-the-reviewed-tree',
  },
  standard: {
    planning: 'current-plan',
    review: 'current-review-tier-and-dimension-rules',
    model: 'repository-default-tier-routing; strongest-for-conformance',
    testing: 'affected-tests-plus-existing-required-gates',
    evidence: 'current-plan-review-and-ship-evidence',
  },
  critical: {
    planning: 'current-plan-plus-explicit-risk-and-rollback-evidence',
    review: 'full-review-including-security-and-blind-conformance',
    model: 'strong-tier-for-implementation-and-review; strongest-for-conformance',
    testing: 'targeted-risk-regression-plus-existing-required-gates',
    evidence: 'risk-regression-rollback-and-final-tree-evidence',
  },
  'current-defaults': {
    planning: 'current-plan',
    review: 'current-review-tier-and-dimension-rules',
    model: 'repository-default-tier-routing; strongest-for-conformance',
    testing: 'existing-test-and-ci-gates',
    evidence: 'current-plan-review-and-ship-evidence',
  },
};

function classify(input) {
  const { title, body, labels, files, classification, visualReview, discoveredRisk } = input;
  if (
    typeof title !== 'string' ||
    typeof body !== 'string' ||
    !Array.isArray(labels) ||
    !labels.every((label) => typeof label === 'string') ||
    (files !== undefined &&
      (!Array.isArray(files) || !files.every((file) => typeof file === 'string' && file.trim()))) ||
    (discoveredRisk !== undefined && typeof discoveredRisk !== 'boolean')
  )
    throw new Error(
      'Expected issue title, body, labels, and optional paths and discovered-risk flag.'
    );

  const { reasons, review } = prescreenIssue({ title, body, labels, predictedFiles: files });
  const checks = [...new Set(reasons.map(({ check }) => check))];
  const fullReview = review === 'full' || classification?.review === 'full';
  // The prescreen's path rules are narrower than per-issue review Stage 1.
  const touchesReviewFloor = files?.some((file) =>
    /(?:^|\/)(?:\.github|security|crypto|infra|terraform)(?:[./]|$)/i.test(file)
  );
  if (
    discoveredRisk ||
    touchesReviewFloor ||
    classification?.risk === 'high' ||
    checks.includes('path-floor') ||
    checks.includes('text-floor')
  ) {
    return { profile: 'critical', reason: 'known-risk-floor', checks, fullReview };
  }
  if (
    !['low', 'med'].includes(classification?.risk) ||
    !Number.isFinite(classification.confidence) ||
    classification.confidence < 0.6 ||
    classification.confidence > 1 ||
    !['focused', 'broad'].includes(classification.testScope) ||
    !Number.isSafeInteger(classification.estimatedLines) ||
    classification.estimatedLines < 0 ||
    typeof visualReview !== 'boolean'
  )
    return { profile: 'current-defaults', reason: 'unknown-or-low-confidence', checks, fullReview };

  if (
    classification.risk === 'low' &&
    classification.confidence >= 0.85 &&
    classification.testScope === 'focused' &&
    classification.estimatedLines <= 20 &&
    files?.length === 1 &&
    visualReview === false
  )
    return { profile: 'micro', reason: 'bounded-low-risk-change', checks, fullReview };
  return { profile: 'standard', reason: 'normal-lifecycle-depth', checks, fullReview };
}

export function recommendLifecycle(input, prior) {
  const { run } = input;
  if (typeof run !== 'string' || !/^[\w.-]+\/[\w.-]+#([1-9]\d*):r-\1-[\w-]+$/.test(run))
    throw new Error('Expected a repository-qualified lifecycle run identity.');
  if (
    prior !== undefined &&
    (!prior ||
      prior.schema !== VERSION ||
      prior.classifier !== PRESCREEN_SCHEMA ||
      prior.mode !== 'shadow' ||
      typeof prior.fullReview !== 'boolean' ||
      prior.run !== run ||
      !profiles.includes(prior.profile) ||
      typeof prior.visualRequired !== 'boolean')
  )
    throw new Error('Cannot resume an incompatible lifecycle snapshot.');

  const candidate = classify(input);
  const retained = prior && profiles.indexOf(prior.profile) > profiles.indexOf(candidate.profile);
  const profile = retained ? prior.profile : candidate.profile;
  const visualRequired = input.visualReview === true || prior?.visualRequired === true;
  const fullReview = profile === 'critical' || candidate.fullReview || prior?.fullReview === true;
  const requirements = [...mandatoryChecks];
  if (visualRequired) requirements.push('visual-conformance');
  if (fullReview) requirements.push('full-review', 'security-review');
  if (profile === 'critical') requirements.push('risk-regression-and-rollback');
  return {
    schema: VERSION,
    classifier: PRESCREEN_SCHEMA,
    mode: 'shadow',
    run,
    profile,
    reason: retained ? 'retained-higher-depth-on-resume' : candidate.reason,
    prescreenChecks: candidate.checks,
    visualRequired,
    fullReview,
    policy: {
      ...POLICIES[profile],
      ...(fullReview ? { review: POLICIES.critical.review } : {}),
    },
    requirements,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [inputPath, priorPath, ...extra] = process.argv.slice(2);
    if (!inputPath || extra.length)
      throw new Error(
        'Usage: node --import tsx scripts/lifecycle-profile-shadow.mjs <input.json> [prior.json]'
      );
    const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
    const output = recommendLifecycle(read(inputPath), priorPath ? read(priorPath) : undefined);
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
