import path from 'node:path';
import type { Context } from 'hono';
import type { CoverageMapData } from 'oxc-instrument-traffic';
import { defaultRuntime } from 'oxc-instrument-traffic';
import { Controller } from '@/common';
import {
  type BlockCoverage,
  formatCoverProfile,
  getBlockCoverage,
  getLineCoverage,
  mergeCoverageMaps,
} from '@/common/utils/coverage-profile';

type FileSummary = {
  file: string;
  lines: { hit: number; total: number };
  statements: { hit: number; total: number };
  functions: { hit: number; total: number };
  branches: { hit: number; total: number };
};

type FileLineCoverage = {
  lines: Record<number, number>;
  blocks: BlockCoverage[];
};

function displayPath(filePath: string, cwd: string): string {
  const rel = path.relative(cwd, filePath);
  const out =
    rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : filePath;
  return out.split(path.sep).join('/');
}

function summarizeCoverageMap(
  covMap: CoverageMapData,
  cwd: string,
): FileSummary[] {
  const rows: FileSummary[] = [];
  for (const [filePath, data] of Object.entries(covMap)) {
    const lineVals = Object.values(getLineCoverage(data));
    const sVals = Object.values(data.s);
    const fVals = Object.values(data.f);
    const bVals = Object.values(data.b).flat();

    const lHit = lineVals.filter((n) => n > 0).length;
    const sHit = sVals.filter((n) => n > 0).length;
    const fHit = fVals.filter((n) => n > 0).length;
    const bHit = bVals.filter((n) => n > 0).length;

    if (lHit === 0 && sHit === 0 && fHit === 0 && bHit === 0) continue;

    rows.push({
      file: displayPath(filePath, cwd),
      lines: { hit: lHit, total: lineVals.length },
      statements: { hit: sHit, total: sVals.length },
      functions: { hit: fHit, total: fVals.length },
      branches: { hit: bHit, total: bVals.length },
    });
  }
  return rows.sort((a, b) => a.file.localeCompare(b.file));
}

function buildLineCoverageView(
  covMap: CoverageMapData,
  cwd: string,
): Record<string, FileLineCoverage> {
  const result: Record<string, FileLineCoverage> = {};
  for (const [filePath, data] of Object.entries(covMap).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    result[displayPath(filePath, cwd)] = {
      lines: getLineCoverage(data),
      blocks: getBlockCoverage(data),
    };
  }
  return result;
}

export class CoverageController extends Controller {
  constructor() {
    super('/__traffic_coverage__');
  }

  init() {
    this.app.get('/', this.getCoverage());
    this.app.delete('/', this.resetCoverage());
    this.app.all('/reset', this.resetCoverage());
    this.app.get('/profile', this.getProfile());
    this.app.get('/lines', this.getLines());
    return this.app;
  }

  private color(ctx: Context): string | undefined {
    return ctx.req.query('color') || undefined;
  }

  private wantSummary(ctx: Context): boolean {
    const summary = ctx.req.query('summary');
    return summary === '1' || summary === 'true';
  }

  private getCoverage() {
    return (ctx: Context) => {
      const format = ctx.req.query('format')?.toLowerCase();
      if (format === 'lines') return this.linesResponse(ctx);
      if (format === 'goc' || format === 'profile')
        return this.profileResponse(ctx);

      const cwd = process.cwd();
      const color = this.color(ctx);

      if (color) {
        const cov = defaultRuntime.getCoverage(color);
        if (this.wantSummary(ctx)) {
          return ctx.json({
            globalVar: defaultRuntime.getGlobalVar(),
            color,
            files: summarizeCoverageMap(cov, cwd),
          });
        }
        return ctx.json(cov);
      }

      const all = defaultRuntime.getAllCoverage();
      if (this.wantSummary(ctx)) {
        const byColor: Record<string, FileSummary[]> = {};
        for (const [c, map] of Object.entries(all)) {
          byColor[c] = summarizeCoverageMap(map, cwd);
        }
        return ctx.json({
          globalVar: defaultRuntime.getGlobalVar(),
          colors: Object.keys(all).sort(),
          summary: byColor,
        });
      }

      return ctx.json(all);
    };
  }

  private profileResponse(ctx: Context) {
    const color = this.color(ctx);
    const mode = ctx.req.query('mode') === 'set' ? 'set' : 'count';
    let covMap: CoverageMapData;

    if (color) {
      covMap = defaultRuntime.getCoverage(color);
    } else {
      const all = Object.values(defaultRuntime.getAllCoverage());
      covMap =
        all.length > 0 ? mergeCoverageMaps(all) : defaultRuntime.getCoverage();
    }

    return ctx.text(formatCoverProfile(covMap, { cwd: process.cwd(), mode }));
  }

  private getProfile() {
    return (ctx: Context) => this.profileResponse(ctx);
  }

  private linesResponse(ctx: Context) {
    const cwd = process.cwd();
    const color = this.color(ctx);

    if (color) {
      return ctx.json(
        buildLineCoverageView(defaultRuntime.getCoverage(color), cwd),
      );
    }

    const byColor: Record<string, Record<string, FileLineCoverage>> = {};
    for (const [c, map] of Object.entries(defaultRuntime.getAllCoverage())) {
      byColor[c] = buildLineCoverageView(map, cwd);
    }
    return ctx.json(byColor);
  }

  private getLines() {
    return (ctx: Context) => this.linesResponse(ctx);
  }

  private resetCoverage() {
    return (ctx: Context) => {
      const color = this.color(ctx);
      defaultRuntime.resetCoverage(color);
      return ctx.json({
        ok: true,
        reset: color ?? 'all',
        colors: defaultRuntime.getColors(),
      });
    };
  }
}
