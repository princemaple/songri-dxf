import {apply, conic, mapSegment, multiply, spline} from './curves';
import {type Item, type Tag, parseDxf} from './dxf-tags';
import {type Letters, type Line, formatText, layOut, plainText} from './dxf-text';
import {FILLED, joinRuns} from './geometry';
import type {LayerInfo, Marker, Matrix, PageContent, Rect, Segment, Shape, TextRun} from './model';

const POINTS_PER_MM = 72 / 25.4;
/** Millimetres per drawing unit, by $INSUNITS. */
const UNITS: Record<number, number> = {
  1: 25.4,
  2: 304.8,
  4: 1,
  5: 10,
  6: 1000,
  8: 0.0000254,
  9: 0.0254,
  10: 914.4,
  13: 0.001,
  14: 100,
};
const BLACK = '#000000';
/** Not part of what a drawing shows, so not worth a warning. */
const SILENT = new Set(['ATTDEF', 'VIEWPORT', 'SEQEND']);
const MAX_DEPTH = 16;

interface Layer extends LayerInfo {
  weight?: number;
  off: boolean;
  frozen: boolean;
}

/** What a block passes on to the entities in it. */
interface Context {
  m: Matrix;
  layer: string;
  color: string;
  dashed: boolean;
  weight?: number;
  depth: number;
}

interface Look {
  color: string;
  dashed: boolean;
  weight?: number;
  on: LayerInfo;
}

/** Reads the model space of a DXF as a page, 1:1, with a margin around it. */
export function readDxf(text: string, letters: Letters): PageContent {
  const dxf = parseDxf(text);
  const inModel = dxf.entities.filter(e => num(e, 67) !== 1);
  const onPaper = dxf.entities.filter(e => num(e, 67) === 1 && !SILENT.has(e.type));
  const unit = UNITS[Number(dxf.header.get('$INSUNITS') ?? 0)];
  const k = (unit ?? 1) * POINTS_PER_MM;

  const reader = new Reader(dxf.blocks, dxf.tables, letters);
  const root: Context = {m: [k, 0, 0, -k, 0, 0], layer: '0', color: BLACK, dashed: false, depth: 0};
  reader.drawAll(inModel, root);
  if (reader.isEmpty) reader.drawAll(onPaper, root);
  else if (onPaper.length) reader.skip('LAYOUT');
  if (dxf.hasClippedBlocks) reader.skip('XCLIP');

  const {shapes, texts, points, hasPatterns} = reader;
  const extent = extentOf(shapes, [...texts, ...points]);
  const [w, h] = [extent.x1 - extent.x0, extent.y1 - extent.y0];
  const margin = Math.max(w, h) * 0.02 + 1;
  move(shapes, texts, points, margin - extent.x0, margin - extent.y0);
  return {
    bounds: {x0: 0, y0: 0, x1: w + 2 * margin, y1: h + 2 * margin},
    extent: {x0: margin, y0: margin, x1: margin + w, y1: margin + h},
    shapes,
    texts,
    points,
    hasPatterns,
    annotations: 0,
    skipped: [...reader.skipped],
    unitless: unit === undefined,
  };
}

/** The page turned clockwise by quarter turns. */
export function turnPage(page: PageContent, turns: number): PageContent {
  if (!turns) return page;
  const {x1: w, y1: h} = page.bounds;
  const m: Matrix = (
    [
      [0, 1, -1, 0, h, 0],
      [-1, 0, 0, -1, w, h],
      [0, -1, 1, 0, 0, w],
    ] as Matrix[]
  )[turns - 1];
  const rect = (r: Rect): Rect => {
    const [ax, ay] = apply(m, r.x0, r.y0);
    const [bx, by] = apply(m, r.x1, r.y1);
    return {
      x0: Math.min(ax, bx),
      y0: Math.min(ay, by),
      x1: Math.max(ax, bx),
      y1: Math.max(ay, by),
    };
  };
  const all = (subpaths: Segment[][]) => subpaths.map(run => run.map(s => mapSegment(m, s)));
  return {
    ...page,
    bounds: rect(page.bounds),
    extent: page.extent && rect(page.extent),
    shapes: page.shapes.map(s => ({...s, subpaths: all(s.subpaths)})),
    points: page.points?.map(p => {
      const [x, y] = apply(m, p.x, p.y);
      return {...p, x, y};
    }),
    texts: page.texts.map(t => {
      const [x, y] = apply(m, t.x, t.y);
      return {
        ...t,
        x,
        y,
        angle: (t.angle - 90 * turns + 360) % 360,
        glyphs: t.glyphs && {...t.glyphs, matrix: multiply(m, t.glyphs.matrix)},
      };
    }),
  };
}

