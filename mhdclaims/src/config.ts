import { z } from 'zod';

// Process-level settings come from the environment. Board-specific mapping
// (column ids, status labels) lives in config/board.json — see board-config.ts.
const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  // Public origin used in every link we send, e.g. https://homedeliveryclaims.com
  PUBLIC_BASE_URL: z.url(),
  DATA_DIR: z.string().default('./data'),
  BOARD_CONFIG_PATH: z.string().default('./config/board.json'),

  // 32+ random bytes, base64/hex. Derives portal link tokens, CSRF tokens and
  // signs cookies. Rotating it invalidates every portal link and device.
  APP_SECRET: z.string().min(32),

  // Secret path segment for inbound webhooks: /webhooks/monday/<secret>.
  WEBHOOK_SECRET: z.string().min(16),

  MONDAY_API_TOKEN: z.string().min(1),
  MONDAY_API_VERSION: z.string().default('2026-10'),
  // Monday user id of the integration account. Updates it authors are ignored
  // so our own posts never echo back to the claimant.
  MONDAY_INTEGRATION_USER_ID: z.string().min(1),
  // Optional signing secret used to verify Monday webhook JWTs. Only webhooks
  // created with an app (OAuth) token are signed; with a personal token the
  // secret URL path is the only check.
  MONDAY_SIGNING_SECRET: z.string().optional(),

  HIGHLEVEL_API_TOKEN: z.string().min(1),
  HIGHLEVEL_LOCATION_ID: z.string().min(1),
  HIGHLEVEL_API_VERSION: z.string().default('2021-07-28'),
  HIGHLEVEL_EMAIL_FROM: z.string().min(1),
  HIGHLEVEL_EMAIL_FROM_NAME: z.string().default('Home Delivery Claims'),
  // Documents & Contracts template id for the settlement, and the HighLevel user
  // the document is sent as.
  HIGHLEVEL_SETTLEMENT_TEMPLATE_ID: z.string().min(1),
  HIGHLEVEL_USER_ID: z.string().min(1),
  // Ed25519 public key (SPKI PEM or base64 DER) for x-ghl-signature on marketplace
  // webhooks. Workflow Webhook actions are unsigned and rely on the secret path.
  HIGHLEVEL_WEBHOOK_PUBLIC_KEY: z.string().default('MCowBQYDK2VwAyEAi2HR1srL4o18O8BRa7gVJY7G7bupbN3H9AwJrHCDiOg='),
  // Off until A2P 10DLC registration clears; email still goes out.
  SMS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  ADMIN_USER: z.string().default('admin'),
  // scrypt hash produced by `npm run hash-password`, format scrypt$<salt>$<hash>
  ADMIN_PASSWORD_HASH: z.string().min(1),

  // Max bytes per claimant upload.
  MAX_UPLOAD_BYTES: z.coerce.number().int().default(25 * 1024 * 1024),

  // Claims the team opens on the board (columns.source configured, and the item
  // didn't come from the claim form) get an invitation email this many minutes
  // after the item is created, so the team can finish filling it in first
  // (the retailer's claim number, the client, No contact).
  INVITE_DELAY_MINUTES: z.coerce.number().min(0).default(10),
  // A claim left on "More info needed" with no reply gets a reminder after this
  // many days, and is closed at the end of the day (New York time) this many
  // days after the reminder. NO_RESPONSE_REMINDER_DAYS=0 turns the reminder and
  // the closing off, including for reminders and closes already queued;
  // NO_RESPONSE_CLOSE_DAYS=0 keeps the reminder but never closes the claim (the
  // reminder then gives no closing date). Decimals are allowed, for trying it out.
  NO_RESPONSE_REMINDER_DAYS: z.coerce.number().min(0).default(7),
  NO_RESPONSE_CLOSE_DAYS: z.coerce.number().min(0).default(7),
  // The claimant accepts the terms (and chooses texts) the first time they open
  // the claim page, before anything else on it.
  REQUIRE_TERMS_ACCEPTANCE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  LOG_LEVEL: z.string().default('info'),
  // Background work: the job queue, the settlement re-check and retention. Set
  // to false only to try a restored backup on a scratch server (docs/SETUP.md
  // section 12), so the copy doesn't run its queued jobs against the live board.
  WORKER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // The test site (docs/GO-LIVE.md, "The test site"): HighLevel is replaced by
  // a stand-in (adapters/highlevel/demo.ts) that sends nothing and keeps every
  // email, text and settlement document for the claim page and /admin to show.
  // Never on the live domain (checked below).
  DEMO_MODE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type AppConfig = z.infer<typeof EnvSchema>;

