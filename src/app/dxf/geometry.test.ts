import {describe, expect, test} from 'bun:test';

import {findFrame} from './frame';
import {ConvertOptions, clipRun, convert} from './geometry';
import type {PageContent, Rect, Segment, Shape} from './model';
import {parsePath} from './svg-path';
import {writeDxf} from './write';

const K = 0.5522847498;
const quarter = (cx: number, cy: number, r: number, turn: number): Segment => {
  const [c, s] = [
    Math.round(Math.cos((turn * Math.PI) / 2)),
    Math.round(Math.sin((turn * Math.PI) / 2)),
  ];
  return [1, 0, 1, K, K, 1, 0, 1].flatMap((_, i, p) =>
    i % 2 ? [] : [cx + r * (p[i] * c - p[i + 1] * s), cy + r * (p[i] * s + p[i + 1] * c)],
  );
};
const circle = (cx: number, cy: number, r: number) => [0, 1, 2, 3].map(t => quarter(cx, cy, r, t));

const shape = (subpaths: Segment[][], more: Partial<Shape> = {}): Shape => ({
  color: '#000000',
  width: 1,
  dashed: false,
  fill: false,
  clip: null,
  cap: 'butt',
  join: 'miter',
  miterLimit: 10,
  evenOdd: false,
  subpaths,
  ...more,
});
const page = (...shapes: Shape[]): PageContent => ({
  bounds: {x0: 0, y0: 0, x1: 100, y1: 100},
  shapes,
  texts: [],
  hasPatterns: false,
  annotations: 0,
});
const box: Rect = {x0: 0, y0: 0, x1: 100, y1: 100};
const all: ConvertOptions = {
  cut: true,
  fills: true,
  text: true,
  textOutlines: true,
  solid: false,
  thick: false,
  round: true,
};

describe('clipping', () => {
  test('cuts a line at both edges', () => {
    const [[line]] = clipRun([[-10, 50, 110, 50]], box);
    line.forEach((v, i) => expect(v).toBeCloseTo([0, 50, 100, 50][i], 6));
  });

  test('drops what is outside and keeps lines on the very edge', () => {
    expect(clipRun([[-10, -5, 110, -5]], box)).toEqual([]);
    expect(clipRun([[0, 0, 100, 0]], box)).toEqual([[[0, 0, 100, 0]]]);
  });

  test('splits a run that leaves and comes back', () => {
    const run = [
      [50, 50, 150, 50],
      [150, 50, 150, 80],
      [150, 80, 50, 80],
    ];
    expect(clipRun(run, box)).toHaveLength(2);
  });

  test('a cut curve stays on the original curve', () => {
    const entities = convert(page(shape([circle(0, 100, 40)])), box, all);
    expect(entities).toHaveLength(1);
    const [arc] = entities;
    if (arc.type !== 'arc') throw new Error(arc.type);
    expect(arc.r).toBeCloseTo(40, 1);
    expect(arc.x).toBeCloseTo(0, 1);
    expect(arc.y).toBeCloseTo(0, 1);
    expect(arc.start).toBeCloseTo(0, 1);
    expect(arc.end).toBeCloseTo(90, 1);
  });

  test('without cutting, keeps a touched outline whole', () => {
    const entities = convert(page(shape([circle(0, 50, 10)])), box, {...all, cut: false});
    expect(entities.map(e => e.type)).toEqual(['circle']);
  });

  test('respects what the PDF itself hides', () => {
    const hidden = shape([[[10, 10, 90, 10]]], {clip: {x0: 20, y0: 0, x1: 30, y1: 50}});
    const [line] = convert(page(hidden), box, {...all, cut: false});
    if (line.type !== 'polyline') throw new Error(line.type);
    expect(line.vertices.map(v => Math.round(v.x))).toEqual([20, 30]);
  });
});

