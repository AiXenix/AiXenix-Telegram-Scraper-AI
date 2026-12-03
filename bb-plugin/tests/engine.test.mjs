// End-to-end scenario for the engine with everything outside it faked: channel
// pages, the model, and the Telegram Bot API (a strict local stand-in). It
// walks the whole life of a story: collect, filter, merge repeats, draft,
// propose with buttons, publish, reject, rewrite, manual forward.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { resolveConfig } from "../src/config.ts";
import { Store, migrate } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { startMockTelegram } from "./support/mock-telegram.mjs";

const OWNER = 111;
const CHANNEL = "@test_channel";
const now = Date.now();
const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();

/** Fake channels: handle -> posts. Tests add posts as the scenario goes. */
const channels = {
  alpha: [
    { id: 101, minutesAgo: 50, photo: "https://cdn.test/a101.jpg", html: 'Компания Foo выпустила модель Bar 2 с открытыми весами. Она работает на обычном ноутбуке и пишет код. Подробности в <a href="https://foo.ai/bar2">блоге</a>.' },
    { id: 102, minutesAgo: 45, html: "Биткоин упал ниже шестидесяти тысяч долларов на фоне распродажи акций технологических компаний, сообщают биржи." },
  ],
  beta: [
    { id: 201, minutesAgo: 40, html: 'Foo представила Bar 2: открытые веса, запуск на ноутбуке, генерация кода. <a href="https://foo.ai/bar2">Источник</a>' },
    { id: 202, minutesAgo: 35, video: "https://cdn.test/b202.mp4", html: "Вышел инструмент Baz для совместной работы ИИ-агентов: до шестнадцати агентов проверяют выводы друг друга и вместе правят файлы." },
  ],
  delta: [{ id: 301, minutesAgo: 30, html: "Просто пост в канале дельта про новые видеокарты для обучения нейросетей и их цены." }],
};

function channelPage(handle, posts) {
  const items = posts
    .map(
      (post) => `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="${handle}/${post.id}">
        ${post.photo ? `<a class="tgme_widget_message_photo_wrap" style="background-image:url('${post.photo}')"></a>` : ""}
        ${post.video ? `<a class="tgme_widget_message_video_player"><i class="tgme_widget_message_video_thumb" style="background-image:url('https://cdn.test/thumb.jpg')"></i><video src="${post.video}"></video></a>` : ""}
        ${post.bigVideo ? `<a class="tgme_widget_message_video_player not_supported js-message_video_player"><i class="tgme_widget_message_video_thumb" style="background-image:url('https://cdn.test/thumb.jpg')"></i><div class="message_media_not_supported_label">Media is too big</div></a>` : ""}
        ${post.unsupported ? `<div class="message_media_not_supported_wrap"><div class="message_media_not_supported"><div class="message_media_not_supported_label">Please open Telegram to view this post</div></div></div>` : `<div class="tgme_widget_message_text js-message_text">${post.html}</div>`}
        <span class="tgme_widget_message_views">1.2K</span>
        <a class="tgme_widget_message_date" href="https://t.me/${handle}/${post.id}"><time datetime="${iso(post.minutesAgo)}"></time></a>
      </div></div>`,
    )
    .join("\n");
  return `<html><body><div class="tgme_channel_info"><div class="tgme_channel_info_header_title">Канал ${handle}</div></div>${items}</body></html>`;
}

let mock;
let engine;
let store;
let config;
let controller;
const llmCalls = [];

