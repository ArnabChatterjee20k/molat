// What each TeX command for a single symbol draws. Kept as text ("name character name character …") to stay small.

const table = (text: string): ReadonlyMap<string, string> => {
  const words = text.trim().split(/\s+/);
  const found = new Map<string, string>();
  for (let i = 0; i + 1 < words.length; i += 2) found.set(words[i]!, words[i + 1]!);
  return found;
};

/** Letters and other symbols that stand for a value. Capital Greek is upright, as TeX sets it. */
export const identifiers = table(`
alpha α beta β gamma γ delta δ epsilon ϵ varepsilon ε zeta ζ eta η theta θ vartheta ϑ iota ι kappa κ varkappa ϰ lambda λ mu μ nu ν xi ξ omicron ο pi π varpi ϖ
rho ρ varrho ϱ sigma σ varsigma ς tau τ upsilon υ phi ϕ varphi φ chi χ psi ψ omega ω digamma ϝ
Gamma Γ Delta Δ Theta Θ Lambda Λ Xi Ξ Pi Π Sigma Σ Upsilon Υ Phi Φ Psi Ψ Omega Ω
infty ∞ partial ∂ nabla ∇ hbar ℏ hslash ℏ ell ℓ imath ı jmath ȷ Re ℜ Im ℑ wp ℘ aleph ℵ beth ℶ gimel ℷ daleth ℸ emptyset ∅ varnothing ∅ complement ∁ mho ℧
angle ∠ measuredangle ∡ triangle △ square □ Box □ blacksquare ■ Diamond ◊ lozenge ◊ bigstar ★ clubsuit ♣ diamondsuit ♢ heartsuit ♡ spadesuit ♠ flat ♭ natural ♮ sharp ♯
top ⊤ bot ⊥ degree ° checkmark ✓ dag † dagger † ddag ‡ ddagger ‡ S § P ¶ copyright © pounds £ euro € yen ¥ backslash \\ prime ′ backprime ‵ surd √ eth ð
`);

/** Operators, relations, arrows and punctuation. */
export const operators = table(`
pm ± mp ∓ times × div ÷ cdot ⋅ ast ∗ star ⋆ circ ∘ bullet ∙ oplus ⊕ ominus ⊖ otimes ⊗ oslash ⊘ odot ⊙ wedge ∧ land ∧ vee ∨ lor ∨ cap ∩ cup ∪ sqcap ⊓ sqcup ⊔ uplus ⊎ amalg ⨿
setminus ∖ smallsetminus ∖ wr ≀ diamond ⋄ bigtriangleup △ bigtriangledown ▽ triangleleft ◁ triangleright ▷ ltimes ⋉ rtimes ⋊ dotplus ∔ barwedge ⊼ veebar ⊻ boxplus ⊞ boxtimes ⊠
neg ¬ lnot ¬ forall ∀ exists ∃ nexists ∄ therefore ∴ because ∵
leq ≤ le ≤ geq ≥ ge ≥ neq ≠ ne ≠ ll ≪ gg ≫ lll ⋘ ggg ⋙ leqslant ⩽ geqslant ⩾ leqq ≦ geqq ≧ lesssim ≲ gtrsim ≳ lessgtr ≶ gtrless ≷ prec ≺ succ ≻ preceq ⪯ succeq ⪰ nless ≮ ngtr ≯ nleq ≰ ngeq ≱
equiv ≡ sim ∼ simeq ≃ approx ≈ approxeq ≊ cong ≅ doteq ≐ propto ∝ varpropto ∝ asymp ≍ bowtie ⋈ models ⊨ vdash ⊢ dashv ⊣ vDash ⊨ Vdash ⊩ perp ⟂ parallel ∥ nparallel ∦ mid ∣ nmid ∤ smile ⌣ frown ⌢ triangleq ≜ coloneqq ≔ eqqcolon ≕ lt < gt > between ≬
in ∈ notin ∉ ni ∋ owns ∋ subset ⊂ supset ⊃ subseteq ⊆ supseteq ⊇ nsubseteq ⊈ nsupseteq ⊉ subsetneq ⊊ supsetneq ⊋ sqsubset ⊏ sqsupset ⊐ sqsubseteq ⊑ sqsupseteq ⊒
to → rightarrow → leftarrow ← gets ← leftrightarrow ↔ Rightarrow ⇒ Leftarrow ⇐ Leftrightarrow ⇔ implies ⟹ impliedby ⟸ iff ⟺ longrightarrow ⟶ longleftarrow ⟵ longleftrightarrow ⟷ Longrightarrow ⟹ Longleftarrow ⟸ Longleftrightarrow ⟺
mapsto ↦ longmapsto ⟼ hookrightarrow ↪ hookleftarrow ↩ uparrow ↑ downarrow ↓ updownarrow ↕ Uparrow ⇑ Downarrow ⇓ Updownarrow ⇕ nearrow ↗ searrow ↘ swarrow ↙ nwarrow ↖ rightharpoonup ⇀ rightharpoondown ⇁ leftharpoonup ↼ leftharpoondown ↽ rightleftharpoons ⇌ leftrightharpoons ⇋ rightrightarrows ⇉ rightleftarrows ⇄ twoheadrightarrow ↠ rightsquigarrow ⇝ leadsto ⇝ nrightarrow ↛ nleftarrow ↚ nRightarrow ⇏ curvearrowright ↷ circlearrowright ↻
ldots … dots … dotsc … dotso … cdots ⋯ dotsb ⋯ dotsm ⋯ dotsi ⋯ vdots ⋮ ddots ⋱
`);

