import type { INestApplication } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { ModulesContainer } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import type { OperationObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import type { NextFunction, Request, Response } from 'express';
import type { ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { SESSION_COOKIE } from '../identity/session.service';
import { IS_PUBLIC, REQUIRED_PERMISSION } from '../common/request-context';
import { ZodPipe } from '../common/zod.pipe';

export const API_DOCS_PATH = 'docs';

type JsonSchema = Record<string, unknown> & { properties?: Record<string, unknown>; required?: string[] };

interface RouteInfo {
  tag: string;
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  isPublic: boolean;
  permission?: string;
}

// zodToJsonSchema's generic signature is too deep for TypeScript over arbitrary schemas: call it untyped.
const convert = zodToJsonSchema as unknown as (schema: ZodTypeAny, options: { target: 'openApi3'; $refStrategy: 'none' }) => JsonSchema;

const toJsonSchema = (schema: ZodTypeAny): JsonSchema => {
  const json = convert(schema, { target: 'openApi3', $refStrategy: 'none' });
  delete json.$schema;
  return json;
};

/**
 * What Swagger cannot see on its own: request bodies and queries are validated by `zp(schema)` pipes
 * (contracts), not DTO classes. Reads those pipes, plus the auth metadata, for every controller method,
 * keyed by Swagger's default operationId (`Controller_method`).
 */
function collectRoutes(app: INestApplication): Map<string, RouteInfo> {
  const routes = new Map<string, RouteInfo>();
  for (const mod of app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      const controller = wrapper.metatype as (new (...args: never[]) => unknown) | null;
      if (!controller?.prototype) continue;
      const tag = controller.name.replace(/Controller$/, '');
      const classPublic = Reflect.getMetadata(IS_PUBLIC, controller) === true;
      const classPermission = Reflect.getMetadata(REQUIRED_PERMISSION, controller) as string | undefined;
      for (const method of Object.getOwnPropertyNames(controller.prototype)) {
        if (method === 'constructor') continue;
        const handler = (controller.prototype as Record<string, unknown>)[method];
        if (typeof handler !== 'function') continue;
        const info: RouteInfo = {
          tag,
          isPublic: Reflect.getMetadata(IS_PUBLIC, handler) === true || classPublic,
          permission: (Reflect.getMetadata(REQUIRED_PERMISSION, handler) as string | undefined) ?? classPermission,
        };
        const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, method) ?? {}) as Record<string, { pipes?: unknown[] }>;
        for (const [key, arg] of Object.entries(args)) {
          const paramType = Number(key.split(':')[0]);
          const pipe = arg.pipes?.find((p): p is ZodPipe<ZodTypeAny> => p instanceof ZodPipe);
          if (!pipe) continue;
          if (paramType === RouteParamtypes.BODY) info.body = pipe.schema;
          if (paramType === RouteParamtypes.QUERY) info.query = pipe.schema;
        }
        routes.set(`${controller.name}_${method}`, info);
      }
    }
  }
  return routes;
}

export function buildApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Trust Drive API')
    .setDescription(
      'Sign in with `POST /v1/auth/otp/request`, then `POST /v1/auth/otp/verify` (in development the OTP is echoed ' +
        'in the first response). With `"client": "web"` the session cookie is set and sent automatically from this ' +
        'page; with `"client": "mobile"` the response carries a token to paste under **Authorize**. Staff accounts ' +
        'must also complete MFA (`/v1/auth/mfa/...`) before other routes accept them.',
    )
    .setVersion('v1')
    .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'Session token' }, 'session-token')
    .addCookieAuth(SESSION_COOKIE, { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE }, 'session-cookie')
    .build();
  const doc = SwaggerModule.createDocument(app, config);
  const routes = collectRoutes(app);

  for (const pathItem of Object.values(doc.paths)) {
    for (const value of Object.values(pathItem) as unknown[]) {
      if (!value || typeof value !== 'object' || !('operationId' in value)) continue;
      const op = value as OperationObject;
      const route = routes.get(String(op.operationId));
      if (!route) continue;
      op.tags = [route.tag];
      op.security = route.isPublic ? [] : [{ 'session-cookie': [] }, { 'session-token': [] }];
      const access = route.isPublic ? 'Public.' : route.permission ? `Requires permission \`${route.permission}\`.` : 'Requires a signed-in session.';
      op.description = [access, op.description].filter(Boolean).join('\n\n');
      if (route.body) {
        op.requestBody = { required: true, content: { 'application/json': { schema: toJsonSchema(route.body) as never } } };
      }
      if (route.query) {
        const json = toJsonSchema(route.query);
        const required = new Set(json.required ?? []);
        op.parameters = [
          ...(op.parameters ?? []).filter((p) => !('in' in p) || p.in !== 'query'),
          ...Object.entries(json.properties ?? {}).map(([name, schema]) => ({
            name,
            in: 'query' as const,
            required: required.has(name),
            schema: schema as never,
          })),
        ];
      }
    }
  }
  return doc;
}

/**
 * Serves Swagger UI at /docs and the OpenAPI JSON at /docs-json. Must run after createApp's middleware:
 * it relaxes the API's script-free Content-Security-Policy for the docs pages only.
 */
export function setupApiDocs(app: INestApplication): void {
  app.use(`/${API_DOCS_PATH}`, (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    );
    next();
  });
  SwaggerModule.setup(API_DOCS_PATH, app, () => buildApiDocument(app), {
    jsonDocumentUrl: `${API_DOCS_PATH}-json`,
    customSiteTitle: 'Trust Drive API',
    swaggerOptions: { persistAuthorization: true, withCredentials: true, docExpansion: 'none', tagsSorter: 'alpha', operationsSorter: 'alpha' },
  });
}
