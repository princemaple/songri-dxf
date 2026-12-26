import type * as Mupdf from 'mupdf';

import {PagePainter} from './draw-page';
import {decodeDxf} from './dxf-tags';
import type {Glyph} from './dxf-text';
import {FILLED, intersect} from './geometry';
import type {Opened, PageContent, Rect, Request, Segment, Shape, TextRun} from './model';
import {buffersOf, pack} from './pack';
import {readDxf, turnPage} from './read-dxf';
import {parsePath} from './svg-path';

// In the order MuPDF numbers them.
const CAPS = ['butt', 'round', 'square'] as const;
const JOINS = ['miter', 'round', 'bevel'] as const;

let mupdf: typeof Mupdf;
let doc: Mupdf.Document | undefined;
let list: Mupdf.DisplayList | undefined;
/** The open file if it is a DXF, and what draws it. */
let drawing: PageContent | undefined;
let painter: PagePainter | undefined;

// MuPDF is served as is, next to its .wasm file, because it finds that file by its own URL.
const ready = import(/* @vite-ignore */ new URL('/mupdf/mupdf.js', self.location.href).href).then(
  module => (mupdf = module),
);

// Requests are answered in the order they came, also while MuPDF is still loading.
let queue: Promise<unknown> = ready.catch(() => undefined);
self.onmessage = ({data: {id, request}}: MessageEvent<{id: number; request: Request}>) => {
  queue = queue.then(async () => {
    try {
      await ready;
      const {result, transfer} = await handle(request);
      self.postMessage({id, result}, transfer ?? []);
    } catch (error) {
      self.postMessage({id, error: error instanceof Error ? error.message : String(error)});
    }
  });
};

async function handle(request: Request): Promise<{result: unknown; transfer?: Transferable[]}> {
  switch (request.type) {
    case 'open': {
      const start = new TextDecoder('latin1').decode(request.data.slice(0, 1024));
      if (!start.includes('%PDF-')) {
        drawing = readDxf(decodeDxf(request.data), letter);
        return {result: {pages: 1, kind: 'dxf'} satisfies Opened};
      }
      const opened = mupdf.Document.openDocument(request.data, 'application/pdf');
      if (opened.needsPassword()) {
        opened.destroy();
        throw new Error('password');
      }
      const pages = opened.countPages();
      doc?.destroy();
      doc = opened;
      drawing = painter = undefined;
      return {result: {pages, kind: 'pdf'} satisfies Opened};
    }
    case 'page': {
      if (drawing) {
        const content = turnPage(drawing, request.turns);
        painter = new PagePainter(content);
        return sendPage(content);
      }
      const page = doc!.loadPage(request.index);
      list?.destroy();
      const [x0, y0, x1, y1] = page.getBounds();
      const [w, h] = [x1 - x0, y1 - y0];
      const [matrix, bounds]: [Mupdf.Matrix, Mupdf.Rect] = (
        [
          [
            [1, 0, 0, 1, -x0, -y0],
            [0, 0, w, h],
          ],
          [
            [0, 1, -1, 0, y1, -x0],
            [0, 0, h, w],
          ],
          [
            [-1, 0, 0, -1, x1, y1],
            [0, 0, w, h],
          ],
          [
            [0, -1, 1, 0, -y0, x1],
            [0, 0, h, w],
          ],
        ] as [Mupdf.Matrix, Mupdf.Rect][]
      )[request.turns];
      list = new mupdf.DisplayList(bounds);
      const recorder = new mupdf.DisplayListDevice(list);
      page.runPageContents(recorder, matrix);
      page.runPageWidgets(recorder, matrix);
      if (request.annotations) page.runPageAnnots(recorder, matrix);
      recorder.close();
      recorder.destroy();
      const annotations = page.isPDF() ? (page as Mupdf.PDFPage).getAnnotations().length : 0;
      const content = {...read(list, bounds), annotations};
      page.destroy();
      return sendPage(content);
    }
    case 'render': {
      if (painter) {
        const bitmap = painter.render(request);
        return {result: bitmap, transfer: [bitmap]};
      }
      const {scale, x, y, width, height} = request;
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], true);
      pixmap.clear(255);
      const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
      list!.run(device, [scale, 0, 0, scale, -x * scale, -y * scale]);
      device.close();
      const pixels = new Uint8ClampedArray(pixmap.getPixels());
      device.destroy();
      pixmap.destroy();
      const bitmap = await createImageBitmap(new ImageData(pixels, width, height));
      return {result: bitmap, transfer: [bitmap]};
    }
  }
}

