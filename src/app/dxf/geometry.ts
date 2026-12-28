import {outlinesOf} from './curves';
import {fillAreas} from './fill';
import type {PageContent, Rect, Segment, Shape, Style, TextRun} from './model';
import {isPiece, mergePieces} from './solids';
import {needsOutline, thicken} from './thicken';

/** How far, in points on paper, a converted curve may stray from the drawn one (about 0.0035 mm). */
const TOLERANCE = 0.01;
/** On drawings of many metres that would take millions of points, so there it grows with their size. */
const DRAWING_SHARE = 1e-6;
/** But never beyond this part of the curve itself, as one stray object can make a drawing huge. */
const CURVE_SHARE = 1e-3;
/** Ends closer than this, in points on paper, count as touching. */
const JOIN_TOLERANCE = 0.03;

/** 0.1 mm on paper, in points: thinner lines are drawn as lines, not as shapes. */
export const THICK = (0.1 * 72) / 25.4;

export const FILLED = {
  width: 0,
  dashed: false,
  fill: true,
  cap: 'butt',
  join: 'miter',
  miterLimit: 10,
  evenOdd: false,
} as const;

/** Entity coordinates: points, origin at the bottom left of the box, y pointing up. */
export interface Vertex {
  x: number;
  y: number;
  /** tan(sweep / 4) of the arc to the next vertex; 0 for a straight line. */
  bulge: number;
}

export type Entity = {style: Style} & (
  | {type: 'polyline'; vertices: Vertex[]; closed: boolean}
  | {type: 'arc'; x: number; y: number; r: number; start: number; end: number}
  | {type: 'circle'; x: number; y: number; r: number}
  | {type: 'solid'; loops: Vertex[][]}
  | {type: 'point'; x: number; y: number}
  | {
      type: 'text';
      x: number;
      y: number;
      size: number;
      stretch?: number;
      angle: number;
      value: string;
    }
);

export interface ConvertOptions {
  /** Cut lines at the edge of the box; otherwise keep every outline that touches it whole. */
  cut: boolean;
  fills: boolean;
  text: boolean;
  /** Turn text into the outlines of its letters; otherwise it stays text, in the font of the CAD program. */
  textOutlines: boolean;
  /** Fill shapes and letters, and give lines their width; otherwise draw only outlines. */
  solid: boolean;
  /** Without `solid`: turn lines of at least `THICK` into outlines as wide as they are drawn. */
  thick: boolean;
  /** With `solid`: fill the outline of thick lines with round ends or corners, which DXF lines cannot have. */
  round: boolean;
}

interface Piece {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  bulge: number;
}

export function convert(page: PageContent, box: Rect, options: ConvertOptions): Entity[] {
  const groups = new Map<string, {style: Style; runs: Segment[][]}>();
  const tolerance = toleranceOf(page);
  const {solid} = options;
  const isRound = (s: Shape) => s.cap === 'round' || s.join === 'round';
  const isThick = (s: Shape) =>
    !s.dashed && s.width >= THICK && (solid ? options.round && isRound(s) : options.thick);
  const lines = page.shapes.filter(shape => !shape.fill);
  const outlines = lines.filter(shape => !isThick(shape));
  if (solid ? options.round : options.thick)
    outlines.push(...thickLines(page, lines.filter(isThick), solid));
  if (options.fills) outlines.push(...solids(page));
  if (options.text && options.textOutlines) outlines.push(...page.texts.flatMap(toShapes));

  const entities: Entity[] = [];
  const flip = (run: Segment[]) => run.map(s => s.map((v, i) => (i % 2 ? box.y1 - v : v - box.x0)));

  for (const shape of outlines) {
    if (options.solid && shape.fill) {
      const style = styleOf(shape);
      for (const area of fillAreas(shape, box, options.cut, tolerance)) {
        const loops = area.map(run => toLoop(flip(run), tolerance)).filter(loop => loop.length > 1);
        if (loops.length) entities.push({type: 'solid', style, loops});
      }
      continue;
    }

    const visible = shape.clip ? intersect(box, shape.clip) : box;
    if (!visible) continue;

    const key = styleKey(shape);
    let group = groups.get(key);
    if (!group) {
      groups.set(key, (group = {style: styleOf(shape), runs: []}));
    }

    for (const subpath of shape.subpaths) {
      const inside = clipRun(subpath, visible);
      if (options.cut) {
        for (const run of inside) group.runs.push(run);
      } else if (inside.length) {
        group.runs.push(...(shape.clip ? clipRun(subpath, shape.clip) : [subpath]));
      }
    }
  }

  for (const {style, runs} of groups.values()) {
    for (const run of joinRuns(dropRepeats(runs))) {
      const entity = toEntity(flip(run), style, tolerance);
      if (entity) entities.push(entity);
    }
  }

  for (const {x, y, color, layer} of page.points ?? []) {
    if (!contains(box, x, y)) continue;
    const style = {color, width: 0, dashed: false, fill: false, layer};
    entities.push({type: 'point', style, x: x - box.x0, y: box.y1 - y});
  }

  if (options.text) {
    for (const text of page.texts) {
      if (options.textOutlines && (text.glyphs ?? text.outlines)) continue;
      if (contains(box, text.x, text.y) && (!text.clip || contains(text.clip, text.x, text.y))) {
        entities.push(toText(text, box));
      }
    }
  }
  return entities;
}

