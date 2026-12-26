import type {Matrix, Segment, TextRun} from './model';

type Point = [number, number];

/** The matrix that first applies `n`, then `m`. */
export const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

export const apply = (m: Matrix, x: number, y: number): Point => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];

export const mapSegment = (m: Matrix, s: Segment): Segment =>
  s.map((v, i) => (i % 2 ? m[1] * s[i - 1] + m[3] * v + m[5] : m[0] * v + m[2] * s[i + 1] + m[4]));

/** The outlines of every letter where it stands on the page, or null if the font has none. */
export const outlinesOf = ({outlines, glyphs}: TextRun): Segment[][][] | null =>
  glyphs
    ? glyphs.outlines.map((outline, i) => {
        const matrix = multiply(glyphs.matrix, [1, 0, 0, 1, glyphs.offsets[i], 0]);
        return outline.map(run => run.map(s => mapSegment(matrix, s)));
      })
    : outlines;

/** Part of an ellipse with half axes u and v, as Béziers of at most a quarter turn. */
export function conic(
  x: number,
  y: number,
  u: Point,
  v: Point,
  start: number,
  sweep: number,
): Segment[] {
  const count = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-6));
  const step = sweep / count;
  const k = (4 / 3) * Math.tan(step / 4);
  const at = (c: number, s: number): Point => [x + u[0] * c + v[0] * s, y + u[1] * c + v[1] * s];
  return Array.from({length: count}, (_, i) => {
    const [a, b] = [start + i * step, start + (i + 1) * step];
    const [ca, sa, cb, sb] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b)];
    return [
      ...at(ca, sa),
      ...at(ca - k * sa, sa + k * ca),
      ...at(cb + k * sb, sb - k * cb),
      ...at(cb, sb),
    ];
  });
}

/** A B-spline as Béziers: exact up to degree 3 without weights, otherwise very close. */
export function spline(
  degree: number,
  knots: number[],
  points: Point[],
  weights: number[] = [],
): Segment[] {
  if (degree < 1 || points.length <= degree || knots.length < points.length + degree + 1) return [];
  const rational = weights.length === points.length && weights.some(w => w !== weights[0]);
  const poles = points.map(([x, y], i) => {
    const w = rational ? weights[i] : 1;
    return [x * w, y * w, w];
  });
  const slopes = poles.slice(1).map((p, i) => {
    const span = knots[i + degree + 1] - knots[i + 1];
    return p.map((v, n) => (span ? (degree * (v - poles[i][n])) / span : 0));
  });
  /** Place and direction, seen from inside the given knot span. */
  const at = (t: number, span: number) => {
    const [x, y, w] = deBoor(degree, knots, poles, t, span);
    const [dx, dy, dw] = deBoor(degree - 1, knots.slice(1), slopes, t, span - 1);
    const [px, py] = [x / w, y / w];
    return {x: px, y: py, dx: (dx - px * dw) / w, dy: (dy - py * dw) / w};
  };

  const parts = rational || degree > 3 ? 4 : 1;
  const out: Segment[] = [];
  for (let span = degree; span < points.length; span++) {
    const size = (knots[span + 1] - knots[span]) / parts;
    if (size <= 0) continue;
    for (let i = 0; i < parts; i++) {
      const a = at(knots[span] + i * size, span);
      const b = at(knots[span] + (i + 1) * size, span);
      out.push(
        degree === 1
          ? [a.x, a.y, b.x, b.y]
          : [
              a.x,
              a.y,
              a.x + (a.dx * size) / 3,
              a.y + (a.dy * size) / 3,
              b.x - (b.dx * size) / 3,
              b.y - (b.dy * size) / 3,
              b.x,
              b.y,
            ],
      );
    }
  }
  return out;
}

function deBoor(degree: number, knots: number[], poles: number[][], t: number, span: number) {
  const d = Array.from({length: degree + 1}, (_, i) => poles[span - degree + i]);
  for (let r = 1; r <= degree; r++) {
    for (let j = degree; j >= r; j--) {
      const i = span - degree + j;
      const width = knots[i + degree - r + 1] - knots[i];
      const a = width ? (t - knots[i]) / width : 0;
      d[j] = d[j].map((v, n) => (1 - a) * d[j - 1][n] + a * v);
    }
  }
  return d[degree];
}
