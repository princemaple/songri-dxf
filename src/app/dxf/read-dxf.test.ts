import {describe, expect, test} from 'bun:test';

import {outlinesOf} from './curves';
import {decodeDxf} from './dxf-tags';
import type {Letters} from './dxf-text';
import {convert} from './geometry';
import type {PageContent} from './model';
import {pack, unpack} from './pack';
import {indexColor, readDxf, turnPage} from './read-dxf';
import {writeDxf} from './write';

const MM = 72 / 25.4;
/** Every letter is a box, half an em wide. */
const letters: Letters = () => ({
  outline: [
    [
      [0, 0, 0.4, 0],
      [0.4, 0, 0.4, 0.72],
      [0.4, 0.72, 0, 0.72],
      [0, 0.72, 0, 0],
    ],
  ],
  advance: 0.5,
});

type Tags = (string | number)[];
const section = (name: string, ...items: Tags[]) => [
  0,
  'SECTION',
  2,
  name,
  ...items.flat(),
  0,
  'ENDSEC',
];
const file = (entities: Tags[], {blocks = [] as Tags[], tables = [] as Tags[], units = 4} = {}) =>
  [
    ...section('HEADER', [9, '$CMLSTYLE', 2, 'Standard', 9, '$INSUNITS', 70, units]),
    ...section('TABLES', ...tables),
    ...section('BLOCKS', ...blocks),
    ...section('ENTITIES', ...entities),
    0,
    'EOF',
  ].join('\n');
const open = (...args: Parameters<typeof file>) => readDxf(file(...args), letters);

const options = {
  cut: true,
  fills: true,
  text: true,
  textOutlines: false,
  solid: true,
  thick: false,
  round: true,
};
const everything = (page: PageContent) => convert(page, page.extent!, options);
const sizeOf = ({extent}: PageContent) => [
  (extent!.x1 - extent!.x0) / MM,
  (extent!.y1 - extent!.y0) / MM,
];
const near = (actual: number[], expected: number[], digits = 3) =>
  actual.forEach((v, i) => expect(v).toBeCloseTo(expected[i], digits));

const line = (x0: number, y0: number, x1: number, y1: number, ...more: Tags): Tags => [
  0,
  'LINE',
  8,
  '0',
  ...more,
  10,
  x0,
  20,
  y0,
  11,
  x1,
  21,
  y1,
];

