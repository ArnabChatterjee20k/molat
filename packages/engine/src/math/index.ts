// TeX math as MathML. Its own entry point (`@molat/engine/math`), so that only documents with math load it.
export { mathAsCode, mathBlockAsCode, texOf } from "./as-code.ts";
export { DrawnMath, maxDrawnMath } from "./drawn-math.ts";
export { mathAttributes, mathMarkup, mathNamespace, mathTags } from "./mathml.ts";
export type { MathAttribute, MathNode, MathTag } from "./mathml.ts";
export { maxMathDepth, maxTexLength, readTex } from "./read-tex.ts";
export type { TexReading } from "./read-tex.ts";
export { commandOf, functions, largeOperators, letterShapes, limitFunctions, plainLetterOf } from "./symbols.ts";
export type { LetterShape } from "./symbols.ts";
