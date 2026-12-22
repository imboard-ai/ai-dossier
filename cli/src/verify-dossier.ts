/**
 * Dossier verification module.
 *
 * Provides integrity (checksum), authenticity (signature), and risk
 * assessment for local files and remote URLs.
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type {
  ChecksumStatus,
  DossierFrontmatter,
  ParsedDossier,
  SignatureResult,
  SignatureStatus,
  VerificationRiskResult,
} from '@ai-dossier/core';
import {
  assessVerificationRisk,
  buildVerificationPayload,
  findTrustedIdentifier,
  getErrorMessage,
  isKmsKeyIdentifier,
  isSupportedPublicKey,
  loadTrustedKeys,
  normalizePublicKey,
  parseDossierContent,
  verifyIntegrity,
  verifySignature,
} from '@ai-dossier/core';

import { colors } from './color';
import { convertGitHubBlobToRaw } from './github-url';
import {
  checksumFailureGuidance,
  signatureFailureGuidance,
  type VerifySource,
} from './verify-guidance';

type Reporter = (...args: unknown[]) => void;

export interface VerifyOptions {
  verbose: boolean;
  report?: Reporter;
  /**
   * What the user asked for, when `input` is a private copy of it. `run` deletes
   * its copy on exit, so messages and suggested commands must never name it.
   */
  source?: VerifySource;
}

// ============================================================================
// Download with redirect depth limit
// ============================================================================

const MAX_REDIRECTS = 10;

export async function downloadFile(url: string, redirectCount = 0): Promise<string> {
  if (redirectCount >= MAX_REDIRECTS) {
    throw new Error(`Too many redirects (max ${MAX_REDIRECTS})`);
  }

  const resolvedUrl = redirectCount === 0 ? convertGitHubBlobToRaw(url) : url;

  return new Promise((resolve, reject) => {
    const protocol = resolvedUrl.startsWith('https://') ? https : http;

    protocol
      .get(resolvedUrl, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          const location = res.headers.location;
          if (!location) {
            return reject(new Error(`Redirect without Location header from ${resolvedUrl}`));
          }
          return downloadFile(location, redirectCount + 1)
            .then(resolve)
            .catch(reject);
        }

        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
        }

        let data = '';
        res.on('data', (chunk: string) => {
          data += chunk;
        });
        res.on('end', () => resolve(data));
      })
      .on('error', reject);
  });
}

// ============================================================================
// Signature check (wraps core)
// ============================================================================

export interface SignatureCheckResult {
  present: boolean;
  verified: boolean;
  trusted: boolean;
  message: string;
}

/**
 * Check a parsed dossier's signature. Takes the on-disk frontmatter and shape
 * along with the logical view because a v3 signature covers the former.
 */
export async function checkSignature(
  parsed: Pick<ParsedDossier, 'frontmatter' | 'body' | 'rawFrontmatter' | 'shape'>
): Promise<SignatureCheckResult> {
  const { frontmatter } = parsed;
  if (!frontmatter.signature) {
    return {
      present: false,
      verified: false,
      trusted: false,
      message: 'No signature present',
    };
  }

  const signature = frontmatter.signature;

  // The trusted-key list and the signature block do not always carry the same
  // encoding; core resolves that across every form the signature offers.
  const trustedName = findTrustedIdentifier(loadTrustedKeys(), signature);
  const isTrusted = trustedName !== undefined;

  // Core picks the scheme from `covers` (v1 body-only, v2 frontmatter+body, v3
  // spec-shaped on-disk frontmatter) and refuses an unknown one or a scheme that
  // does not match the file's shape — reported as a failed check, not a crash.
  let signedPayload: string;
  try {
    signedPayload = buildVerificationPayload(parsed);
  } catch (err) {
    return {
      present: true,
      verified: false,
      trusted: false,
      message: `Verification error: ${getErrorMessage(err)}`,
    };
  }

  const result = await verifySignature(signedPayload, signature as SignatureResult);

  if (result.valid) {
    return {
      present: true,
      verified: true,
      trusted: isTrusted,
      message: isTrusted
        ? `Verified signature from trusted source: ${trustedName}`
        : 'Valid signature but key is not in trusted list',
    };
  }

  if (result.error) {
    return {
      present: true,
      verified: false,
      trusted: false,
      message: `Verification error: ${result.error}`,
    };
  }

  return {
    present: true,
    verified: false,
    trusted: isTrusted,
    message: 'Signature verification FAILED',
  };
}

/** Where imboard-ai publishes its signing keys, separately from the registry. */
const OFFICIAL_KEYS_URL = 'https://github.com/imboard-ai/ai-dossier/blob/main/KEYS.txt';

/** Cap on the identifier suggested below, so a padded `signed_by` cannot fill the terminal. */
const MAX_SUGGESTED_IDENTIFIER_LENGTH = 64;