describe('recognising shapes', () => {
  test('four Béziers become a circle, with y pointing up', () => {
    const [c] = convert(page(shape([circle(30, 20, 10)])), box, all);
    if (c.type !== 'circle') throw new Error(c.type);
    expect([c.x, c.y, c.r].map(v => Math.round(v * 100) / 100)).toEqual([30, 80, 10]);
  });

  test('an ellipse does not become a circle', () => {
    const ellipse = circle(50, 50, 20).map(s => s.map((v, i) => (i % 2 ? v / 2 : v)));
    const [e] = convert(page(shape([ellipse])), box, all);
    if (e.type !== 'polyline') throw new Error(e.type);
    expect(e.closed).toBe(true);
    for (const v of e.vertices) {
      expect(Math.abs(Math.hypot((v.x - 50) / 20, (v.y - 75) / 10) - 1)).toBeLessThan(0.002);
    }
  });

  test('separate lines join into one closed outline', () => {
    const sides = [
      [10, 10, 20, 10],
      [20, 20, 20, 10],
      [20, 20, 10, 20],
      [10, 10, 10, 20],
    ];
    const entities = convert(page(...sides.map(s => shape([[s]]))), box, all);
    expect(entities).toHaveLength(1);
    expect(entities[0]).toMatchObject({type: 'polyline', closed: true});
  });

  test('three lines that meet stay separate, and repeats are dropped', () => {
    const lines = [
      [50, 50, 10, 50],
      [50, 50, 90, 50],
      [50, 50, 50, 90],
      [50, 90, 50, 50],
    ];
    expect(convert(page(...lines.map(s => shape([[s]]))), box, all)).toHaveLength(3);
  });

  test('closed shapes that touch at a point stay apart', () => {
    const square = (o: number) => [
      [o, o, o + 10, o],
      [o + 10, o, o + 10, o + 10],
      [o + 10, o + 10, o, o + 10],
      [o, o + 10, o, o],
    ];
    const entities = convert(page(shape([square(10), square(20)])), box, all);
    expect(entities).toHaveLength(2);
  });
});

test('a solid split into triangles comes out as one outline', () => {
  const [a, b, c, d] = [
    [10, 10],
    [30, 10],
    [30, 30],
    [10, 30],
  ];
  const triangle = (...p: number[][]) =>
    shape([p.map((from, i) => [...from, ...p[(i + 1) % 3]])], {fill: true, width: 0});
  // One of them twice, as some programs do.
  const entities = convert(page(triangle(a, b, c), triangle(a, c, d), triangle(a, c, d)), box, all);
  expect(entities).toHaveLength(1);
  const [square] = entities;
  if (square.type !== 'polyline') throw new Error(square.type);
  expect(square.closed).toBe(true);
  expect(square.vertices).toHaveLength(4);
});

const solid = (...corners: number[][]) =>
  corners.map((from, i) => [...from, ...corners[(i + 1) % corners.length]]);
const filled = (...subpaths: Segment[][]) => shape(subpaths, {fill: true, width: 0});
const corners = (entities: ReturnType<typeof convert>) =>
  entities.map(e => (e.type === 'polyline' && e.closed ? e.vertices.length : e.type));

test('strips that meet along part of an edge merge, and the hole stays', () => {
  // A square frame made of four bars; the side bars touch only part of the top and bottom ones.
  const frame = page(
    filled(solid([10, 10], [50, 10], [50, 15], [10, 15])),
    filled(solid([10, 45], [10, 50], [50, 50], [50, 45])),
    filled(solid([10, 15], [15, 15], [15, 45], [10, 45])),
    filled(solid([45, 15], [50, 15], [50, 45], [45, 45])),
  );
  expect(corners(convert(frame, box, all))).toEqual([4, 4]);
});

test('a piece without thickness does not break the outline it lies on', () => {
  const flat = page(
    filled(solid([10, 10], [50, 10], [50, 40], [10, 40])),
    filled(solid([20, 10], [30, 10], [40, 10])),
  );
  expect(corners(convert(flat, box, all))).toEqual([4]);
});

test('two halves of a disc merge into a circle', () => {
  const [a, b, c, d] = circle(50, 50, 20);
  const halves = page(filled([a, b, [30, 50, 70, 50]]), filled([c, d, [70, 50, 30, 50]]));
  expect(convert(halves, box, all).map(e => e.type)).toEqual(['circle']);
});

test('a filled ring keeps both of its edges', () => {
  const ring = page(filled(circle(50, 50, 20), circle(50, 50, 10)));
  expect(convert(ring, box, all).map(e => e.type)).toEqual(['circle', 'circle']);
});

