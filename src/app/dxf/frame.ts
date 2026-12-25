import {clipRun} from './geometry';
import type {PageContent, Rect} from './model';

/** How far from level or upright, in points, a line may be. */
const SKEW = 0.03;
/** Gap, in points, across which two lines still make one side. */
const GAP = 0.1;
/** Part of a side that may be missing at each end, for frames with rounded corners. */
const CORNER = 0.1;
/** Keeps the edge of the frame itself out of the selection. */
const INSET = 0.02;
/** Sides to try in each direction, nearest first. */
const REACH = 40;

interface Side {
  /** Where the line is: y for a level one, x for an upright one. */
  at: number;
  from: number;
  to: number;
  half: number;
}

interface Sides {
  level: Side[];
  upright: Side[];
}

const sidesOf = new WeakMap<PageContent, Sides>();

/** The inside of the smallest frame around a point, whether drawn as a box or as separate lines. */
export function findFrame(page: PageContent, x: number, y: number, least: number): Rect | null {
  let sides = sidesOf.get(page);
  if (!sides) sidesOf.set(page, (sides = collect(page)));

  const over = (lines: Side[], v: number) => lines.filter(s => s.from <= v && s.to >= v);
  const before = (lines: Side[], v: number) =>
    lines.filter(s => s.at + s.half < v).sort((a, b) => b.at + b.half - a.at - a.half);
  const after = (lines: Side[], v: number) =>
    lines.filter(s => s.at - s.half > v).sort((a, b) => a.at - a.half - b.at + b.half);

  const level = over(sides.level, x);
  const upright = over(sides.upright, y);
  const tops = before(level, y).slice(0, REACH);
  const bottoms = after(level, y).slice(0, REACH);
  const lefts = before(upright, x).slice(0, REACH);
  const rights = after(upright, x).slice(0, REACH);

  let best: Rect | null = null;
  let bestArea = Infinity;
  for (const left of lefts) {
    for (const right of rights) {
      const [x0, x1] = [left.at + left.half + INSET, right.at - right.half - INSET];
      if (x1 - x0 < least) continue;
      for (const top of tops) {
        if (!spans(top, x0, x1)) continue;
        for (const bottom of bottoms) {
          const [y0, y1] = [top.at + top.half + INSET, bottom.at - bottom.half - INSET];
          const area = (x1 - x0) * (y1 - y0);
          if (y1 - y0 < least || area >= bestArea) continue;
          if (spans(bottom, x0, x1) && spans(left, y0, y1) && spans(right, y0, y1)) {
            best = {x0, y0, x1, y1};
            bestArea = area;
          }
        }
      }
    }
  }
  return best;
}

function spans(side: Side, from: number, to: number): boolean {
  const slack = GAP + CORNER * (to - from);
  return side.from <= from + slack && side.to >= to - slack;
}

function collect(page: PageContent): Sides {
  const level: Side[] = [];
  const upright: Side[] = [];
  for (const {subpaths, clip, width} of page.shapes) {
    for (const subpath of subpaths) {
      for (const s of clip ? clipRun(subpath, clip).flat() : subpath) {
        if (s.length > 4) continue;
        const [x0, y0, x1, y1] = s;
        const half = width / 2;
        if (Math.abs(y1 - y0) <= SKEW && Math.abs(x1 - x0) > SKEW) {
          level.push({at: (y0 + y1) / 2, from: Math.min(x0, x1), to: Math.max(x0, x1), half});
        } else if (Math.abs(x1 - x0) <= SKEW && Math.abs(y1 - y0) > SKEW) {
          upright.push({at: (x0 + x1) / 2, from: Math.min(y0, y1), to: Math.max(y0, y1), half});
        }
      }
    }
  }
  return {level: merge(level), upright: merge(upright)};
}

/** Put lines that continue each other together, as one side is often drawn in several strokes. */
function merge(lines: Side[]): Side[] {
  const rows = new Map<string, Side[]>();
  for (const line of lines) {
    const key = `${Math.round(line.at / SKEW)}|${line.half.toFixed(2)}`;
    const row = rows.get(key);
    if (row) row.push(line);
    else rows.set(key, [line]);
  }
  return [...rows.values()].flatMap(row => {
    const out: Side[] = [];
    for (const line of row.sort((a, b) => a.from - b.from)) {
      const last = out[out.length - 1];
      if (last && line.from <= last.to + GAP) last.to = Math.max(last.to, line.to);
      else out.push({...line});
    }
    return out;
  });
}
