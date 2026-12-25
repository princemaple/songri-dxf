import type {Segment} from './model';

/** Closed subpaths from the path data MuPDF writes: absolute M, L, H, V, C, S and Z. */
export function parsePath(d: string): Segment[][] {
  const out: Segment[][] = [];
  let current: Segment[] = [];
  let [x, y, sx, sy, cx, cy] = [0, 0, 0, 0, 0, 0];

  const line = (nx: number, ny: number) => {
    if (nx !== x || ny !== y) current.push([x, y, nx, ny]);
    [x, y] = [nx, ny];
    [cx, cy] = [x, y];
  };
  const finish = () => {
    line(sx, sy);
    if (current.length) out.push(current);
    current = [];
  };

  for (const [, command, rest] of d.matchAll(/([A-Za-z])([^A-Za-z]*(?:e[-+]?\d+[^A-Za-z]*)*)/g)) {
    const n = (rest.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? []).map(Number);
    switch (command) {
      case 'M':
        finish();
        [x, y] = [sx, sy] = [cx, cy] = [n[0], n[1]];
        // Further pairs after a move are lines.
        for (let i = 2; i < n.length; i += 2) line(n[i], n[i + 1]);
        break;
      case 'L':
        for (let i = 0; i < n.length; i += 2) line(n[i], n[i + 1]);
        break;
      case 'H':
        for (const v of n) line(v, y);
        break;
      case 'V':
        for (const v of n) line(x, v);
        break;
      case 'C':
      case 'S': {
        const size = command === 'C' ? 6 : 4;
        for (let i = 0; i < n.length; i += size) {
          const p = n.slice(i, i + size);
          // S leaves out the first control point: it mirrors the last one.
          const [ax, ay, bx, by, nx, ny] = size === 6 ? p : [2 * x - cx, 2 * y - cy, ...p];
          current.push([x, y, ax, ay, bx, by, nx, ny]);
          [x, y, cx, cy] = [nx, ny, bx, by];
        }
        break;
      }
      case 'Z':
        finish();
        break;
      default:
        throw new Error(`Unknown path command ${command}`);
    }
  }
  finish();
  return out;
}
