# PDF / DXF 转 DXF

Open a PDF or a DXF, click inside a frame or drag a box around part of a page, and download just that part as a DXF. Everything runs
in the browser; files are never uploaded.

- `src/app/dxf/pdf.worker.ts` reads the page with [MuPDF.js](https://mupdfjs.readthedocs.io) in a worker
- `src/app/dxf/read-dxf.ts` reads the model space of a DXF as such a page, with `dxf-tags.ts`, `dxf-text.ts` and
  `curves.ts`; `draw-page.ts` draws it. What it cannot read is listed on screen: multileaders, pattern hatches, paper
  layouts, 3D
- `src/app/dxf/frame.ts` finds the frame around a click
- `src/app/dxf/geometry.ts` clips to the box, joins lines, and turns Béziers back into arcs and circles
- `src/app/dxf/solids.ts` puts back together fills that CAD programs split into pieces
- `src/app/dxf/fill.ts` works out the areas to fill, with their holes
- `src/app/dxf/thicken.ts` turns thick lines into outlines
- `src/app/dxf/write.ts` writes the DXF, in millimetres, with a layer per colour and line width, or the layers of the DXF it came from

```sh
bun install
bun run start   # http://localhost:4200
bun test
bun run build
```

Only vector PDFs can be converted. Scans have no lines to extract.

## Licence

AGPL-3.0-or-later, see `LICENSE`. MuPDF.js has the same licence, which asks a public site to offer its
source: keep this repo public and push before deploying.