const thickOf = {
  all: new WeakMap<PageContent, Shape[]>(),
  round: new WeakMap<PageContent, Shape[]>(),
};
/**
 * Outlines of thick lines. Done once per page, whatever the box.
 *
 * @param roundOnly leave lines alone that look the same without their round ends and corners
 */
function thickLines(page: PageContent, lines: Shape[], roundOnly: boolean): Shape[] {
  const cache = roundOnly ? thickOf.round : thickOf.all;
  let outlined = cache.get(page);
  if (!outlined) {
    const tolerance = toleranceOf(page);
    const groups = new Map<string, Shape[]>();
    for (const line of lines) {
      const key = [styleKey(line), line.cap, line.join, JSON.stringify(line.clip)].join('|');
      const group = groups.get(key);
      if (group) group.push(line);
      else groups.set(key, [line]);
    }
    // Lines that meet end to end become one, so that their corners come out whole.
    outlined = [...groups.values()].flatMap(group =>
      joinRuns(dropRepeats(group.flatMap(line => line.subpaths))).map(run => {
        if (roundOnly && !needsOutline(run, group[0])) return {...group[0], subpaths: [run]};
        return {
          ...FILLED,
          color: group[0].color,
          layer: group[0].layer,
          clip: group[0].clip,
          evenOdd: true,
          subpaths: thicken(run, group[0], tolerance),
        };
      }),
    );
    cache.set(page, outlined);
  }
  return outlined;
}

const solidsOf = new WeakMap<PageContent, Shape[]>();
/** The filled shapes, with split ones put back together. Done once per page, whatever the box. */
function solids(page: PageContent): Shape[] {
  let merged = solidsOf.get(page);
  if (!merged) {
    merged = [];
    const groups = new Map<string, Shape[]>();
    for (const shape of page.shapes) {
      if (!shape.fill) continue;
      if (!isPiece(shape.subpaths)) {
        merged.push(shape);
        continue;
      }
      const key = `${styleKey(shape)}|${JSON.stringify(shape.clip)}`;
      const group = groups.get(key);
      if (group) group.push(shape);
      else groups.set(key, [shape]);
    }
    for (const shapes of groups.values()) {
      merged.push({...shapes[0], subpaths: mergePieces(shapes.map(s => s.subpaths[0]))});
    }
    solidsOf.set(page, merged);
  }
  return merged;
}

const styleOf = ({color, width, dashed, fill, text, layer, weight}: Style): Style => ({
  color,
  width,
  dashed,
  fill,
  text,
  layer,
  weight,
});
const styleKey = (s: Style) =>
  [s.color, s.width.toFixed(2), s.dashed, s.fill, !!s.text, s.weight, s.layer?.name].join('|');

/** Each letter apart, so that ones that touch are not taken for one line. */
function toShapes(text: TextRun): Shape[] {
  const {color, clip, layer} = text;
  return (outlinesOf(text) ?? []).map(subpaths => ({
    ...FILLED,
    color,
    text: true,
    layer,
    subpaths,
    clip,
  }));
}

function toText(text: TextRun, box: Rect): Entity {
  return {
    type: 'text',
    style: {color: text.color, width: 0, dashed: false, fill: false, layer: text.layer},
    x: text.x - box.x0,
    y: box.y1 - text.y,
    size: text.size,
    stretch: text.stretch,
    angle: text.angle,
    value: text.value,
  };
}

