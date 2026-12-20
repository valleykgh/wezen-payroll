import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMicrosoftGraphTokenProvider, isMicrosoftGraphConfigured } from './microsoftGraphAuth.js';

const env = { MS_TENANT_ID: 'tenant', MS_CLIENT_ID: 'client', MS_AUTH_MODE: 'aws-federation' };
const response = (token = 'graph-token', lifetime = 3600) =>
  new Response(JSON.stringify({ access_token: token, expires_in: lifetime }));

test('federation exchanges an AWS assertion without sending a client secret', async () => {
  const get = createMicrosoftGraphTokenProvider({ env: { ...env, MS_CLIENT_SECRET: 'must-not-send' },
    assertion: async () => 'aws-jwt', fetch: async (url, init) => {
      assert.equal(url, 'https://login.microsoftonline.com/tenant/oauth2/v2.0/token');
      const body = init!.body as URLSearchParams;
      assert.equal(body.get('client_assertion'), 'aws-jwt');
      assert.equal(body.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
      assert.equal(body.get('client_secret'), null);
      assert.equal(body.get('scope'), 'https://graph.microsoft.com/.default');
      return response();
    } });
  assert.equal(await get(), 'graph-token');
});

test('cached tokens refresh automatically before expiry with concurrent requests coalesced', async () => {
  let now = 0, calls = 0, assertions = 0;
  const get = createMicrosoftGraphTokenProvider({ env, now: () => now,
    assertion: async () => { assertions++; return 'jwt'; },
    fetch: async () => response(`token-${++calls}`, 600) });
  assert.deepEqual(await Promise.all([get(), get(), get()]), ['token-1', 'token-1', 'token-1']);
  now = 479_000; assert.equal(await get(), 'token-1');
  now = 480_000;
  assert.deepEqual(await Promise.all([get(), get()]), ['token-2', 'token-2']);
  assert.equal(calls, 2); assert.equal(assertions, 2);
});

test('failed federation never falls back to the secret and subsequent requests can recover', async () => {
  let attempts = 0, requests = 0;
  const get = createMicrosoftGraphTokenProvider({ env: { ...env, MS_CLIENT_SECRET: 'old-secret' },
    assertion: async () => { if (++attempts === 1) throw new Error('AWS unavailable'); return 'jwt'; },
    fetch: async () => { requests++; return response(); } });
  await assert.rejects(get(), /AWS unavailable/);
  assert.equal(requests, 0);
  assert.equal(await get(), 'graph-token');
});

test('Microsoft errors do not expose returned bodies or credentials', async () => {
  const get = createMicrosoftGraphTokenProvider({ env, assertion: async () => 'private-jwt',
    fetch: async () => new Response('sensitive-error-body', { status: 401 }) });
  await assert.rejects(get(), { message: 'Microsoft authentication unavailable (HTTP 401)' });
});

test('unsupported auth mode and missing assertions fail closed', async () => {
  const request = async () => { throw new Error('must not send request'); };
  await assert.rejects(createMicrosoftGraphTokenProvider({ env: { ...env, MS_AUTH_MODE: 'typo' }, fetch: request })(), /Unsupported/);
  await assert.rejects(createMicrosoftGraphTokenProvider({ env, assertion: async () => '', fetch: request })(), /did not return/);
});

test('legacy secret mode remains explicit for staged rollout', async () => {
  const get = createMicrosoftGraphTokenProvider({ env: { ...env, MS_AUTH_MODE: 'client-secret', MS_CLIENT_SECRET: 'test-secret' },
    fetch: async (_, init) => {
      const body = init!.body as URLSearchParams;
      assert.equal(body.get('client_secret'), 'test-secret');
      assert.equal(body.has('client_assertion'), false);
      return response();
    } });
  assert.equal(await get(), 'graph-token');
});

test('payroll scheduling works in federation mode without a secret', () => {
  assert.equal(isMicrosoftGraphConfigured(env), true);
  assert.equal(isMicrosoftGraphConfigured({ ...env, MS_AUTH_MODE: 'client-secret' }), false);
  assert.equal(isMicrosoftGraphConfigured({ ...env, MS_CLIENT_ID: '' }), false);
});

test('missing tokens are rejected and tokens without expiry are never cached', async () => {
  const invalid = createMicrosoftGraphTokenProvider({ env, assertion: async () => 'jwt', fetch: async () => new Response('{}') });
  await assert.rejects(invalid(), /did not return an access token/);
  let calls = 0;
  const get = createMicrosoftGraphTokenProvider({ env, assertion: async () => 'jwt',
    fetch: async () => new Response(JSON.stringify({ access_token: `token-${++calls}` })) });
  assert.equal(await get(), 'token-1'); assert.equal(await get(), 'token-2');
});
