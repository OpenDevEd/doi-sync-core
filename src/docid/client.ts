import { ProviderHttpError, retryAfterMsFromHeaders, type ProviderResponseHeaders } from '../resilience/errors.js';
import { DirectProviderOperationRunner, type ProviderOperationRunner } from '../resilience/provider-runner.js';
import { asRecord, asString } from '../guards.js';
import { DOCID_MAX_FILE_BYTES, type DocidDeposit, type DocidFile } from './deposit.js';

export interface DocidResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: ProviderResponseHeaders;
  readonly json: () => Promise<unknown>;
  readonly text: () => Promise<string>;
}

export type DocidFetchLike = (url: string, init: RequestInit) => Promise<DocidResponseLike>;

export interface DocidApiClientOptions {
  readonly fetch?: DocidFetchLike;
  /** The deployment, without `/api/v1`. Every deployment, demo included, mints real Handles. */
  readonly endpoint?: string;
  readonly operationRunner?: ProviderOperationRunner;
}

export interface DocidSession {
  readonly token: string;
  readonly refreshToken: string;
  /** The account's id, which its own records are listed under (`findDeposit`). */
  readonly userId: number;
}

/** A file a DOCiD record holds: its id there, the name it was sent under, and its Handle. */
export interface DocidHeldFile {
  readonly fileId: number;
  readonly filename: string;
  readonly handle: string;
}

/** What `addFile` did: found the file already there, added it, or left out one too large for DOCiD. */
export type DocidAddedFile = (DocidHeldFile & { readonly outcome: 'held' | 'added' }) | { readonly outcome: 'too-large'; readonly bytes: number };
/** What `replaceFile` did: put the new file in the old one's place, under its Handle, or left out one too large for DOCiD. */
export type DocidReplacedFile = { readonly outcome: 'replaced'; readonly fileId: number } | { readonly outcome: 'too-large'; readonly bytes: number };

/**
 * DOCiD's API (Africa PID Alliance). Sign-in tokens last 24 hours. A mint creates a permanent Handle at once, so each
 * carries an idempotency key: DOCiD answers a repeated key with the Handle it already minted.
 */
export class DocidApiClient {
  private readonly fetch: DocidFetchLike;
  private readonly endpoint: string;
  private readonly operationRunner: ProviderOperationRunner;

  constructor(options: DocidApiClientOptions = {}) {
    this.fetch = options.fetch ?? fetch;
    this.endpoint = (options.endpoint ?? 'https://docid.africapidalliance.org').replace(/\/+$/, '');
    this.operationRunner = options.operationRunner ?? new DirectProviderOperationRunner();
  }

