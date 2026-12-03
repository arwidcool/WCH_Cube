// =============================================================================
//  export.js — text reports. Pure string building; no DOM, no file saving.
//  First real output of the Generate button (Phase 3). C code generation will
//  join these once the pin table is trusted.
// =============================================================================
import { M, S, PACKAGES, pinType, gpioSpeedFor, signalAf, sigName } from './model.js';
import { validateParam } from './params.js';
import { record } from './history.js';
import { E, compute } from './engine.js';
import { clockCalc, firstPre, hclkTap, tapSetting } from './clock.js';
// `user` is codegen's: main.c carries the same USER CODE blocks under the same
// option, and two copies of that helper would be two things to keep in step.
import { cFiles, gpioPlan, cfg, user, unwritableRemaps } from './codegen.js';
// The same answer codegen gives about whether GPIO_Init may touch a pad, so the pin map
// and the generated C cannot disagree about which pads belong to the part itself.
import { skippedClaim } from './constraints.js';
// project.js imports generatorOptions from here, so this is a cycle. It is safe
// because neither side reads the other at module-evaluation time - PROJECT is only
// touched inside functions - and build.py concatenates both into one scope anyway.
import { PROJECT } from './project.js';
import { zipFiles } from './zip.js';

const num = v => (Math.round(v * 1000) / 1000).toString();

// One row per physical pin of the current package, in pin-number order.
export function pinRows() {
  const e = E || compute();
  // Peripherals whose SELECTED pin plan is real (offered, claimed, exportable) but
  // that this part's generated C has no way to write - `remap_unwritable:` (SDMMC's
  // proven case). A pin claimed by one of these is exactly as real a plan as any
  // other for a HARDWARE export - the board needs the pad regardless of whether the
  // firmware can set the register yet - so it stays in every export, marked rather
  // than hidden or silently presented as if the generated C already drives it.
  const planningOnlyPids = new Set(unwritableRemaps().map(c => c.pid));
  const rows = [];
  for (const [n, names] of Object.entries(M._phys[S.pkg])) {
    const name = names[0];
    const info = e.pins[name];
    const g = S.gpio[name] || {};
    const type = pinType(name);
    rows.push({
      num: n === '0' ? '' : n,
      sortNum: n === '0' ? 1e6 : +n,
      name: names.join('/'),
      type,
      shorted: names.length > 1,
      signal: info ? info.label : (type === 'io' ? '' : type.toUpperCase()),
      mode: info ? (g.mode || (info.claims.some(c => c.who !== 'GPIO') ? 'Alternate Function Push Pull' : 'Input')) : '',
      pull: info ? (g.pull || 'No pull') : '',
      speed: info ? (gpioSpeedFor(g.speed) || '') : '',
      label: g.label || '',
      conflict: !!(info && info.state === 'conflict'),
      planningOnly: !!(info && info.claims.some(c => planningOnlyPids.has(c.who))),
    });
  }
  return rows.sort((a, b) => a.sortNum - b.sortNum);
}

const COLS = ['Pin', 'Name', 'Signal', 'Mode', 'Pull', 'Speed', 'User label', 'Note'];
const note = r => [r.conflict ? 'CONFLICT' : '', r.shorted ? 'shorted pins' : '', r.type !== 'io' ? r.type : '',
  r.planningOnly ? 'planning only - see generated C for the register this cannot write yet' : '']
  .filter(Boolean).join('; ');

export function pinTableMarkdown() {
  const rows = pinRows();
  const head = `# ${M.mcu.name} — pinout (${S.pkg})\n\n`;
  const body = [
    `| ${COLS.join(' | ')} |`,
    `|${COLS.map(() => '---').join('|')}|`,
    ...rows.map(r => `| ${[r.num, r.name, r.signal, r.mode, r.pull, r.speed, r.label, note(r)].map(v => String(v).replace(/\|/g, '\\|')).join(' | ')} |`),
  ].join('\n');
  const conflicts = (E || compute()).conflictList;
  const tail = conflicts.length
    ? `\n\n**${conflicts.length} pin conflict${conflicts.length > 1 ? 's' : ''}:**\n` + conflicts.map(c => `- ${c.text}`).join('\n') + '\n'
    : '\n\nNo pin conflicts.\n';
  return head + body + tail;
}

export function pinTableCsv() {
  const esc = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [COLS.join(','), ...pinRows().map(r => [r.num, r.name, r.signal, r.mode, r.pull, r.speed, r.label, note(r)].map(esc).join(','))].join('\n') + '\n';
}

// ---- KiCad symbol pin table ---------------------------------------------------
//  A verified pinout that has to be RETYPED into a schematic by hand is exactly
//  where a correct pin assignment becomes a wrong footprint - main's own words for
//  why this is the highest-value of the three §7 exports. KiCad's Symbol Editor Pin
//  Table (Tools > Edit Pin Table in a symbol) is the target: its own grid is Number,
//  Name, Electrical Type first — everything else (shape, orientation, length) has a
//  sane default a hardware engineer sets once for the whole symbol, not per pin — so
//  those three columns come first, in the ORDER KiCad's own dialog uses, and are
//  followed by the extra traceability columns KiCad ignores but a human reading the
//  file by hand needs (which port pin this is, which signal is on it, the user's own
//  label, and whether the plan reaches the generated C at all).
//
//  KiCad's electrical pin types (kicad_sym / legacy .lib, both generations use the
//  same vocabulary): input, output, bidirectional, tri_state, passive, free,
//  unspecified, power_in, power_out, open_collector, open_emitter, no_connect. There
//  is no "analog" type — an analog pin is `passive` by the convention every vendor
//  MCU symbol in KiCad's own library already uses (a passive pin carries a signal
//  without asserting a direction, which is exactly what an ADC input or DAC output
//  pad is to the SYMBOL, whichever way the silicon drives it).
const KICAD_TYPE = type => ({
  power: 'power_in', ground: 'power_in',
  reset: 'input',      // NRST: the pad the SILICON reads, from the symbol's own view
  boot: 'input',        // BOOT0/1: sampled at reset, same reasoning as NRST
  nc: 'no_connect',
  analog: 'passive',
  sys: 'passive',        // SWD/debug etc. - real function varies by part, direction does not
})[type] || 'bidirectional';   // every io pad: GPIO is direction-configured by firmware,
                                // and this is the type WCH's own and ST's own vendor KiCad
                                // libraries use for every general-purpose pin regardless of
                                // its current alternate function - not a guess particular
                                // to this pin, the documented convention for the whole class.

const KICAD_COLS = ['Number', 'Name', 'Electrical Type', 'Port', 'Signal', 'User Label', 'Notes'];

/**
 * The current configuration's pinout as a KiCad Pin Table CSV — EVERY physical pin
 * of the current package, assigned or not (a symbol missing an unused GPIO is an
 * incomplete symbol), so a hardware engineer can paste it straight into KiCad's own
 * pin table grid rather than retyping the pinout by hand, which is exactly the step
 * where a verified assignment becomes a wrong footprint.
 *
 * States its own part and package in a leading comment line, because a CSV that
 * does not say QFN68 from QFN128 is a trap the moment a design has both - most
 * spreadsheet and text tools show a `#`-prefixed line as an ordinary row of text
 * rather than choking on it, so it costs nothing to a straight import and still
 * says the one thing a bare table cannot.
 *
 * A `remap_unwritable:` pin (SDMMC's proven case) is exported exactly like any
 * other assigned pin — the board needs the pad regardless of whether the generator
 * can write the register yet — with the "planning only" note in its own column
 * rather than silently claiming firmware already drives it.
 */
