/**
 * A small GLSL ES preprocessor model for the sampler-budget test: which
 * `uniform sampler*` declarations survive `#if` / `#elif` / `#else` for a given
 * define table, and the worst case over every define combination that can
 * change the answer.
 *
 * Supported conditionals are the ones the shaders use: `#if` / `#elif` over
 * identifiers, `0`/`1`, `!`, `&&`, `||`, parentheses and `defined(NAME)`, plus
 * `#define` and `#undef`. `#ifdef` / `#ifndef` are refused: shaders test flags
 * with `#if NAME` (`tests/unit/render-shader-defines.test.ts`). Anything else (a comparison,
 * arithmetic) throws, so a shader that outgrows the model fails the test
 * loudly instead of being under-counted.
 */

/** One sampler declaration: its name and the number of units it binds. */
interface SamplerLine {
  kind: 'sampler';
  name: string;
  units: number;
}

type Line =
  | SamplerLine
  | { kind: 'if' | 'elif'; expression: string }
  | { kind: 'else' | 'endif' }
  | { kind: 'define'; name: string; value: string }
  | { kind: 'undef'; name: string };

const SAMPLER =
  /^uniform\s+(?:(?:lowp|mediump|highp)\s+)?[iu]?sampler\w+\s+(\w+)\s*(?:\[\s*(\d+)\s*\])?\s*;/;

/** Strip comments, keeping line structure for the directives. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, '');
}

/** The directive and sampler lines of `source` (everything else is irrelevant). */
export function skeleton(source: string): Line[] {
  const lines: Line[] = [];
  for (const raw of stripComments(source).split('\n')) {
    const line = raw.trim();
    const directive = /^#\s*(\w+)\s*(.*)$/.exec(line);
    if (directive) {
      const [, name, rest] = directive as unknown as [string, string, string];
      switch (name) {
        case 'if':
        case 'elif':
          lines.push({ kind: name, expression: rest });
          break;
        case 'ifdef':
        case 'ifndef':
          throw new Error(`#${name} ${rest}: test flags with #if NAME`);
        case 'else':
        case 'endif':
          lines.push({ kind: name });
          break;
        case 'define': {
          const [defined = '', ...value] = rest.split(/\s+/);
          lines.push({ kind: 'define', name: defined, value: value.join(' ') || '1' });
          break;
        }
        case 'undef':
          lines.push({ kind: 'undef', name: rest.trim() });
          break;
        default:
          // #version, #extension, #pragma, #line: no effect on samplers.
          break;
      }
      continue;
    }
    const sampler = SAMPLER.exec(line);
    if (sampler) {
      lines.push({ kind: 'sampler', name: sampler[1]!, units: Number(sampler[2] ?? 1) });
    }
  }
  return lines;
}

type Defines = ReadonlyMap<string, number>;

/** Evaluate a boolean `#if` expression (see the module comment for the grammar). */
export function evaluate(expression: string, defines: Defines): boolean {
  const tokens = expression.match(/defined|[A-Za-z_]\w*|\d+|&&|\|\||!|\(|\)|\S/g) ?? [];
  let index = 0;
  const peek = () => tokens[index];
  const fail = (why: string): never => {
    throw new Error(`unsupported #if expression "${expression}": ${why}`);
  };
  const primary = (): boolean => {
    const token = tokens[index++];
    if (token === undefined) return fail('unexpected end');
    if (token === '!') return !primary();
    if (token === '(') {
      const value = or();
      if (tokens[index++] !== ')') fail('missing )');
      return value;
    }
    if (token === 'defined') {
      const paren = peek() === '(';
      if (paren) index += 1;
      const name = tokens[index++];
      if (name === undefined || !/^[A-Za-z_]\w*$/.test(name)) fail('defined() needs a name');
      if (paren && tokens[index++] !== ')') fail('missing )');
      return defines.has(name!);
    }
    if (/^\d+$/.test(token)) return Number(token) !== 0;
    if (/^[A-Za-z_]\w*$/.test(token)) {
      const value = defines.get(token);
      // GLSL ES rejects an undefined name in #if (see render/gpu/program.ts).
      if (value === undefined) fail(`${token} is not defined`);
      return value !== 0;
    }
    return fail(`operator "${token}" (only !, &&, || and parentheses are modelled)`);
  };
  const and = (): boolean => {
    let value = primary();
    while (peek() === '&&') {
      index += 1;
      const right = primary();
      value = value && right;
    }
    return value;
  };
  const or = (): boolean => {
    let value = and();
    while (peek() === '||') {
      index += 1;
      const right = and();
      value = value || right;
    }
    return value;
  };
  const value = or();
  if (index !== tokens.length) fail(`unexpected "${tokens[index]}"`);
  return value;
}

