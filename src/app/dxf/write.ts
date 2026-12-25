import {Colors, DxfWriter, LWPolylineFlags, TrueColor, Units, point3d} from '@tarikjabiri/dxf';

import type {Entity} from './geometry';
import type {Style} from './model';

export const MM_PER_POINT = 25.4 / 72;
/** DXF measures text by its capitals, PDF by the em. */
const CAP_HEIGHT = 0.72;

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

    switch (entity.type) {
      case 'circle':
        dxf.addCircle(point3d(entity.x * scale, entity.y * scale), entity.r * scale, options);
        break;
      case 'arc':
        dxf.addArc(
          point3d(entity.x * scale, entity.y * scale),
          entity.r * scale,
          entity.start,
          entity.end,
          options,
        );
        break;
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
        if (entity.vertices.length === 2 && !entity.closed && !a.bulge) {
          dxf.addLine(
            point3d(a.x * scale, a.y * scale),
            point3d(b.x * scale, b.y * scale),
            options,
          );
        } else {
          dxf.addLWPolyline(
            entity.vertices.map(v => ({
              point: {x: v.x * scale, y: v.y * scale},
              bulge: v.bulge,
            })),
            {...options, flags: entity.closed ? LWPolylineFlags.Closed : LWPolylineFlags.None},
          );
        }
      }
    }
  }
  return dxf.stringify();
}

function addLayer(dxf: DxfWriter, name: string, style: Style) {
  const layer = dxf.addLayer(name, Colors.White, style.dashed ? 'DASHED' : 'Continuous');
  // Colour 7 shows black on white and white on black; a true black would vanish in most CAD programs.
  if (style.color !== '#000000') layer.trueColor = TrueColor.fromHex(style.color);
}