export function kicadPinCsv() {
  const esc = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  // EVERY physical pin, assigned or not - a symbol missing an unused GPIO is an
  // incomplete symbol, the same trap as a pin table missing a planning-only one.
  const rows = pinRows();
  const lines = [
    `# ${M.mcu.name} ${S.pkg} — KiCad symbol pin table, generated by WCHCube. Paste into`,
    '# Tools > Edit Pin Table in the Symbol Editor, or use the columns you need directly.',
    KICAD_COLS.join(','),
  ];
  for (const r of rows) {
    // The NAME KiCad shows on the pin, in the order a schematic reader actually
    // wants it: the USER'S OWN LABEL first ("LED_STATUS" beats the generic
    // "GPIO_Output" a manual claim's own signal name would otherwise show), then
    // the assigned peripheral function ("USART1_TX"), then the bare physical name
    // ("PA9") — which is already what the Port column says one row over, so nothing
    // is lost by preferring a more specific name here. A fixed pin (power, reset,
    // ...) has no label or peripheral function to prefer, so its own physical name
    // IS the name.
    const kicadName = r.label || (r.signal && r.type === 'io' ? r.signal : r.name);
    lines.push([
      r.num, kicadName, KICAD_TYPE(r.type), r.name, r.signal || '', r.label || '',
      [r.conflict ? 'CONFLICT' : '', r.shorted ? 'shorted pins' : '',
        r.planningOnly ? 'planning only - not yet written by the generated C' : ''].filter(Boolean).join('; '),
    ].map(esc).join(','));
  }
  return lines.join('\n') + '\n';
}

// ---- Pinout SVG ----------------------------------------------------------------
//  A self-contained, headless-renderable pinout diagram — built reachable from the
//  CLI from its first commit, unlike the KiCad CSV, which shipped correct but
//  unreachable from `tools/wchcube_cli.js` and needed a second pass to fix (main's
//  finding, this cycle).
//
//  Deliberately NOT the file the canvas's own "Export SVG" button writes
//  (`app/template.html`'s `exportSvg()`, cloning the live `renderChip()` DOM): that
//  one is the rich, themed, interactive drawing, and it depends on two things a
//  headless process does not have — the page's own `<style>` sheet (for `var(--x)`
//  colours) and a browser to MEASURE text in (`fitSvgTexts()` shrinks a label to
//  fit by reading real glyph widths off a rendered `<text>`, which does not exist
//  without a DOM). Porting that renderer here would mean either dragging a DOM
//  polyfill into the engine or silently dropping its text-fit precision — both
//  worse than what this is: a second, independent, PLAINER renderer built from the
//  same `pinRows()` data and the package geometry alone, self-styled with concrete
//  colours because there is no page here to read a theme from. The interactive
//  button is unaffected; this is what `generateAll()`, `projectFiles()` and the CLI
//  reach instead.
const SVG_PITCH = 22, SVG_PLEN = 40, SVG_MARGIN = 26, SVG_MIN_FS = 7.5;

// Room outside the body for the longest signal/label pair, from the DATA rather
// than a live DOM measurement — same idea as the canvas's own `labelRoom()`.
function svgLabelRoom(rows) {
  let n = 8;
  for (const r of rows) {
    const text = (r.signal || '') + (r.signal && r.label ? ' . ' : '') + (r.label || '');
    n = Math.max(n, text.length);
  }
  return Math.max(120, Math.min(420, 34 + n * 6.6));
}

/**
 * Pure pin geometry for the CURRENT package — the same layout math the canvas's
 * own `layout()` uses (quad: pins on all four sides; dual: two sides only), minus
 * the live view's rotate/mirror, which is UI-only "chrome" state (`U.rot`/`U.flip`
 * in `app/template.html`) with no meaning for a one-shot export: there is no
 * "current" orientation to ask a headless process for, so this always draws pin 1
 * top-left, unrotated — a fixed, predictable default rather than a guess at intent.
 */
function svgLayout(pkg, rows) {
  const label = svgLabelRoom(rows);
  const pk = PACKAGES[pkg] || { kind: 'quad', pins: rows.length };
  const n = pk.pins || rows.length;
  const pins = [];
  if (pk.kind === 'quad') {
    const ps = n / 4, B = ps * SVG_PITCH + 2 * SVG_MARGIN, x0 = label + SVG_PLEN, y0 = label + SVG_PLEN;
    for (let i = 0; i < n; i++) {
      const side = Math.floor(i / ps), k = i % ps;
      const p = { num: i + 1, side, w: side % 2 ? SVG_PITCH - 3 : SVG_PLEN, h: side % 2 ? SVG_PLEN : SVG_PITCH - 3 };
      if (side === 0) { p.x = x0 - SVG_PLEN; p.y = y0 + SVG_MARGIN + k * SVG_PITCH; }
      if (side === 1) { p.x = x0 + SVG_MARGIN + k * SVG_PITCH; p.y = y0 + B; }
      if (side === 2) { p.x = x0 + B; p.y = y0 + B - SVG_MARGIN - (k + 1) * SVG_PITCH; }
      if (side === 3) { p.x = x0 + B - SVG_MARGIN - (k + 1) * SVG_PITCH; p.y = y0 - SVG_PLEN; }
      pins.push(p);
    }
    return { pk, pins, body: { x: x0, y: y0, w: B, h: B }, W: 2 * (label + SVG_PLEN) + B, H: 2 * (label + SVG_PLEN) + B };
  }
  const ps = n / 2, BW = 200, BH = ps * SVG_PITCH + 2 * SVG_MARGIN, x0 = label + SVG_PLEN, y0 = 40;
  for (let i = 0; i < n; i++) {
    const side = i < ps ? 0 : 2, k = i % ps;
    const p = { num: i + 1, side, w: SVG_PLEN, h: SVG_PITCH - 3 };
    if (side === 0) { p.x = x0 - SVG_PLEN; p.y = y0 + SVG_MARGIN + k * SVG_PITCH; }
    else { p.x = x0 + BW; p.y = y0 + BH - SVG_MARGIN - (k + 1) * SVG_PITCH; }
    pins.push(p);
  }
  return { pk, pins, body: { x: x0, y: y0, w: BW, h: BH }, W: 2 * (label + SVG_PLEN) + BW, H: BH + 80 };
}

// A fixed palette, spelled as concrete hex — there is no page and no theme to read
// a `var(--x)` from here, so a viewer opening the file cold always sees the same
// thing rather than an unstyled fallback.
const SVG_COLOR = {
  body: '#3a4658', bodyDark: '#2b3444', bg: '#151a22', dot: '#e8ebf0',
  title: '#eef1f6', subtitle: '#aab4c4',
  unassigned: '#e7ebf1', unassignedStroke: '#7c8798',
  assigned: '#3f7fe0', assignedStroke: '#2c5eb0',
  conflict: '#d9463d', conflictStroke: '#a8332c',
  planning: '#e0a53f', planningStroke: '#b07f2c',
  fixed: '#b9a3e0', fixedStroke: '#8a70b8',
  pinText: '#1c2430', pinNum: '#5a6577',
};

// Fill/stroke for one pin row, worst-first: a CONFLICT is shown even on a
// `remap_unwritable:` pin (both are true things about it, and a conflict is the
// more urgent one to see); planning-only next, because it is the one state this
// export exists to NOT hide; then a fixed-function pin, then assigned, then bare.
function svgPinColors(r) {
  if (r.conflict) return [SVG_COLOR.conflict, SVG_COLOR.conflictStroke];
  if (r.planningOnly) return [SVG_COLOR.planning, SVG_COLOR.planningStroke];
  if (r.type !== 'io') return [SVG_COLOR.fixed, SVG_COLOR.fixedStroke];
  if (r.signal) return [SVG_COLOR.assigned, SVG_COLOR.assignedStroke];
  return [SVG_COLOR.unassigned, SVG_COLOR.unassignedStroke];
}

const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The current configuration's pinout as a standalone SVG file — EVERY physical pin
 * of the current package, assigned or not, exactly like `pinRows()` itself.
 *
 * States its own part and package twice, for two different readers: a `<title>`
 * element (the SVG-native answer — most viewers show it as the window/tab title)
 * for whoever opens the file, and a leading XML comment for whoever greps it or
 * pastes it somewhere that only shows raw text — the same "a CSV that does not say
 * QFN68 from QFN128 is a trap" reasoning `kicadPinCsv()`'s header comment follows.
 *
 * A `remap_unwritable:` pin (SDMMC/UHSIF's proven shape) is drawn like any other
 * assigned pin plus a distinct colour and its `<title>` tooltip says "(planning
 * only)" — present, not hidden, exactly as the KiCad export and the plain CSV
 * already treat it, so the three exports cannot disagree about which pins those
 * are.
 */
