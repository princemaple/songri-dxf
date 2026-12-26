import type {PageContent, Segment, Shape} from './model';

type Look = Omit<Shape, 'subpaths'>;

/**
 * A page made ready to be sent from the worker. Copying hundreds of thousands of small arrays takes
 * seconds; a few big ones are handed over at once.
 */
export interface PackedPage {
  page: Omit<PageContent, 'shapes'>;
  /** Every different look once. */
  looks: Look[];
  /** For each shape its look and number of subpaths, then for each of those its number of segments. */
  counts: Uint32Array<ArrayBuffer>;
  /** Whether each segment is a curve. */
  curves: Uint8Array<ArrayBuffer>;
  numbers: Float64Array<ArrayBuffer>;
}

export function pack({shapes, ...page}: PageContent): PackedPage {
  const looks: Look[] = [];
  const known = new Map<string, number>();
  const counts: number[] = [];
  let [segments, size] = [0, 0];
  for (const {subpaths, ...look} of shapes) {
    const key = JSON.stringify(look);
    let index = known.get(key);
    if (index === undefined) known.set(key, (index = looks.push(look) - 1));
    counts.push(index, subpaths.length);
    for (const run of subpaths) {
      counts.push(run.length);
      segments += run.length;
      for (const s of run) size += s.length;
    }
  }

  const curves = new Uint8Array(segments);
  const numbers = new Float64Array(size);
  let [i, at] = [0, 0];
  for (const {subpaths} of shapes) {
    for (const run of subpaths) {
      for (const s of run) {
        curves[i++] = s.length === 8 ? 1 : 0;
        for (const v of s) numbers[at++] = v;
      }
    }
  }
  return {page, looks, counts: new Uint32Array(counts), curves, numbers};
}

export const buffersOf = ({counts, curves, numbers}: PackedPage) => [
  counts.buffer,
  curves.buffer,
  numbers.buffer,
];

export function unpack({page, looks, counts, curves, numbers: n}: PackedPage): PageContent {
  const shapes: Shape[] = [];
  let [c, i, at] = [0, 0, 0];
  while (c < counts.length) {
    const look = looks[counts[c++]];
    const subpaths: Segment[][] = [];
    for (let left = counts[c++]; left > 0; left--) {
      const run: Segment[] = [];
      for (let more = counts[c++]; more > 0; more--) {
        if (curves[i++]) {
          run.push([
            n[at],
            n[at + 1],
            n[at + 2],
            n[at + 3],
            n[at + 4],
            n[at + 5],
            n[at + 6],
            n[at + 7],
          ]);
          at += 8;
        } else {
          run.push([n[at], n[at + 1], n[at + 2], n[at + 3]]);
          at += 4;
        }
      }
      subpaths.push(run);
    }
    shapes.push({...look, subpaths});
  }
  return {...page, shapes};
}