class Reader {
  readonly shapes: Shape[] = [];
  readonly texts: TextRun[] = [];
  readonly points: Marker[] = [];
  readonly skipped = new Map<string, number>();
  hasPatterns = false;

  private readonly blocks = new Map<string, {base: [number, number]; items: Item[]}>();
  private readonly layers = new Map<string, Layer>();
  private readonly infos = new Map<string, LayerInfo>();
  private readonly dashes = new Map<string, boolean>();
  private readonly styles = new Map<string, number>();

  constructor(
    blocks: {head: Item; items: Item[]}[],
    tables: Item[],
    private readonly letters: Letters,
  ) {
    for (const {head, items} of blocks) {
      this.blocks.set(key(str(head, 2)), {base: [num(head, 10), num(head, 20)], items});
    }
    for (const row of tables) {
      if (row.type === 'LTYPE') this.dashes.set(key(str(row, 2)), num(row, 73) > 0);
      if (row.type === 'STYLE') this.styles.set(key(str(row, 2)), num(row, 41, 1) || 1);
    }
    for (const row of tables) {
      if (row.type !== 'LAYER') continue;
      const color = num(row, 62, 7);
      this.layers.set(key(str(row, 2)), {
        name: str(row, 2).trim(),
        weight: weightOf(num(row, 370, -3)),
        color: has(row, 420) ? trueColor(num(row, 420)) : indexColor(Math.abs(color)),
        dashed: this.isDashed(str(row, 6)),
        off: color < 0,
        frozen: !!(num(row, 70) & 1),
      });
    }
  }

  get isEmpty() {
    return !this.shapes.length && !this.texts.length && !this.points.length;
  }

  skip(what: string) {
    this.skipped.set(what, (this.skipped.get(what) ?? 0) + 1);
  }

  drawAll(items: Item[], context: Context) {
    for (const item of items) this.draw(item, context);
  }

  /** One object per layer, as every shape carries it along. */
  private info(name: string): LayerInfo {
    let info = this.infos.get(key(name));
    if (!info) {
      const layer = this.layers.get(key(name));
      info = {
        name: layer?.name ?? name.trim(),
        color: layer?.color ?? BLACK,
        dashed: !!layer?.dashed,
      };
      this.infos.set(key(name), info);
    }
    return info;
  }

  private isDashed(name: string): boolean {
    return this.dashes.get(key(name)) ?? false;
  }

