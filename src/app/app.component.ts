import {
  Component,
  ElementRef,
  OnDestroy,
  afterNextRender,
  computed,
  effect,
  signal,
  viewChild,
} from '@angular/core';

import {findFrame} from './dxf/frame';
import {ConvertOptions, convert} from './dxf/geometry';
import type {PageContent, Rect} from './dxf/model';
import {Pdf} from './dxf/pdf';
import {preview} from './dxf/preview';
import {MM_PER_POINT, writeDxf} from './dxf/write';

type Mode = 'box' | 'measure' | 'pan';
type Point = [number, number];

const HINTS: Record<Mode, string> = {
  box: '点方框内部自动选中 · 拖动框选 · 滚轮缩放 · 右键拖动平移',
  measure: '点两个点，会自动吸附到线的端点 · 滚轮缩放',
  pan: '拖动平移 · 滚轮缩放',
};
/** What to call the parts of a DXF that are left out. */
const SKIPPED: Record<string, string> = {
  MULTILEADER: '多重引线',
  LEADER_ARROW: '引线箭头',
  LAYOUT: '布局（图纸空间）',
  XCLIP: '图块裁剪',
  IMAGE: '图片',
  WIPEOUT: '遮罩',
  '3DSOLID': '三维实体',
  INSERT: '缺少内容的图块',
  XLINE: '构造线',
  RAY: '射线',
  OLE2FRAME: '嵌入对象',
};
const ERRORS: Record<string, string> = {
  password: '这个 PDF 有密码，请先去掉密码',
  dwg: '这是 DWG 文件，请先另存为 DXF',
  binary: '这是二进制 DXF，请另存为普通（ASCII）DXF',
};
const SNAP_PIXELS = 10;
/** Smaller frames on screen are parts of letters and symbols, not something to select. */
const FRAME_PIXELS = 16;

@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.scss'],
})
export class AppComponent implements OnDestroy {
  readonly modes: {id: Mode; label: string}[] = [
    {id: 'box', label: '框选'},
    {id: 'measure', label: '量尺寸'},
    {id: 'pan', label: '平移'},
  ];
  readonly turnButtons = [
    {by: 3, icon: '↺', label: '向左旋转 90°'},
    {by: 1, icon: '↻', label: '向右旋转 90°'},
  ];
  readonly styles = [
    {solid: true, label: '实心'},
    {solid: false, label: '轮廓线'},
  ];
  readonly toggles: {
    key: keyof ConvertOptions;
    label: string;
    help?: string;
    shown?: () => boolean;
  }[] = [
    {key: 'cut', label: '在框边剪断线条'},
    {key: 'fills', label: '包含填充图形'},
    {key: 'text', label: '包含文字'},
    {key: 'textOutlines', label: '文字转成图形'},
    {key: 'thick', label: '粗线（0.1 mm 起）转成轮廓线', shown: () => !this.options().solid},
    {
      key: 'round',
      label: '保留粗线的圆头圆角',
      help:
        'DXF 里带宽度的线只能是方头尖角。打开后，圆头或圆角的粗线（0.1 mm 起）会转成填充图形，外观和 PDF 一致。\n' +
        '打开：用于印刷、激光打标，或要求外观准确时。\n' +
        '关闭：需要在 CAD 里继续编辑这些线、修改线宽时。',
      // Lines read from a DXF never have round ends.
      shown: () => this.options().solid && this.kind() === 'pdf',
    },
  ];

  fileName = signal('');
  kind = signal<'pdf' | 'dxf'>('pdf');
  pages = signal(0);
  index = signal(0);
  /** Quarter turns clockwise. */
  private turns = 0;
  content = signal<PageContent | null>(null);
  /** Whether stamps and comments are shown and exported. */
  annotations = signal(false);
  loading = signal(false);
  notice = signal<string | null>(null);

  mode = signal<Mode>('box');
  options = signal<ConvertOptions>({
    cut: true,
    fills: true,
    text: true,
    textOutlines: true,
    solid: true,
    thick: false,
    round: true,
  });
  ratio = signal(1);
  /** The chosen area; `dragging` is the one still being drawn. */
  box = signal<Rect | null>(null);
  dragging = signal<Rect | null>(null);
  points = signal<Point[]>([]);
  private hover = signal<Point | null>(null);