export function intersect(a: Rect, b: Rect): Rect | null {
  const r = {
    x0: Math.max(a.x0, b.x0),
    y0: Math.max(a.y0, b.y0),
    x1: Math.min(a.x1, b.x1),
    y1: Math.min(a.y1, b.y1),
  };
  return r.x0 <= r.x1 && r.y0 <= r.y1 ? r : null;
}

// Lines drawn exactly on the edge of a viewport must survive rounding.
function contains(r: Rect, x: number, y: number, slack = 0.01): boolean {
  return x >= r.x0 - slack && x <= r.x1 + slack && y >= r.y0 - slack && y <= r.y1 + slack;
}

/** The parts of a connected run inside the rectangle, each still connected. */
export function clipRun(run: Segment[], rect: Rect): Segment[][] {
  const out: Segment[][] = [];
  let current: Segment[] = [];
  const flush = () => {
    if (current.length) out.push(current);
    current = [];
  };

  for (const segment of run) {
    if (isInside(segment, rect)) {
      current.push(segment);
      continue;
    }
    if (isOutside(segment, rect)) {
      flush();
      continue;
    }
    const cuts = [0, ...crossings(segment, rect), 1];
    for (let i = 1; i < cuts.length; i++) {
      const [from, to] = [cuts[i - 1], cuts[i]];
      if (to - from < 1e-9) continue;
      const [x, y] = pointAt(segment, (from + to) / 2);
      if (contains(rect, x, y)) current.push(portion(segment, from, to));
      else flush();
    }
  }
  flush();
  return out;
}

function isInside(s: Segment, r: Rect): boolean {
  for (let i = 0; i < s.length; i += 2) if (!contains(r, s[i], s[i + 1])) return false;
  return true;
}

// A curve never leaves the hull of its control points.
function isOutside(s: Segment, r: Rect): boolean {
  let [left, right, above, below] = [true, true, true, true];
  for (let i = 0; i < s.length; i += 2) {
    left &&= s[i] < r.x0 - 0.01;
    right &&= s[i] > r.x1 + 0.01;
    above &&= s[i + 1] < r.y0 - 0.01;
    below &&= s[i + 1] > r.y1 + 0.01;
  }
  return left || right || above || below;
}

function crossings(s: Segment, r: Rect): number[] {
  const xs = s.filter((_, i) => i % 2 === 0);
  const ys = s.filter((_, i) => i % 2 === 1);
  return [...solve(xs, r.x0), ...solve(xs, r.x1), ...solve(ys, r.y0), ...solve(ys, r.y1)]
    .filter(t => t > 0 && t < 1)
    .sort((a, b) => a - b);
}

/** Where a line or cubic in Bernstein form takes the value. */
function solve(p: number[], value: number): number[] {
  if (p.length === 2) return p[0] === p[1] ? [] : [(value - p[0]) / (p[1] - p[0])];

  const at = (t: number) => bezier(p, t) - value;
  // Between its turning points a cubic is monotonic, so each stretch has at most one root.
  const a = -p[0] + 3 * p[1] - 3 * p[2] + p[3];
  const b = 2 * (p[0] - 2 * p[1] + p[2]);
  const c = p[1] - p[0];
  const turns: number[] = [];
  if (Math.abs(a) < 1e-12) {
    if (b) turns.push(-c / b);
  } else {
    const d = b * b - 4 * a * c;
    if (d >= 0) turns.push((-b - Math.sqrt(d)) / (2 * a), (-b + Math.sqrt(d)) / (2 * a));
  }
  const stops = [0, ...turns.filter(t => t > 0 && t < 1).sort((m, n) => m - n), 1];

  const roots: number[] = [];
  for (let i = 1; i < stops.length; i++) {
    let [low, high] = [stops[i - 1], stops[i]];
    const start = at(low);
    if (start * at(high) > 0) continue;
    for (let n = 0; n < 50; n++) {
      const middle = (low + high) / 2;
      if (start * at(middle) > 0) low = middle;
      else high = middle;
    }
    roots.push((low + high) / 2);
  }
  return roots;
}

function bezier(p: number[], t: number): number {
  const u = 1 - t;
  return u * u * u * p[0] + 3 * u * u * t * p[1] + 3 * u * t * t * p[2] + t * t * t * p[3];
}

function pointAt(s: Segment, t: number): [number, number] {
  if (s.length === 4) return [s[0] + (s[2] - s[0]) * t, s[1] + (s[3] - s[1]) * t];
  return [bezier([s[0], s[2], s[4], s[6]], t), bezier([s[1], s[3], s[5], s[7]], t)];
}

