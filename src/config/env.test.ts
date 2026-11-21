import { describe, expect, it } from 'vitest';
import { getCorsAllowedOrigins, parseBackendEnv } from './env';

const validEnv = {
  APP_ENV: 'local', DB_TARGET: 'development', NODE_ENV: 'test', PORT: '3000',
  DEV_DATABASE_URL: 'postgresql://user:password@dev-db.example.com:5432/app',
  REDIS_URL: 'redis://redis.example.com:6379',
  BETTER_AUTH_SECRET: 'a'.repeat(32), BETTER_AUTH_URL: 'http://localhost:3000',
  GOOGLE_CLIENT_ID: 'google-client-id', GOOGLE_CLIENT_SECRET: 'google-client-secret',
  ONESIGNAL_APP_ID: 'onesignal-app-id', ONESIGNAL_REST_API_KEY: 'onesignal-rest-api-key',
  CLOUDINARY_CLOUD_NAME: 'cloud-name', CLOUDINARY_API_KEY: 'cloudinary-api-key',
  CLOUDINARY_API_SECRET: 'cloudinary-api-secret', PHONE_OTP_MODE: 'console',
  SENTRY_DSN: 'https://public@example.ingest.sentry.io/1',
} as const;

const previewEnv = {
  ...validEnv,
  APP_ENV: 'preview',
  DB_TARGET: 'preview',
  DATABASE_URL: 'postgresql://user:password@preview-db.example.com:5432/app',
  PHONE_OTP_MODE: 'disabled',
};

const productionEnv = {
  ...validEnv,
  APP_ENV: 'production',
  DB_TARGET: 'production',
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://user:password@production-db.example.com:5432/app',
  PHONE_OTP_MODE: 'disabled',
  BETTER_AUTH_URL: 'https://api.example.com',
  CORS_ALLOWED_ORIGINS: 'https://app.example.com',
};

