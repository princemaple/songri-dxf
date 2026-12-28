import {
  Colors,
  DxfWriter,
  HatchBoundaryPaths,
  HatchPolylineBoundary,
  HatchPredefinedPatterns,
  LWPolylineFlags,
  pattern,
  TrueColor,
  Units,
  point3d,
} from '@tarikjabiri/dxf';

import {Entity, THICK, Vertex, arcVertices} from './geometry';
import {CAP_HEIGHT, type LayerInfo, type Style} from './model';

export const MM_PER_POINT = 25.4 / 72;
const NEAR_BLACK = 0x40;
const DEFAULT_WEIGHT = -3;
/** The most AutoCAD takes. At the writer's 100, circles turn into polygons when zoomed in. */
const CIRCLE_SMOOTHNESS = 20000;
/** Width over height that fits most CAD windows, with their panels open. */
const WINDOW_ASPECT = 1.5;
const VIEW_MARGIN = 1.1;

function layerName(entity: Entity): string {
  const {color, width, dashed, fill, text, layer} = entity.style;
  if (layer) return layer.name;
  const name = color.slice(1).toUpperCase();
  if (text || entity.type === 'text') return `TEXT_${name}`;
  if (fill) return `FILL_${name}`;
  return `LINE_${name}_${(width * MM_PER_POINT).toFixed(2)}${dashed ? '_DASHED' : ''}`;
}

/**
 * @param ratio real size over size on paper: 2 for a drawing at 1:2
 * @param box size of the selection in points; its bottom left corner is the origin
 */
export function writeDxf(
  entities: Entity[],
  ratio: number,
  box: {width: number; height: number},
  /** Give thick lines their width instead of drawing them all thin. */
  widths = false,
): string {
  const dxf = new DxfWriter();
  const scale = MM_PER_POINT * ratio;
  dxf.setUnits(Units.Millimeters);
  // Without these, some programs assume inches or open on an empty part of the drawing.
  dxf.setVariable('$MEASUREMENT', {70: 1});
  dxf.setVariable('$EXTMIN', {10: 0, 20: 0, 30: 0});
  dxf.setVariable('$EXTMAX', {10: box.width * scale, 20: box.height * scale, 30: 0});
  setView(dxf, box.width * scale, box.height * scale);
  dxf.addLType('DASHED', '__ __ __ ', [3 * ratio, -1.5 * ratio]);

  const layers = new Set<string>();
  for (const entity of entities) {
    const {style} = entity;
    const name = layerName(entity);
    if (!layers.has(name)) addLayer(dxf, name, style.layer ?? style);
    layers.add(name);
    const options = {layerName: name, ...(style.layer && ownLook(style, style.layer))};
    // Without this, lines would take the hairline width that the writer gives every layer.
    const weigh = <T extends Weighed>(added: T) =>
      setWeight(added, style.weight ?? (style.layer && DEFAULT_WEIGHT));

    const width = widths && entity.style.width >= THICK ? entity.style.width * scale : 0;
    const polyline = (vertices: Vertex[], closed: boolean) =>
      weigh(
        dxf.addLWPolyline(
          vertices.map(v => ({point: {x: v.x * scale, y: v.y * scale}, bulge: v.bulge})),
          {
            ...options,
            flags: closed ? LWPolylineFlags.Closed : LWPolylineFlags.None,
            ...(width ? {constantWidth: width} : {}),
          },
        ),
      );

    switch (entity.type) {
      case 'solid': {
        const boundary = new HatchBoundaryPaths();
        for (const loop of entity.loops) {
          boundary.addPolylineBoundary(
            new HatchPolylineBoundary(
              loop.map(v => ({x: v.x * scale, y: v.y * scale, bulge: v.bulge})),
            ),
          );
        }
        dxf.addHatch(boundary, pattern({name: HatchPredefinedPatterns.SOLID}), options);
        break;
      }
      case 'circle': {
        const {x, y, r} = entity;
        // Only polylines can have a width.
        if (width) polyline(arcVertices(x, y, r, 0, 360), true);
        else weigh(dxf.addCircle(point3d(x * scale, y * scale), r * scale, options));
        break;
      }
      case 'arc': {
        const {x, y, r, start, end} = entity;
        if (width) polyline(arcVertices(x, y, r, start, end), false);
        else weigh(dxf.addArc(point3d(x * scale, y * scale), r * scale, start, end, options));
        break;
      }
      case 'point':
        dxf.addPoint(entity.x * scale, entity.y * scale, 0, options);
        break;
      case 'text':
        dxf.addText(
          point3d(entity.x * scale, entity.y * scale),
          entity.size * CAP_HEIGHT * scale,
          entity.value,
          {...options, rotation: entity.angle, relativeXScaleFactor: entity.stretch},
        );
        break;
      case 'polyline': {
        const [a, b] = entity.vertices;
        if (entity.vertices.length === 2 && !entity.closed && !a.bulge && !width) {
          weigh(
            dxf.addLine(
              point3d(a.x * scale, a.y * scale),
              point3d(b.x * scale, b.y * scale),
              options,
            ),
          );
        } else {
          polyline(entity.vertices, entity.closed);
        }
      }
    }
  }
  return dxf.stringify();
}