function portion(s: Segment, from: number, to: number): Segment {
  const [ax, ay] = pointAt(s, from);
  const [bx, by] = pointAt(s, to);
  if (s.length === 4) return [ax, ay, bx, by];

  const k = (to - from) / 3;
  const slope = (t: number, o: number) => {
    const u = 1 - t;
    return (
      3 * u * u * (s[2 + o] - s[o]) +
      6 * u * t * (s[4 + o] - s[2 + o]) +
      3 * t * t * (s[6 + o] - s[4 + o])
    );
  };
  return [
    ax,
    ay,
    ax + k * slope(from, 0),
    ay + k * slope(from, 1),
    bx - k * slope(to, 0),
    by - k * slope(to, 1),
    bx,
    by,
  ];
}

export const reverse = (s: Segment): Segment =>
  s.length === 4 ? [s[2], s[3], s[0], s[1]] : [s[6], s[7], s[4], s[5], s[2], s[3], s[0], s[1]];

const edgeKey = (s: Segment): string =>
  [s, reverse(s)].map(e => e.map(v => v.toFixed(2)).join()).sort()[0];

/** CAD exports often draw the same line twice, which would also stop its ends from joining. */
function dropRepeats(runs: Segment[][]): Segment[][] {
  const seen = new Set<string>();
  return runs.filter(run => {
    if (run.length !== 1) return true;
    const key = edgeKey(run[0]);
    return !seen.has(key) && seen.add(key);
  });
}

const startOf = (run: Segment[]): [number, number] => [run[0][0], run[0][1]];
const endOf = (run: Segment[]): [number, number] => {
  const s = run[run.length - 1];
  return [s[s.length - 2], s[s.length - 1]];
};

/** Connect runs end to end, but only where exactly two meet, so that junctions stay as drawn. */
export function joinRuns(runs: Segment[][]): Segment[][] {
  const nodes: {x: number; y: number; ends: number[]}[] = [];
  const cells = new Map<string, number[]>();
  const nodeFor = (x: number, y: number): number => {
    const [cx, cy] = [Math.floor(x / JOIN_TOLERANCE), Math.floor(y / JOIN_TOLERANCE)];
    for (let i = cx - 1; i <= cx + 1; i++) {
      for (let j = cy - 1; j <= cy + 1; j++) {
        for (const n of cells.get(`${i},${j}`) ?? []) {
          if (Math.hypot(nodes[n].x - x, nodes[n].y - y) <= JOIN_TOLERANCE) return n;
        }
      }
    }
    const key = `${cx},${cy}`;
    cells.set(key, [...(cells.get(key) ?? []), nodes.length]);
    return nodes.push({x, y, ends: []}) - 1;
  };

  // End 2i is the start of run i, and end 2i + 1 is where it finishes.
  const nodeOf: number[] = [];
  runs.forEach((run, i) => {
    for (const [e, [x, y]] of [startOf(run), endOf(run)].entries()) {
      const n = nodeFor(x, y);
      nodes[n].ends.push(2 * i + e);
      nodeOf.push(n);
    }
  });
  const partner = (end: number): number | null => {
    const {ends} = nodes[nodeOf[end]];
    return ends.length === 2 ? ends[ends[0] === end ? 1 : 0] : null;
  };

  const used = new Set<number>();
  const out: Segment[][] = [];
  const follow = (start: number) => {
    const joined: Segment[] = [];
    let entry: number | null = start;
    while (entry !== null && !used.has(entry >> 1)) {
      const run: Segment[] = runs[entry >> 1];
      used.add(entry >> 1);
      for (const s of entry % 2 ? run.map(reverse).reverse() : run) joined.push(s);
      entry = partner(entry ^ 1);
    }
    out.push(joined);
  };
  for (let end = 0; end < nodeOf.length; end++) {
    if (!used.has(end >> 1) && partner(end) === null) follow(end);
  }
  for (let i = 0; i < runs.length; i++) if (!used.has(i)) follow(2 * i);
  return out;
}

