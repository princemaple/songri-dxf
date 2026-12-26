import type {Segment} from './model';
import {CAP_HEIGHT} from './model';

export interface Glyph {
  /** One unit to the em, y pointing up; null if the font lacks the letter. */
  outline: Segment[][] | null;
  advance: number;
}
export type Letters = (letter: string) => Glyph;

/** Text in one format. */
export interface Chunk {
  value: string;
  /** Height of the capitals. */
  height: number;
  /** Width of the letters, 1 for normal. */
  stretch: number;
  /** Numbered colour, if the text sets one. */
  color?: number;
  /** Height above the line, for fractions and tolerances. */
  raise?: number;
  /** Starts where the chunk before it started. */
  under?: boolean;
}

/** Letters in one format next to each other. */
interface Run {
  value: string;
  x: number;
  y: number;
  em: number;
  height: number;
  stretch: number;
  color?: number;
  /** Positions are in ems, before stretching. */
  glyphs: {x: number; outline: Segment[][] | null}[];
}
export interface Line {
  runs: Run[];
  width: number;
}

/** How far text may run over its column: our letters are not quite as wide as those of the CAD font. */
const SLACK = 1.1;

const unescape = (value: string) =>
  value.replace(/\\U\+([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

const signs = (value: string) =>
  value
    .replace(/%%c/gi, 'Ø')
    .replace(/%%d/gi, '°')
    .replace(/%%p/gi, '±')
    .replace(/%%[uok]/gi, '')
    .replace(/%%(\d{3})/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/%%%/g, '%');

export const plainText = (value: string) => signs(unescape(value));

/** Splits formatted text into its lines. */
export function formatText(source: string, base: Chunk | Omit<Chunk, 'value'>): Chunk[][] {
  const text = unescape(source);
  const rows: Chunk[][] = [[]];
  let format: Omit<Chunk, 'value'> = {height: base.height, stretch: base.stretch};
  const outer: (typeof format)[] = [];
  let value = '';
  const flush = () => {
    if (value) rows[rows.length - 1].push({...format, value: signs(value)});
    value = '';
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{') {
      flush();
      outer.push(format);
    } else if (c === '}') {
      flush();
      format = outer.pop() ?? format;
    } else if (c === '^' && i + 1 < text.length) {
      // ^I is a tab, ^J a line break; "^ " stands for the sign itself.
      const next = text[++i];
      if (next === ' ') value += '^';
      else if (next === 'I') value += '    ';
      else if (next === 'J') {
        flush();
        rows.push([]);
      }
    } else if (c !== '\\') {
      value += c;
    } else {
      const command = text[++i];
      if (command === undefined) break;
      if ('\\{}'.includes(command)) value += command;
      else if (command === '~') value += '\u00a0';
      else if ('PXN'.includes(command)) {
        flush();
        rows.push([]);
      } else if ('fFACcHWTQpS'.includes(command)) {
        const end = text.indexOf(';', i);
        const argument = text.slice(i + 1, end < 0 ? text.length : end);
        i = end < 0 ? text.length : end;
        flush();
        if (command === 'S') rows[rows.length - 1].push(...stack(argument, format));
        else format = change(format, command, argument);
      }
      // The rest switch lines under or over the text on and off.
    }
  }
  flush();
  return rows;
}

function change(format: Omit<Chunk, 'value'>, command: string, argument: string) {
  const number = Number.parseFloat(argument);
  if (!(number >= 0)) return format;
  const relative = /x$/i.test(argument);
  if (command === 'H') return {...format, height: relative ? format.height * number : number};
  if (command === 'W') return {...format, stretch: relative ? format.stretch * number : number};
  if (command === 'C') return {...format, color: number === 256 ? undefined : number};
  return format;
}

/** One text above another, such as 1/2 or +0.1 over -0.2. */
function stack(argument: string, format: Omit<Chunk, 'value'>): Chunk[] {
  const parts = /^(.*?)([\^/#])(.*)$/s.exec(argument);
  if (!parts) return [{...format, value: signs(argument)}];
  const [, top, kind, bottom] = parts;
  if (kind === '#') return [{...format, value: signs(`${top}/${bottom}`)}];
  const small = {...format, height: format.height * 0.6};
  return [
    {...small, value: signs(top.trim()) || ' ', raise: format.height * 0.7},
    {...small, value: signs(bottom.trim()) || ' ', raise: -format.height * 0.2, under: true},
  ];
}

/** @param limit width at which lines are broken, 0 for never */
export function layOut(rows: Chunk[][], letters: Letters, limit = 0): Line[] {
  return rows
    .flatMap(row => (limit > 0 ? wrap(row, letters, limit * SLACK) : [row]))
    .map(row => {
      const runs: Run[] = [];
      let [x, start, width] = [0, 0, 0];
      for (const {value, height, stretch, color, raise = 0, under} of row) {
        if (!under) x = width;
        else x = start;
        start = x;
        const em = height / CAP_HEIGHT;
        let along = 0;
        const glyphs = [...value].map(letter => {
          const {outline, advance} = letters(letter);
          const glyph = {x: along, outline: /\s/.test(letter) ? [] : outline};
          along += advance;
          return glyph;
        });
        x += along * em * stretch;
        width = Math.max(width, x);
        if (value.trim())
          runs.push({value, x: start, y: raise, em, height, stretch, color, glyphs});
      }
      return {runs, width};
    });
}

function wrap(row: Chunk[], letters: Letters, limit: number): Chunk[][] {
  const out: Chunk[][] = [[]];
  let used = 0;
  for (const chunk of row) {
    const size = (value: string) =>
      ([...value].reduce((sum, letter) => sum + letters(letter).advance, 0) *
        chunk.height *
        chunk.stretch) /
      CAP_HEIGHT;
    if (chunk.raise !== undefined) {
      out[out.length - 1].push(chunk);
      if (!chunk.under) used += size(chunk.value);
      continue;
    }
    // Lines break after spaces, and between Chinese characters.
    let line = '';
    for (const word of chunk.value.match(
      /[\u2e80-\u9fff\uff00-\uffef]|[^\s\u2e80-\u9fff\uff00-\uffef]+\s*|\s+/g,
    ) ?? []) {
      if (used > 0 && used + size(word.trimEnd()) > limit) {
        if (line) out[out.length - 1].push({...chunk, value: line.trimEnd()});
        out.push([]);
        [line, used] = ['', 0];
      }
      line += word;
      used += size(word);
    }
    if (line) out[out.length - 1].push({...chunk, value: line});
  }
  return out;
}
