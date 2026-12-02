import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PersonalInquiryHistoryIndex1796202000000 implements MigrationInterface {
  name = 'PersonalInquiryHistoryIndex1796202000000';

  async up(r: QueryRunner): Promise<void> {
    await r.query("SET LOCAL lock_timeout='5s'");
    await r.query(`CREATE INDEX IF NOT EXISTS idx_app_metadata_personal_inquiry_history
      ON app_metadata ((value->>'customerId'), (value->>'createdAt') DESC, key DESC)
      WHERE key LIKE 'mocmaria.inquiry.%' AND value->>'createdAt' IS NOT NULL`);
  }

  async down(r: QueryRunner): Promise<void> {
    await r.query('DROP INDEX IF EXISTS idx_app_metadata_personal_inquiry_history');
  }
}
