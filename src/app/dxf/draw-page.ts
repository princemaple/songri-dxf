import type {Marker, Matrix, PageContent, Request, Segment} from './model';

/** Browsers take ever longer to add to a path that is already long. */
const LONG_PATH = 1000;

interface Layer {
  path: Path2D;
  color: string;
  fill: boolean;
  width: number;
  dashed: boolean;
}

interface Letter {
  path: Path2D;
  offset: number;
  matrix: Matrix;
  color: string;
}

/** Draws a page that MuPDF knows nothing about. */
export class PagePainter {
  private readonly layers: Layer[] = [];
  private readonly letters: Letter[] = [];
  private readonly points: Marker[];

  constructor(page: PageContent) {
    this.points = page.points ?? [];
    let length = 0;
    for (const {color, fill, width, dashed, subpaths} of page.shapes) {
      let layer = this.layers.at(-1);
      // Lines that look the same are drawn in one go, which is far quicker.
      if (
        !layer ||
        length > LONG_PATH ||
        fill ||
        layer.fill ||
        layer.color !== color ||
        layer.width !== width ||
        layer.dashed !== dashed
      ) {
        this.layers.push((layer = {path: new Path2D(), color, fill, width, dashed}));
        length = 0;
      }
      trace(layer.path, subpaths);
      for (const run of subpaths) length += run.length;
    }
    const paths = new Map<Segment[][], Path2D>();
    for (const {glyphs, color} of page.texts) {
      if (!glyphs) continue;
      glyphs.outlines.forEach((outline, i) => {
        let path = paths.get(outline);
        if (!path) {
          paths.set(outline, (path = new Path2D()));
          trace(path, outline);
        }
        this.letters.push({path, offset: glyphs.offsets[i], matrix: glyphs.matrix, color});
      });
    }
  }

  render({scale, x, y, width, height}: Extract<Request, {type: 'render'}>): ImageBitmap {
    const canvas = new OffscreenCanvas(width, height);
    const c = canvas.getContext('2d')!;
    c.fillStyle = '#fff';
    c.fillRect(0, 0, width, height);
    const toPage = () => c.setTransform(scale, 0, 0, scale, -x * scale, -y * scale);
    toPage();
    for (const layer of this.layers) {
      if (layer.fill) {
        c.fillStyle = layer.color;
        c.fill(layer.path, 'evenodd');
        continue;
      }
      c.strokeStyle = layer.color;
      c.lineWidth = Math.max(layer.width, 1 / scale);
      c.setLineDash(layer.dashed ? [8 / scale, 4 / scale] : []);
      c.stroke(layer.path);
    }
    for (const {path, offset, matrix, color} of this.letters) {
      toPage();
      c.transform(...matrix);
      c.translate(offset, 0);
      c.fillStyle = color;
      c.fill(path, 'evenodd');
    }
    toPage();
    // Points have no size, so they are marked by a cross that stays the same on screen.
    c.setLineDash([]);
    c.lineWidth = 1 / scale;
    const arm = 4 / scale;
    for (const point of this.points) {
      c.strokeStyle = point.color;
      c.beginPath();
      c.moveTo(point.x - arm, point.y);
      c.lineTo(point.x + arm, point.y);
      c.moveTo(point.x, point.y - arm);
      c.lineTo(point.x, point.y + arm);
      c.stroke();
    }
    return canvas.transferToImageBitmap();
  }
}

function trace(path: Path2D, subpaths: Segment[][]) {
  for (const run of subpaths) {
    path.moveTo(run[0][0], run[0][1]);
    for (const s of run) {
      if (s.length === 4) path.lineTo(s[2], s[3]);
      else path.bezierCurveTo(s[2], s[3], s[4], s[5], s[6], s[7]);
    }
    const [x, y] = run[run.length - 1].slice(-2);
    if (Math.hypot(x - run[0][0], y - run[0][1]) < 1e-4) path.closePath();
  }
}