  private draw(e: Item, context: Context) {
    const own = str(e, 8) || '0';
    // What is on layer 0 in a block takes the layer the block is on.
    const layerName = own === '0' ? context.layer : own;
    const layer = this.layers.get(key(layerName));
    if (num(e, 60) === 1 || layer?.frozen || key(layerName) === 'DEFPOINTS') return;
    const isBlock = e.type === 'INSERT' || e.type === 'DIMENSION' || e.type === 'ACAD_TABLE';
    if (layer?.off && !isBlock) return;

    const index = num(e, 62, 256);
    const color = has(e, 420)
      ? trueColor(num(e, 420))
      : index === 0
        ? context.color
        : index === 256
          ? (layer?.color ?? BLACK)
          : indexColor(Math.abs(index));
    const line = key(str(e, 6) || 'BYLAYER');
    const dashed =
      line === 'BYLAYER'
        ? !!layer?.dashed
        : line === 'BYBLOCK'
          ? context.dashed
          : this.isDashed(line);
    const heavy = num(e, 370, -1);
    const weight = heavy === -1 ? layer?.weight : heavy === -2 ? context.weight : weightOf(heavy);
    const look = {color, dashed, weight, on: this.info(layerName)};
    const {m} = context;

    switch (e.type) {
      case 'POINT': {
        const [x, y] = apply(m, num(e, 10), num(e, 20));
        this.points.push({x, y, color, layer: look.on});
        break;
      }
      case 'LINE':
        this.stroke(m, [[[num(e, 10), num(e, 20), num(e, 11), num(e, 21)]]], look);
        break;
      case 'CIRCLE':
      case 'ARC': {
        const [from, to] = e.type === 'ARC' ? [num(e, 50), num(e, 51)] : [0, 360];
        const sweep = ((((to - from) % 360) + 360) % 360 || 360) * RADIANS;
        const r = num(e, 40);
        const run = conic(num(e, 10), num(e, 20), [r, 0], [0, r], from * RADIANS, sweep);
        this.stroke(this.own(e, m), [run], look);
        break;
      }
      case 'ELLIPSE': {
        const [ux, uy, ratio] = [num(e, 11), num(e, 21), num(e, 40, 1)];
        const [from, to] = [num(e, 41), num(e, 42, 2 * Math.PI)];
        const flip = num(e, 230, 1) < 0 ? -1 : 1;
        const minor: [number, number] = [-uy * ratio * flip, ux * ratio * flip];
        const sweep = to > from ? to - from : to - from + 2 * Math.PI;
        this.stroke(m, [conic(num(e, 10), num(e, 20), [ux, uy], minor, from, sweep)], look);
        break;
      }
      case 'SPLINE':
        this.stroke(m, [readSpline(e.tags)], look);
        break;
      case 'LWPOLYLINE':
        this.polyline(this.own(e, m), lightVertices(e), !!(num(e, 70) & 1), look);
        break;
      case 'POLYLINE': {
        const flags = num(e, 70);
        if (flags & (16 | 64)) {
          this.skip(e.type);
          break;
        }
        const [start, end] = [num(e, 40), num(e, 41)];
        const vertices = e.children
          // Leaves out the control points a smoothed polyline was made from.
          .filter(v => v.type === 'VERTEX' && !(num(v, 70) & 16))
          .map(v => ({
            x: num(v, 10),
            y: num(v, 20),
            start: num(v, 40, start),
            end: num(v, 41, end),
            bulge: num(v, 42),
          }));
        this.polyline(flags & 8 ? m : this.own(e, m), vertices, !!(flags & 1), look);
        break;
      }
      case 'LEADER':
        this.polyline(m, lightVertices(e), false, look);
        // The arrow is not in the file: its shape and size follow from the dimension style.
        if (num(e, 71, 1)) this.skip('LEADER_ARROW');
        break;
      case 'SOLID':
      case 'TRACE': {
        const at = (i: number): [number, number] => [num(e, 10 + i), num(e, 20 + i)];
        const last = has(e, 13) ? at(3) : at(2);
        this.fill(this.own(e, m), [polygon([at(0), at(1), last, at(2)])], look);
        break;
      }
      case 'HATCH':
        if (num(e, 70) !== 1) this.hasPatterns = true;
        else this.fill(this.own(e, m), readHatch(e.tags, this.own(e, m)), look, true);
        break;
      case 'TEXT':
      case 'ATTRIB':
        if (e.type === 'ATTRIB' && num(e, 70) & 1) break;
        this.text(e, this.own(e, m), look);
        break;
      case 'MTEXT':
        this.paragraphs(e, m, look);
        break;
      case 'INSERT':
        this.insert(e, {...context, layer: layerName, ...look});
        break;
      case 'DIMENSION':
      case 'ARC_DIMENSION':
      case 'LARGE_RADIAL_DIMENSION':
      case 'ACAD_TABLE': {
        // CAD programs keep a drawing of these in a block.
        const block = this.blocks.get(key(str(e, 2)));
        if (!block || context.depth > MAX_DEPTH) {
          this.skip(e.type);
          break;
        }
        const [x, y] = e.type === 'ACAD_TABLE' ? [num(e, 10), num(e, 20)] : [0, 0];
        const placed = multiply(m, [1, 0, 0, 1, x - block.base[0], y - block.base[1]]);
        const inner = {...look, m: placed, layer: layerName, depth: context.depth + 1};
        this.drawAll(block.items, inner);
        break;
      }
      default:
        if (!SILENT.has(e.type)) this.skip(e.type);
    }
  }