export function pinoutSvg() {
  const rows = pinRows();
  const byNum = new Map(rows.filter(r => r.num !== '').map(r => [+r.num, r]));
  // `pinRows()`'s own exposed-pad row: `num === ''`, always ground/thermal, no side/
  // number geometry of its own (it is the decorative square drawn below, not a
  // member of `L.pins`). Every OTHER row gets a `<title>` tooltip; this doc-comment
  // says "EVERY physical pin… assigned or not" and the pad is a real physical pin,
  // so it needs one too (AGENT-3's independent verification caught the gap,
  // 2026-09-14 — the pad was drawn but silently untitled, contradicting this
  // comment's own claim of completeness).
  const padRow = rows.find(r => r.num === '');
  const L = svgLayout(S.pkg, rows);
  const b = L.body;
  const title = `${M.mcu.name} ${S.pkg}`;
  const g = [];
  g.push(`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" fill="${SVG_COLOR.body}" rx="4"/>`);
  if (L.pk.epad) {
    const ex = b.x + b.w * .3, ey = b.y + b.h * .3, ew = b.w * .4, eh = b.h * .4;
    const padTip = padRow ? `${padRow.name} — exposed pad${padRow.signal ? `: ${padRow.signal}` : ''}` : 'Exposed pad';
    g.push(`<g><title>${xmlEsc(padTip)}</title>`
      + `<rect x="${ex}" y="${ey}" width="${ew}" height="${eh}" fill="${SVG_COLOR.bodyDark}" rx="3"/></g>`);
  }
  g.push(`<circle cx="${b.x + 14}" cy="${b.y + 14}" r="4.5" fill="${SVG_COLOR.dot}"/>`);
  const nameFs = Math.max(SVG_MIN_FS, Math.min(20, b.w / 9));
  const pkgFs = Math.max(SVG_MIN_FS, Math.min(16, b.w / 11));
  g.push(`<text x="${b.x + b.w / 2}" y="${b.y + b.h / 2 - 4}" text-anchor="middle" font-size="${nameFs}" `
    + `font-weight="700" fill="${SVG_COLOR.title}" font-family="sans-serif">${xmlEsc(M.mcu.name)}</text>`);
  g.push(`<text x="${b.x + b.w / 2}" y="${b.y + b.h / 2 + 14}" text-anchor="middle" font-size="${pkgFs}" `
    + `font-style="italic" fill="${SVG_COLOR.subtitle}" font-family="sans-serif">${xmlEsc(S.pkg)}</text>`);

  const vert = p => p.side === 1 || p.side === 3;
  for (const p of L.pins) {
    const r = byNum.get(p.num);
    if (!r) continue;                          // the exposed pad has no side/number geometry
    const [fill, stroke] = svgPinColors(r);
    const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
    const tip = [`${r.name} — pin ${p.num}`, r.signal || (r.type === 'io' ? 'Unassigned' : r.type),
      r.planningOnly ? '(planning only — selected for the pad, not yet written by the generated C)' : '',
      r.conflict ? '(CONFLICT)' : '', r.label ? `Label: "${r.label}"` : '']
      .filter(Boolean).join(' — ');
    g.push(`<g><title>${xmlEsc(tip)}</title>`);
    g.push(`<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" fill="${fill}" stroke="${stroke}" stroke-width="1" rx="2"/>`);
    const nameFs2 = r.name.length > 4 ? Math.max(SVG_MIN_FS, 9.5 - (r.name.length - 4) * 0.9) : 9.5;
    const nameTag = vert(p)
      ? `<text transform="translate(${cx + 3.5},${cy}) rotate(-90)" text-anchor="middle" font-size="${nameFs2}" fill="${SVG_COLOR.pinText}" font-family="sans-serif">${xmlEsc(r.name)}</text>`
      : `<text x="${cx}" y="${cy + 3.5}" text-anchor="middle" font-size="${nameFs2}" fill="${SVG_COLOR.pinText}" font-family="sans-serif">${xmlEsc(r.name)}</text>`;
    g.push(nameTag);
    const numPos = p.side === 0 ? [p.x - 8, cy + 3, 'end'] : p.side === 2 ? [p.x + p.w + 8, cy + 3, 'start'] : null;
    g.push(numPos
      ? `<text x="${numPos[0]}" y="${numPos[1]}" text-anchor="${numPos[2]}" font-size="8" fill="${SVG_COLOR.pinNum}" font-family="sans-serif">${p.num}</text>`
      : `<text transform="translate(${cx + 2.5},${p.side === 3 ? p.y - 6 : p.y + p.h + 6}) rotate(-90)" text-anchor="${p.side === 3 ? 'start' : 'end'}" font-size="8" fill="${SVG_COLOR.pinNum}" font-family="sans-serif">${p.num}</text>`);
    g.push('</g>');
    const label = (r.signal || '') + (r.signal && r.label ? ' · ' : '') + (r.label || '');
    if (label) {
      const off = 22, lc = r.conflict ? SVG_COLOR.conflict : SVG_COLOR.pinText;
      const at = { 0: [p.x - off, cy + 4, 'end', null], 2: [p.x + p.w + off, cy + 4, 'start', null],
        3: [cx + 4, p.y - off, 'start', -90], 1: [cx + 4, p.y + p.h + off, 'end', -90] }[p.side];
      const [lx, ly, anchor, rot] = at;
      g.push(rot
        ? `<text transform="translate(${lx},${ly}) rotate(${rot})" text-anchor="${anchor}" font-size="9" fill="${lc}" font-family="sans-serif">${xmlEsc(label)}</text>`
        : `<text x="${lx}" y="${ly}" text-anchor="${anchor}" font-size="9" fill="${lc}" font-family="sans-serif">${xmlEsc(label)}</text>`);
    }
  }
  const pad = 12, W = Math.ceil(L.W + pad * 2), H = Math.ceil(L.H + pad * 2);
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + `<!-- ${xmlEsc(title)} — pinout, generated by WCHCube -->\n`
    + `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`
    + `<title>${xmlEsc(title)} — pinout</title>`
    + `<rect width="${W}" height="${H}" fill="${SVG_COLOR.bg}"/>`
    + `<g transform="translate(${pad},${pad})">${g.join('')}</g>`
    + '</svg>\n';
}

// ---- BoardPins.h -------------------------------------------------------------
//  The pin map on its own, so somebody who already has a project can drop ONE file
//  into it and refer to their pins by function or by label instead of by number.
//
//  This is deliberately NOT part of `cFiles()`. That pair is the initialisation code
//  and the compile gate treats its two names as fixed; a header that configures
//  nothing belongs beside it rather than inside it. It is also why nothing here is
//  emitted when there is nothing to configure: a file of macros for a board with no
//  pins assigned would be a page of nothing.
//
//  Every macro comes from the configuration - `E.pins[].claims` for which peripheral
//  function is on which pad, `signalAf()` for the AF code, `S.gpio[].label` for a user
//  label. Nothing is derived from the peripheral's name and nothing is guessed: a pin
//  whose AF code the data does not state simply has no `_AF` macro, which is the same
//  refusal `afPlan()` makes when it declines to invent one.

/** Uppercase C identifier, so a user label with a space in it still yields a macro. */
const cIdentOf = s => String(s).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** `PA9` -> `{ port: 'A', bit: 9 }`, or null for a pad that is not a port pin. */
function portBitOf(pin) {
  const m = /^P([A-H])(\d+)$/.exec(String(pin));
  return m ? { port: m[1], bit: Number(m[2]) } : null;
}

