import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import * as argon2 from 'argon2';
import { DataSource, type EntityManager } from 'typeorm';
import { AppConfigService } from '../../config/app-config.service';
import { MOC_MARIA_EMAIL_FROM } from '../../shared/email/moc-maria-email';
import { User } from '../identity/entities/user.entity';
import { AuditLog } from '../identity/entities/audit-log.entity';
import { RefreshSession } from '../identity/entities/refresh-session.entity';
import type { AuthUserContext } from '../identity/identity.types';
import type { StartLoginEmailDto } from './login-emails.dto';
import { IsNull, MoreThan } from 'typeorm';

type LoginEmail = { email: string; primary: boolean; verifiedAt: Date | null };
type Challenge = {
  email: string;
  nonce: string;
  code_hash: string;
  password_hash: string;
  session_id: string;
  expires_at: Date;
  attempts: number;
  delivered: boolean;
};

@Injectable()
export class LoginEmailsService {
  constructor(
    private readonly db: DataSource,
    private readonly config: AppConfigService,
  ) {}

  list(actor: AuthUserContext): Promise<LoginEmail[]> {
    return this.db.query(
      `SELECT email,is_primary AS "primary",verified_at AS "verifiedAt" FROM account_login_emails WHERE user_id=$1 ORDER BY is_primary DESC,email`,
      [actor.id],
    );
  }

  private async activeAccount(m: EntityManager, actor: AuthUserContext): Promise<User> {
    const user = await m
      .getRepository(User)
      .findOne({ where: { id: actor.id }, lock: { mode: 'pessimistic_write' } });
    const session = await m.getRepository(RefreshSession).findOne({
      where: {
        id: actor.sessionId,
        userId: actor.id,
        revokedAt: IsNull(),
        expiresAt: MoreThan(new Date()),
      },
    });
    if (!user?.isActive || !session)
      throw new UnauthorizedException('Phiên đăng nhập không còn hiệu lực.');
    return user;
  }

  private hash(userId: string, email: string, nonce: string, code: string): Buffer {
    return createHmac('sha256', this.config.getJwtAccessSecret())
      .update(JSON.stringify(['login-email-v1', userId, email, nonce, code]))
      .digest();
  }
  private passwordFingerprint(hash: string): string {
    return createHmac('sha256', this.config.getJwtAccessSecret())
      .update('login-email-password:' + hash)
      .digest('hex');
  }

