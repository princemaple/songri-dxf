/** A DXF file is a list of these: a number that says what the value is, and the value. */
export type Tag = [code: number, value: string];

/** An entity or table row, with the vertices or attributes that belong to it. */
export interface Item {
  type: string;
  tags: Tag[];
  children: Item[];
}

export interface Dxf {
  header: Map<string, string>;
  tables: Item[];
  blocks: {head: Item; items: Item[]}[];
  entities: Item[];
  /** Whether some block is shown only in part. */
  hasClippedBlocks: boolean;
}

const CODE_PAGES: Record<string, string> = {
  ANSI_936: 'gbk',
  GB2312: 'gbk',
  ANSI_950: 'big5',
  ANSI_932: 'shift_jis',
  ANSI_949: 'euc-kr',
};

/** @throws Error 'dwg', 'binary' or 'unknown' if it is not a DXF this can read */
export function decodeDxf(data: ArrayBuffer): string {
  const start = new TextDecoder('latin1').decode(data.slice(0, 4096));
  if (/^AC10\d\d/.test(start)) throw new Error('dwg');
  if (start.startsWith('AutoCAD Binary DXF')) throw new Error('binary');
  if (!/^\s*\d+\s*[\r\n]/.test(start.replace(/^\u00ef\u00bb\u00bf/, '')))
    throw new Error('unknown');

  const latin = /\$ACADVER\s+1\s+AC(\d+)/.exec(start);
  // UTF-8 came with AutoCAD 2007; files before it name their encoding.
  if (!latin || Number(latin[1]) >= 1021) return new TextDecoder().decode(data);
  const page = /\$DWGCODEPAGE\s+3\s+(\S+)/.exec(start)?.[1].toUpperCase() ?? '';
  const windows = /^ANSI_(125\d|874)$/.exec(page);
  const label = CODE_PAGES[page] ?? (windows ? `windows-${windows[1]}` : 'windows-1252');
  return new TextDecoder(label).decode(data);
}

export function parseDxf(text: string): Dxf {
  const lines = text.split(/\r\n|\r|\n/);
  const dxf: Dxf = {
    header: new Map(),
    tables: [],
    blocks: [],
    entities: [],
    hasClippedBlocks: false,
  };
  let section = '';
  let block: Dxf['blocks'][number] | null = null;
  let item: Item | null = null;
  /** The polyline or insert whose vertices or attributes follow. */
  let owner: Item | null = null;
  let variable = '';
  /** Extra data at the end of an entity repeats the codes of the entity itself. */
  let ignored = false;
  let group = false;

  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number.parseInt(lines[i], 10);
    const value = lines[i + 1];
    if (code === 0) {
      const type = value.trim();
      item = {type, tags: [], children: []};
      ignored = group = false;
      if (type === 'EOF') break;
      if (type === 'SECTION' || type === 'ENDSEC') {
        section = '';
        block = owner = null;
      } else if (type === 'BLOCK') {
        dxf.blocks.push((block = {head: item, items: []}));
      } else if (type === 'ENDBLK') {
        block = owner = null;
      } else if (type === 'SEQEND') {
        owner = null;
      } else if (section === 'TABLES') {
        dxf.tables.push(item);
      } else if (section === 'BLOCKS' || section === 'ENTITIES') {
        const isPart = owner && (type === 'VERTEX' || type === 'ATTRIB');
        if (isPart) owner!.children.push(item);
        else {
          (block?.items ?? dxf.entities).push(item);
          owner = type === 'POLYLINE' || type === 'INSERT' ? item : null;
        }
      } else if (type === 'SPATIAL_FILTER') {
        dxf.hasClippedBlocks = true;
      }
      continue;
    }
    if (!item || Number.isNaN(code)) continue;
    if (item.type === 'SECTION' && !section) section = code === 2 ? value.trim() : '';
    else if (section === 'HEADER') {
      if (code === 9) variable = value.trim();
      else if (!dxf.header.has(variable)) dxf.header.set(variable, value.trim());
    } else if (section === 'TABLES' || section === 'BLOCKS' || section === 'ENTITIES') {
      if (code === 101 || code >= 1000) ignored = true;
      if (code === 102) group = value.trim().startsWith('{');
      else if (!ignored && !group && code !== 5 && code !== 100) item.tags.push([code, value]);
    }
  }
  if (!section && !dxf.entities.length && !dxf.blocks.length) throw new Error('unknown');
  return dxf;
}
