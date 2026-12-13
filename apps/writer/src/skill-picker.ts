// The skill picker: a popover to install skills (from the built-in list or a file), read them in full
// before installing, and turn them on or off for the document. A skill's text is only ever put in with
// `textContent`, never as HTML. Browser only.
import { builtInSkills } from "./built-in-skills.ts";
import { parseSkill, skillLimits } from "./skill.ts";
import type { Skill } from "./skill.ts";
import type { SkillShelf } from "./skill-shelf.ts";

function byId<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  if (className !== "") made.className = className;
  if (text !== undefined) made.textContent = text;
  return made;
}

/** Wires the picker markup in index.html to a shelf. */
export function mountSkillPicker(shelf: SkillShelf): void {
  const trigger = byId<HTMLButtonElement>("skills-button");
  const popover = byId("skills-popover");
  const installedList = byId("skills-installed");
  const builtInList = byId("skills-builtin");
  const preview = byId("skill-preview");
  const previewTitle = byId("skill-preview-title");
  const previewSource = byId("skill-preview-source");
  const previewText = byId("skill-preview-text");
  const installButton = byId<HTMLButtonElement>("skill-install");
  const message = byId("skills-message");
  const fileInput = byId<HTMLInputElement>("skill-file");
  let previewed: Skill | null = null;
  let isPointerOpen = false;

  const tell = (text: string) => void (message.textContent = text);

  function closePreview(): void {
    previewed = null;
    preview.hidden = true;
    previewText.textContent = "";
  }

  function showPreview(skill: Skill, source: string): void {
    previewed = skill;
    previewTitle.textContent = skill.name;
    previewSource.textContent = `${source} · ${skill.text.length} characters · description: ${skill.description === "" ? "none" : skill.description}`;
    // The whole file, as text. Nothing in it is run or shown as HTML.
    previewText.textContent = skill.text;
    preview.hidden = false;
    installButton.textContent = shelf.installed().some((installed) => installed.id === skill.id) ? "Replace installed skill" : "Install";
    tell("Read the skill, then install it. It only shapes wording.");
    previewText.scrollTop = 0;
  }

  type FocusKey = { readonly kind: "skill" | "remove" | "preview"; readonly id: string };
  const controlFor = ({ kind, id }: FocusKey): HTMLElement | undefined => [...popover.querySelectorAll<HTMLElement>("[data-skill],[data-remove],[data-preview]")].find((control) => control.dataset[kind] === id);
  const keyOfFocus = (): FocusKey | null => {
    const current = document.activeElement;
    if (!(current instanceof HTMLElement) || !popover.contains(current)) return null;
    for (const kind of ["skill", "remove", "preview"] as const) {
      const id = current.dataset[kind];
      if (id !== undefined) return { kind, id };
    }
    return null;
  };
  /** The control that opened the preview, so Cancel can give focus back to it. */
  let opener: FocusKey | null = null;

  function draw(): void {
    // The lists are rebuilt: focus goes to the replacement of the control that had it.
    const focused = keyOfFocus();
    const installed = shelf.installed();
    const rows = installed.map((skill) => {
      const row = element("li", "skill-row");
      const label = element("label", "skill-label");
      const box = element("input", "");
      box.type = "checkbox";
      box.checked = shelf.isActive(skill.id);
      box.dataset.skill = skill.id;
      box.addEventListener("change", () => {
        const changed = shelf.setActive(skill.id, box.checked);
        if (!changed.ok) {
          box.checked = shelf.isActive(skill.id);
          tell(changed.error.message);
        } else tell("");
      });
      label.append(box, element("strong", "", skill.name));
      const remove = element("button", "molat-button", "Remove");
      remove.type = "button";
      remove.dataset.remove = skill.id;
      remove.addEventListener("click", () => {
        // Focus moves to the next skill's checkbox, else the previous one, else the file button.
        const ids = shelf.installed().map((other) => other.id);
        const at = ids.indexOf(skill.id);
        const next = ids[at + 1] ?? ids[at - 1];
        shelf.remove(skill.id);
        ((next !== undefined ? controlFor({ kind: "skill", id: next }) : undefined) ?? byId("skill-file-button")).focus();
      });
      const top = element("div", "skill-top");
      top.append(label, remove);
      row.append(top);
      if (skill.description !== "") row.append(element("p", "skill-description", skill.description));
      return row;
    });
    installedList.replaceChildren(...(rows.length > 0 ? rows : [element("li", "skill-empty", "No skills installed yet.")]));

    builtInList.replaceChildren(
      ...builtInSkills.map((skill) => {
        const row = element("li", "skill-row");
        const top = element("div", "skill-top");
        const isInstalled = installed.some((other) => other.id === skill.id);
        const view = element("button", "molat-button", isInstalled ? "View" : "Preview");
        view.type = "button";
        view.dataset.preview = skill.id;
        view.addEventListener("click", () => {
          opener = { kind: "preview", id: skill.id };
          showPreview(skill, "Built in");
        });
        top.append(element("strong", "", skill.name), view);
        row.append(top, element("p", "skill-description", skill.description));
        return row;
      }),
    );
    const onCount = shelf.active().length;
    trigger.textContent = onCount === 0 ? "Skills" : `Skills (${onCount} on)`;
    if (focused) controlFor(focused)?.focus();
  }

  installButton.addEventListener("click", () => {
    if (!previewed) return;
    const installed = shelf.install(previewed);
    if (!installed.ok) return tell(installed.error.message);
    tell(`Installed ${previewed.name}. Turn it on in the list above.`);
    const id = previewed.id;
    closePreview();
    controlFor({ kind: "skill", id })?.focus();
  });
  byId("skill-preview-close").addEventListener("click", () => {
    closePreview();
    tell("");
    ((opener ? controlFor(opener) : undefined) ?? byId("skill-file-button")).focus();
  });

  async function previewFile(file: File): Promise<void> {
    if (file.size > skillLimits.maxChars) return tell(`A skill file can be at most ${skillLimits.maxChars} bytes.`);
    let text: string;
    try {
      text = await file.text();
    } catch {
      return tell("The file could not be read.");
    }
    const parsed = parseSkill(text);
    if (!parsed.ok) {
      closePreview();
      return tell(`${parsed.error.message} ${parsed.error.fix ?? ""}`.trim());
    }
    opener = null;
    showPreview(parsed.value, "From a file");
  }

  byId("skill-file-button").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (file) void previewFile(file);
  });
  popover.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });
  popover.addEventListener("drop", (event) => {
    event.preventDefault();
    const file = event.dataTransfer?.files[0];
    if (file) void previewFile(file);
  });

  // The popover grows from its trigger when opened with a pointer, and opens without any animation from the keyboard.
  trigger.addEventListener("click", (event) => void (isPointerOpen = event.detail > 0));
  // Closing (Escape, or a press outside) gives focus back to the trigger when it was inside the popover or lost.
  popover.addEventListener("toggle", (event) => {
    if ((event as ToggleEvent).newState !== "closed") return;
    const current = document.activeElement;
    if (current === null || current === document.body || popover.contains(current)) trigger.focus();
  });
  popover.addEventListener("beforetoggle", (event) => {
    if ((event as ToggleEvent).newState !== "open") return;
    const box = trigger.getBoundingClientRect();
    const width = Math.min(380, window.innerWidth - 16);
    const left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8));
    const isBelow = window.innerHeight - box.bottom >= 300 || box.top < window.innerHeight - box.bottom;
    popover.style.left = `${left}px`;
    popover.style.width = `${width}px`;
    popover.style.top = isBelow ? `${box.bottom + 6}px` : "auto";
    popover.style.bottom = isBelow ? "auto" : `${window.innerHeight - box.top + 6}px`;
    popover.style.maxHeight = `${Math.max(160, isBelow ? window.innerHeight - box.bottom - 14 : box.top - 14)}px`;
    popover.style.transformOrigin = `${box.left + box.width / 2 - left}px ${isBelow ? "0" : "100%"}`;
    popover.classList.toggle("is-pointer-open", isPointerOpen);
  });

  shelf.subscribe(draw);
  draw();
}
