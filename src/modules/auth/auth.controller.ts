import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AppConfigService } from '../../config/app-config.service';
import type { AuthUserContext } from '../identity/identity.types';
import { AuthService } from './auth.service';
import { CurrentUser } from './decorators/current-user.decorator';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { GoogleLoginDto } from './dto/google-login.dto';
import { RegisterCustomerDto } from './dto/register-customer.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { AccessTokenGuard } from './guards/access-token.guard';
import { trustedReferralIp } from '../referrals/referral-attribution';
import { REFRESH_COOKIE_MAX_AGE_MS } from './session-policy';
import { LoginEmailsService } from './login-emails.service';
import { StartLoginEmailDto, ConfirmLoginEmailDto } from './login-emails.dto';

const REFRESH_COOKIE = 'moc_maria_refresh';
const GOOGLE_CHALLENGE_COOKIE = 'moc_maria_google_challenge';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: AppConfigService,
    private readonly loginEmails: LoginEmailsService,
  ) {}

  @Post('register')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  async register(
    @Body() dto: RegisterCustomerDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    const result = await this.authService.registerCustomer(
      dto,
      request.headers['user-agent'],
      dto.referralCode ? trustedReferralIp(request) : undefined,
    );
    this.setRefreshCookie(response, result.refreshToken);
    return result.auth;
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async login(
    @Body() dto: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    const result = await this.authService.login(dto, request.headers['user-agent']);
    this.setRefreshCookie(response, result.refreshToken);
    return result.auth;
  }

  @Post('google/challenge')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async googleChallenge(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ nonce: string }> {
    this.assertGoogleOrigin(request);
    const result = await this.authService.googleChallenge();
    response.cookie(GOOGLE_CHALLENGE_COOKIE, result.cookie, {
      httpOnly: true,
      secure: this.config.isAuthCookieSecure(),
      sameSite: 'lax',
      path: '/api/v1/auth/google',
      maxAge: 600_000,
    });
    return { nonce: result.nonce };
  }

  @Post('google')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async googleLogin(
    @Body() dto: GoogleLoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    this.assertGoogleOrigin(request);
    const cookies = request.cookies as Record<string, unknown> | undefined;
    const challenge = cookies?.[GOOGLE_CHALLENGE_COOKIE];
    if (typeof challenge !== 'string')
      throw new UnauthorizedException('Phiên Google đã hết hạn. Vui lòng thử lại.');
    const result = await this.authService.googleLogin(
      dto,
      challenge,
      request.headers['user-agent'],
      dto.referralCode ? trustedReferralIp(request) : undefined,
    );
    response.clearCookie(GOOGLE_CHALLENGE_COOKIE, {
      httpOnly: true,
      secure: this.config.isAuthCookieSecure(),
      sameSite: 'lax',
      path: '/api/v1/auth/google',
    });
    this.setRefreshCookie(response, result.refreshToken);
    return result.auth;
  }

  private assertGoogleOrigin(request: Request): void {
    const origin = request.headers.origin;
    if (!origin || !this.config.getCorsAllowedOrigins().includes(origin))
      throw new UnauthorizedException('Request origin is not allowed.');
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    const refreshToken = this.readRefreshCookie(request);
    const result = await this.authService.refresh(refreshToken, request.headers['user-agent']);
    this.setRefreshCookie(response, result.refreshToken);
    return result.auth;
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.authService.logout(this.readOptionalRefreshCookie(request));
    this.clearRefreshCookie(response);
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @UseGuards(AccessTokenGuard)
  async logoutAll(
    @CurrentUser() user: AuthUserContext,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.authService.logoutAll(user.id);
    this.clearRefreshCookie(response);
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  forgotPassword(@Body() dto: ForgotPasswordDto): Promise<unknown> {
    return this.authService.forgotPassword(dto);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  resetPassword(@Body() dto: ResetPasswordDto): Promise<void> {
    return this.authService.resetPassword(dto);
  }

  @Post('change-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @UseGuards(AccessTokenGuard)
  changePassword(
    @CurrentUser() user: AuthUserContext,
    @Body() dto: ChangePasswordDto,
  ): Promise<void> {
    return this.authService.changePassword(user.id, user.sessionId, dto);
  }

  @Get('me')
  @ApiBearerAuth()
  @UseGuards(AccessTokenGuard)
  me(@CurrentUser() user: AuthUserContext): AuthUserContext {
    return user;
  }

  @Get('login-emails')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AccessTokenGuard)
  emails(@CurrentUser() user: AuthUserContext): ReturnType<LoginEmailsService['list']> {
    return this.loginEmails.list(user);
  }
  @Post('login-emails/start')
  @UseGuards(AccessTokenGuard, ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  startEmail(
    @CurrentUser() user: AuthUserContext,
    @Body() dto: StartLoginEmailDto,
  ): ReturnType<LoginEmailsService['start']> {
    return this.loginEmails.start(user, dto);
  }
  @Post('login-emails/confirm')
  @UseGuards(AccessTokenGuard, ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  confirmEmail(
    @CurrentUser() user: AuthUserContext,
    @Body() dto: ConfirmLoginEmailDto,
  ): ReturnType<LoginEmailsService['confirm']> {
    return this.loginEmails.confirm(user, dto.code);
  }

  private readRefreshCookie(request: Request): string {
    const token = this.readOptionalRefreshCookie(request);
    if (!token) {
      throw new UnauthorizedException('Refresh cookie is required.');
    }
    return token;
  }

  private readOptionalRefreshCookie(request: Request): string | undefined {
    const cookies = request.cookies as Record<string, unknown> | undefined;
    const value = cookies?.[REFRESH_COOKIE];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  private setRefreshCookie(response: Response, token: string): void {
    response.cookie(REFRESH_COOKIE, token, {
      httpOnly: true,
      secure: this.config.isAuthCookieSecure(),
      sameSite: 'lax',
      path: '/api/v1/auth',
      domain: this.config.getAuthCookieDomain(),
      maxAge: REFRESH_COOKIE_MAX_AGE_MS,
    });
  }

  private clearRefreshCookie(response: Response): void {
    response.clearCookie(REFRESH_COOKIE, {
      httpOnly: true,
      secure: this.config.isAuthCookieSecure(),
      sameSite: 'lax',
      path: '/api/v1/auth',
      domain: this.config.getAuthCookieDomain(),
    });
  }
}