  private insert(e: Item, context: Context) {
    const block = this.blocks.get(key(str(e, 2)));
    if (!block || context.depth > MAX_DEPTH) {
      this.skip('INSERT');
      return;
    }
    const outer = this.own(e, context.m);
    const angle = num(e, 50) * RADIANS;
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const placed = multiply(outer, [c, s, -s, c, num(e, 10), num(e, 20)]);
    const [sx, sy] = [num(e, 41, 1) || 1, num(e, 42, 1) || 1];
    for (let row = 0; row < Math.max(1, num(e, 71, 1)); row++) {
      for (let column = 0; column < Math.max(1, num(e, 70, 1)); column++) {
        const [x, y] = [column * num(e, 44), row * num(e, 45)];
        const m = multiply(placed, [sx, 0, 0, sy, x - block.base[0] * sx, y - block.base[1] * sy]);
        this.drawAll(block.items, {...context, m, depth: context.depth + 1});
      }
    }
    // Attributes are already where they belong, in the coordinates around the block.
    const around = {...context, m: context.m};
    for (const child of e.children) if (child.type === 'ATTRIB') this.draw(child, around);
  }

  /** Flat entities may lie in a plane of their own, most often one seen from behind. */
  private own(e: Item, m: Matrix): Matrix {
    const [x, y, z] = [num(e, 210), num(e, 220), num(e, 230, 1)];
    if (!x && !y && z > 0) return m;
    const length = Math.hypot(x, y, z) || 1;
    const n = [x / length, y / length, z / length];
    const near = Math.abs(n[0]) < 1 / 64 && Math.abs(n[1]) < 1 / 64;
    const across = near ? [n[2], 0, -n[0]] : [-n[1], n[0], 0];
    const size = Math.hypot(...across);
    const a = across.map(v => v / size);
    const b = [n[1] * a[2] - n[2] * a[1], n[2] * a[0] - n[0] * a[2]];
    const up = num(e, 38) || num(e, 30);
    return multiply(m, [a[0], a[1], b[0], b[1], n[0] * up, n[1] * up]);
  }

  private stroke(m: Matrix, runs: Segment[][], {color, dashed, weight, on}: Look, width = 0) {
    const subpaths = runs.map(run => run.map(s => mapSegment(m, s))).filter(isDrawn);
    if (!subpaths.length) return;
    this.shapes.push({
      color,
      dashed,
      weight,
      layer: on,
      width: width * zoom(m),
      fill: false,
      cap: 'butt',
      join: 'miter',
      miterLimit: 10,
      evenOdd: false,
      subpaths,
      clip: null,
    });
  }

  /** @param placed whether the runs are in page coordinates already */
  private fill(m: Matrix, runs: Segment[][], {color, on}: Look, placed = false) {
    const subpaths = runs
      .map(run => (placed ? run : run.map(s => mapSegment(m, s))))
      .filter(isDrawn);
    if (subpaths.length) {
      this.shapes.push({...FILLED, color, layer: on, evenOdd: true, subpaths, clip: null});
    }
  }

  private polyline(m: Matrix, vertices: WideVertex[], closed: boolean, look: Look) {
    const count = vertices.length - (closed ? 0 : 1);
    const pieces = Array.from({length: Math.max(0, count)}, (_, i) => {
      const [a, b] = [vertices[i], vertices[(i + 1) % vertices.length]];
      return {a, b, run: bulged(a, b)};
    });
    if (!pieces.length) return;
    const width = vertices[0].start;
    if (pieces.every(({a}) => a.start === width && a.end === width)) {
      this.stroke(m, [pieces.flatMap(p => p.run)], look, width);
      return;
    }
    for (const {a, b, run} of pieces) {
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      if (a.start === a.end || a.bulge || !length) {
        this.stroke(m, [run], look, (a.start + a.end) / 2);
        continue;
      }
      // A piece that gets wider or narrower, such as an arrowhead.
      const [nx, ny] = [-(b.y - a.y) / length / 2, (b.x - a.x) / length / 2];
      const reach: [number, number][] = [
        [a.x + nx * a.start, a.y + ny * a.start],
        [b.x + nx * a.end, b.y + ny * a.end],
        [b.x - nx * a.end, b.y - ny * a.end],
        [a.x - nx * a.start, a.y - ny * a.start],
      ];
      this.fill(m, [polygon(reach)], look);
    }
  }

