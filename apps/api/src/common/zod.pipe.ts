import { PipeTransform } from '@nestjs/common';
import type { ZodTypeAny, z } from 'zod';

/** Validates and parses a body/query with a contracts schema. Unknown fields are rejected by .strict() schemas. */
export class ZodPipe<T extends ZodTypeAny> implements PipeTransform<unknown, z.infer<T>> {
  /** Public so the API docs (platform/api-docs.ts) can describe the request from the same schema. */
  constructor(readonly schema: T) {}
  transform(value: unknown): z.infer<T> {
    return this.schema.parse(value ?? {});
  }
}

export const zp = <T extends ZodTypeAny>(schema: T) => new ZodPipe(schema);
