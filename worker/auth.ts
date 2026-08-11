export interface AuthEnv {
  NAVERWORKS_CLIENT_ID?: string;
  NAVERWORKS_CLIENT_SECRET?: string;
  NAVERWORKS_DOMAIN?: string;
  SESSION_SECRET?: string;
}

export interface AuthConfig {
  clientId: string;
  clientSecret: string;
  domain: string;
  sessionSecret: string;
}

interface SignedPayload {
  exp: number;
}

export interface SessionPayload extends SignedPayload {
  sub: string;
}

interface StatePayload extends SignedPayload {
  state: string;
}

interface TokenResponse {
  id_token?: unknown;
}

export const SESSION_COOKIE_NAME = 'naverworks_session';
export const STATE_COOKIE_NAME = 'naverworks_oauth_state';
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
export const STATE_TTL_SECONDS = 10 * 60;
export const AUTH_CONFIGURATION_ERROR =
  '인증이 구성되지 않았습니다. NAVERWORKS_* 및 SESSION_SECRET 시크릿을 설정해 주세요.';

const AUTHORIZE_ENDPOINT = 'https://auth.worksmobile.com/oauth2/v2.0/authorize';
const TOKEN_ENDPOINT = 'https://auth.worksmobile.com/oauth2/v2.0/token';
const END_SESSION_ENDPOINT = 'https://auth.worksmobile.com/oauth2/v2.0/logout';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let didLogIdTokenClaimKeys = false;

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function getAuthConfig(env: AuthEnv): AuthConfig | null {
  const clientId = nonEmpty(env.NAVERWORKS_CLIENT_ID);
  const clientSecret = nonEmpty(env.NAVERWORKS_CLIENT_SECRET);
  const domain = nonEmpty(env.NAVERWORKS_DOMAIN);
  const sessionSecret = nonEmpty(env.SESSION_SECRET);

  if (!clientId || !clientSecret || !domain || !sessionSecret) return null;
  return { clientId, clientSecret, domain, sessionSecret };
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value) || value.length % 4 === 1) return null;
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  try {
    const binary = atob(base64);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usage,
  );
}