  shownToggles = computed(() => this.toggles.filter(t => t.shown?.() ?? true));
  skipped = computed(() =>
    (this.content()?.skipped ?? [])
      .map(([kind, count]) => `${SKIPPED[kind] ?? kind}${count > 1 ? ` ${count} 个` : ''}`)
      .join('、'),
  );
  hint = computed(() => HINTS[this.mode()]);
  entities = computed(() => {
    const [content, box] = [this.content(), this.box()];
    return content && box ? convert(content, box, this.options()) : [];
  });
  size = computed(() => {
    const box = this.dragging() ?? this.box();
    const scale = MM_PER_POINT * this.ratio();
    return box && {width: (box.x1 - box.x0) * scale, height: (box.y1 - box.y0) * scale};
  });
  /** Distance between the two measured points on paper, in mm. */
  measured = computed(() => {
    const [a, b] = this.points();
    return b ? Math.hypot(a[0] - b[0], a[1] - b[1]) * MM_PER_POINT : null;
  });
  private preview = computed(() => {
    const box = this.box();
    return box && preview(this.entities(), box, this.options().solid);
  });
  private ends = computed(() =>
    (this.content()?.shapes ?? []).flatMap(shape =>
      shape.subpaths.flatMap(run =>
        run.flatMap(s => [[s[0], s[1]] as Point, [s[s.length - 2], s[s.length - 1]] as Point]),
      ),
    ),
  );

  private canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private pdf = new Pdf();
  /** Screen pixels per point, and the page position of the top left corner. */
  private view = signal({scale: 1, x: 0, y: 0});
  private viewport = signal({width: 0, height: 0});
  private drawn = signal<{bitmap: ImageBitmap; area: Rect} | null>(null);
  private grab: {id: number; from: Point; pan: boolean; last: Point} | null = null;
  /** Whether the page still sits where `fit` put it. */
  private fitted = true;
  private opening = 0;
  private rendering = false;
  private stale = false;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private resize = new ResizeObserver(([{contentRect}]) => {
    const {width, height} = contentRect;
    this.viewport.set({width, height});
    // The side panel takes its space only once a page is open.
    if (this.fitted) this.fit();
  });

  constructor() {
    afterNextRender(() => this.resize.observe(this.canvas().nativeElement));
    effect(() => this.draw());
    effect(() => {
      this.view();
      this.viewport();
      if (this.content()) void this.render();
    });
  }

  ngOnDestroy() {
    this.resize.disconnect();
  }

  pick(input: HTMLInputElement) {
    void this.openFile(input.files?.[0]);
    // Lets the same file be picked again after it has changed.
    input.value = '';
  }

  async openFile(file?: File) {
    if (!file) return;
    const turn = ++this.opening;
    this.loading.set(true);
    try {
      const {pages, kind} = await this.pdf.open(await file.arrayBuffer());
      if (turn !== this.opening) return;
      this.fileName.set(file.name);
      this.pages.set(pages);
      this.kind.set(kind);
      // Text in a DXF is better kept as text: its font is not in the file, so its outlines are not either.
      this.options.update(options => ({...options, textOutlines: kind === 'pdf'}));
      this.ratio.set(1);
      this.turns = 0;
      this.annotations.set(false);
      await this.go(0);
    } catch (error) {
      const reason = error instanceof Error ? ERRORS[error.message] : undefined;
      this.say(reason ?? '打不开这个文件，请确认是 PDF 或 DXF');
      console.error(error);
    } finally {
      if (turn === this.opening) this.loading.set(false);
    }
  }

  /** @param by quarter turns clockwise: 1 or 3 */
  async rotate(by: number) {
    const {x1: width, y1: height} = this.content()!.bounds;
    const box = this.box();
    this.turns = (this.turns + by) % 4;
    await this.go(this.index());
    if (!box) return;
    const {x0, y0, x1, y1} = box;
    this.box.set(
      by === 1
        ? {x0: height - y1, y0: x0, x1: height - y0, y1: x1}
        : {x0: y0, y0: width - x1, x1: y1, y1: width - x0},
    );
  }

  async toggleAnnotations() {
    const box = this.box();
    this.annotations.update(shown => !shown);
    await this.go(this.index());
    this.box.set(box);
  }

  async go(index: number) {
    const content = await this.pdf.page(index, this.turns, this.annotations());
    this.index.set(index);
    this.box.set(null);
    this.dragging.set(null);
    this.points.set([]);
    this.drawn()?.bitmap.close();
    this.drawn.set(null);
    this.content.set(content);
    this.fit();
  }

  setMode(mode: Mode) {
    this.mode.set(mode);
    this.hover.set(null);
  }

  cancel() {
    this.grab = null;
    this.dragging.set(null);
    if (this.points().length === 1) this.points.set([]);
  }

  toggle(key: keyof ConvertOptions) {
    this.options.update(options => ({...options, [key]: !options[key]}));
  }

  setSolid(solid: boolean) {
    this.options.update(options => ({...options, solid}));
  }

