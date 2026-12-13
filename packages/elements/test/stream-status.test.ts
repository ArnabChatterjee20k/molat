// @vitest-environment happy-dom
import { startStreamSession, type StreamSession } from "@molat/format";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatStreamStatus } from "../src/index.ts";
import { cleanup, mount, settle } from "./dom.ts";
import { caret, createTestEditor, paragraph } from "./editor.ts";

afterEach(cleanup);

async function setup() {
  const controller = createTestEditor({ doc: { blocks: [paragraph("Before", undefined, "p1")] }, selection: caret("p1", 6) });
  const root = await mount(`<molat-stream-status></molat-stream-status>`, controller);
  const element = root.querySelector("molat-stream-status") as MolatStreamStatus;
  element.controller = controller;
  const started = startStreamSession({ controller, schema: controller.schema.spec });
  if (!started.ok) throw new Error(started.error.message);
  const session: StreamSession = started.value;
  element.session = session;
  await settle();
  const body = () => element.querySelector<HTMLElement>(".molat-stream-status-body")!;
  const pending = () => element.querySelector<HTMLElement>(".molat-stream-status-pending")!;
  const cancel = () => element.querySelector<HTMLButtonElement>("button[data-action=cancel]")!;
  return { controller, session, element, body, pending, cancel };
}

describe("<molat-stream-status>", () => {
  test("shows the unfinished text while streaming and hides when the answer is done", async () => {
    const { session, body, pending } = await setup();
    expect(body().hidden).toBe(false);
    expect(pending().hidden).toBe(true);
    session.push("Hello wor");
    expect(body().hidden).toBe(false);
    expect(pending().textContent).toBe("Hello wor");
    session.push("ld\n\nNext");
    expect(pending().textContent).toBe("Next");
    session.finish();
    expect(body().hidden).toBe(true);
  });

  test("Cancel removes what was inserted, hides the element and puts focus back in the editor", async () => {
    const { controller, session, body, cancel } = await setup();
    const original = controller.doc;
    session.push("One\n\nTwo");
    expect(controller.doc.blocks).toHaveLength(2);
    cancel().focus();
    cancel().click();
    expect(controller.doc).toEqual(original);
    expect(session.state).toBe("cancelled");
    expect(body().hidden).toBe(true);
    expect(controller.focusCount).toBe(1);
  });

  test("Escape from the status element or the editor cancels while streaming, and only then", async () => {
    const { controller, session, element } = await setup();
    const original = controller.doc;
    session.push("One\n\n");
    const press = (target: Element) => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, composed: true });
      target.dispatchEvent(event);
      return event;
    };
    const first = press(element);
    expect(first.defaultPrevented).toBe(true);
    expect(controller.doc).toEqual(original);
    expect(press(element).defaultPrevented).toBe(false);
  });

  test("Escape from another control or another editor does not cancel", async () => {
    const { controller, session, element } = await setup();
    const editorElement = document.createElement("molat-editor") as HTMLElement & { controller: unknown };
    const otherElement = document.createElement("molat-editor") as HTMLElement & { controller: unknown };
    const other = createTestEditor();
    const control = document.createElement("input");
    document.body.append(editorElement, otherElement, control);
    editorElement.controller = controller;
    otherElement.controller = other;
    session.push("One\n\n");
    const press = (target: Element) => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, composed: true });
      target.dispatchEvent(event);
      return event;
    };
    expect(press(control).defaultPrevented).toBe(false);
    expect(press(otherElement).defaultPrevented).toBe(false);
    expect(press(document.body).defaultPrevented).toBe(false);
    expect(session.state).toBe("streaming");
    expect(press(editorElement).defaultPrevented).toBe(true);
    expect(session.state).toBe("cancelled");
    expect(element.isConnected).toBe(true);
  });

  test("when the answer ends while Cancel has focus, focus goes back to the editor", async () => {
    const { controller, session, body, cancel } = await setup();
    session.push("One\n\n");
    cancel().focus();
    expect(controller.focusCount).toBe(0);
    session.finish();
    expect(body().hidden).toBe(true);
    expect(controller.focusCount).toBe(1);
  });

  test("when the answer ends and focus is elsewhere, focus is left alone", async () => {
    const { controller, session } = await setup();
    session.push("One\n\n");
    session.finish();
    expect(controller.focusCount).toBe(0);
  });

  test("a Cancel that fails says why and keeps the element", async () => {
    const { controller, body, cancel } = await setup();
    let isBroken = false;
    const refusal = (message: string) => ({ ok: false as const, error: { code: "invalid_operation", message, fix: "Try again." } });
    const failing = Object.create(controller, {
      apply: { value: (transaction: Parameters<typeof controller.apply>[0]) => (isBroken ? refusal("the block is locked") : controller.apply(transaction)) },
      run: { value: () => refusal("no undo") },
    });
    const started = startStreamSession({ controller: failing, schema: controller.schema.spec });
    if (!started.ok) throw new Error(started.error.message);
    const element = body().closest("molat-stream-status") as MolatStreamStatus;
    element.session = started.value;
    started.value.push("One\n\n");
    isBroken = true;
    cancel().click();
    expect(started.value.state).toBe("streaming");
    expect(body().hidden).toBe(false);
    expect(body().textContent).toContain("Couldn't remove it: the block is locked");
  });

  test("a failed stream says so and offers to remove what arrived", async () => {
    const { controller, session, body, cancel } = await setup();
    const original = controller.doc;
    session.push("One\n\n");
    session.push("```\n" + "x\n".repeat(100_000));
    expect(session.state).toBe("failed");
    expect(body().hidden).toBe(false);
    expect(body().textContent).toContain("The answer stopped");
    expect(cancel().textContent).toContain("Remove what arrived");
    cancel().click();
    expect(controller.doc).toEqual(original);
    expect(body().hidden).toBe(true);
  });
});