/**
 * Print the `ai-dossier keys add` command that would trust this signer.
 *
 * Every byte here comes from a dossier that is not yet trusted and is printed as
 * a command the user is invited to paste into a shell, so both halves are
 * constrained first. `signed_by` is free-form, and quotes, `$` or backticks in a
 * signer name would turn the hint into arbitrary command execution, so it is
 * stripped to characters that cannot mean anything to the shell. The key is
 * printed only when it is one `keys add` would actually accept — normalization
 * hands back anything it cannot interpret, and printing that inside quotes would
 * splice attacker-chosen text into the command.
 */
function printTrustHint(signature: DossierFrontmatter['signature'], report: Reporter): void {
  // Suggest exactly the key `findTrustedIdentifier` will look up, or the command
  // would appear to succeed and change nothing: the KMS key ARN for a KMS
  // signature, the public key otherwise. Normalized to the canonical raw-key
  // base64, since `public_key` is a multi-line PEM on dossiers signed before
  // 0.8.7 — which would make this command unrunnable.
  const isKms = signature?.algorithm === 'ECDSA-SHA-256';
  const publicKey = isKms
    ? signature?.key_id
    : signature?.public_key && normalizePublicKey(signature.public_key);

  if (!publicKey || !(isSupportedPublicKey(publicKey) || isKmsKeyIdentifier(publicKey))) {
    report(
      `\n   ${colors.cyan}This signature carries no key in a form that can be trusted.${colors.reset}\n`
    );
    return;
  }

  const identifier =
    signature?.signed_by
      ?.split('<')[0]
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9._-]/g, '')
      .slice(0, MAX_SUGGESTED_IDENTIFIER_LENGTH) || 'unknown-signer';

  report(
    `\n   ${colors.cyan}This key comes from the dossier itself, so it does not prove who signed it.${colors.reset}`
  );
  report('   Compare it with a key the publisher lists somewhere else.');
  report(`   imboard-ai lists its keys at ${OFFICIAL_KEYS_URL}`);
  report(`\n   ${colors.cyan}Only if it matches, trust this signer with:${colors.reset}`);
  report(`   ${colors.bright}ai-dossier keys add "${publicKey}" "${identifier}"${colors.reset}\n`);
}

// ============================================================================
// Main verification
// ============================================================================