/**
 * The pin map as a C header.
 *
 * Returns `{ text, entries, collisions }`. `collisions` is not decoration: two
 * different pins wanting the same macro name is a `#define` that silently keeps the
 * last one, which is a wrong build nobody sees. The caller reports it; the file itself
 * carries a comment naming it so the header cannot be used without noticing.
 */
export function pinMap() {
  const e = E || compute();
  const byName = new Map();          // BOARD_X -> entry
  const collisions = [];
  const add = (base, ent, why) => {
    if (!base) return;
    const prev = byName.get(base);
    if (prev) {
      // Same pad from the same source is the same fact written twice.
      if (prev.pin === ent.pin) return;
      // Two DIFFERENT pads wanting one macro name is not something to resolve by
      // precedence: emitting either one gives the user a board where `BOARD_LED_A` is a
      // pad they did not mean, and the file compiles. So NEITHER is emitted - a build
      // that uses the name fails to compile, which is the loud failure, and the clash is
      // reported below and in the file itself.
      byName.delete(base);
      collisions.push(`${base}: ${prev.pin} (${prev.why}) and ${ent.pin} (${why})`);
      return;
    }
    byName.set(base, { ...ent, why });
  };

  for (const [canonPin, info] of Object.entries(e.pins)) {
    for (const claim of info.claims) {
      // A peripheral's claim. `GPIO` is the pin driven directly and is not a function
      // name worth a macro of its own - the label below covers that case.
      if (claim.who === 'GPIO' || !M.peripherals[claim.who]) continue;
      const pin = claim.via || canonPin;
      const pb = portBitOf(pin);
      if (!pb) continue;
      // `claim.signal` is ALREADY qualified - `sigName(pid, sig)` is `PID_SIG`, which is
      // what the engine stores and what `skippedClaim()` expects. `signalAf()` is the one
      // that wants the RAW signal, because that is the key in `signal_pins:`.
      const name = claim.signal;
      const raw = name.startsWith(`${claim.who}_`) ? name.slice(claim.who.length + 1) : name;
      add(`BOARD_${cIdentOf(name)}`, {
        name, pin, ...pb,
        af: signalAf(claim.who, raw, pin),
        skipped: skippedClaim({ who: claim.who, signal: name }),
        label: (S.gpio[pin] || {}).label || '',
      }, `peripheral ${name}`);
    }
  }
  // A user label is its own macro: it is the one name in the file the user chose, and
  // the reason they can write BOARD_STATUS_LED instead of GPIO_Pin_13.
  for (const [pin, g] of Object.entries(S.gpio)) {
    const label = (g.label || '').trim();
    const pb = portBitOf(pin);
    if (!label || !pb) continue;
    add(`BOARD_${cIdentOf(label)}`, {
      name: label, pin, ...pb, af: null, skipped: false, label, user: true,
    }, `label "${label}"`);
  }

  const entries = [...byName.entries()].map(([macro, v]) => ({ macro, ...v }))
    .sort((a, b) => a.macro.localeCompare(b.macro));

  const lines = [];
  const b = t => ` * ${t}`;
  lines.push('/* ' + '='.repeat(70));
  lines.push(b(`BoardPins.h — ${M.mcu.name}${S.pkg ? `, ${S.pkg}` : ''}`));
  lines.push(' *');
  lines.push(b('Generated by WCHCube from the configuration in this project. Do not edit'));
  lines.push(b('by hand: change the configuration and generate again.'));
  lines.push(' *');
  lines.push(b(`Project : ${PROJECT.name}${PROJECT.variant ? ` (${PROJECT.variant})` : ''}`));
  lines.push(b(`Part    : ${M.mcu.name}  ${S.pkg}`));
  lines.push(' *');
  lines.push(b('This is the PIN MAP, not a driver. It names the pads this configuration'));
  lines.push(b('uses so your own project can ask for them by function or by label instead'));
  lines.push(b('of by pin number. Nothing here configures anything.'));
  if (!entries.length) {
    lines.push(' *');
    lines.push(b('NO PIN IS ASSIGNED, so there is nothing to map yet. Assign a pin or a'));
    lines.push(b('peripheral function on the Pinout tab and generate again.'));
  } else {
    lines.push(' *');
    lines.push(b('macro'.padEnd(38) + ' ' + 'pad'.padEnd(6) + ' ' + 'AF'.padEnd(4) + ' source'));
    for (const v of entries) {
      const mac = v.macro.padEnd(38);
      const pad = String(v.pin).padEnd(6);
      const af = (v.af === null || v.af === undefined ? '\u2014' : String(v.af)).padEnd(4);
      lines.push(b(`${mac} ${pad} ${af} ${v.user ? `label "${v.label}"` : v.name}`));
    }
  }
  // The pads that are not GPIO and cannot be assigned: worth listing so the file is a
  // complete picture of the part rather than only of the bits that are configurable.
  const fixed = Object.entries(M.pins).filter(([, p]) => p.type && p.type !== 'io').map(([p]) => p);
  if (fixed.length) {
    lines.push(' *');
    lines.push(b(`Not GPIO, so not in the map: ${fixed.sort().join(', ')}`));
  }
  for (const c of collisions) lines.push(b(`COLLISION (not emitted): ${c}`));
  lines.push(' ' + '='.repeat(70) + ' */');
  lines.push('');
  lines.push('#ifndef BOARD_PINS_H');
  lines.push('#define BOARD_PINS_H');
  lines.push('');
  lines.push(`#include "${cfg().header || 'debug.h'}"`);
  lines.push('');
  // Aligned, because this list is meant to be read as a table: a ragged column of
  // GPIOA/GPIO_Pin_9 is harder to scan than a straight one, and it costs nothing.
  const wide = entries.length ? Math.max(...entries.map(v => `${v.macro}_PORT`.length)) : 0;
  for (const v of entries) {
    lines.push(`/* ${v.pin} — ${v.user ? `"${v.label}"` : v.name}`
      + `${v.af === null || v.af === undefined ? '' : `, AF${v.af}`}`
      + `${v.skipped ? ', not driven by GPIO_Init' : ''} */`);
    const p = `${v.macro}_PORT`.padEnd(wide);
    const q = `${v.macro}_PIN`.padEnd(wide);
    lines.push(`#define ${p}  GPIO${v.port}`);
    lines.push(`#define ${q}  GPIO_Pin_${v.bit}`);
    if (v.af !== null && v.af !== undefined) {
      lines.push(`#define ${`${v.macro}_AF`.padEnd(wide)}  GPIO_AF${v.af}`);
    }
    lines.push('');
  }
  lines.push('#endif /* BOARD_PINS_H */');
  lines.push('');
  return { text: lines.join('\n'), entries, collisions };
}

/** Just the text, for the file list. */
export const pinMapHeader = () => pinMap().text;

