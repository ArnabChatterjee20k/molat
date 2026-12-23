// Type 2 charstrings, the glyph programs of CFF fonts: finding the subroutines a glyph calls, and drawing its outline.
// Errors here are plain ones; the font reader turns them into PdfFontError with the font's label.

/** The subroutines a charstring can call, and the ones called so far. */
export interface Subroutines {
  /** Where subroutine `i` starts (`offsets[i]`) and ends (`offsets[i + 1]`) in the CFF table. */
  readonly offsets: Uint32Array;
  readonly called: Set<number>;
}

/** An accented glyph made of two others, named by their StandardEncoding codes, with the accent's offset. */
export interface AccentedGlyph {
  readonly dx: number;
  readonly dy: number;
  readonly baseCode: number;
  readonly accentCode: number;
}

export interface CharStringRun {
  /** The width operand, a difference from the font's nominal width. Absent when the glyph has the default width. */
  readonly width?: number;
  readonly accented?: AccentedGlyph;
  readonly hasEndchar: boolean;
}

export interface CharString {
  readonly bytes: Uint8Array;
  readonly start: number;
  readonly end: number;
  readonly global: Subroutines;
  readonly local: Subroutines;
}

/** Limits every reader shares (Adobe Technical Note 5177, appendix B). */
const maxOperands = 48;
const maxNesting = 10;
const transientSize = 32;

/**
 * Runs a charstring, noting every subroutine it calls. `spend` is told about each step and throws when the work gets
 * too much. The outline goes to `pen` when there is one.
 */