  private text(e: Item, m: Matrix, look: Look) {
    const value = plainText(str(e, 1));
    if (!value.trim()) return;
    const style = this.styles.get(key(str(e, 7) || 'STANDARD')) ?? 1;
    let [height, stretch] = [num(e, 40, 1), num(e, 41, style) || 1];
    const mirror = num(e, 71);
    const across = num(e, 72);
    const up = num(e, e.type === 'ATTRIB' ? 74 : 73);
    let angle = num(e, 50) * RADIANS;
    let [x, y] = [num(e, 10), num(e, 20)];
    const measure = () => layOut([[{value, height, stretch}]], this.letters)[0];
    let line = measure();
    let [dx, dy] = [0, 0];

    if ((across === 3 || across === 5) && has(e, 11)) {
      // Stretched between two points; "aligned" text grows as a whole, "fit" only in width.
      const [tx, ty] = [num(e, 11) - x, num(e, 21) - y];
      const factor = Math.hypot(tx, ty) / (line.width || 1);
      if (factor) {
        angle = Math.atan2(ty, tx);
        if (across === 3) height *= factor;
        else stretch *= factor;
        line = measure();
      }
    } else if ((across || up) && has(e, 11)) {
      [x, y] = [num(e, 11), num(e, 21)];
      dx = across === 1 || across === 4 ? -line.width / 2 : across === 2 ? -line.width : 0;
      dy = up === 3 ? -height : up === 2 || across === 4 ? -height / 2 : up === 1 ? height / 4 : 0;
    }
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const [fx, fy] = [mirror & 2 ? -1 : 1, mirror & 4 ? -1 : 1];
    const slant = Math.tan(num(e, 51) * RADIANS);
    const placed = multiply(multiply(m, [c, s, -s, c, x, y]), [fx, 0, slant * fx, fy, 0, 0]);
    this.line(line, multiply(placed, [1, 0, 0, 1, dx, dy]), look);
  }

  private paragraphs(e: Item, m: Matrix, look: Look) {
    const height = num(e, 40, 1);
    const stretch = this.styles.get(key(str(e, 7) || 'STANDARD')) ?? 1;
    const source = e.tags.filter(([code]) => code === 3 || code === 1).map(([, value]) => value);
    const rows = formatText(source.join(''), {height, stretch});
    const lines = layOut(rows, this.letters, num(e, 41));

    // The direction is in the coordinates of the drawing, also for text seen from behind.
    const angle = has(e, 11) ? Math.atan2(num(e, 21), num(e, 11)) : num(e, 50) * RADIANS;
    const outer = num(e, 230, 1) < 0 ? multiply(m, reflect(angle)) : m;
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    // Unlike other text, its position is in the coordinates of the drawing.
    const [x, y] = apply(m, num(e, 10), num(e, 20));
    const turned = multiply(outer, [c, s, -s, c, 0, 0]);
    const placed: Matrix = [turned[0], turned[1], turned[2], turned[3], x, y];

    const spacing = (5 / 3) * (num(e, 44, 1) || 1);
    const tall = lines.map(line => Math.max(...line.runs.map(r => r.height), 0) || height);
    const drops = tall.map((_, i) =>
      tall.slice(1, i + 1).reduce((sum, h) => sum + h * spacing, tall[0]),
    );
    const total = drops.at(-1) ?? 0;
    const place = num(e, 71, 1) - 1;
    const top = [0, total / 2, total][Math.floor(place / 3)] ?? 0;
    lines.forEach((line, i) => {
      const dx = -line.width * ([0, 0.5, 1][place % 3] ?? 0);
      this.line(line, multiply(placed, [1, 0, 0, 1, dx, top - drops[i]]), look);
    });
  }

