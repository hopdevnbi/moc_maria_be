import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PersistentLoginSessions1796288400000 implements MigrationInterface {
  name = 'PersistentLoginSessions1796288400000';

  async up(r: QueryRunner): Promise<void> {
    await r.query("SET LOCAL lock_timeout='5s'");
    // Never resurrect expired or revoked credentials.
    await r.query(`UPDATE refresh_sessions SET expires_at='9999-12-31T23:59:59Z'::timestamptz
      WHERE revoked_at IS NULL AND expires_at > clock_timestamp()`);
  }

  async down(r: QueryRunner): Promise<void> {
    await r.query(`UPDATE refresh_sessions SET expires_at=LEAST(expires_at, clock_timestamp()+interval '30 days')
      WHERE revoked_at IS NULL AND expires_at='9999-12-31T23:59:59Z'::timestamptz`);
  }
}
