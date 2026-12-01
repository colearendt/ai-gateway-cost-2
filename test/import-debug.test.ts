import { afterEach, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/worker';

const url = 'https://cost.example.com/api/';
const env = (DB = {} as D1Database): Env => ({DB, CF_ACCOUNT_ID: 'account', CF_AI_GATEWAY_ID: 'gateway', CF_API_TOKEN: 'token-secret'});
const request = (path: string, options?: RequestInit) => new Request(url + path, options);
const start = { method: 'POST', headers: { Origin: 'https://cost.example.com', 'Content-Type': 'application/json' }, body: '{}' };
afterEach(() => vi.unstubAllGlobals());

it('reports only the names of missing bindings without contacting Gateway or D1', async () => {
  const config = {...env(), CF_AI_GATEWAY_ID: ''};
  const response = await worker.fetch(request('import-status'), config);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ missing: ['CF_AI_GATEWAY_ID'], run: null });
  expect((await worker.fetch(request('refresh', start), config)).status).toBe(503);
});

it('shows a day in progress before Gateway replies, then safe per-day results', async () => {
  let state: string | undefined;
  let unblock!: (r: Response) => void;
  let started!: () => void;
  const gatewayStarted = new Promise<void>(r => { started = r; });
  vi.stubGlobal('fetch', vi.fn().mockImplementationOnce(() => {
    started(); return new Promise<Response>(r => { unblock = r; });
  }).mockRejectedValueOnce(new Error('private URL and token-secret')).mockImplementation(async () => Response.json({success:true, result:[]})));
  const DB = { prepare(sql: string) {
    return { first: async () => state ?? null, bind(...args: string[]) {
      return { all: async () => ({results: []}), run: async () => {
        if (sql.includes('INSERT INTO import_status')) state = args.at(-1);
        if (sql.includes('UPDATE import_status SET')) state = args[0];
        return {meta: {changes: 1}};
      }};
    }};
  }} as unknown as D1Database;
  const config = env(DB);
  const importing = worker.fetch(request('refresh', start), config);
  await Promise.race([gatewayStarted, importing]);
  const read = async () => (await worker.fetch(request('import-status'), config)).json();
  expect(await read()).toMatchObject({missing: [], run: {source: 'manual', status: 'running', days: [{status: 'running'}, {status: 'queued'}, {status: 'queued'}, {status: 'queued'}]}});
  unblock(new Response('private upstream details', {status: 403}));
  expect(await (await importing).json()).toMatchObject({attempted: 4, failures: 2});
  const final = await read();
  expect(final).toMatchObject({run: {status: 'finished', days: [
    {status: 'failed', message: 'Gateway API returned 403'}, {status: 'failed', message: 'Could not import this day. Check Worker logs.'},
    {status: 'uncovered', requests: 0}, {status: 'uncovered', requests: 0},
  ]}});
  expect(JSON.stringify(final)).not.toMatch(/private|token-secret/);
});
