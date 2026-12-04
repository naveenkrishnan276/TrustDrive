import 'reflect-metadata';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import express from 'express';
import { AppModule } from './app.module';
import { setupApiDocs } from './platform/api-docs';
import { AccessLogMiddleware, createLogger, rateLimitMiddleware, RateLimiter } from './platform/observability';
import { readConfig } from './config/env';

/** Builds the HTTP app with all cross-cutting configuration. Shared by main.ts and the tests. */
export async function createApp(options: { logger?: false } = {}): Promise<INestApplication> {
  const cfg = readConfig();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: options.logger === false ? false : createLogger(cfg.LOG_FORMAT ?? 'pretty'),
    bodyParser: false,
  });
  app.set('trust proxy', 1); // behind Cloudflare / a load balancer: req.ip is the client
  app.disable('x-powered-by');
  app.use(cookieParser());
  const accessLog = new AccessLogMiddleware(options.logger === false ? { log() {}, error() {}, warn() {} } : createLogger(cfg.LOG_FORMAT ?? 'pretty'));
  app.use(accessLog.use.bind(accessLog));
  app.use('/v1', rateLimitMiddleware(new RateLimiter(cfg.RATE_LIMIT_PER_MINUTE)));
  // Local dev storage receives raw file bytes; everything else is JSON (1 MB cap).
  app.use('/v1/dev-storage', express.raw({ type: () => true, limit: '210mb' }));
  // Payment webhooks are verified against the exact bytes received, so keep them raw.
  app.use('/v1/webhooks', express.raw({ type: () => true, limit: '1mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use((_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // The API serves JSON (and signed file downloads): nothing may frame it or run scripts from it.
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (cfg.isProduction) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
  app.enableCors({ origin: cfg.WEB_ORIGIN, credentials: true });
  if (cfg.apiDocsEnabled) setupApiDocs(app);
  app.setGlobalPrefix('v1', {
    exclude: [
      { path: 'healthz', method: RequestMethod.GET },
      { path: 'readyz', method: RequestMethod.GET },
      { path: 'metrics', method: RequestMethod.GET },
    ],
  });
  // Keep idle connections open longer than the reverse proxy in front (Next.js rewrites, load
  // balancers): Node's 5 s default lets the server close a socket the proxy is about to reuse,
  // which surfaces as an intermittent 500 "socket hang up" (ECONNRESET).
  const server = app.getHttpServer() as import('node:http').Server;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  app.enableShutdownHooks();
  return app;
}
