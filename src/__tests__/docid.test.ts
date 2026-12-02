import { describe, expect, it } from 'vitest';
import { DocidApiClient, type DocidFetchLike, type DocidResponseLike } from '../docid/client.js';
import { DOCID_MAX_FILE_BYTES, buildDocidDeposit, buildDocidFile, docidResourceType, type DocidLists } from '../docid/deposit.js';
import type { PublicationProviderMetadata } from '../publication/record.js';
import { ProviderHttpError } from '../resilience/errors.js';
import type { ProviderOperationRunner } from '../resilience/provider-runner.js';

// Replies as DOCiD's production API gave them on 2026-11-23, or as its source builds them (Africa-PID-Alliance/DOCiD 962837a).
const LOGIN = { status: true, message: 'Login successful', user_id: 203, user_name: 'openscholar', token: 'jwt-access', refresh_token: 'jwt-refresh' };
const MINTED = { success: true, message: 'PID registry operation completed', id: '20.500.14351/9f2c1e', data: { id: '20.500.14351/9f2c1e' } };
const PUBLISHED = { message: 'Publication created successfully', publication_id: 4321, publication: { id: 4321, document_docid: '20.500.14351/9f2c1e' } };

function reply(body: unknown, status = 200): DocidResponseLike {
  return { ok: status < 400, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) };
}