export function clockSummaryMarkdown() {
  if (!M.clock) return `# ${M.mcu.name} — clocks\n\nThis MCU file has no clock section.\n`;
  const c = M.clock, k = S.clock, r = clockCalc();
  const fp = firstPre(c), hk = hclkTap(c);
  const lines = [`# ${M.mcu.name} — clock configuration`, '', '| Node | Setting | Frequency |', '|---|---|---|'];
  if (c.sources.HSI) lines.push(`| HSI | fixed | ${num(c.sources.HSI.mhz)} MHz |`);
  if (c.sources.HSE) lines.push(`| HSE | crystal | ${num(k.hse)} MHz |`);
  if (c.sources.LSI) lines.push(`| LSI | fixed | ${num(c.sources.LSI.khz)} kHz |`);
  if (c.pll) lines.push(`| PLL | ${c.pll.inputs[k.pllIn].name}${k.pllPre !== undefined && Number(k.pllPre) !== 1 ? ` / ${k.pllPre}` : ''} × ${k.pllMul} | ${num(r.PLLCLK)} MHz |`);
  lines.push(`| SYSCLK | source ${k.sys} | ${num(r.SYSCLK)} MHz |`);
  if (fp && hk === fp) lines.push(`| HCLK | ${fp} /${k.pre[fp]} | ${num(r.HCLK)} MHz |`);
  else if (fp) lines.push(`| ${fp} | /${k.pre[fp]} | ${num(r[fp])} MHz |`);
  for (const [n, v] of Object.entries(c.prescalers || {})) {
    if (n === fp) continue;
    // `tapSetting()` (clock.js) — the SAME function `codegen.js`'s `rccSection()`
    // comment calls — resolves the mux leg's own display name and this tap's own
    // divider, if either exists. Printing `v.source`/`k.pre[n]` here directly used
    // to produce `/undefined` for every bare mux (no divider control at all: RNG,
    // I2S2, I2S3, HSADC, ETH1G) and `[object Object]` for every leg-divider entry
    // (LTDC, ETH1G) — `v.source` is an ARRAY on any multi-entry mux, and template-
    // string coercion of an array of objects is exactly that string (main's finding,
    // reproduced from the repo owner's own screen, 2026-09-14).
    const { from, div } = tapSetting(v, n, k);
    const setting = div ? `/${div}${from ? ` from ${from}` : ''}` : (from || '—');
    lines.push(`| ${n === hk && hk !== fp ? `${n} (HCLK)` : n} | ${setting} | ${num(r[n])} MHz |`);
  }
  for (const d of c.derived || []) lines.push(`| ${d.name} | HCLK /${d.div} | ${num(r[d.name])} MHz |`);
  lines.push('');
  lines.push(r.over.length ? `**Out of specification: ${r.over.join(', ')}**` : 'All clocks within specification.');
  lines.push('');
  return lines.join('\n');
}

// ---- generator options -------------------------------------------------------
//  What the Project Manager tab offers, and nothing more. Round-2's rule applies to
//  this list as hard as it does to a peripheral control: **an option the engine
//  cannot honour is not offered**, so the UI renders exactly what comes back from
//  here rather than a hardcoded set of checkboxes. Adding an option to this list is
//  a promise that generateAll() obeys it.
//
const GENERATOR_OPTIONS = [
  {
    key: 'split_peripherals',
    name: 'A file pair per peripheral, instead of one pair',
    type: 'bool',
    default: false,
    help: 'Off: everything is in wchcube_init.c/.h. On: each configured peripheral gets its '
      + 'own wchcube_<peripheral>.c/.h holding WCHCube_<PERIPHERAL>_Init(), and wchcube_init.c '
      + 'keeps the clocks, the pins, DMA, the interrupts and the entry point. The per-peripheral '
      + 'function exists either way - the option only decides which file it lands in.',
  },
  {
    key: 'reports',
    name: 'Also generate the pin table and clock summary',
    type: 'bool',
    default: true,
    help: 'Writes <part>_<package>_pinout.md, _pinout.csv, _kicad_pins.csv, _pinout.svg and '
      + '_clocks.md beside the C. '
      + 'They document the configuration; nothing compiles them.',
  },
  {
    key: 'user_code',
    name: 'Keep my code between the USER CODE markers',
    type: 'bool',
    default: true,
    help: 'Regeneration copies the body of every /* USER CODE BEGIN x */ … /* USER CODE END x */ '
      + 'block out of the file being replaced. A block whose marker no longer exists is never '
      + 'dropped silently - it is moved to the end of the file under USER CODE ORPHANED.',
  },
  {
    key: 'pin_map',
    name: 'Also generate BoardPins.h, the pin map on its own',
    type: 'bool',
    default: true,
    help: 'A header naming every pad this configuration uses, by peripheral function and by '
      + 'your own labels — so a project of your own can include it and write BOARD_USART1_TX '
      + 'instead of GPIO_Pin_9. It configures nothing: it is the map, not the driver.',
  },
  {
    key: 'pin_map_only',
    name: 'ONLY the pin map — no project, and no part number needed',
    type: 'bool',
    default: false,
    help: 'Output is BoardPins.h on its own, for dropping into a project you already have. '
      + 'The PlatformIO files are skipped, and so is the part number, which is only needed to '
      + 'pick a board. This overrides the option above.',
  },
];

/** The options this build can honour, for the UI to render. Never a hardcoded list. */
export const generatorOptions = () => GENERATOR_OPTIONS.map(o => ({ ...o }));

const optionDef = key => GENERATOR_OPTIONS.find(o => o.key === key);

/** The value in force for one option. */
export function generatorOption(key) {
  const d = optionDef(key);
  if (!d) return undefined;
  const v = ((S && S.project && S.project.options) || {})[key];
  return v === undefined ? d.default : v;
}

/** Set one generator option. Validated, and one undo step, like every other writer. */
export function setGeneratorOption(key, value) {
  const d = optionDef(key);
  if (!d) {
    throw new Error(`No generator option "${key}" (has: ${GENERATOR_OPTIONS.map(o => o.key).join(', ')})`);
  }
  const v = validateParam(d, value, `Generator option "${d.name}"`);
  record(`Generator option: ${d.name}`);
  ((S.project ||= {}).options ||= {})[key] = v;
  return v;
}

// ---- user code sections ------------------------------------------------------
//  CubeMX's contract, and the only reason anybody trusts a code generator with a
//  file they have edited: what is between the markers is yours and regeneration
//  does not touch it.
//
//  A tag that disappears from the template is the dangerous case - the user's code
//  would vanish with it and they would not find out until they looked. Rather than
//  drop it, it is appended under USER CODE ORPHANED, commented out, with the tag it
//  came from. Losing work silently is not a trade-off this generator gets to make.

const USER_BEGIN = tag => `/* USER CODE BEGIN ${tag} */`;
const USER_END = tag => `/* USER CODE END ${tag} */`;

/** An empty, labelled section for the generated template to carry. */
export function userSection(tag, indent = '') {
  return [`${indent}${USER_BEGIN(tag)}`, `${indent}${USER_END(tag)}`];
}

/**
 * Every `/* USER CODE BEGIN x *​/ … /* USER CODE END x *​/` body in a file, by tag.
 * Unclosed and duplicate markers are reported rather than guessed at: half-parsing
 * somebody's source and writing the result back is how an editor eats a file.
 */
export function userSections(text) {
  const sections = {};
  const issues = [];
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  let tag = null, body = [], startLine = 0;
  const beginRe = /\/\*\s*USER CODE BEGIN\s+(\S+)\s*\*\//;
  const endRe = /\/\*\s*USER CODE END\s+(\S+)\s*\*\//;
  lines.forEach((line, i) => {
    const b = beginRe.exec(line);
    const e = endRe.exec(line);
    if (b) {
      if (tag !== null) { issues.push(`USER CODE BEGIN ${b[1]} at line ${i + 1} while ${tag} is still open`); return; }
      tag = b[1]; body = []; startLine = i + 1;
      return;
    }
    if (e) {
      if (tag === null) { issues.push(`USER CODE END ${e[1]} at line ${i + 1} with nothing open`); return; }
      if (e[1] !== tag) { issues.push(`USER CODE END ${e[1]} at line ${i + 1} closes ${tag}`); }
      if (sections[tag] !== undefined) issues.push(`USER CODE ${tag} appears more than once; the last one wins`);
      sections[tag] = body.join('\n');
      tag = null;
      return;
    }
    if (tag !== null) body.push(line);
  });
  if (tag !== null) issues.push(`USER CODE BEGIN ${tag} at line ${startLine} is never closed`);
  return { sections, issues };
}

/**
 * Put the bodies from `previous` back into `next`, matched by tag. Returns the merged
 * text plus what happened, so a caller can tell the user rather than deciding for them.
 * A tag `next` does not have is NOT dropped - see the note above.
 */
