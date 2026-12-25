/** Page coordinates: PDF points, y pointing down, as MuPDF reports them. */
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A line [x0,y0, x1,y1] or a cubic Bézier [x0,y0, x1,y1, x2,y2, x3,y3]. */
export type Segment = number[];

export interface Style {
  color: string;
  /** Line width in points; 0 for the outline of a filled shape. */
  width: number;
  dashed: boolean;
  fill: boolean;
  /** Set for letters turned into outlines. */
  text?: boolean;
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

export interface TextRun {
  x: number;
  y: number;
  /** Em size in points. */
  size: number;
  /** Degrees, counter-clockwise as seen on the page. */
  angle: number;
  value: string;
  /** Closed subpaths of every letter, or null if the font has no outlines. */
  outlines: Segment[][][] | null;
  color: string;
  clip: Rect | null;
}

export interface PageContent {
  bounds: Rect;
  shapes: Shape[];
  texts: TextRun[];
  hasPatterns: boolean;
  /** Stamps, comments and the like, laid over the page itself. */
  annotations: number;
}

/** What the page asks of the PDF worker. */
export type Request =
  | {type: 'open'; data: ArrayBuffer}
  /** `turns` is how many quarter turns clockwise to rotate the page. */
  | {type: 'page'; index: number; turns: number; annotations: boolean}
  /** Render the page area starting at x, y (in points) into width by height pixels. */
  | {type: 'render'; scale: number; x: number; y: number; width: number; height: number};
