import {EndType, JoinType, inflatePathsD} from 'clipper2-ts';

import {asCircle, flatten, reverse} from './geometry';
import type {Segment, Shape} from './model';

const CLOSED = 0.03;
const ENDS = {butt: EndType.Butt, round: EndType.Round, square: EndType.Square};
const JOINS = {miter: JoinType.Miter, round: JoinType.Round, bevel: JoinType.Bevel};

/** Corners flatter than this, in radians, look the same whether they are round or sharp. */
const FLAT = Math.PI / 6;

/**
 * Whether a line has round ends or corners that show. DXF lines with a width always end square and
 * turn sharp corners, so only an outline can keep them.
 */
export function needsOutline(run: Segment[], {cap, join}: Shape): boolean {
  const last = run[run.length - 1];
  const [x, y] = last.slice(-2);
  const closed = run.length > 1 && Math.hypot(x - run[0][0], y - run[0][1]) <= CLOSED;
  if (cap === 'round' && !closed) return true;
  if (join !== 'round') return false;
  return run.some((next, i) => {
    const before = i ? run[i - 1] : closed && last;
    return !!before && turnBetween(before, next) > FLAT;
  });
}

function turnBetween(before: Segment, next: Segment): number {
  const [ax, ay] = direction(reverse(before)).map(v => -v);
  const [bx, by] = direction(next);
  return Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
}

/** Towards the first point that differs from the start. */
function direction(values: number[]): [number, number] {
  for (let i = 2; i < values.length; i += 2) {
    const [dx, dy] = [values[i] - values[0], values[i + 1] - values[1]];
    if (Math.hypot(dx, dy) > 1e-4) return [dx, dy];
  }
  return [0, 0];
}

/** The outline of a line as wide as it is drawn, as closed subpaths. */
export function thicken(
  run: Segment[],
  {width, cap, join, miterLimit}: Shape,
  tolerance: number,
): Segment[][] {
  const circle = asCircle(run);
  // Keeps true circles, which would otherwise come back as many short lines.
  if (circle && circle.r > width / 2) {
    const {x, y, r} = circle;
    return [circleAt(x, y, r + width / 2), circleAt(x, y, r - width / 2)];
  }

  const points = [{x: run[0][0], y: run[0][1]}];
  for (const segment of run) for (const [x, y] of flatten(segment, tolerance)) points.push({x, y});
  const last = points[points.length - 1];
  const closed =
    points.length > 3 && Math.hypot(last.x - points[0].x, last.y - points[0].y) <= CLOSED;
  if (closed) points.pop();

  const outlines = inflatePathsD(
    [points],
    width / 2,
    JOINS[join],
    closed ? EndType.Joined : ENDS[cap],
    miterLimit,
    4,
    0.005,
  );
  return outlines.map(outline =>
    outline.map((from, i) => {
      const to = outline[(i + 1) % outline.length];
      return [from.x, from.y, to.x, to.y];
    }),
  );
}

function circleAt(x: number, y: number, r: number): Segment[] {
  const k = 0.5522847498 * r;
  return [
    [x + r, y, x + r, y + k, x + k, y + r, x, y + r],
    [x, y + r, x - k, y + r, x - r, y + k, x - r, y],
    [x - r, y, x - r, y - k, x - k, y - r, x, y - r],
    [x, y - r, x + k, y - r, x + r, y - k, x + r, y],
  ];
}
