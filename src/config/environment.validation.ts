import Joi from 'joi';

export const environmentValidationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  PORT: Joi.number().integer().min(1).max(65535).default(3000),
  CORS_ORIGINS: Joi.string().default('http://localhost:3001'),
  SWAGGER_ENABLED: Joi.boolean().truthy('true').falsy('false').default(true),

  DATABASE_URL: Joi.string().allow('').optional(),
  DATABASE_MIGRATION_URL: Joi.string().allow('').optional(),
  DATABASE_HOST: Joi.string().allow('').default(''),
  DATABASE_PORT: Joi.number().integer().min(1).max(65535).default(5432),
  DATABASE_NAME: Joi.string().default('postgres'),
  DATABASE_USER: Joi.string().default('postgres'),
  DATABASE_PASSWORD: Joi.string().allow('').default(''),
  DATABASE_SSL: Joi.boolean().truthy('true').falsy('false').default(true),
  DATABASE_SSL_REJECT_UNAUTHORIZED: Joi.boolean().truthy('true').falsy('false').default(true),
  DATABASE_POOL_MAX: Joi.number().integer().min(1).max(100).default(10),

  JWT_ACCESS_SECRET: Joi.string().min(32).required(),
  JWT_ACCESS_TTL_SECONDS: Joi.number().integer().min(60).max(86400).default(900),
  REFRESH_SESSION_TTL_DAYS: Joi.number().integer().min(1).max(90).default(30),
  PASSWORD_RESET_TTL_MINUTES: Joi.number().integer().min(5).max(1440).default(30),
  AUTH_COOKIE_SECURE: Joi.boolean().truthy('true').falsy('false').default(false),
  AUTH_COOKIE_DOMAIN: Joi.string().allow('').default(''),
  GOOGLE_CLIENT_ID: Joi.string().allow('').default(''),

  APP_ID: Joi.string().valid('MOC_MARIA').default('MOC_MARIA'),
  CHAT_TENANT: Joi.string().valid('MOC_MARIA').default('MOC_MARIA'),
  QUEUE_SOURCE: Joi.string().valid('MOC_MARIA').default('MOC_MARIA'),
  CHAT_SERVICE_URL: Joi.string().uri().allow('').default(''),
  MOC_MARIA_CHAT_RELAY_KEY: Joi.string().allow('').min(32).default(''),
  WEB_PUSH_VAPID_PUBLIC_KEY: Joi.string().allow('').default(''),
  WEB_PUSH_VAPID_PRIVATE_KEY: Joi.string().allow('').default(''),
  WEB_PUSH_SUBJECT: Joi.string().allow('').default(''),
  QUEUE_SERVICE_URL: Joi.string().uri().allow('').default(''),
  MOC_MARIA_WHEEL_ENABLED: Joi.boolean().truthy('true').falsy('false').default(false),
  MOC_MARIA_WHEEL_RESULT_KEY: Joi.when('MOC_MARIA_WHEEL_ENABLED', {
    is: true,
    then: Joi.string()
      .pattern(/^[A-Za-z0-9_-]{43}$/)
      .required(),
    otherwise: Joi.string().allow('').optional(),
  }),
});
