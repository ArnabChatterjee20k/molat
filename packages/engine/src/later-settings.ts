import type { Schema } from "./create-schema.ts";
import { jsonEqual, ownValue } from "./json.ts";
import type { Attrs, Block, BlockId, JsonValue } from "./model.ts";
import type { Operation } from "./operation.ts";
import type { ChainLink } from "./rebase.ts";

type SetBlock = Extract<Operation, { type: "set_block" }>;

/** Stands for a block's type among the names of its attrs. */
const TYPE = Symbol("type");
type Setting = string | typeof TYPE;

/** A later change of one setting, with what the setting was before it. */
interface SettingChange {
  readonly link: number;
  readonly before: JsonValue | undefined;
  readonly isFromElsewhere: boolean;
}

/** What happened to one block's settings since. */
interface BlockSettings {
  /** People's changes that weren't taken back, oldest first. Only settings with some are kept. */
  readonly changed: Map<Setting, SettingChange[]>;
  /** The settings that the editor changed by itself. */
  readonly automatic: Set<Setting>;
}

/** A width from one change and a height from another would stretch a picture, so one is only put back with the other. */
const sizeNames = ["width", "height"];

/** What describes a picture or file, and so comes back with it. */
const fileNames = [...sizeNames, "name", "size"];

/**
 * The type and attrs that people gave blocks after a step. Taking the step back leaves those as they
 * are, and puts back only what the step itself changed (#1147). A type it changed always goes back.
 */
export class LaterSettings {
  private readonly later: readonly ChainLink[];
  /** Who takes the step back. */
  private readonly by: string | undefined;
  private byBlock: Map<BlockId, BlockSettings> | null = null;

  constructor(later: readonly ChainLink[], by?: string) {
    this.later = later;
    this.by = by;
  }

  /** `op`, which takes back `reverted`, without what changed since. `block` is the block as it is now. */
  keepIn(op: SetBlock, reverted: Operation, block: Block | undefined, schema: Schema): SetBlock {
    if (!block || reverted.type !== "set_block" || !reverted.previous || (op.blockType === undefined && op.attrs === undefined)) return op;
    this.byBlock ??= changesIn(this.later, this.by);
    const since = this.byBlock.get(op.blockId);
    if (!since) return op;
    const { changed, automatic } = since;
    const old = { type: op.blockType ?? block.type, attrs: op.attrs ?? {} };
    const isTypeChange = (reverted.blockType ?? old.type) !== old.type;
    const given = reverted.attrs ?? reverted.previous.attrs;
    const isOfStep = (name: string) => !jsonEqual(ownValue(given, name), ownValue(old.attrs, name));
    const isOtherFile = isOfStep("src");
    // A picture or file that someone replaced since has nothing left of the one the step put there.
    if (!isTypeChange && isOtherFile && changed.has("src")) {
      const { suggestion, ...rest } = op;
      return { ...rest, blockType: block.type, attrs: block.attrs ?? {}, ...(suggestion === null ? { suggestion } : {}) };
    }
    const type = isTypeChange || (automatic.has(TYPE) && !changed.has(TYPE)) ? old.type : block.type;
    const spec = schema.blocks.get(type);
    const takes = (name: string, value: JsonValue) => {
      const attr = ownValue(spec?.attrs, name);
      return !spec || (attr !== undefined && attr.validate?.(value) !== false);
    };
    const isKept = (name: string) => {
      if (isOtherFile && !changed.has("src") && fileNames.includes(name)) return false;
      if (changed.has(name) || (sizeNames.includes(name) && sizeNames.some((size) => changed.has(size)))) return true;
      return !isOfStep(name) && !automatic.has(name);
    };
    const attrs = new Map<string, JsonValue>();
    for (const name of new Set([...Object.keys(old.attrs), ...Object.keys(block.attrs ?? {})])) {
      const from = isKept(name) ? block : old;
      const value = ownValue(from.attrs, name);
      // A level goes with the heading: only what the block's own type has stays.
      if (value !== undefined && (type === from.type || takes(name, value))) attrs.set(name, value);
    }
    return { ...op, blockType: type, attrs: Object.fromEntries(attrs) };
  }
}

function changesIn(later: readonly ChainLink[], by: string | undefined): Map<BlockId, BlockSettings> {
  const byBlock = new Map<BlockId, BlockSettings>();
  const takenBack = new Set<number>();
  const first = later[0]?.id ?? 0;
  for (const { id, applied: { op }, mirror, isFromElsewhere = false, unrecordedBy } of later) {
    if (op.type !== "set_block" || !op.previous) continue;
    const { previous } = op;
    const since = byBlock.get(op.blockId) ?? { changed: new Map<Setting, SettingChange[]>(), automatic: new Set<Setting>() };
    byBlock.set(op.blockId, since);
    const { changed } = since;
    // Taking back a change made since leaves nothing changed. Doing that change again is a change like any other.
    const isTakingBack = mirror !== undefined && mirror >= first && !takenBack.has(mirror);
    if (isTakingBack) takenBack.add(id);
    if (mirror !== undefined) {
      for (const [setting, list] of changed) {
        let at = list.length - 1;
        while (at >= 0 && list[at]!.link !== mirror) at--;
        if (at < 0) continue;
        list.splice(at, 1);
        if (list.length === 0) changed.delete(setting);
      }
    }
    if (isTakingBack) continue;
    // What the editor sets by itself is nobody's later change.
    const isAutomatic = unrecordedBy !== undefined && (unrecordedBy === by || unrecordedBy.startsWith("system:"));
    const note = (setting: Setting, before: JsonValue | undefined, after: JsonValue | undefined) => {
      if (jsonEqual(before, after)) return;
      if (isAutomatic) {
        since.automatic.add(setting);
        return;
      }
      const list = changed.get(setting) ?? [];
      const last = list.at(-1);
      // Someone else's undo doesn't say that it is one: it puts back what was there before their change.
      if (isFromElsewhere && last?.isFromElsewhere && jsonEqual(last.before, after)) list.pop();
      else list.push({ link: id, before, isFromElsewhere });
      if (list.length > 0) changed.set(setting, list);
      else changed.delete(setting);
    };
    note(TYPE, previous.blockType, op.blockType ?? previous.blockType);
    const after: Attrs = op.attrs ?? previous.attrs ?? {};
    for (const name of new Set([...Object.keys(previous.attrs ?? {}), ...Object.keys(after)])) note(name, ownValue(previous.attrs, name), ownValue(after, name));
  }
  return byBlock;
}
