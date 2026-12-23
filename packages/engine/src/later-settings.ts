import type { Schema } from "./create-schema.ts";
import { jsonEqual, ownValue } from "./json.ts";
import type { Attrs, Block, BlockId, JsonValue } from "./model.ts";
import type { Operation } from "./operation.ts";
import type { ChainLink } from "./rebase.ts";

type SetBlock = Extract<Operation, { type: "set_block" }>;

/** Stands for a block's type among the names of its attrs. */
const TYPE = Symbol("type");
type Setting = string | typeof TYPE;

/** Settings that only make sense together: when someone changed one since, all of them stay, or else all go back. */
const groups: readonly { readonly blockType?: string; readonly names: readonly string[] }[] = [
  // A width from one change and a height from another would give a picture the wrong shape.
  { names: ["width", "height"] },
  // A chart's spec names the columns of its data, which can also be in a file or come from a table or an address.
  { blockType: "chart", names: ["spec", "csv", "source", "file"] },
];

/** What describes the picture or file in `src`, and so comes back with it, whoever changed it since. */
const fileNames = ["width", "height", "name", "size"];

/** The type and attrs of a block before or after a change. */
interface Settings {
  readonly blockType: string;
  readonly attrs?: Attrs | undefined;
}

/** A later change of one block's settings. */
interface SettingsChange {
  readonly id: number;
  readonly before: Settings;
  readonly after: Settings;
  readonly isFromElsewhere: boolean;
  /** Whether an editor made it by itself, like the height a picture gets once it loads. */
  readonly isAutomatic: boolean;
  /** Set on one that takes back, or makes again, an earlier change. */
  readonly mirror: number | undefined;
  /** Whether it takes back a change made since the step. */
  readonly isTakingBack: boolean;
}

const settingOf = ({ blockType, attrs }: Settings, setting: Setting): JsonValue | undefined => (setting === TYPE ? blockType : ownValue(attrs, setting));

const isSameIn = (before: Settings, after: Settings, setting: Setting): boolean => jsonEqual(settingOf(before, setting), settingOf(after, setting));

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
    this.byBlock ??= settingsIn(this.later, this.by);
    const since = this.byBlock.get(op.blockId);
    if (!since) return op;
    const now: Settings = { blockType: block.type, attrs: block.attrs };
    const old: Settings = { blockType: op.blockType ?? block.type, attrs: op.attrs ?? {} };
    const given: Settings = { blockType: reverted.blockType ?? old.blockType, attrs: reverted.attrs ?? reverted.previous.attrs };
    const isOfStep = (setting: Setting) => !isSameIn(given, old, setting);
    const isOtherFile = isOfStep("src");
    // A picture or file that someone replaced since has nothing left of the one the step put there.
    if (!isOfStep(TYPE) && isOtherFile && since.isChanged("src")) {
      const { suggestion, ...rest } = op;
      return { ...rest, blockType: block.type, attrs: block.attrs ?? {}, ...(suggestion === null ? { suggestion } : {}) };
    }
    const type = isOfStep(TYPE) || (since.isAutomatic(TYPE) && !since.isChanged(TYPE)) ? old.blockType : block.type;
    const isKept = (name: string) => {
      if (isOtherFile && fileNames.includes(name) && !since.isChanged("src")) return false;
      const together = groups.find((group) => group.names.includes(name) && (group.blockType ?? type) === type)?.names ?? [name];
      return (!together.some(isOfStep) && !since.isAutomatic(name)) || together.some((each) => since.isChanged(each));
    };
    const spec = schema.blocks.get(type);
    const takes = (name: string, value: JsonValue) => {
      const attr = ownValue(spec?.attrs, name);
      return !spec || (attr !== undefined && attr.validate?.(value) !== false);
    };
    const attrs = new Map<string, JsonValue>();
    for (const name of new Set([...Object.keys(old.attrs ?? {}), ...Object.keys(block.attrs ?? {})])) {
      const from = isKept(name) ? now : old;
      const value = settingOf(from, name);
      // A level goes with the heading: only what the block's own type has stays.
      if (value !== undefined && (type === from.blockType || takes(name, value))) attrs.set(name, value);
    }
    return { ...op, blockType: type, attrs: Object.fromEntries(attrs) };
  }
}