export function runCharString(glyph: CharString, spend: (steps: number) => void, pen?: Pen): CharStringRun {
  const { bytes, global, local } = glyph;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stack: number[] = [];
  const transient: number[] = new Array<number>(transientSize).fill(0);
  const callers: { at: number; end: number }[] = [];
  let at = glyph.start;
  let end = glyph.end;
  let stems = 0;
  let width: number | undefined;
  let isWidthKnown = false;

  const push = (value: number) => {
    if (stack.length >= maxOperands) throw new Error("a glyph has too many operands");
    stack.push(value);
  };
  const pop = (): number => {
    const value = stack.pop();
    if (value === undefined) throw new Error("a glyph operator is missing an operand");
    return value;
  };
  const available = (count: number) => {
    if (at + count > end) throw new Error("a glyph ends in the middle of an instruction");
  };
  // The first operator that takes operands may have one more than it needs: the width.
  const takeWidth = (hasExtra: boolean) => {
    if (!isWidthKnown && hasExtra) width = stack.shift();
    isWidthKnown = true;
  };
  const countStems = () => {
    takeWidth(stack.length % 2 === 1);
    stems += stack.length >> 1;
    stack.length = 0;
  };
  const call = (subroutines: Subroutines) => {
    const count = subroutines.offsets.length - 1;
    const index = pop() + (count < 1240 ? 107 : count < 33900 ? 1131 : 32768);
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error("a glyph calls a subroutine the font doesn't have");
    if (callers.length >= maxNesting) throw new Error("glyph subroutines are nested too deeply");
    subroutines.called.add(index);
    callers.push({ at, end });
    at = subroutines.offsets[index]!;
    end = subroutines.offsets[index + 1]!;
  };

  for (;;) {
    spend(1);
    if (at >= end) {
      if (callers.length > 0) throw new Error("a glyph subroutine has no end");
      // The missing endchar is added in the subset, where it would take these as its own.
      if (stack.length > 0) throw new Error("a glyph has no end");
      return { ...(width === undefined ? {} : { width }), hasEndchar: false };
    }
    const byte = bytes[at++]!;
    if (byte >= 32) {
      if (byte <= 246) push(byte - 139);
      else if (byte === 255) {
        available(4);
        push(view.getInt32(at) / 65536);
        at += 4;
      } else {
        available(1);
        const low = bytes[at++]!;
        push(byte <= 250 ? (byte - 247) * 256 + low + 108 : -(byte - 251) * 256 - low - 108);
      }
      continue;
    }
    switch (byte) {
      case 28:
        available(2);
        push(view.getInt16(at));
        at += 2;
        break;
      case 1: // hstem
      case 3: // vstem
      case 18: // hstemhm
      case 23: // vstemhm
        countStems();
        break;
      case 19: // hintmask
      case 20: // cntrmask
        countStems();
        available((stems + 7) >> 3);
        at += (stems + 7) >> 3;
        break;
      case 4: // vmoveto
      case 21: // rmoveto
      case 22: {
        // hmoveto
        const needed = byte === 21 ? 2 : 1;
        takeWidth(stack.length > needed);
        if (stack.length < needed) throw new Error("a glyph operator is missing an operand");
        const [first, second = 0] = stack.slice(-needed) as [number, number?];
        pen?.move(byte === 4 ? 0 : first, byte === 4 ? first : second);
        stack.length = 0;
        break;
      }
      case 5: // rlineto
      case 6: // hlineto
      case 7: // vlineto
      case 8: // rrcurveto
      case 24: // rcurveline
      case 25: // rlinecurve
      case 26: // vvcurveto
      case 27: // hhcurveto
      case 30: // vhcurveto
      case 31: // hvcurveto
        if (pen) drawSegments(byte, stack, pen);
        stack.length = 0;
        break;
      case 10:
        call(local);
        break;
      case 29:
        call(global);
        break;
      case 11: {
        // return
        const caller = callers.pop();
        if (!caller) throw new Error("a glyph returns from no subroutine");
        ({ at, end } = caller);
        break;
      }
      case 14: {
        // endchar
        takeWidth(stack.length === 1 || stack.length === 5);
        const run = { ...(width === undefined ? {} : { width }), hasEndchar: true };
        if (stack.length < 4) return run;
        const [dx, dy, baseCode, accentCode] = stack.slice(-4) as [number, number, number, number];
        return { ...run, accented: { dx, dy, baseCode, accentCode } };
      }
      case 12:
        available(1);
        runEscape(bytes[at++]!);
        break;
      default:
        throw new Error(`a glyph uses the reserved operator ${byte}`);
    }
  }

  function runEscape(operator: number): void {
    switch (operator) {
      case 0: // dotsection, obsolete
        stack.length = 0;
        break;
      case 34: // hflex
      case 35: // flex
      case 36: // hflex1
      case 37: // flex1
        if (pen) drawFlex(operator, stack, pen);
        stack.length = 0;
        break;
      case 3: {
        const b = pop();
        push(pop() !== 0 && b !== 0 ? 1 : 0);
        break;
      }
      case 4: {
        const b = pop();
        push(pop() !== 0 || b !== 0 ? 1 : 0);
        break;
      }
      case 5:
        push(pop() === 0 ? 1 : 0);
        break;
      case 9:
        push(Math.abs(pop()));
        break;
      case 10:
        push(pop() + pop());
        break;
      case 11: {
        const b = pop();
        push(pop() - b);
        break;
      }
      case 12: {
        const b = pop();
        const a = pop();
        push(b === 0 ? 0 : a / b);
        break;
      }
      case 14:
        push(-pop());
        break;
      case 15:
        push(pop() === pop() ? 1 : 0);
        break;
      case 18:
        pop();
        break;
      case 20: {
        // put
        const slot = pop();
        const value = pop();
        if (!Number.isInteger(slot) || slot < 0 || slot >= transientSize) throw new Error("a glyph stores a value out of range");
        transient[slot] = value;
        break;
      }
      case 21: {
        // get
        const value = transient[pop()];
        if (value === undefined) throw new Error("a glyph reads a value out of range");
        push(value);
        break;
      }
      case 22: {
        // ifelse
        const v2 = pop();
        const v1 = pop();
        const s2 = pop();
        const s1 = pop();
        push(v1 <= v2 ? s1 : s2);
        break;
      }
      case 23: // random: any value in (0, 1] will do
        push(1);
        break;
      case 24:
        push(pop() * pop());
        break;
      case 26:
        push(Math.sqrt(Math.max(0, pop())));
        break;
      case 27: {
        const a = pop();
        push(a);
        push(a);
        break;
      }
      case 28: {
        const b = pop();
        const a = pop();
        push(b);
        push(a);
        break;
      }
      case 29: {
        // index
        const depth = Math.max(0, Math.trunc(pop()));
        const value = stack[stack.length - 1 - depth];
        if (value === undefined) throw new Error("a glyph operator is missing an operand");
        push(value);
        break;
      }
      case 30: {
        // roll
        const shift = Math.trunc(pop());
        const count = Math.trunc(pop());
        if (count < 0 || count > stack.length) throw new Error("a glyph operator is missing an operand");
        if (count === 0) break;
        spend(count);
        const rolled = stack.splice(stack.length - count, count);
        const from = ((-shift % count) + count) % count;
        stack.push(...rolled.slice(from), ...rolled.slice(0, from));
        break;
      }
      default:
        throw new Error(`a glyph uses the reserved operator 12 ${operator}`);
    }
  }
}