test('the DXF is in millimetres and at the given ratio', () => {
  const text = writeDxf(convert(page(shape([[[0, 100, 72, 100]]])), box, all), 2, {
    width: 100,
    height: 100,
  });
  const lines = text.split(/\r?\n/).map(l => l.trim());
  const start = lines.lastIndexOf('AcDbLine');
  expect(Number(lines[lines.indexOf('11', start) + 1])).toBeCloseTo(50.8, 6);
});

test('reads the path data of a glyph', () => {
  expect(parsePath('M.5 .25H1V-1.5L0 0ZM2 2C2 3 3 3 3 2 3 1 2 1 2 2Z')).toEqual([
    [
      [0.5, 0.25, 1, 0.25],
      [1, 0.25, 1, -1.5],
      [1, -1.5, 0, 0],
      [0, 0, 0.5, 0.25],
    ],
    [
      [2, 2, 2, 3, 3, 3, 3, 2],
      [3, 2, 3, 1, 2, 1, 2, 2],
    ],
  ]);
});

test('text becomes outlines, or stays text when asked to or without outlines', () => {
  const run = {x: 10, y: 50, size: 10, angle: 0, value: 'I', color: '#000000', clip: null};
  const letter = solid([10, 40], [12, 40], [12, 50], [10, 50]);
  const types = (outlines: Segment[][][] | null, textOutlines: boolean) =>
    convert({...page(), texts: [{...run, outlines}]}, box, {...all, textOutlines}).map(e => e.type);
  expect(types([[letter]], true)).toEqual(['polyline']);
  expect(types([[letter]], false)).toEqual(['text']);
  expect(types(null, true)).toEqual(['text']);
});

describe('thick lines', () => {
  const thick = {...all, thick: true};
  const extent = (entities: ReturnType<typeof convert>) =>
    entities.map(e => {
      if (e.type !== 'polyline') return e.type;
      const [xs, ys] = [e.vertices.map(v => v.x), e.vertices.map(v => v.y)];
      const size = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
      return [e.closed, ...size.map(v => Math.round(v * 100) / 100)];
    });

  test('a square drawn as four lines gets an inner and an outer edge', () => {
    const sides = solid([20, 20], [60, 20], [60, 60], [20, 60]).map(s => shape([[s]], {width: 2}));
    expect(extent(convert(page(...sides), box, thick)).sort()).toEqual([
      [true, 38, 38],
      [true, 42, 42],
    ]);
  });

  test('line ends follow the drawing', () => {
    const line = (cap: Shape['cap']) => page(shape([[[20, 50, 60, 50]]], {width: 4, cap}));
    expect(extent(convert(line('butt'), box, thick))).toEqual([[true, 40, 4]]);
    expect(extent(convert(line('square'), box, thick))).toEqual([[true, 44, 4]]);
  });

  test('a circle becomes two true circles', () => {
    const entities = convert(page(shape([circle(50, 50, 20)], {width: 2})), box, thick);
    const radii = entities.map(e => (e.type === 'circle' ? Math.round(e.r * 100) / 100 : e.type));
    expect(radii).toEqual([21, 19]);
  });

  test('thin and dashed lines stay lines', () => {
    const thin = shape([[[20, 50, 60, 50]]], {width: 0.2});
    const dashed = shape([[[20, 60, 60, 60]]], {width: 2, dashed: true});
    const entities = convert(page(thin, dashed), box, thick);
    expect(entities.map(e => e.style.fill)).toEqual([false, false]);
  });
});