describe('parseBackendEnv', () => {
  it('parses and normalizes a valid environment', () => {
    expect(parseBackendEnv(validEnv)).toMatchObject({
      APP_ENV: 'local',
      NODE_ENV: 'test',
      PORT: 3000,
      GLOBAL_RATE_LIMIT: 400,
      PLAYER_PHONE_LOOKUP_RATE_LIMIT: 30,
      REFEREE_READ_RATE_LIMIT: 40,
      WAITLIST_RATE_LIMIT: 5,
      WAITLIST_RATE_WINDOW_MINUTES: 60,
      JORNADA_GENERATION_RATE_LIMIT: 30,
      JORNADA_GENERATION_RATE_WINDOW_MINUTES: 10,
      PLAYOFF_GENERATION_RATE_LIMIT: 15,
      PLAYOFF_GENERATION_RATE_WINDOW_MINUTES: 15,
      DESTRUCTIVE_OPERATION_RATE_LIMIT: 20,
      DESTRUCTIVE_OPERATION_RATE_WINDOW_MINUTES: 60,
      BILLING_REVENUECAT_ENABLED: false,
      BILLING_AD_FREE_ENABLED: false,
      BILLING_AD_FREE_PURCHASES_ENABLED: false,
      BILLING_PERIODIC_RECONCILIATION_ENABLED: false,
      BILLING_EFFECTIVE_ACCESS_MATERIALIZATION_ENABLED: false,
      BILLING_PAID_ACCESS_SHADOW_ENABLED: false,
      BILLING_RESOURCE_ACCESS_SHADOW_ENABLED: false,
      BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED: false,
      BILLING_PURCHASES_ENABLED: false,
      BILLING_RECONCILIATION_ACTIVE_INTERVAL_MINUTES: 1440,
      BILLING_RECONCILIATION_CRITICAL_INTERVAL_MINUTES: 360,
      BILLING_RECONCILIATION_BATCH_SIZE: 5,
      REVENUECAT_WEBHOOK_BODY_LIMIT: '256kb',
      REVENUECAT_WEBHOOK_RATE_LIMIT: 300,
      REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'disabled',
      BILLING_SYNC_RATE_LIMIT: 10,
      BILLING_SYNC_RATE_WINDOW_MINUTES: 10,
      BILLING_GRACE_DAYS: 7,
    });
  });

  it('only enables periodic reconciliation with the RevenueCat integration', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      BILLING_PERIODIC_RECONCILIATION_ENABLED: 'true',
    })).toThrow('BILLING_PERIODIC_RECONCILIATION_ENABLED');
  });

  it('only enables effective access materialization with the RevenueCat integration', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      BILLING_EFFECTIVE_ACCESS_MATERIALIZATION_ENABLED: 'true',
    })).toThrow('BILLING_EFFECTIVE_ACCESS_MATERIALIZATION_ENABLED');
  });

  it('only enables paid access shadow resolution with materialization', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      BILLING_PAID_ACCESS_SHADOW_ENABLED: 'true',
    })).toThrow('BILLING_PAID_ACCESS_SHADOW_ENABLED');
  });

  it('only enables resource access shadow resolution with materialization', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      BILLING_RESOURCE_ACCESS_SHADOW_ENABLED: 'true',
    })).toThrow('BILLING_RESOURCE_ACCESS_SHADOW_ENABLED');
  });

  it('only enables resource enforcement after materialization and shadow observation', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED: 'true',
    })).toThrow('BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED');
    expect(() => parseBackendEnv({
      ...validEnv,
      BILLING_REVENUECAT_ENABLED: 'true',
      BILLING_EFFECTIVE_ACCESS_MATERIALIZATION_ENABLED: 'true',
      BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED: 'true',
      REVENUECAT_V2_SECRET_API_KEY: 'sk_revenuecat_server_key',
      REVENUECAT_PROJECT_ID: 'proj_revenuecat',
      REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
    })).toThrow('BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED');
    expect(parseBackendEnv({
      ...validEnv,
      BILLING_REVENUECAT_ENABLED: 'true',
      BILLING_EFFECTIVE_ACCESS_MATERIALIZATION_ENABLED: 'true',
      BILLING_RESOURCE_ACCESS_SHADOW_ENABLED: 'true',
      BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED: 'true',
      REVENUECAT_V2_SECRET_API_KEY: 'sk_revenuecat_server_key',
      REVENUECAT_PROJECT_ID: 'proj_revenuecat',
      REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
    })).toMatchObject({ BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED: true });
  });

  it('only enables purchases with RevenueCat and effective access materialization', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      BILLING_PURCHASES_ENABLED: 'true',
    })).toThrow('BILLING_PURCHASES_ENABLED');
    expect(() => parseBackendEnv({
      ...validEnv,
      BILLING_REVENUECAT_ENABLED: 'true',
      BILLING_PURCHASES_ENABLED: 'true',
      REVENUECAT_V2_SECRET_API_KEY: 'sk_revenuecat_server_key',
      REVENUECAT_PROJECT_ID: 'proj_revenuecat',
      REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
    })).toThrow('BILLING_PURCHASES_ENABLED');
    expect(parseBackendEnv({
      ...validEnv,
      BILLING_REVENUECAT_ENABLED: 'true',
      BILLING_EFFECTIVE_ACCESS_MATERIALIZATION_ENABLED: 'true',
      BILLING_PURCHASES_ENABLED: 'true',
      REVENUECAT_V2_SECRET_API_KEY: 'sk_revenuecat_server_key',
      REVENUECAT_PROJECT_ID: 'proj_revenuecat',
      REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
    })).toMatchObject({ BILLING_PURCHASES_ENABLED: true });
  });

  it('parses RevenueCat billing configuration when explicitly enabled', () => {
    expect(parseBackendEnv({
      ...validEnv,
      BILLING_REVENUECAT_ENABLED: 'true',
      REVENUECAT_V2_SECRET_API_KEY: 'sk_revenuecat_server_key',
      REVENUECAT_PROJECT_ID: 'proj_revenuecat',
      REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
      REVENUECAT_WEBHOOK_PREVIOUS_SECRET: 'p'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNING_SECRET: 's'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'enforce',
      REVENUECAT_WEBHOOK_BODY_LIMIT: '512kb',
      REVENUECAT_WEBHOOK_RATE_LIMIT: '500',
      BILLING_SYNC_RATE_LIMIT: '12',
      BILLING_SYNC_RATE_WINDOW_MINUTES: '15',
      BILLING_GRACE_DAYS: '5',
    })).toMatchObject({
      BILLING_REVENUECAT_ENABLED: true,
      REVENUECAT_V2_SECRET_API_KEY: 'sk_revenuecat_server_key',
      REVENUECAT_PROJECT_ID: 'proj_revenuecat',
      REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
      REVENUECAT_WEBHOOK_PREVIOUS_SECRET: 'p'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNING_SECRET: 's'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'enforce',
      REVENUECAT_WEBHOOK_BODY_LIMIT: '512kb',
      REVENUECAT_WEBHOOK_RATE_LIMIT: 500,
      BILLING_SYNC_RATE_LIMIT: 12,
      BILLING_SYNC_RATE_WINDOW_MINUTES: 15,
      BILLING_GRACE_DAYS: 5,
    });
  });

  it.each(['REVENUECAT_V2_SECRET_API_KEY', 'REVENUECAT_PROJECT_ID', 'REVENUECAT_WEBHOOK_SECRET'])(
    'requires %s when RevenueCat billing is enabled',
    (name) => {
      expect(() => parseBackendEnv({
        ...validEnv,
        BILLING_REVENUECAT_ENABLED: 'true',
        REVENUECAT_V2_SECRET_API_KEY: 'sk_revenuecat_server_key',
        REVENUECAT_PROJECT_ID: 'proj_revenuecat',
        REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
        [name]: undefined,
      })).toThrow(name);
    },
  );

  it('rejects public SDK keys and weak or repeated webhook secrets', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      REVENUECAT_V2_SECRET_API_KEY: 'goog_public_sdk_key',
    })).toThrow('REVENUECAT_V2_SECRET_API_KEY');
    expect(() => parseBackendEnv({
      ...validEnv,
      REVENUECAT_WEBHOOK_SECRET: 'too-short',
    })).toThrow('REVENUECAT_WEBHOOK_SECRET');
    expect(() => parseBackendEnv({
      ...validEnv,
      REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
      REVENUECAT_WEBHOOK_PREVIOUS_SECRET: 'w'.repeat(32),
    })).toThrow('REVENUECAT_WEBHOOK_PREVIOUS_SECRET');
    expect(() => parseBackendEnv({
      ...validEnv,
      REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNING_SECRET: 'w'.repeat(32),
    })).toThrow('REVENUECAT_WEBHOOK_SIGNING_SECRET');
    expect(() => parseBackendEnv({
      ...validEnv,
      REVENUECAT_WEBHOOK_PREVIOUS_SECRET: 'p'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNING_SECRET: 'p'.repeat(32),
    })).toThrow('REVENUECAT_WEBHOOK_SIGNING_SECRET');
  });

  it('treats blank optional RevenueCat secrets as absent while disabled', () => {
    expect(parseBackendEnv({
      ...validEnv,
      REVENUECAT_V2_SECRET_API_KEY: '',
      REVENUECAT_PROJECT_ID: '',
      REVENUECAT_WEBHOOK_SECRET: ' ',
      REVENUECAT_WEBHOOK_PREVIOUS_SECRET: '',
      REVENUECAT_WEBHOOK_SIGNING_SECRET: '',
    })).toMatchObject({
      BILLING_REVENUECAT_ENABLED: false,
      REVENUECAT_V2_SECRET_API_KEY: undefined,
      REVENUECAT_PROJECT_ID: undefined,
      REVENUECAT_WEBHOOK_SECRET: undefined,
    });
  });

  it('requires a signing secret for observe or enforce and enforcement in production', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'observe',
    })).toThrow('REVENUECAT_WEBHOOK_SIGNING_SECRET');
    expect(() => parseBackendEnv({
      ...validEnv,
      REVENUECAT_WEBHOOK_SIGNING_SECRET: 's'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'observe',
    })).toThrow('REVENUECAT_WEBHOOK_SIGNATURE_OBSERVE_UNTIL');
    expect(() => parseBackendEnv({
      ...validEnv,
      REVENUECAT_WEBHOOK_SIGNING_SECRET: 's'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'observe',
      REVENUECAT_WEBHOOK_SIGNATURE_OBSERVE_UNTIL: new Date(Date.now() + 25 * 60 * 60_000).toISOString(),
    })).toThrow('REVENUECAT_WEBHOOK_SIGNATURE_OBSERVE_UNTIL');
    expect(parseBackendEnv({
      ...validEnv,
      REVENUECAT_WEBHOOK_SIGNING_SECRET: 's'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'observe',
      REVENUECAT_WEBHOOK_SIGNATURE_OBSERVE_UNTIL: new Date(Date.now() + 60 * 60_000).toISOString(),
    })).toMatchObject({ REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'observe' });
    expect(parseBackendEnv({
      ...validEnv,
      REVENUECAT_WEBHOOK_SIGNING_SECRET: 's'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'observe',
      REVENUECAT_WEBHOOK_SIGNATURE_OBSERVE_UNTIL: new Date(Date.now() - 60_000).toISOString(),
    })).toMatchObject({ REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'observe' });
    expect(() => parseBackendEnv({
      ...productionEnv,
      BILLING_REVENUECAT_ENABLED: 'true',
      REVENUECAT_V2_SECRET_API_KEY: 'sk_revenuecat_server_key',
      REVENUECAT_PROJECT_ID: 'proj_revenuecat',
      REVENUECAT_WEBHOOK_SECRET: 'w'.repeat(32),
      REVENUECAT_WEBHOOK_SIGNATURE_MODE: 'disabled',
    })).toThrow('REVENUECAT_WEBHOOK_SIGNATURE_MODE');
  });

  it('parses independent generation and destructive rate limits', () => {
    expect(parseBackendEnv({
      ...validEnv,
      JORNADA_GENERATION_RATE_LIMIT: '45',
      JORNADA_GENERATION_RATE_WINDOW_MINUTES: '12',
      PLAYOFF_GENERATION_RATE_LIMIT: '18',
      PLAYOFF_GENERATION_RATE_WINDOW_MINUTES: '20',
      DESTRUCTIVE_OPERATION_RATE_LIMIT: '25',
      DESTRUCTIVE_OPERATION_RATE_WINDOW_MINUTES: '90',
    })).toMatchObject({
      JORNADA_GENERATION_RATE_LIMIT: 45,
      JORNADA_GENERATION_RATE_WINDOW_MINUTES: 12,
      PLAYOFF_GENERATION_RATE_LIMIT: 18,
      PLAYOFF_GENERATION_RATE_WINDOW_MINUTES: 20,
      DESTRUCTIVE_OPERATION_RATE_LIMIT: 25,
      DESTRUCTIVE_OPERATION_RATE_WINDOW_MINUTES: 90,
    });
  });

  it('parses an independent waitlist rate limit and window', () => {
    expect(parseBackendEnv({
      ...validEnv,
      WAITLIST_RATE_LIMIT: '8',
      WAITLIST_RATE_WINDOW_MINUTES: '120',
    })).toMatchObject({
      WAITLIST_RATE_LIMIT: 8,
      WAITLIST_RATE_WINDOW_MINUTES: 120,
    });
  });

  it.each([
    'DEV_DATABASE_URL', 'DB_TARGET', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_URL', 'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET', 'ONESIGNAL_APP_ID', 'ONESIGNAL_REST_API_KEY',
    'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'REDIS_URL',
  ])('requires %s', (name) => {
    expect(() => parseBackendEnv({ ...validEnv, [name]: undefined })).toThrow(name);
  });

  it.each(['0', '65536', 'not-a-port'])('rejects invalid PORT %s', (port) => {
    expect(() => parseBackendEnv({ ...validEnv, PORT: port })).toThrow('PORT');
  });

  it('rejects non-PostgreSQL database URLs', () => {
    expect(() => parseBackendEnv({ ...validEnv, DEV_DATABASE_URL: 'https://db.example.com' })).toThrow('DEV_DATABASE_URL');
  });

  it('rejects non-Redis URLs', () => {
    expect(() => parseBackendEnv({ ...validEnv, REDIS_URL: 'https://redis.example.com' })).toThrow('REDIS_URL');
  });

  it('never falls back to DATABASE_URL in local development', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      DEV_DATABASE_URL: undefined,
      DATABASE_URL: 'postgresql://user:password@production-db.example.com:5432/app',
    })).toThrow('DEV_DATABASE_URL');
  });

  it('requires the database target to match the application environment', () => {
    expect(() => parseBackendEnv({ ...validEnv, DB_TARGET: 'production' })).toThrow('DB_TARGET');
    expect(() => parseBackendEnv({ ...previewEnv, DB_TARGET: 'production' })).toThrow('DB_TARGET');
  });

  it('allows ngrok in local and preview environments', () => {
    expect(parseBackendEnv({ ...validEnv, BETTER_AUTH_URL: 'https://demo.ngrok-free.app' }).APP_ENV).toBe('local');
    expect(parseBackendEnv({ ...previewEnv, BETTER_AUTH_URL: 'https://demo.ngrok-free.app' }).APP_ENV).toBe('preview');
  });

  it('allows console OTP only locally', () => {
    expect(() => parseBackendEnv({ ...previewEnv, PHONE_OTP_MODE: 'console' })).toThrow('PHONE_OTP_MODE');
    expect(() => parseBackendEnv({ ...productionEnv, PHONE_OTP_MODE: 'console' })).toThrow('PHONE_OTP_MODE');
  });

  it('allows twilio OTP outside local when the twilio vars are set', () => {
    const withTwilio = {
      ...previewEnv,
      PHONE_OTP_MODE: 'twilio',
      TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
      TWILIO_AUTH_TOKEN: 'twilio-auth-token',
      TWILIO_PHONE_NUMBER: '+15551234567',
    };
    expect(parseBackendEnv(withTwilio).PHONE_OTP_MODE).toBe('twilio');
    expect(() => parseBackendEnv({ ...validEnv, PHONE_OTP_MODE: 'twilio' })).toThrow('TWILIO_ACCOUNT_SID');
    expect(() => parseBackendEnv({
      ...withTwilio,
      TWILIO_ACCOUNT_SID: undefined,
    })).toThrow('TWILIO_ACCOUNT_SID');
    expect(() => parseBackendEnv({
      ...withTwilio,
      TWILIO_AUTH_TOKEN: undefined,
    })).toThrow('TWILIO_AUTH_TOKEN');
    expect(() => parseBackendEnv({
      ...withTwilio,
      TWILIO_PHONE_NUMBER: undefined,
    })).toThrow('TWILIO_PHONE_NUMBER');
  });

  it('rejects an invalid twilio phone number', () => {
    expect(() => parseBackendEnv({
      ...validEnv,
      PHONE_OTP_MODE: 'twilio',
      TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
      TWILIO_AUTH_TOKEN: 'twilio-auth-token',
      TWILIO_PHONE_NUMBER: '15551234567',
    })).toThrow('TWILIO_PHONE_NUMBER');
  });

  it.each([
    'http://api.example.com', 'https://localhost:3000', 'https://127.0.0.1',
    'https://10.0.0.1', 'https://172.16.0.1', 'https://192.168.1.1',
    'https://demo.ngrok-free.app', 'https://demo.ngrok.io',
  ])('rejects unstable production auth URL %s', (url) => {
    expect(() => parseBackendEnv({ ...productionEnv, BETTER_AUTH_URL: url })).toThrow('BETTER_AUTH_URL');
  });

  it('accepts a stable public production auth URL', () => {
    const parsed = parseBackendEnv(productionEnv);
    expect(parsed.APP_ENV).toBe('production');
  });

  it('parses an explicit CORS allowlist', () => {
    const parsed = parseBackendEnv({ ...validEnv, CORS_ALLOWED_ORIGINS: 'https://app.example.com, http://localhost:8081' });
    expect(getCorsAllowedOrigins(parsed)).toEqual(['https://app.example.com', 'http://localhost:8081']);
  });

  it.each(['*', 'not-an-origin'])('rejects invalid CORS origin %s', (origin) => {
    expect(() => parseBackendEnv({ ...validEnv, CORS_ALLOWED_ORIGINS: origin })).toThrow('CORS_ALLOWED_ORIGINS');
  });

  it('requires HTTPS CORS origins in production', () => {
    expect(() => parseBackendEnv({
      ...productionEnv,
      CORS_ALLOWED_ORIGINS: 'http://app.example.com',
    })).toThrow('CORS_ALLOWED_ORIGINS');
  });

  it('validates body limits and HTTP timeout ordering', () => {
    expect(() => parseBackendEnv({ ...validEnv, JSON_BODY_LIMIT: 'unlimited' })).toThrow('JSON_BODY_LIMIT');
    expect(() => parseBackendEnv({ ...validEnv, HTTP_HEADERS_TIMEOUT_MS: '4000', HTTP_KEEP_ALIVE_TIMEOUT_MS: '5000' })).toThrow('HTTP_HEADERS_TIMEOUT_MS');
  });

  it('does not echo rejected values', () => {
    const secretValue = 'short-sensitive-value';
    try {
      parseBackendEnv({ ...validEnv, BETTER_AUTH_SECRET: secretValue });
      throw new Error('expected parsing to fail');
    } catch (error) {
      expect((error as Error).message).not.toContain(secretValue);
    }
  });
});
