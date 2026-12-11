require('dotenv').config({ quiet: true });
const { z } = require('zod');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  LOG_LEVEL: z.string().default('info'),
  CORS_ORIGIN: z.string().default('*'),

  // Page /privacy
  COMPANY_NAME: z.string().default('Whazia'),
  CONTACT_EMAIL: z.email().optional(),
  PRIVACY_UPDATED_AT: z.string().default('11 décembre 2026'),

  DATABASE_URL: z.string().min(1),
  DATABASE_SSL: z.stringbool().default(false),
  DB_POOL_MAX: z.coerce.number().default(10),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET doit faire au moins 32 caractères'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  // 32 octets en hex (64 caractères) : chiffre les tokens Meta en base
  ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY : 64 caractères hexadécimaux'),

  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-opus-5-5'),
  AGENT_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('low'),
  AGENT_HISTORY_LIMIT: z.coerce.number().default(30),

  META_APP_ID: z.string().regex(/^\d+$/).optional(),
  META_APP_SECRET: z.string().min(1),
  META_WEBHOOK_VERIFY_TOKEN: z.string().min(1),
  META_API_VERSION: z.string().default('v23.0'),
  META_GRAPH_URL: z.string().default('https://graph.facebook.com'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  // eslint-disable-next-line no-console
  console.error(`Configuration invalide :\n${issues}`);
  process.exit(1);
}

module.exports = parsed.data;
