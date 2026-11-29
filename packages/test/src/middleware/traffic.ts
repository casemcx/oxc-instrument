import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Context, Next } from 'hono';
import {
  configure,
  resetCoverage,
  runWithContext,
  type TrafficConfig,
} from 'oxc-instrument-traffic';

const COVERAGE_PREFIX = '/__traffic_coverage__';

export function initTraffic(cwd = process.cwd()): void {
  const configPath = path.join(cwd, 'traffic.config.json');
  if (!existsSync(configPath)) return;
  const config = JSON.parse(readFileSync(configPath, 'utf-8')) as TrafficConfig;
  configure(config);
  if (config.unmatched === 'ignore') {
    resetCoverage();
  }
}

function searchParamsToRecord(
  params: URLSearchParams,
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of params.entries()) {
    const existing = result[key];
    if (existing === undefined) {
      result[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      result[key] = [existing, value];
    }
  }
  return result;
}

export const traffic = (ctx: Context, next: Next) => {
  if (ctx.req.path.startsWith(COVERAGE_PREFIX)) {
    return next();
  }

  const url = new URL(ctx.req.url);
  return runWithContext(
    {
      headers: ctx.req.header(),
      query: searchParamsToRecord(url.searchParams),
      path: ctx.req.path,
    },
    () => next(),
  );
};