function sendPage(content: PageContent) {
  const result = pack(content);
  return {result, transfer: buffersOf(result)};
}

/**
 * Give back what MuPDF passed to a callback. Left to the garbage collector, that could happen after
 * the display list is gone, and paths live inside the list: it would write to freed memory.
 */
function release(...objects: {destroy(): void}[]) {
  for (const object of objects) object.destroy();
}

/** MuPDF.js wraps the fonts of a text without owning them, yet would free them when collected. */
function disown(font: Mupdf.Font) {
  const {_finalizer} = mupdf.Font as unknown as {_finalizer?: FinalizationRegistry<unknown>};
  _finalizer?.unregister(font);
}

const glyphs = new Map<string, Segment[][] | null>();
/** The outline of a glyph, one unit to the em, or null if it has none. */
function glyphOutline(font: Mupdf.Font, glyph: number, unicode: number): Segment[][] | null {
  const key = `${font.pointer}|${glyph}`;
  let outline = glyphs.get(key);
  if (outline === undefined) glyphs.set(key, (outline = findOutline(font, glyph, unicode)));
  return outline;
}

function findOutline(font: Mupdf.Font, glyph: number, unicode: number): Segment[][] | null {
  // MuPDF.js has no call for this, but its SVG writer defines each glyph as a path.
  const text = new mupdf.Text();
  text.showGlyph(font, mupdf.Matrix.identity, glyph, unicode);
  const buffer = new mupdf.Buffer();
  const writer = new mupdf.DocumentWriter(buffer, 'svg', 'text=path');
  const device = writer.beginPage([0, 0, 1, 1]);
  device.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, [0], 1);
  writer.endPage();
  writer.close();
  const svg = buffer.asString();
  release(device, writer, buffer, text);

  const d = /<path id="font[^"]*" d="([^"]*)"/.exec(svg)?.[1];
  return d === undefined ? null : parsePath(d);
}

let fonts: Mupdf.Font[] | undefined;
const letters = new Map<string, Glyph>();
/** A letter for text in a DXF, which only names its font. */
function letter(value: string): Glyph {
  let glyph = letters.get(value);
  if (!glyph) {
    fonts ??= [new mupdf.Font('Helvetica'), new mupdf.Font('zh-Hans')];
    const unicode = value.codePointAt(0)!;
    const font = fonts.find(f => f.encodeCharacter(unicode) > 0);
    const index = font?.encodeCharacter(unicode) ?? 0;
    glyph = font
      ? {outline: findOutline(font, index, unicode), advance: font.advanceGlyph(index)}
      : {outline: null, advance: 0.6};
    letters.set(value, glyph);
  }
  return glyph;
}

function read(
  source: Mupdf.DisplayList,
  [x0, y0, x1, y1]: Mupdf.Rect,
): Omit<PageContent, 'annotations'> {
  hexes.clear();
  glyphs.clear();
  const shapes: Shape[] = [];
  const texts: TextRun[] = [];
  const clips: (Rect | null)[] = [];
  /** One entry per open group: whether it, or one around it, is fully transparent. */
  const transparent: boolean[] = [];
  let patternDepth = 0;
  let hasPatterns = false;

  const clip = () => (clips.length ? clips[clips.length - 1] : null);
  const nothing: Rect = {x0: 0, y0: 0, x1: -1, y1: -1};
  // Clips other than rectangles are taken by their bounds.
  const pushClip = (rect: Rect | null) => {
    const outer = clip();
    clips.push(rect && outer ? (intersect(rect, outer) ?? nothing) : (rect ?? outer));
  };
  const isHidden = () => patternDepth > 0 || !!transparent.at(-1);

  const addShape = (
    path: Mupdf.Path,
    ctm: Mupdf.Matrix,
    style: Omit<Shape, 'subpaths' | 'clip'>,
  ) => {
    const subpaths = segments(path, ctm, style.fill);
    if (subpaths.length) shapes.push({...style, subpaths, clip: clip()});
  };

  const text = new TextCollector(texts, clip);
  // No image callbacks here: MuPDF.js would free the images it passes without owning them.
  const device = new mupdf.Device({
    fillPath(path, evenOdd, ctm, colorspace, color, alpha) {
      if (!isHidden() && alpha !== 0) {
        const hex = toHex(colorspace, color);
        // White fills blank out what is behind them; they are not part of the drawing.
        if (hex !== '#ffffff') {
          addShape(path, ctm, {...FILLED, color: hex, evenOdd});
        }
      }
      release(path, colorspace);
    },
    strokePath(path, stroke, ctm, colorspace, color, alpha) {
      if (!isHidden() && alpha !== 0) {
        const zoom = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
        addShape(path, ctm, {
          color: toHex(colorspace, color),
          width: stroke.getLineWidth() * zoom,
          dashed: !!stroke.getDashes()?.length,
          fill: false,
          cap: CAPS[stroke.getLineCap()] ?? 'butt',
          join: JOINS[stroke.getLineJoin()] ?? 'miter',
          miterLimit: stroke.getMiterLimit(),
          evenOdd: false,
        });
      }
      release(path, stroke, colorspace);
    },
    clipPath(path, _evenOdd, ctm) {
      pushClip(boundsOf(segments(path, ctm, true)) ?? nothing);
      release(path);
    },
    clipStrokePath(path, stroke) {
      pushClip(null);
      release(path, stroke);
    },
    clipText(value) {
      pushClip(null);
      release(value);
    },
    clipStrokeText(value, stroke) {
      pushClip(null);
      release(value, stroke);
    },
    endMask: () => pushClip(null),
    popClip: () => void clips.pop(),
    fillText(value, ctm, colorspace, color, alpha) {
      if (!isHidden() && alpha !== 0) text.add(value, ctm, toHex(colorspace, color));
      release(value, colorspace);
    },
    strokeText(value, stroke, ctm, colorspace, color, alpha) {
      if (!isHidden() && alpha !== 0) text.add(value, ctm, toHex(colorspace, color));
      release(value, stroke, colorspace);
    },
    beginGroup(_area, colorspace, _isolated, _knockout, _blendmode, alpha) {
      transparent.push(alpha === 0 || !!transparent.at(-1));
      release(colorspace);
    },
    endGroup: () => void transparent.pop(),
    beginTile() {
      patternDepth++;
      hasPatterns = true;
      return 0;
    },
    endTile: () => void patternDepth--,
  });
  source.run(device, mupdf.Matrix.identity);
  device.close();
  device.destroy();
  text.flush();

  return {bounds: {x0, y0, x1, y1}, shapes, texts, hasPatterns};
}

const hexes = new Map<string, string>();
function toHex(colorspace: Mupdf.ColorSpace, color: number[]): string {
  const key = `${colorspace.pointer}|${color}`;
  let hex = hexes.get(key);
  if (!hex) hexes.set(key, (hex = findHex(colorspace, color)));
  return hex;
}

function findHex(colorspace: Mupdf.ColorSpace, color: number[]): string {
  let rgb: number[];
  if (colorspace.isRGB()) {
    rgb = color;
  } else if (colorspace.isGray()) {
    rgb = [color[0], color[0], color[0]];
  } else {
    // Let MuPDF work out everything else, so that colours match what is on screen.
    const pixel = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1, 1], false);
    pixel.clear(255);
    const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixel);
    const path = new mupdf.Path();
    path.rect(-1, -1, 2, 2);
    device.fillPath(path, false, mupdf.Matrix.identity, colorspace, color as Mupdf.Color, 1);
    device.close();
    rgb = Array.from(pixel.getPixels().slice(0, 3), v => v / 255);
    for (const used of [device, path, pixel]) used.destroy();
  }
  const byte = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return '#' + rgb.map(v => byte(v).toString(16).padStart(2, '0')).join('');
}