  setRatio(value: string) {
    if (Number(value) > 0) this.ratio.set(Number(value));
    else this.say('比例要大于 0');
  }

  calibrate(value: string) {
    const paper = this.measured();
    if (paper && Number(value) > 0) this.ratio.set(Number(value) / paper);
    else this.say('距离要大于 0');
  }

  selectAll() {
    const {extent, bounds} = this.content()!;
    this.box.set(extent ?? bounds);
  }

  private fitScale(): number {
    const {x0, y0, x1, y1} = this.content()!.bounds;
    const {width, height} = this.viewport();
    return Math.min(width / (x1 - x0), height / (y1 - y0)) * 0.94;
  }

  fit() {
    const bounds = this.content()?.bounds;
    const {width, height} = this.viewport();
    if (!bounds || !width || !height) return;
    const [w, h] = [bounds.x1 - bounds.x0, bounds.y1 - bounds.y0];
    const scale = this.fitScale();
    this.fitted = true;
    this.view.set({
      scale,
      x: bounds.x0 - (width / scale - w) / 2,
      y: bounds.y0 - (height / scale - h) / 2,
    });
  }

  download() {
    const {x0, y0, x1, y1} = this.box()!;
    const size = {width: x1 - x0, height: y1 - y0};
    const text = writeDxf(this.entities(), this.ratio(), size, this.options().solid);
    const url = URL.createObjectURL(new Blob([text], {type: 'application/dxf'}));
    const link = document.createElement('a');
    link.href = url;
    const name = this.fileName().replace(/\.(pdf|dxf)$/i, '');
    // Part of a DXF must not take the name of the whole.
    const part = this.kind() === 'dxf' ? '-部分' : this.pages() > 1 ? `-p${this.index() + 1}` : '';
    link.download = `${name}${part}.dxf`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    this.say('已下载 DXF');
  }

  round(value: number, digits: number): number {
    return Number(value.toFixed(digits));
  }

  down(event: PointerEvent) {
    if (!this.content() || this.grab) return;
    const at: Point = [event.offsetX, event.offsetY];
    const pan = event.button !== 0 || this.mode() === 'pan';
    if (!pan && this.mode() === 'measure') {
      const point = this.snap(at);
      this.points.update(points => (points.length === 1 ? [points[0], point] : [point]));
      return;
    }
    this.canvas().nativeElement.setPointerCapture(event.pointerId);
    this.grab = {id: event.pointerId, from: this.toPage(at), pan, last: at};
  }

  move(event: PointerEvent) {
    const at: Point = [event.offsetX, event.offsetY];
    const grab = this.grab;
    if (!grab) {
      if (this.mode() === 'measure' && this.content()) this.hover.set(this.snap(at));
      return;
    }
    if (event.pointerId !== grab.id) return;

    if (grab.pan) {
      this.fitted = false;
      const [dx, dy] = [at[0] - grab.last[0], at[1] - grab.last[1]];
      this.view.update(v => ({...v, x: v.x - dx / v.scale, y: v.y - dy / v.scale}));
      grab.last = at;
    } else {
      const [x, y] = this.toPage(at);
      const [fx, fy] = grab.from;
      this.dragging.set({
        x0: Math.min(x, fx),
        y0: Math.min(y, fy),
        x1: Math.max(x, fx),
        y1: Math.max(y, fy),
      });
    }
  }

  up(event: PointerEvent) {
    const grab = this.grab;
    if (event.pointerId !== grab?.id) return;
    this.grab = null;
    const box = this.dragging();
    this.dragging.set(null);
    // Anything smaller is a click, not a box.
    const least = 4 / this.view().scale;
    if (event.type !== 'pointerup' || grab.pan) return;
    if (box && box.x1 - box.x0 > least && box.y1 - box.y0 > least) {
      this.box.set(box);
    } else if (!box || (box.x1 - box.x0 <= least && box.y1 - box.y0 <= least)) {
      this.selectFrame(grab.from);
    }
  }

  private selectFrame([x, y]: Point) {
    const frame = findFrame(this.content()!, x, y, FRAME_PIXELS / this.view().scale);
    if (frame) {
      this.box.set(frame);
      this.notice.set(null);
    } else this.say('这里没有找到方框，请拖动框选');
  }

  wheel(event: WheelEvent) {
    event.preventDefault();
    if (!this.content()) return;
    this.fitted = false;
    const [x, y] = this.toPage([event.offsetX, event.offsetY]);
    // Some mice report lines instead of pixels.
    const delta = event.deltaY * (event.deltaMode === 1 ? 33 : 1);
    this.view.update(v => {
      const least = Math.min(0.02, this.fitScale() / 4);
      const scale = Math.min(2000, Math.max(least, v.scale * Math.exp(-delta * 0.0015)));
      return {scale, x: x - event.offsetX / scale, y: y - event.offsetY / scale};
    });
  }

