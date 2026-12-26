import {Entity, THICK, Vertex, circleOf} from './geometry';
import type {Rect} from './model';

const MARKER = 2;
const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** The converted entities themselves, back in page coordinates, so the preview shows the result. */
function outline(entities: Entity[], box: Rect): Path2D {
  const path = new Path2D();
  const X = (x: number) => box.x0 + x;
  const Y = (y: number) => box.y1 - y;

  const trace = (vertices: Vertex[], closed: boolean) => {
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
  };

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
      case 'point': {
        const [x, y] = [X(entity.x), Y(entity.y)];
        path.moveTo(x - MARKER, y);
        path.lineTo(x + MARKER, y);
        path.moveTo(x, y - MARKER);
        path.lineTo(x, y + MARKER);
        break;
      }
      case 'polyline':
        trace(entity.vertices, entity.closed);
        break;
      case 'solid':
        for (const loop of entity.loops) trace(loop, true);
    }
  }
  return path;
}

/** Browsers take ever longer to add to a path that is already long. */
const inParts = (entities: Entity[]) =>
  Array.from({length: Math.ceil(entities.length / 500)}, (_, i) =>
    entities.slice(i * 500, (i + 1) * 500),
  );

export interface Preview {
  /** Drawn as thin lines, whatever the zoom. */
  lines: Path2D[];
  /** Filled one by one, so that overlaps stay solid. */
  solids: Path2D[];
  /** Lines with a width, in points. */
  wide: {path: Path2D; width: number}[];
}

export function preview(entities: Entity[], box: Rect, solid: boolean): Preview {
  const isSolid = (e: Entity) => e.type === 'solid';
  const isWide = (e: Entity) => solid && !e.style.fill && e.style.width >= THICK;
  return {
    lines: inParts(entities.filter(e => !isSolid(e) && !isWide(e))).map(part => outline(part, box)),
    solids: entities.filter(isSolid).map(e => outline([e], box)),
    wide: entities.filter(isWide).map(e => ({path: outline([e], box), width: e.style.width})),
  };
}
