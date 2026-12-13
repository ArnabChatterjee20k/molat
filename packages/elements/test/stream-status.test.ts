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
  return { controller, session, body, pending, cancel };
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
    cancel().click();
    expect(controller.doc).toEqual(original);
    expect(session.state).toBe("cancelled");
    expect(body().hidden).toBe(true);
    expect(controller.focusCount).toBe(1);
  });

  test("Escape cancels while streaming, and only then", async () => {
    const { controller, session } = await setup();
    const original = controller.doc;
    session.push("One\n\n");
    const press = () => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return event;
    };
    const first = press();
    expect(first.defaultPrevented).toBe(true);
    expect(controller.doc).toEqual(original);
    const second = press();
    expect(second.defaultPrevented).toBe(false);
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