/** Large operators whose limits go above and below in a formula of its own, and beside it in a line of text. */
export const largeOperators = table(`
sum ∑ prod ∏ coprod ∐ bigcup ⋃ bigcap ⋂ bigsqcup ⨆ bigvee ⋁ bigwedge ⋀ bigoplus ⨁ bigotimes ⨂ bigodot ⨀ biguplus ⨄
`);

/** Integral signs: their limits stay beside them. */
export const integrals = table("int ∫ iint ∬ iiint ∭ iiiint ⨌ oint ∮ oiint ∯ oiiint ∰");

/** Named functions, written upright. */
export const functions: ReadonlySet<string> = new Set("sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp arg deg dim hom ker".split(" "));

/** Named functions that take limits below them. */
export const limitFunctions = new Map<string, string>([..."lim max min sup inf det gcd Pr".split(" ").map((name) => [name, name] as const), ["limsup", "lim sup"], ["liminf", "lim inf"], ["argmax", "arg max"], ["argmin", "arg min"]]);

/** Fences and other delimiters, by command. */
export const delimiters = table(`
lbrace { rbrace } { { } } langle ⟨ rangle ⟩ lvert | rvert | vert | lVert ‖ rVert ‖ Vert ‖ | ‖ lfloor ⌊ rfloor ⌋ lceil ⌈ rceil ⌉ lbrack [ rbrack ] lgroup ⟮ rgroup ⟯ ulcorner ⌜ urcorner ⌝
`);

/** Marks set over a symbol, and over as much as they cover. */
export const accents = new Map<string, { readonly mark: string; readonly isStretchy?: true; readonly isBelow?: true }>([
  ["hat", { mark: "^" }],
  ["check", { mark: "ˇ" }],
  ["tilde", { mark: "~" }],
  ["acute", { mark: "´" }],
  ["grave", { mark: "`" }],
  ["dot", { mark: "˙" }],
  ["ddot", { mark: "¨" }],
  ["dddot", { mark: "⃛" }],
  ["breve", { mark: "˘" }],
  ["bar", { mark: "¯" }],
  ["vec", { mark: "→" }],
  ["mathring", { mark: "˚" }],
  ["widehat", { mark: "^", isStretchy: true }],
  ["widetilde", { mark: "~", isStretchy: true }],
  ["overline", { mark: "¯", isStretchy: true }],
  ["overrightarrow", { mark: "→", isStretchy: true }],
  ["overleftarrow", { mark: "←", isStretchy: true }],
  ["overbrace", { mark: "⏞", isStretchy: true }],
  ["underline", { mark: "_", isStretchy: true, isBelow: true }],
  ["underbrace", { mark: "⏟", isStretchy: true, isBelow: true }],
]);

/** Widths of the commands that only leave space. */
export const spaces = new Map<string, string>([
  [",", "0.1667em"],
  ["thinspace", "0.1667em"],
  [":", "0.2222em"],
  [">", "0.2222em"],
  ["medspace", "0.2222em"],
  [";", "0.2778em"],
  ["thickspace", "0.2778em"],
  ["!", "-0.1667em"],
  ["negthinspace", "-0.1667em"],
  [" ", "0.25em"],
  ["enspace", "0.5em"],
  ["quad", "1em"],
  ["qquad", "2em"],
]);

/** The letter shapes a font command asks for. */
export type LetterShape = "upright" | "italic" | "bold" | "bold-italic" | "script" | "fraktur" | "double-struck" | "sans-serif" | "monospace";

export const letterShapes = new Map<string, LetterShape>([
  ["mathrm", "upright"], ["rm", "upright"], ["mathnormal", "italic"], ["mathit", "italic"], ["mathbf", "bold"], ["bf", "bold"], ["boldsymbol", "bold-italic"], ["bm", "bold-italic"],
  ["mathcal", "script"], ["mathscr", "script"], ["mathfrak", "fraktur"], ["mathbb", "double-struck"], ["mathsf", "sans-serif"], ["mathtt", "monospace"],
]);