export function mergeUserCode(previous, next) {
  const { sections, issues } = userSections(previous);
  const kept = [], orphaned = [];
  const tags = Object.keys(sections);
  if (!tags.length) return { text: next, kept, orphaned, issues };

  const lines = String(next).split(/\r?\n/);
  const out = [];
  const beginRe = /^(\s*)\/\*\s*USER CODE BEGIN\s+(\S+)\s*\*\//;
  const endRe = /\/\*\s*USER CODE END\s+(\S+)\s*\*\//;
  let skipping = null;
  for (const line of lines) {
    const b = beginRe.exec(line);
    if (b && sections[b[2]] !== undefined) {
      out.push(line);
      const body = sections[b[2]];
      if (body !== '') out.push(...body.split('\n'));
      kept.push(b[2]);
      skipping = b[2];
      continue;
    }
    if (skipping !== null) {
      const e = endRe.exec(line);
      if (e && e[1] === skipping) { out.push(line); skipping = null; }
      continue;                                   // the freshly generated body is replaced
    }
    out.push(line);
  }
  for (const tag of tags) {
    if (kept.includes(tag)) continue;
    if (sections[tag].trim() === '') continue;    // an empty block nobody wrote in
    orphaned.push(tag);
  }
  if (orphaned.length) {
    out.push('');
    out.push('/* ' + '='.repeat(74));
    out.push(' * USER CODE ORPHANED');
    out.push(' *');
    out.push(' * These blocks were in the previous version of this file and the tags they were');
    out.push(' * in no longer exist. They are kept here, commented out, because deleting code');
    out.push(' * somebody wrote is not something a generator gets to do quietly. Move what you');
    out.push(' * need into a live USER CODE section and delete the rest.');
    out.push(' * ' + '='.repeat(74) + ' */');
    out.push('#if 0');
    for (const tag of orphaned) {
      out.push(`/* was: USER CODE ${tag} */`);
      out.push(...sections[tag].split('\n'));
    }
    out.push('#endif');
    out.push('');
  }
  return { text: out.join('\n'), kept, orphaned, issues };
}

/**
 * Everything the Generate button produces, as `[{ name, language, text }]`.
 *
 * A LIST rather than the `{name: text}` map it used to be, so the Project Manager can
 * list files and preview one without knowing what codegen produces (AGENT-3, board
 * 14:30Z). `language` is a hint for the preview and nothing more. The order is fixed -
 * the C first, because that is what people came for.
 */
export function generateAll() {
  const base = `${M.mcu.name}_${S.pkg}`;
  const out = [];
  // The pin map alone, when that is the whole ask. `cFiles()` is deliberately not part
  // of it: the initialisation code needs the AFIO/RCC words the MCU file may not state,
  // and a user dropping `BoardPins.h` into their own project has their own init.
  if (generatorOption('pin_map_only')) {
    out.push({ name: 'BoardPins.h', language: 'c', text: pinMapHeader() });
    if (generatorOption('reports')) {
      out.push({ name: `${base}_pinout.md`, language: 'markdown', text: pinTableMarkdown() });
      out.push({ name: `${base}_pinout.csv`, language: 'csv', text: pinTableCsv() });
      out.push({ name: `${base}_kicad_pins.csv`, language: 'csv', text: kicadPinCsv() });
      out.push({ name: `${base}_pinout.svg`, language: 'svg', text: pinoutSvg() });
      out.push({ name: `${base}_clocks.md`, language: 'markdown', text: clockSummaryMarkdown() });
    }
    return out;
  }
  for (const [name, text] of Object.entries(cFiles())) {
    out.push({ name, language: 'c', text });
  }
  if (generatorOption('pin_map')) out.push({ name: 'BoardPins.h', language: 'c', text: pinMapHeader() });
  if (generatorOption('reports')) {
    out.push({ name: `${base}_pinout.md`, language: 'markdown', text: pinTableMarkdown() });
    out.push({ name: `${base}_pinout.csv`, language: 'csv', text: pinTableCsv() });
    out.push({ name: `${base}_kicad_pins.csv`, language: 'csv', text: kicadPinCsv() });
    out.push({ name: `${base}_pinout.svg`, language: 'svg', text: pinoutSvg() });
    out.push({ name: `${base}_clocks.md`, language: 'markdown', text: clockSummaryMarkdown() });
  }
  return out;
}

// ---- a whole PlatformIO project ----------------------------------------------
//  `generateAll()` hands the user a file pair. They still have to go and find a
//  project to put it in. `projectFiles()` hands them a folder that builds and
//  flashes:
//
//      <ProjectName>/
//      ├── platformio.ini
//      ├── README.md
//      ├── .gitignore
//      ├── src/main.c
//      └── lib/wchcube_generated/{include,src}/…
//
//  It mirrors `data/firmware/`, which already works, minus the parts that only
//  make sense in this repository: no lib/board, no lib/wch_hal, no lib/util. The
//  generated main.c calls the generated init and the SDK, and nothing else - a
//  generated project that shipped its own HAL would be a second HAL to maintain.
//
//  Every value below comes from the MCU file or the SDK headers. Nothing about a
//  board, an LED or a pin is invented; see `mainC()` for what that costs and why
//  it is worth it.

const PIO_COMPONENT_DIR = 'lib/wchcube_generated';

/** The variant (part number) a project is for, and what PlatformIO calls its board. */
export function pioTarget() {
  const variants = (M.mcu && M.mcu.variants) || {};
  const able = Object.entries(variants).filter(([, v]) => v && v.pio_board);
  let name = PROJECT.variant && variants[PROJECT.variant] ? PROJECT.variant : null;
  if (!name && !PROJECT.variant) {
    // No part number chosen, but the PACKAGE is already a choice the user made, and a
    // package usually identifies exactly one orderable part. Taking it when it is
    // unambiguous is reading the configuration, not inventing hardware. When two part
    // numbers share a package they differ in something that matters - F4P6 is 16 KB of
    // flash against F8P6's 62 KB - so then it really is the user's choice and we ask.
    const here = able.filter(([, v]) => !v.package || v.package === S.pkg);
    if (here.length === 1) name = here[0][0];
    else if (here.length > 1) {
      return {
        variant: null, board: null, env: null,
        missing: `${M.mcu.name} has ${here.length} part numbers in ${S.pkg}`
          + ` and they are not interchangeable — choose one: ${here.map(([k]) => k).join(', ')}`,
        generatable: able.map(([k]) => k),
      };
    }
  }
  if (!name) {
    return {
      variant: null, board: null, env: null,
      missing: PROJECT.variant
        ? `"${PROJECT.variant}" is not a part number of ${M.mcu.name}`
        : `no part number of ${M.mcu.name} in ${S.pkg} has a PlatformIO board`,
      generatable: able.map(([k]) => k),
    };
  }
  const v = variants[name];
  if (!v.pio_board) {
    // Deliberate, and it must stay deliberate: CH32V006F4U6 has 16 KB of flash
    // against F8U6's 62 KB, so substituting the nearest board would lie about the
    // memory and the link would succeed right up until it did not fit.
    return {
      variant: name, board: null, env: null,
      missing: `the PlatformIO ch32v platform ships no board for ${name}`
        + (v.notes ? ` — ${v.notes}` : ''),
      generatable: able.map(([k]) => k),
    };
  }
  // A part number IS a package: CH32V006F8P7 is the TSSOP20 one. Generating pins for
  // one package and a platformio.ini naming another would be a project whose pinout
  // and whose board file describe different chips, and it would build.
  if (v.package && v.package !== S.pkg) {
    const forThisPkg = able.filter(([, x]) => x.package === S.pkg).map(([k]) => k);
    return {
      variant: name, board: null, env: null,
      missing: `${name} is the ${v.package} part but this configuration is for ${S.pkg}`
        + (forThisPkg.length
          ? `. For ${S.pkg}, use ${forThisPkg.join(' or ')}`
          : `, and no part number with a PlatformIO board uses ${S.pkg}`),
      generatable: able.map(([k]) => k),
    };
  }
  return {
    variant: name,
    board: v.pio_board,
    env: v.pio_env || v.pio_board,
    package: v.package || S.pkg,
    missing: null,
    generatable: able.map(([k]) => k),
  };
}

