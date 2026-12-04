/**
 * API contracts shared by the API (validation), the web app and the inspector app.
 * JSON uses snake_case; money is integer paise; times are ISO-8601 UTC strings.
 * See docs/architecture/08-api-and-flows.md.
 */
import { z } from 'zod';

export * from './inspection';
export * from './purchase';
export * from './commerce';
export * from './auction';
export * from './marketplace';
export * from './reports';
export * from './notifications';
export * from './rto';

// ---------------------------------------------------------------- common
export const ERROR_CODES = [
  'MALFORMED_REQUEST',
  'UNAUTHENTICATED',
  'SESSION_EXPIRED',
  'MFA_REQUIRED',
  'STEP_UP_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'VERSION_CONFLICT',
  'INVALID_TRANSITION',
  'IDEMPOTENCY_KEY_REQUIRED',
  'IDEMPOTENCY_MISMATCH',
  'IDEMPOTENCY_IN_PROGRESS',
  'VALIDATION_FAILED',
  'OTP_INVALID',
  'OTP_EXPIRED',
  'OTP_TOO_MANY_ATTEMPTS',
  'RATE_LIMITED',
  'UPLOAD_INCOMPLETE',
  'UPLOAD_MISMATCH',
  'DEVICE_NOT_APPROVED',
  'JOB_NOT_ACTIVE',
  'LEASE_HELD_BY_OTHER_DEVICE',
  'ITEM_LOCKED',
  'INSPECTION_INCOMPLETE',
  'QC_LEASE_HELD',
  'FOUR_EYES_VIOLATION',
  'OFFER_EXPIRED',
  'ROUTE_NOT_ELIGIBLE',
  'ROUTE_NOT_AVAILABLE',
  'LEDGER_UNBALANCED',
  'SLOT_TAKEN',
  'ALREADY_RESERVED',
  'VEHICLE_CHANNEL_LOCKED',
  'LISTING_NOT_ELIGIBLE',
  'PAYMENT_FAILED',
  'WEBHOOK_SIGNATURE_INVALID',
  'AUCTION_NOT_LIVE',
  'BID_TOO_LOW',
  'BID_INVALID',
  'DEALER_NOT_ELIGIBLE',
  'INTERNAL',
  'UPSTREAM_UNAVAILABLE',
  'INTEGRITY_FLAGS_OPEN',
  'PAYOUT_NOT_SENDABLE',
  'RTO_DOCUMENTS_INCOMPLETE',
  'LISTING_BLOCKED_RTO',
  'REGISTRATION_BLOCKED',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiError {
  error: { code: ErrorCode; message: string; details?: unknown; request_id?: string };
}
export interface ApiOne<T> {
  data: T;
}
export interface ApiPage<T> {
  data: T[];
  page: { next_cursor: string | null; has_more: boolean };
}

export const uuid = z.string().uuid();
export const cursorQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// ---------------------------------------------------------------- auth
export const otpRequestBody = z
  .object({
    phone: z.string().min(8).max(20),
    purpose: z.enum(['login']).default('login'),
  })
  .strict();
export type OtpRequestBody = z.infer<typeof otpRequestBody>;

export interface OtpRequestResult {
  challenge_id: string;
  expires_at: string;
  resend_after_seconds: number;
  /** Only present in local development when OTP_DEV_ECHO=true. */
  dev_code?: string;
}

export const otpVerifyBody = z
  .object({
    challenge_id: uuid,
    code: z.string().regex(/^\d{6}$/),
    /** web → httpOnly cookie session; mobile → bearer token in the response body */
    client: z.enum(['web', 'mobile']).default('web'),
    device_id: uuid.optional(),
  })
  .strict();
export type OtpVerifyBody = z.infer<typeof otpVerifyBody>;

export interface MfaState {
  required: boolean;
  enrolled: boolean;
  verified: boolean;
}

export interface SessionResult {
  user: MeView;
  /** Bearer token, only for client = mobile. */
  token?: string;
  expires_at: string;
}

export const mfaCodeBody = z.object({ code: z.string().regex(/^\d{6}$/) }).strict();
export interface MfaEnrollResult {
  otpauth_uri: string;
  secret_base32: string;
}

export interface RoleAssignmentView {
  id: string;
  role: string;
  scope_type: 'global' | 'city' | 'hub' | 'organisation';
  scope_id: string | null;
}

export interface MeView {
  id: string;
  phone_masked: string;
  name: string | null;
  is_staff: boolean;
  roles: RoleAssignmentView[];
  permissions: string[];
  mfa: MfaState;
  /** Single-operator mode: this admin may approve their own offers, documents, expenses and payouts. */
  can_approve_own_work: boolean;
}

export const updateMeBody = z.object({ name: z.string().trim().min(1).max(120) }).strict();

// ---------------------------------------------------------------- staff & devices
export const createStaffBody = z
  .object({
    phone: z.string().min(8).max(20),
    name: z.string().trim().min(1).max(120),
    employee_code: z.string().trim().min(1).max(40),
    hub_id: uuid.optional(),
  })
  .strict();
export const assignRoleBody = z
  .object({
    role: z.string().min(2).max(40),
    scope_type: z.enum(['global', 'city', 'hub', 'organisation']).default('global'),
    scope_id: uuid.optional(),
  })
  .strict()
  .refine((v) => (v.scope_type === 'global') === (v.scope_id === undefined), {
    message: 'scope_id is required for non-global scopes and forbidden for global',
    path: ['scope_id'],
  });

export const registerDeviceBody = z
  .object({
    device_fingerprint: z.string().min(8).max(200),
    platform: z.enum(['android', 'ios']),
    model: z.string().max(120).optional(),
    app_version: z.string().max(40).optional(),
    push_token: z.string().max(500).optional(),
  })
  .strict();
export interface DeviceView {
  id: string;
  user_id: string;
  platform: string;
  model: string | null;
  app_version: string | null;
  status: 'pending' | 'approved' | 'revoked';
  created_at: string;
}

/** A device in the back-office list: who it belongs to, and the version to send with approve/revoke. */
export interface StaffDeviceRow extends DeviceView {
  version: number;
  user_name: string | null;
  user_phone: string;
  approved_at: string | null;
  revoked_at: string | null;
}

// ---------------------------------------------------------------- catalog
export interface CityView {
  id: string;
  name: string;
  slug: string;
  state: string;
}
export interface MakeView {
  id: string;
  name: string;
  slug: string;
}
export interface ModelView {
  id: string;
  make_id: string;
  name: string;
  slug: string;
  body_type: string | null;
}

// ---------------------------------------------------------------- media
export const MEDIA_CONTEXTS = ['case_submission', 'vehicle_document', 'inspection', 'expense_invoice', 'dealer_document'] as const;
export const ALLOWED_UPLOAD_MIME = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'video/mp4'] as const;