/** Where the capitals, small letters and digits of each shape start in Unicode; 0 for none. */
const shapeStarts: Readonly<Record<Exclude<LetterShape, "upright">, readonly [number, number, number]>> = {
  italic: [0x1d434, 0x1d44e, 0],
  bold: [0x1d400, 0x1d41a, 0x1d7ce],
  "bold-italic": [0x1d468, 0x1d482, 0x1d7ce],
  script: [0x1d49c, 0x1d4b6, 0],
  fraktur: [0x1d504, 0x1d51e, 0],
  "double-struck": [0x1d538, 0x1d552, 0x1d7d8],
  "sans-serif": [0x1d5a0, 0x1d5ba, 0x1d7e2],
  monospace: [0x1d670, 0x1d68a, 0x1d7f6],
};

/** Letters Unicode had before the rest of their shape, which it leaves out of the run. */
const earlierLetters = new Map<string, string>(
  Object.entries({ italic: "hℎ", script: "BℬEℰFℱHℋIℐLℒMℳRℛeℯgℊoℴ", fraktur: "CℭHℌIℑRℜZℨ", "double-struck": "CℂHℍNℕPℙQℚRℝZℤ" }).flatMap(([shape, pairs]) =>
    Array.from({ length: pairs.length / 2 }, (_, i): [string, string] => [`${shape} ${pairs[i * 2]}`, pairs[i * 2 + 1]!]),
  ),
);

const greekCapitals = "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡϴΣΤΥΦΧΨΩ∇";
const greekSmall = "αβγδεζηθικλμνξοπρςστυφχψω∂ϵϑϰϕϱϖ";
const greekStarts: Readonly<Partial<Record<LetterShape, readonly [number, number]>>> = { bold: [0x1d6a8, 0x1d6c2], "bold-italic": [0x1d71c, 0x1d736] };

/** A letter or digit in a shape, or itself where Unicode has none. */
export function shapedLetter(letter: string, shape: LetterShape): string {
  if (shape === "upright") return letter;
  const earlier = earlierLetters.get(`${shape} ${letter}`);
  if (earlier) return earlier;
  const [capitals, small, digits] = shapeStarts[shape];
  const code = letter.charCodeAt(0);
  if (code >= 65 && code <= 90) return String.fromCodePoint(capitals + code - 65);
  if (code >= 97 && code <= 122) return String.fromCodePoint(small + code - 97);
  if (code >= 48 && code <= 57) return digits ? String.fromCodePoint(digits + code - 48) : letter;
  const greek = greekStarts[shape];
  if (!greek) return letter;
  const capital = greekCapitals.indexOf(letter);
  if (capital !== -1) return String.fromCodePoint(greek[0] + capital);
  const lower = greekSmall.indexOf(letter);
  return lower === -1 ? letter : String.fromCodePoint(greek[1] + lower);
}

// --- From what is drawn back to its command ---

let commands: ReadonlyMap<string, string> | undefined;

/** The command that draws a symbol, such as `\alpha` for α; undefined for a character TeX takes as it is, or that has none. */
export function commandOf(symbol: string): string | undefined {
  if (!commands) {
    const found = new Map([["{", "\\{"], ["}", "\\}"], ["‖", "\\|"], ["·", "\\cdot"], ["~", "\\sim"], ["−", "-"], ["∗", "*"], ["′", "'"], ["″", "''"], ["‴", "'''"]]);
    for (const symbols of [identifiers, operators, largeOperators, integrals, delimiters]) for (const [name, drawn] of symbols) if (!found.has(drawn) && !/^[<>()[\]|]$/.test(drawn)) found.set(drawn, `\\${name}`);
    commands = found;
  }
  return commands.get(symbol);
}

let plainLetters: ReadonlyMap<string, readonly [letter: string, shape: LetterShape]> | undefined;

/** The letter or digit a character such as ℝ or 𝐱 is a shape of, and which; undefined for one without a shape. */
export function plainLetterOf(character: string): readonly [letter: string, shape: LetterShape] | undefined {
  if (!plainLetters) {
    const found = new Map<string, readonly [string, LetterShape]>();
    for (const shape of Object.keys(shapeStarts) as LetterShape[]) {
      for (const letter of `ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789${greekCapitals}${greekSmall}`) {
        const shaped = shapedLetter(letter, shape);
        if (shaped !== letter && !found.has(shaped)) found.set(shaped, [letter, shape]);
      }
    }
    plainLetters = found;
  }
  return plainLetters.get(character);
}