function recording(...replies: DocidResponseLike[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch: DocidFetchLike = (url, init) => {
    calls.push({ url, init });
    const next = replies.shift();
    if (!next) throw new Error(`unexpected request to ${url}`);
    return Promise.resolve(next);
  };
  return { calls, fetch };
}

const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

// DOCiD's lists as its production API gave them on 2026-11-23, with the two resource types its Publisher accounts may use.
const LISTS: DocidLists = {
  resourceTypes: [{ id: 21, name: 'Manuscripts' }, { id: 22, name: 'Book' }],
  publicationTypes: [{ id: 1, name: 'Article' }, { id: 5, name: 'Monograph' }, { id: 19, name: 'Book' }, { id: 18, name: 'Report' }],
  funderTypes: [{ id: 1, name: 'Grantor' }, { id: 2, name: 'Investor' }, { id: 3, name: 'Corporation' }]
};

const record: PublicationProviderMetadata = {
  itemType: 'Report',
  title: 'Monthly cash transfers to older people in Lusaka',
  publicationDate: '2026-11-01',
  license: 'cc-by-4.0',
  abstract: 'We interviewed 42 recipients.',
  doi: '10.53832/openscholar-reports.r100700',
  tags: [],
  creators: [
    { type: 'personal', name: 'Phiri, Mwila', creatorType: 'author', givenName: 'Mwila', familyName: 'Phiri', orcid: '0000-0002-1825-0097', affiliations: [{ name: 'University of Zambia', ror: '03gh19d69', country: 'ZM' }, { name: 'Zambia Social Policy Institute' }] },
    { type: 'personal', name: 'Chanda Mulenga', affiliations: [{ name: 'University of Zambia', ror: '03gh19d69', country: 'ZM' }] },
    { type: 'organizational', name: 'World Health Organization', creatorType: 'author' },
    { type: 'personal', name: 'Banda, Grace', creatorType: 'editor', givenName: 'Grace', familyName: 'Banda' }
  ],
  funding: [{ funderName: 'Wellcome Trust', funderRor: '029chgv08', awards: [] }, { funderName: 'Zambia Impact Fund', funderType: 'investor', awards: [] }]
};

describe('buildDocidDeposit', () => {
  it('names every field as DOCiD reads it, with each type found by its name', () => {
    const pdf = { filename: 'report.pdf', contentType: 'application/pdf', bytes: new Uint8Array([37, 80]) };
    const { fields, files } = buildDocidDeposit(record, { docid: '20.500.14351/9f2c1e', lists: LISTS, organizationTypes: { '03gh19d69': 'education' }, file: pdf });
    expect(Object.fromEntries(fields)).toEqual({
      documentDocid: '20.500.14351/9f2c1e',
      documentTitle: record.title,
      documentDescription: record.abstract,
      resourceType: '21',
      doi: record.doi,
      'creators[0][family_name]': 'Phiri',
      'creators[0][given_name]': 'Mwila',
      'creators[0][role]': '8',
      'creators[0][identifier]': 'orcid',
      'creators[0][orcid]': '0000-0002-1825-0097',
      'creators[0][affiliation]': 'University of Zambia',
      // A creator with one name is split on its last word, since DOCiD stops at the first creator without a family name.
      'creators[1][family_name]': 'Mulenga',
      'creators[1][given_name]': 'Chanda',
      'creators[1][role]': '8',
      'creators[1][affiliation]': 'University of Zambia',
      // A body keeps its name whole; the editor isn't an author, which is the only role DOCiD is sent.
      'creators[2][family_name]': 'World Health Organization',
      'creators[2][given_name]': '',
      'creators[2][role]': '8',
      // Each organization once, and each list counted from 0, as DOCiD reads each prefix until a gap.
      'organizationRor[0][name]': 'University of Zambia',
      'organizationRor[0][type]': 'education',
      'organizationRor[0][country]': 'ZM',
      'organizationRor[0][ror_id]': '03gh19d69',
      'organization[0][name]': 'Zambia Social Policy Institute',
      'organization[0][type]': '',
      'funders[0][name]': 'Wellcome Trust',
      'funders[0][type]': '1',
      'funders[0][ror_id]': '029chgv08',
      'funders[1][name]': 'Zambia Impact Fund',
      'funders[1][type]': '2',
      'filesPublications[0][title]': record.title,
      'filesPublications[0][description]': 'Full text',
      'filesPublications[0][publication_type]': '18',
      'filesPublications[0][file_type]': 'application/pdf',
      'filesPublications[0][identifier]': '1',
      'filesPublications[0][generated_identifier]': '20.500.14351/9f2c1e',
      'filesPublications[0][publication_date]': '2026-11-01',
      'filesPublications[0][license_id]': 'CC-BY-4.0',
      rightsDeclaration: 'true'
    });
    expect(files).toEqual([['filesPublications_0_file', pdf]]);
  });

  it('files a book as a Book where the account may, and everything else as Manuscripts', () => {
    expect(docidResourceType('Book', LISTS.resourceTypes)?.id).toBe(22);
    expect(docidResourceType('Book', [{ id: 21, name: 'Manuscripts' }])?.id).toBe(21);
    expect(docidResourceType('Thesis', LISTS.resourceTypes)?.id).toBe(21);
    const pdf = { filename: 'a.pdf', contentType: 'application/pdf', bytes: new Uint8Array() };
    const article = Object.fromEntries(buildDocidDeposit({ ...record, itemType: 'JournalArticle' }, { docid: 'x', lists: LISTS, file: pdf }).fields);
    expect(article['filesPublications[0][publication_type]']).toBe('1');
    // A licence DOCiD doesn't offer goes unsent, and so does the rights declaration that comes with one.
    const unlicensed = Object.fromEntries(buildDocidDeposit({ ...record, license: 'mit' }, { docid: 'x', lists: LISTS, file: pdf }).fields);
    expect([unlicensed['filesPublications[0][license_id]'], unlicensed['rightsDeclaration']]).toEqual([undefined, undefined]);
    // All rights reserved is the author's own licence by its rights statement, which DOCiD offers by its own code.
    const reserved = (url: string) => Object.fromEntries(buildDocidDeposit({ ...record, license: undefined, customLicense: { title: 'All rights reserved', url } }, { docid: 'x', lists: LISTS, file: pdf }).fields);
    expect(reserved('https://rightsstatements.org/vocab/InC/1.0/')['filesPublications[0][license_id]']).toBe('ALL-RIGHTS-RESERVED');
    expect(reserved('http://rightsstatements.org/vocab/InC/1.0/')['rightsDeclaration']).toBe('true');
    expect(reserved('https://example.org/our-licence')['filesPublications[0][license_id]']).toBeUndefined();
  });

  it('sends the title as the description DOCiD requires when there is no abstract', () => {
    const { fields } = buildDocidDeposit({ ...record, abstract: undefined, title: 'A report', creators: [], funding: [] }, { docid: 'x', lists: LISTS });
    expect(Object.fromEntries(fields)['documentDescription']).toBe('A report');
  });

  it('refuses a deposit the account may not file, or a type DOCiD has no entry for', () => {
    expect(() => buildDocidDeposit(record, { docid: 'x', lists: { ...LISTS, resourceTypes: [] } })).toThrow(/Manuscripts/);
    expect(() => buildDocidDeposit(record, { docid: 'x', lists: { ...LISTS, funderTypes: [{ id: 1, name: 'Grantor' }] } })).toThrow(/Investor/);
  });
});

describe('DocidApiClient', () => {
  it('signs in and renews the token under the names DOCiD gives them', async () => {
    const { calls, fetch } = recording(reply(LOGIN), reply({ access_token: 'jwt-renewed' }));
    const client = new DocidApiClient({ fetch, endpoint: 'https://docid.example/' });
    await expect(client.signIn({ email: 'a@b.c', password: 'p' })).resolves.toEqual({ token: 'jwt-access', refreshToken: 'jwt-refresh', userId: 203 });
    await expect(client.refresh({ refreshToken: 'jwt-refresh' })).resolves.toBe('jwt-renewed');
    expect(calls.map((call) => call.url)).toEqual(['https://docid.example/api/v1/auth/login', 'https://docid.example/api/v1/auth/refresh']);
    expect(header(calls[1]!.init, 'Authorization')).toBe('Bearer jwt-refresh');
  });

  it('mints with an idempotency key and reads the Handle from the reply', async () => {
    const { calls, fetch } = recording(reply(MINTED));
    const docid = await new DocidApiClient({ fetch }).mint({ token: 't', title: 'T', description: 'D', idempotencyKey: 'report-R100700' });
    expect(docid).toBe('20.500.14351/9f2c1e');
    expect(calls[0]!.url).toBe('https://docid.africapidalliance.org/api/v1/cordoi/assign-doi/container-id');
    expect(header(calls[0]!.init, 'Idempotency-Key')).toBe('report-R100700');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ title: 'T', description: 'D' });
  });

  it('deposits as multipart, once, and returns the publication id and DOCiD', async () => {
    const { calls, fetch } = recording(reply(PUBLISHED));
    const ran: string[] = [];
    const runner: ProviderOperationRunner = {
      run: (_provider, operation) => { ran.push('run'); return operation(); },
      runOnce: (_provider, operation) => { ran.push('once'); return operation(); },
      close: () => Promise.resolve()
    };
    const deposit = buildDocidDeposit({ ...record, creators: [], funding: [] }, { docid: '20.500.14351/9f2c1e', lists: LISTS });
    await expect(new DocidApiClient({ fetch, operationRunner: runner }).deposit({ token: 't', deposit })).resolves.toEqual({ publicationId: 4321, docid: '20.500.14351/9f2c1e' });
    expect(ran).toEqual(['once']);
    // A runner with no runOnce of its own is not used to send it, since its run may retry.
    const retrying: ProviderOperationRunner = { run: async (_p, op) => { await op().catch(() => undefined); return op(); }, close: () => Promise.resolve() };
    const twice = recording(reply({ error: 'down' }, 503), reply(PUBLISHED));
    await expect(new DocidApiClient({ fetch: twice.fetch, operationRunner: retrying }).deposit({ token: 't', deposit })).rejects.toMatchObject({ status: 503 });
    expect(twice.calls).toHaveLength(1);
    const form = calls[0]!.init.body as FormData;
    expect(form.get('documentDocid')).toBe('20.500.14351/9f2c1e');
    expect(form.get('resourceType')).toBe('21');
  });

  it('updates a record, withdraws and reinstates at the record routes', async () => {
    const { calls, fetch } = recording(reply({ message: 'ok' }), reply({ message: 'retired' }), reply({ message: 'restored' }));
    const client = new DocidApiClient({ fetch });
    await client.update({ token: 't', publicationId: 4321, title: 'Corrected', doi: '10.53832/x' });
    await client.withdraw({ token: 't', publicationId: 4321, reason: 'Withdrawn by its authors' });
    await client.reinstate({ token: 't', publicationId: 4321 });
    expect(calls.map((call) => `${call.init.method} ${call.url.replace('https://docid.africapidalliance.org/api/v1', '')}`)).toEqual([
      'PUT /publications/update-publication/4321',
      'POST /publications/4321/delete',
      'POST /publications/4321/restore'
    ]);
    expect((calls[0]!.init.body as FormData).get('doi')).toBe('10.53832/x');
    expect((calls[0]!.init.body as FormData).get('documentTitle')).toBe('Corrected');
    expect((calls[0]!.init.body as FormData).has('documentDescription')).toBe(false);
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ reason: 'Withdrawn by its authors' });
  });

  it('finds the record the account already deposited under a DOCiD', async () => {
    const { calls, fetch } = recording(reply([{ id: 4321, document_docid: '20.500.14351/9f2c1e' }, { id: 4300, document_docid: '20.500.14351/aaaaaa' }]), reply([]));
    const client = new DocidApiClient({ fetch });
    await expect(client.findDeposit({ token: 't', userId: 203, docid: '20.500.14351/9f2c1e' })).resolves.toBe(4321);
    await expect(client.findDeposit({ token: 't', userId: 203, docid: '20.500.14351/9f2c1e' })).resolves.toBeNull();
    expect(calls[0]!.url).toBe('https://docid.africapidalliance.org/api/v1/publications/my-docids/203');
  });

  it('adds a file to a deposited record once, with the fields DOCiD reads, and never again once the record holds it', async () => {
    // As DOCiD's add_file answers it, and get-publication-for-edit lists it (Africa-PID-Alliance/DOCiD publication_edit.py, publications.py).
    const held = { publications_files: [{ id: 77, file_name: '3fa85f6457b2_R100733.pdf', handle_identifier: '20.500.14351/c0ffee', generated_identifier: '20.500.14351/c0ffee' }] };
    const { calls, fetch } = recording(reply({ publications_files: [] }), reply({ message: 'File added', id: 77, handle: '20.500.14351/c0ffee' }, 201), reply(held));
    const ran: string[] = [];
    const runner: ProviderOperationRunner = {
      run: (_provider, operation) => { ran.push('run'); return operation(); },
      runOnce: (_provider, operation) => { ran.push('once'); return operation(); },
      close: () => Promise.resolve()
    };
    const client = new DocidApiClient({ fetch, operationRunner: runner });
    const file = buildDocidFile(record, { lists: LISTS, file: { filename: 'R100733.pdf', contentType: 'application/pdf', bytes: new Uint8Array([37, 80]) } });
    await expect(client.addFile({ token: 't', publicationId: 4321, file })).resolves.toEqual({ outcome: 'added', fileId: 77, filename: 'R100733.pdf', handle: '20.500.14351/c0ffee' });
    // A try whose answer was lost finds the file and sends nothing.
    await expect(client.addFile({ token: 't', publicationId: 4321, file })).resolves.toEqual({ outcome: 'held', fileId: 77, filename: 'R100733.pdf', handle: '20.500.14351/c0ffee' });
    expect(calls.map((call) => `${call.init.method} ${call.url.replace('https://docid.africapidalliance.org/api/v1', '')}`)).toEqual([
      'GET /publications/get-publication-for-edit/4321',
      'POST /publications/4321/files',
      'GET /publications/get-publication-for-edit/4321'
    ]);
    expect(ran).toEqual(['run', 'once', 'run']);
    const form = calls[1]!.init.body as FormData;
    expect(Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === 'string'))).toEqual({
      title: record.title,
      description: 'Full text',
      publication_type_id: '18',
      publication_date: '2026-11-01',
      license_id: 'CC-BY-4.0',
      rights_declaration: 'true'
    });
    expect((form.get('file') as File).name).toBe('R100733.pdf');
  });

  it('knows a file by the name DOCiD stored it under, and leaves out one too large that the record lacks', async () => {
    const big = (filename: string) => buildDocidFile(record, { lists: LISTS, file: { filename, contentType: 'application/pdf', bytes: new Uint8Array(DOCID_MAX_FILE_BYTES + 1) } });
    // DOCiD stores "Final report (v2).pdf" as `<12 hex>_Final_report_v2.pdf` (werkzeug's secure_filename).
    const held = { publications_files: [{ id: 78, file_name: '0123456789ab_Final_report_v2.pdf', handle_identifier: '20.500.14351/beef01' }] };
    const { calls, fetch } = recording(reply(held), reply({ publications_files: [] }));
    const client = new DocidApiClient({ fetch });
    // Too large, but already there (sent with the deposit, which takes up to 100 MB): found, not refused.
    await expect(client.addFile({ token: 't', publicationId: 4321, file: big('Final report (v2).pdf') })).resolves.toMatchObject({ outcome: 'held', handle: '20.500.14351/beef01' });
    await expect(client.addFile({ token: 't', publicationId: 4321, file: big('R100733.pdf') })).resolves.toEqual({ outcome: 'too-large', bytes: DOCID_MAX_FILE_BYTES + 1 });
    expect(calls.every((call) => call.init.method === 'GET')).toBe(true);
  });

  it('replaces a file a record holds under its own Handle, and leaves out one too large', async () => {
    const { calls, fetch } = recording(reply({ message: 'File replaced', id: 77 }));
    const client = new DocidApiClient({ fetch });
    const file = { filename: 'R100733.pdf', contentType: 'application/pdf', bytes: new Uint8Array([37, 80, 68, 70]) };
    await expect(client.replaceFile({ token: 't', publicationId: 4321, fileId: 77, file })).resolves.toEqual({ outcome: 'replaced', fileId: 77 });
    expect(calls.map((call) => `${call.init.method} ${call.url.replace('https://docid.africapidalliance.org/api/v1', '')}`)).toEqual(['POST /publications/4321/files/77/replace']);
    expect(((calls[0]!.init.body as FormData).get('file') as File).name).toBe('R100733.pdf');
    await expect(client.replaceFile({ token: 't', publicationId: 4321, fileId: 77, file: { ...file, bytes: new Uint8Array(DOCID_MAX_FILE_BYTES + 1) } })).resolves.toEqual({ outcome: 'too-large', bytes: DOCID_MAX_FILE_BYTES + 1 });
    expect(calls).toHaveLength(1);
  });

  it('changes what a file is called and says it holds, and nothing else', async () => {
    const { calls, fetch } = recording(reply({ message: 'File updated' }));
    const client = new DocidApiClient({ fetch });
    await client.updateFile({ token: 't', publicationId: 4321, fileId: 77, title: ' Survey data ', description: 'Household survey, 2025' });
    expect(calls.map((call) => `${call.init.method} ${call.url.replace('https://docid.africapidalliance.org/api/v1', '')}`)).toEqual(['PUT /publications/4321/files/77']);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ title: 'Survey data', description: 'Household survey, 2025' });
  });

  it('takes a file off a record, and answers one already gone the same', async () => {
    const { calls, fetch } = recording(reply({ message: 'File deleted' }), reply({ error: 'File not found' }, 404), reply({ error: 'Forbidden' }, 403));
    const client = new DocidApiClient({ fetch });
    await client.deleteFile({ token: 't', publicationId: 4321, fileId: 77 });
    await client.deleteFile({ token: 't', publicationId: 4321, fileId: 77 });
    await expect(client.deleteFile({ token: 't', publicationId: 4321, fileId: 77 })).rejects.toMatchObject({ status: 403 });
    expect(calls.map((call) => `${call.init.method} ${call.url.replace('https://docid.africapidalliance.org/api/v1', '')}`)).toEqual(Array(3).fill('DELETE /publications/4321/files/77'));
  });

  it('raises what DOCiD said, retryable only when it is busy or down', async () => {
    const { fetch } = recording(reply({ message: 'Resource type not permitted for your account' }, 403), reply({ error_code: 'PID_MINTING_DISABLED' }, 503));
    const client = new DocidApiClient({ fetch });
    const refused = await client.deposit({ token: 't', deposit: { fields: [], files: [] } }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProviderHttpError);
    expect(refused).toMatchObject({ provider: 'docid', status: 403, retryable: false });
    expect((refused as Error).message).toContain('Resource type not permitted');
    await expect(client.mint({ token: 't', title: 'T', description: 'D', idempotencyKey: 'k1234567' })).rejects.toMatchObject({ status: 503, retryable: true });
  });
});
