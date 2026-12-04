import { Body, Controller, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import {
  mfaCodeBody,
  otpRequestBody,
  otpVerifyBody,
  updateMeBody,
  type MeView,
  type OtpRequestBody,
  type OtpVerifyBody,
  type SessionResult,
} from '@trust-drive/contracts';
import { maskPhone } from '@trust-drive/domain';
import type { Response } from 'express';
import { Inject } from '@nestjs/common';
import { z } from 'zod';
import { AllowWithoutMfa, CurrentActor, Meta, Public, type RequestMeta } from '../common/request-context';
import { zp } from '../common/zod.pipe';
import { DB, type Db } from '../db/database';
import { AuditService } from '../platform/audit.service';
import type { Actor } from './actor';
import { AuthzService } from './authz.service';
import { MfaService } from './mfa.service';
import { OtpService } from './otp.service';
import { SessionService } from './session.service';

@Controller()
export class AuthController {
  constructor(
    private readonly otp: OtpService,
    private readonly sessions: SessionService,
    private readonly mfa: MfaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    @Inject(DB) private readonly db: Db,
  ) {}

  @Public()
  @Post('auth/otp/request')
  @HttpCode(200)
  async requestOtp(@Body(zp(otpRequestBody)) body: OtpRequestBody, @Meta() meta: RequestMeta) {
    return { data: await this.otp.request(body.phone, meta) };
  }

  @Public()
  @Post('auth/otp/verify')
  @HttpCode(200)
  async verifyOtp(
    @Body(zp(otpVerifyBody)) body: OtpVerifyBody,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ data: SessionResult }> {
    const result = await this.otp.verify({ challengeId: body.challenge_id, code: body.code, client: body.client, deviceId: body.device_id, meta });
    if (body.client === 'web') this.sessions.setCookie(res, result.token, result.expiresAt);
    const actor = await this.sessions.resolve(result.token);
    return {
      data: {
        user: this.toMe(actor),
        expires_at: result.expiresAt.toISOString(),
        ...(body.client === 'mobile' ? { token: result.token } : {}),
      },
    };
  }

  @AllowWithoutMfa()
  @Post('auth/mfa/enroll')
  @HttpCode(200)
  async enrollMfa(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta) {
    return { data: await this.mfa.enroll(actor, meta) };
  }

  @AllowWithoutMfa()
  @Post('auth/mfa/verify')
  @HttpCode(200)
  async verifyMfa(@CurrentActor() actor: Actor, @Body(zp(mfaCodeBody)) body: z.infer<typeof mfaCodeBody>, @Meta() meta: RequestMeta) {
    await this.mfa.verify(actor, body.code, meta);
    return { data: this.toMe({ ...actor, mfa: { ...actor.mfa, enrolled: true, verified: true } }) };
  }

  @AllowWithoutMfa()
  @Post('auth/logout')
  @HttpCode(200)
  async logout(@CurrentActor() actor: Actor, @Res({ passthrough: true }) res: Response) {
    await this.sessions.revoke(actor.sessionId);
    this.sessions.clearCookie(res);
    return { data: { ok: true } };
  }

  @AllowWithoutMfa()
  @Post('auth/logout-all')
  @HttpCode(200)
  async logoutAll(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta, @Res({ passthrough: true }) res: Response) {
    const count = await this.sessions.revokeAllForUser(this.db, actor.userId);
    await this.audit.record(this.db, { actorUserId: actor.userId, action: 'auth.logout_all', entityType: 'user', entityId: actor.userId, after: { revoked: count }, meta });
    this.sessions.clearCookie(res);
    return { data: { revoked_sessions: count } };
  }

  @AllowWithoutMfa()
  @Get('me')
  me(@CurrentActor() actor: Actor): { data: MeView } {
    return { data: this.toMe(actor) };
  }

  @Patch('me')
  async updateMe(@CurrentActor() actor: Actor, @Body(zp(updateMeBody)) body: z.infer<typeof updateMeBody>) {
    await this.db.updateTable('identity.users').set({ name: body.name }).where('id', '=', actor.userId).execute();
    await this.db.updateTable('identity.parties').set({ display_name: body.name }).where('user_id', '=', actor.userId).execute();
    return { data: this.toMe({ ...actor, name: body.name }) };
  }

  private toMe(actor: Actor): MeView {
    return {
      id: actor.userId,
      phone_masked: maskPhone(actor.phoneE164),
      name: actor.name,
      is_staff: actor.isStaff,
      roles: actor.roles.map((r) => ({ id: r.assignmentId, role: r.role, scope_type: r.scopeType, scope_id: r.scopeId })),
      permissions: this.authz.permissions(actor),
      mfa: actor.mfa,
      can_approve_own_work: this.authz.canApproveOwnWork(actor),
    };
  }
}
