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
});
