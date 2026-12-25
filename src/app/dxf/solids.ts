import {reverse} from './geometry';
import type {Segment} from './model';

/** Corners closer than this, in points on paper, are the same corner. */
const SNAP = 0.02;
const CELL = 4;

interface Corner {
  x: number;
  y: number;
}

interface Edge {
  segment: Segment;
  /** Corner numbers. */
  from: number;
  to: number;
}

/** CAD programs split solid areas into triangles, strips and other simple pieces. */
export function isPiece(subpaths: Segment[][]): boolean {
  return subpaths.length === 1;
}

/**
 * The lines between two pieces of a solid are not part of the drawing, so this keeps only the
 * outline around pieces that touch.
 */
export function mergePieces(pieces: Segment[][]): Segment[][] {
  const corners = new Corners();
  const seen = new Set<string>();
  const unique = pieces.flatMap(piece => {
    const points = piece.map(([x, y]) => corners.at(x, y)).sort((a, b) => a - b);
    // Pieces can share all corners and still differ in their curves, like two halves of a circle.
    const curves = piece
      .filter(isCurve)
      .map(([, , ax, ay, bx, by]) => `${(ax + bx).toFixed(1)},${(ay + by).toFixed(1)}`)
      .sort();
    const key = `${points}|${curves}`;
    // Some programs draw the same piece twice.
    if (seen.has(key)) return [];
    seen.add(key);
    // All the same way round, so that an edge between two pieces is drawn once in each direction.
    return [areaOf(piece) > 0 ? piece : piece.map(reverse).reverse()];
  });
  const edges = unique
    .flatMap(piece => piece.flatMap(edge => corners.split(edge)))
    .filter(({segment, from, to}) => from !== to || isCurve(segment));

  // Every edge cancels one in the opposite direction. What is left still forms closed loops,
  // because as many edges leave each corner as arrive there.
  // Pieces are split along straight lines, so curves always belong to the outline.
  const waiting = new Map<string, Edge[]>();
  for (const edge of edges) {
    if (isCurve(edge.segment)) continue;
    const opposite = waiting.get(`${edge.to}>${edge.from}`);
    if (opposite?.length) {
      opposite.pop();
      continue;
    }
    const key = `${edge.from}>${edge.to}`;
    const same = waiting.get(key);
    if (same) same.push(edge);
    else waiting.set(key, [edge]);
  }
  return loops([...edges.filter(e => isCurve(e.segment)), ...[...waiting.values()].flat()]);
}

function loops(edges: Edge[]): Segment[][] {
  const leaving = new Map<number, Edge[]>();
  for (const edge of edges) {
    const list = leaving.get(edge.from);
    if (list) list.push(edge);
    else leaving.set(edge.from, [edge]);
  }

  const out: Segment[][] = [];
  for (const first of edges) {
    if (!leaving.get(first.from)?.includes(first)) continue;
    const loop: Segment[] = [];
    let edge: Edge | undefined = first;
    while (edge) {
      const list: Edge[] = leaving.get(edge.from)!;
      list.splice(list.indexOf(edge), 1);
      loop.push(edge.segment);
      if (edge.to === first.from) break;
      edge = sharpest(edge, leaving.get(edge.to) ?? []);
    }
    out.push(loop);
  }
  return out;
}

/** Where outlines touch at a corner, always turning the same way keeps them from crossing. */
function sharpest(edge: Edge, choices: Edge[]): Edge | undefined {
  if (choices.length < 2) return choices[0];
  const angle = ([x0, y0, x1, y1]: Segment) => Math.atan2(y1 - y0, x1 - x0);
  const arriving = angle(edge.segment.slice(-4));
  const turn = (next: Edge) => {
    const by = angle(next.segment) - arriving;
    return Math.atan2(Math.sin(by), Math.cos(by));
  };
  return choices.reduce((best, next) => (turn(next) > turn(best) ? next : best));
}

const isCurve = (segment: Segment) => segment.length > 4;

/** Twice the area within the control points, negative when they run the other way round. */
function areaOf(piece: Segment[]): number {
  const [[ox, oy]] = piece;
  let area = 0;
  for (const s of piece) {
    for (let i = 0; i + 3 < s.length; i += 2) {
      area += (s[i] - ox) * (s[i + 3] - oy) - (s[i + 2] - ox) * (s[i + 1] - oy);
    }
  }
  return area;
}

/** Numbers the corners, so that ones that differ only by rounding count as the same. */
class Corners {
  private readonly all: Corner[] = [];
  private readonly fine = new Map<string, number[]>();
  private readonly coarse = new Map<string, number[]>();

  at(x: number, y: number): number {
    const [cx, cy] = [Math.floor(x / SNAP), Math.floor(y / SNAP)];
    for (let i = cx - 1; i <= cx + 1; i++) {
      for (let j = cy - 1; j <= cy + 1; j++) {
        for (const id of this.fine.get(`${i},${j}`) ?? []) {
          if (Math.hypot(this.all[id].x - x, this.all[id].y - y) <= SNAP) return id;
        }
      }
    }
    const id = this.all.push({x, y}) - 1;
    this.put(this.fine, `${cx},${cy}`, id);
    this.put(this.coarse, `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`, id);
    return id;
  }

  /** Cut a straight edge wherever the corner of another piece touches it. */
  split(segment: Segment): Edge[] {
    const [x0, y0] = segment;
    const [x1, y1] = segment.slice(-2);
    const [from, to] = [this.at(x0, y0), this.at(x1, y1)];
    const [dx, dy] = [x1 - x0, y1 - y0];
    const length = Math.hypot(dx, dy);
    if (isCurve(segment) || length <= SNAP) return [{segment, from, to}];

    const near = new Set<number>();
    const steps = Math.ceil(length / CELL);
    for (let n = 0; n <= steps; n++) {
      const cx = Math.floor((x0 + (dx * n) / steps) / CELL);
      const cy = Math.floor((y0 + (dy * n) / steps) / CELL);
      for (let i = cx - 1; i <= cx + 1; i++) {
        for (let j = cy - 1; j <= cy + 1; j++) {
          for (const id of this.coarse.get(`${i},${j}`) ?? []) near.add(id);
        }
      }
    }

    const stops: {along: number; id: number}[] = [];
    for (const id of near) {
      if (id === from || id === to) continue;
      const [px, py] = [this.all[id].x - x0, this.all[id].y - y0];
      const along = (px * dx + py * dy) / length;
      const off = Math.abs(px * dy - py * dx) / length;
      if (off <= SNAP && along > 0 && along < length) stops.push({along: along / length, id});
    }
    stops.sort((a, b) => a.along - b.along);

    const edges: Edge[] = [];
    let last = {along: 0, id: from};
    for (const stop of [...stops, {along: 1, id: to}]) {
      const [a, b] = [last.along, stop.along];
      edges.push({
        segment: [x0 + dx * a, y0 + dy * a, x0 + dx * b, y0 + dy * b],
        from: last.id,
        to: stop.id,
      });
      last = stop;
    }
    return edges;
  }

  private put(map: Map<string, number[]>, key: string, id: number) {
    const list = map.get(key);
    if (list) list.push(id);
    else map.set(key, [id]);
  }
}