/** A name safe as a folder and as a PlatformIO env. */
const safeName = s => String(s || 'wchcube_project').trim().replace(/[^A-Za-z0-9._-]+/g, '_') || 'wchcube_project';

/**
 * The pins the USER declared as plain GPIO outputs - the only ones main.c may touch.
 *
 * Deliberately `S.manual[pin] === 'GPIO_Output'` and not "any pin whose mode macro is
 * push-pull": a USART TX line is push-pull too, and toggling it from the loop would
 * fight the peripheral that owns it. "The user pointed at this pin and said GPIO
 * output" is the only claim strong enough to justify driving it.
 */
export function outputPins() {
  return gpioPlan()
    .filter(p => (S.manual || {})[p.pin] === 'GPIO_Output')
    .map(p => ({ pin: p.pin, port: p.port, bit: p.bit, label: p.label, mode: p.mode }));
}

function iniFile(t) {
  const r = M.clock ? clockCalc() : null;
  const L = [
    '; ' + '='.repeat(74),
    `;  ${PROJECT.name} — generated by WCHCube. Safe to edit: regeneration writes`,
    ';  lib/wchcube_generated/ and nothing else.',
    ';',
    `;  Part      : ${t.variant}  (${M.mcu.name}, ${t.package})`,
    `;  Board file: ${t.board} — the platform's own JSON is where the flash size,`,
    ';              RAM size, march/mabi and the -D flags come from. Not this file.',
  ];
  if (r) L.push(`;  Clocks    : SYSCLK ${r.SYSCLK} MHz, HCLK ${r.HCLK} MHz (source ${S.clock.sys})`);
  L.push(
    '; ' + '='.repeat(74),
    '',
    '[platformio]',
    `default_envs = ${t.env}`,
    '',
    `[env:${t.env}]`,
    // Pinned by GIT URL on purpose. The Community-PIO-CH32V platform is NOT in the
    // PlatformIO registry - `pio pkg search ch32v` finds nothing and the registry API
    // answers 404 - so `platform = ch32v` only ever worked on a machine where it had
    // been installed by hand. A reader who pastes the ini on a clean machine would get
    // "unknown platform" instead of a build, which is the worst way for this to fail.
    'platform  = https://github.com/Community-PIO-CH32V/platform-ch32v.git',
    'framework = noneos-sdk',
    `board     = ${t.board}`,
    '',
    '; The LDF does not evaluate __has_include, so lib/wchcube_generated would never be',
    '; discovered from an optional include. Naming it puts its include/ on the path.',
    'lib_ldf_mode = chain+',
    'lib_deps =',
    '    wchcube_generated',
    '',
    '; printf() over the WCH-Link debug interface. Chosen because it claims NO pin:',
    '; routing printf to a USART would silently occupy whatever pins that USART is on',
    '; and fight the configuration in lib/wchcube_generated.',
    'build_flags =',
    '    -D SDI_PRINT=1',
    '',
    'upload_protocol = wch-link',
    'debug_tool      = wch-link',
    'monitor_speed   = 115200',
    '',
  );
  return L.join('\n');
}

function mainC(t) {
  const r = M.clock ? clockCalc() : null;
  const outs = outputPins();
  const blink = outs[0] || null;
  const L = [];
  L.push('/* ' + '-'.repeat(74));
  L.push(` *  main.c — ${PROJECT.name}`);
  L.push(' *');
  L.push(' *  Generated once by WCHCube as a starting point. Unlike');
  L.push(' *  lib/wchcube_generated/, this file is YOURS: regeneration keeps whatever is');
  L.push(' *  between the USER CODE markers and leaves the rest alone.');
  L.push(' *');
  L.push(' *  It calls the generated initialisation and the vendor SDK, and nothing else.');
  L.push(' *  It has no HAL of its own on purpose - a generated project that shipped one');
  L.push(' *  would be a second HAL for you to maintain.');
  L.push(' * ' + '-'.repeat(74) + ' */');
  L.push(`#include "${cfg().header || 'debug.h'}"`);
  // The SDK does not spell these the same way on every family, so BOTH come from
  // the MCU file rather than from a literal here:
  //   codegen.clock_update_fn  SystemCoreClockUpdate on most parts, but
  //                            SystemAndCoreClockUpdate on a dual-core one, where
  //                            calling the other name fails at LINK.
  //   codegen.sdi_printf_fn    absent on a part whose Debug folder has no SDI
  //                            channel at all - it prints over a USART instead -
  //                            and an absent key means the call is not emitted.
  // Defaults keep every existing part's output byte-identical.
  const clockUpdate = cfg().clock_update_fn || 'SystemCoreClockUpdate';
  const sdiPrintf = cfg().sdi_printf_fn === undefined ? 'SDI_Printf_Enable' : cfg().sdi_printf_fn;
  L.push(`#include "debug.h"      /* Delay_Init, Delay_Ms, ${sdiPrintf ? sdiPrintf + ', ' : ''}printf */`);
  L.push('#include "wchcube_init.h"');
  L.push('');
  L.push(...user('Includes'));
  L.push('');
  L.push(...user('PV'));
  L.push('');
  L.push('int main(void)');
  L.push('{');
  L.push(`    ${clockUpdate}();`);
  L.push('    Delay_Init();');
  if (sdiPrintf) {
    L.push(`    ${sdiPrintf}();   /* printf goes to the WCH-Link SDI channel; no pin is used */`);
  } else {
    L.push('    /* The SDK for this part has no SDI printf channel - its debug.h declares only');
    L.push('       USART_Printf_Init(baud), which would claim a pin. Call it yourself if you');
    L.push('       want printf, and pick the USART in the configurator so the pin is reserved. */');
  }
  L.push('');
  L.push('    /* The board file sets SYSCLK before main() through SystemInit(); the generated');
  L.push('       WCHCube_RCC_Init() then applies the tree this project asked for and wins. So a');
  L.push(`       ${r ? r.SYSCLK : '?'} MHz project may boot at the board's rate and change here - which is why`);
  L.push(`       ${clockUpdate}() is called again below, before anything reads the clock. */`);
  L.push('    WCHCube_Init();');
  L.push(`    ${clockUpdate}();`);
  L.push('');
  L.push(`    printf("\\r\\n${PROJECT.name} — ${t.variant} (${M.mcu.name}, ${t.package})\\r\\n");`);
  if (r) {
    L.push(`    printf("configured SYSCLK : ${r.SYSCLK} MHz (source ${S.clock.sys})\\r\\n");`);
  }
  L.push('    printf("SystemCoreClock   : %lu Hz\\r\\n", (unsigned long)SystemCoreClock);');
  L.push('    /* If those two disagree, the configuration did not take - find out now rather');
  L.push('       than when a baud rate or a delay is silently wrong. */');
  if (blink) {
    L.push(`    printf("toggling          : ${blink.pin}${blink.label ? ` \\"${blink.label}\\"` : ''} (${blink.mode})\\r\\n");`);
  } else {
    L.push('    printf("toggling          : nothing — no output GPIO is configured in this project\\r\\n");');
  }
  L.push('');
  L.push(...user('Setup', '    '));
  L.push('');
  L.push('    for (;;) {');
  if (blink) {
    L.push(`        /* ${blink.pin}${blink.label ? ` — "${blink.label}"` : ''} — ${blink.mode} in this project.`);
    L.push('           This is YOUR pin, from the configuration; nothing here picked it. */');
    L.push(`        GPIO_WriteBit(GPIO${blink.port}, GPIO_Pin_${blink.bit},`);
    L.push(`                      GPIO_ReadOutputDataBit(GPIO${blink.port}, GPIO_Pin_${blink.bit}) ? Bit_RESET : Bit_SET);`);
  } else {
    L.push('        /* No output GPIO is configured, so there is nothing to toggle. Assign one');
    L.push('           in WCHCube as an output, regenerate, and a blink appears here. Picking a');
    L.push('           pin for you would be inventing hardware this project cannot see. */');
  }
  L.push('        Delay_Ms(500);');
  L.push(...user('Loop', '        '));
  L.push('    }');
  L.push('}');
  L.push('');
  return L.join('\n');
}