export async function verifyDossier(input: string, options: VerifyOptions): Promise<boolean> {
  const report = options.report ?? console.log;
  const shown = options.source?.name ?? input;
  const registry = options.source?.registry ?? false;
  const log = (message: string, color: keyof typeof colors = 'reset') =>
    report(`${colors[color]}${message}${colors.reset}`);
  const error = (message: string) => log(`❌ ${message}`, 'red');
  const success = (message: string) => log(`✅ ${message}`, 'green');
  const warning = (message: string) => log(`⚠️  ${message}`, 'yellow');
  const info = (message: string) => log(`ℹ️  ${message}`, 'cyan');
  const printGuidance = (lines: string[]) => {
    report('');
    for (const line of lines) report(line ? `   ${line}` : '');
    report('');
  };
  try {
    log(`\n${colors.bright}\uD83D\uDD10 Dossier Verification Tool${colors.reset}\n`);

    const isUrl = input.startsWith('http://') || input.startsWith('https://');
    let content: string;

    if (isUrl) {
      info(`Downloading: ${input}`);
      content = await downloadFile(input);
      success('Downloaded successfully');
    } else {
      info(`Reading: ${shown}`);
      content = fs.readFileSync(input, 'utf8');
      success('File read successfully');
    }

    // Parse dossier (using core directly)
    info('Parsing dossier...');
    const parsed = parseDossierContent(content);
    const { frontmatter, body } = parsed;
    success(`Parsed: ${frontmatter.title} v${frontmatter.version}`);

    if (options.verbose) {
      report(`\n${colors.bright}Dossier Metadata:${colors.reset}`);
      report(`  Title: ${frontmatter.title}`);
      report(`  Version: ${frontmatter.version}`);
      report(`  Risk Level: ${frontmatter.risk_level ?? 'not specified'}`);
    }

    // Verify checksum (using core directly)
    report(`\n${colors.bright}\uD83D\uDCCA Integrity Check:${colors.reset}`);
    const integrityResult = verifyIntegrity(body, frontmatter.checksum?.hash);
    const checksumPassed = integrityResult.status === 'valid';

    if (checksumPassed) {
      success('Checksum VALID - content has not been tampered with');
      if (options.verbose) {
        report(`   Hash: ${integrityResult.actualHash}`);
      }
    } else {
      error(
        integrityResult.status === 'missing'
          ? 'Checksum MISSING - dossier declares no checksum'
          : 'Checksum INVALID - content has been modified!'
      );
      printGuidance(
        checksumFailureGuidance({
          input: shown,
          registry,
          expected: integrityResult.expectedHash,
          actual: integrityResult.actualHash,
        })
      );
    }

    // Verify signature
    report(`\n${colors.bright}\uD83D\uDD0F Authenticity Check:${colors.reset}`);
    const signatureResult = await checkSignature(parsed);

    if (signatureResult.present) {
      if (signatureResult.verified && signatureResult.trusted) {
        success('Signature VERIFIED - from trusted author');
      } else if (signatureResult.verified && !signatureResult.trusted) {
        warning(signatureResult.message);
        if (frontmatter.signature?.signed_by) {
          report(`   Signed by: ${frontmatter.signature.signed_by}`);
        }
        printTrustHint(frontmatter.signature, report);
      } else {
        warning(signatureResult.message);
        if (frontmatter.signature?.signed_by) {
          report(`   Signed by: ${frontmatter.signature.signed_by}`);
        }
        printGuidance(
          signatureFailureGuidance({
            input: shown,
            registry,
            error: signatureResult.message.startsWith('Verification error: ')
              ? signatureResult.message.slice('Verification error: '.length)
              : undefined,
          })
        );
      }
    } else {
      warning('No signature present (dossier is unsigned)');
    }

    // Assess risk (using core function)
    report(`\n${colors.bright}\uD83D\uDD34 Risk Assessment:${colors.reset}`);
    const checksumStatus: ChecksumStatus = { passed: checksumPassed };
    const signatureStatus: SignatureStatus = {
      present: signatureResult.present,
      verified: signatureResult.verified,
      trusted: signatureResult.trusted,
    };
    const risk: VerificationRiskResult = assessVerificationRisk(
      frontmatter.risk_level,
      checksumStatus,
      signatureStatus
    );

    const riskColors: Record<string, keyof typeof colors> = {
      low: 'green',
      medium: 'yellow',
      high: 'yellow',
      critical: 'red',
    };

    log(`   Risk Level: ${risk.level.toUpperCase()}`, riskColors[risk.level] || 'reset');

    if (risk.issues.length > 0) {
      report(`\n   Issues Found:`);
      risk.issues.forEach((issue) => {
        report(`   - ${issue}`);
      });
    }

    // Recommendation
    report(`\n${colors.bright}Recommendation:${colors.reset}`, risk.recommendation);

    if (risk.recommendation === 'BLOCK') {
      error('\nDO NOT EXECUTE this dossier');
      report('   Security verification failed.');
      report('   This dossier may have been tampered with or is from an untrusted source.\n');
      return false;
    } else if (risk.level === 'medium' || risk.level === 'high') {
      warning('\nProceed with CAUTION');
      report('   Review the dossier code before executing.');
      report('   Consider the risk level and your trust in the source.\n');
      return true;
    } else {
      success('\nSafe to execute');
      report('   Dossier passed security verification.\n');
      return true;
    }
  } catch (err) {
    error(`\nVerification failed: ${(err as Error).message}`);
    if (options.verbose) {
      console.error(err);
    }
    return false;
  }
}

// ============================================================================
// CLI argument parsing
// ============================================================================

export interface ParsedArgs {
  verbose: boolean;
  help: boolean;
  input: string | null;
}

export function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  const options: ParsedArgs = {
    verbose: false,
    help: false,
    input: null,
  };

  for (const arg of args) {
    if (arg === '--verbose' || arg === '-v') {
      options.verbose = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (!options.input) {
      options.input = arg;
    }
  }

  return options;
}

export function showHelp(): void {
  console.log(`
${colors.bright}Dossier Verification CLI${colors.reset}

${colors.bright}Usage:${colors.reset}
  dossier-verify <file-or-url>              Verify dossier security
  dossier-verify --verbose <file-or-url>    Show detailed verification

${colors.bright}Exit Codes:${colors.reset}
  0 - Verification passed (safe to execute)
  1 - Verification failed (do not execute)
  2 - Error occurred (cannot verify)

${colors.bright}Examples:${colors.reset}
  # Verify local file
  dossier-verify path/to/dossier.ds.md

  # Verify remote dossier
  dossier-verify https://example.com/dossier.ds.md

  # Use in shell script
  if dossier-verify "$URL"; then
    claude-code "run $URL"
  else
    echo "Security verification failed"
  fi

${colors.bright}Security Checks:${colors.reset}
  \u2713 SHA256 checksum verification (required)
  \u2713 Signature verification (if present)
  \u2713 Trusted keys check
  \u2713 Risk level assessment

${colors.bright}More Information:${colors.reset}
  Documentation: https://github.com/imboard/ai-dossier
  Security: SECURITY_STATUS.md
  Protocol: PROTOCOL.md
`);
}

// ============================================================================
// CLI entry point
// ============================================================================

export async function main(): Promise<void> {
  const options = parseArgs();

  if (options.help || !options.input) {
    showHelp();
    process.exit(options.help ? 0 : 2);
  }

  const passed = await verifyDossier(options.input, options);

  if (!passed) {
    process.exit(1);
  }

  process.exit(0);
}
