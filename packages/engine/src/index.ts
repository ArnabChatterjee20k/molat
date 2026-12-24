// Contract types.
export * from "./model.ts";
export * from "./operation.ts";
export type * from "./schema.ts";
export type * from "./editor-state.ts";
export * from "./url.ts";

// Schema.
export { createSchema } from "./create-schema.ts";
export type { Schema } from "./create-schema.ts";
export { defaultSchema, defaultSchemaSpec } from "./default-schema.ts";
export { validateDoc } from "./validate.ts";
export { findUnknownContent } from "./unknown.ts";
export type { UnknownContent } from "./unknown.ts";

// Documents and blocks.
export { createBlockId } from "./block-id.ts";
export { blockHash, topLevelHash } from "./block-hash.ts";
export { hasChangedSinceMarked, wasEmptyWhenMarked } from "./removal-changes.ts";
export { findBlock, findPlace, textBlocks } from "./doc-index.ts";
export { findText, MAX_FIND_LENGTH } from "./find-text.ts";
export type { FindTextOptions } from "./find-text.ts";
export { wholeDocSelection } from "./selection.ts";
export { contentLength, contentText, normalizeContent, sliceContent } from "./inline.ts";
export { checkPoint, checkSelection, mapPoint, mapSelection } from "./selection.ts";

// Operations.
export { applyOperation, invertOperation, invertOperations } from "./apply-operation.ts";
export type { AppliedOperation } from "./apply-operation.ts";

// State, transactions, history.
export { applyTransaction, createDoc, createState, normalizeDoc } from "./state.ts";
export type { AppliedTransaction, ApplyOptions, EditorState, StateOptions } from "./state.ts";
export { HISTORY_DEPTH, LOG_LIMIT, TYPING_GROUP_DELAY } from "./history.ts";
export type { History, HistoryStep } from "./history.ts";

// Commands and the headless editor.
export {
  activeMarks,
  canRunCommand,
  commandNames,
  discardHistoryStep,
  isActive,
  redo,
  runCommand,
  setHistoryStepAside,
  undo,
} from "./commands.ts";
export type { CommandArgs, CommandName, TableCommandArgs } from "./commands.ts";
export { copiedBlocks } from "./copied-blocks.ts";
export { MAX_INSERT_BLOCKS, MAX_INSERT_DEPTH, MAX_INSERT_TEXT } from "./insert-content.ts";
// Comments and suggestions.
export { skipDeletedText } from "./suggest.ts";
export type { MovedText } from "./moved-text.ts";
export { acceptedCopies, followSpan } from "./accepted-copies.ts";
export type { AcceptedCopy, TextSpan } from "./accepted-copies.ts";
export { holdsOnlyFormerPlaces, isFormerPlace, withoutFormerPlaces } from "./former-place.ts";
export { withSuggestionsResolved } from "./resolved-doc.ts";
export type { SuggestionsMode } from "./resolved-doc.ts";
export {
  COMMENT_MARK,
  DELETION_MARK,
  findBlockSuggestions,
  findCommentThreads,
  findSuggestions,
  INSERTION_MARK,
  isAuthor,
  isBlockSuggestion,
  isReviewId,
  isUnknownBlockSuggestion,
  MAX_AUTHOR_FIELD_LENGTH,
  MAX_REVIEW_ID_LENGTH,
} from "./review.ts";
export type { AnchoredThread, SuggestedBlock, Suggestion, TextRange } from "./review.ts";
export { createEditor } from "./editor.ts";
export type { Editor, EditorOptions } from "./editor.ts";
// Toggles.
export { partsOfToggle, TOGGLE } from "./toggle.ts";
// Callouts.
export {
  blockHref,
  contentsDepth,
  contentsEntries,
  contentsReader,
  defaultContentsDepth,
  maxContentsEntries,
  maxWrittenContentsEntries,
  TABLE_OF_CONTENTS,
  withContentsWritten,
} from "./contents.ts";
export type { ContentsEntry } from "./contents.ts";
export { calloutTone, calloutTones, isCalloutTone } from "./callout.ts";
export type { CalloutTone } from "./callout.ts";
// Images.
export { imageAlign, imageAligns, imageCaption } from "./image.ts";
export type { ImageAlign } from "./image.ts";
export { isMediaType, isSafeMediaSrc, mediaAsText, mediaName, mediaSize, mediaSrc, mediaTypes } from "./media.ts";
export type { MediaType } from "./media.ts";
// Columns.
export { COLUMN, COLUMNS, isEmptyColumn, MAX_COLUMNS, MIN_COLUMNS } from "./columns.ts";
// Custom blocks.
export {
  ATTRS_CHANGE_EVENT,
  defineBlock,
  isCustomElementName,
  isJsonValue,
  schemaWithBlocks,
  textFormOf,
} from "./custom-block.ts";
export { fail, ok } from "./result.ts";
export type {
  BlockCommand,
  BlockCommandContext,
  BlockDefinition,
  BlockDefinitionInput,
  BlockEdit,
  BlockMenuEntry,
  BlockMenuInput,
} from "./custom-block.ts";
export {
  attrLimits,
  findAttrsProblem,
  MAX_ATTR_NESTING,
  MAX_ATTR_VALUES,
  MAX_NESTING,
  nestingProblem,
} from "./json.ts";
export type { AttrsProblem } from "./json.ts";
export { MAX_BLOCK_DEPTH } from "./doc-index.ts";
// Agent operations.
export {
  agentBlockOf,
  agentLimits,
  planAgentEdit,
  readDoc,
  runAgentEdit,
  searchDoc,
} from "./agent.ts";
export type {
  AgentBlock,
  AgentEdit,
  AgentEditResult,
  AgentRead,
  AgentReadResult,
  AgentSearch,
  AgentSearchResult,
  BlockInput,
  InsertPlace,
  SearchHit,
} from "./agent.ts";

// Tables.
export {
  isTableCellType,
  isTableStructureType,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_SLOTS,
  tableGrid,
  withOwnColumns,
} from "./table.ts";
export type { GridCell, TableGrid, TableProblem } from "./table.ts";
export {
  MAX_COLUMN_WIDTH,
  MAX_INSERTED_TABLE_CELLS,
  MAX_MERGED_BLOCKS,
  MAX_REPAIRED_BLOCKS,
  repairTables,
} from "./table-commands.ts";
