import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AccountLoginEmails1796292000000 implements MigrationInterface {
  name = 'AccountLoginEmails1796292000000';
  async up(r: QueryRunner): Promise<void> {
    await r.query("SET LOCAL lock_timeout='5s'");
    await r.query(`CREATE TABLE account_login_emails (
      email varchar(320) PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      is_primary boolean NOT NULL DEFAULT false, verified_at timestamptz,
      CHECK(email=lower(trim(email)) AND length(email)>0),
      CHECK(is_primary OR verified_at IS NOT NULL));
      CREATE INDEX idx_account_login_emails_user ON account_login_emails(user_id);
      CREATE UNIQUE INDEX idx_account_login_emails_primary ON account_login_emails(user_id) WHERE is_primary;
      INSERT INTO account_login_emails(email,user_id,is_primary) SELECT lower(trim(email)),id,true FROM users WHERE email IS NOT NULL;
      CREATE FUNCTION sync_primary_login_email() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='UPDATE' THEN
          IF OLD.email IS NOT DISTINCT FROM NEW.email THEN RETURN NEW; END IF;
          DELETE FROM account_login_emails WHERE user_id=NEW.id AND is_primary;
        END IF;
        IF NEW.email IS NOT NULL THEN
          INSERT INTO account_login_emails(email,user_id,is_primary) VALUES(lower(trim(NEW.email)),NEW.id,true);
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER sync_primary_login_email AFTER INSERT OR UPDATE OF email ON users
        FOR EACH ROW EXECUTE FUNCTION sync_primary_login_email();
      CREATE TABLE account_email_challenges (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        session_id uuid NOT NULL, email varchar(320) NOT NULL, nonce uuid NOT NULL,
        code_hash text NOT NULL, password_hash text NOT NULL,
        requested_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
        attempts int NOT NULL DEFAULT 0, sends int NOT NULL DEFAULT 1, day date NOT NULL DEFAULT current_date,
        delivered boolean NOT NULL DEFAULT false);
      ALTER TABLE account_login_emails ENABLE ROW LEVEL SECURITY;
      ALTER TABLE account_email_challenges ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON account_login_emails,account_email_challenges FROM PUBLIC,anon,authenticated;`);
  }
  async down(r: QueryRunner): Promise<void> {
    await r.query(
      'DROP TRIGGER sync_primary_login_email ON users; DROP FUNCTION sync_primary_login_email(); DROP TABLE account_email_challenges,account_login_emails',
    );
  }
}
