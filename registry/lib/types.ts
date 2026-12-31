import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Request and response as Vercel's Node.js runtime passes them to a handler: the plain Node
 * objects plus its helpers. Declared here because these types were all we used from
 * `@vercel/node`, which pins vulnerable versions of tar, undici and others (#1439). Vercel
 * supplies the runtime itself at deploy time.
 */
export type VercelRequest = IncomingMessage & {
  query: { [key: string]: string | string[] };
  cookies: { [key: string]: string };
  // biome-ignore lint/suspicious/noExplicitAny: parsed, unvalidated client input, as in @vercel/node
  body: any;
};

export type VercelResponse = ServerResponse & {
  send: (body: unknown) => VercelResponse;
  json: (jsonBody: unknown) => VercelResponse;
  status: (statusCode: number) => VercelResponse;
  redirect: (statusOrUrl: string | number, url?: string) => VercelResponse;
};

export interface JwtPayload {
  sub: string;
  email: string | null;
  orgs: string[];
  iat?: number;
  exp?: number;
}

export type NamespaceValidation = { valid: true; error: null } | { valid: false; error: string };

export interface DossierValidation {
  valid: boolean;
  errors: string[];
}

export interface PublishPermission {
  allowed: boolean;
  reason: string;
}

export interface FileContent {
  content: string;
  sha: string;
}

export interface ManifestDossier {
  name: string;
  title: string;
  version: string;
  path: string;
  description?: string | null;
  category?: string[] | null;
  tags?: string[];
  authors?: unknown[];
  tools_required?: unknown[];
  /** GitHub login of the publisher (from the verified JWT). Absent on entries published before #971. */
  published_by?: string | null;
  /** ISO timestamp of the publish. Absent on entries published before #971. */
  published_at?: string | null;
  [key: string]: unknown;
}

export interface Manifest {
  dossiers: ManifestDossier[];
  sha: string | null;
}

export interface GitHubCommitResponse {
  content: { name: string; path: string; sha: string } | null;
  commit: { sha: string; message: string };
}

export interface DeleteResult {
  found: boolean;
  version?: string | null;
  versionMismatch?: boolean;
  currentVersion?: string;
  requestedVersion?: string;
  file?: GitHubCommitResponse;
  manifest?: GitHubCommitResponse;
}
