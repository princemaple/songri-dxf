/** DXF measures text by its capitals, PDF by the em. */
export const CAP_HEIGHT = 0.72;

/** Page coordinates: PDF points, y pointing down, as MuPDF reports them. */
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A line [x0,y0, x1,y1] or a cubic Bézier [x0,y0, x1,y1, x2,y2, x3,y3]. */
export type Segment = number[];

/** A layer of the DXF a shape comes from. */
export interface LayerInfo {
  name: string;
  color: string;
  dashed: boolean;
}

export interface Style {
  color: string;
  /** Line width in points; 0 for the outline of a filled shape. */
  width: number;
  dashed: boolean;
  fill: boolean;
  /** Set for letters turned into outlines. */
  text?: boolean;
  /** Only for what comes from a DXF; other shapes get a layer per colour and width. */
  layer?: LayerInfo;
  /** Width the CAD program prints the line with, in 1/100 mm; it is no part of the shape. */
  weight?: number;
}

export interface Shape extends Style {
  /** How a line ends and turns corners; of no use for filled shapes. */
  cap: 'butt' | 'round' | 'square';
  join: 'miter' | 'round' | 'bevel';
  miterLimit: number;
  /** Which fill rule applies: even-odd if set, otherwise nonzero. */
  evenOdd: boolean;
  /** One array per subpath. */
  subpaths: Segment[][];
  /** What the PDF itself lets show, when it clips the shape. */
  clip: Rect | null;
}

/** [a, b, c, d, e, f]: x' = a x + c y + e, y' = b x + d y + f. */
export type Matrix = [number, number, number, number, number, number];

/** The letters of a text, one unit to the em. */
export interface Glyphs {
  /** Shared by every place a letter is used, so that long texts stay small. */
  outlines: Segment[][][];
  /** How far along the line each of them stands. */
  offsets: number[];
  matrix: Matrix;
}

export interface TextRun {
  x: number;
  y: number;
  /** Em size in points. */
  size: number;
  /** Width of the letters, 1 for normal. */
  stretch?: number;
  /** Degrees, counter-clockwise as seen on the page. */
  angle: number;
  value: string;
  layer?: LayerInfo;
  /** Closed subpaths of every letter, or null if the font has no outlines. */
  outlines: Segment[][][] | null;
  /** Used instead of `outlines` for text from a DXF. */
  glyphs?: Glyphs | null;
  color: string;
  clip: Rect | null;
}

export interface Marker {
  x: number;
  y: number;
  color: string;
  layer?: LayerInfo;
}

export interface PageContent {
  bounds: Rect;
  shapes: Shape[];
  texts: TextRun[];
  /** Single points, which only a DXF has. */
  points?: Marker[];
  hasPatterns: boolean;
  /** Stamps, comments and the like, laid over the page itself. */
  annotations: number;
  /** What is drawn on it, if there is a margin around that. */
  extent?: Rect;
  /** Kinds of DXF entities that could not be read, and how many of each. */
  skipped?: [kind: string, count: number][];
  /** Set for a DXF that does not say what its units are. */
  unitless?: boolean;
}

export interface Opened {
  pages: number;
  kind: 'pdf' | 'dxf';
}

/** What the page asks of the PDF worker. */
export type Request =
  | {type: 'open'; data: ArrayBuffer}
  /** `turns` is how many quarter turns clockwise to rotate the page. */
  | {type: 'page'; index: number; turns: number; annotations: boolean}
  /** Render the page area starting at x, y (in points) into width by height pixels. */
  | {type: 'render'; scale: number; x: number; y: number; width: number; height: number};
