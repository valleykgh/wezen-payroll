import { GetWebIdentityTokenCommand, STSClient } from '@aws-sdk/client-sts';

const AUDIENCE = 'api://AzureADTokenExchange';
type Env = Record<string, string | undefined>;
type Dependencies = {
  env?: Env;
  fetch?: typeof fetch;
  now?: () => number;
  assertion?: () => Promise<string>;
};

/** One provider per process: refresh early and coalesce simultaneous refreshes. */
export function createMicrosoftGraphTokenProvider(deps: Dependencies = {}) {
  const env = deps.env ?? process.env;
  const request: typeof fetch = (input, init) => (deps.fetch ?? fetch)(input, init);
  const now = deps.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  let sts: STSClient | undefined;

  function required(name: string) {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is not configured`);
    return value;
  }

  async function refresh() {
    const tenant = required('MS_TENANT_ID');
    const client = required('MS_CLIENT_ID');
    const mode = env.MS_AUTH_MODE || 'client-secret';
    const body = new URLSearchParams({
      client_id: client,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
    if (mode === 'aws-federation') {
      let assertion: string;
      if (deps.assertion) {
        assertion = await deps.assertion();
      } else {
        const region = env.AWS_REGION || env.AWS_DEFAULT_REGION;
        if (!region) throw new Error('AWS_REGION is required for Microsoft federation');
        sts ??= new STSClient({ region, maxAttempts: 2 });
        const result = await sts.send(new GetWebIdentityTokenCommand({
          Audience: [AUDIENCE],
          DurationSeconds: 300,
          SigningAlgorithm: 'RS256',
        }), { abortSignal: AbortSignal.timeout(20_000) });
        assertion = result.WebIdentityToken || '';
      }
      if (!assertion) throw new Error('AWS did not return a federation assertion');
      body.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
      body.set('client_assertion', assertion);
    } else if (mode === 'client-secret') {
      // Temporary compatibility for services that have not been migrated yet.
      body.set('client_secret', required('MS_CLIENT_SECRET'));
    } else {
      throw new Error('Unsupported MS_AUTH_MODE');
    }

    const response = await request(
      `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body, signal: AbortSignal.timeout(20_000) },
    );
    // Never attach response bodies, request bodies, or credentials to thrown errors.
    if (!response.ok) throw new Error(`Microsoft authentication unavailable (HTTP ${response.status})`);
    const result = await response.json() as { access_token?: unknown; expires_in?: unknown };
    if (typeof result.access_token !== 'string' || !result.access_token) {
      throw new Error('Microsoft did not return an access token');
    }
    const lifetime = Number(result.expires_in);
    cached = { token: result.access_token,
      expiresAt: now() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime * 1000 : 0) };
    return result.access_token;
  }

  return async function getToken(): Promise<string> {
    if (cached && cached.expiresAt - now() > 120_000) return cached.token;
    if (!pending) pending = refresh().finally(() => { pending = undefined; });
    return pending;
  };
}

export const getMicrosoftGraphAccessToken = createMicrosoftGraphTokenProvider();

export function isMicrosoftGraphConfigured(env: Env = process.env) {
  return Boolean(env.MS_TENANT_ID && env.MS_CLIENT_ID &&
    (env.MS_AUTH_MODE === 'aws-federation' ||
      ((!env.MS_AUTH_MODE || env.MS_AUTH_MODE === 'client-secret') && env.MS_CLIENT_SECRET)));
}
