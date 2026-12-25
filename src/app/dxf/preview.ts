import {Entity, circleOf} from './geometry';
import type {Rect} from './model';

const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** The converted entities themselves, back in page coordinates, so the preview shows the result. */
export function outline(entities: Entity[], box: Rect): Path2D {
  const path = new Path2D();
  const X = (x: number) => box.x0 + x;
  const Y = (y: number) => box.y1 - y;

  for (const entity of entities) {
    switch (entity.type) {
      case 'circle':
        path.moveTo(X(entity.x + entity.r), Y(entity.y));
        path.arc(X(entity.x), Y(entity.y), entity.r, 0, 2 * Math.PI);
        break;
      case 'arc': {
        const start = radians(entity.start);
        path.moveTo(
          X(entity.x + entity.r * Math.cos(start)),
          Y(entity.y + entity.r * Math.sin(start)),
        );
        path.arc(X(entity.x), Y(entity.y), entity.r, -start, -radians(entity.end), true);
        break;
      }
      case 'text': {
        // DXF text has no outline of its own here; a box shows where it goes.
        const [cos, sin] = [Math.cos(radians(entity.angle)), Math.sin(radians(entity.angle))];
        const [w, h] = [entity.size * 0.5 * entity.value.length, entity.size * 0.72];
        const at = (u: number, v: number): [number, number] => [
          X(entity.x + u * cos - v * sin),
          Y(entity.y + u * sin + v * cos),
        ];
        path.moveTo(...at(0, 0));
        path.lineTo(...at(w, 0));
        path.lineTo(...at(w, h));
        path.lineTo(...at(0, h));
        path.closePath();
        break;
      }
      case 'polyline': {
        const {vertices, closed} = entity;
        path.moveTo(X(vertices[0].x), Y(vertices[0].y));
        for (let i = 0; i < vertices.length - (closed ? 0 : 1); i++) {
          const a = vertices[i];
          const b = vertices[(i + 1) % vertices.length];
          if (!a.bulge) {
            path.lineTo(X(b.x), Y(b.y));
            continue;
          }
          const {x, y, r} = circleOf({x0: a.x, y0: a.y, x1: b.x, y1: b.y, bulge: a.bulge});
          const from = Math.atan2(a.y - y, a.x - x);
          const to = Math.atan2(b.y - y, b.x - x);
          path.arc(X(x), Y(y), r, -from, -to, a.bulge > 0);
        }
        if (closed) path.closePath();
      }
    }
  }
  return path;
}
