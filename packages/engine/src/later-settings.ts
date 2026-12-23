import type { Schema } from "./create-schema.ts";
import { jsonEqual, ownValue } from "./json.ts";
import type { Attrs, Block, BlockId, JsonValue } from "./model.ts";
import type { Operation } from "./operation.ts";
import type { ChainLink } from "./rebase.ts";

type SetBlock = Extract<Operation, { type: "set_block" }>;

/** A later change of one setting, with what the setting was before it. */
interface SettingChange {
  readonly link: number;
  readonly before: JsonValue | undefined;
  readonly unrecordedBy: string | undefined;
}

/** A width from one change and a height from another would stretch a picture, so one is only put back with the other. */
const sizeNames = ["width", "height"];

/**
 * The attrs that blocks were given after a step. Taking the step back leaves those as they are, and
 * puts back only what the step itself changed (#1147). A type it changed always goes back.
 */
export class LaterSettings {
  private readonly later: readonly ChainLink[];
  /** Who takes the step back. */
  private readonly by: string | undefined;
  /** The changes of each block's settings that weren't taken back, oldest first. Only settings with some are kept. */
  private byBlock: Map<BlockId, Map<string, SettingChange[]>> | null = null;

  constructor(later: readonly ChainLink[], by?: string) {
    this.later = later;
    this.by = by;
  }

  /** `op`, which takes back `reverted`, without what changed since. `block` is the block as it is now. */
  keepIn(op: SetBlock, reverted: Operation, block: Block | undefined, schema: Schema): SetBlock {
    if (!block || reverted.type !== "set_block" || !reverted.previous || (op.blockType === undefined && op.attrs === undefined)) return op;
    this.byBlock ??= changesIn(this.later);
    const changed = this.byBlock.get(op.blockId);
    const old = { type: op.blockType ?? block.type, attrs: op.attrs ?? {} };
    const isTypeChange = (reverted.blockType ?? old.type) !== old.type;
    if (!changed && (isTypeChange || block.type === old.type)) return op;
    const given = reverted.attrs ?? reverted.previous.attrs;
    const isSetByStep = (name: string) => !jsonEqual(ownValue(given, name), ownValue(old.attrs, name));
    const isOtherFile = isSetByStep("src");
    const isChanged = (name: string) => {
      const changes = changed?.get(name);
      if (!changes) return false;
      // What their own editor added to the step without recording it, like the height of a picture once it loads, goes with the step.
      const isOfStep = isSetByStep(name) || (isOtherFile && sizeNames.includes(name));
      return !isOfStep || changes.some(({ unrecordedBy }) => unrecordedBy === undefined || unrecordedBy !== this.by);
    };
    // A picture or file that someone replaced since has nothing left of the one the step put there.
    if (!isTypeChange && isOtherFile && isChanged("src")) {
      const { suggestion, ...rest } = op;
      return { ...rest, blockType: block.type, attrs: block.attrs ?? {}, ...(suggestion === null ? { suggestion } : {}) };
    }
    const type = isTypeChange ? old.type : block.type;
    const spec = schema.blocks.get(type);
    const takes = (name: string, value: JsonValue) => {
      const attr = ownValue(spec?.attrs, name);
      return !spec || (attr !== undefined && attr.validate?.(value) !== false);
    };
    const isKept = (name: string) => isChanged(name) || (sizeNames.includes(name) && sizeNames.some(isChanged));
    const attrs = new Map<string, JsonValue>();
    for (const [name, value] of Object.entries(old.attrs)) if (!isKept(name) && (type === old.type || takes(name, value))) attrs.set(name, value);
    // A level goes with the heading: only what the block's own type has is kept.
    for (const [name, value] of Object.entries(block.attrs ?? {})) if (isKept(name) && (type === block.type || takes(name, value))) attrs.set(name, value);
    return { ...op, blockType: type, attrs: Object.fromEntries(attrs) };
  }
}

function changesIn(later: readonly ChainLink[]): Map<BlockId, Map<string, SettingChange[]>> {
  const byBlock = new Map<BlockId, Map<string, SettingChange[]>>();
  for (const { id, applied: { op }, mirror, unrecordedBy } of later) {
    if (op.type !== "set_block" || !op.previous) continue;
    const { previous } = op;
    const changes = byBlock.get(op.blockId) ?? new Map<string, SettingChange[]>();
    let isUndo = false;
    if (mirror !== undefined) {
      for (const [setting, list] of changes) {
        let at = list.length - 1;
        while (at >= 0 && list[at]!.link !== mirror) at--;
        if (at < 0) continue;
        isUndo = true;
        list.splice(at, 1);
        if (list.length === 0) changes.delete(setting);
      }
    }
    const note = (setting: string, before: JsonValue | undefined, after: JsonValue | undefined) => {
      if (jsonEqual(before, after)) return;
      const list = changes.get(setting) ?? [];
      const last = list.at(-1);
      // Someone else's undo doesn't say that it is one: it puts back what was there before their change.
      if (unrecordedBy !== undefined && last?.unrecordedBy === unrecordedBy && jsonEqual(last.before, after)) list.pop();
      else list.push({ link: id, before, unrecordedBy });
      if (list.length > 0) changes.set(setting, list);
      else changes.delete(setting);
    };
    if (!isUndo) {
      const after: Attrs = op.attrs ?? previous.attrs ?? {};
      for (const name of new Set([...Object.keys(previous.attrs ?? {}), ...Object.keys(after)])) note(name, ownValue(previous.attrs, name), ownValue(after, name));
    }
    if (changes.size > 0) byBlock.set(op.blockId, changes);
    else byBlock.delete(op.blockId);
  }
  return byBlock;
}