export const uploadSlotBody = z
  .object({
    client_media_id: uuid,
    context_type: z.enum(MEDIA_CONTEXTS),
    context_id: uuid.optional(),
    mime: z.enum(ALLOWED_UPLOAD_MIME),
    bytes: z.number().int().min(1).max(200 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type UploadSlotBody = z.infer<typeof uploadSlotBody>;

export interface UploadSlotResult {
  media_id: string;
  status: 'pending' | 'uploaded' | 'processed';
  upload: { method: 'PUT'; url: string; headers: Record<string, string>; expires_at: string } | null;
}

export interface MediaView {
  id: string;
  mime: string;
  bytes: number;
  status: string;
  context_type: string;
  created_at: string;
}

// ---------------------------------------------------------------- acquisition: seller
export const sellRequestBody = z
  .object({
    registration: z.string().trim().min(4).max(20),
    km_driven: z.number().int().min(0).max(2_000_000),
    city_slug: z.string().min(2).max(60),
    expected_price_paise: z.number().int().min(0).max(100_00_00_000_00).optional(),
    notes: z.string().max(2000).optional(),
    media_ids: z.array(uuid).max(30).default([]),
  })
  .strict();
export type SellRequestBody = z.infer<typeof sellRequestBody>;

export interface SellRequestResult {
  case_id: string;
  case_number: string;
  outcome: 'created' | 'linked_to_existing';
  submission_id: string;
}

export interface SellerCaseView {
  id: string;
  case_number: string;
  status: string;
  registration: string;
  city: string;
  created_at: string;
}

// ---------------------------------------------------------------- acquisition: ops
export const caseListQuery = cursorQuery.extend({
  status: z.string().max(40).optional(),
  city: z.string().max(60).optional(),
  assignee: z.union([z.literal('me'), z.literal('unassigned'), uuid]).optional(),
});

export const caseCommandBody = z
  .object({
    version: z.number().int().min(1),
    reason: z.string().trim().max(1000).optional(),
  })
  .strict();
export const caseRejectBody = caseCommandBody.extend({ reason: z.string().trim().min(3).max(1000) });
export const caseAssignBody = z.object({ version: z.number().int().min(1), user_id: uuid }).strict();

export interface OpsCaseSummary {
  id: string;
  case_number: string;
  status: string;
  registration: string;
  city: string;
  seller_phone_masked: string;
  seller_name: string | null;
  assigned_to: string | null;
  flags: string[];
  submissions: number;
  created_at: string;
  version: number;
}

export interface StatusTransitionView {
  from_status: string | null;
  to_status: string;
  event: string;
  actor_user_id: string | null;
  reason: string | null;
  occurred_at: string;
}

export interface OpsCaseDetail extends OpsCaseSummary {
  vehicle: {
    id: string;
    registration: string | null;
    vin: string | null;
    identity_status: string;
  };
  expected_price_paise: number | null;
  km_at_submission: number | null;
  /** Full number only for staff who can manage the case (needed to call the seller); otherwise null. */
  seller_phone: string | null;
  allowed_events: string[];
  submission_list: {
    id: string;
    submitted_by_phone_masked: string;
    payload: Record<string, unknown>;
    media_ids: string[];
    submitted_at: string;
  }[];
  history: StatusTransitionView[];
}

// ---------------------------------------------------------------- ops tasks
export const taskListQuery = cursorQuery.extend({
  assignee: z.union([z.literal('me'), z.literal('unassigned'), z.literal('any')]).default('me'),
  status: z.enum(['open', 'done', 'cancelled']).default('open'),
});
export interface OpsTaskView {
  id: string;
  type: string;
  entity_type: string;
  entity_id: string;
  title: string;
  assignee_id: string | null;
  due_at: string | null;
  status: string;
  priority: number;
  created_at: string;
}
