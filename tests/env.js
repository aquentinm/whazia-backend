process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgresql://postgres@localhost:5433/whazia_test?host=/tmp';
process.env.JWT_SECRET = 'test_secret_test_secret_test_secret_123';
process.env.ENCRYPTION_KEY = 'a'.repeat(64);
process.env.META_APP_SECRET = 'meta_app_secret';
process.env.META_WEBHOOK_VERIFY_TOKEN = 'verify_me';
process.env.ADMIN_TOKEN = 'admin_token_de_test_0123456789';