/** Routes the engine's HTTP: channel pages and media are faked, the Bot API goes to the local stand-in. */
function fakeFetch(input, init) {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
  if (url.hostname === "t.me") {
    const handle = url.pathname.replace(/^\/s\//u, "");
    const posts = channels[handle];
    if (posts === undefined) return Promise.resolve(new Response("", { status: 302, headers: { location: `https://t.me/${handle}` } }));
    const afterId = url.searchParams.get("after");
    const beforeId = url.searchParams.get("before");
    let visible = [...posts].sort((left, right) => left.id - right.id);
    if (afterId !== null) visible = visible.filter((post) => post.id > Number(afterId)).slice(0, 20);
    else if (beforeId !== null) visible = visible.filter((post) => post.id < Number(beforeId)).slice(-20);
    else visible = visible.slice(-20);
    return Promise.resolve(new Response(channelPage(handle, visible), { status: 200 }));
  }
  if (url.hostname === "cdn.test") {
    if (url.pathname.includes("missing")) return Promise.resolve(new Response("gone", { status: 404 }));
    if (url.pathname.includes("hold") && holdMedia !== null) {
      holdMedia.started = true;
      return holdMedia.released.then(() => new Response(new Uint8Array(2048).fill(7), { status: 200, headers: { "content-length": "2048" } }));
    }
    return Promise.resolve(new Response(new Uint8Array(2048).fill(7), { status: 200, headers: { "content-length": "2048" } }));
  }
  return fetch(input, init);
}

/** Lets a test hold the draft of one story until it says so. */
let holdDraft = null;
/** Lets a test hold a media download (a URL with "hold" in it) until it says so. */
let holdMedia = null;

/**
 * A stand-in for the Telegram account. Like the real one, it forwards the post
 * (and the rest of its album) to the bot: the bot gets messages from the owner
 * with a forward origin and file ids, as Telegram delivers them.
 */
const fakeAccount = {
  plan: new Map(),
  forwardedIds: [],
  deleted: [],
  failWith: null,
  async me() {
    return { id: String(OWNER), name: "Owner Account", username: "owner" };
  },
  async forwardPost(channel, msgId, botUsername, beforeForward) {
    if (this.failWith !== null) throw this.failWith;
    assert.equal(botUsername, "newsdesk_test_bot");
    const items = this.plan.get(`${channel}:${msgId}`) ?? [{ id: msgId, kind: "photo" }];
    const origin = (item) => item.repostOf ?? { channel, id: item.id, date: Math.floor(now / 1000) - 600 };
    beforeForward(items.map((item) => ({ sourceId: item.id, originId: origin(item).id, originDate: origin(item).date })));
    const forwardedIds = [];
    for (const item of items) {
      const id = 70_000 + this.forwardedIds.length;
      this.forwardedIds.push(id);
      forwardedIds.push(id);
      const media =
        item.kind === "photo"
          ? { photo: [{ file_id: `acct-photo-small-${item.id}`, width: 90, height: 90 }, { file_id: `acct-photo-${item.id}`, width: 1280, height: 720 }] }
          : item.kind === "video"
            ? { video: { file_id: `acct-video-${item.id}` } }
            : item.kind === "animation"
              ? { animation: { file_id: `acct-gif-${item.id}` }, document: { file_id: `acct-gif-${item.id}` } }
              : item.kind === "rich"
                ? { rich_message: item.rich }
                : { document: { file_id: `acct-doc-${item.id}` } };
      await ownerMessage({
        message_id: id,
        ...(items.length > 1 ? { media_group_id: `album-${msgId}` } : {}),
        forward_origin: { type: "channel", chat: { id: -100900, type: "channel", username: origin(item).channel }, message_id: origin(item).id, date: origin(item).date },
        ...(item.kind === "rich" ? {} : { caption: "Подпись оригинала" }),
        ...media,
      });
    }
    return { sourceIds: items.map((item) => item.id), forwardedIds };
  },
  async deleteForwarded(botUsername, ids) {
    this.deleted.push(...ids);
  },
  async close() {},
};

/** A rule-based stand-in for the model. */
const fakeLlm = {
  async run(request) {
    llmCalls.push(request);
    if (request.task === "черновик" && holdDraft !== null && request.prompt.includes(holdDraft.marker)) await holdDraft.released;
    if (request.task === "отбор") {
      const verdicts = [];
      const seen = new Map();
      for (const match of request.prompt.matchAll(/<post id="(\d+)"[^>]*>\n([\s\S]*?)\n<\/post>(?:\nПохожие сюжеты из памяти для поста \d+:\n((?:- \[S\d+\][^\n]*\n?)+))?/gu)) {
        const id = Number(match[1]);
        const text = match[2];
        const memory = /\[S(\d+)\]/u.exec(match[3] ?? "");
        const topic = /Bar 2/u.test(text) ? "bar2" : /Baz/u.test(text) ? "baz" : `own-${id}`;
        if (/Биткоин/u.test(text)) {
          verdicts.push({ id, verdict: "skip", duplicate_of: null, score: null, title: "Биткоин упал", summary: "Курс упал.", reason: "не по теме" });
        } else if (memory !== null) {
          verdicts.push({ id, verdict: "duplicate", duplicate_of: `S${memory[1]}`, score: null, title: null, summary: null, reason: "тот же сюжет" });
        } else if (seen.has(topic)) {
          verdicts.push({ id, verdict: "duplicate", duplicate_of: `P${seen.get(topic)}`, score: null, title: null, summary: null, reason: "тот же сюжет в списке" });
        } else {
          seen.set(topic, id);
          const weak = /видеокарты/u.test(text);
          verdicts.push({ id, verdict: "new", duplicate_of: null, score: weak ? 40 : 85, title: `Сюжет ${topic}`, summary: text.slice(0, 80), reason: weak ? "на грани темы" : "важная новость" });
        }
      }
      return JSON.stringify(verdicts);
    }
    if (request.task === "черновик") {
      const instruction = /УКАЗАНИЕ РЕДАКТОРА[^\n]*\n([^\n]+)/u.exec(request.prompt)?.[1];
      const another = request.prompt.includes("Редактор попросил другой вариант");
      const subject = /Bar 2/u.test(request.prompt) ? "Bar 2" : /Baz/u.test(request.prompt) ? "Baz" : "материал";
      const lead = instruction ? `По указанию «${instruction}»` : another ? "Другой вариант" : "Первый вариант";
      return JSON.stringify({
        text: `<b>${lead}: ${subject}</b>\n\nКороткий пересказ про ${subject} своими словами. Подробности — <a href="https://foo.ai/bar2">в блоге</a>.`,
        comment: "",
      });
    }
    throw new Error(`unexpected task ${request.task}`);
  },
};

const mockState = async () => (await fetch(`${mock.url}/_test/state`)).json();
const inject = (update) => fetch(`${mock.url}/_test/update`, { method: "POST", body: JSON.stringify(update) });
const ownerMessage = (fields) => inject({ message: { chat: { id: OWNER, type: "private" }, from: { id: OWNER, is_bot: false, first_name: "Owner" }, ...fields } });
/** Presses a button. `data` without a tag gets the tag of the engine under test, as a real button would carry. */
const press = (data, messageId) =>
  inject({ callback_query: { id: `cb-${data}-${Date.now()}`, from: { id: OWNER, is_bot: false, first_name: "Owner" }, data: data.includes("@") ? data : `${data}@${store.getState("instance_tag")}`, message: { message_id: messageId, chat: { id: OWNER, type: "private" }, date: 0 } } });

async function until(check, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Runs pipeline steps until there is nothing left to do. */
async function drain() {
  for (let index = 0; index < 20; index += 1) {
    if (!(await engine.pipelineStep(controller.signal))) return;
  }
  throw new Error("pipeline did not settle");
}

const toOwner = (state) => state.messages.filter((message) => message.chat_id === String(OWNER));
const toChannel = (state) => state.messages.filter((message) => message.chat_id === CHANNEL);
const controlOf = (state, storyId) =>
  [...toOwner(state)].reverse().find((message) => (message.keyboard ?? []).flat().some((button) => (button.callback_data ?? "").startsWith(`p:${storyId}@`)));
const storyByTitle = (title) => store.db.prepare("SELECT * FROM stories WHERE title = ?").get(title);

before(async () => {
  mock = await startMockTelegram();
  const db = new DatabaseSync(":memory:");
  migrate(db);
  store = new Store(db);
  config = resolveConfig({
    telegram: { botToken: "TEST", channel: CHANNEL, apiBase: mock.url },
    sources: ["@alpha", "@beta"],
    schedule: { pollMinutes: 1 },
    // This scenario covers the mode that also judges relevance; the propose-everything mode has its own test file.
    editorial: { proposeAll: false, footer: "@MyChannel", reviewDrafts: true },
  });
  // Starting points before the posts in the fake channels, so the first round collects them.
  store.addSource("alpha", "Канал alpha", 100);
  store.addSource("beta", "Канал beta", 200);
  const configStore = {
    load: async () => config,
    save: async (next) => {
      config = next;
    },
  };
  const platform = { runtime: "standalone", fetch: fakeFetch, log() {}, changed() {} };
  engine = new Engine({ store, platform, configStore, llm: fakeLlm, accountFactory: (current) => (current.account.session === "" ? null : fakeAccount) });
  controller = new AbortController();
  void engine.runBot(controller.signal);
});

after(async () => {
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await mock.close();
});

test("a stranger is refused and the owner pairs with the code", async () => {
  await inject({ message: { chat: { id: 999, type: "private" }, from: { id: 999, is_bot: false, first_name: "X" }, text: "/start 000000" } });
  await until(async () => (await mockState()).messages.some((m) => m.chat_id === "999" && /не привязан/u.test(m.visible)), "refusal to a wrong code");
  assert.equal(config.telegram.ownerChatId, null);

  await ownerMessage({ text: `/start ${engine.pairingCode()}` });
  await until(() => config.telegram.ownerChatId === OWNER, "owner paired");
  await until(async () => toOwner(await mockState()).some((m) => /теперь я работаю с вами/u.test(m.visible)), "pairing confirmation");

  await inject({ message: { chat: { id: 999, type: "private" }, from: { id: 999, is_bot: false, first_name: "X" }, text: "привет" } });
  await until(async () => (await mockState()).messages.some((m) => m.chat_id === "999" && /только со своим владельцем/u.test(m.visible)), "refusal after pairing");
});

test("collecting stores new posts once", async () => {
  const first = await engine.collectOnce(controller.signal);
  assert.deepEqual(first.map((result) => [result.handle, result.stored, result.error]), [["alpha", 2, null], ["beta", 2, null]]);
  const second = await engine.collectOnce(controller.signal);
  assert.deepEqual(second.map((result) => result.stored), [0, 0]);
  assert.equal(store.countNewPosts(), 4);
});

test("triage merges the repeat, drops the off-topic post and queues two stories", async () => {
  await drain();
  const counts = store.countByStatus();
  assert.equal(counts.filtered, 2, "the bitcoin post and the repeat are in the filtered list");
  const repeat = store.db.prepare("SELECT * FROM stories WHERE duplicate_of IS NOT NULL").get();
  assert.match(repeat.reason, /^повтор \(уже в очереди\): №\d+ «Сюжет bar2»/u, "the repeat says what it repeats");
  assert.equal(counts.proposed, 2, "two stories got drafts");
  const bar = storyByTitle("Сюжет bar2");
  assert.deepEqual(store.postsOfStory(bar.id).map((post) => post.source_handle).sort(), ["alpha", "beta"], "both channels point at one story");
  assert.equal(llmCalls.filter((call) => call.task === "отбор").length, 1, "one filter request for the batch");
  assert.equal(llmCalls.filter((call) => call.task === "отбор")[0].model, "gpt-6.1-terra");
  assert.equal(llmCalls.filter((call) => call.task === "черновик")[0].model, "gpt-6.2-sol");
});

test("proposals reach the owner as a preview with media and a message with buttons", async () => {
  const bar = storyByTitle("Сюжет bar2");
  const baz = storyByTitle("Сюжет baz");
  const state = await until(async () => {
    const current = await mockState();
    return controlOf(current, bar.id) && controlOf(current, baz.id) ? current : null;
  }, "both proposals delivered");
  const barControl = controlOf(state, bar.id);
  const barPreview = toOwner(state).find((message) => message.message_id === barControl.reply_to);
  assert.equal(barPreview.media.kind, "photo");
  assert.equal(barPreview.media.source, "upload");
  assert.match(barPreview.visible, /^Первый вариант: Bar 2/u);
  assert.match(barPreview.visible, /@MyChannel$/u, "the signature is the last line");
  assert.match(barControl.visible, /оценка 85/u);
  assert.match(barControl.visible, /Источник: @alpha и ещё 1/u);
  assert.deepEqual(barControl.keyboard.flat().map((button) => button.text), ["✅ Разместить", "❌ Отказать", "🔁 Другой вариант", "✏️ Править"]);
  const bazPreview = toOwner(state).find((message) => message.message_id === controlOf(state, baz.id).reply_to);
  assert.equal(bazPreview.media.kind, "video");

  // The original news came first, the moment the story passed the filter, and the draft answers it.
  const barCard = toOwner(state).find((message) => message.message_id === store.getStory(bar.id).source_message_id);
  assert.ok(barCard, "the original news was sent");
  assert.match(barCard.visible, new RegExp(`^🆕 №${bar.id} · @alpha и ещё 1\nСюжет bar2\n\nКомпания Foo выпустила модель Bar 2`, "u"));
  assert.match(barCard.visible, /✍️ Пост от ИИ пришлю ответом на это сообщение\.$/u);
  assert.equal(barCard.preview_url, "https://t.me/alpha/101", "the preview shows the original post with its picture");
  assert.deepEqual(barCard.keyboard.flat().map((button) => button.text), ["❌ Отказать"]);
  assert.ok(barCard.message_id < barPreview.message_id, "the original comes before the draft");
  assert.equal(barPreview.reply_to, barCard.message_id, "the draft is a reply to the original");
  assert.equal(bazPreview.reply_to, store.getStory(baz.id).source_message_id);
});

test("the Publish button posts to the channel, reusing the uploaded media", async () => {
  const bar = storyByTitle("Сюжет bar2");
  const control = controlOf(await mockState(), bar.id);
  const cardId = store.getStory(bar.id).source_message_id;
  await press(`p:${bar.id}`, control.message_id);
  const state = await until(async () => {
    const current = await mockState();
    return toChannel(current).length === 1 ? current : null;
  }, "post in the channel");
  const published = toChannel(state)[0];
  assert.equal(published.media.source, "file_id", "the preview's file is reused, not uploaded again");
  assert.match(published.visible, /^Первый вариант: Bar 2/u);
  const after = store.getStory(bar.id);
  assert.equal(after.status, "published");
  assert.equal(after.published_url, `https://t.me/test_channel/${published.message_id}`);
  const proposalIds = [cardId, control.reply_to, control.message_id];
  const outcome = await until(async () => {
    const owner = toOwner(await mockState());
    if (owner.some((m) => proposalIds.includes(m.message_id))) return null;
    return owner.find((m) => new RegExp(`^✅ Размещено №${bar.id}: «Первый вариант: Bar 2`, "u").test(m.visible));
  }, "preview and buttons replaced by one outcome line");
  assert.equal(outcome.keyboard, null);
  assert.match(outcome.text, /<a href="https:\/\/t\.me\/test_channel\/\d+">открыть<\/a>/u);
  assert.ok(store.hasOwnPost(published.message_id), "the published post is remembered as ours");
});

test("the Reject button records the decision and then the reason", async () => {
  const baz = storyByTitle("Сюжет baz");
  const control = controlOf(await mockState(), baz.id);
  const proposalIds = [control.reply_to, control.message_id];
  await press(`r:${baz.id}`, control.message_id);
  await until(() => store.getStory(baz.id).status === "rejected", "story rejected");
  const line = await until(async () => {
    const owner = toOwner(await mockState());
    if (owner.some((m) => proposalIds.includes(m.message_id))) return null;
    return owner.find((m) => new RegExp(`^❌ Отклонено №${baz.id}: «`, "u").test(m.visible));
  }, "proposal replaced by one line with reason buttons");
  assert.deepEqual(line.keyboard.flat().map((button) => button.text), ["не по теме", "уже было", "слабая новость", "реклама"]);
  await press(`rr:${baz.id}:2`, line.message_id);
  await until(() => store.getStory(baz.id).decision_reason === "слабая новость", "reason saved");
  const final = await until(async () => {
    const message = toOwner(await mockState()).find((m) => m.message_id === line.message_id);
    return / — слабая новость$/u.test(message.visible) ? message : null;
  }, "the same line now shows the reason");
  assert.equal(final.keyboard, null);
});

test("the same news from other channels is not proposed again after a decision", async () => {
  const proposalsBefore = llmCalls.filter((call) => call.task === "черновик").length;
  channels.alpha.push({ id: 103, minutesAgo: 5, html: 'Ещё раз про Bar 2 от Foo: открытые веса и запуск на ноутбуке, генерация кода. <a href="https://foo.ai/bar2">Блог</a>' });
  channels.beta.push({ id: 203, minutesAgo: 4, html: "Инструмент Baz для совместной работы ИИ-агентов: шестнадцать агентов проверяют выводы друг друга и правят файлы." });
  channels.beta.push({ id: 204, minutesAgo: 3, html: "В продаже появились новые видеокарты для обучения нейросетей, цены выросли на десять процентов." });
  await engine.collectOnce(controller.signal);
  await drain();
  assert.equal(llmCalls.filter((call) => call.task === "черновик").length, proposalsBefore, "no new drafts were written");
  assert.equal(store.postsOfStory(storyByTitle("Сюжет bar2").id).length, 3, "the repeat joined the published story");
  assert.equal(store.postsOfStory(storyByTitle("Сюжет baz").id).length, 2, "the repeat joined the rejected story");
  const weak = store.db.prepare("SELECT * FROM stories WHERE score = 40").get();
  assert.equal(weak.status, "filtered", "a story below the score threshold goes to the filtered list");
});

test("a filtered story can be restored and then gets a draft", async () => {
  const weak = store.db.prepare("SELECT * FROM stories WHERE score = 40").get();
  await engine.decide(weak.id, "restore");
  await drain();
  assert.equal(store.getStory(weak.id).status, "proposed");
  await until(async () => controlOf(await mockState(), weak.id), "restored story proposed to the owner");
  await engine.decide(weak.id, "reject", { reason: "не по теме" });
});

test("a forwarded post is drafted out of turn; Another variant and Edit work", async () => {
  await ownerMessage({
    caption: "Компания Qux показала робота-курьера с нейросетью, который сам строит маршрут по городу и объезжает пробки.",
    photo: [{ file_id: "fwd-small", width: 90, height: 90 }, { file_id: "fwd-big", width: 1280, height: 720 }],
    forward_origin: { type: "channel", chat: { id: -100500, type: "channel", username: "Gamma", title: "Gamma" }, message_id: 77, date: Math.floor(now / 1000) - 600 },
  });
  await until(async () => toOwner(await mockState()).some((m) => /Принял, готовлю пост/u.test(m.visible)), "manual material accepted");
  const story = store.db.prepare("SELECT * FROM stories WHERE manual = 1 AND score = 100 ORDER BY id DESC").get();
  assert.equal(story.status, "candidate");
  assert.equal(story.source_message_id, null, "a forwarded post is not echoed back as the original");
  await drain();
  let state = await until(async () => {
    const current = await mockState();
    return controlOf(current, story.id) ? current : null;
  }, "manual story proposed");
  let control = controlOf(state, story.id);
  let preview = toOwner(state).find((message) => message.message_id === control.reply_to);
  assert.equal(preview.media.fileId, "fwd-big", "the forwarded photo is sent by its file id");
  assert.match(control.visible, /прислано вручную/u);
  assert.match(control.visible, /Источник: @gamma/u);

  // Another variant
  await press(`a:${story.id}`, control.message_id);
  await until(async () => /готовлю другой вариант/u.test(toOwner(await mockState()).find((m) => m.message_id === control.message_id).visible), "old proposal retired");
  await drain();
  state = await until(async () => {
    const current = await mockState();
    const fresh = controlOf(current, story.id);
    return fresh && fresh.message_id !== control.message_id ? current : null;
  }, "second variant proposed");
  control = controlOf(state, story.id);
  preview = toOwner(state).find((message) => message.message_id === control.reply_to);
  assert.match(preview.visible, /^Другой вариант/u);
  assert.match(control.visible, /вариант 2/u);

  // Edit by instruction
  await press(`e:${story.id}`, control.message_id);
  await until(async () => controlKeyboardHas(await mockState(), control.message_id, `ei:${story.id}`), "edit menu shown");
  await press(`ei:${story.id}`, control.message_id);
  await until(async () => toOwner(await mockState()).some((m) => /что изменить в №/u.test(m.visible)), "instruction prompt");
  await ownerMessage({ text: "сделай короче" });
  await until(async () => toOwner(await mockState()).some((m) => /Переписываю №/u.test(m.visible)), "instruction accepted");
  await drain();
  state = await until(async () => {
    const current = await mockState();
    const fresh = controlOf(current, story.id);
    return fresh && fresh.message_id !== control.message_id ? current : null;
  }, "third variant proposed");
  control = controlOf(state, story.id);
  preview = toOwner(state).find((message) => message.message_id === control.reply_to);
  assert.match(preview.visible, /^По указанию «сделай короче»/u);

  // Edit by own text, keeping formatting
  await press(`et:${story.id}`, control.message_id);
  await until(async () => toOwner(await mockState()).some((m) => /новый текст для №/u.test(m.visible)), "own text prompt");
  await ownerMessage({ text: "Мой текст про курьера и ссылка", entities: [{ type: "bold", offset: 0, length: 9 }, { type: "text_link", offset: 24, length: 6, url: "https://qux.example/robot" }] });
  await until(() => store.getStory(story.id).draft_version === 4, "own text saved");
  assert.equal(store.getStory(story.id).draft_html, '<b>Мой текст</b> про курьера и <a href="https://qux.example/robot">ссылка</a>');
  await drain();
  state = await until(async () => {
    const current = await mockState();
    const fresh = controlOf(current, story.id);
    return fresh && fresh.message_id !== control.message_id ? current : null;
  }, "own text proposed");
  control = controlOf(state, story.id);
  await press(`p:${story.id}`, control.message_id);
  await until(() => store.getStory(story.id).status === "published", "manual story published");
  const published = toChannel(await mockState()).at(-1);
  assert.equal(published.visible, "Мой текст про курьера и ссылка");
  assert.equal(published.media.source, "file_id");
});

function controlKeyboardHas(state, messageId, data) {
  const message = toOwner(state).find((candidate) => candidate.message_id === messageId);
  return (message?.keyboard ?? []).flat().some((button) => (button.callback_data ?? "").startsWith(`${data}@`));
}

test("forwarding something already published is recognized", async () => {
  const text = "Компания Foo выпустила модель Bar 2 с открытыми весами. Она работает на обычном ноутбуке и пишет код. Подробности в блоге.";
  const link = { type: "text_link", offset: text.indexOf("блоге"), length: 5, url: "https://foo.ai/bar2" };
  const stories = store.db.prepare("SELECT COUNT(*) AS n FROM stories").get().n;
  // The very message the collector already saw.
  await ownerMessage({ text, entities: [link], forward_origin: { type: "channel", chat: { id: -100501, type: "channel", username: "alpha" }, message_id: 101, date: Math.floor(now / 1000) - 3000 } });
  await until(async () => toOwner(await mockState()).filter((m) => /уже есть на канале/u.test(m.visible)).length === 1, "already published notice for the same message");
  // The same text reposted by a channel we do not follow.
  await ownerMessage({ text, entities: [link], forward_origin: { type: "channel", chat: { id: -100777, type: "channel", username: "reposter" }, message_id: 5, date: Math.floor(now / 1000) - 100 } });
  await until(async () => toOwner(await mockState()).filter((m) => /уже есть на канале/u.test(m.visible)).length === 2, "already published notice for the same text");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM stories").get().n, stories, "no new story was created");
});

test("forwarding a post the filter dropped brings it back to the front of the queue", async () => {
  const dropped = store.db.prepare("SELECT * FROM stories WHERE title = 'Биткоин упал'").get();
  assert.equal(dropped.status, "filtered");
  await ownerMessage({
    text: "Биткоин упал ниже шестидесяти тысяч долларов на фоне распродажи акций технологических компаний, сообщают биржи.",
    forward_origin: { type: "channel", chat: { id: -100501, type: "channel", username: "alpha" }, message_id: 102, date: Math.floor(now / 1000) - 2700 },
  });
  await until(() => store.getStory(dropped.id).status === "candidate", "dropped story requeued");
  assert.equal(store.getStory(dropped.id).manual, 1);
  await drain();
  assert.equal(store.getStory(dropped.id).status, "proposed");
  await engine.decide(dropped.id, "reject", { reason: "не по теме" });
});

test("commands: sources, add, pause, remove, status", async () => {
  await ownerMessage({ text: "/sources" });
  await until(async () => toOwner(await mockState()).some((m) => /Источники \(2\)/u.test(m.visible) && /@alpha/u.test(m.visible)), "sources listed");

  await ownerMessage({ text: "/add https://t.me/delta @nosuchchannel" });
  const reply = await until(async () => toOwner(await mockState()).find((m) => /Добавил: @delta/u.test(m.visible)), "channel added");
  assert.match(reply.visible, /Не получилось:\n@nosuchchannel: Канал @nosuchchannel не найден/u);
  assert.deepEqual(config.sources, ["@alpha", "@beta", "@delta"], "the sources list in the config is updated");
  assert.ok(store.getSourceByHandle("delta"));

  await engine.collectOnce(controller.signal, "delta");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM posts WHERE source_handle = 'delta'").get().n, 0, "a new channel starts from now: its old post is not collected");
  channels.delta.push({ id: 302, minutesAgo: 0, html: "Свежий пост в канале дельта про открытый набор данных для обучения роботов." });
  await engine.collectOnce(controller.signal, "delta");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM posts WHERE source_handle = 'delta' AND state = 'new'").get().n, 1, "the post published after adding is collected");
  await ownerMessage({ text: "/pause @delta" });
  await until(() => store.getSourceByHandle("delta").enabled === 0, "channel paused");
  assert.deepEqual(config.sources.at(-1), { handle: "@delta", enabled: false });

  await ownerMessage({ text: "/remove @delta" });
  await until(() => store.getSourceByHandle("delta") === undefined, "channel removed");
  assert.deepEqual(config.sources, ["@alpha", "@beta"]);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM posts WHERE source_handle = 'delta' AND state = 'new'").get().n, 0, "pending posts of a removed channel are dropped");

  await ownerMessage({ text: "/status" });
  const status = await until(async () => toOwner(await mockState()).find((m) => /^Состояние/u.test(m.visible)), "status shown");
  assert.match(status.visible, /Источников: 2 из 2/u);
  assert.match(status.visible, /Опубликовано: 2, отклонено: 3/u);
});

test("status from a second process shows the running copy's bot state", async () => {
  const other = new Engine({ store, platform: { runtime: "standalone", fetch: fakeFetch, log() {}, changed() {} }, configStore: { load: async () => config, save: async () => {} }, llm: fakeLlm });
  const overview = await other.overview("test");
  assert.equal(overview.bot.state, "ok", "read from the state the running copy saved");
  assert.equal(overview.bot.username, "newsdesk_test_bot");
  assert.ok(!overview.problems.some((problem) => /не запущен/u.test(problem)));
  store.setState("runtime", { ...store.getState("runtime"), at: Date.now() - 10 * 60_000, botState: "bad_token" });
  const stale = await other.overview("test");
  assert.ok(stale.problems.some((problem) => /Сервис сейчас не запущен/u.test(problem)), "an old heartbeat means the service is down");
  assert.ok(stale.problems.some((problem) => /Telegram не принимает токен/u.test(problem)));
});

test("a publication the channel refuses leaves the story waiting and tells the owner why", async () => {
  channels.alpha.push({ id: 105, minutesAgo: 1, html: "Лаборатория Zed открыла набор данных для обучения моделей распознавания речи на редких языках, он доступен всем." });
  await engine.collectOnce(controller.signal);
  await drain();
  const story = store.db.prepare("SELECT * FROM stories WHERE status = 'proposed' ORDER BY id DESC").get();
  const control = await until(async () => controlOf(await mockState(), story.id), "proposal delivered");
  config = { ...config, telegram: { ...config.telegram, channel: "" } };
  await press(`p:${story.id}`, control.message_id);
  await until(async () => toOwner(await mockState()).some((m) => /Не задан канал для публикации/u.test(m.visible)), "owner told about the failure");
  assert.equal(store.getStory(story.id).status, "proposed");
  config = { ...config, telegram: { ...config.telegram, channel: CHANNEL } };
  await press(`p:${story.id}`, control.message_id);
  await until(() => store.getStory(story.id).status === "published", "published on the second try");
});

test("a proposal nobody decided on in time moves to the filtered list", async () => {
  channels.alpha.push({ id: 107, minutesAgo: 1, html: "Университет Wex выложил открытый курс по обучению языковых моделей с подкреплением, лекции и задания доступны бесплатно." });
  await engine.collectOnce(controller.signal);
  await drain();
  const story = store.db.prepare("SELECT * FROM stories WHERE status = 'proposed' ORDER BY id DESC").get();
  const control = await until(async () => controlOf(await mockState(), story.id), "proposal delivered");
  assert.equal(await engine.expireStaleProposals(), 0, "a fresh proposal stays");
  store.db.prepare("UPDATE stories SET updated_at = ? WHERE id = ?").run(new Date(Date.now() - 49 * 3_600_000).toISOString(), story.id);
  assert.equal(await engine.expireStaleProposals(), 1);
  const after = store.getStory(story.id);
  assert.equal(after.status, "filtered");
  assert.match(after.reason, /^не рассмотрено за 48 ч/u);
  const owner = toOwner(await mockState());
  assert.ok(!owner.some((message) => message.message_id === control.message_id || message.message_id === control.reply_to), "the proposal is gone from the chat");
  const line = owner.find((message) => new RegExp(`^⌛ Не рассмотрено за 48 ч, убрано в отсев №${story.id}: «`, "u").test(message.visible));
  assert.ok(line, "one line says what happened");
});

test("a button from another copy of the service is refused and changes nothing", async () => {
  channels.alpha.push({ id: 109, minutesAgo: 1, html: "Компания Vox открыла исходный код синтезатора речи, который клонирует голос по десяти секундам записи и работает офлайн." });
  await engine.collectOnce(controller.signal);
  await drain();
  const story = store.db.prepare("SELECT * FROM stories WHERE status = 'proposed' ORDER BY id DESC").get();
  const control = await until(async () => controlOf(await mockState(), story.id), "proposal delivered");
  const answersBefore = (await mockState()).answers.length;
  await press(`p:${story.id}@ffffff`, control.message_id);
  const answer = await until(async () => (await mockState()).answers[answersBefore], "refusal shown");
  assert.match(answer.text, /другая копия сервиса/u);
  assert.equal(answer.alert, true);
  assert.equal(store.getStory(story.id).status, "proposed");
  // A button from before tags existed still works.
  await inject({ callback_query: { id: "legacy", from: { id: OWNER, is_bot: false, first_name: "Owner" }, data: `r:${story.id}`, message: { message_id: control.message_id, chat: { id: OWNER, type: "private" }, date: 0 } } });
  await until(() => store.getStory(story.id).status === "rejected", "legacy button accepted");
});

test("the status reports a bot that cannot post to the channel", async () => {
  const problems = async () => (await engine.overview("test")).problems.join(" | ");
  assert.doesNotMatch(await problems(), /не может публиковать|не добавлен/u);
  config = { ...config, telegram: { ...config.telegram, channel: "@no_post_right" } };
  await until(async () => /Бот не может публиковать в @no_post_right/u.test(await problems()), "missing post right reported", 8000);
  config = { ...config, telegram: { ...config.telegram, channel: "@not_a_member" } };
  await until(async () => /Бот не добавлен в @not_a_member/u.test(await problems()), "bot outside the channel reported", 8000);
  config = { ...config, telegram: { ...config.telegram, channel: CHANNEL } };
  await until(async () => !/не может публиковать|не добавлен/u.test(await problems()), "problem cleared", 8000);
});

test("media that cannot be downloaded does not block the proposal", async () => {
  channels.beta.push({ id: 206, minutesAgo: 1, photo: "https://cdn.test/missing.jpg", html: "Стартап Yak представил чип для запуска больших языковых моделей на телефоне без подключения к интернету и облаку." });
  await engine.collectOnce(controller.signal);
  await drain();
  const story = store.db.prepare("SELECT * FROM stories WHERE status = 'proposed' ORDER BY id DESC").get();
  const state = await until(async () => {
    const current = await mockState();
    return controlOf(current, story.id) ? current : null;
  }, "proposal delivered without media");
  const control = controlOf(state, story.id);
  const preview = toOwner(state).find((message) => message.message_id === control.reply_to);
  assert.equal(preview.media, undefined, "the preview is text only");
  assert.match(control.visible, /Медиа не приложено/u);
});

test("the original news reaches the owner before the model starts writing", async () => {
  channels.alpha.push({ id: 150, minutesAgo: 6, html: "Музей Quux запустил экскурсии в виртуальной реальности по залам с древними рукописями и старинными картами." });
  await engine.collectOnce(controller.signal);
  const drafts = llmCalls.filter((call) => call.task === "черновик").length;
  await engine.pipelineStep(controller.signal); // the filter only
  const story = store.db.prepare("SELECT * FROM stories ORDER BY id DESC").get();
  assert.equal(story.status, "candidate", JSON.stringify({ title: story.title, reason: story.reason, score: story.score }));
  assert.equal(llmCalls.filter((call) => call.task === "черновик").length, drafts, "no draft yet");
  const card = toOwner(await mockState()).find((message) => message.message_id === store.getStory(story.id).source_message_id);
  assert.match(card.visible, /Музей Quux запустил экскурсии/u);

  // Turned down from the original: no draft is written, the card becomes the outcome line.
  await press(`r:${story.id}`, card.message_id);
  await until(() => store.getStory(story.id).status === "rejected", "rejected from the original");
  await drain();
  assert.equal(llmCalls.filter((call) => call.task === "черновик").length, drafts, "the model was not asked to write it");
  const line = await until(async () => {
    const message = toOwner(await mockState()).find((m) => m.message_id === card.message_id);
    return message !== undefined && new RegExp(`^❌ Отклонено №${story.id}: «`, "u").test(message.visible) ? message : null;
  }, "the original turned into the outcome line");
  assert.deepEqual(line.keyboard.flat().map((button) => button.text), ["не по теме", "уже было", "слабая новость", "реклама"]);
  assert.equal(controlOf(await mockState(), story.id), undefined, "nothing was proposed");
});

test("a story turned down while its draft is being written stays turned down", async () => {
  channels.alpha.push({ id: 151, minutesAgo: 5, html: "Вышел открытый редактор Zeta для совместной правки промптов: история версий и сравнение ответов моделей." });
  await engine.collectOnce(controller.signal);
  await engine.pipelineStep(controller.signal);
  const story = store.db.prepare("SELECT * FROM stories ORDER BY id DESC").get();
  assert.equal(story.status, "candidate");
  let release;
  holdDraft = { marker: "Zeta", released: new Promise((resolve) => (release = resolve)) };
  const drafting = engine.pipelineStep(controller.signal);
  await until(() => llmCalls.some((call) => call.task === "черновик" && call.prompt.includes("Zeta")), "the model is writing");
  await engine.decide(story.id, "reject");
  release();
  await drafting;
  holdDraft = null;
  await drain();
  const after = store.getStory(story.id);
  assert.equal(after.status, "rejected", "the finished draft did not bring it back");
  assert.equal(after.draft_html, null);
  assert.equal(controlOf(await mockState(), story.id), undefined, "nothing was proposed");
  await engine.decide(story.id, "reject").catch(() => undefined);
});

test("there is no daily quota: after a busy day a new story still gets its draft at once", async () => {
  const insert = store.db.prepare(
    `INSERT INTO stories (status, title, summary, tokens, link_keys, draft_html, draft_version, manual, attempts, proposal_chat_id, proposal_message_ids, created_at, updated_at)
     VALUES (?, ?, '', '', '', '<b>x</b>', 1, 0, 0, ?, '[]', ?, ?)`,
  );
  const at = new Date().toISOString();
  for (let index = 0; index < 30; index += 1) insert.run(index % 2 === 0 ? "proposed" : "rejected", `Загруженный день ${index}`, OWNER, at, at);
  channels.alpha.push({ id: 152, minutesAgo: 1, html: "Опубликован открытый датасет Omega с миллионом диалогов для обучения голосовых ассистентов." });
  await engine.collectOnce(controller.signal);
  await drain();
  const story = store.db.prepare("SELECT * FROM stories WHERE title NOT LIKE 'Загруженный день%' ORDER BY id DESC").get();
  assert.equal(story.status, "proposed", "drafted despite 30 proposals in the last day");
  await until(async () => controlOf(await mockState(), story.id), "and sent to the owner");
});

test("turning a story down from the original while its proposal is on the way leaves nothing behind", async () => {
  channels.alpha.push({ id: 153, minutesAgo: 1, photo: "https://cdn.test/hold-153.jpg", html: "Обсерватория Сигма опубликовала снимки кометы в высоком разрешении, архив открыт для астрономов-любителей." });
  await engine.collectOnce(controller.signal);
  await engine.pipelineStep(controller.signal); // filter + original
  const story = store.db.prepare("SELECT * FROM stories ORDER BY id DESC").get();
  const cardId = store.getStory(story.id).source_message_id;
  assert.ok(cardId > 0, "the original was sent");
  let release;
  holdMedia = { started: false, released: new Promise((resolve) => (release = resolve)) };
  const step = engine.pipelineStep(controller.signal); // draft + delivery, stuck on the picture
  await until(() => holdMedia.started, "the proposal is being sent");
  await press(`r:${story.id}`, cardId);
  await until(() => store.getStory(story.id).status === "rejected", "rejected from the original");
  release();
  await step;
  holdMedia = null;
  const state = await until(async () => {
    const current = await mockState();
    const line = toOwner(current).find((m) => m.message_id === cardId);
    return line !== undefined && /^❌ Отклонено/u.test(line.visible) ? current : null;
  }, "the original became the outcome line");
  assert.equal(controlOf(state, story.id), undefined, "no live Publish button under a rejected story");
  assert.equal(toOwner(state).filter((m) => m.reply_to === cardId).length, 0, "the late preview was taken back");
});

test("an original too old to delete loses its button and the outcome line still appears", async () => {
  channels.alpha.push({ id: 154, minutesAgo: 1, html: "Фермерский кооператив Тау запустил доставку сыров дронами по сельским районам области каждое утро." });
  await engine.collectOnce(controller.signal);
  await drain();
  const story = store.db.prepare("SELECT * FROM stories ORDER BY id DESC").get();
  assert.equal(story.status, "proposed", JSON.stringify({ reason: story.reason }));
  const cardId = store.getStory(story.id).source_message_id;
  const control = await until(async () => controlOf(await mockState(), story.id), "proposal delivered");
  await fetch(`${mock.url}/_test/too-old`, { method: "POST", body: JSON.stringify({ ids: [cardId] }) });
  await press(`r:${story.id}`, control.message_id);
  const line = await until(async () => toOwner(await mockState()).find((m) => new RegExp(`^❌ Отклонено №${story.id}: «`, "u").test(m.visible) && m.message_id !== cardId), "outcome line");
  const state = await mockState();
  assert.ok(!toOwner(state).some((m) => m.message_id === control.message_id || m.message_id === control.reply_to), "preview and buttons deleted");
  const card = toOwner(state).find((m) => m.message_id === cardId);
  assert.equal(card.keyboard, null, "the original stays but cannot act any more");
  assert.equal(store.getStory(story.id).source_message_id, null);
  assert.ok(line.keyboard !== null, "the reason buttons are on the outcome line");
});

test("with a Telegram account, a large video and the whole album come from Telegram itself", async () => {
  const manualBefore = store.db.prepare("SELECT COUNT(*) AS n FROM stories WHERE manual = 1").get().n;
  // Without the account the web preview cannot give a large video at all.
  channels.alpha.push({ id: 155, minutesAgo: 2, bigVideo: true, html: "Студия Ро показала трейлер мультфильма про роботов-садовников, премьера весной на стриминге." });
  config = { ...config, account: { apiId: 12345, apiHash: "0".repeat(32), session: "fake-session", media: true } };
  fakeAccount.plan.set("alpha:155", [{ id: 155, kind: "video" }]);
  await engine.collectOnce(controller.signal);
  await drain();
  let story = store.db.prepare("SELECT * FROM stories ORDER BY id DESC").get();
  assert.equal(story.status, "proposed", JSON.stringify({ reason: story.reason, note: story.draft_note }));
  let control = await until(async () => controlOf(await mockState(), story.id), "video proposal delivered");
  let state = await mockState();
  const preview = toOwner(state).find((message) => message.message_id === control.reply_to);
  assert.equal(preview.media.kind, "video");
  assert.equal(preview.media.fileId, "acct-video-155", "the account's file id, whatever its size");
  assert.ok(fakeAccount.deleted.includes(fakeAccount.forwardedIds[0]), "the forwarded copy is deleted again");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM stories WHERE manual = 1").get().n, manualBefore, "the forward was not taken as hand-sent material");

  // An album: every photo and video goes into the draft, not only what the web shows.
  channels.alpha.push({ id: 156, minutesAgo: 1, photo: "https://cdn.test/a156.jpg", html: "Музей Каппа открыл зал с интерактивными макетами старинных паровозов и звуками депо." });
  fakeAccount.plan.set("alpha:156", [{ id: 156, kind: "photo" }, { id: 157, kind: "photo" }, { id: 158, kind: "video" }]);
  await engine.collectOnce(controller.signal);
  await drain();
  story = store.db.prepare("SELECT * FROM stories ORDER BY id DESC").get();
  control = await until(async () => controlOf(await mockState(), story.id), "album proposal delivered");
  state = await mockState();
  const first = toOwner(state).find((message) => message.message_id === control.reply_to);
  const album = toOwner(state).filter((message) => message.group !== undefined && message.group === first.group);
  assert.deepEqual(album.map((message) => message.media.fileId), ["acct-photo-156", "acct-photo-157", "acct-video-158"]);

  // A repost: the bot sees where the post was first published, and still recognises it as this post's media.
  channels.alpha.push({ id: 160, minutesAgo: 1, photo: "https://cdn.test/a160.jpg", html: "Обсерватория Зета сняла полярное сияние над озером в необычном фиолетовом цвете." });
  fakeAccount.plan.set("alpha:160", [{ id: 160, kind: "video", repostOf: { channel: "someone_else", id: 4242, date: Math.floor(now / 1000) - 7200 } }]);
  await engine.collectOnce(controller.signal);
  await drain();
  story = store.db.prepare("SELECT * FROM stories ORDER BY id DESC").get();
  control = await until(async () => controlOf(await mockState(), story.id), "repost proposal delivered");
  state = await mockState();
  assert.equal(toOwner(state).find((message) => message.message_id === control.reply_to).media.fileId, "acct-video-160");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM stories WHERE manual = 1").get().n, manualBefore, "the repost's forward was not taken as hand-sent material");

  // A forward that arrives after the wait ended is not taken as hand-sent material either.
  await ownerMessage({ forward_origin: { type: "channel", chat: { id: -100900, type: "channel", username: "alpha" }, message_id: 160, date: Math.floor(now / 1000) - 600 }, caption: "Опоздавшая пересылка оригинала с видео и подписью длиннее двадцати знаков", video: { file_id: "late" } });
  await new Promise((resolve) => setTimeout(resolve, 600));
  await drain();
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM stories WHERE manual = 1").get().n, manualBefore, "a late forward is swallowed");

  // A login Telegram no longer accepts: media falls back to the web preview, and the status says why.
  const { AccountError } = await import("../src/account.ts");
  fakeAccount.failWith = new AccountError("unauthorized", "вход в аккаунт Telegram больше не действует, войдите заново");
  config = { ...config, account: { ...config.account, session: "fake-session-2" } };
  channels.alpha.push({ id: 161, minutesAgo: 1, photo: "https://cdn.test/a161.jpg", html: "Ботанический сад Эпсилон показал цветение редкой орхидеи, которое бывает раз в пятнадцать лет." });
  await engine.collectOnce(controller.signal);
  await drain();
  story = store.db.prepare("SELECT * FROM stories ORDER BY id DESC").get();
  control = await until(async () => controlOf(await mockState(), story.id), "fallback proposal delivered");
  state = await mockState();
  assert.equal(toOwner(state).find((message) => message.message_id === control.reply_to).media.source, "upload", "the web preview's photo is used");
  assert.ok((await engine.overview("")).problems.some((problem) => /Аккаунт Telegram: вход .* больше не действует/u.test(problem)));
  fakeAccount.failWith = null;
  config = { ...config, account: { apiId: null, apiHash: "", session: "", media: true } };
});

test("a forward whose text did not reach the bot is completed from the post in its channel", async () => {
  // A channel we do not follow; its web preview has the post with text and a picture.
  channels.omegafeed = [{ id: 500, minutesAgo: 30, photo: "https://cdn.test/o500.jpg", html: "Обсерватория Омега открыла онлайн-доступ к архиву снимков комет за двадцать лет наблюдений." }];
  const before = toOwner(await mockState()).length;
  await ownerMessage({
    photo: [{ file_id: "fwd-o500-small", width: 90, height: 90 }, { file_id: "fwd-o500", width: 1280, height: 720 }],
    forward_origin: { type: "channel", chat: { id: -100700, type: "channel", username: "omegafeed" }, message_id: 500, date: Math.floor(now / 1000) - 1800 },
  });
  const accepted = await until(async () => toOwner(await mockState()).slice(before).find((m) => /Принял, готовлю пост №\d+/u.test(m.visible)), "accepted with the channel's text", 10_000);
  const id = Number(/№(\d+)/u.exec(accepted.visible)[1]);
  const post = store.postsOfStory(id)[0];
  assert.match(post.text, /архиву снимков комет/u);
  assert.equal(JSON.parse(post.media_json)[0].fileId, "fwd-o500", "the forwarded picture is kept");
  assert.equal(post.msg_id, 500);
  await engine.decide(id, "reject", { reason: "не по теме" });
});

test("a picture and its text forwarded as two messages become one post", async () => {
  const before = toOwner(await mockState()).length;
  const origin = (messageId) => ({ type: "channel", chat: { id: -100701, type: "channel", username: "sigmafeed" }, message_id: messageId, date: Math.floor(now / 1000) - 900 });
  await ownerMessage({ text: "Лаборатория Сигма показала прототип солнечной батареи, которая работает в пасмурную погоду.", forward_origin: origin(610) });
  await ownerMessage({ photo: [{ file_id: "fwd-s611", width: 1280, height: 720 }], forward_origin: origin(611) });
  const accepted = await until(async () => toOwner(await mockState()).slice(before).find((m) => /Принял, готовлю пост №\d+/u.test(m.visible)), "one post accepted", 10_000);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const replies = toOwner(await mockState()).slice(before).filter((m) => /Принял|почти нет текста|нет текста/u.test(m.visible));
  assert.equal(replies.length, 1, "one answer for the pair, no 'no text'");
  const id = Number(/№(\d+)/u.exec(accepted.visible)[1]);
  const post = store.postsOfStory(id)[0];
  assert.match(post.text, /солнечной батареи/u);
  assert.deepEqual(JSON.parse(post.media_json).map((item) => item.fileId), ["fwd-s611"]);
  await engine.decide(id, "reject", { reason: "не по теме" });
});

test("an album that arrives item by item is taken as one post", async () => {
  const before = toOwner(await mockState()).length;
  const origin = (messageId) => ({ type: "channel", chat: { id: -100702, type: "channel", username: "taufeed" }, message_id: messageId, date: Math.floor(now / 1000) - 600 });
  await ownerMessage({ media_group_id: "tau-album", photo: [{ file_id: "fwd-t1", width: 1280, height: 720 }], forward_origin: origin(701) });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await ownerMessage({ media_group_id: "tau-album", video: { file_id: "fwd-t2" }, caption: "Студия Тау выпустила короткометражку, полностью нарисованную нейросетью по раскадровкам режиссёра.", forward_origin: origin(702) });
  const accepted = await until(async () => toOwner(await mockState()).slice(before).find((m) => /Принял, готовлю пост №\d+/u.test(m.visible)), "album accepted", 10_000);
  const id = Number(/№(\d+)/u.exec(accepted.visible)[1]);
  assert.deepEqual(JSON.parse(store.postsOfStory(id)[0].media_json).map((item) => item.fileId), ["fwd-t1", "fwd-t2"]);
  assert.equal(toOwner(await mockState()).slice(before).filter((m) => /нет текста/u.test(m.visible)).length, 0);
  await engine.decide(id, "reject", { reason: "не по теме" });
});

test("a forward with no text anywhere is refused with the reason, and the log says what came", async () => {
  const before = toOwner(await mockState()).length;
  await ownerMessage({ photo: [{ file_id: "fwd-x", width: 1280, height: 720 }], forward_origin: { type: "hidden_user", sender_user_name: "Someone", date: Math.floor(now / 1000) - 60 } });
  await until(async () => toOwner(await mockState()).slice(before).find((m) => /почти нет текста/u.test(m.visible)), "refusal", 10_000);
  const event = store.db.prepare("SELECT message FROM events WHERE kind = 'manual' AND message LIKE 'Пересланное не принято%' ORDER BY id DESC").get();
  assert.match(event.message, /hidden_user: текст 0, подпись 0, photo/u);
});

test("a forwarded post without text never borrows a neighbour's text", async () => {
  channels.kappafeed = [
    { id: 800, minutesAgo: 20, html: "Совсем другая новость про запуск спутника связи на орбиту, подробности у агентства." },
    { id: 801, minutesAgo: 19, photo: "https://cdn.test/k801.jpg", html: "" },
  ];
  const before = toOwner(await mockState()).length;
  await ownerMessage({ photo: [{ file_id: "fwd-k801", width: 1280, height: 720 }], forward_origin: { type: "channel", chat: { id: -100703, type: "channel", username: "kappafeed" }, message_id: 801, date: Math.floor(now / 1000) - 1140 } });
  const refusal = await until(async () => toOwner(await mockState()).slice(before).find((m) => /нет текста/u.test(m.visible)), "refused", 10_000);
  assert.match(refusal.visible, /в самом посте @kappafeed его нет/u);
  assert.equal(toOwner(await mockState()).slice(before).filter((m) => /Принял/u.test(m.visible)).length, 0);
});

test("the rest of an album that arrives late joins the post quietly", async () => {
  const before = toOwner(await mockState()).length;
  const origin = (messageId) => ({ type: "channel", chat: { id: -100704, type: "channel", username: "lambdafeed" }, message_id: messageId, date: Math.floor(now / 1000) - 300 });
  await ownerMessage({ media_group_id: "lambda-album", photo: [{ file_id: "fwd-l1", width: 1280, height: 720 }], caption: "Студия Лямбда показала трейлер игры про исследование океана на далёкой планете.", forward_origin: origin(901) });
  const accepted = await until(async () => toOwner(await mockState()).slice(before).find((m) => /Принял, готовлю пост №\d+/u.test(m.visible)), "first part accepted", 12_000);
  const id = Number(/№(\d+)/u.exec(accepted.visible)[1]);
  await ownerMessage({ media_group_id: "lambda-album", photo: [{ file_id: "fwd-l2", width: 1280, height: 720 }], forward_origin: origin(902) });
  await until(() => JSON.parse(store.postsOfStory(id)[0].media_json).length === 2, "late item joined", 12_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const replies = toOwner(await mockState()).slice(before).filter((m) => /Принял|нет текста|ждёт решения/u.test(m.visible));
  assert.equal(replies.length, 1, "no second answer for the late part");
  await engine.decide(id, "reject", { reason: "не по теме" });
});

test("a hand-forwarded rich formatted post is taken with its text, links and media", async () => {
  const before = toOwner(await mockState()).length;
  await ownerMessage({ rich_message: {
  blocks: [
    { type: "paragraph", text: [{ type: "bold", text: "Сайты для вдохновения дизайнера" }, ": подборка."] },
    { type: "photo", photo: [{ file_id: "rich-photo-small" }, { file_id: "rich-photo" }], caption: { text: "Обложка подборки" } },
    { type: "list", items: [
      { label: "1.", blocks: [{ type: "paragraph", text: [{ type: "url", text: "https://on.design", url: "https://on.design" }, " — сообщество дизайнеров."] }] },
      { label: "2.", blocks: [{ type: "paragraph", text: [{ type: "url", text: "Mobbin", url: "https://mobbin.com" }, " — экраны реальных приложений."] }] },
    ] },
    { type: "video", video: { file_id: "rich-video" } },
    { type: "paragraph", text: ["Сохраняйте в закладки ", { type: "custom_emoji", custom_emoji_id: "1", alternative_text: "🔖" }] },
  ],
}, forward_origin: { type: "channel", chat: { id: -100705, type: "channel", username: "vibe_example" }, message_id: 4524, date: Math.floor(now / 1000) - 120 } });
  const accepted = await until(async () => toOwner(await mockState()).slice(before).find((m) => /Принял, готовлю пост №\d+/u.test(m.visible)), "rich post accepted", 10_000);
  const id = Number(/№(\d+)/u.exec(accepted.visible)[1]);
  const post = store.postsOfStory(id)[0];
  assert.match(post.text, /Mobbin \(https:\/\/mobbin\.com\)/u);
  assert.deepEqual(JSON.parse(post.links_json), ["https://on.design", "https://mobbin.com"]);
  assert.deepEqual(JSON.parse(post.media_json).map((item) => item.fileId), ["rich-photo", "rich-video"]);
  await engine.decide(id, "reject", { reason: "не по теме" });
});

test("a rich formatted post in a source channel is read through the account before the filter", async () => {
  config = { ...config, account: { apiId: 12345, apiHash: "0".repeat(32), session: "fake-session-rich", media: true } };
  channels.alpha.push({ id: 170, minutesAgo: 1, unsupported: true, html: "" });
  fakeAccount.plan.set("alpha:170", [{ id: 170, kind: "rich", rich: {
  blocks: [
    { type: "paragraph", text: [{ type: "bold", text: "Пекарня Ромашка испекла рекордный багет" }, " длиной сорок метров."] },
    { type: "photo", photo: [{ file_id: "rich2-photo-small" }, { file_id: "rich2-photo" }], caption: { text: "Обложка подборки" } },
    { type: "list", items: [
      { label: "1.", blocks: [{ type: "paragraph", text: [{ type: "url", text: "https://bakery.example/record", url: "https://bakery.example/record" }, " — фото рекорда."] }] },
      { label: "2.", blocks: [{ type: "paragraph", text: [{ type: "url", text: "Меню пекарни", url: "https://bakery.example/menu" }, " — список хлеба."] }] },
    ] },
    { type: "video", video: { file_id: "rich2-video" } },
    { type: "paragraph", text: ["Дегустация бесплатная ", { type: "custom_emoji", custom_emoji_id: "1", alternative_text: "🔖" }] },
  ],
} }]);
  await engine.collectOnce(controller.signal);
  await drain();
  const post = store.db.prepare("SELECT * FROM posts WHERE source_handle = 'alpha' AND msg_id = 170").get();
  assert.match(post.text, /Пекарня Ромашка испекла рекордный багет/u, "the text came from Telegram");
  assert.deepEqual(JSON.parse(post.media_json).map((item) => item.fileId), ["rich2-photo", "rich2-video"]);
  assert.notEqual(post.state, "skipped");
  const story = store.getStory(post.story_id);
  assert.equal(story.status, "proposed", JSON.stringify({ reason: story.reason, duplicate_of: story.duplicate_of }));
  config = { ...config, account: { apiId: null, apiHash: "", session: "", media: true } };
});

test("the bot's own message sent back to it is not taken as new material", async () => {
  const before = toOwner(await mockState()).length;
  const stories = store.db.prepare("SELECT COUNT(*) AS n FROM stories").get().n;
  await ownerMessage({ text: "🆕 №814 · @vibe_example\nОпубликована подборка ресурсов для дизайна с помощью ИИ и длинный текст", forward_origin: { type: "user", sender_user: { id: 4242, is_bot: true, first_name: "Newsdesk Test" }, date: Math.floor(now / 1000) - 30 } });
  await until(async () => toOwner(await mockState()).slice(before).find((m) => /моё собственное сообщение/u.test(m.visible)), "explained");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM stories").get().n, stories, "no story was made");
});

test("a rich post waits through a passing account failure while ordinary posts go on", async () => {
  const { AccountError } = await import("../src/account.ts");
  config = { ...config, account: { apiId: 12345, apiHash: "0".repeat(32), session: "fake-session-wait", media: true } };
  channels.alpha.push({ id: 180, minutesAgo: 2, unsupported: true, html: "" });
  channels.alpha.push({ id: 181, minutesAgo: 1, html: "Зоопарк Тета показал детёнышей снежного барса, родившихся этой весной в вольере." });
  fakeAccount.plan.set("alpha:180", [{ id: 180, kind: "rich", rich: { blocks: [{ type: "paragraph", text: "Фабрика Йота запустила линию по переработке старых батареек в новые аккумуляторы." }] } }]);
  fakeAccount.failWith = new AccountError("failed", "Telegram не ответил за 60 с (пересылка поста)");
  await engine.collectOnce(controller.signal);
  await drain();
  let rich = store.db.prepare("SELECT * FROM posts WHERE source_handle = 'alpha' AND msg_id = 180").get();
  const plain = store.db.prepare("SELECT * FROM posts WHERE source_handle = 'alpha' AND msg_id = 181").get();
  assert.equal(rich.state, "new", "the rich post waits for another try");
  assert.notEqual(plain.state, "new", "the ordinary post was filtered meanwhile");
  assert.equal(engine.telegramAttempts.get(rich.id), 1, "one try, then a pause before the next");
  fakeAccount.failWith = null;
  engine.telegramRetryAt.clear(); // the minute's pause, skipped in the test
  await drain();
  rich = store.db.prepare("SELECT * FROM posts WHERE source_handle = 'alpha' AND msg_id = 180").get();
  assert.match(rich.text, /Фабрика Йота/u);
  assert.deepEqual(JSON.parse(rich.media_json), [], "the placeholder is gone once the text is read");
  config = { ...config, account: { apiId: null, apiHash: "", session: "", media: true } };
});

test("hand-forwarding a rich post the collector stored empty gives the story its text", async () => {
  channels.alpha.push({ id: 190, minutesAgo: 1, unsupported: true, html: "" });
  await engine.collectOnce(controller.signal);
  await drain(); // no account: skipped with the reason
  const stored = store.db.prepare("SELECT * FROM posts WHERE source_handle = 'alpha' AND msg_id = 190").get();
  assert.equal(stored.state, "skipped");
  assert.match(stored.skip_reason, /новом формате Telegram/u);
  const before = toOwner(await mockState()).length;
  await ownerMessage({ rich_message: { blocks: [{ type: "paragraph", text: "Театр Каппа покажет спектакль с голографическими декорациями уже этой зимой." }] }, forward_origin: { type: "channel", chat: { id: -100501, type: "channel", username: "alpha" }, message_id: 190, date: Math.floor(now / 1000) - 60 } });
  const accepted = await until(async () => toOwner(await mockState()).slice(before).find((m) => /Принял, готовлю пост №\d+/u.test(m.visible)), "accepted", 10_000);
  const id = Number(/№(\d+)/u.exec(accepted.visible)[1]);
  assert.match(store.postsOfStory(id)[0].text, /голографическими декорациями/u);
  await engine.decide(id, "reject", { reason: "не по теме" });
});