  async signIn(input: { readonly email: string; readonly password: string }): Promise<DocidSession> {
    const body = asRecord(await this.json('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }));
    const userId = body?.['user_id'];
    if (typeof userId !== 'number') throw new Error('DOCiD answered a sign-in without user_id.');
    return { token: required(body?.['token'], 'token'), refreshToken: required(body?.['refresh_token'], 'refresh_token'), userId };
  }

  /** A new sign-in token from the refresh token, which DOCiD names `access_token` here. */
  async refresh(input: { readonly refreshToken: string }): Promise<string> {
    const body = asRecord(await this.json('/auth/refresh', { method: 'POST', headers: { Authorization: `Bearer ${input.refreshToken}` } }));
    return required(body?.['access_token'], 'access_token');
  }

  /** Mints the record's DOCiD, holding its title and description, before the deposit that fills it. */
  async mint(input: { readonly token: string; readonly title: string; readonly description: string; readonly idempotencyKey: string }): Promise<string> {
    const body = asRecord(await this.json('/cordoi/assign-doi/container-id', {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': input.idempotencyKey },
      body: JSON.stringify({ title: input.title, description: input.description })
    }));
    return required(body?.['id'] ?? asRecord(body?.['data'])?.['id'], 'id');
  }

  /** Deposits the record under its minted DOCiD. Not repeated by itself: a second deposit would make a second record. */
  async deposit(input: { readonly token: string; readonly deposit: DocidDeposit }): Promise<{ readonly publicationId: number; readonly docid: string }> {
    const form = formOf(input.deposit);
    const body = asRecord(await this.json('/publications/publish', { method: 'POST', headers: { Authorization: `Bearer ${input.token}` }, body: form }, { once: true }));
    const publication = asRecord(body?.['publication']);
    const publicationId = body?.['publication_id'];
    if (typeof publicationId !== 'number') throw new Error('DOCiD answered a deposit without a publication_id.');
    return { publicationId, docid: required(publication?.['document_docid'], 'publication.document_docid') };
  }

  /**
   * The account's own record deposited under a DOCiD, or null when it has none. A deposit DOCiD took but whose answer
   * never arrived is found here, so it is never sent a second time.
   */
  async findDeposit(input: { readonly token: string; readonly userId: number; readonly docid: string }): Promise<number | null> {
    const rows = await this.json(`/publications/my-docids/${input.userId}`, { method: 'GET', headers: { Authorization: `Bearer ${input.token}` } });
    if (!Array.isArray(rows)) throw new Error('DOCiD answered its list of records without a list.');
    const found = rows.map(asRecord).find((row) => row?.['document_docid'] === input.docid);
    return typeof found?.['id'] === 'number' ? found['id'] : null;
  }

  /**
   * Changes a deposited record: its title, its description and its DOI, which DOCiD lets the depositing account
   * change after the deposit. What isn't given stays as DOCiD holds it.
   */
  async update(input: { readonly token: string; readonly publicationId: number; readonly title?: string; readonly description?: string; readonly doi?: string }): Promise<void> {
    const fields: Array<readonly [string, string]> = [];
    if (input.title) fields.push(['documentTitle', input.title]);
    if (input.description) fields.push(['documentDescription', input.description]);
    if (input.doi) fields.push(['doi', input.doi]);
    await this.json(`/publications/update-publication/${input.publicationId}`, { method: 'PUT', headers: { Authorization: `Bearer ${input.token}` }, body: formOf({ fields, files: [] }) });
  }

  /**
   * Adds a file to a record the account deposited (`buildDocidFile`), which DOCiD gives a Handle of its own. A file of
   * the same name the record already holds, sent by a try whose answer never arrived or by the deposit itself, is
   * answered as `held` and never sent again, since each one sent mints another Handle. One over
   * `DOCID_MAX_FILE_BYTES` the record doesn't hold yet isn't sent: DOCiD would refuse it.
   */
  async addFile(input: { readonly token: string; readonly publicationId: number; readonly file: DocidDeposit }): Promise<DocidAddedFile> {
    const file = input.file.files[0]?.[1];
    if (!file) throw new Error('A file added to a DOCiD record needs its file.');
    const filename = storedName(file.filename);
    const held = (await this.files({ token: input.token, publicationId: input.publicationId })).find((kept) => kept.filename === filename);
    if (held) return { outcome: 'held', ...held };
    if (file.bytes.byteLength > DOCID_MAX_FILE_BYTES) return { outcome: 'too-large', bytes: file.bytes.byteLength };
    const body = asRecord(await this.json(`/publications/${input.publicationId}/files`, { method: 'POST', headers: { Authorization: `Bearer ${input.token}` }, body: formOf(input.file) }, { once: true }));
    const fileId = body?.['id'];
    if (typeof fileId !== 'number') throw new Error('DOCiD answered an added file without its id.');
    return { outcome: 'added', fileId, filename, handle: required(body?.['handle'], 'handle') };
  }

  /**
   * Puts a new file in the place of one a record the account deposited holds (`fileId`, from `files`), keeping that
   * file's Handle, title and identifiers: only the file changes. Sending it again replaces it again, so a try whose
   * answer was lost is safe. One over `DOCID_MAX_FILE_BYTES` isn't sent: DOCiD would refuse it.
   */
  async replaceFile(input: { readonly token: string; readonly publicationId: number; readonly fileId: number; readonly file: DocidFile }): Promise<DocidReplacedFile> {
    if (input.file.bytes.byteLength > DOCID_MAX_FILE_BYTES) return { outcome: 'too-large', bytes: input.file.bytes.byteLength };
    await this.json(`/publications/${input.publicationId}/files/${input.fileId}/replace`, { method: 'POST', headers: { Authorization: `Bearer ${input.token}` }, body: formOf({ fields: [], files: [['file', input.file]] }) });
    return { outcome: 'replaced', fileId: input.fileId };
  }

  /** Changes what a file of a record the account deposited is called and says it holds; its file, Handle and identifiers stay. */
  async updateFile(input: { readonly token: string; readonly publicationId: number; readonly fileId: number; readonly title: string; readonly description: string }): Promise<void> {
    await this.json(`/publications/${input.publicationId}/files/${input.fileId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: input.title.trim(), description: input.description.trim() })
    });
  }

  /** Takes a file off a record the account deposited (`fileId`, from `files`). One already gone is answered the same. */
  async deleteFile(input: { readonly token: string; readonly publicationId: number; readonly fileId: number }): Promise<void> {
    try {
      await this.json(`/publications/${input.publicationId}/files/${input.fileId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${input.token}` } });
    } catch (error) {
      if (!(error instanceof ProviderHttpError && error.status === 404)) throw error;
    }
  }

  /** The files a record the account deposited holds, each by the name it was sent under and its Handle. */
  async files(input: { readonly token: string; readonly publicationId: number }): Promise<DocidHeldFile[]> {
    const body = asRecord(await this.json(`/publications/get-publication-for-edit/${input.publicationId}`, { method: 'GET', headers: { Authorization: `Bearer ${input.token}` } }));
    const rows = body?.['publications_files'];
    if (!Array.isArray(rows)) throw new Error('DOCiD answered a record without its list of files.');
    return rows.map(asRecord).flatMap((row) => {
      const fileId = row?.['id'];
      // DOCiD keeps each upload as `<12 hex>_<name sent>`, so two of the same name never overwrite one another.
      const filename = asString(row?.['file_name'])?.replace(/^[0-9a-f]{12}_/, '');
      const handle = asString(row?.['handle_identifier']) ?? asString(row?.['generated_identifier']);
      return typeof fileId === 'number' && filename && handle ? [{ fileId, filename, handle }] : [];
    });
  }

  /** Retires the record: its DOCiD keeps resolving, to a tombstone. */
  async withdraw(input: { readonly token: string; readonly publicationId: number; readonly reason?: string }): Promise<void> {
    await this.json(`/publications/${input.publicationId}/delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input.reason ? { reason: input.reason } : {})
    });
  }

  /** Brings a retired record back. DOCiD answers an active one with 200 too. */
  async reinstate(input: { readonly token: string; readonly publicationId: number }): Promise<void> {
    await this.json(`/publications/${input.publicationId}/restore`, { method: 'POST', headers: { Authorization: `Bearer ${input.token}` } });
  }

  private async json(path: string, init: RequestInit, options: { readonly once?: boolean } = {}): Promise<unknown> {
    const operation = async () => {
      const response = await this.fetch(`${this.endpoint}/api/v1${path}`, { ...init, headers: { 'User-Agent': 'doi-sync-core', Accept: 'application/json', ...init.headers } });
      if (!response.ok) {
        throw new ProviderHttpError({ provider: 'docid', status: response.status, body: await response.text(), retryAfterMs: retryAfterMsFromHeaders(response.headers) });
      }
      return response.json();
    };
    const runner = this.operationRunner;
    // A deposit is sent once whatever the runner: without its own runOnce it isn't handed to a runner that retries.
    if (options.once) return runner.runOnce ? runner.runOnce('docid', operation) : operation();
    return runner.run('docid', operation);
  }
}

/**
 * A file's name as DOCiD stores it, after its `<12 hex>_` prefix: werkzeug's `secure_filename`, which keeps ASCII
 * letters, digits, `_`, `.` and `-`, joins words with `_` and trims `.` and `_` from both ends.
 */
function storedName(name: string): string {
  return (
    name
      .normalize('NFKD')
      .replace(/[^\t\n\r -~]/g, '')
      .replace(/[/\\]/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
      .join('_')
      .replace(/[^A-Za-z0-9_.-]/g, '')
      .replace(/^[._]+|[._]+$/g, '') || 'upload.bin'
  );
}

function required(value: unknown, field: string): string {
  const text = asString(value);
  if (!text) throw new Error(`DOCiD answered without ${field}.`);
  return text;
}

function formOf(deposit: DocidDeposit): FormData {
  const form = new FormData();
  for (const [name, value] of deposit.fields) form.append(name, value);
  for (const [name, file] of deposit.files) form.append(name, new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.contentType }), file.filename);
  return form;
}
