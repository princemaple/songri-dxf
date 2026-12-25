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
import type {Style} from './model';

export const MM_PER_POINT = 25.4 / 72;
/** DXF measures text by its capitals, PDF by the em. */
const CAP_HEIGHT = 0.72;
const NEAR_BLACK = 0x40;

function layerName(entity: Entity): string {
  const {color, width, dashed, fill, text} = entity.style;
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
  dxf.addLType('DASHED', '__ __ __ ', [3 * ratio, -1.5 * ratio]);

  for (const entity of entities) {
    const layerNameOfEntity = layerName(entity);
    if (!dxf.layer(layerNameOfEntity)) addLayer(dxf, layerNameOfEntity, entity.style);
    const options = {layerName: layerNameOfEntity};

    const width = widths && entity.style.width >= THICK ? entity.style.width * scale : 0;
    const polyline = (vertices: Vertex[], closed: boolean) =>
      dxf.addLWPolyline(
        vertices.map(v => ({point: {x: v.x * scale, y: v.y * scale}, bulge: v.bulge})),
        {
          ...options,
          flags: closed ? LWPolylineFlags.Closed : LWPolylineFlags.None,
          ...(width ? {constantWidth: width} : {}),
        },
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
        else dxf.addCircle(point3d(x * scale, y * scale), r * scale, options);
        break;
      }
      case 'arc': {
        const {x, y, r, start, end} = entity;
        if (width) polyline(arcVertices(x, y, r, start, end), false);
        else dxf.addArc(point3d(x * scale, y * scale), r * scale, start, end, options);
        break;
      }
      case 'text':
        dxf.addText(
          point3d(entity.x * scale, entity.y * scale),
          entity.size * CAP_HEIGHT * scale,
          entity.value,
          {...options, rotation: entity.angle},
        );
        break;
      case 'polyline': {
        const [a, b] = entity.vertices;
        if (entity.vertices.length === 2 && !entity.closed && !a.bulge && !width) {
          dxf.addLine(
            point3d(a.x * scale, a.y * scale),
            point3d(b.x * scale, b.y * scale),
            options,
          );
        } else {
          polyline(entity.vertices, entity.closed);
        }
      }
    }
  }
  return dxf.stringify();
}

function addLayer(dxf: DxfWriter, name: string, style: Style) {
  const layer = dxf.addLayer(name, Colors.White, style.dashed ? 'DASHED' : 'Continuous');
  // Colour 7 shows black on white and white on black. Artwork often uses a black that is not quite
  // black, which would be hard to see on the dark background of most CAD programs.
  const channels = style.color
    .slice(1)
    .match(/../g)!
    .map(hex => parseInt(hex, 16));
  if (Math.max(...channels) > NEAR_BLACK) layer.trueColor = TrueColor.fromHex(style.color);
}