function segments(path: Mupdf.Path, m: Mupdf.Matrix, close: boolean): Segment[][] {
  const out: Segment[][] = [];
  let current: Segment[] = [];
  let [sx, sy, x, y] = [0, 0, 0, 0];
  const map = (px: number, py: number) => [
    m[0] * px + m[2] * py + m[4],
    m[1] * px + m[3] * py + m[5],
  ];
  const closeCurrent = () => {
    if (current.length && Math.hypot(sx - x, sy - y) > 1e-4) current.push([x, y, sx, sy]);
    [x, y] = [sx, sy];
  };
  const finish = () => {
    if (close) closeCurrent();
    if (current.length) out.push(current);
    current = [];
  };
  path.walk({
    moveTo(px, py) {
      finish();
      [sx, sy] = [x, y] = map(px, py);
    },
    lineTo(px, py) {
      const [nx, ny] = map(px, py);
      current.push([x, y, nx, ny]);
      [x, y] = [nx, ny];
    },
    curveTo(ax, ay, bx, by, px, py) {
      const [nx, ny] = map(px, py);
      current.push([x, y, ...map(ax, ay), ...map(bx, by), nx, ny]);
      [x, y] = [nx, ny];
    },
    closePath: closeCurrent,
  });
  finish();
  return out;
}

