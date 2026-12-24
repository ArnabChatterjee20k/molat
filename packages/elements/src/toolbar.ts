import type { EditorController } from "@molat/engine";
import "@ui-sdk/web/select";
import "@ui-sdk/web/toggle";
import "@ui-sdk/web/toolbar";
import "@ui-sdk/web/tooltip";
import { canChoose, choose, containerChoices, isCurrent, textBlockChoices } from "./block-choices.ts";
import { define, EditorElement, uniqueId, setMarkup } from "./editor-element.ts";
import {
  commentButtonHtml,
  commentHint,
  connectControls,
  connectTooltip,
  escapeHtml,
  findButtonHtml,
  findHint,
  keyshortcutsAttribute,
  linkButtonHtml,
  linkHint,
  markHints,
  markTogglesHtml,
  setIfChanged,
  syncMarkToggles,
  tooltipHtml,
  withTooltip,
  type Hint,
} from "./formatting.ts";
import { icons } from "./icons.ts";
import { markInstant } from "./input-modality.ts";
import { focusText } from "./shown-views.ts";
import { suggestionShortcuts } from "./suggestion-shortcuts.ts";
import type { MolatTablePicker } from "./table-picker.ts";
import "./table-picker.ts";
import { canEdit, closeForReading, isReadOnly, runEdit } from "./read-only.ts";

const containerIcons: Record<string, string> = {
  bullet_list: icons.bulletList,
  ordered_list: icons.orderedList,
  task_list: icons.taskList,
  blockquote: icons.quote,
};

/**
 * Each control's name and shortcut, for its tooltip and `aria-keyshortcuts`. Every shortcut here is
 * bound: by `defaultKeymap` in @molat/view, or Mod+K, Mod+Alt+M and Mod+F by `<molat-editor>` (test/shortcuts.test.ts).
 */
export const toolbarHints: Record<string, Hint> = {
  ...markHints,
  link: linkHint,
  comment: commentHint,
  find: findHint,
  undo: { label: "Undo", shortcut: "mod+z" },
  // The tooltip shows the first; aria-keyshortcuts lists both.
  redo: { label: "Redo", shortcut: "mod+shift+z mod+y" },
  bullet_list: { label: "Bulleted list", shortcut: "mod+shift+8" },
  ordered_list: { label: "Numbered list", shortcut: "mod+shift+7" },
  task_list: { label: "To-do list", shortcut: "mod+shift+9" },
  blockquote: { label: "Quote" },
};

/** The suggest-mode toggle's name and shortcut. Mod+Alt+S is bound by `<molat-editor>`, so it isn't in `toolbarHints`. */
export const suggestHint: Hint = { label: "Suggest changes", shortcut: suggestionShortcuts.toggle };

type SelectElement = HTMLElement & { value: string | null; disabled: boolean; open: boolean; api: { close(): unknown } };

/**
 * `<molat-toolbar>`: the editor's formatting bar. Set its `controller`; it shows
 * the selection's marks and block type, and runs commands when pressed.
 * Its Link button shows while the page has a `<molat-link-popover>`; name one with `link-popover="id"` when there are several.
 * Its Find button shows while its editor has a `<molat-find-bar>` (or the one named with `find-bar="id"`).
 */
export class MolatToolbar extends EditorElement {
  #disconnectControls: (() => void) | null = null;
  /** The block type list. Held from the start: without top-layer support ui-sdk moves open content to <body>. */
  #blockTypes: Element | null = null;

