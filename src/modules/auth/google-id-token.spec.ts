import { generateKeyPairSync, sign } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { validateGoogleClaims, verifyGoogleIdToken } from './google-id-token';

const audience = 'example.apps.googleusercontent.com';
const nonce = 'test-nonce';
const now = Math.floor(Date.now() / 1000);
const claims = {
  iss: 'https://accounts.google.com',
  aud: audience,
  azp: audience,
  exp: now + 3600,
  iat: now,
  sub: 'google-subject',
  email: 'Example@gmail.com',
  email_verified: true,
  nonce,
  name: 'Example customer',
  picture: 'https://lh3.googleusercontent.com/profile',
};

describe('Google ID token validation', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns verified identity with normalized email', () => {
    expect(validateGoogleClaims(claims, audience, nonce, now)).toEqual({
      subject: claims.sub,
      email: 'example@gmail.com',
      authoritativeEmail: true,
      name: claims.name,
      picture: claims.picture,
    });
  });

  it.each([
    { iss: 'https://example.com' },
    { aud: 'other.apps.googleusercontent.com' },
    { azp: 'other.apps.googleusercontent.com' },
    { exp: now },
    { iat: now + 600 },
    { email_verified: false },
    { nonce: 'wrong-nonce' },
    { sub: '' },
  ])('rejects invalid claims %o', (change) => {
    expect(() => validateGoogleClaims({ ...claims, ...change }, audience, nonce, now)).toThrow(
      UnauthorizedException,
    );
  });

  it('discards untrusted profile image URLs', () => {
    expect(
      validateGoogleClaims({ ...claims, picture: 'http://localhost/avatar' }, audience, nonce, now)
        .picture,
    ).toBeNull();
  });

  it('does not treat a third-party Google account email as authoritative', () => {
    expect(
      validateGoogleClaims({ ...claims, email: 'example@example.com' }, audience, nonce, now)
        .authoritativeEmail,
    ).toBe(false);
  });

  it('verifies an RS256 signature and rejects a changed payload', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] }),
        {
          headers: { 'cache-control': 'max-age=300' },
        },
      ),
    );
    const encode = (value: unknown): string =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encode({ alg: 'RS256', kid: 'test-key' });
    const payload = encode(claims);
    const input = header + '.' + payload;
    const signature = sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
    await expect(
      verifyGoogleIdToken(input + '.' + signature, audience, nonce),
    ).resolves.toMatchObject({
      subject: claims.sub,
    });
    const changed = header + '.' + encode({ ...claims, email: 'other@gmail.com' });
    await expect(verifyGoogleIdToken(changed + '.' + signature, audience, nonce)).rejects.toThrow(
      UnauthorizedException,
    );
  });
});
