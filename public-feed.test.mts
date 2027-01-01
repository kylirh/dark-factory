/** Tests use temporary records and an injected local transport. */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { snapshotForWeb } from "./public-feed.mts";
import { database, delivery, uploader } from "./publish.mts";
import { rules } from "./firebase-rules.mts";

const config = {
  url: "https://ab.firebaseio.com",
  uid: "publisher123",
  key: "test-only",
  refresh: "old",
};
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), "public-feed-"));
  try {
    for (const id of ["private-key", "valid-key"]) {
      const dir = join(runsDir, id);
      mkdirSync(dir);
      writeFileSync(
        join(dir, "job.json"),
        JSON.stringify({
          status: "queued",
          goal: "unpublishable",
          issue: "https://github.com/kylirh/dark-war/issues/123",
          source: id === "private-key" ? "/secret" : import.meta.dirname,
          approval: { queued: 100, builder: "auto" },
        }),
      );
      writeFileSync(
        join(dir, "routing.json"),
        JSON.stringify({
          selected: { provider: "claude", model: "secret-model" },
          rationale: "secret",
        }),
      );
      writeFileSync(
        join(dir, "quota.jsonl"),
        JSON.stringify({
          role: "claude",
          checkedAt: 900,
          remaining: { weekly: 42, fiveHour: 12 },
          skip: "secret",
        }),
      );
    }
    writeFileSync(
      join(runsDir, "public-balances.json"),
      JSON.stringify({
        at: 1001,
        values: { claude: { weekly: 60, fiveHour: 53 } },
      }),
    );
    return snapshotForWeb({ runsDir, now: 2000 });
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
}
test("public projection drops unrelated jobs, local strings and arbitrary URLs", () => {
  const f = fixture();
  assert.equal(f.jobs.length, 1);
  assert.equal(f.jobs[0].issue, 0);
  assert.doesNotMatch(
    JSON.stringify(f),
    /private-key|valid-key|unpublishable|secret|https:|\/Users\//,
  );
  assert.equal(f.providers.claude.weekly, 60);
  assert.equal(f.providers.grok.fiveHour, -1);
});
test("publisher restricts host, tokens, redirects, sizes and credential rotation", async () => {
  for (const url of [
    "http://ab.firebaseio.com",
    "https://ab.firebaseio.com.evil.org",
    "https://a@b.firebaseio.com",
    "https://a.firebaseio.com/path",
    "https://a.firebaseio.com?secret",
  ])
    assert.throws(() => database(url));
  assert.equal(
    database("https://example.europe-west1.firebasedatabase.app/"),
    "https://example.europe-west1.firebasedatabase.app",
  );
  let calls = 0,
    saved = "";
  const send: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(init?.redirect, "error");
    if (calls === 1) {
      assert.equal(
        String(url),
        "https://securetoken.googleapis.com/v1/token?key=test-only",
      );
      return Response.json({
        user_id: config.uid,
        id_token: "short",
        refresh_token: "new",
      });
    }
    assert.equal(init?.method, "PUT");
    assert.equal(
      String(url),
      "https://ab.firebaseio.com/factory.json?print=silent&auth=short",
    );
    assert.doesNotMatch(String(init?.body), /short|test-only|publisher123/);
    return new Response(null, { status: 204 });
  };
  const upload = uploader(
    { ...config },
    (c) => {
      saved = c.refresh;
    },
    send,
  );
  const feed = fixture();
  await upload(feed);
  await upload(feed);
  assert.equal(calls, 3);
  assert.equal(saved, "new");
  await assert.rejects(
    upload({ ...feed, jobs: Array(500).fill(feed.jobs[0]) }),
  );
  const wrong = uploader(
    { ...config },
    () => assert.fail(),
    async () => Response.json({ user_id: "unexpected" }),
  );
  await assert.rejects(wrong(feed));
});
test("coalesces unchanged snapshots, retries errors, sends heartbeats and rejects old state", async () => {
  let attempts = 0;
  const send = delivery(async () => {
    if (++attempts === 1) throw Error();
  });
  const f = fixture();
  await assert.rejects(send(f));
  await send(f);
  await send({ ...f, generatedAt: 5000 });
  await send({ ...f, generatedAt: 1000, jobs: [] });
  await send({ ...f, generatedAt: 302000 });
  await send({ ...f, generatedAt: 303000, jobs: [] });
  assert.equal(attempts, 4);
});
test("rules restrict root, publisher, payload and clock", () => {
  assert.throws(() => rules("bad' || true"));
  const r = rules(config.uid).rules;
  assert.equal(r[".read"], false);
  assert.equal(r[".write"], false);
  assert.equal(r.factory[".read"], true);
  assert.match(r.factory[".write"], /auth.uid === 'publisher123'/);
  assert.equal(r.factory.$other[".validate"], false);
  assert.match(
    r.factory.generatedAt[".validate"],
    /newData.val\(\) > data.val/,
  );
});