describe('reading a DXF', () => {
  test('keeps its real size, whatever its units and place', () => {
    near(sizeOf(open([line(1e6, 5e6, 1e6 + 30, 5e6 + 20)])), [30, 20]);
    near(sizeOf(open([line(0, 0, 1, 2)], {units: 1})), [25.4, 50.8]);
    expect(open([line(0, 0, 1, 2)]).unitless).toBe(false);
    expect(open([line(0, 0, 1, 2)], {units: 0}).unitless).toBe(true);
  });

  test('reads circles and arcs as such', () => {
    const [arc, circle] = everything(
      open([
        [0, 'CIRCLE', 8, '0', 10, 50, 20, 50, 40, 50],
        [0, 'ARC', 8, '0', 10, 50, 20, 50, 40, 20, 50, 300, 51, 60],
      ]),
    );
    expect(circle.type).toBe('circle');
    if (circle.type === 'circle') near([circle.x / MM, circle.y / MM, circle.r / MM], [50, 50, 50]);
    expect(arc.type).toBe('arc');
    if (arc.type === 'arc') near([arc.r / MM, arc.start, arc.end], [20, 300, 60]);
  });

  test('keeps the bulges and the width of polylines', () => {
    const slot = [0, 'LWPOLYLINE', 8, '0', 90, 4, 70, 1, 43, 0.5];
    const points = [
      [0, 0, 0],
      [10, 0, 1],
      [10, 4, 0],
      [0, 4, 1],
    ].flatMap(([x, y, bulge]) => [10, x, 20, y, 42, bulge]);
    const [entity] = everything(open([[...slot, ...points]]));
    expect(entity.type).toBe('polyline');
    if (entity.type !== 'polyline') return;
    expect(entity.closed).toBe(true);
    expect(entity.style.width / MM).toBeCloseTo(0.5, 6);
    // A half circle is two quarters.
    const bulges = entity.vertices.map(v => v.bulge).filter(Boolean);
    near(bulges, Array(4).fill(Math.tan(Math.PI / 8)));
  });

  test('an arrowhead, wide at one end, becomes a filled triangle', () => {
    const arrow = [0, 'LWPOLYLINE', 8, '0', 90, 2, 70, 0, 10, 0, 20, 0, 40, 2, 41, 0, 10, 5, 20, 0];
    const page = open([arrow]);
    expect(page.shapes).toHaveLength(1);
    expect(page.shapes[0].fill).toBe(true);
    near(sizeOf(page), [5, 2]);
  });

  test('draws splines exactly', () => {
    const points = [0, 0, 0, 10, 10, 10, 10, 0].flatMap((v, i) => [i % 2 ? 20 : 10, v]);
    const knots = [0, 0, 0, 0, 1, 1, 1, 1].flatMap(v => [40, v]);
    const [{subpaths}] = open([[0, 'SPLINE', 8, '0', 70, 8, 71, 3, ...knots, ...points]]).shapes;
    const [[x0, y0, ...rest]] = subpaths[0];
    near(
      rest.map((v, i) => (i % 2 ? y0 - v : v - x0) / MM),
      [0, 10, 10, 10, 10, 0],
    );
  });

  test('places blocks: turned, scaled, mirrored and in rows', () => {
    const blocks = [
      [0, 'BLOCK', 8, '0', 2, 'B', 10, 1, 20, 1],
      line(1, 1, 3, 1),
      [0, 'CIRCLE', 8, '0', 10, 1, 20, 1, 40, 0.5],
      [0, 'ENDBLK'],
    ];
    const insert = [0, 'INSERT', 8, '0', 2, 'B', 10, 100, 20, 100];
    const single = open([[...insert, 41, -3, 42, 3, 50, 90]], {blocks});
    near(sizeOf(single), [3, 7.5]);
    expect(
      everything(single)
        .map(e => e.type)
        .sort(),
    ).toEqual(['circle', 'polyline']);

    const rows = open([[...insert, 70, 3, 71, 2, 44, 10, 45, 20]], {blocks});
    expect(rows.shapes).toHaveLength(12);
    near(sizeOf(rows), [22.5, 21]);
  });

  test('takes colours from the entity, the layer or the block, and hides what is hidden', () => {
    const layer = (name: string, color: number, flags = 0) => [
      ...[0, 'LAYER', 2, name, 70, flags, 62, color, 6, 'CONTINUOUS'],
    ];
    const tables = [layer('RED', 1), layer('OFF', -3), layer('FROZEN', 3, 1), layer('0', 7)];
    const blocks = [
      [0, 'BLOCK', 8, '0', 2, 'B', 10, 0, 20, 0],
      line(0, 0, 1, 0),
      line(0, 1, 1, 1, 62, 0),
      [0, 'ENDBLK'],
    ];
    const {shapes} = open(
      [
        [0, 'LINE', 8, 'red', 10, 0, 20, 0, 11, 9, 21, 0],
        [0, 'LINE', 8, 'OFF', 10, 0, 20, 0, 11, 9, 21, 0],
        [0, 'LINE', 8, 'FROZEN', 10, 0, 20, 0, 11, 9, 21, 0],
        line(0, 0, 5, 5, 420, 0x123456),
        line(0, 0, 5, 5, 62, 7),
        [0, 'INSERT', 8, 'RED', 62, 5, 2, 'B', 10, 0, 20, 0],
      ],
      {tables, blocks},
    );
    expect(shapes.map(s => s.color)).toEqual([
      '#ff0000',
      '#123456',
      '#000000',
      '#ff0000',
      '#0000ff',
    ]);
    expect([10, 30, 50, 11, 252].map(indexColor)).toEqual([
      '#ff0000',
      '#ff7f00',
      '#ffff00',
      '#ff7f7f',
      '#696969',
    ]);
  });

  test('fills a hatch and keeps its holes', () => {
    const square = (a: number, b: number) => [
      ...[
        92,
        2,
        72,
        0,
        73,
        1,
        93,
        4,
        10,
        a,
        20,
        a,
        10,
        b,
        20,
        a,
        10,
        b,
        20,
        b,
        10,
        a,
        20,
        b,
        97,
        0,
      ],
    ];
    const hatch = [0, 'HATCH', 8, '0', 10, 0, 20, 0, 2, 'SOLID', 70, 1, 71, 0, 91, 2];
    const [solid] = everything(open([[...hatch, ...square(0, 10), ...square(3, 7), 75, 0]]));
    expect(solid.type === 'solid' && solid.loops.map(loop => loop.length)).toEqual([4, 4]);
  });

  test('hatch edges close, also around an ellipse', () => {
    // Half an ellipse of 20 by 10, from 45 degrees as seen from its centre to its left end.
    const x = 1 / Math.hypot(1 / 10, 1 / 5);
    const edges = [72, 3, 10, 0, 20, 0, 11, 10, 21, 0, 40, 0.5, 50, 45, 51, 180, 73, 1];
    const lines = [72, 1, 10, -10, 20, 0, 11, 0, 21, 0, 72, 1, 10, 0, 20, 0, 11, x, 21, x];
    const hatch = [
      0,
      'HATCH',
      8,
      '0',
      70,
      1,
      91,
      1,
      92,
      1,
      93,
      3,
      ...edges,
      ...lines,
      97,
      0,
      75,
      0,
    ];
    const {subpaths} = open([hatch]).shapes[0];
    expect(subpaths).toHaveLength(1);
    const corners = subpaths[0].filter(s => s.length === 4);
    const [left, start] = [corners[0], corners[1].slice(2)];
    near([(start[0] - left[0]) / MM, (left[1] - start[1]) / MM], [10 + x, x]);
  });

  test('mirrors text seen from behind', () => {
    const text = [0, 'MTEXT', 8, '0', 10, 0, 20, 0, 40, 5, 71, 1, 1, 'A'];
    const [front, back] = [[], [210, 0, 220, 0, 230, -1]].map(
      more => open([line(-50, -50, 50, 50), [...text, ...more]]).texts[0],
    );
    const top = (text: typeof front) => {
      const [[box]] = outlinesOf(text)!;
      return box[2][1] - box[0][1];
    };
    near([top(front) / MM, top(back) / MM], [-5, 5]);
    expect(back.angle).toBe(front.angle);
  });

  test('lines up text and reads its signs', () => {
    const text = [0, 'TEXT', 8, '0', 40, 7.2, 1, '%%c5\\U+00B0', 10, 0, 20, 0];
    const page = open([line(0, 0, 100, 0), [...text, 72, 2, 73, 0, 11, 100, 21, 0]]);
    expect(page.texts[0].value).toBe('Ø5°');
    expect((page.extent!.x1 - page.texts[0].x) / MM).toBeCloseTo(15, 3);
    expect(page.texts[0].size / MM).toBeCloseTo(10, 6);
  });

  test('splits formatted text into lines and drops the codes', () => {
    const value = '{\\fArial|b0;\\H2x;\\C1;A}B\\PC \\S+0.1^-0.2;';
    const {texts} = open([[0, 'MTEXT', 8, '0', 10, 0, 20, 0, 40, 5, 41, 0, 71, 1, 1, value]]);
    expect(texts.map(t => t.value.trim())).toEqual(['A', 'B', 'C', '+0.1', '-0.2']);
    expect(texts[0].size / texts[1].size).toBeCloseTo(2, 6);
    expect(texts[0].color).toBe('#ff0000');
    expect(texts[2].y).toBeGreaterThan(texts[1].y);
  });

  test('keeps layers, line weights and points', () => {
    const tables = [
      [0, 'LAYER', 2, 'Cut', 70, 0, 62, 1, 6, 'CONTINUOUS', 370, 50],
      [0, 'LAYER', 2, 'Fold 线', 70, 0, 62, 7, 6, 'CONTINUOUS', 370, -3],
    ];
    const page = open(
      [
        [0, 'LINE', 8, 'CUT', 10, 0, 20, 0, 11, 9, 21, 0],
        [0, 'LINE', 8, 'Cut', 62, 5, 370, 13, 10, 0, 20, 5, 11, 9, 21, 5],
        [0, 'LINE', 8, 'Cut', 62, 7, 10, 0, 20, 6, 11, 9, 21, 6],
        [0, 'LINE', 8, 'Fold 线', 10, 0, 20, 7, 11, 9, 21, 7],
        [0, 'POINT', 8, 'Cut', 10, 4, 20, 3],
      ],
      {tables},
    );
    const {x0, y0, x1, y1} = page.extent!;
    const text = writeDxf(everything(page), 1, {width: x1 - x0, height: y1 - y0}, true);
    const again = readDxf(text, letters);
    const looks = (p: PageContent) => p.shapes.map(s => [s.layer!.name, s.color, s.weight]);
    expect(looks(page)).toEqual([
      ['Cut', '#ff0000', 50],
      ['Cut', '#0000ff', 13],
      ['Cut', '#000000', 50],
      ['Fold 线', '#000000', undefined],
    ]);
    expect(looks(again)).toEqual(looks(page));
    expect(again.shapes[2].layer!.color).toBe('#ff0000');
    const [point] = again.points!;
    const {x0: left, y1: bottom} = again.extent!;
    near([(point.x - left) / MM, (bottom - point.y) / MM], [4, 3]);
    expect(point.layer!.name).toBe('Cut');
  });

  test('survives the trip from the worker', () => {
    const page = open([
      line(0, 0, 30, 20),
      [0, 'CIRCLE', 8, 'A', 62, 1, 10, 5, 20, 5, 40, 5],
      line(1, 0, 3, 2),
      [0, 'TEXT', 8, '0', 40, 5, 1, 'AB', 10, 3, 20, 4],
    ]);
    const packed = pack(page);
    expect(packed.looks).toHaveLength(2);
    expect(unpack(structuredClone(packed))).toEqual(page);
  });

  test('says what it leaves out', () => {
    const {skipped} = open([line(0, 0, 1, 1), [0, 'IMAGE', 8, '0'], [0, 'IMAGE', 8, '0']]);
    expect(skipped).toEqual([['IMAGE', 2]]);
  });

  test('turns the page and back', () => {
    const text = [0, 'TEXT', 8, '0', 40, 5, 1, 'AB', 10, 3, 20, 4];
    const page = open([line(0, 0, 30, 20), text]);
    const right = turnPage(page, 1);
    near(sizeOf(right), [20, 30]);
    expect(right.texts[0].angle).toBe(270);
    const back = turnPage(right, 3);
    near(back.shapes[0].subpaths[0][0], page.shapes[0].subpaths[0][0], 6);
    expect(back.texts[0].angle).toBe(0);
  });

  test('reads back what this app writes', () => {
    const page = open([
      [0, 'CIRCLE', 8, '0', 62, 1, 10, 5, 20, 5, 40, 5],
      [0, 'LWPOLYLINE', 8, '0', 90, 2, 70, 0, 43, 0.4, 10, 0, 20, 0, 10, 10, 20, 10],
      [0, 'TEXT', 8, '0', 40, 2, 41, 0.8, 1, '中文', 10, 1, 20, 1],
    ]);
    const first = everything(page);
    const {x0, y0, x1, y1} = page.extent!;
    const again = readDxf(writeDxf(first, 1, {width: x1 - x0, height: y1 - y0}, true), letters);
    near(sizeOf(again), sizeOf(page));
    const second = everything(again);
    expect(second.map(e => e.type).sort()).toEqual(first.map(e => e.type).sort());
    expect(second.map(e => e.style.color).sort()).toEqual(first.map(e => e.style.color).sort());
    const text = again.texts[0];
    expect(text.value).toBe('中文');
    expect(text.stretch).toBeCloseTo(0.8, 3);
    near([text.size], [page.texts[0].size]);
  });
});

describe('decoding', () => {
  const bytes = (...parts: (string | number[])[]) =>
    new Uint8Array(
      parts.flatMap(p => (typeof p === 'string' ? [...new TextEncoder().encode(p)] : p)),
    ).buffer as ArrayBuffer;

  test('older files name their encoding, newer ones are UTF-8', () => {
    const head = (version: string) =>
      `0\nSECTION\n2\nHEADER\n9\n$ACADVER\n1\n${version}\n9\n$DWGCODEPAGE\n3\nANSI_936\n`;
    expect(decodeDxf(bytes(head('AC1015'), [0xd6, 0xd0]))).toEndWith('中');
    expect(decodeDxf(bytes(head('AC1027'), '中'))).toEndWith('中');
  });

  test('refuses other files with a reason', () => {
    expect(() => decodeDxf(bytes('AC1032...'))).toThrow('dwg');
    expect(() => decodeDxf(bytes('AutoCAD Binary DXF\r\n'))).toThrow('binary');
    expect(() => decodeDxf(bytes('<html>'))).toThrow('unknown');
  });
});
