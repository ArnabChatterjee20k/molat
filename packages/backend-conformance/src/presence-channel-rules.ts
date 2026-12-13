// The PresenceChannel rules from docs/backend/presence-channel.md, as checks.
import { maxPresenceStateBytes, presenceTiming, type PresenceChannel, type PresencePeer, type PresenceState } from "@molat/backend";
import type { Actor } from "@molat/engine";
import { canOpen, type PresenceChannelSubject, type Rule, type RuleContext } from "./subject.ts";
import { eventually, expectBackendError, expectThat, sleep, stays, succeeds } from "./support.ts";

type PresenceRule = Rule<PresenceChannelSubject>;

/** A kit client: its channel and the latest peer list its subscription reported. */
interface Participant {
  readonly actor: Actor;
  readonly channel: PresenceChannel;
  peers: readonly PresencePeer[];
  /** Every list ever reported, to check the local peer never appears. */
  readonly reports: (readonly PresencePeer[])[];
}

let participantCount = 0;

async function join(subject: PresenceChannelSubject, documentId: string, context: RuleContext, role: "editor" | "reader" = "editor"): Promise<Participant> {
  const actor: Actor = { kind: "user", id: `${role === "reader" ? "reader" : "user"}-${++participantCount}` };
  const channel = await succeeds(role === "reader" ? subject.open(documentId, actor, "reader") : subject.open(documentId, actor), "open", context.timeoutMs);
  const participant: Participant = { actor, channel, peers: [], reports: [] };
  channel.subscribe((peers) => {
    participant.peers = peers;
    participant.reports.push(peers);
  });
  return participant;
}

function publish(participant: Participant, state: PresenceState | null, context: RuleContext): Promise<void> {
  return succeeds(participant.channel.publish(state), "publish", context.timeoutMs);
}

function peerOf(watcher: Participant, actor: Actor): PresencePeer | undefined {
  return watcher.peers.find((peer) => peer.actor.id === actor.id);
}

const seesOthers: PresenceRule = {
  id: "sees-others",
  title: "a published state reaches the others, with the publisher's actor, and never the publisher itself",
  async check(subject, context) {
    const documentId = context.documentId();
    const alice = await join(subject, documentId, context);
    const bob = await join(subject, documentId, context);
    await publish(alice, { cursor: 1 }, context);
    await publish(bob, { cursor: 2 }, context);
    await eventually(() => peerOf(bob, alice.actor)?.state.cursor === 1, "bob should see alice's state", context.timeoutMs);
    await eventually(() => peerOf(alice, bob.actor)?.state.cursor === 2, "alice should see bob's state", context.timeoutMs);
    for (const participant of [alice, bob]) {
      const sawItself = participant.reports.some((peers) => peers.some((peer) => peer.actor.id === participant.actor.id));
      expectThat(!sawItself, `${participant.actor.id} was listed among its own peers`);
    }
    const peer = peerOf(bob, alice.actor)!;
    expectThat(typeof peer.peerId === "string" && peer.peerId !== "", "a peer has no peerId");
    expectThat(Number.isFinite(peer.updatedAt), "a peer's updatedAt is not a number");
    alice.channel.close();
    bob.channel.close();
  },
};

const latestWins: PresenceRule = {
  id: "latest-wins",
  title: "of many quick publishes, the latest state is the one the others end with",
  async check(subject, context) {
    const documentId = context.documentId();
    const alice = await join(subject, documentId, context);
    const bob = await join(subject, documentId, context);
    await Promise.all(Array.from({ length: 20 }, (_, i) => publish(alice, { step: i + 1 }, context)));
    await eventually(() => peerOf(bob, alice.actor)?.state.step === 20, "bob should end with alice's latest state", context.timeoutMs);
    await stays(() => peerOf(bob, alice.actor)?.state.step === 20, "an older state replaced alice's latest one", context.settleMs);
    alice.channel.close();
    bob.channel.close();
  },
};

const identity: PresenceRule = {
  id: "identity",
  title: "a peer's actor comes from the backend's check, not from its state, and isVerified says which",
  async check(subject, context) {
    const documentId = context.documentId();
    const alice = await join(subject, documentId, context);
    const bob = await join(subject, documentId, context);
    await publish(alice, { actor: { kind: "agent", id: "someone-else" }, name: "Someone Else", displayName: "Someone Else", cursor: 1 }, context);
    await eventually(() => bob.peers.length > 0, "bob should see a peer", context.timeoutMs);
    expectThat(!bob.peers.some((peer) => peer.actor.id === "someone-else"), "a peer's actor was taken from the state it published");
    const peer = peerOf(bob, alice.actor);
    expectThat(peer !== undefined, "alice's peer doesn't carry alice's actor");
    if (peer.isVerified) {
      expectThat(peer.displayName !== "Someone Else", "a verified peer's displayName was taken from the state it published");
      if (subject.displayNameOf) {
        const name = subject.displayNameOf(alice.actor);
        expectThat(peer.displayName === name, `a verified peer's displayName is ${JSON.stringify(peer.displayName)}, not ${JSON.stringify(name)} from the backend's own record`);
      }
    }
    expectThat(
      peer.isVerified === subject.isIdentityVerified,
      `isVerified is ${peer.isVerified}, but the subject says identities are ${subject.isIdentityVerified ? "" : "not "}verified`,
    );
    alice.channel.close();
    bob.channel.close();
  },
};