/** Open on the whole selection, with smooth curves. */
function setView({document}: DxfWriter, width: number, height: number) {
  const {modelSpace, activeVPort} = document;
  // The writer asks for these when it saves, and would leave out the width.
  modelSpace.centerView = () => point3d(width / 2, height / 2);
  modelSpace.viewHeight = () => Math.max(height, width / WINDOW_ASPECT) * VIEW_MARGIN;

  const write = activeVPort.dxfy.bind(activeVPort);
  activeVPort.dxfy = dx => {
    const {push} = dx;
    dx.push = (code, value) => push.call(dx, code, code === 72 ? CIRCLE_SMOOTHNESS : value);
    write(dx);
    dx.push = push;
  };
}

function addLayer(dxf: DxfWriter, name: string, {color, dashed}: Style | LayerInfo) {
  // Every file has a layer 0 already.
  const layer = dxf.layer(name) ?? dxf.addLayer(name, Colors.White, 'Continuous');
  if (dashed) layer.lineType = 'DASHED';
  if (!isNearBlack(color)) layer.trueColor = TrueColor.fromHex(color);
}

/** What sets an entity apart from the layer it is on. */
function ownLook(style: Style, layer: LayerInfo) {
  const {color, dashed} = style;
  return {
    ...(color === layer.color
      ? {}
      : isNearBlack(color)
        ? {colorNumber: Colors.White}
        : {trueColor: String(TrueColor.fromHex(color))}),
    ...(dashed === layer.dashed || style.fill ? {} : {lineType: dashed ? 'DASHED' : 'Continuous'}),
  };
}

/**
 * Colour 7 shows black on white and white on black. Artwork often uses a black that is not quite
 * black, which would be hard to see on the dark background of most CAD programs.
 */
function isNearBlack(color: string): boolean {
  const channels = color
    .slice(1)
    .match(/../g)!
    .map(hex => parseInt(hex, 16));
  return Math.max(...channels) <= NEAR_BLACK;
}

type Weighed = ReturnType<DxfWriter['addLine' | 'addLWPolyline' | 'addCircle' | 'addArc']>;
function setWeight<T extends Weighed>(entity: T, weight?: number): T {
  if (weight === undefined) return entity;
  const write = entity.dxfy.bind(entity);
  entity.dxfy = dx => {
    const visibility = dx.visibilty;
    // It belongs with the general settings, of which visibility is the last.
    dx.visibilty = visible => {
      visibility.call(dx, visible);
      dx.push(370, weight);
    };
    write(dx);
    dx.visibilty = visibility;
  };
  return entity;
}
