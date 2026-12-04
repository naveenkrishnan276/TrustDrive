import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.factory';

interface Operation {
  operationId: string;
  tags?: string[];
  security?: unknown[];
  description?: string;
  requestBody?: { content: { 'application/json': { schema: { properties?: Record<string, unknown>; required?: string[] } } } };
  parameters?: { name: string; in: string }[];
}

describe('API docs (Swagger UI at /docs)', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  beforeAll(async () => {
    const previous = process.env.API_DOCS_ENABLED;
    process.env.API_DOCS_ENABLED = 'true'; // off by default outside development
    try {
      app = await createApp({ logger: false });
    } finally {
      if (previous === undefined) delete process.env.API_DOCS_ENABLED;
      else process.env.API_DOCS_ENABLED = previous;
    }
    await app.listen(0, '127.0.0.1');
    http = request(app.getHttpServer());
  });
  afterAll(async () => {
    await app.close();
  });

  it('describes routes with request bodies, queries and access rules taken from the contracts', async () => {
    const res = await http.get('/docs-json').expect(200);
    const paths = res.body.paths as Record<string, Record<string, Operation>>;

    const otp = paths['/v1/auth/otp/request']!.post!;
    expect(otp.tags).toEqual(['Auth']);
    expect(otp.security).toEqual([]);
    expect(otp.description).toContain('Public');
    const otpBody = otp.requestBody!.content['application/json'].schema;
    expect(Object.keys(otpBody.properties!)).toEqual(expect.arrayContaining(['phone', 'purpose']));
    expect(otpBody.required).toContain('phone');

    const valuation = paths['/v1/ops/cases/{id}/valuations']!.post!;
    expect(valuation.description).toContain('valuation.manage');
    expect(valuation.security).not.toEqual([]);
    expect(valuation.requestBody).toBeDefined();
    expect(valuation.parameters).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'id', in: 'path' })]));

    const ops = Object.values(paths).flatMap((p) => Object.values(p));
    expect(ops.some((op) => op.parameters?.some((p) => p.in === 'query'))).toBe(true);
    // Health and metrics stay outside /v1.
    expect(paths['/healthz']).toBeDefined();
  });

  it('serves Swagger UI with a CSP that lets its own scripts run, without loosening the API', async () => {
    const page = await http.get('/docs/').expect(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
    expect(page.headers['content-security-policy']).not.toContain('sandbox');
    // Every script is a file (no inline scripts the CSP would block).
    const scripts = page.text.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toMatch(/\bsrc=/);

    const health = await http.get('/healthz').expect(200);
    expect(health.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'; sandbox");
  });
});