describe('finding the frame around a point', () => {
  const rounded = (r: Rect | null) =>
    r && [r.x0, r.y0, r.x1, r.y1].map(v => Math.round(v * 10) / 10);
  const frame = (x0: number, y0: number, x1: number, y1: number, width = 2) =>
    shape([solid([x0, y0], [x1, y0], [x1, y1], [x0, y1])], {width});

  test('takes the inner edge of the innermost box', () => {
    const boxes = page(frame(5, 5, 95, 95), frame(20, 20, 60, 60));
    expect(rounded(findFrame(boxes, 40, 40, 3))).toEqual([21, 21, 59, 59]);
    expect(rounded(findFrame(boxes, 80, 80, 3))).toEqual([6, 6, 94, 94]);
    expect(findFrame(boxes, 98, 98, 3)).toBeNull();
  });

  test('works on a table cell and skips tiny boxes', () => {
    const lines = [
      [10, 10, 90, 10],
      [10, 30, 90, 30],
      [10, 50, 90, 50],
      [10, 10, 10, 50],
      [40, 10, 40, 30],
      [40, 30, 40, 50],
      [90, 10, 90, 50],
    ].map(s => shape([[s]], {width: 0}));
    const table = page(...lines, frame(60, 40, 62, 42, 0));
    expect(rounded(findFrame(table, 61, 41, 3))).toEqual([40, 30, 90, 50]);
  });

  test('leaves the frame itself out of the result', () => {
    const content = page(frame(10, 10, 90, 90), shape([[[30, 50, 60, 50]]]));
    const inside = findFrame(content, 50, 40, 3)!;
    for (const thick of [false, true]) {
      expect(convert(content, inside, {...all, thick})).toHaveLength(1);
    }
  });

  test('three sides are not a frame', () => {
    const open = [
      [10, 10, 90, 10],
      [10, 10, 10, 90],
      [90, 10, 90, 90],
    ];
    expect(findFrame(page(...open.map(s => shape([[s]]))), 50, 50, 3)).toBeNull();
  });
});

describe('solid fills', () => {
  const solidly = {...all, solid: true};
  const loops = (content: PageContent, area = box, options = solidly) =>
    convert(content, area, options).map(e => (e.type === 'solid' ? e.loops.length : e.type));
  const square = (from: number, to: number) =>
    solid([from, from], [to, from], [to, to], [from, to]);
  const backwards = (from: number, to: number) =>
    solid([from, from], [from, to], [to, to], [to, from]);

  test('a letter with a hole is one fill with two loops, without an outline', () => {
    expect(loops(page(filled(square(10, 50), backwards(20, 40))))).toEqual([2]);
  });

  test('a shape inside a hole is a fill of its own', () => {
    const rings = {...page(filled(square(10, 90), square(20, 80), square(30, 70), square(40, 60)))};
    rings.shapes[0].evenOdd = true;
    expect(loops(rings)).toEqual([2, 2]);
  });

  test('a hole that touches the edge and is drawn in one go with it stays a hole', () => {
    // Around the square, and from its top left corner around a triangle inside it.
    const tied = solid([10, 10], [50, 10], [50, 50], [10, 50], [10, 10], [20, 40], [40, 20]);
    const [fill] = convert(page(filled(tied)), box, solidly);
    if (fill.type !== 'solid') throw new Error(fill.type);
    expect(fill.loops.map(loop => loop.length).sort()).toEqual([3, 4]);
  });

  test('shapes that lie apart are filled apart', () => {
    expect(loops(page(filled(square(10, 20), square(50, 60))))).toEqual([1, 1]);
  });

  test('follows the fill rule of the PDF', () => {
    // Both squares run the same way, so only even-odd leaves a hole.
    const shapes = filled(square(10, 50), square(20, 40), square(60, 70));
    expect(loops(page(shapes))).toEqual([1, 1]);
    expect(loops(page({...shapes, evenOdd: true}))).toEqual([2, 1]);
  });

  test('a fill cut by the box is closed along its edge', () => {
    const [cut] = convert(page(filled(square(-20, 30))), box, solidly);
    if (cut.type !== 'solid') throw new Error(cut.type);
    const xs = cut.loops[0].map(v => Math.round(v.x));
    const ys = cut.loops[0].map(v => Math.round(v.y));
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([
      0, 30, 70, 100,
    ]);
    const whole = convert(page(filled(square(-20, 30))), box, {...solidly, cut: false});
    expect(whole[0].type === 'solid' && Math.min(...whole[0].loops[0].map(v => v.x))).toBe(-20);
  });

  test('lines stay single lines and carry their width', () => {
    const entities = convert(page(shape([[[20, 50, 60, 50]]], {width: 2})), box, solidly);
    expect(entities.map(e => e.type)).toEqual(['polyline']);
    const text = writeDxf(entities, 1, {width: 100, height: 100}, true).replace(/\r/g, '');
    expect(Number(/AcDbPolyline[\s\S]*?\n\s*43\n([\d.]+)/.exec(text)?.[1])).toBeCloseTo(0.7056, 3);
  });
});

