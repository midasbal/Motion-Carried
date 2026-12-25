import type { DecodedLine } from "../accounts/decode.js";
import { describeProposal } from "../accounts/decode.js";
import { describeClassic } from "../classic/decode.js";
import { type ChunkRecord, isClassicChunk, isSmartChunk } from "./model.js";

/**
 * The decode a person reads of one chunk: the lines the page and the command line write their
 * sentences from, each with the structured data it was written from (what it pays, what it changes
 * about the treasury). The independent check takes the TypeScript side of every comparison from
 * these lines, and from nowhere else.
 */
export function decodedLinesOf(signable: ChunkRecord["signable"]): readonly DecodedLine[] {
  if (isSmartChunk(signable)) return describeProposal(signable).lines;
  if (!isClassicChunk(signable)) throw new Error("Unknown chunk");
  return describeClassic(signable).lines;
}
