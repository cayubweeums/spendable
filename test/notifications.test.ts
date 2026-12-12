import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  DEFAULT_NOTIFY_TEMPLATE,
  deliverNotify,
  notifyIsDue,
  parseNotifyConfig,
  renderNotifyTemplate,
} from "../src/core/notify";

const dir = mkdtempSync(path.join(tmpdir(), "spendable-notify-"));
process.env.SPENDABLE_DB_PATH = path.join(dir, "spendable.db");

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("template chips fill known values and drop unknown ones", () => {
  assert.equal(
    renderNotifyTemplate("Spendable {{spendable_amount}} · Bank {{current_balance}}", {
      spendable_amount: "$12.00",
      current_balance: "$100.00",
    }),
    "Spendable $12.00 · Bank $100.00",
  );
  assert.equal(renderNotifyTemplate("Hi {{missing}}", {}), "Hi ");
  assert.equal(renderNotifyTemplate("{{ spendable_amount }}", { spendable_amount: "$1" }), "$1");
});

test("schedule uses lastSentAt like bank sync", () => {
  const base = parseNotifyConfig(null);
  assert.equal(base.template, DEFAULT_NOTIFY_TEMPLATE);
  assert.equal(notifyIsDue({ ...base, on: false }), false);
  assert.equal(notifyIsDue({ ...base, on: true, lastSentAt: null }), true);
  assert.equal(
    notifyIsDue(
      { ...base, on: true, everyHours: 24, lastSentAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() },
      Date.now(),
    ),
    false,
  );
  assert.equal(
    notifyIsDue(
      { ...base, on: true, everyHours: 1, lastSentAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() },
      Date.now(),
    ),
    true,
  );
});

test("delivery hits ntfy and discord when turned on", async () => {
  const calls: { url: string; body: string }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: String(init?.body ?? "") });
    return new Response("ok", { status: 200 });
  };
  const sent = await deliverNotify(
    {
      ...parseNotifyConfig(null),
      ntfy: { on: true, server: "https://ntfy.example", topic: "spend", token: "tok" },
      discord: { on: true, webhookUrl: "https://discord.example/hook" },
    },
    "hello",
    fetchImpl,
  );
  assert.deepEqual(sent, { ntfy: true, discord: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.url, "https://ntfy.example/spend");
  assert.equal(calls[0]?.body, "hello");
  assert.match(calls[1]?.url ?? "", /discord\.example\/hook/);
  assert.match(calls[1]?.body ?? "", /"content":"hello"/);
});

test("service saves a template and sends through a stub", async () => {
  const service = await import("../src/core/service");
  const store = await import("../src/core/db");
  try {
    service.ready();
    const saved = service.saveNotifyConfig({
      template: "Spendable {{spendable_amount}}",
      ntfy: { on: true, server: "https://ntfy.example", topic: "cash", token: "" },
    });
    assert.equal(saved.template, "Spendable {{spendable_amount}}");
    assert.match(service.previewNotify(), /^Spendable /);

    const calls: string[] = [];
    const result = await service.sendNotify({
      force: true,
      fetchImpl: async (input, init) => {
        calls.push(`${input}::${init?.body}`);
        return new Response("ok", { status: 200 });
      },
    });
    assert.equal(result.sent.ntfy, true);
    assert.equal(result.sent.discord, false);
    assert.equal(calls.length, 1);
    assert.ok(service.getNotifyConfig().lastSentAt);
  } finally {
    store.closeDb();
  }
});