function drawSegments(operator: number, args: readonly number[], pen: Pen): void {
  const n = args.length;
  let i = 0;
  const lines = (until: number) => {
    for (; i + 2 <= until; i += 2) pen.line(args[i]!, args[i + 1]!);
  };
  const curves = (until: number) => {
    for (; i + 6 <= until; i += 6) pen.curve(args[i]!, args[i + 1]!, args[i + 2]!, args[i + 3]!, args[i + 4]!, args[i + 5]!);
  };
  switch (operator) {
    case 5: // rlineto
      lines(n);
      break;
    case 6: // hlineto
    case 7: // vlineto
      for (let isHorizontal = operator === 6; i < n; i++, isHorizontal = !isHorizontal) pen.line(isHorizontal ? args[i]! : 0, isHorizontal ? 0 : args[i]!);
      break;
    case 8: // rrcurveto
      curves(n);
      break;
    case 24: // rcurveline
      curves(n - 2);
      lines(n);
      break;
    case 25: // rlinecurve
      lines(n - 6);
      curves(n);
      break;
    case 26: // vvcurveto
    case 27: {
      // hhcurveto
      let across = n % 4 === 1 ? args[i++]! : 0;
      for (; i + 4 <= n; i += 4, across = 0) {
        if (operator === 26) pen.curve(across, args[i]!, args[i + 1]!, args[i + 2]!, 0, args[i + 3]!);
        else pen.curve(args[i]!, across, args[i + 1]!, args[i + 2]!, args[i + 3]!, 0);
      }
      break;
    }
    default: {
      // vhcurveto (30) and hvcurveto (31): curves that start and end at right angles, except perhaps the last end
      for (let isHorizontal = operator === 31; i + 4 <= n; i += 4, isHorizontal = !isHorizontal) {
        const slant = n - i === 5 ? args[i + 4]! : 0;
        if (isHorizontal) pen.curve(args[i]!, 0, args[i + 1]!, args[i + 2]!, slant, args[i + 3]!);
        else pen.curve(0, args[i]!, args[i + 1]!, args[i + 2]!, args[i + 3]!, slant);
      }
    }
  }
}

/** The four flex operators: two curves that render as a line when small. */
function drawFlex(operator: number, args: readonly number[], pen: Pen): void {
  const needed = operator === 34 ? 7 : operator === 35 ? 13 : operator === 36 ? 9 : 11;
  if (args.length < needed) throw new Error("a glyph operator is missing an operand");
  const a = (i: number) => args[i]!;
  if (operator === 34) {
    pen.curve(a(0), 0, a(1), a(2), a(3), 0);
    pen.curve(a(4), 0, a(5), -a(2), a(6), 0);
  } else if (operator === 35) {
    pen.curve(a(0), a(1), a(2), a(3), a(4), a(5));
    pen.curve(a(6), a(7), a(8), a(9), a(10), a(11));
  } else if (operator === 36) {
    pen.curve(a(0), a(1), a(2), a(3), a(4), 0);
    pen.curve(a(5), 0, a(6), a(7), a(8), -(a(1) + a(3) + a(7)));
  } else {
    const dx = a(0) + a(2) + a(4) + a(6) + a(8);
    const dy = a(1) + a(3) + a(5) + a(7) + a(9);
    const isFlat = Math.abs(dx) > Math.abs(dy);
    pen.curve(a(0), a(1), a(2), a(3), a(4), a(5));
    pen.curve(a(6), a(7), a(8), a(9), isFlat ? a(10) : -dx, isFlat ? -dy : a(10));
  }
}

/** Collects outlines and writes them as one plain charstring, without hints or subroutines. */
export interface Pen {
  /** Starts the next outline from this point instead of from where the last one ended. */
  setOrigin(x: number, y: number): void;
  move(dx: number, dy: number): void;
  line(dx: number, dy: number): void;
  curve(dx1: number, dy1: number, dx2: number, dy2: number, dx3: number, dy3: number): void;
  charString(): Uint8Array;
}

export function createPen(width: number | undefined, spend: (steps: number) => void): Pen {
  const out: number[] = [];
  // Positions are whole 1/65536ths, so rounding never adds up along a path.
  let x = 0;
  let y = 0;
  let writtenX = 0;
  let writtenY = 0;
  const write = (value: number) => {
    if (value % 65536 === 0 && Math.abs(value) <= 0x7fff * 65536) {
      const whole = value / 65536;
      if (whole >= -107 && whole <= 107) out.push(whole + 139);
      else out.push(28, (whole >> 8) & 0xff, whole & 0xff);
    } else {
      if (!(value >= -0x80000000 && value <= 0x7fffffff)) throw new Error("a glyph's outline is out of range");
      out.push(255, (value >> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff);
    }
  };
  const segment = (operator: number, deltas: readonly number[]) => {
    const before = out.length;
    for (let i = 0; i < deltas.length; i += 2) {
      x += Math.round(deltas[i]! * 65536);
      y += Math.round(deltas[i + 1]! * 65536);
      write(x - writtenX);
      write(y - writtenY);
      writtenX = x;
      writtenY = y;
    }
    out.push(operator);
    spend(out.length - before);
  };
  if (width !== undefined) write(Math.round(width * 65536));
  return {
    setOrigin(originX, originY) {
      x = Math.round(originX * 65536);
      y = Math.round(originY * 65536);
    },
    move: (dx, dy) => segment(21, [dx, dy]),
    line: (dx, dy) => segment(5, [dx, dy]),
    curve: (dx1, dy1, dx2, dy2, dx3, dy3) => segment(8, [dx1, dy1, dx2, dy2, dx3, dy3]),
    charString: () => Uint8Array.from([...out, 14]),
  };
}
