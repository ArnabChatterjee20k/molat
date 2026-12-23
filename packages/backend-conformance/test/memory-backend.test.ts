import { describeAssetStore, describeCommentStore, describeDocumentStore, describePresenceChannel, describeSuggestionDetailsStore, describeUpdateChannel } from "../src/describe.ts";
import { memorySubjects } from "./subjects.ts";

const reference = memorySubjects();
describeUpdateChannel("memory backend", reference.updates);
describePresenceChannel("memory backend", reference.presence);
describeDocumentStore("memory backend", reference.documents);
describeCommentStore("memory backend", reference.comments);
describeSuggestionDetailsStore("memory backend", reference.suggestions);
describeAssetStore("memory backend", reference.assets);

// The contract allows live delivery to be late, reordered and duplicated; every rule must still hold.
const imperfect = memorySubjects(undefined, { liveDelivery: { maxDelayMs: 15, duplicateRate: 0.3, seed: 7 } });
describeUpdateChannel("memory backend with late, reordered and duplicated live delivery", imperfect.updates, { seed: 7 });
