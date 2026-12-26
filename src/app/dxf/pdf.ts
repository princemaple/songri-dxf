import type {Opened, PageContent, Request} from './model';
import {type PackedPage, unpack} from './pack';

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** Talks to the worker that runs MuPDF. */
export class Pdf {
  private readonly worker = new Worker(new URL('./pdf.worker', import.meta.url), {type: 'module'});
  private readonly pending = new Map<number, Pending>();
  private lastId = 0;

  constructor() {
    this.worker.onmessage = ({data}) => {
      const request = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (data.error !== undefined) request?.reject(new Error(data.error));
      else request?.resolve(data.result);
    };
    this.worker.onerror = event => {
      for (const {reject} of this.pending.values()) reject(new Error(event.message));
      this.pending.clear();
    };
  }

  open(data: ArrayBuffer): Promise<Opened> {
    return this.send({type: 'open', data}, [data]);
  }

  page(index: number, turns: number, annotations: boolean): Promise<PageContent> {
    return this.send<PackedPage>({type: 'page', index, turns, annotations}).then(unpack);
  }

  render(area: Omit<Extract<Request, {type: 'render'}>, 'type'>): Promise<ImageBitmap> {
    return this.send({type: 'render', ...area});
  }

  private send<T>(request: Request, transfer: Transferable[] = []): Promise<T> {
    const id = ++this.lastId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {resolve: resolve as Pending['resolve'], reject});
      this.worker.postMessage({id, request}, transfer);
    });
  }
}
