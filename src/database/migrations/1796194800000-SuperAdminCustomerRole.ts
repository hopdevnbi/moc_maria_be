import type { MigrationInterface, QueryRunner } from 'typeorm';

export class SuperAdminCustomerRole1796194800000 implements MigrationInterface {
  name = 'SuperAdminCustomerRole1796194800000';

  async up(r: QueryRunner): Promise<void> {
    await r.query("SET LOCAL lock_timeout='5s'");
    // Ensure every customer permission is inherited before removing redundant assignments.
    await r.query(`
      INSERT INTO role_permissions(role_id, permission_id)
      SELECT super.id, rp.permission_id FROM roles super
      CROSS JOIN roles customer
      JOIN role_permissions rp ON rp.role_id=customer.id
      WHERE super.name='SUPER_ADMIN' AND customer.name='CUSTOMER'
      ON CONFLICT DO NOTHING
    `);
    await r.query(`
      WITH removed AS (
        DELETE FROM user_roles ur USING roles r
        WHERE ur.role_id=r.id AND r.name='CUSTOMER'
        AND EXISTS (
          SELECT 1 FROM user_roles sa JOIN roles sr ON sr.id=sa.role_id
          WHERE sa.user_id=ur.user_id AND sr.name='SUPER_ADMIN'
        )
        RETURNING ur.user_id
      )
      INSERT INTO audit_logs(event,target_user_id,metadata)
      SELECT 'ACCESS_REDUNDANT_CUSTOMER_REMOVED',user_id,
        '{"removed":"CUSTOMER","retained":"SUPER_ADMIN"}'::jsonb FROM removed
    `);
  }

  down(): Promise<void> {
    return Promise.reject(
      new Error('Do not restore redundant roles; revert application independently.'),
    );
  }
}