// The live site's hosts. Demo mode refuses to start on them, so the test site's
// settings can't go live by mistake.
export const LIVE_HOSTS: readonly string[] = ['homedeliveryclaims.com', 'www.homedeliveryclaims.com'];

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
};

// In demo mode nothing talks to HighLevel, so its settings may be left empty
// (or hold placeholders) until the account is connected.
const DemoEnvSchema = EnvSchema.extend({
  HIGHLEVEL_API_TOKEN: z.string().default(''),
  HIGHLEVEL_LOCATION_ID: z.string().default(''),
  HIGHLEVEL_EMAIL_FROM: z.string().default(''),
  HIGHLEVEL_SETTLEMENT_TEMPLATE_ID: z.string().default(''),
  HIGHLEVEL_USER_ID: z.string().default(''),
}).superRefine((c, ctx) => {
  if (LIVE_HOSTS.includes(hostOf(c.PUBLIC_BASE_URL))) {
    ctx.addIssue({
      code: 'custom',
      path: ['DEMO_MODE'],
      message: `DEMO_MODE=true is for the test site only, and PUBLIC_BASE_URL is the live site (${c.PUBLIC_BASE_URL}). Set DEMO_MODE=false for the live site, or PUBLIC_BASE_URL=https://demo.homedeliveryclaims.com for the test site.`,
    });
  }
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // Any other value of DEMO_MODE is rejected by EnvSchema with the rest.
  const parsed = (env.DEMO_MODE === 'true' ? DemoEnvSchema : EnvSchema).safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}

// Config with safe values for tests and local development with fake adapters.
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    NODE_ENV: 'test',
    PORT: 0,
    HOST: '127.0.0.1',
    PUBLIC_BASE_URL: 'https://claims.test',
    DATA_DIR: ':memory:',
    BOARD_CONFIG_PATH: './config/board.example.json',
    APP_SECRET: 'test-secret-test-secret-test-secret-0123456789',
    WEBHOOK_SECRET: 'webhook-secret-123456',
    MONDAY_API_TOKEN: 'fake',
    MONDAY_API_VERSION: '2026-10',
    MONDAY_INTEGRATION_USER_ID: '999',
    MONDAY_SIGNING_SECRET: undefined,
    HIGHLEVEL_API_TOKEN: 'fake',
    HIGHLEVEL_LOCATION_ID: 'loc_test',
    HIGHLEVEL_API_VERSION: '2021-07-28',
    HIGHLEVEL_EMAIL_FROM: 'claims@claims.test',
    HIGHLEVEL_EMAIL_FROM_NAME: 'Home Delivery Claims',
    HIGHLEVEL_SETTLEMENT_TEMPLATE_ID: 'tmpl_settlement',
    HIGHLEVEL_USER_ID: 'user_hl',
    HIGHLEVEL_WEBHOOK_PUBLIC_KEY: 'MCowBQYDK2VwAyEAi2HR1srL4o18O8BRa7gVJY7G7bupbN3H9AwJrHCDiOg=',
    SMS_ENABLED: true,
    ADMIN_USER: 'admin',
    ADMIN_PASSWORD_HASH: 'scrypt$unset$unset',
    MAX_UPLOAD_BYTES: 25 * 1024 * 1024,
    INVITE_DELAY_MINUTES: 10,
    NO_RESPONSE_REMINDER_DAYS: 7,
    NO_RESPONSE_CLOSE_DAYS: 7,
    // Off here (on in production), so tests that aren't about the terms page go
    // straight to the claim page; the terms tests turn it on.
    REQUIRE_TERMS_ACCEPTANCE: false,
    LOG_LEVEL: 'silent',
    WORKER_ENABLED: true,
    DEMO_MODE: false,
    ...overrides,
  };
}