function toEntity(run: Segment[], style: Style, tolerance = TOLERANCE): Entity | null {
  const pieces = run.flatMap(s => toPieces(s, tolerance));
  if (!pieces.length) return null;

  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  const closed =
    pieces.length > 1 && Math.hypot(first.x0 - last.x1, first.y0 - last.y1) <= JOIN_TOLERANCE;

  const round = asOneArc(pieces);
  if (round) {
    const {x, y, r, sweep} = round;
    if (closed && Math.abs(sweep) > 6.2) return {type: 'circle', style, x, y, r};
    if (!closed) {
      const a = degrees(Math.atan2(first.y0 - y, first.x0 - x));
      const b = degrees(Math.atan2(last.y1 - y, last.x1 - x));
      // DXF arcs always run counter-clockwise.
      return {type: 'arc', style, x, y, r, start: sweep > 0 ? a : b, end: sweep > 0 ? b : a};
    }
  }

  const vertices = pieces.map(p => ({x: p.x0, y: p.y0, bulge: p.bulge}));
  if (!closed) vertices.push({x: last.x1, y: last.y1, bulge: 0});
  return {type: 'polyline', style, vertices: dropMidpoints(vertices, closed), closed};
}

/** The vertices of a closed run. */
function toLoop(run: Segment[], tolerance: number): Vertex[] {
  const entity = toEntity(run, {color: '', width: 0, dashed: false, fill: true}, tolerance);
  if (entity?.type === 'circle') return arcVertices(entity.x, entity.y, entity.r, 0, 360);
  return entity?.type === 'polyline' ? entity.vertices : [];
}

/** An arc as two halves, since one bulge cannot stand for a full turn. Angles in degrees. */
export function arcVertices(x: number, y: number, r: number, start: number, end: number): Vertex[] {
  const sweep = end > start ? end - start : end - start + 360;
  const bulge = Math.tan((sweep * Math.PI) / 180 / 8);
  const at = (degrees: number, b: number) => {
    const a = (degrees * Math.PI) / 180;
    return {x: x + r * Math.cos(a), y: y + r * Math.sin(a), bulge: b};
  };
  const vertices = [at(start, bulge), at(start + sweep / 2, bulge)];
  return sweep === 360 ? vertices : [...vertices, at(end, 0)];
}

/** Remove vertices in the middle of a straight line. */
function dropMidpoints(vertices: Vertex[], closed: boolean): Vertex[] {
  const out: Vertex[] = [];
  vertices.forEach((v, i) => {
    const before = out[out.length - 1];
    const after = vertices[i + 1] ?? (closed ? vertices[0] : undefined);
    if (before && after && !before.bulge && !v.bulge) {
      const [dx, dy] = [after.x - before.x, after.y - before.y];
      const length = Math.hypot(dx, dy);
      const along = (v.x - before.x) * dx + (v.y - before.y) * dy;
      const off = Math.abs((v.x - before.x) * dy - (v.y - before.y) * dx);
      if (length && off / length < 1e-3 && along > 0 && along < length * length) return;
    }
    out.push(v);
  });
  return out;
}

const degrees = (radians: number) => ((radians * 180) / Math.PI + 360) % 360;

function toPieces(s: Segment, tolerance: number): Piece[] {
  const [x0, y0] = s;
  const [x1, y1] = [s[s.length - 2], s[s.length - 1]];
  if (s.length === 4) {
    return Math.hypot(x1 - x0, y1 - y0) < 1e-4 ? [] : [{x0, y0, x1, y1, bulge: 0}];
  }

  const bulge = arcBulge(s);
  if (bulge !== null) return [{x0, y0, x1, y1, bulge}];

  const pieces: Piece[] = [];
  let [px, py] = [x0, y0];
  for (const [x, y] of flatten(s, tolerance)) {
    if (Math.hypot(x - px, y - py) < 1e-4) continue;
    pieces.push({x0: px, y0: py, x1: x, y1: y, bulge: 0});
    [px, py] = [x, y];
  }
  return pieces;
}

/** The circle that a closed run draws, if it draws one. */
export function asCircle(run: Segment[]): {x: number; y: number; r: number} | null {
  const entity = toEntity(run, {color: '', width: 0, dashed: false, fill: false});
  return entity?.type === 'circle' ? entity : null;
}

/** How far curves of this page may stray at most, in points on paper. */
function toleranceOf({extent, bounds}: PageContent): number {
  const {x0, y0, x1, y1} = extent ?? bounds;
  return Math.max(TOLERANCE, Math.hypot(x1 - x0, y1 - y0) * DRAWING_SHARE);
}