describe('round lines among solid fills', () => {
  const solidly = {...all, solid: true};
  const round = {width: 4, cap: 'round', join: 'round'} as const;
  const types = (...shapes: Shape[]) => convert(page(...shapes), box, solidly).map(e => e.type);
  const line = [[20, 50, 60, 50]];

  test('round ends become part of a fill', () => {
    const [fill] = convert(page(shape([line], round)), box, solidly);
    if (fill.type !== 'solid') throw new Error(fill.type);
    const xs = fill.loops[0].map(v => v.x);
    expect(Math.min(...xs)).toBeCloseTo(18, 1);
    expect(Math.max(...xs)).toBeCloseTo(62, 1);
  });

  test('a dot, which is a round line without length, is kept', () => {
    expect(types(shape([[[50, 50, 50, 50]]], round))).toEqual(['solid']);
  });

  test('round corners count, smooth curves and closed circles stay lines', () => {
    const square = solid([20, 20], [60, 20], [60, 60], [20, 60]);
    expect(types(shape([square], round))).toEqual(['solid']);
    expect(types(shape([circle(50, 50, 20)], round))).toEqual(['circle']);
    const arc = [quarter(50, 50, 20, 0), quarter(50, 50, 20, 1)];
    expect(types(shape([arc], {...round, cap: 'butt'}))).toEqual(['arc']);
  });

  test('thin and dashed lines stay lines', () => {
    expect(types(shape([line], {...round, width: 0.2}))).toEqual(['polyline']);
    expect(types(shape([line], {...round, dashed: true}))).toEqual(['polyline']);
  });

  test('stay single lines with a width when asked to', () => {
    const [entity] = convert(page(shape([line], round)), box, {...solidly, round: false});
    expect([entity.type, entity.style.width]).toEqual(['polyline', 4]);
  });

  test('do not mix with the outlines of all thick lines', () => {
    const content = page(shape([line], {width: 4}), shape([circle(50, 50, 20)], round));
    const count = (options: ConvertOptions) =>
      convert(content, box, options).filter(e => e.style.fill).length;
    expect(count(solidly)).toBe(0);
    expect(count({...all, thick: true})).toBe(3);
    expect(count(solidly)).toBe(0);
  });
});

test('the DXF opens on the whole selection, with smooth circles', () => {
  const view = (width: number, height: number) => {
    const text = writeDxf(convert(page(shape([[[0, 50, 9, 50]]])), box, all), 1, {width, height});
    const lines = text.split(/\r?\n/).map(l => l.trim());
    const start = lines.indexOf('AcDbViewportTableRecord') + 1;
    const pairs = lines.slice(start, lines.indexOf('ENDTAB', start));
    const values = new Map<string, number>();
    for (let i = 0; i < pairs.length; i += 2) values.set(pairs[i], Number(pairs[i + 1]));
    return [12, 22, 40, 72].map(code => values.get(String(code)));
  };
  const mm = 25.4 / 72;
  const wide = view(300, 60);
  [150 * mm, 30 * mm, 220 * mm, 20000].forEach((v, i) => expect(wide[i]).toBeCloseTo(v, 6));
  expect(view(60, 300)[2]).toBeCloseTo(330 * mm, 6);
});

describe('curves on huge drawings', () => {
  const pointsOf = (curve: Segment, size: number) => {
    const area = {x0: 0, y0: 0, x1: size, y1: size};
    const [e] = convert({...page(shape([[curve]])), bounds: area}, area, all);
    return e.type === 'polyline' ? e.vertices.length : 0;
  };

  test('take fewer points, but stay round', () => {
    const letter: Segment = [100, 100, 100, 1500, 400, 1900, 1900, 2000];
    const [fine, coarse] = [pointsOf(letter, 5000), pointsOf(letter, 3e6)];
    expect(coarse).toBeLessThan(fine / 5);
    expect(coarse).toBeGreaterThan(10);
  });

  test('stay as they are when small, however far away the rest of the drawing is', () => {
    const small: Segment = [10, 10, 10, 12, 11, 13, 15, 13];
    expect(pointsOf(small, 3e6)).toBe(pointsOf(small, 100));
  });
});
