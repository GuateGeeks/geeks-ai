import test from "node:test";
import { SessionStore } from "../session-state.ts";

function expect(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(message);
  }
}

function equal(actual: unknown, expected: unknown, message: string) {
  if (actual !== expected) {
    throw new Error(
      `${message}. Expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function createStoreWithTrainer() {
  const store = new SessionStore();
  const setup = store.createOrAttachTrainer("room-a", "trainer-1", "Host", [
    "cat",
    "dog",
    "bird",
  ]);
  equal(setup.ok, true, "trainer setup should succeed");
  return store;
}

test("rejects second active trainer in same session", () => {
  const store = createStoreWithTrainer();
  const result = store.createOrAttachTrainer(
    "room-a",
    "trainer-2",
    "Other host",
    ["cat", "dog", "bird"],
  );
  equal(result.ok, false, "second trainer should be rejected");
  if (!result.ok) {
    expect(
      /active trainer/i.test(result.reason),
      "reason should mention active trainer",
    );
  }
});

test("assigns classes in round robin order", () => {
  const store = createStoreWithTrainer();

  const first = store.joinContributor("room-a", "c-1", "p-1", "A");
  const second = store.joinContributor("room-a", "c-2", "p-2", "B");
  const third = store.joinContributor("room-a", "c-3", "p-3", "C");
  const fourth = store.joinContributor("room-a", "c-4", "p-4", "D");

  equal(first.ok, true, "first contributor should join");
  equal(second.ok, true, "second contributor should join");
  equal(third.ok, true, "third contributor should join");
  equal(fourth.ok, true, "fourth contributor should join");

  if (first.ok && second.ok && third.ok && fourth.ok) {
    equal(first.contributor.classIndex, 0, "first class should be 0");
    equal(second.contributor.classIndex, 1, "second class should be 1");
    equal(third.contributor.classIndex, 2, "third class should be 2");
    equal(fourth.contributor.classIndex, 0, "fourth class should wrap to 0");
  }
});

test("keeps assigned class when contributor reconnects", () => {
  const store = createStoreWithTrainer();

  const joined = store.joinContributor(
    "room-a",
    "c-1",
    "participant-mobile",
    "A",
  );
  equal(joined.ok, true, "contributor should join");
  if (!joined.ok) {
    return;
  }

  store.removeContributor("room-a", "c-1");

  const rejoined = store.joinContributor(
    "room-a",
    "c-2",
    "participant-mobile",
    "A",
  );
  equal(rejoined.ok, true, "contributor should rejoin");
  if (!rejoined.ok) {
    return;
  }

  equal(
    rejoined.contributor.classIndex,
    joined.contributor.classIndex,
    "rejoined user should keep class",
  );
});

test("tracks status transitions and model artifact version", () => {
  const store = createStoreWithTrainer();

  const trainingSession = store.setStatus("room-a", "training");
  expect(!!trainingSession, "training status should be set");
  equal(
    store.getSnapshot("room-a")?.status,
    "training",
    "session should be in training status",
  );

  const saved = store.saveModelArtifacts("room-a", {
    modelTopology: { mock: true },
    weightSpecs: [],
    weightData: Buffer.from("abc"),
    metadata: { labels: ["cat", "dog", "bird"] },
  });

  expect(!!saved, "model should be saved");
  equal(saved?.version, 1, "first model version should be 1");
  equal(
    store.getSnapshot("room-a")?.status,
    "ready",
    "session should become ready",
  );

  const savedAgain = store.saveModelArtifacts("room-a", {
    modelTopology: { mock: true },
    weightSpecs: [],
    weightData: Buffer.from("abcd"),
    metadata: { labels: ["cat", "dog", "bird"] },
  });
  equal(savedAgain?.version, 2, "second model version should be 2");
});

test("records sample counters per class", () => {
  const store = createStoreWithTrainer();
  const contributor = store.joinContributor("room-a", "c-1", "p-1", "A");
  equal(contributor.ok, true, "contributor should join");
  if (!contributor.ok) {
    return;
  }

  const recorded = store.recordAcceptedSample(
    "room-a",
    contributor.contributor.classIndex,
  );
  expect(!!recorded, "sample should be accepted");
  equal(recorded?.classSampleCount, 1, "class sample count should increase");
  equal(recorded?.totalSamples, 1, "total samples should increase");
});

test("allows contributor join when session is ready and trainer disconnected", () => {
  const store = createStoreWithTrainer();

  const saved = store.saveModelArtifacts("room-a", {
    modelTopology: { mock: true },
    weightSpecs: [],
    weightData: Buffer.from("abc"),
    metadata: { labels: ["cat", "dog", "bird"] },
  });
  expect(!!saved, "model should be saved");

  store.detachTrainer("room-a", "trainer-1");

  const joined = store.joinContributor("room-a", "c-ready", "p-ready", "Late");
  equal(joined.ok, true, "late contributor should join ready session");
  equal(
    store.shouldKeepSessionAlive("room-a"),
    true,
    "ready session should stay alive",
  );
});
