import {
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import * as argon2 from 'argon2';
import { createHash, randomBytes } from 'node:crypto';
import { DataSource, EntityManager, FindOptionsWhere, IsNull, MoreThan, Repository } from 'typeorm';
import { AppConfigService } from '../../config/app-config.service';
import { AuditLog } from '../identity/entities/audit-log.entity';
import { Customer } from '../identity/entities/customer.entity';
import { PasswordResetToken } from '../identity/entities/password-reset-token.entity';
import { RefreshSession } from '../identity/entities/refresh-session.entity';
import { Role } from '../identity/entities/role.entity';
import { UserRole } from '../identity/entities/user-role.entity';
import { User } from '../identity/entities/user.entity';
import { normalizeEmail, normalizePhone } from '../identity/identity-normalization';
import { IdentityService } from '../identity/identity.service';
import type { AuthResult } from './auth.types';
import type { ChangePasswordDto } from './dto/change-password.dto';
import type { ForgotPasswordDto } from './dto/forgot-password.dto';
import type { LoginDto } from './dto/login.dto';
import type { GoogleLoginDto } from './dto/google-login.dto';
import { verifyGoogleIdToken } from './google-id-token';
import type { RegisterCustomerDto } from './dto/register-customer.dto';
import type { ResetPasswordDto } from './dto/reset-password.dto';
import { recordReferral } from '../referrals/referral-attribution';
import { enqueuePasswordReset } from './password-reset-email';
import { PERSISTENT_SESSION_EXPIRY } from './session-policy';

interface SessionIssue {
  refreshToken: string;
  sessionId: string;
  userId: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly jwtService: JwtService,
    private readonly config: AppConfigService,
    private readonly identityService: IdentityService,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    @InjectRepository(RefreshSession)
    private readonly sessions: Repository<RefreshSession>,
  ) {}

  async registerCustomer(
    dto: RegisterCustomerDto,
    userAgent?: string,
    referralIp?: string,
  ): Promise<{ auth: AuthResult; refreshToken: string }> {
    const email = normalizeEmail(dto.email);
    const phone = normalizePhone(dto.phone);
    if (!email && !phone) {
      throw new BadRequestException('Cần cung cấp email hoặc số điện thoại.');
    }
    this.assertPasswordPolicy(dto.password);

    const passwordHash = await this.hashPassword(dto.password);

    try {
      const issued = await this.dataSource.transaction(async (manager) => {
        const userRepository = manager.getRepository(User);
        const roleRepository = manager.getRepository(Role);
        const customerRepository = manager.getRepository(Customer);
        const userRoleRepository = manager.getRepository(UserRole);

        const existingWhere: FindOptionsWhere<User>[] = [];
        if (email) existingWhere.push({ email });
        if (phone) existingWhere.push({ phone });
        if (existingWhere.length > 0 && (await userRepository.findOne({ where: existingWhere }))) {
          throw new ConflictException('Email hoặc số điện thoại đã được sử dụng.');
        }

        const customerRole = await roleRepository.findOne({ where: { name: 'CUSTOMER' } });
        if (!customerRole) {
          throw new Error('CUSTOMER role has not been seeded.');
        }

        const user = await userRepository.save(
          userRepository.create({
            email,
            phone,
            displayName: dto.displayName.trim(),
            passwordHash,
            isActive: true,
            mustChangePassword: false,
            lastLoginAt: new Date(),
          }),
        );

        await customerRepository.save(
          customerRepository.create({
            userId: user.id,
            birthday: null,
            avatarUrl: null,
            contactPreferences: {},
          }),
        );
        await userRoleRepository.save(
          userRoleRepository.create({
            userId: user.id,
            roleId: customerRole.id,
          }),
        );

        const session = await this.createSession(manager, user.id, userAgent);
        if (dto.referralCode)
          await recordReferral(
            manager,
            user.id,
            dto.referralCode.trim().toUpperCase(),
            dto.referralDeviceId,
            referralIp,
          );
        await this.writeAuditWithManager(manager, {
          event: 'AUTH_REGISTER_CUSTOMER',
          actorUserId: user.id,
          targetUserId: user.id,
        });
        return session;
      });

      return {
        auth: await this.buildAuthResult(issued.userId, issued.sessionId),
        refreshToken: issued.refreshToken,
      };
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        throw new ConflictException('Email hoặc số điện thoại đã được sử dụng.');
      }
      throw error;
    }
  }

  async login(
    dto: LoginDto,
    userAgent?: string,
  ): Promise<{ auth: AuthResult; refreshToken: string }> {
    const user = await this.identityService.findUserByIdentifier(dto.identifier);
    if (!user || !(await argon2.verify(user.passwordHash, dto.password))) {
      await this.identityService.writeAudit({
        event: 'AUTH_LOGIN_FAILED',
        targetUserId: user?.id,
        metadata: { reason: 'invalid_credentials' },
      });
      throw new UnauthorizedException('Thông tin đăng nhập không chính xác.');
    }
    if (!user.isActive) {
      await this.identityService.writeAudit({
        event: 'AUTH_LOGIN_BLOCKED',
        targetUserId: user.id,
        metadata: { reason: 'account_disabled' },
      });
      throw new UnauthorizedException('Tài khoản hiện không khả dụng.');
    }

    const issued = await this.dataSource.transaction(async (manager) => {
      await manager.getRepository(User).update(user.id, { lastLoginAt: new Date() });
      const session = await this.createSession(manager, user.id, userAgent);
      await this.writeAuditWithManager(manager, {
        event: 'AUTH_LOGIN_SUCCESS',
        actorUserId: user.id,
        targetUserId: user.id,
      });
      return session;
    });

    return {
      auth: await this.buildAuthResult(issued.userId, issued.sessionId),
      refreshToken: issued.refreshToken,
    };
  }

  async googleChallenge(): Promise<{ nonce: string; cookie: string }> {
    if (!process.env['GOOGLE_CLIENT_ID']?.trim()) {
      throw new ServiceUnavailableException('Google Login chưa được cấu hình.');
    }
    const nonce = randomBytes(32).toString('base64url');
    const cookie = await this.jwtService.signAsync(
      { purpose: 'google-login', nonce },
      { expiresIn: 600 },
    );
    return { nonce, cookie };
  }

  async googleLogin(
    dto: GoogleLoginDto,
    challengeCookie: string,
    userAgent?: string,
    referralIp?: string,
  ): Promise<{ auth: AuthResult & { newAccount: boolean }; refreshToken: string }> {
    const clientId = process.env['GOOGLE_CLIENT_ID']?.trim();
    if (!clientId) throw new ServiceUnavailableException('Google Login chưa được cấu hình.');
    let nonce: string;
    try {
      const challenge = await this.jwtService.verifyAsync<{
        purpose: string;
        nonce: string;
      }>(challengeCookie, { algorithms: ['HS256'] });
      if (challenge.purpose !== 'google-login' || !/^[A-Za-z0-9_-]{43}$/.test(challenge.nonce))
        throw new Error('Invalid challenge');
      nonce = challenge.nonce;
    } catch {
      throw new UnauthorizedException('Phiên Google đã hết hạn. Vui lòng thử lại.');
    }
    const identity = await verifyGoogleIdToken(dto.credential, clientId, nonce);
    const passwordHash = await this.hashPassword(randomBytes(48).toString('base64url'));
    try {
      const issued = await this.dataSource.transaction(async (manager) => {
        const users = manager.getRepository(User);
        await manager.query('DELETE FROM google_auth_used_nonces WHERE expires_at < now()');
        const used = await manager.query<{ nonce_hash: string }[]>(
          `INSERT INTO google_auth_used_nonces(nonce_hash,expires_at)
           VALUES($1,now()+interval '15 minutes') ON CONFLICT DO NOTHING RETURNING nonce_hash`,
          [this.hashToken(nonce)],
        );
        if (!used.length)
          throw new UnauthorizedException('Phiên Google đã được sử dụng. Vui lòng thử lại.');

        const [linked] = await manager.query<{ user_id: string }[]>(
          'SELECT user_id FROM google_auth_identities WHERE google_sub=$1',
          [identity.subject],
        );
        let user = await users.findOne({
          where: linked ? { id: linked.user_id } : { email: identity.email },
          lock: { mode: 'pessimistic_write' },
        });
        let newAccount = false;
        if (user) {
          const roles = await manager.getRepository(UserRole).find({
            where: { userId: user.id },
            relations: { role: true },
          });
          if (
            !user.isActive ||
            user.mustChangePassword ||
            !(
              roles.some(({ role }) => role.name === 'SUPER_ADMIN') ||
              (roles.length === 1 && roles[0].role.name === 'CUSTOMER')
            )
          ) {
            throw new UnauthorizedException('Vui lòng sử dụng phương thức đăng nhập hiện tại.');
          }
          if (
            roles.some(({ role }) => role.name === 'SUPER_ADMIN') &&
            (!identity.authoritativeEmail || user.email?.toLowerCase() !== identity.email)
          ) {
            throw new UnauthorizedException(
              'Vui lòng sử dụng email Google chính chủ của tài khoản quản trị.',
            );
          }
          if (!linked) {
            if (!dto.password) {
              throw new ConflictException({
                message: 'Nhập mật khẩu Mộc Maria hiện tại để liên kết Google.',
                error: 'GOOGLE_LINK_REQUIRED',
              });
            }
            if (!(await argon2.verify(user.passwordHash, dto.password))) {
              throw new ConflictException({
                message: 'Mật khẩu Mộc Maria chưa chính xác.',
                error: 'GOOGLE_LINK_REQUIRED',
              });
            }
          }
        } else {
          if (linked) throw new UnauthorizedException('Tài khoản hiện không khả dụng.');
          if (!identity.authoritativeEmail) {
            throw new UnauthorizedException(
              'Vui lòng đăng ký tài khoản Mộc Maria trước bằng email này, sau đó liên kết Google bằng mật khẩu.',
            );
          }
          const role = await manager.getRepository(Role).findOne({ where: { name: 'CUSTOMER' } });
          if (!role) throw new Error('CUSTOMER role has not been seeded.');
          user = await users.save(
            users.create({
              email: identity.email,
              phone: null,
              displayName: identity.name,
              passwordHash,
              isActive: true,
              mustChangePassword: false,
              lastLoginAt: new Date(),
            }),
          );
          await manager.getRepository(Customer).save({
            userId: user.id,
            birthday: null,
            avatarUrl: identity.picture,
            contactPreferences: {},
          });
          await manager.getRepository(UserRole).save({ userId: user.id, roleId: role.id });
          await recordReferral(
            manager,
            user.id,
            dto.referralCode?.trim().toUpperCase(),
            dto.referralDeviceId,
            referralIp,
          );
          newAccount = true;
        }
        if (!linked) {
          await manager.query(
            'INSERT INTO google_auth_identities(google_sub,user_id) VALUES($1,$2)',
            [identity.subject, user.id],
          );
        }
        await users.update(user.id, { lastLoginAt: new Date() });
        const session = await this.createSession(manager, user.id, userAgent);
        await this.writeAuditWithManager(manager, {
          event: 'AUTH_GOOGLE_LOGIN',
          actorUserId: user.id,
          targetUserId: user.id,
          metadata: { newAccount, linked: !linked },
        });
        return { ...session, newAccount };
      });
      return {
        auth: {
          ...(await this.buildAuthResult(issued.userId, issued.sessionId)),
          newAccount: issued.newAccount,
        },
        refreshToken: issued.refreshToken,
      };
    } catch (error) {
      if (this.isUniqueViolation(error))
        throw new ConflictException('Tài khoản đã được liên kết. Vui lòng thử lại.');
      throw error;
    }
  }

  async refresh(
    rawRefreshToken: string,
    userAgent?: string,
  ): Promise<{ auth: AuthResult; refreshToken: string }> {
    const tokenHash = this.hashToken(rawRefreshToken);

    const issued = await this.dataSource.transaction(async (manager) => {
      const sessionRepository = manager.getRepository(RefreshSession);
      // Lock the account before the session, so logout-all cannot miss a
      // concurrently rotated replacement session.
      const candidate = await sessionRepository.findOne({ where: { tokenHash } });
      if (!candidate) throw new UnauthorizedException('Refresh session is invalid or expired.');
      const user = await this.lockSessionAccount(manager, candidate.userId);
      if (!user?.isActive) throw new UnauthorizedException('Account is unavailable.');
      const current = await sessionRepository
        .createQueryBuilder('session')
        .setLock('pessimistic_write')
        .where('session.token_hash = :tokenHash', { tokenHash })
        .getOne();

      if (!current || current.revokedAt || current.expiresAt <= new Date()) {
        throw new UnauthorizedException('Refresh session is invalid or expired.');
      }

      const next = await this.createSession(manager, current.userId, userAgent);
      current.revokedAt = new Date();
      current.replacedBySessionId = next.sessionId;
      await sessionRepository.save(current);
      // Preserve device opt-in when a session rotates. Fail safely if the
      // additive Push migration has not yet been applied to this environment:
      // normal logins and refreshes must continue functioning.
      const [pushTable] = await manager.query<{ installed: boolean }[]>(
        "SELECT to_regclass('public.ktv_chat_push_subscriptions') IS NOT NULL AS installed",
      );
      if (pushTable?.installed) {
        await manager.query(
          'UPDATE ktv_chat_push_subscriptions SET session_id=$1,updated_at=clock_timestamp() WHERE session_id=$2',
          [next.sessionId, current.id],
        );
      }
      await this.writeAuditWithManager(manager, {
        event: 'AUTH_REFRESH_ROTATED',
        actorUserId: current.userId,
        targetUserId: current.userId,
      });
      return next;
    });

    return {
      auth: await this.buildAuthResult(issued.userId, issued.sessionId),
      refreshToken: issued.refreshToken,
    };
  }

  async logout(rawRefreshToken: string | undefined): Promise<void> {
    if (!rawRefreshToken) return;
    const tokenHash = this.hashToken(rawRefreshToken);
    await this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(RefreshSession);
      const candidate = await repository.findOne({ where: { tokenHash } });
      if (!candidate) return;
      await this.lockSessionAccount(manager, candidate.userId);
      const session = await repository.findOne({ where: { tokenHash } });
      // A previously revoked or expired credential must never be able to
      // revoke a new login on another device.
      if (!session || session.revokedAt || session.expiresAt <= new Date())
        throw new UnauthorizedException('Session is no longer active.');
      await this.revokeAllSessions(manager, session.userId);
    });
  }

  async logoutAll(userId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.lockSessionAccount(manager, userId);
      await this.revokeAllSessions(manager, userId);
    });
  }

  private lockSessionAccount(manager: EntityManager, userId: string): Promise<User | null> {
    return manager.getRepository(User).findOne({
      where: { id: userId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private async revokeAllSessions(manager: EntityManager, userId: string): Promise<void> {
    await manager
      .getRepository(RefreshSession)
      .update({ userId, revokedAt: IsNull() }, { revokedAt: new Date() });
    await this.writeAuditWithManager(manager, {
      event: 'AUTH_LOGOUT_ALL',
      actorUserId: userId,
      targetUserId: userId,
    });
  }

  async forgotPassword(
    dto: ForgotPasswordDto,
  ): Promise<{ accepted: true; debugResetToken?: string }> {
    let user: User | null;
    try {
      user = await this.identityService.findUserByIdentifier(dto.identifier);
    } catch (error) {
      if (error instanceof BadRequestException) return { accepted: true };
      throw error;
    }
    const production = this.config.getNodeEnv() === 'production';
    if (!user?.isActive || (production && !user.email)) {
      return { accepted: true };
    }
    const userId = user.id;
    const email = user.email;

    const rawToken = randomBytes(40).toString('base64url');
    const tokenHash = this.hashToken(rawToken);
    const expiresAt = new Date(Date.now() + this.config.getPasswordResetTtlMinutes() * 60 * 1000);

    const created = await this.dataSource.transaction(async (manager) => {
      const locked = await manager.getRepository(User).findOne({
        where: { id: userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked?.isActive || locked.email !== email) return false;
      const repository = manager.getRepository(PasswordResetToken);
      const recent = await repository.count({
        where: { userId, createdAt: MoreThan(new Date(Date.now() - 60_000)) },
      });
      const hourly = await repository.count({
        where: { userId, createdAt: MoreThan(new Date(Date.now() - 3_600_000)) },
      });
      if (recent || hourly >= 5) return false;
      await repository.update({ userId, usedAt: IsNull() }, { usedAt: new Date() });
      await repository.save(
        repository.create({
          userId,
          tokenHash,
          expiresAt,
          usedAt: null,
        }),
      );
      await this.writeAuditWithManager(manager, {
        event: 'AUTH_PASSWORD_RESET_REQUESTED',
        targetUserId: userId,
      });
      return true;
    });

    if (!created) return { accepted: true };
    if (!production) return { accepted: true, debugResetToken: rawToken };
    if (email) {
      try {
        await enqueuePasswordReset(email, rawToken, this.config.getPasswordResetTtlMinutes());
      } catch {
        await this.identityService.writeAudit({
          event: 'AUTH_PASSWORD_RESET_EMAIL_FAILED',
          targetUserId: userId,
        });
      }
    }
    return { accepted: true };
  }

  async resetPassword(dto: ResetPasswordDto): Promise<void> {
    this.assertPasswordPolicy(dto.newPassword);
    const newHash = await this.hashPassword(dto.newPassword);
    const tokenHash = this.hashToken(dto.token);

    await this.dataSource.transaction(async (manager) => {
      const resetRepository = manager.getRepository(PasswordResetToken);
      const token = await resetRepository
        .createQueryBuilder('token')
        .setLock('pessimistic_write')
        .where('token.token_hash = :tokenHash', { tokenHash })
        .getOne();

      if (!token || token.usedAt || token.expiresAt <= new Date()) {
        throw new BadRequestException('Mã đặt lại mật khẩu không hợp lệ hoặc đã hết hạn.');
      }

      const user = await manager.getRepository(User).findOne({ where: { id: token.userId } });
      if (!user?.isActive) {
        throw new BadRequestException('Tài khoản hiện không khả dụng.');
      }

      user.passwordHash = newHash;
      user.mustChangePassword = false;
      await manager.getRepository(User).save(user);

      token.usedAt = new Date();
      await resetRepository.save(token);
      await manager
        .getRepository(RefreshSession)
        .update({ userId: user.id, revokedAt: IsNull() }, { revokedAt: new Date() });

      await this.writeAuditWithManager(manager, {
        event: 'AUTH_PASSWORD_RESET_COMPLETED',
        actorUserId: user.id,
        targetUserId: user.id,
      });
    });
  }

  async changePassword(userId: string, sessionId: string, dto: ChangePasswordDto): Promise<void> {
    this.assertPasswordPolicy(dto.newPassword);
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user || !(await argon2.verify(user.passwordHash, dto.currentPassword))) {
      throw new BadRequestException('Mật khẩu hiện tại không chính xác.');
    }

    user.passwordHash = await this.hashPassword(dto.newPassword);
    user.mustChangePassword = false;
    await this.users.save(user);

    await this.sessions
      .createQueryBuilder()
      .update(RefreshSession)
      .set({ revokedAt: new Date() })
      .where('user_id = :userId', { userId })
      .andWhere('id != :sessionId', { sessionId })
      .andWhere('revoked_at IS NULL')
      .execute();

    await this.identityService.writeAudit({
      event: 'AUTH_PASSWORD_CHANGED',
      actorUserId: userId,
      targetUserId: userId,
    });
  }

  private async buildAuthResult(userId: string, sessionId: string): Promise<AuthResult> {
    const user = await this.identityService.resolveAuthContext(userId, sessionId);
    const accessToken = await this.jwtService.signAsync(
      { sub: user.id, sid: sessionId },
      { expiresIn: this.config.getJwtAccessTtlSeconds() },
    );
    return { accessToken, user };
  }

  private async createSession(
    manager: EntityManager,
    userId: string,
    userAgent?: string,
  ): Promise<SessionIssue> {
    const rawToken = randomBytes(48).toString('base64url');
    const repository = manager.getRepository(RefreshSession);
    const session = await repository.save(
      repository.create({
        userId,
        tokenHash: this.hashToken(rawToken),
        expiresAt: new Date(PERSISTENT_SESSION_EXPIRY),
        revokedAt: null,
        replacedBySessionId: null,
        userAgent: userAgent?.slice(0, 500) ?? null,
      }),
    );
    return { refreshToken: rawToken, sessionId: session.id, userId };
  }

  private async writeAuditWithManager(
    manager: EntityManager,
    input: {
      event: string;
      actorUserId?: string | null;
      targetUserId?: string | null;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    const repository = manager.getRepository(AuditLog);
    await repository.save(
      repository.create({
        event: input.event,
        actorUserId: input.actorUserId ?? null,
        targetUserId: input.targetUserId ?? null,
        metadata: input.metadata ?? {},
      }),
    );
  }

  private async hashPassword(password: string): Promise<string> {
    return argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private assertPasswordPolicy(password: string): void {
    if (
      password.length < 10 ||
      password.length > 128 ||
      !/[a-z]/.test(password) ||
      !/[A-Z]/.test(password) ||
      !/\d/.test(password)
    ) {
      throw new BadRequestException(
        'Mật khẩu phải dài 10-128 ký tự và có chữ hoa, chữ thường, chữ số.',
      );
    }
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      String((error as { code?: unknown }).code) === '23505'
    );
  }
}