  protected build(): void {
    const tooltipId = uniqueId("molat-toolbar-tip");
    const historyButton = (command: "undo" | "redo") =>
      withTooltip(
        tooltipId,
        command,
        `<ui-toolbar-button data-action="${command}"><button type="button" class="molat-button" aria-label="${toolbarHints[command]!.label}"${keyshortcutsAttribute(toolbarHints[command]!)}>${icons[command]}</button></ui-toolbar-button>`,
      );
    const containerToggles = containerChoices
      .map((choice) =>
        withTooltip(
          tooltipId,
          choice.value,
          `<ui-toggle data-container="${choice.value}"><button type="button" class="molat-button" aria-label="${escapeHtml(choice.label)}"${keyshortcutsAttribute(toolbarHints[choice.value]!)}>${containerIcons[choice.value]}</button></ui-toggle>`,
        ),
      )
      .join("");
    const blockItems = textBlockChoices
      .map(
        (choice) =>
          `<ui-select-item value="${choice.value}" data-block="${choice.value}">${escapeHtml(choice.label)}<ui-select-item-indicator>${icons.check}</ui-select-item-indicator></ui-select-item>`,
      )
      .join("");

    setMarkup(this, `
      <ui-toolbar class="molat-bar" aria-label="${escapeHtml(this.getAttribute("aria-label") ?? "Formatting")}">
        ${historyButton("undo")}${historyButton("redo")}
        <ui-toolbar-separator></ui-toolbar-separator>
        <ui-select class="molat-block-select" placeholder="Text">
          <ui-toolbar-button>
            <ui-select-trigger>
              <button type="button" class="molat-button molat-block-select-trigger" aria-label="Block type">
                <ui-select-value></ui-select-value>${icons.chevronDown}
              </button>
            </ui-select-trigger>
          </ui-toolbar-button>
          <ui-select-content class="molat-menu">${blockItems}</ui-select-content>
        </ui-select>
        <ui-toolbar-separator></ui-toolbar-separator>
        ${markTogglesHtml(tooltipId)}
        <ui-toolbar-separator></ui-toolbar-separator>
        ${containerToggles}
        <ui-toolbar-separator></ui-toolbar-separator>
        ${linkButtonHtml(tooltipId)}
        ${commentButtonHtml(tooltipId)}
        <molat-table-picker></molat-table-picker>
        <ui-toolbar-separator></ui-toolbar-separator>
        ${withTooltip(
          tooltipId,
          "suggest",
          `<ui-toggle data-suggesting><button type="button" class="molat-button" aria-label="${suggestHint.label}"${keyshortcutsAttribute(suggestHint)}>${icons.suggest}</button></ui-toggle>`,
        )}
        ${findButtonHtml(tooltipId)}
      </ui-toolbar>
      ${tooltipHtml(tooltipId)}
    `);
    connectTooltip(this, tooltipId, { ...toolbarHints, suggest: suggestHint });
    // In a row that scrolls, the browser leaves a button that is only partly in view where it is. By keyboard only: a press must not move what it is on.
    this.addEventListener("focusin", ({ target }) => (target as Element).matches(":focus-visible") && (target as Element).scrollIntoView({ block: "nearest", inline: "nearest" }));

    // The toggle stays controlled, like the mark toggles: it presses once the editor reports the mode.
    this.addEventListener(
      "pressedchange",
      (event) => {
        const toggle = event.target as HTMLElement;
        const controller = this.controller;
        if (!controller || !toggle.matches("ui-toggle[data-suggesting]")) return;
        event.preventDefault();
        const { source } = (event as CustomEvent).detail;
        queueMicrotask(() => {
          if (source !== "keyboard") focusText(controller);
          runEdit(controller, "setSuggesting", { on: !controller.isActive("suggesting") });
        });
      },
      { capture: true },
    );

    const select = this.querySelector("ui-select")!;
    const menu = (this.#blockTypes = this.querySelector("ui-select-content")!);
    select.addEventListener("openchange", () => markInstant(menu));
    select.addEventListener("valuechange", (event) => {
      const controller = this.controller;
      const { value, source } = (event as CustomEvent).detail;
      // Controlled: the select shows the block type once the editor reports it.
      event.preventDefault();
      const choice = textBlockChoices.find((candidate) => candidate.value === value);
      if (!controller || !choice) return;
      // As with toggles, the select ignores a value written while its event dispatches.
      queueMicrotask(() => {
        // A pointer choice gives the text focus back first, so the command runs and is read from there.
        if (source !== "keyboard") focusText(controller);
        choose(controller, choice);
      });
    });
  }

  protected update(controller: EditorController): void {
    this.#disconnectControls ??= connectControls(this, () => this.controller);
    syncMarkToggles(this, controller);
    this.querySelector<MolatTablePicker>("molat-table-picker")!.controller = controller;

    for (const toggle of this.querySelectorAll<HTMLElement & { pressed: boolean; disabled: boolean }>("ui-toggle[data-container]")) {
      const choice = containerChoices.find((candidate) => candidate.value === toggle.dataset.container)!;
      setIfChanged(toggle, "pressed", isCurrent(controller, choice));
      setIfChanged(toggle, "disabled", !canChoose(controller, choice));
    }

    const suggest = this.querySelector<HTMLElement & { pressed: boolean; disabled: boolean }>("ui-toggle[data-suggesting]");
    if (suggest) {
      const isSuggesting = controller.isActive("suggesting");
      setIfChanged(suggest, "pressed", isSuggesting);
      setIfChanged(suggest, "disabled", !canEdit(controller, "setSuggesting", { on: !isSuggesting }));
    }

    for (const command of ["undo", "redo"]) {
      this.querySelector(`ui-toolbar-button[data-action="${command}"]`)?.toggleAttribute("disabled", !canEdit(controller, command));
    }

    const select = this.querySelector<SelectElement>("ui-select");
    if (select) {
      if (isReadOnly(controller)) closeForReading(controller, select, this.#blockTypes!);
      const current = textBlockChoices.find((choice) => isCurrent(controller, choice));
      setIfChanged(select, "value", current?.value ?? null);
      for (const item of select.querySelectorAll<HTMLElement>("ui-select-item[data-block]")) {
        const choice = textBlockChoices.find((candidate) => candidate.value === item.dataset.block)!;
        item.toggleAttribute("disabled", !canChoose(controller, choice));
      }
    }
  }

  protected override release(): void {
    this.#disconnectControls?.();
    this.#disconnectControls = null;
  }
}

define("molat-toolbar", MolatToolbar);

declare global {
  interface HTMLElementTagNameMap {
    "molat-toolbar": MolatToolbar;
  }
}
