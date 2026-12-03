// A whole news desk for tests: fake source channels (their t.me/s pages), a
// strict fake Bot API, a scripted model and a real engine on an in-memory
// database. Used by the tests of the default flow (one card per news item).
import { DatabaseSync } from "node:sqlite";
import { resolveConfig } from "../../src/config.ts";
import { Store, migrate } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { startMockTelegram } from "./mock-telegram.mjs";

export const OWNER = 111;
export const CHANNEL = "@test_channel";

export async function startDesk({ handles = ["omicron", "pifeed"], editorial = {}, schedule = {} } = {}) {
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const channels = Object.fromEntries(handles.map((handle) => [handle, []]));

  const channelPage = (handle, posts) => {
    const items = posts
      .map(
        (post) => `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="${handle}/${post.id}">
        ${post.photo ? `<a class="tgme_widget_message_photo_wrap" style="background-image:url('${post.photo}')"></a>` : ""}
        <div class="tgme_widget_message_text js-message_text">${post.html}</div>
        <a class="tgme_widget_message_date" href="https://t.me/${handle}/${post.id}"><time datetime="${iso(post.minutesAgo)}"></time></a>
      </div></div>`,
      )
      .join("\n");
    return `<html><body><div class="tgme_channel_info"><div class="tgme_channel_info_header_title">Канал ${handle}</div></div>${items}</body></html>`;
  };

  const fakeFetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : (input.url ?? String(input)));
    if (url.hostname === "t.me") {
      const handle = url.pathname.replace(/^\/s\//u, "");
      const posts = channels[handle];
      if (posts === undefined) return Promise.resolve(new Response("", { status: 302, headers: { location: `https://t.me/${handle}` } }));
      const afterId = url.searchParams.get("after");
      const beforeId = url.searchParams.get("before");
      let visible = [...posts].sort((left, right) => left.id - right.id);
      if (afterId !== null) visible = visible.filter((post) => post.id > Number(afterId));
      else if (beforeId !== null) visible = visible.filter((post) => post.id < Number(beforeId));
      return Promise.resolve(new Response(channelPage(handle, visible.slice(-20)), { status: 200 }));
    }
    if (url.hostname === "cdn.test") return Promise.resolve(new Response(new Uint8Array(2048).fill(7), { status: 200 }));
    return fetch(input, init);
  };

  const calls = [];
  const writer = { fail: 0 };
  const llm = {
    async run(request) {
      calls.push(request.task);
      if (request.task === "отбор") {
        const verdicts = [...request.prompt.matchAll(/<post id="(\d+)"/gu)].map((match) => ({
          id: Number(match[1]),
          verdict: "new",
          duplicate_of: null,
          score: 80,
          title: `Сюжет ${match[1]}`,
          summary: "кратко",
          reason: "новое",
        }));
        return JSON.stringify(verdicts);
      }
      if (request.task === "черновик") {
        if (writer.fail > 0) {
          writer.fail -= 1;
          throw new Error("модель не ответила");
        }
        return JSON.stringify({ text: "<b>Переписано в стиле канала</b>\n\nКороткий пересказ новости своими словами.", comment: "" });
      }
      throw new Error(`unexpected task ${request.task}`);
    },
  };

  const mock = await startMockTelegram();
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const store = new Store(db);
  let config = resolveConfig({
    telegram: { botToken: "TEST", channel: CHANNEL, apiBase: mock.url, ownerChatId: OWNER },
    sources: handles.map((handle) => `@${handle}`),
    editorial: { footer: "@MyChannel", ...editorial },
    schedule,
  });
  for (const handle of handles) store.addSource(handle, `Канал ${handle}`, 10);
  const engine = new Engine({
    store,
    platform: { runtime: "standalone", fetch: fakeFetch, log() {}, changed() {} },
    configStore: { load: async () => config, save: async (next) => { config = next; } },
    llm,
  });
  const controller = new AbortController();
  void engine.runBot(controller.signal);

  const state = async () => (await fetch(`${mock.url}/_test/state`)).json();
  const control = (path, body) => fetch(`${mock.url}/_test/${path}`, { method: "POST", body: JSON.stringify(body) });
  async function until(check, label, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  await until(async () => (await state()).calls?.some((call) => call.method === "getUpdates"), "bot polling");

  const desk = {
    mock,
    store,
    engine,
    channels,
    calls,
    writer,
    controller,
    now,
    get config() {
      return config;
    },
    setConfig(change) {
      config = change(config);
    },
    state,
    until,
    fail: (failure) => control("fail", failure),
    tooOld: (ids) => control("too-old", { ids }),
    inject: (update) => control("update", update),
    ownerMessage: (fields) => control("update", { message: { chat: { id: OWNER, type: "private" }, from: { id: OWNER, is_bot: false, first_name: "Owner" }, ...fields } }),
    press: (data, messageId) =>
      control("update", {
        callback_query: {
          id: `cb-${data}-${Math.random()}`,
          from: { id: OWNER, is_bot: false, first_name: "Owner" },
          data: `${data}@${store.getState("instance_tag")}`,
          message: { message_id: messageId, chat: { id: OWNER, type: "private" }, date: 0 },
        },
      }),
    toOwner: (current) => current.messages.filter((message) => message.chat_id === String(OWNER)),
    toChannel: (current) => current.messages.filter((message) => message.chat_id === CHANNEL),
    buttons: (message) => (message?.keyboard ?? []).flat().map((button) => button.text),
    /** Messages in the owner's chat whose buttons act on this story. */
    live: (current, storyId) =>
      current.messages.filter((m) => m.chat_id === String(OWNER) && (m.keyboard ?? []).flat().some((button) => (button.callback_data ?? "").includes(`:${storyId}@`))),
    async drain() {
      for (let index = 0; index < 20; index += 1) if (!(await engine.pipelineStep(controller.signal))) return;
    },
    storyOf: (handle, msgId) =>
      store.db.prepare("SELECT s.* FROM stories s JOIN posts p ON p.story_id = s.id WHERE p.source_handle = ? AND p.msg_id = ?").get(handle, msgId),
    async collect() {
      await engine.collectOnce(controller.signal);
      await desk.drain();
    },
    async stop() {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await mock.close();
    },
  };
  return desk;
}