  private line({runs}: Line, m: Matrix, look: Look) {
    for (const run of runs) {
      const t = multiply(m, [run.em * run.stretch, 0, 0, run.em, run.x, run.y]);
      const wide = Math.hypot(t[0], t[1]);
      if (!wide) continue;
      const size = Math.abs(t[0] * t[3] - t[1] * t[2]) / wide;
      const drawn = run.glyphs.filter(g => g.outline?.length);
      const glyphs = {
        outlines: drawn.map(g => g.outline!),
        offsets: drawn.map(g => g.x),
        matrix: t,
      };
      const isWhole = run.glyphs.every(g => g.outline);
      this.texts.push({
        x: t[4],
        y: t[5],
        size,
        stretch: wide / size,
        angle: ((Math.atan2(-t[1], t[0]) * 180) / Math.PI + 360) % 360,
        value: run.value,
        layer: look.on,
        outlines: null,
        glyphs: isWhole ? glyphs : null,
        color: run.color === undefined ? look.color : indexColor(run.color),
        clip: null,
      });
    }
  }
}

interface WideVertex {
  x: number;
  y: number;
  /** Width where the piece to the next vertex starts and ends. */
  start: number;
  end: number;
  bulge: number;
}

const RADIANS = Math.PI / 180;
const key = (name: string) => name.trim().toUpperCase();
/** Negative ones mean the default. */
const weightOf = (value: number) => (value >= 0 ? value : undefined);
const has = (e: Item, code: number) => e.tags.some(tag => tag[0] === code);
const str = (e: Item, code: number) => e.tags.find(tag => tag[0] === code)?.[1] ?? '';
function num(e: Item, code: number, fallback = 0): number {
  const tag = e.tags.find(t => t[0] === code);
  const value = tag ? Number(tag[1]) : fallback;
  return Number.isFinite(value) ? value : fallback;
}

/** Mirrors at a line through the origin. */
const reflect = (angle: number): Matrix => {
  const [c, s] = [Math.cos(2 * angle), Math.sin(2 * angle)];
  return [c, s, s, -c, 0, 0];
};
const zoom = (m: Matrix) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
const isDrawn = (run: Segment[]) =>
  run.length > 0 && run.every(s => s.every(v => Number.isFinite(v)));

const polygon = (points: [number, number][]): Segment[] =>
  points.map((p, i) => [...p, ...points[(i + 1) % points.length]]);

function lightVertices(e: Item): WideVertex[] {
  const width = num(e, 43);
  const out: WideVertex[] = [];
  for (const [code, value] of e.tags) {
    const last = out[out.length - 1];
    if (code === 10) out.push({x: Number(value), y: 0, start: width, end: width, bulge: 0});
    else if (!last) continue;
    else if (code === 20) last.y = Number(value);
    else if (code === 40 && e.type === 'LWPOLYLINE') last.start = Number(value);
    else if (code === 41 && e.type === 'LWPOLYLINE') last.end = Number(value);
    else if (code === 42) last.bulge = Number(value);
  }
  return out;
}

function bulged(a: {x: number; y: number; bulge: number}, b: {x: number; y: number}): Segment[] {
  if (a.x === b.x && a.y === b.y) return [];
  if (!a.bulge) return [[a.x, a.y, b.x, b.y]];
  const k = (1 - a.bulge * a.bulge) / (4 * a.bulge);
  const x = (a.x + b.x) / 2 - (b.y - a.y) * k;
  const y = (a.y + b.y) / 2 + (b.x - a.x) * k;
  const r = Math.hypot(a.x - x, a.y - y);
  const run = conic(x, y, [r, 0], [0, r], Math.atan2(a.y - y, a.x - x), 4 * Math.atan(a.bulge));
  // Rounding must not open the joints.
  run[0].splice(0, 2, a.x, a.y);
  run[run.length - 1].splice(6, 2, b.x, b.y);
  return run;
}

