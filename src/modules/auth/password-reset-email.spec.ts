import { randomBytes } from 'node:crypto';
import { passwordResetEmail, enqueuePasswordReset } from './password-reset-email';

describe('password reset email', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses a fixed HTTPS origin and places the single-use token in a fragment', () => {
    const token = randomBytes(40).toString('base64url');
    const email = passwordResetEmail(token, 30);
    const link = 'https://mocmaria.com/dat-lai-mat-khau#token=' + token;
    expect(email.text).toContain(link);
    expect(email.html).toContain('href="' + link + '"');
    expect(email.html).toContain('30 phút');
    expect(() => passwordResetEmail('"><script>', 30)).toThrow();
  });

  it('enqueues only the dedicated password reset purpose and checks acceptance', async () => {
    const oldUrl = process.env['QUEUE_SERVICE_URL'];
    const oldKey = process.env['QUEUE_API_KEY'];
    process.env['QUEUE_SERVICE_URL'] = 'http://queue.test';
    process.env['QUEUE_API_KEY'] = 'test-key';
    const request = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      await enqueuePasswordReset(
        'customer@example.test',
        randomBytes(40).toString('base64url'),
        30,
      );
      expect(request).toHaveBeenCalledWith(
        'http://queue.test/jobs',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('moc-maria-password-reset'),
        }),
      );
      request.mockResolvedValue(new Response(null, { status: 503 }));
      await expect(
        enqueuePasswordReset('customer@example.test', randomBytes(40).toString('base64url'), 30),
      ).rejects.toThrow('Password reset enqueue failed');
    } finally {
      if (oldUrl === undefined) delete process.env['QUEUE_SERVICE_URL'];
      else process.env['QUEUE_SERVICE_URL'] = oldUrl;
      if (oldKey === undefined) delete process.env['QUEUE_API_KEY'];
      else process.env['QUEUE_API_KEY'] = oldKey;
    }
  });
});