/** What happened to one block's settings since. Each setting is followed once, when it is asked for: blocks can have many. */
class BlockSettings {
  readonly changes: SettingsChange[] = [];
  private readonly changed = new Map<Setting, boolean>();
  private automatic: Set<Setting> | null = null;

  /** Whether people's changes to it are still there. */
  isChanged(setting: Setting): boolean {
    let isChanged = this.changed.get(setting);
    if (isChanged === undefined) this.changed.set(setting, (isChanged = this.follow(setting)));
    return isChanged;
  }

  /** Whether an editor changed it by itself. */
  isAutomatic(setting: Setting): boolean {
    if (!this.automatic) {
      this.automatic = new Set();
      for (const { before, after, isAutomatic, isTakingBack } of this.changes) {
        if (isTakingBack) continue;
        if (!isAutomatic) {
          if (isDataFromSource(before, after)) this.automatic.add("csv");
          continue;
        }
        for (const each of [TYPE, ...Object.keys(before.attrs ?? {}), ...Object.keys(after.attrs ?? {})] as const) if (!isSameIn(before, after, each)) this.automatic.add(each);
      }
    }
    return this.automatic.has(setting);
  }

  private follow(setting: Setting): boolean {
    // The changes that weren't taken back, oldest first.
    const left: SettingsChange[] = [];
    for (const change of this.changes) {
      const { before, after, mirror } = change;
      if (mirror !== undefined) {
        let at = left.length - 1;
        while (at >= 0 && left[at]!.id !== mirror) at--;
        if (at >= 0) left.splice(at, 1);
      }
      if (change.isTakingBack || change.isAutomatic || isSameIn(before, after, setting) || (setting === "csv" && isDataFromSource(before, after))) continue;
      const last = left.at(-1);
      // Someone else's undo doesn't say that it is one: it puts back what was there before their change.
      if (change.isFromElsewhere && last?.isFromElsewhere && jsonEqual(settingOf(last.before, setting), settingOf(after, setting))) left.pop();
      else left.push(change);
    }
    return left.length > 0;
  }
}

/** Whether a chart got new data from the table or address it follows. When someone gives it other data, it stops following. */
function isDataFromSource(before: Settings, after: Settings): boolean {
  return after.blockType === "chart" && settingOf(after, "source") !== undefined && !isSameIn(before, after, "csv") && ["spec", "source", "file"].every((name) => isSameIn(before, after, name));
}

function settingsIn(later: readonly ChainLink[], by: string | undefined): Map<BlockId, BlockSettings> {
  const byBlock = new Map<BlockId, BlockSettings>();
  const takingBack = new Set<number>();
  const first = later[0]?.id ?? 0;
  for (const { id, applied: { op }, mirror, isFromElsewhere = false, unrecordedBy } of later) {
    if (op.type !== "set_block" || !op.previous || (op.blockType === undefined && op.attrs === undefined)) continue;
    const { previous } = op;
    // Taking back a change made since leaves nothing changed. Making that change again is a change like any other.
    const isTakingBack = mirror !== undefined && mirror >= first && !takingBack.has(mirror);
    if (isTakingBack) takingBack.add(id);
    const settings = byBlock.get(op.blockId) ?? new BlockSettings();
    byBlock.set(op.blockId, settings);
    const isAutomatic = unrecordedBy !== undefined && (unrecordedBy === by || unrecordedBy.startsWith("system:"));
    settings.changes.push({ id, before: previous, after: { blockType: op.blockType ?? previous.blockType, attrs: op.attrs ?? previous.attrs }, isFromElsewhere, isAutomatic, mirror, isTakingBack });
  }
  return byBlock;
}