function readSpline(tags: Tag[]): Segment[] {
  const all = (code: number) => tags.filter(t => t[0] === code).map(t => Number(t[1]));
  const degree = all(71)[0] ?? 3;
  const [xs, ys] = [all(10), all(20)];
  if (xs.length) {
    return spline(
      degree,
      all(40),
      xs.map((x, i) => [x, ys[i]]),
      all(41),
    );
  }
  // Only the points it passes through: close to what CAD programs draw, though not exact.
  const [fx, fy] = [all(11), all(21)];
  const p = (i: number) => {
    const n = Math.min(fx.length - 1, Math.max(0, i));
    return [fx[n], fy[n]];
  };
  return fx.slice(1).map((_, i) => {
    const [[ax, ay], [bx, by], [cx, cy], [dx, dy]] = [p(i - 1), p(i), p(i + 1), p(i + 2)];
    const start = [bx + (cx - ax) / 6, by + (cy - ay) / 6];
    const end = [cx - (dx - bx) / 6, cy - (dy - by) / 6];
    return [bx, by, ...start, ...end, cx, cy];
  });
}

/** The closed edges of a filled area, on the page. */
function readHatch(tags: Tag[], m: Matrix): Segment[][] {
  let at = tags.findIndex(t => t[0] === 91);
  const paths = Number(tags[at]?.[1] ?? 0);
  at++;
  /** The value of the next tag if it has this code; optional ones may be missing. */
  const take = (code: number, fallback = 0) =>
    tags[at]?.[0] === code ? Number(tags[at++][1]) : fallback;
  const place = (run: Segment[]) => run.map(s => mapSegment(m, s));

  const out: Segment[][] = [];
  for (let n = 0; n < paths && at < tags.length; n++) {
    const flags = take(92);
    if (flags & 2) {
      take(72);
      take(73);
      const count = take(93);
      const vertices = Array.from({length: count}, () => ({
        x: take(10),
        y: take(20),
        bulge: take(42),
      }));
      out.push(place(vertices.flatMap((v, i) => bulged(v, vertices[(i + 1) % count]))));
    } else {
      const edges: Segment[][] = [];
      const count = take(93);
      for (let i = 0; i < count; i++) {
        const type = take(72);
        if (type === 1) {
          edges.push([[take(10), take(20), take(11), take(21)]]);
        } else if (type === 2 || type === 3) {
          const [x, y] = [take(10), take(20)];
          const u: [number, number] = type === 3 ? [take(11), take(21)] : [0, 0];
          const size = take(40);
          if (type === 2) u[0] = size;
          const ratio = type === 3 ? size : 1;
          const [from, to] = [take(50), take(51)].map(a => ellipseAngle(a * RADIANS, ratio));
          // Clockwise arcs have their angles counted the other way round.
          const way = take(73, 1) ? 1 : -1;
          edges.push(conic(x, y, u, [-u[1] * ratio * way, u[0] * ratio * way], from, to - from));
        } else if (type === 4) {
          const start = at;
          const degree = take(94);
          const [rational] = [take(73), take(74)];
          const [knotCount, pointCount] = [take(95), take(96)];
          const knots = Array.from({length: knotCount}, () => take(40));
          const weights: number[] = [];
          const points = Array.from({length: pointCount}, (): [number, number] => {
            const point: [number, number] = [take(10), take(20)];
            if (rational || tags[at]?.[0] === 42) weights.push(take(42, 1));
            return point;
          });
          for (let fits = take(97); fits > 0; fits--) void [take(11), take(21)];
          void [take(12), take(22), take(13), take(23)];
          edges.push(spline(degree, knots, points, weights));
          if (at === start) return out;
        } else return out;
      }
      out.push(...joinRuns(edges.map(place).filter(isDrawn)).map(close));
    }
    for (let sources = take(97); sources > 0; sources--) take(330);
  }
  return out;
}

/** Hatches give the direction seen from the centre, but an ellipse is drawn by its own angle. */
function ellipseAngle(direction: number, ratio: number): number {
  if (ratio === 1 || !ratio) return direction;
  const angle = Math.atan2(Math.sin(direction) / ratio, Math.cos(direction));
  return angle + 2 * Math.PI * Math.round((direction - angle) / (2 * Math.PI));
}

function close(run: Segment[]): Segment[] {
  const [first, last] = [run[0], run[run.length - 1]];
  const [x, y] = last.slice(-2);
  return Math.hypot(first[0] - x, first[1] - y) > 1e-4 ? [...run, [x, y, first[0], first[1]]] : run;
}

function trueColor(value: number): string {
  const hex = `#${(value & 0xffffff).toString(16).padStart(6, '0')}`;
  return hex === '#ffffff' ? BLACK : hex;
}

