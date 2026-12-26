import {
  FillRule,
  PointInPolygonResult,
  areaD,
  areaPathsD,
  intersectD,
  pointInPolygonD,
  unionD,
} from 'clipper2-ts';

import {flatten, intersect} from './geometry';
import type {Rect, Segment, Shape} from './model';

/** Corners closer than this, in points on paper, are the same. */
const TOUCHING = 0.02;

type Points = {x: number; y: number}[];

interface Loop {
  run: Segment[];
  bounds: Rect;
}

/**
 * The areas a shape fills, each as closed loops where every loop inside another is a hole.
 *
 * @param box cuts the areas off at its edge if `cut` is set, otherwise only picks those it touches
 * @param tolerance how far curves may stray
 */
export function fillAreas(shape: Shape, box: Rect, cut: boolean, tolerance: number): Segment[][][] {
  const areas: Segment[][][] = [];
  for (const loops of islands(shape.subpaths)) {
    const bounds = loops.map(loop => loop.bounds).reduce(around);
    const touched = intersect(bounds, box);
    if (!touched || (shape.clip && !intersect(touched, shape.clip))) continue;

    const limits = [...(cut ? [box] : []), ...(shape.clip ? [shape.clip] : [])];
    const crossed = limits.filter(limit => !holds(limit, bounds));
    const runs = loops.map(loop => loop.run);
    if (!crossed.length && alternates(runs, shape.evenOdd, tolerance)) {
      areas.push(
        ...nest(
          runs.flatMap(run => untie(run, tolerance)),
          tolerance,
        ),
      );
      continue;
    }

    let outline = unionD(
      runs.map(run => toPoints(run, tolerance)),
      ruleOf(shape.evenOdd),
      4,
    );
    for (const {x0, y0, x1, y1} of crossed) {
      const corners = [
        {x: x0, y: y0},
        {x: x1, y: y0},
        {x: x1, y: y1},
        {x: x0, y: y1},
      ];
      outline = intersectD(outline, [corners], FillRule.NonZero, 4);
    }
    if (outline.length)
      areas.push(
        ...nest(
          outline.map(toRun).flatMap(run => untie(run, tolerance)),
          tolerance,
        ),
      );
  }
  return areas;
}

/**
 * Split a loop wherever it comes back to a corner it has passed. A hole that touches the edge of its
 * shape can be drawn in one go with it, and some viewers then fill the hole.
 */
function untie(run: Segment[], tolerance: number): Segment[][] {
  const out: Segment[][] = [];
  const path: Segment[] = [];
  for (const segment of run) {
    path.push(segment);
    const [x, y] = segment.slice(-2);
    const back = path.findIndex(s => Math.hypot(s[0] - x, s[1] - y) <= TOUCHING);
    if (back >= 0) out.push(path.splice(back));
  }
  if (path.length) out.push(path);
  // Steps too short to see close on themselves at once, and leave nothing to fill.
  return out.filter(loop => Math.abs(areaD(toPoints(loop, tolerance))) > TOUCHING * TOUCHING);
}

/** Each outer loop with its holes. What lies inside a hole is an area of its own: some viewers drop it. */
function nest(runs: Segment[][], tolerance: number): Segment[][][] {
  if (runs.length < 2) return [runs];
  const loops = runs.map(run => {
    const points = toPoints(run, tolerance);
    return {run, points, size: Math.abs(areaD(points)), around: [] as number[]};
  });
  loops.forEach((inner, i) => {
    const probe = {
      x: (inner.points[0].x + inner.points[1].x) / 2,
      y: (inner.points[0].y + inner.points[1].y) / 2,
    };
    loops.forEach((outer, j) => {
      const inside =
        i !== j &&
        outer.size > inner.size &&
        pointInPolygonD(probe, outer.points, 4) !== PointInPolygonResult.IsOutside;
      if (inside) inner.around.push(j);
    });
  });
  return loops.flatMap((outer, i) => {
    if (outer.around.length % 2) return [];
    const holes = loops.filter(
      hole => hole.around.length === outer.around.length + 1 && hole.around.includes(i),
    );
    return [[outer.run, ...holes.map(hole => hole.run)]];
  });
}

const ruleOf = (evenOdd: boolean) => (evenOdd ? FillRule.EvenOdd : FillRule.NonZero);

/** Whether loops can be used as they are. In DXF a loop in another always makes a hole. */
function alternates(runs: Segment[][], evenOdd: boolean, tolerance: number): boolean {
  if (evenOdd) return true;
  const paths = runs.map(run => toPoints(run, tolerance));
  const area = (rule: FillRule) => Math.abs(areaPathsD(unionD(paths, rule, 4)));
  const filled = area(FillRule.NonZero);
  return Math.abs(filled - area(FillRule.EvenOdd)) <= filled * 1e-3;
}

function toPoints(run: Segment[], tolerance: number): Points {
  const points = [{x: run[0][0], y: run[0][1]}];
  for (const segment of run) for (const [x, y] of flatten(segment, tolerance)) points.push({x, y});
  return points;
}

const toRun = (points: Points): Segment[] =>
  points.map((from, i) => {
    const to = points[(i + 1) % points.length];
    return [from.x, from.y, to.x, to.y];
  });

/** Loops that lie apart are separate areas, which keeps each one small and easy to pick in CAD. */
function islands(subpaths: Segment[][]): Loop[][] {
  const loops = subpaths
    .map(run => ({run, bounds: boundsOf(run)}))
    .sort((a, b) => a.bounds.x0 - b.bounds.x0);

  let open: {loops: Loop[]; bounds: Rect}[] = [];
  const done: Loop[][] = [];
  for (const loop of loops) {
    let island = {loops: [loop], bounds: loop.bounds};
    const rest: typeof open = [];
    for (const other of open) {
      if (other.bounds.x1 < loop.bounds.x0) done.push(other.loops);
      else if (!intersect(other.bounds, island.bounds)) rest.push(other);
      else {
        island = {
          loops: [...other.loops, ...island.loops],
          bounds: around(other.bounds, island.bounds),
        };
      }
    }
    open = [...rest, island];
  }
  return [...done, ...open.map(island => island.loops)];
}

function boundsOf(run: Segment[]): Rect {
  const r = {x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity};
  for (const s of run) {
    for (let i = 0; i < s.length; i += 2) {
      r.x0 = Math.min(r.x0, s[i]);
      r.x1 = Math.max(r.x1, s[i]);
      r.y0 = Math.min(r.y0, s[i + 1]);
      r.y1 = Math.max(r.y1, s[i + 1]);
    }
  }
  return r;
}

const around = (a: Rect, b: Rect): Rect => ({
  x0: Math.min(a.x0, b.x0),
  y0: Math.min(a.y0, b.y0),
  x1: Math.max(a.x1, b.x1),
  y1: Math.max(a.y1, b.y1),
});

const holds = (outer: Rect, inner: Rect) =>
  outer.x0 <= inner.x0 && outer.y0 <= inner.y0 && outer.x1 >= inner.x1 && outer.y1 >= inner.y1;