function readmeMd(t) {
  const r = M.clock ? clockCalc() : null;
  const outs = outputPins();
  const rows = pinRows().filter(x => x.signal || x.label);
  const L = [];
  L.push(`# ${PROJECT.name}`);
  L.push('');
  L.push(`A PlatformIO project for **${t.variant}** (${M.mcu.name}, ${t.package}), generated by WCHCube.`);
  L.push('');
  L.push('## Build and flash');
  L.push('');
  L.push('```bash');
  L.push('pio run                 # build');
  L.push('pio run -t upload       # flash over WCH-Link');
  L.push('pio device monitor      # read the SDI output (115200)');
  L.push('```');
  L.push('');
  L.push('`printf` goes to the WCH-Link SDI channel, which claims **no pin** — so the startup');
  L.push('banner works on a bare chip with nothing else wired.');
  L.push('');
  L.push('## What is generated, and what is yours');
  L.push('');
  L.push('| Path | Owner |');
  L.push('|---|---|');
  L.push('| `lib/wchcube_generated/` | **WCHCube.** Regeneration overwrites it. Do not edit by hand — if the code is wrong, the configuration is. |');
  L.push('| `src/main.c` | **You**, after the first generation. Code between `/* USER CODE BEGIN x */` and `/* USER CODE END x */` survives regeneration. |');
  L.push('| `platformio.ini` | **You.** Written once. |');
  L.push('');
  L.push('## The clock, and why it is set twice');
  L.push('');
  L.push('The board file gives `SystemInit()` a SYSCLK before `main()` runs, then');
  L.push('`WCHCube_RCC_Init()` applies the tree this project asked for and wins. `main.c` calls');
  L.push(`\`${cfg().clock_update_fn || 'SystemCoreClockUpdate'}()\` afterwards so \`Delay_Ms()\` and anything else reading`);
  L.push(`\`SystemCoreClock\` stay honest${r ? `. This project asks for ${r.SYSCLK} MHz from ${S.clock.sys}` : ''}.`);
  L.push('The banner prints both, so a configuration that did not take is visible on the first run.');
  L.push('');
  L.push('## This configuration');
  L.push('');
  if (r) {
    L.push(`- SYSCLK **${r.SYSCLK} MHz** from ${S.clock.sys}, HCLK ${r.HCLK} MHz`);
  }
  L.push(`- ${rows.length} pin${rows.length === 1 ? '' : 's'} assigned`);
  if (outs.length) {
    L.push(`- output GPIO${outs.length === 1 ? '' : 's'}: ${outs.map(o => `\`${o.pin}\`${o.label ? ` "${o.label}"` : ''}`).join(', ')}`
      + ` — \`main.c\` toggles ${outs.length === 1 ? 'it' : `the first of them (\`${outs[0].pin}\`)`}`);
  } else {
    L.push('- **no output GPIO is configured**, so `main.c` toggles nothing. Assign a pin as an');
    L.push('  output in WCHCube and regenerate, and the blink appears by itself. WCHCube will not');
    L.push('  pick a pin for you: on a bare chip there is no LED to pick.');
  }
  L.push('');
  if (rows.length) {
    L.push('| Pin | Signal | Label |');
    L.push('|---|---|---|');
    for (const x of rows) L.push(`| ${x.name} | ${x.signal || ''} | ${x.label || ''} |`);
    L.push('');
  }
  L.push('## Regenerating');
  L.push('');
  L.push('```bash');
  L.push(`node tools/wchcube_cli.js --project ${safeName(PROJECT.name)}.wchproj --pio .`);
  L.push('```');
  L.push('');
  L.push('That rewrites `lib/wchcube_generated/` only, carrying your USER CODE sections across.');
  L.push('');
  return L.join('\n');
}

/**
 * The whole project, as `[{ path, name, language, text }]`. `path` is relative to the
 * project folder and is what a writer, a zipper or a Tauri command uses; `name` is the
 * basename, for a file list in the UI.
 *
 * Throws when the selected part number has no PlatformIO board - see pioTarget().
 */
export function projectFiles() {
  const base = `${M.mcu.name}_${S.pkg}`;
  const pinHeader = { path: 'BoardPins.h', language: 'c', text: pinMapHeader() };
  // Scope: the pin map on its own. No `pioTarget()` is asked for, and that is the point
  // - a part number is needed only to choose a PlatformIO board, and somebody dropping
  // this header into their own project has no use for one. Asking for it anyway would
  // disable Generate with "pick a part number" on a job that does not need one.
  if (generatorOption('pin_map_only')) {
    const out = [pinHeader];
    if (generatorOption('reports')) {
      out.push({ path: `${base}_pinout.md`, language: 'markdown', text: pinTableMarkdown() });
      out.push({ path: `${base}_pinout.csv`, language: 'csv', text: pinTableCsv() });
      out.push({ path: `${base}_kicad_pins.csv`, language: 'csv', text: kicadPinCsv() });
      out.push({ path: `${base}_pinout.svg`, language: 'svg', text: pinoutSvg() });
      out.push({ path: `${base}_clocks.md`, language: 'markdown', text: clockSummaryMarkdown() });
    }
    return out.map(f => ({ ...f, name: f.path.slice(f.path.lastIndexOf('/') + 1) }));
  }
  const t = pioTarget();
  if (t.missing) {
    throw new Error(`Cannot generate a PlatformIO project: ${t.missing}. `
      + (t.generatable.length
        ? `Part numbers that can: ${t.generatable.join(', ')}.`
        : `No part number of ${M.mcu.name} has a pio_board in its MCU file.`));
  }
  const out = [
    { path: 'platformio.ini', language: 'ini', text: iniFile(t) },
    { path: 'README.md', language: 'markdown', text: readmeMd(t) },
    { path: '.gitignore', language: 'text', text: '.pio/\n' },
    { path: 'src/main.c', language: 'c', text: mainC(t) },
  ];
  for (const [name, text] of Object.entries(cFiles())) {
    const sub = name.endsWith('.h') ? 'include' : 'src';
    out.push({ path: `${PIO_COMPONENT_DIR}/${sub}/${name}`, language: 'c', text });
  }
  // The pin map goes in the component's include directory, beside wchcube_init.h, so a
  // generated project can `#include "BoardPins.h"` the same way and gets the same path
  // whether it was generated here or dropped in by hand.
  if (generatorOption('pin_map')) {
    out.push({ path: `${PIO_COMPONENT_DIR}/include/BoardPins.h`, language: 'c', text: pinMapHeader() });
  }
  if (generatorOption('reports')) {
    out.push({ path: `docs/${base}_pinout.md`, language: 'markdown', text: pinTableMarkdown() });
    out.push({ path: `docs/${base}_kicad_pins.csv`, language: 'csv', text: kicadPinCsv() });
    out.push({ path: `docs/${base}_pinout.svg`, language: 'svg', text: pinoutSvg() });
    out.push({ path: `docs/${base}_clocks.md`, language: 'markdown', text: clockSummaryMarkdown() });
  }
  return out.map(f => ({ ...f, name: f.path.slice(f.path.lastIndexOf('/') + 1) }));
}

/** The folder name a project should be written into. */
export const projectFolderName = () => safeName(PROJECT.name);

/**
 * The same project as a ZIP, for the browser - which has no filesystem and can only
 * hand the user a download. Every entry is under one top-level folder so unpacking
 * gives a project directory rather than scattering files into Downloads.
 *
 * Returns `{ name, bytes }`; the caller makes a Blob of it. Deterministic, because
 * `zipFiles` fixes its timestamps: the same configuration zips to the same bytes.
 */
export function projectZip() {
  const folder = projectFolderName();
  return {
    name: `${folder}.zip`,
    bytes: zipFiles(projectFiles().map(f => ({ path: `${folder}/${f.path}`, text: f.text }))),
  };
}