/** Points along a segment, without its start, close enough together to stand for it. */
export function flatten(s: Segment, tolerance: number): [number, number][] {
  const end: [number, number] = [s[s.length - 2], s[s.length - 1]];
  if (s.length === 4) return [end];
  const bend = Math.max(
    Math.hypot(s[0] - 2 * s[2] + s[4], s[1] - 2 * s[3] + s[5]),
    Math.hypot(s[2] - 2 * s[4] + s[6], s[3] - 2 * s[5] + s[7]),
  );
  const size =
    Math.hypot(s[2] - s[0], s[3] - s[1]) +
    Math.hypot(s[4] - s[2], s[5] - s[3]) +
    Math.hypot(s[6] - s[4], s[7] - s[5]);
  const allowed = Math.max(TOLERANCE, Math.min(tolerance, size * CURVE_SHARE));
  const count = Math.max(1, Math.ceil(Math.sqrt((0.75 * bend) / allowed)));
  return Array.from({length: count}, (_, i) =>
    i === count - 1 ? end : pointAt(s, (i + 1) / count),
  );
}

/** PDF has no arcs, only Béziers close to them. The bulge of the arc this one stands for, if any. */
function arcBulge(s: Segment): number | null {
  const [ax, ay] = pointAt(s, 0);
  const [mx, my] = pointAt(s, 0.5);
  const [bx, by] = pointAt(s, 1);
  const chord = Math.hypot(bx - ax, by - ay);
  if (chord < 1e-4) return null;

  // Signed height of the arc over its chord: positive when it runs counter-clockwise.
  const sagitta = ((mx - ax) * (by - ay) - (my - ay) * (bx - ax)) / chord;
  const bulge = (2 * sagitta) / chord;
  const straight = Math.abs(sagitta) < 1e-3;
  if (Math.abs(bulge) > 1.001) return null;

  const {x, y, r, sweep} = straight
    ? {x: 0, y: 0, r: 0, sweep: 0}
    : circleOf({x0: ax, y0: ay, x1: bx, y1: by, bulge});
  // The usual quarter-circle Bézier is off by 0.027% of the radius, falling with the sweep.
  const allowed = TOLERANCE + r * 0.0004 * Math.min(1, (Math.abs(sweep) / (Math.PI / 2)) ** 6);
  for (const t of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
    const [px, py] = pointAt(s, t);
    const off = straight
      ? ((px - ax) * (by - ay) - (py - ay) * (bx - ax)) / chord
      : Math.hypot(px - x, py - y) - r;
    if (Math.abs(off) > allowed) return null;
    const along = ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / chord;
    if (straight && (along < -TOLERANCE || along > chord + TOLERANCE)) return null;
  }
  return straight ? 0 : bulge;
}

export function circleOf(p: Piece): {x: number; y: number; r: number; sweep: number} {
  const [dx, dy] = [p.x1 - p.x0, p.y1 - p.y0];
  const k = (1 - p.bulge * p.bulge) / (4 * p.bulge);
  const x = (p.x0 + p.x1) / 2 - dy * k;
  const y = (p.y0 + p.y1) / 2 + dx * k;
  return {x, y, r: Math.hypot(p.x0 - x, p.y0 - y), sweep: 4 * Math.atan(p.bulge)};
}

/** The single arc that all pieces lie on, if there is one. */
function asOneArc(pieces: Piece[]): {x: number; y: number; r: number; sweep: number} | null {
  if (pieces.some(p => !p.bulge || p.bulge > 0 !== pieces[0].bulge > 0)) return null;

  // The longest piece says the most about the circle.
  const circles = pieces.map(circleOf);
  const best = circles.reduce((a, b) => (Math.abs(b.sweep) > Math.abs(a.sweep) ? b : a));
  const slack = JOIN_TOLERANCE + best.r * 0.0005;
  const fits = pieces.every(p => {
    const c = circleOf(p);
    const [mx, my] = [(p.x0 + p.x1) / 2 - c.x, (p.y0 + p.y1) / 2 - c.y];
    const m = Math.hypot(mx, my);
    const top =
      m > 1e-6 && Math.abs(p.bulge) < 1 ? [c.x + (mx * c.r) / m, c.y + (my * c.r) / m] : null;
    const points = [[p.x0, p.y0], [p.x1, p.y1], ...(top ? [top] : [])];
    return points.every(([x, y]) => Math.abs(Math.hypot(x - best.x, y - best.y) - best.r) < slack);
  });
  return fits ? {...best, sweep: circles.reduce((sum, c) => sum + c.sweep, 0)} : null;
}