  async start(actor: AuthUserContext, dto: StartLoginEmailDto): Promise<{ sent: true }> {
    const email = dto.email.trim().toLowerCase();
    const base = process.env['QUEUE_SERVICE_URL']?.trim();
    const key = process.env['QUEUE_API_KEY']?.trim();
    if (!base || !key) throw new ServiceUnavailableException('Dịch vụ email chưa sẵn sàng.');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const nonce = randomUUID();
    await this.db.transaction(async (m) => {
      const user = await this.activeAccount(m, actor);
      if (user.mustChangePassword || !(await argon2.verify(user.passwordHash, dto.currentPassword)))
        throw new BadRequestException('Vui lòng xác nhận mật khẩu hiện tại.');
      const [existing] = await m.query<{ email: string }[]>(
        'SELECT email FROM account_login_emails WHERE email=$1',
        [email],
      );
      if (existing) throw new ConflictException('Email không thể sử dụng.');
      const [count] = await m.query<{ count: number }[]>(
        'SELECT count(*)::int AS count FROM account_login_emails WHERE user_id=$1',
        [actor.id],
      );
      if (count.count >= 5) throw new BadRequestException('Tối đa 5 email đăng nhập.');
      const rows = await m.query<{ nonce: string }[]>(
        `INSERT INTO account_email_challenges(user_id,session_id,email,nonce,code_hash,password_hash,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')
        ON CONFLICT(user_id) DO UPDATE SET session_id=EXCLUDED.session_id,email=EXCLUDED.email,nonce=EXCLUDED.nonce,code_hash=EXCLUDED.code_hash,password_hash=EXCLUDED.password_hash,expires_at=EXCLUDED.expires_at,requested_at=now(),attempts=0,delivered=false,
        sends=CASE WHEN account_email_challenges.day=current_date THEN account_email_challenges.sends+1 ELSE 1 END,day=current_date
        WHERE account_email_challenges.requested_at<now()-interval '60 seconds' AND (account_email_challenges.day<>current_date OR account_email_challenges.sends<5)
        RETURNING nonce`,
        [
          actor.id,
          actor.sessionId,
          email,
          nonce,
          this.hash(actor.id, email, nonce, code).toString('hex'),
          this.passwordFingerprint(user.passwordHash),
        ],
      );
      if (!rows.length) throw new HttpException('Vui lòng chờ trước khi gửi lại mã.', 429);
    });
    try {
      const response = await fetch(base.replace(/\/$/, '') + '/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': key },
        body: JSON.stringify({
          queue: 'email',
          name: 'email.send',
          data: {
            from: MOC_MARIA_EMAIL_FROM,
            to: email,
            subject: 'Mộc Maria - Xác minh email đăng nhập',
            text:
              'Mã xác minh email đăng nhập Mộc Maria: ' +
              code +
              '. Hiệu lực 10 phút. Không chia sẻ mã này.',
            purpose: 'moc-maria-login-email-otp',
            correlationId: nonce,
          },
          options: { attempts: 1, jobId: 'login-email-' + nonce },
        }),
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      });
      if (response.status !== 202) throw new Error('Queue unavailable');
    } catch {
      throw new ServiceUnavailableException('Chưa gửi được mã xác minh.');
    }
    await this.db.query(
      'UPDATE account_email_challenges SET delivered=true WHERE user_id=$1 AND nonce=$2',
      [actor.id, nonce],
    );
    return { sent: true };
  }

  async confirm(actor: AuthUserContext, code: string): Promise<LoginEmail[]> {
    try {
      const success = await this.db.transaction(async (m) => {
        const user = await this.activeAccount(m, actor);
        const [c] = await m.query<Challenge[]>(
          'SELECT * FROM account_email_challenges WHERE user_id=$1 FOR UPDATE',
          [actor.id],
        );
        if (
          !c ||
          !c.delivered ||
          c.attempts >= 5 ||
          c.expires_at <= new Date() ||
          c.session_id !== actor.sessionId ||
          c.password_hash !== this.passwordFingerprint(user.passwordHash) ||
          user.mustChangePassword
        )
          return false;
        const actual = this.hash(actor.id, c.email, c.nonce, code);
        if (!timingSafeEqual(actual, Buffer.from(c.code_hash, 'hex'))) {
          await m.query(
            'UPDATE account_email_challenges SET attempts=attempts+1 WHERE user_id=$1',
            [actor.id],
          );
          return false;
        }
        if (!user.email) {
          await m.getRepository(User).update(user.id, { email: c.email });
          await m.query(
            'UPDATE account_login_emails SET verified_at=now() WHERE email=$1 AND user_id=$2',
            [c.email, user.id],
          );
        } else {
          await m.query(
            'INSERT INTO account_login_emails(email,user_id,verified_at) VALUES($1,$2,now())',
            [c.email, user.id],
          );
        }
        await m.query(
          "UPDATE account_email_challenges SET delivered=false,code_hash='',password_hash='' WHERE user_id=$1",
          [actor.id],
        );
        await m.getRepository(AuditLog).save({
          event: 'AUTH_LOGIN_EMAIL_ADDED',
          actorUserId: user.id,
          targetUserId: user.id,
          metadata: {},
        });
        return true;
      });
      if (!success) throw new BadRequestException('Mã xác minh không hợp lệ hoặc đã hết hạn.');
      return this.list(actor);
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new ConflictException('Email không thể sử dụng.');
      throw error;
    }
  }
}
