import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';

const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
let cachedKeys = new Map<string, KeyObject>();
let expiresAt = 0;
let lastFetch = 0;
let loading: Promise<void> | undefined;

export interface GoogleIdentity {
  subject: string;
  email: string;
  name: string;
  picture: string | null;
  authoritativeEmail: boolean;
}

function invalid(): never {
  throw new UnauthorizedException('Không thể xác minh tài khoản Google. Vui lòng thử lại.');
}

async function refreshKeys(): Promise<void> {
  if (loading) return loading;
  lastFetch = Date.now();
  loading = (async () => {
    try {
      const response = await fetch(GOOGLE_JWKS, {
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('Google key request failed');
      const body = (await response.json()) as {
        keys?: Array<JsonWebKey & { kid?: string; use?: string; alg?: string }>;
      };
      if (!Array.isArray(body.keys)) throw new Error('Invalid Google keys');
      const next = new Map<string, KeyObject>();
      for (const key of body.keys) {
        if (key.kty !== 'RSA' || !key.kid || key.alg !== 'RS256' || key.use !== 'sig') continue;
        next.set(key.kid, createPublicKey({ key, format: 'jwk' }));
      }
      if (!next.size) throw new Error('No Google signing keys');
      const maxAge = Number(
        /max-age=(\d+)/i.exec(response.headers.get('cache-control') ?? '')?.[1],
      );
      cachedKeys = next;
      expiresAt = Date.now() + (Number.isFinite(maxAge) ? Math.min(maxAge, 3600) : 300) * 1000;
    } catch {
      throw new ServiceUnavailableException('Google Login tạm thời không khả dụng.');
    }
  })().finally(() => {
    loading = undefined;
  });
  return loading;
}

function decodePart(value: string): Record<string, unknown> {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return invalid();
    const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return invalid();
    return decoded as Record<string, unknown>;
  } catch {
    return invalid();
  }
}

export function validateGoogleClaims(
  claims: Record<string, unknown>,
  audience: string,
  nonce: string,
  now = Math.floor(Date.now() / 1000),
): GoogleIdentity {
  const { iss, aud, azp, exp, iat, sub, email, email_verified, name, picture } = claims;
  if (
    (iss !== 'https://accounts.google.com' && iss !== 'accounts.google.com') ||
    aud !== audience ||
    (azp !== undefined && azp !== audience) ||
    typeof exp !== 'number' ||
    typeof iat !== 'number' ||
    !Number.isFinite(exp) ||
    !Number.isFinite(iat) ||
    exp <= now ||
    iat > now + 60 ||
    exp <= iat ||
    exp - iat > 7200 ||
    claims['nonce'] !== nonce ||
    typeof sub !== 'string' ||
    !sub ||
    sub.length > 255 ||
    typeof email !== 'string' ||
    email.length > 320 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    email_verified !== true
  ) {
    return invalid();
  }
  let avatar: string | null = null;
  if (typeof picture === 'string' && picture.length <= 2048) {
    try {
      const url = new URL(picture);
      if (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.port &&
        url.hostname === 'lh3.googleusercontent.com'
      ) {
        avatar = url.toString();
      }
    } catch {
      // Profile photo is optional.
    }
  }
  return {
    subject: sub,
    email: email.toLowerCase(),
    authoritativeEmail:
      email.toLowerCase().endsWith('@gmail.com') ||
      (typeof claims['hd'] === 'string' &&
        claims['hd'].length > 0 &&
        email.toLowerCase().endsWith('@' + claims['hd'].toLowerCase())),
    name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 160) : 'Khách hàng',
    picture: avatar,
  };
}

export async function verifyGoogleIdToken(
  token: string,
  audience: string,
  nonce: string,
): Promise<GoogleIdentity> {
  if (token.length > 8192) return invalid();
  const parts = token.split('.');
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[2])) return invalid();
  const header = decodePart(parts[0]);
  const kid = header['kid'];
  if (header['alg'] !== 'RS256' || typeof kid !== 'string' || kid.length > 128) return invalid();

  if (Date.now() >= expiresAt || (!cachedKeys.has(kid) && Date.now() - lastFetch > 30_000)) {
    await refreshKeys();
  }
  const key = cachedKeys.get(kid);
  if (
    !key ||
    !verify(
      'RSA-SHA256',
      Buffer.from(parts[0] + '.' + parts[1]),
      key,
      Buffer.from(parts[2], 'base64url'),
    )
  ) {
    return invalid();
  }
  return validateGoogleClaims(decodePart(parts[1]), audience, nonce);
}
