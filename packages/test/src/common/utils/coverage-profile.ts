import path from 'node:path';
import type {
  BlockCounterRef,
  CoverageMapData,
  FileCoverageData,
  Range,
} from 'oxc-instrument-traffic';

export type BlockCoverage = { loc: Range; stmts: number; count: number };
export type CoverProfileMode = 'count' | 'set';
export type CoverProfileOptions = {
  mode?: CoverProfileMode;
  cwd?: string;
};

function readCounter(fileCov: FileCoverageData, ref: BlockCounterRef): number {
  if (ref.kind === 's') return fileCov.s[ref.id] ?? 0;
  if (ref.kind === 'f') return fileCov.f[ref.id] ?? 0;
  return fileCov.b[ref.id]?.[ref.branch] ?? 0;
}

export function getBlockCoverage(fileCov: FileCoverageData): BlockCoverage[] {
  const blocks: BlockCoverage[] = [];
  if (fileCov.blockMap) {
    for (const entry of Object.values(fileCov.blockMap)) {
      blocks.push({
        loc: entry.loc,
        stmts: entry.stmts,
        count: readCounter(fileCov, entry.counter),
      });
    }
  } else {
    for (const [id, loc] of Object.entries(fileCov.statementMap)) {
      blocks.push({
        loc,
        stmts: 1,
        count: fileCov.s[id] ?? 0,
      });
    }
  }

  return blocks.sort(
    (a, b) =>
      a.loc.start.line - b.loc.start.line ||
      a.loc.start.column - b.loc.start.column ||
      a.loc.end.line - b.loc.end.line ||
      a.loc.end.column - b.loc.end.column,
  );
}

export function getLineCoverage(
  fileCov: FileCoverageData,
): Record<number, number> {
  const lines: Record<number, number> = {};
  for (const block of getBlockCoverage(fileCov)) {
    for (let line = block.loc.start.line; line <= block.loc.end.line; line++) {
      const prev = lines[line];
      lines[line] =
        prev === undefined ? block.count : Math.max(prev, block.count);
    }
  }
  return lines;
}

function formatProfilePath(filePath: string, cwd?: string): string {
  let out = filePath;
  if (cwd) {
    const rel = path.relative(cwd, filePath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      out = rel;
    }
  }
  return out.split(path.sep).join('/');
}

export function formatCoverProfile(
  covMap: CoverageMapData,
  options: CoverProfileOptions = {},
): string {
  const mode = options.mode ?? 'count';
  const out: string[] = [`mode: ${mode}`];

  const entries = Object.entries(covMap).sort(([a], [b]) => a.localeCompare(b));
  for (const [filePath, fileCov] of entries) {
    const displayPath = formatProfilePath(filePath, options.cwd);
    for (const block of getBlockCoverage(fileCov)) {
      const sLine = block.loc.start.line;
      const sCol = block.loc.start.column + 1;
      const eLine = block.loc.end.line;
      const eCol = block.loc.end.column + 1;
      const count = mode === 'set' ? (block.count > 0 ? 1 : 0) : block.count;
      out.push(
        `${displayPath}:${sLine}.${sCol},${eLine}.${eCol} ${block.stmts} ${count}`,
      );
    }
  }

  return `${out.join('\n')}\n`;
}

export function mergeCoverageMaps(maps: CoverageMapData[]): CoverageMapData {
  const merged: CoverageMapData = {};
  for (const covMap of maps) {
    for (const [filePath, fileCov] of Object.entries(covMap)) {
      const target = merged[filePath];
      if (!target) {
        const s: Record<string, number> = { ...fileCov.s };
        const f: Record<string, number> = { ...fileCov.f };
        const b: Record<string, number[]> = {};
        for (const [k, arr] of Object.entries(fileCov.b)) b[k] = [...arr];
        merged[filePath] = { ...fileCov, s, f, b };
        continue;
      }
      for (const [k, v] of Object.entries(fileCov.s)) {
        target.s[k] = (target.s[k] ?? 0) + v;
      }
      for (const [k, v] of Object.entries(fileCov.f)) {
        target.f[k] = (target.f[k] ?? 0) + v;
      }
      for (const [k, arr] of Object.entries(fileCov.b)) {
        let dest = target.b[k];
        if (!dest) {
          dest = new Array<number>(arr.length).fill(0);
          target.b[k] = dest;
        }
        for (let i = 0; i < arr.length; i++) {
          dest[i] = (dest[i] ?? 0) + (arr[i] ?? 0);
        }
      }
    }
  }
  return merged;
}