/** The identifiers an expression tests (excluding `defined`). */
function identifiers(expression: string): string[] {
  return (expression.match(/[A-Za-z_]\w*/g) ?? []).filter((name) => name !== 'defined');
}

/**
 * The active samplers of a skeleton for one define table: name → units. A name
 * declared twice (in exclusive branches) counts once, as in the linked program.
 */
export function activeSamplers(lines: readonly Line[], initial: Defines): Map<string, number> {
  const defines = new Map(initial);
  const samplers = new Map<string, number>();
  // Per open conditional: is the current branch live, and has a branch been taken.
  const stack: { live: boolean; taken: boolean; parentLive: boolean }[] = [];
  const live = () => stack.length === 0 || stack[stack.length - 1]!.live;
  for (const line of lines) {
    switch (line.kind) {
      case 'if': {
        const parentLive = live();
        const condition = parentLive && evaluate(line.expression, defines);
        stack.push({ live: parentLive && condition, taken: condition, parentLive });
        break;
      }
      case 'elif': {
        const top = stack[stack.length - 1];
        if (!top) throw new Error('#elif without #if');
        const condition = top.parentLive && !top.taken && evaluate(line.expression, defines);
        top.live = condition;
        top.taken ||= condition;
        break;
      }
      case 'else': {
        const top = stack[stack.length - 1];
        if (!top) throw new Error('#else without #if');
        top.live = top.parentLive && !top.taken;
        top.taken = true;
        break;
      }
      case 'endif':
        if (!stack.pop()) throw new Error('#endif without #if');
        break;
      case 'define':
        if (live()) defines.set(line.name, /^\d+$/.test(line.value) ? Number(line.value) : 1);
        break;
      case 'undef':
        if (live()) defines.delete(line.name);
        break;
      case 'sampler':
        if (live()) samplers.set(line.name, line.units);
        break;
    }
  }
  if (stack.length !== 0) throw new Error('unterminated #if');
  return samplers;
}

/**
 * The identifiers whose value can change which samplers are active: those
 * tested by any conditional chain that contains (at any depth) a sampler
 * declaration or a `#define` / `#undef`. Chains with neither cannot change the
 * sampler set, so leaving their identifiers out of the enumeration is exact.
 * Names the shader `#define`s itself are not free inputs.
 */
export function relevantIdentifiers(lines: readonly Line[]): string[] {
  const relevant = new Set<string>();
  const internal = new Set<string>();
  // Per open chain: the identifiers its conditions test, and whether it matters.
  const stack: { names: string[]; matters: boolean }[] = [];
  const markOpenChains = () => {
    for (const chain of stack) chain.matters = true;
  };
  for (const line of lines) {
    switch (line.kind) {
      case 'if':
      case 'elif':
        if (line.kind === 'if') stack.push({ names: [], matters: false });
        stack[stack.length - 1]?.names.push(...identifiers(line.expression));
        break;
      case 'else':
        break;
      case 'endif': {
        const chain = stack.pop();
        if (chain?.matters) for (const name of chain.names) relevant.add(name);
        break;
      }
      case 'define':
      case 'undef':
        internal.add(line.name);
        markOpenChains();
        break;
      case 'sampler':
        markOpenChains();
        break;
    }
  }
  return [...relevant].filter((name) => !internal.has(name)).sort();
}

