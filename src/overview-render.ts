/**
 * `ptc overview` output: a table sized to the terminal (with borders and colour there), a plain one when piped,
 * Markdown for chats, or JSON.
 */
import { oneLine } from './text.ts';
import { CLIENTS, compact, type Client, type Overview, type State, type Variant } from './overview.ts';

const CLIENT_HEADER: Record<Client, string> = { code: 'Claude Code', desktop: 'Desktop chat' };
const STATE_TEXT: Record<State, string> = { on: 'on', off: 'off', standby: 'standby', '?': '?', 'n/a': '—' };

interface Table {
  headers: string[];
  rows: string[][];
  /** Row indexes that start a new group (a rule is drawn above them). */
  breaks: Set<number>;
}

function fullTable(variants: readonly Variant[]): Table {
  const rows: string[][] = [];
  const breaks = new Set<number>();
  const size = new Map<string, number>();
  for (const v of variants) size.set(v.group, (size.get(v.group) ?? 0) + 1);
  variants.forEach((v, i) => {
    const previous = variants[i - 1]?.group;
    // A rule around each group of several variants; single ones run on.
    if (previous !== undefined && v.group !== previous && (size.get(v.group)! > 1 || size.get(previous)! > 1)) breaks.add(i);
    rows.push([v.group === v.name ? v.name : `${v.name} (${v.group})`, v.type, v.location, v.connection, ...CLIENTS.map((c) => STATE_TEXT[v.state[c]])]);
  });
  return { headers: ['Name', 'Type', 'Location', 'Connection', ...CLIENTS.map((c) => CLIENT_HEADER[c])], rows, breaks };
}

function compactTable(variants: readonly Variant[]): Table {
  return {
    headers: ['Name', 'Type', 'Location', ...CLIENTS.map((c) => CLIENT_HEADER[c])],
    rows: compact(variants).map((r) => [r.name, r.type, r.location, ...CLIENTS.map((c) => r.cells[c].text)]),
    breaks: new Set(),
  };
}

const width = (s: string): number => [...s].length;
const cut = (s: string, max: number): string => (width(s) <= max ? s : `${[...s].slice(0, Math.max(0, max - 1)).join('')}…`);
const pad = (s: string, n: number): string => s + ' '.repeat(Math.max(0, n - width(s)));

/** Column widths that fit `columns`: the widest shrinkable column gives way first, down to 8. */
function fit(table: Table, columns: number, border: boolean): number[] {
  const widths = table.headers.map((h, i) => Math.max(width(h), ...table.rows.map((r) => width(r[i]!))));
  const overhead = border ? 3 * widths.length + 1 : 2 * (widths.length - 1);
  const shrinkable = (i: number): boolean => i !== 2;
  while (widths.reduce((a, b) => a + b, 0) + overhead > columns) {
    let widest = -1;
    widths.forEach((w, i) => {
      if (shrinkable(i) && w > 8 && (widest < 0 || w > widths[widest]!)) widest = i;
    });
    if (widest < 0) break;
    widths[widest]!--;
  }
  return widths;
}

const COLOURS: Array<[RegExp, string]> = [
  [/⚠/, '33'],
  [/^(on|via PTC|direct)/, '32'],
  [/^standby/, '36'],
  [/^(off|—|\?)/, '2'],
];
const colour = (text: string, cell: string): string => {
  const code = COLOURS.find(([re]) => re.test(cell.trim()))?.[1];
  return code ? `\u001b[${code}m${text}\u001b[0m` : text;
};

/** For a terminal: borders, sized to `columns`, long cells cut with `…`; coloured when `colour` is set. */
function boxed(table: Table, columns: number, useColour: boolean): string {
  const widths = fit(table, columns, true);
  const rule = (l: string, m: string, r: string): string => `${l}${widths.map((w) => '─'.repeat(w + 2)).join(m)}${r}`;
  const line = (cells: string[], header = false): string =>
    `│${cells
      .map((c, i) => {
        const text = pad(cut(c, widths[i]!), widths[i]!);
        return ` ${useColour && !header && i >= 3 ? colour(text, c) : text} `;
      })
      .join('│')}│`;
  const out = [rule('┌', '┬', '┐'), line(table.headers, true), rule('├', '┼', '┤')];
  table.rows.forEach((r, i) => {
    if (table.breaks.has(i)) out.push(rule('├', '┼', '┤'));
    out.push(line(r));
  });
  out.push(rule('└', '┴', '┘'));
  return out.join('\n');
}

/** For pipes: aligned columns, nothing cut, no borders, so grep and less work on it. */
function plain(table: Table): string {
  const widths = table.headers.map((h, i) => Math.max(width(h), ...table.rows.map((r) => width(r[i]!))));
  return [table.headers, ...table.rows].map((r) => r.map((c, i) => (i === r.length - 1 ? c : pad(c, widths[i]!))).join('  ')).join('\n');
}

const mdCell = (s: string): string => s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[`*_<>[\]]/g, (c) => `\\${c}`);
function markdown(table: Table): string {
  return [table.headers, table.headers.map(() => '---'), ...table.rows].map((r) => `| ${r.map(mdCell).join(' | ')} |`).join('\n');
}

export type OverviewFormat = 'terminal' | 'plain' | 'markdown';

export function renderOverview(overview: Overview, options: { compact?: boolean; format: OverviewFormat; columns?: number; colour?: boolean }): string {
  const table = options.compact ? compactTable(overview.variants) : fullTable(overview.variants);
  const body = !table.rows.length
    ? "No integrations found in Claude Code's, Claude Desktop's or Pro-Tool-Call's files."
    : options.format === 'markdown' ? markdown(table) : options.format === 'terminal' ? boxed(table, options.columns ?? 120, options.colour ?? false) : plain(table);
  const notes = [
    ...(overview.project ? [`Claude Code: for ${oneLine(overview.project, 300)}.`] : []),
    'States: on, off, standby (Pro-Tool-Call loads nothing while the claude.ai connectors are used), ? (not known from the files), — (not in that client).',
    ...overview.notes,
  ];
  return [body, '', ...notes.map((n) => (options.format === 'markdown' ? `- ${mdCell(n)}` : n))].join('\n');
}

export function overviewJson(overview: Overview): string {
  return JSON.stringify({
    ...(overview.project ? { project: overview.project } : {}),
    variants: overview.variants.map((v) => ({ group: v.group, name: v.name, type: v.type, location: v.location, connection: v.connection, claudeCode: v.state.code, desktopChat: v.state.desktop })),
    compact: compact(overview.variants).map((r) => ({ name: r.name, type: r.type, location: r.location, claudeCode: r.cells.code.text, desktopChat: r.cells.desktop.text, duplicate: CLIENTS.some((c) => r.cells[c].duplicate) })),
    notes: overview.notes,
  });
}