const leaves: PresenceRule = {
  id: "leaves",
  title: "publish(null) and close() remove the peer for the others",
  async check(subject, context) {
    const documentId = context.documentId();
    const alice = await join(subject, documentId, context);
    const carol = await join(subject, documentId, context);
    const bob = await join(subject, documentId, context);
    await publish(alice, { here: true }, context);
    await publish(carol, { here: true }, context);
    await eventually(() => peerOf(bob, alice.actor) !== undefined && peerOf(bob, carol.actor) !== undefined, "bob should see alice and carol", context.timeoutMs);
    await publish(alice, null, context);
    await eventually(() => peerOf(bob, alice.actor) === undefined, "publish(null) should remove alice", context.timeoutMs);
    carol.channel.close();
    await eventually(() => peerOf(bob, carol.actor) === undefined, "close() should remove carol", context.timeoutMs);
    alice.channel.close();
    bob.channel.close();
  },
};

const staleDropped: PresenceRule = {
  id: "stale-dropped",
  title: "a peer that disappears without leaving is dropped after staleAfterMs",
  appliesTo: (subject) => subject.drop !== undefined && subject.advanceTime !== undefined,
  async check(subject, context) {
    const documentId = context.documentId();
    const alice = await join(subject, documentId, context);
    const bob = await join(subject, documentId, context);
    await publish(alice, { here: true }, context);
    await eventually(() => peerOf(bob, alice.actor) !== undefined, "bob should see alice", context.timeoutMs);
    subject.drop!(alice.channel);
    for (let elapsed = 0; elapsed < presenceTiming.staleAfterMs + presenceTiming.republishMs; elapsed += 1000) {
      await subject.advanceTime!(1000);
    }
    await eventually(() => peerOf(bob, alice.actor) === undefined, "a dropped peer should be gone once it is stale", context.timeoutMs);
    bob.channel.close();
  },
};

const republishes: PresenceRule = {
  id: "republishes",
  title: "a present peer that publishes nothing new is not dropped",
  appliesTo: (subject) => subject.advanceTime !== undefined,
  async check(subject, context) {
    const documentId = context.documentId();
    const alice = await join(subject, documentId, context);
    const bob = await join(subject, documentId, context);
    await publish(alice, { here: true }, context);
    await eventually(() => peerOf(bob, alice.actor) !== undefined, "bob should see alice", context.timeoutMs);
    for (let elapsed = 0; elapsed < 3 * presenceTiming.staleAfterMs; elapsed += 1000) {
      await subject.advanceTime!(1000);
      await sleep(0);
      expectThat(peerOf(bob, alice.actor) !== undefined, `alice, still present, was dropped after ${elapsed + 1000} ms of quiet`);
    }
    alice.channel.close();
    bob.channel.close();
  },
};

/** A state whose JSON is exactly `bytes` long in UTF-8, padded with `fill` (one or more bytes per character). */
function stateOfBytes(step: number, bytes: number, fill: string): PresenceState {
  const empty = new TextEncoder().encode(JSON.stringify({ step, padding: "" })).byteLength;
  const each = new TextEncoder().encode(fill).byteLength;
  const count = Math.floor((bytes - empty) / each);
  const rest = bytes - empty - count * each;
  return { step, padding: fill.repeat(count) + "x".repeat(rest) };
}

const sizeCapped: PresenceRule = {
  id: "size-capped",
  title: `a state of up to ${maxPresenceStateBytes} bytes of UTF-8 JSON is relayed; a bigger one rejects with too-large and never reaches the others`,
  async check(subject, context) {
    const documentId = context.documentId();
    const alice = await join(subject, documentId, context);
    const bob = await join(subject, documentId, context);
    const atCap = stateOfBytes(1, maxPresenceStateBytes, "x");
    await publish(alice, atCap, context);
    await eventually(() => peerOf(bob, alice.actor)?.state.step === 1, `a state of exactly ${maxPresenceStateBytes} bytes should reach bob`, context.timeoutMs);
    await expectBackendError(
      alice.channel.publish(stateOfBytes(2, maxPresenceStateBytes + 1, "x")),
      "too-large",
      "publishing a state one byte over the cap",
      context.timeoutMs,
    );
    // Under the cap in UTF-16 units (string length), over it in UTF-8 bytes: the cap counts bytes.
    const multiByte = stateOfBytes(3, Math.floor(maxPresenceStateBytes * 1.1), "\u20ac");
    expectThat(JSON.stringify(multiByte).length < maxPresenceStateBytes, "the kit's multi-byte state came out too long");
    await expectBackendError(alice.channel.publish(multiByte), "too-large", "publishing a state over the cap in UTF-8 bytes (but not in characters)", context.timeoutMs);
    await stays(() => (peerOf(bob, alice.actor)?.state.step ?? 1) === 1, "an oversized presence state was relayed", context.settleMs);
    alice.channel.close();
    bob.channel.close();
  },
};

const readersPublish: PresenceRule = {
  id: "readers-publish",
  title: "read access is enough to publish presence",
  appliesTo: (subject) => canOpen(subject, "reader"),
  async check(subject, context) {
    const documentId = context.documentId();
    const reader = await join(subject, documentId, context, "reader");
    const bob = await join(subject, documentId, context);
    await publish(reader, { cursor: 7 }, context);
    await eventually(() => peerOf(bob, reader.actor)?.state.cursor === 7, "bob should see the reader's state", context.timeoutMs);
    reader.channel.close();
    bob.channel.close();
  },
};

/** Every PresenceChannel rule, in the order the docs list them. */
export const presenceChannelRules: readonly PresenceRule[] = [
  seesOthers,
  latestWins,
  identity,
  leaves,
  staleDropped,
  republishes,
  sizeCapped,
  readersPublish,
];
