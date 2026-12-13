import { describe, expect, it } from 'vitest';
import {
  isTrustedAuthorAssociation,
  isTrustedComment,
  parseTrustedApps,
  trustedAppFor,
} from '../trusted-author';

describe('isTrustedAuthorAssociation (#808)', () => {
  it('trusts OWNER, MEMBER and COLLABORATOR', () => {
    for (const a of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      expect(isTrustedAuthorAssociation(a)).toBe(true);
    }
  });

  it('rejects every other GitHub association, BOT (not a real value), and non-strings', () => {
    for (const a of [
      'CONTRIBUTOR',
      'FIRST_TIMER',
      'FIRST_TIME_CONTRIBUTOR',
      'MANNEQUIN',
      'NONE',
      'BOT',
      'owner',
      '',
      undefined,
      null,
      7,
      {},
    ]) {
      expect(isTrustedAuthorAssociation(a)).toBe(false);
    }
  });
});

describe('GitHub App allowlist (#1289)', () => {
  const APPS = ['imboard-agent'];
  const asApp = { appSlug: 'imboard-agent', userType: 'Bot', userLogin: 'imboard-agent[bot]' };

  it('trusts an allowlisted App posting as itself', () => {
    expect(trustedAppFor(asApp, APPS)).toBe('imboard-agent');
  });

  it('rejects an App that is not on the allowlist', () => {
    expect(
      trustedAppFor({ appSlug: 'other-app', userType: 'Bot', userLogin: 'other-app[bot]' }, APPS)
    ).toBeNull();
    expect(trustedAppFor(asApp, [])).toBeNull();
  });

  it('rejects a spoofed login with no performed_via_github_app', () => {
    expect(trustedAppFor({ userType: 'Bot', userLogin: 'imboard-agent[bot]' }, APPS)).toBeNull();
    expect(trustedAppFor({ userType: 'User', userLogin: 'imboard-agent' }, APPS)).toBeNull();
    expect(
      trustedAppFor({ appSlug: null, userType: 'Bot', userLogin: 'imboard-agent[bot]' }, APPS)
    ).toBeNull();
  });

  it('rejects a USER acting through the allowlisted App, and a mismatched bot login', () => {
    expect(
      trustedAppFor({ appSlug: 'imboard-agent', userType: 'User', userLogin: 'mallory' }, APPS)
    ).toBeNull();
    expect(
      trustedAppFor({ appSlug: 'imboard-agent', userType: 'Bot', userLogin: 'other[bot]' }, APPS)
    ).toBeNull();
  });

  it('parseTrustedApps keeps only valid slugs and fails closed on anything else', () => {
    expect(parseTrustedApps(['imboard-agent', 'imboard-agent', 'a1'])).toEqual([
      'imboard-agent',
      'a1',
    ]);
    expect(parseTrustedApps(['*', 'Bad', '-x', 'x-', 'a b', 'a[bot]', 3, null])).toEqual([]);
    expect(parseTrustedApps('imboard-agent')).toEqual([]);
    expect(parseTrustedApps(['github-actions', 'dependabot', 'imboard-agent'])).toEqual([
      'imboard-agent',
    ]);
    expect(parseTrustedApps(undefined)).toEqual([]);
  });

  it('isTrustedComment: trusted association OR a verified App, nothing else', () => {
    expect(isTrustedComment({ authorAssociation: 'MEMBER' })).toBe(true);
    expect(isTrustedComment({ authorAssociation: 'NONE', trustedApp: 'imboard-agent' })).toBe(true);
    expect(isTrustedComment({ authorAssociation: 'NONE' })).toBe(false);
    expect(isTrustedComment({ authorAssociation: 'NONE', trustedApp: '' })).toBe(false);
    expect(isTrustedComment({ trustedApp: true })).toBe(false);
  });
});
