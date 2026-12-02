import type { MigrationInterface, QueryRunner } from 'typeorm';

export class GoogleLogin1796083200000 implements MigrationInterface {
  name = 'GoogleLogin1796083200000';

  async up(r: QueryRunner): Promise<void> {
    await r.query("SET LOCAL lock_timeout='5s'");
    await r.query(`CREATE TABLE public.google_auth_identities (
      google_sub varchar(255) PRIMARY KEY,
      user_id uuid NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await r.query(`CREATE TABLE public.google_auth_used_nonces (
      nonce_hash varchar(64) PRIMARY KEY,
      expires_at timestamptz NOT NULL
    )`);
    await r.query(
      'CREATE INDEX idx_google_auth_used_nonces_expiry ON public.google_auth_used_nonces(expires_at)',
    );
    for (const table of ['google_auth_identities', 'google_auth_used_nonces']) {
      await r.query('ALTER TABLE public.' + table + ' ENABLE ROW LEVEL SECURITY');
      await r.query('REVOKE ALL ON TABLE public.' + table + ' FROM PUBLIC, anon, authenticated');
    }
  }

  down(): Promise<void> {
    return Promise.reject(
      new Error('Preserve Google identity links; roll back application independently.'),
    );
  }
}