/** AutoCAD's numbered colours. White, meant for a dark background, becomes black. */
export function indexColor(index: number): string {
  const fixed = ['#000000', '#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff'];
  if (index < 7) return fixed[index];
  if (index === 8 || index === 9) return index === 8 ? '#808080' : '#c0c0c0';
  if (index < 10 || index >= 255) return BLACK;
  const hex = (rgb: number[]) =>
    '#' + rgb.map(v => Math.floor(v).toString(16).padStart(2, '0')).join('');
  if (index >= 250) {
    const grey = [51, 80, 105, 130, 190][index - 250];
    return hex([grey, grey, grey]);
  }
  const shade = [255, 165, 127, 76, 38][Math.floor((index % 10) / 2)];
  const hue = (Math.floor(index / 10) - 1) / 4;
  return hex(
    [0, 4, 2].map(offset => {
      const strength = Math.min(1, Math.max(0, Math.abs(((hue + offset) % 6) - 3) - 1));
      return shade * (index % 2 ? (1 + strength) / 2 : strength);
    }),
  );
}

function extentOf(shapes: Shape[], places: (TextRun | Marker)[]): Rect {
  const r = {x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity};
  const add = (x: number, y: number) => {
    r.x0 = Math.min(r.x0, x);
    r.x1 = Math.max(r.x1, x);
    r.y0 = Math.min(r.y0, y);
    r.y1 = Math.max(r.y1, y);
  };
  for (const shape of shapes) {
    for (const run of shape.subpaths) {
      for (const s of run) {
        if (s.length === 4) {
          add(s[0], s[1]);
          add(s[2], s[3]);
        } else for (const p of along(s)) add(...p);
      }
    }
  }
  const known = new Map<Segment[][], {points: [number, number][]; corners: [number, number][]}>();
  for (const place of places) {
    add(place.x, place.y);
    const glyphs = 'glyphs' in place && place.glyphs;
    if (!glyphs) continue;
    glyphs.outlines.forEach((outline, i) => {
      let letter = known.get(outline);
      if (!letter) {
        const points = outline.flat().flatMap(along);
        const [xs, ys] = [points.map(p => p[0]), points.map(p => p[1])];
        const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
        const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
        const corners: [number, number][] = [
          [x0, y0],
          [x1, y0],
          [x1, y1],
          [x0, y1],
        ];
        known.set(outline, (letter = {points, corners}));
      }
      const at = ([x, y]: [number, number]) => apply(glyphs.matrix, x + glyphs.offsets[i], y);
      const isInside = letter.corners.every(corner => {
        const [x, y] = at(corner);
        return x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1;
      });
      // Only the few letters at the edge need a closer look.
      if (!isInside) for (const point of letter.points) add(...at(point));
    });
  }
  return r.x0 <= r.x1 ? r : {x0: 0, y0: 0, x1: 100, y1: 100};
}

/** Points on a segment that show how far it reaches; the control points of a curve lie outside it. */
function along(s: Segment): [number, number][] {
  if (s.length === 4) {
    return [
      [s[0], s[1]],
      [s[2], s[3]],
    ];
  }
  return Array.from({length: 9}, (_, t) => {
    const [a, b] = [t / 8, 1 - t / 8];
    const w = [b * b * b, 3 * b * b * a, 3 * b * a * a, a * a * a];
    return [
      w[0] * s[0] + w[1] * s[2] + w[2] * s[4] + w[3] * s[6],
      w[0] * s[1] + w[1] * s[3] + w[2] * s[5] + w[3] * s[7],
    ];
  });
}

/** To the top left, as drawings can be kilometres away from their origin. */
function move(shapes: Shape[], texts: TextRun[], points: Marker[], dx: number, dy: number) {
  for (const {subpaths} of shapes) {
    for (const run of subpaths) {
      for (const s of run) for (let i = 0; i < s.length; i++) s[i] += i % 2 ? dy : dx;
    }
  }
  for (const place of [...texts, ...points]) {
    place.x += dx;
    place.y += dy;
  }
  for (const {glyphs} of texts) {
    if (!glyphs) continue;
    glyphs.matrix[4] += dx;
    glyphs.matrix[5] += dy;
  }
}
