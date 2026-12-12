// The PresenceChannel rules from docs/backend/presence-channel.md, as checks.
import { maxPresenceStateBytes, presenceTiming, type PresenceChannel, type PresencePeer } from "@molat/backend";
import type { Actor } from "@molat/engine";
import type { PresenceChannelSubject, Rule, RuleContext } from "./subject.ts";
import { eventually, expectThat, settles, sleep, stays } from "./support.ts";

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

async function join(subject: PresenceChannelSubject, documentId: string, context: RuleContext, name = "user"): Promise<Participant> {
  const actor: Actor = { kind: "user", id: `${name}-${++participantCount}` };
  const channel = await settles(subject.open(documentId, actor), "open", context.timeoutMs);
  const participant: Participant = { actor, channel, peers: [], reports: [] };
  channel.subscribe((peers) => {
    participant.peers = peers;
    participant.reports.push(peers);
  });
  return participant;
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
    alice.channel.publish({ cursor: 1 });
    bob.channel.publish({ cursor: 2 });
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
    for (let i = 1; i <= 20; i++) alice.channel.publish({ step: i });
    await eventually(() => peerOf(bob, alice.actor)?.state.step === 20, "bob should end with alice's latest state", context.timeoutMs);
    await stays(() => peerOf(bob, alice.actor)?.state.step === 20, "an older state replaced alice's latest one", 100);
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
    alice.channel.publish({ actor: { kind: "agent", id: "someone-else" }, cursor: 1 });
    await eventually(() => bob.peers.length > 0, "bob should see a peer", context.timeoutMs);
    expectThat(!bob.peers.some((peer) => peer.actor.id === "someone-else"), "a peer's actor was taken from the state it published");
    const peer = peerOf(bob, alice.actor);
    expectThat(peer !== undefined, "alice's peer doesn't carry alice's actor");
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
    alice.channel.publish({ here: true });
    carol.channel.publish({ here: true });
    await eventually(() => peerOf(bob, alice.actor) !== undefined && peerOf(bob, carol.actor) !== undefined, "bob should see alice and carol", context.timeoutMs);
    alice.channel.publish(null);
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
    alice.channel.publish({ here: true });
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
    alice.channel.publish({ here: true });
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

const sizeCapped: PresenceRule = {
  id: "size-capped",
  title: `a state over ${maxPresenceStateBytes} bytes never reaches the others`,
  async check(subject, context) {
    const documentId = context.documentId();
    const alice = await join(subject, documentId, context);
    const bob = await join(subject, documentId, context);
    alice.channel.publish({ step: 1 });
    await eventually(() => peerOf(bob, alice.actor)?.state.step === 1, "bob should see alice", context.timeoutMs);
    alice.channel.publish({ step: 2, padding: "x".repeat(maxPresenceStateBytes) });
    await stays(() => peerOf(bob, alice.actor)?.state.step !== 2, "an oversized presence state was relayed", 150);
    alice.channel.close();
    bob.channel.close();
  },
};

/** Every PresenceChannel rule, in the order the docs list them. */
export const presenceChannelRules: readonly PresenceRule[] = [seesOthers, latestWins, identity, leaves, staleDropped, republishes, sizeCapped];
