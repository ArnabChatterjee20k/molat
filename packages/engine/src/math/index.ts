// TeX math as MathML. Its own entry point (`@molat/engine/math`), so that only documents with math load it.
export { mathAttributes, mathMarkup, mathNamespace, mathTags } from "./mathml.ts";
export type { MathAttribute, MathNode, MathTag } from "./mathml.ts";
export { maxMathDepth, maxTexLength, readTex } from "./read-tex.ts";
export type { TexReading } from "./read-tex.ts";
