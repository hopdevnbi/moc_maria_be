/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- Supertest bodies and server are typed as any by their libraries. */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { configureApplication } from '../src/bootstrap/configure-application';
import { RefreshSession } from '../src/modules/identity/entities/refresh-session.entity';
import { requireIsolatedDatabase } from './isolated-database';

describe('Persistent login and global logout', () => {
  let app: INestApplication;
  let db: DataSource;
  beforeAll(async () => {
    requireIsolatedDatabase();
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication({ bufferLogs: true });
    configureApplication(app);
    await app.init();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('revokes all devices, including concurrent refresh, and refuses stale cookies', async () => {
    const email = 'persistent-' + Date.now() + '@mocmaria.test';
    const password = 'PersistentTest123!';
    const first = request.agent(app.getHttpServer()).set('Origin', 'http://localhost:3001');
    const second = request.agent(app.getHttpServer()).set('Origin', 'http://localhost:3001');
    const register = await first
      .post('/api/v1/auth/register')
      .send({ email, password, displayName: 'Session QA' })
      .expect(201);
    const login = await second
      .post('/api/v1/auth/login')
      .send({ identifier: email, password })
      .expect(200);
    const persistent = await db
      .getRepository(RefreshSession)
      .findOneByOrFail({ id: login.body.user.sessionId });
    expect(persistent.expiresAt.getUTCFullYear()).toBe(9999);
    expect(login.headers['set-cookie'][0]).toContain('Max-Age=34560000');
    const [rotation] = await Promise.all([
      second.post('/api/v1/auth/refresh'),
      first
        .post('/api/v1/auth/logout-all')
        .set('Authorization', 'Bearer ' + register.body.accessToken)
        .expect(204),
    ]);
    expect([200, 401]).toContain(rotation.status);
    for (const token of [
      register.body.accessToken,
      login.body.accessToken,
      rotation.body.accessToken,
    ].filter(Boolean)) {
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', 'Bearer ' + token)
        .expect(401);
    }
    await second.post('/api/v1/auth/refresh').expect(401);
    const relogin = await first
      .post('/api/v1/auth/login')
      .send({ identifier: email, password })
      .expect(200);
    await second.post('/api/v1/auth/logout').expect(401);
    await first
      .get('/api/v1/auth/me')
      .set('Authorization', 'Bearer ' + relogin.body.accessToken)
      .expect(200);
    const otherLogin = await second
      .post('/api/v1/auth/login')
      .send({ identifier: email, password })
      .expect(200);
    await first.post('/api/v1/auth/logout').expect(204);
    await second
      .get('/api/v1/auth/me')
      .set('Authorization', 'Bearer ' + otherLogin.body.accessToken)
      .expect(401);
    await second.post('/api/v1/auth/refresh').expect(401);
  });

  it('adds an email only after password and OTP confirmation, and keeps the same identity', async () => {
    const stamp = Date.now();
    const email = 'primary-' + stamp + '@mocmaria.test';
    const alias = 'alias-' + stamp + '@mocmaria.test';
    const password = 'PersistentTest123!';
    const client = request.agent(app.getHttpServer()).set('Origin', 'http://localhost:3001');
    const registered = await client
      .post('/api/v1/auth/register')
      .send({ email, password, displayName: 'Email QA' })
      .expect(201);
    const bearer = 'Bearer ' + registered.body.accessToken;
    const priorUrl = process.env['QUEUE_SERVICE_URL'];
    const priorKey = process.env['QUEUE_API_KEY'];
    process.env['QUEUE_SERVICE_URL'] = 'https://queue.example.test';
    process.env['QUEUE_API_KEY'] = 'isolated-test-only';
    let code = '';
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected JSON email request');
      const payload = JSON.parse(init.body) as {
        data: { to: string; text: string; purpose: string };
      };
      expect(payload.data.to).toBe(alias);
      expect(payload.data.purpose).toBe('moc-maria-login-email-otp');
      code = payload.data.text.match(/\b\d{6}\b/)?.[0] ?? '';
      return Promise.resolve(new Response(null, { status: 202 }));
    });
    try {
      await client
        .get('/api/v1/auth/login-emails')
        .set('Authorization', bearer)
        .expect(200)
        .expect([{ email, primary: true, verifiedAt: null }]);
      await client
        .post('/api/v1/auth/login-emails/start')
        .set('Authorization', bearer)
        .send({ email: alias, currentPassword: 'wrong' })
        .expect(400);
      expect(fetchMock).not.toHaveBeenCalled();
      await client
        .post('/api/v1/auth/login-emails/start')
        .set('Authorization', bearer)
        .send({ email: alias, currentPassword: password })
        .expect(201);
      expect(code).toMatch(/^\d{6}$/);
      expect(
        await db.query('SELECT email FROM account_login_emails WHERE email=$1', [alias]),
      ).toHaveLength(0);
      await client
        .post('/api/v1/auth/login-emails/confirm')
        .set('Authorization', bearer)
        .send({ code: code === '000000' ? '000001' : '000000' })
        .expect(400);
      const confirmed = await client
        .post('/api/v1/auth/login-emails/confirm')
        .set('Authorization', bearer)
        .send({ code })
        .expect(201);
      expect(confirmed.body).toEqual([
        expect.objectContaining({ email, primary: true }),
        expect.objectContaining({ email: alias, primary: false, verifiedAt: expect.any(String) }),
      ]);
      await client
        .post('/api/v1/auth/login-emails/confirm')
        .set('Authorization', bearer)
        .send({ code })
        .expect(400);
      const login = await client
        .post('/api/v1/auth/login')
        .send({ identifier: alias.toUpperCase(), password })
        .expect(200);
      expect(login.body.user.id).toBe(registered.body.user.id);
      expect(login.body.user.email).toBe(email);
      await client
        .post('/api/v1/auth/register')
        .send({ email: alias, password, displayName: 'Duplicate QA' })
        .expect(409);
    } finally {
      fetchMock.mockRestore();
      if (priorUrl === undefined) delete process.env['QUEUE_SERVICE_URL'];
      else process.env['QUEUE_SERVICE_URL'] = priorUrl;
      if (priorKey === undefined) delete process.env['QUEUE_API_KEY'];
      else process.env['QUEUE_API_KEY'] = priorKey;
    }
  });
});