/** The worst case of one shader over every relevant define combination. */
export interface SamplerBudget {
  /** The most texture units any combination binds. */
  units: number;
  /** One combination that reaches it (relevant identifiers only). */
  defines: Record<string, 0 | 1>;
  /** Its active samplers. */
  samplers: string[];
  /** The identifiers that were enumerated. */
  relevant: string[];
}

/** Enumerations beyond this many identifiers need a smarter reduction. */
export const MAX_RELEVANT_IDENTIFIERS = 18;

/**
 * The most texture units `source` binds over every 0/1 assignment of its
 * relevant identifiers. Every other identifier a conditional tests is defined
 * as 0 (its value cannot change the sampler set).
 */
export function worstSamplerBudget(source: string): SamplerBudget {
  const lines = skeleton(source);
  const relevant = relevantIdentifiers(lines);
  if (relevant.length > MAX_RELEVANT_IDENTIFIERS) {
    throw new Error(
      `${relevant.length} identifiers guard samplers (${relevant.join(', ')}): too many to enumerate; extend the reduction in tests/unit/helpers/glslSamplers.ts`,
    );
  }
  const others = new Set<string>();
  for (const line of lines) {
    if (line.kind === 'if' || line.kind === 'elif') {
      for (const name of identifiers(line.expression)) others.add(name);
    }
  }
  let worst: SamplerBudget = { units: -1, defines: {}, samplers: [], relevant };
  for (let mask = 0; mask < 1 << relevant.length; mask += 1) {
    const defines = new Map<string, number>();
    for (const name of others) defines.set(name, 0);
    const assignment: Record<string, 0 | 1> = {};
    relevant.forEach((name, bit) => {
      const value = (mask >> bit) & 1 ? 1 : 0;
      defines.set(name, value);
      assignment[name] = value;
    });
    const samplers = activeSamplers(lines, defines);
    let units = 0;
    for (const count of samplers.values()) units += count;
    if (units > worst.units) {
      worst = { units, defines: assignment, samplers: [...samplers.keys()].sort(), relevant };
    }
  }
  return worst;
}

/**
 * The live lines of a shader for one define table (`#if`/`#elif`/`#else`/
 * `#endif` and `#define`, over the sampler helper's expression grammar).
 */
export function preprocess(source: string, initial: Record<string, number>): string {
  const defines = new Map(Object.entries(initial));
  const stack: { live: boolean; taken: boolean; parentLive: boolean }[] = [];
  const live = () => stack.length === 0 || stack[stack.length - 1]!.live;
  const out: string[] = [];
  for (const line of source.split('\n')) {
    const directive = /^\s*#\s*(if|elif|else|endif|define)\b\s*(.*)$/.exec(line);
    if (!directive) {
      if (live()) out.push(line);
      continue;
    }
    const [, kind, rest] = directive as unknown as [string, string, string];
    const expression = rest.replace(/\/\/.*$/, '').trim();
    const top = stack[stack.length - 1];
    if (kind === 'if') {
      const parentLive = live();
      const condition = parentLive && evaluate(expression, defines);
      stack.push({ live: condition, taken: condition, parentLive });
    } else if (kind === 'elif') {
      const condition = top!.parentLive && !top!.taken && evaluate(expression, defines);
      top!.live = condition;
      top!.taken ||= condition;
    } else if (kind === 'else') {
      top!.live = top!.parentLive && !top!.taken;
      top!.taken = true;
    } else if (kind === 'endif') {
      stack.pop();
    } else if (live()) {
      const [name = '', value = '1'] = expression.split(/\s+/);
      defines.set(name, /^\d+$/.test(value) ? Number(value) : 1);
      out.push(line);
    }
  }
  return out.join('\n');
}
