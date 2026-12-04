import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

/** Loads the repository-root .env (once). Real environment variables always win. */
export function loadRootEnv(): void {
  const candidates = [resolve(__dirname, '../../../../.env'), resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')];
  const found = candidates.find((p) => existsSync(p));
  if (found) loadDotenv({ path: found, override: false, quiet: true } as never);
}

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().url(),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
  PUBLIC_API_BASE_URL: z.string().url().default('http://localhost:4000'),
  OTP_HMAC_SECRET: z.string().min(16),
  MFA_ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64'),
  OTP_DEV_ECHO: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  /** Per-IP hourly OTP cap (docs/architecture/06-security.md §5). Raised only in automated tests. */
  OTP_MAX_PER_IP_PER_HOUR: z.coerce.number().int().min(1).default(20),
  SMS_DRIVER: z.enum(['console', 'msg91']).default('console'),
  MSG91_AUTH_KEY: z.string().optional(),
  MSG91_OTP_TEMPLATE_ID: z.string().optional(),
  WHATSAPP_DRIVER: z.enum(['console']).default('console'),
  /** simulated: local test payments (refused in production). razorpay: real gateway (test or live keys). */
  PAYMENT_PROVIDER: z.enum(['simulated', 'razorpay']).default('simulated'),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  /** simulated: a fake register for development; none: lookups off until a licensed provider is chosen (decision D8). */
  REGISTRATION_LOOKUP_PROVIDER: z.enum(['simulated', 'none']).default('simulated'),
  /** simulated: local test payouts (refused in production). razorpayx: RazorpayX Payouts API (test or live keys). */
  PAYOUT_PROVIDER: z.enum(['simulated', 'razorpayx']).default('simulated'),
  RAZORPAYX_KEY_ID: z.string().optional(),
  RAZORPAYX_KEY_SECRET: z.string().optional(),
  RAZORPAYX_WEBHOOK_SECRET: z.string().optional(),
  /** The RazorpayX current account money is paid from. */
  RAZORPAYX_ACCOUNT_NUMBER: z.string().optional(),
  /** AES-256 key (32 bytes, base64) for payee bank account numbers. Falls back to MFA_ENCRYPTION_KEY outside production. */
  BANK_ACCOUNT_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64')
    .optional(),
  /** Base URL for published (public bucket) photos, e.g. the CDN in front of R2. Defaults to the local dev route. */
  PUBLIC_MEDIA_BASE_URL: z.string().url().optional(),
  /** json: one JSON object per log line (default in production); pretty: Nest's coloured console. */
  LOG_FORMAT: z.enum(['json', 'pretty']).optional(),
  /** Bearer token for GET /metrics. Required in production; when unset elsewhere the endpoint is open. */
  METRICS_TOKEN: z.string().min(24).optional(),
  /** Swagger UI at /docs and OpenAPI JSON at /docs-json. Default: on in development, off in test and production. */
  API_DOCS_ENABLED: z.enum(['true', 'false']).optional(),
  /**
   * A company run by one back-office person: the admin may approve their own work (offers, document checks,
   * expenses, payouts) instead of needing a second person. Off by default (the two-person rule applies).
   */
  SINGLE_OPERATOR_MODE: z.enum(['true', 'false']).default('false'),
  /** Requests per minute per client IP across the API (in-memory, per instance). */
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(10).default(600),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default('.storage'),
  STORAGE_SIGNING_SECRET: z.string().min(16),
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default('auto'),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_BUCKET_PRIVATE: z.string().default('td-private'),
  S3_BUCKET_PUBLIC: z.string().default('td-public'),
});

export type AppConfig = z.infer<typeof schema> & { otpDevEcho: boolean; isProduction: boolean; apiDocsEnabled: boolean; singleOperator: boolean };

export function readConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const cfg = parsed.data;
  const isProduction = cfg.NODE_ENV === 'production';
  if (isProduction && cfg.STORAGE_DRIVER === 'local') throw new Error('STORAGE_DRIVER=local is not allowed in production');
  if (isProduction && cfg.SMS_DRIVER === 'console') throw new Error('SMS_DRIVER=console is not allowed in production');
  if (isProduction && cfg.PAYMENT_PROVIDER === 'simulated') throw new Error('PAYMENT_PROVIDER=simulated is not allowed in production');
  if (isProduction && cfg.REGISTRATION_LOOKUP_PROVIDER === 'simulated') throw new Error('REGISTRATION_LOOKUP_PROVIDER=simulated is not allowed in production');
  if (isProduction && cfg.PAYOUT_PROVIDER === 'simulated') throw new Error('PAYOUT_PROVIDER=simulated is not allowed in production');
  if (isProduction) {
    const problems: string[] = [];
    if (cfg.OTP_HMAC_SECRET.length < 32) problems.push('OTP_HMAC_SECRET must be at least 32 characters');
    if (cfg.STORAGE_SIGNING_SECRET.length < 32) problems.push('STORAGE_SIGNING_SECRET must be at least 32 characters');
    if (!cfg.METRICS_TOKEN) problems.push('METRICS_TOKEN is required');
    if (!cfg.WEB_ORIGIN.startsWith('https://')) problems.push('WEB_ORIGIN must be https');
    if (!cfg.PUBLIC_API_BASE_URL.startsWith('https://')) problems.push('PUBLIC_API_BASE_URL must be https');
    if (cfg.OTP_DEV_ECHO) problems.push('OTP_DEV_ECHO must be off');
    if (!cfg.BANK_ACCOUNT_KEY) problems.push('BANK_ACCOUNT_KEY is required');
    else if (cfg.BANK_ACCOUNT_KEY === cfg.MFA_ENCRYPTION_KEY) problems.push('BANK_ACCOUNT_KEY must differ from MFA_ENCRYPTION_KEY');
    if (problems.length) throw new Error(`Unsafe production configuration: ${problems.join('; ')}`);
  }
  if (cfg.PAYMENT_PROVIDER === 'razorpay' && (!cfg.RAZORPAY_KEY_ID || !cfg.RAZORPAY_KEY_SECRET || !cfg.RAZORPAY_WEBHOOK_SECRET)) {
    throw new Error('RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET are required for PAYMENT_PROVIDER=razorpay');
  }
  if (cfg.PAYOUT_PROVIDER === 'razorpayx' && (!cfg.RAZORPAYX_KEY_ID || !cfg.RAZORPAYX_KEY_SECRET || !cfg.RAZORPAYX_WEBHOOK_SECRET || !cfg.RAZORPAYX_ACCOUNT_NUMBER)) {
    throw new Error('RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, RAZORPAYX_WEBHOOK_SECRET and RAZORPAYX_ACCOUNT_NUMBER are required for PAYOUT_PROVIDER=razorpayx');
  }
  const apiDocsEnabled = cfg.API_DOCS_ENABLED ? cfg.API_DOCS_ENABLED === 'true' : cfg.NODE_ENV === 'development';
  return { ...cfg, LOG_FORMAT: cfg.LOG_FORMAT ?? (isProduction ? 'json' : 'pretty'), otpDevEcho: !isProduction && cfg.OTP_DEV_ECHO === true, isProduction, apiDocsEnabled, singleOperator: cfg.SINGLE_OPERATOR_MODE === 'true' };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
