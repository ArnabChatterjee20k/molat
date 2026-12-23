// The skills installed for the document and which are on. kept-draft.ts keeps them with the document. No DOM.
import { fail, ok } from "@molat/engine";
import type { Result } from "@molat/engine";
import { skillLimits } from "./skill.ts";
import type { Skill } from "./skill.ts";

/** A skill with whether it is on. */
export interface ShelvedSkill {
  readonly skill: Skill;
  readonly isOn: boolean;
}

export interface SkillShelf {
  /** Installed skills, in the order they were installed. */
  installed(): readonly Skill[];
  /** The installed skills that are on, in install order. */
  active(): readonly Skill[];
  isActive(id: string): boolean;
  /** Adds a skill, or replaces the installed one with the same id (keeping it on if it was on). */
  install(skill: Skill): Result;
  remove(id: string): void;
  /** Turns a skill on or off. Fails when it would pass the limits of skills or text on at once. */
  setActive(id: string, isOn: boolean): Result;
  /** Puts `shelved` in place of everything installed, within the same limits: a skill past them is left out, or left off. */
  restore(shelved: readonly ShelvedSkill[]): void;
  /** Calls `listener` after any change. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

export function createSkillShelf(): SkillShelf {
  const skills = new Map<string, Skill>();
  const on = new Set<string>();
  const listeners = new Set<() => void>();
  let isRestoring = false;
  const changed = () => {
    if (!isRestoring) listeners.forEach((listener) => listener());
  };
  const active = (): Skill[] => [...skills.values()].filter((skill) => on.has(skill.id));
  const shelf: SkillShelf = {
    installed: () => [...skills.values()],
    active,
    isActive: (id) => on.has(id),
    install(skill) {
      if (!skills.has(skill.id) && skills.size >= skillLimits.maxInstalled) return fail("too_many_skills", `At most ${skillLimits.maxInstalled} skills can be installed.`, "Remove a skill first.");
      const wasOn = on.has(skill.id);
      if (wasOn && active().reduce((sum, other) => sum + (other.id === skill.id ? skill.body.length : other.body.length), 0) > skillLimits.maxActiveChars) {
        return fail("too_much_skill_text", "The skills that are on would be too long to send together.", "Turn another skill off first.");
      }
      skills.set(skill.id, skill);
      changed();
      return ok();
    },
    remove(id) {
      if (!skills.delete(id)) return;
      on.delete(id);
      changed();
    },
    setActive(id, isOn) {
      const skill = skills.get(id);
      if (!skill) return fail("unknown_skill", "That skill is not installed.", "Install it first.");
      if (!isOn) {
        if (on.delete(id)) changed();
        return ok();
      }
      if (on.has(id)) return ok();
      const current = active();
      if (current.length >= skillLimits.maxActive) return fail("too_many_active", `At most ${skillLimits.maxActive} skills can be on at once.`, "Turn another skill off first.");
      if (current.reduce((sum, other) => sum + other.body.length, skill.body.length) > skillLimits.maxActiveChars) return fail("too_much_skill_text", "The skills that are on would be too long to send together.", "Turn another skill off first.");
      on.add(id);
      changed();
      return ok();
    },
    restore(shelved) {
      isRestoring = true;
      skills.clear();
      on.clear();
      for (const { skill, isOn } of shelved) if (shelf.install(skill).ok && isOn) shelf.setActive(skill.id, true);
      isRestoring = false;
      changed();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return shelf;
}