  private toPage([x, y]: Point): Point {
    const view = this.view();
    return [view.x + x / view.scale, view.y + y / view.scale];
  }

  private snap(at: Point): Point {
    const [x, y] = this.toPage(at);
    let best: Point = [x, y];
    let reach = SNAP_PIXELS / this.view().scale;
    for (const end of this.ends()) {
      const distance = Math.hypot(end[0] - x, end[1] - y);
      if (distance < reach) [best, reach] = [end, distance];
    }
    return best;
  }

  /** Render what is on screen, one request at a time; the old picture is stretched meanwhile. */
  private async render() {
    if (this.rendering) {
      this.stale = true;
      return;
    }
    this.rendering = true;
    try {
      do {
        this.stale = false;
        const content = this.content();
        const view = this.view();
        const {width, height} = this.viewport();
        if (!content || !width || !height) return;
        const scale = view.scale * devicePixelRatio;
        const size = {
          width: Math.ceil(width * devicePixelRatio),
          height: Math.ceil(height * devicePixelRatio),
        };
        const bitmap = await this.pdf.render({scale, x: view.x, y: view.y, ...size});
        if (content !== this.content()) {
          bitmap.close();
          this.stale = true;
          continue;
        }
        const old = this.drawn();
        this.drawn.set({
          bitmap,
          area: {
            x0: view.x,
            y0: view.y,
            x1: view.x + size.width / scale,
            y1: view.y + size.height / scale,
          },
        });
        old?.bitmap.close();
      } while (this.stale);
    } catch (error) {
      console.error(error);
      this.say('显示页面时出错');
    } finally {
      this.rendering = false;
    }
  }

  private draw() {
    const canvas = this.canvas().nativeElement;
    const {width, height} = this.viewport();
    const {scale, x, y} = this.view();
    const content = this.content();
    const drawn = this.drawn();
    const box = this.dragging() ?? this.box();
    const preview = this.dragging() ? null : this.preview();
    const points = this.points();
    const hover = this.mode() === 'measure' ? this.hover() : null;

    const ratio = devicePixelRatio;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const c = canvas.getContext('2d')!;
    if (!content) return;

    // From here on, one unit is one point on the page.
    c.setTransform(scale * ratio, 0, 0, scale * ratio, -x * scale * ratio, -y * scale * ratio);
    const pixel = 1 / scale;
    const rect = (r: Rect): [number, number, number, number] => [
      r.x0,
      r.y0,
      r.x1 - r.x0,
      r.y1 - r.y0,
    ];

    c.save();
    c.beginPath();
    c.rect(...rect(content.bounds));
    c.clip();
    c.fillStyle = '#fff';
    c.fillRect(...rect(content.bounds));
    if (drawn) c.drawImage(drawn.bitmap, ...rect(drawn.area));
    c.restore();

    if (box) {
      if (preview) {
        // Fade the page, so that what will be exported stands out.
        c.fillStyle = 'rgb(255 255 255 / 0.75)';
        c.fillRect(...rect(box));
        c.strokeStyle = c.fillStyle = '#dc2626';
        for (const path of preview.solids) c.fill(path, 'evenodd');
        for (const {path, width} of preview.wide) {
          c.lineWidth = Math.max(width, 1.25 * pixel);
          c.stroke(path);
        }
        c.lineWidth = 1.25 * pixel;
        for (const path of preview.lines) c.stroke(path);
      }
      c.fillStyle = 'rgb(37 99 235 / 0.06)';
      c.fillRect(...rect(box));
      c.strokeStyle = '#2563eb';
      c.lineWidth = 1.5 * pixel;
      c.setLineDash([6 * pixel, 4 * pixel]);
      c.strokeRect(...rect(box));
      c.setLineDash([]);
    }

    const line = points.length === 1 && hover ? [points[0], hover] : points;
    c.strokeStyle = c.fillStyle = '#16a34a';
    c.lineWidth = 2 * pixel;
    if (line.length === 2) {
      c.beginPath();
      c.moveTo(...line[0]);
      c.lineTo(...line[1]);
      c.stroke();
    }
    for (const [px, py] of hover ? [...line, hover] : line) {
      c.beginPath();
      c.arc(px, py, 4 * pixel, 0, 2 * Math.PI);
      c.fill();
    }
  }

  private say(message: string) {
    clearTimeout(this.noticeTimer);
    this.notice.set(message);
    this.noticeTimer = setTimeout(() => this.notice.set(null), 4000);
  }
}