function boundsOf(subpaths: Segment[][]): Rect | null {
  const r = {x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity};
  for (const s of subpaths.flat()) {
    for (let i = 0; i < s.length; i += 2) {
      r.x0 = Math.min(r.x0, s[i]);
      r.x1 = Math.max(r.x1, s[i]);
      r.y0 = Math.min(r.y0, s[i + 1]);
      r.y1 = Math.max(r.y1, s[i + 1]);
    }
  }
  return r.x0 <= r.x1 ? r : null;
}

/** PDF places glyphs one by one. This puts those that follow each other back into strings. */
class TextCollector {
  private run: TextRun | null = null;
  /** Where the next glyph goes if the string carries on. */
  private next = [0, 0];

  constructor(
    private readonly out: TextRun[],
    private readonly clip: () => Rect | null,
  ) {}

  add(text: Mupdf.Text, ctm: Mupdf.Matrix, color: string) {
    text.walk({
      beginSpan: disown,
      showGlyph: (font, trm, glyph, unicode, wmode) => {
        disown(font);
        const [a, b, c, d, x, y] = mupdf.Matrix.concat(trm, ctm);
        const size = Math.hypot(c, d);
        if (!size || unicode < 32) return;

        const angle = (Math.atan2(-b, a) * 180) / Math.PI;
        const value = String.fromCodePoint(unicode);
        const width = Math.hypot(a, b) || 1;
        const along = ((x - this.next[0]) * a + (y - this.next[1]) * b) / width;
        const across = Math.abs((x - this.next[0]) * b - (y - this.next[1]) * a) / width;
        const run = this.run;
        const follows =
          run &&
          run.color === color &&
          Math.abs(run.angle - angle) < 0.5 &&
          Math.abs(run.size - size) < size * 0.05 &&
          across < size * 0.1 &&
          along > -size * 0.3 &&
          along < size * 0.6;
        const outline = glyph >= 0 ? glyphOutline(font, glyph, unicode) : null;
        const placed = outline?.map(subpath =>
          subpath.map(s =>
            s.map((v, i) => (i % 2 ? b * s[i - 1] + d * v + y : a * v + c * s[i + 1] + x)),
          ),
        );
        const isBlank = /\s/.test(value);
        if (follows) {
          run.value += along > size * 0.2 && !run.value.endsWith(' ') ? ' ' + value : value;
        } else {
          this.flush();
          this.run = {x, y, size, angle, value, color, outlines: [], clip: this.clip()};
        }
        if (placed?.length) this.run!.outlines?.push(placed);
        else if (!isBlank) this.run!.outlines = null;
        const advance = glyph >= 0 ? font.advanceGlyph(glyph, wmode) : 0;
        this.next = [x + a * advance, y + b * advance];
      },
    });
  }

  flush() {
    if (this.run?.value.trim()) this.out.push({...this.run, value: this.run.value.trimEnd()});
    this.run = null;
  }
}