export async function signPayload<T extends SignedPayload>(payload: T, secret: string): Promise<string> {
  const encodedPayload = encodeBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(encodedPayload));
  return `${encodedPayload}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export async function verifyPayload<T extends SignedPayload>(
  token: string,
  secret: string,
  now = Date.now(),
): Promise<T | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encodedPayload, encodedSignature] = parts;
  const payloadBytes = decodeBase64Url(encodedPayload);
  const signature = decodeBase64Url(encodedSignature);
  if (!payloadBytes || !signature) return null;

  try {
    const key = await importHmacKey(secret, ['verify']);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      signature.buffer as ArrayBuffer,
      encoder.encode(encodedPayload),
    );
    if (!valid) return null;

    const payload = JSON.parse(decoder.decode(payloadBytes)) as Partial<T>;
    if (!payload || typeof payload !== 'object' || !Number.isFinite(payload.exp)) return null;
    if ((payload.exp as number) <= Math.floor(now / 1000)) return null;
    return payload as T;
  } catch {
    return null;
  }
}

function readCookie(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

function serializeCookie(name: string, value: string, maxAge: number, path: string): string {
  return `${name}=${value}; Max-Age=${maxAge}; Path=${path}; HttpOnly; Secure; SameSite=Lax`;
}

function expireCookie(name: string, path: string): string {
  return `${name}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=${path}; HttpOnly; Secure; SameSite=Lax`;
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store' },
  });
}

function text(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=UTF-8',
      'Cache-Control': 'no-store',
    },
  });
}

function methodNotAllowed(): Response {
  return text('허용되지 않은 요청 방식입니다.', 405);
}

function configurationError(): Response {
  return text(AUTH_CONFIGURATION_ERROR, 503);
}

function randomState(): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function callbackUrl(request: Request): string {
  return new URL('/auth/callback', new URL(request.url).origin).toString();
}

function loggedOutUrl(request: Request): string {
  return new URL('/auth/logged-out', new URL(request.url).origin).toString();
}

export async function createSessionToken(
  sub: string,
  secret: string,
  now = Date.now(),
): Promise<string> {
  return signPayload(
    { sub, exp: Math.floor(now / 1000) + SESSION_TTL_SECONDS },
    secret,
  );
}

export async function getSession(
  request: Request,
  secret: string,
  now = Date.now(),
): Promise<SessionPayload | null> {
  const token = readCookie(request, SESSION_COOKIE_NAME);
  if (!token) return null;
  const payload = await verifyPayload<SessionPayload>(token, secret, now);
  return payload && typeof payload.sub === 'string' && payload.sub.length > 0 ? payload : null;
}

async function handleLogin(request: Request, env: AuthEnv): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed();
  const config = getAuthConfig(env);
  if (!config) return configurationError();

  const state = randomState();
  const stateCookie = await signPayload(
    { state, exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS },
    config.sessionSecret,
  );
  const authorizeUrl = new URL(AUTHORIZE_ENDPOINT);
  authorizeUrl.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: callbackUrl(request),
    scope: 'openid email profile',
    state,
    response_type: 'code',
    domain: config.domain,
  }).toString();

  const response = redirect(authorizeUrl.toString());
  response.headers.append('Set-Cookie', serializeCookie(STATE_COOKIE_NAME, stateCookie, STATE_TTL_SECONDS, '/auth/callback'));
  return response;
}

function decodeIdTokenPayload(idToken: string): Record<string, unknown> | null {
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const payloadBytes = decodeBase64Url(parts[1]);
  if (!payloadBytes) return null;

  try {
    const payload = JSON.parse(decoder.decode(payloadBytes)) as unknown;
    return payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function userIdentifier(payload: Record<string, unknown>): string | null {
  for (const claim of ['sub', 'email']) {
    const value = payload[claim];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

async function handleCallback(request: Request, env: AuthEnv): Promise<Response> {
  const finish = (response: Response): Response => {
    response.headers.append('Set-Cookie', expireCookie(STATE_COOKIE_NAME, '/auth/callback'));
    return response;
  };

  if (request.method !== 'GET') return finish(methodNotAllowed());
  const config = getAuthConfig(env);
  if (!config) return finish(configurationError());

  const url = new URL(request.url);
  const returnedState = url.searchParams.get('state');
  const stateCookie = readCookie(request, STATE_COOKIE_NAME);
  const savedState = stateCookie
    ? await verifyPayload<StatePayload>(stateCookie, config.sessionSecret)
    : null;
  if (!returnedState || !savedState || savedState.state !== returnedState) {
    return finish(text('로그인 요청의 state가 유효하지 않습니다.', 400));
  }

  const code = url.searchParams.get('code');
  if (!code) return finish(text('네이버웍스 로그인 코드가 없습니다.', 400));

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        grant_type: 'authorization_code',
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: callbackUrl(request),
        domain: config.domain,
      }),
    });
  } catch (error) {
    console.error('네이버웍스 토큰 교환 요청 실패:', error);
    return finish(text('네이버웍스 토큰 교환에 실패했습니다.', 502));
  }

  if (!tokenResponse.ok) {
    console.error('네이버웍스 토큰 교환 실패:', tokenResponse.status);
    return finish(text('네이버웍스 토큰 교환에 실패했습니다.', 502));
  }

  let tokens: TokenResponse;
  try {
    tokens = await tokenResponse.json() as TokenResponse;
  } catch {
    return finish(text('네이버웍스 토큰 응답을 해석할 수 없습니다.', 502));
  }
  if (typeof tokens.id_token !== 'string') {
    return finish(text('네이버웍스 ID Token이 없습니다.', 502));
  }

  // 이 confidential client 흐름에서는 브라우저가 ID Token을 전달하지 않는다. 서버가 client_secret과
  // code를 TLS 서버 간 통신으로 직접 교환한 응답을 신뢰하므로, 여기서는 서명 검증에 의존하지 않고
  // 페이로드를 사용자 식별 용도로만 디코드한다. 디스커버리에 jwks_uri가 실제로 존재하므로 이후
  // 검증이 필요해지면 https://auth.worksmobile.com/oauth2/v2.0/certs/oauth2 를 사용할 수 있다.
  const payload = decodeIdTokenPayload(tokens.id_token);
  if (!payload) return finish(text('네이버웍스 ID Token이 유효하지 않습니다.', 502));

  if (!didLogIdTokenClaimKeys) {
    console.log('네이버웍스 ID Token 클레임 키:', Object.keys(payload).sort());
    didLogIdTokenClaimKeys = true;
  }

  const sub = userIdentifier(payload);
  if (!sub) return finish(text('네이버웍스 사용자 식별자를 확인할 수 없습니다.', 502));

  const sessionToken = await createSessionToken(sub, config.sessionSecret);
  const response = redirect('/');
  response.headers.append('Set-Cookie', serializeCookie(SESSION_COOKIE_NAME, sessionToken, SESSION_TTL_SECONDS, '/'));
  return finish(response);
}

function handleLogout(request: Request, env: AuthEnv): Response {
  if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed();
  const config = getAuthConfig(env);
  if (!config) {
    const response = configurationError();
    response.headers.append('Set-Cookie', expireCookie(SESSION_COOKIE_NAME, '/'));
    return response;
  }

  const logoutUrl = new URL(END_SESSION_ENDPOINT);
  logoutUrl.search = new URLSearchParams({
    client_id: config.clientId,
    post_logout_redirect_uri: loggedOutUrl(request),
  }).toString();

  // ID Token은 보관하지 않으므로 id_token_hint를 다시 쿠키에 넣지 않는다. 표준에서 이 경우
  // post_logout_redirect_uri를 등록한 RP는 client_id로 식별할 수 있다. 반환 화면은 상태를
  // 변경하지 않으므로 선택 파라미터인 state도 만들지 않는다.
  const response = redirect(logoutUrl.toString());
  response.headers.append('Set-Cookie', expireCookie(SESSION_COOKIE_NAME, '/'));
  return response;
}

function handleLoggedOut(request: Request): Response {
  if (request.method !== 'GET') return methodNotAllowed();
  return new Response(
    '<!doctype html><html lang="ko"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>로그아웃</title></head><body><main><h1>로그아웃되었습니다</h1><p><a href="/auth/login">다시 로그인</a></p></main></body></html>',
    {
      headers: {
        'Content-Type': 'text/html; charset=UTF-8',
        'Cache-Control': 'no-store',
      },
    },
  );
}

export function isAuthPath(pathname: string): boolean {
  return pathname === '/auth/login'
    || pathname === '/auth/callback'
    || pathname === '/auth/logout'
    || pathname === '/auth/logged-out';
}

export async function handleAuthRequest(request: Request, env: AuthEnv): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (pathname === '/auth/login') return handleLogin(request, env);
  if (pathname === '/auth/callback') return handleCallback(request, env);
  if (pathname === '/auth/logout') return handleLogout(request, env);
  if (pathname === '/auth/logged-out') return handleLoggedOut(request);
  return null;
}
