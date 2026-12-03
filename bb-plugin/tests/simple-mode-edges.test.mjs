// The default flow (one card per news item) in the situations that broke it
// during review: a change of mode with old messages in the chat, a post
// forwarded by hand that already has a card, Telegram refusing a card, the
// pipeline switched off, expiry, and a publication cut short by a stop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startDesk } from "./support/desk.mjs";

const POST_A = "Лаборатория Омикрон выпустила открытую модель для распознавания речи на двадцати языках.";
const POST_B = "Сервис Пи добавил перевод видеозвонков в реальном времени с сохранением голоса собеседника.";

async function withDesk(options, body) {
  const desk = await startDesk(options);
  try {
    await body(desk);
  } finally {
    await desk.stop();
  }
}

const messageById = async (desk, id) => desk.toOwner(await desk.state()).find((m) => m.message_id === id);
const ageStory = (desk, id) => desk.store.db.prepare("UPDATE stories SET updated_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", id);

test("an original sent for review, still waiting for its draft, becomes a card with Принять after the switch", () =>
  withDesk({ editorial: { reviewDrafts: true } }, async (desk) => {
    desk.writer.fail = 1;
    desk.channels.omicron.push({ id: 31, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 31);
    assert.equal(story.status, "candidate", "its draft failed once");
    const reviewCard = await messageById(desk, story.source_message_id);
    assert.deepEqual(desk.buttons(reviewCard), ["❌ Отказать"]);
    desk.setConfig((config) => ({ ...config, editorial: { ...config.editorial, reviewDrafts: false } }));
    await desk.engine.pipelineStep(desk.controller.signal);
    const current = await desk.state();
    assert.equal(await messageById(desk, reviewCard.message_id), undefined, "the review-style original is gone");
    const live = desk.live(current, story.id);
    assert.equal(live.length, 1);
    assert.deepEqual(desk.buttons(live[0]), ["✅ Принять", "❌ Отклонить"]);
    assert.match(live[0].visible, /^Лаборатория Омикрон выпустила/u);
  }));

test("the switch waits while Telegram cannot be reached, and old messages are not forgotten", () =>
  withDesk({ editorial: { reviewDrafts: true } }, async (desk) => {
    desk.writer.fail = 1;
    desk.channels.omicron.push({ id: 32, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 32);
    const reviewCardId = story.source_message_id;
    desk.setConfig((config) => ({ ...config, editorial: { ...config.editorial, reviewDrafts: false } }));
    await desk.fail({ method: "deleteMessages", code: 502, description: "Bad Gateway" });
    await desk.engine.pipelineStep(desk.controller.signal);
    assert.equal(desk.store.getStory(story.id).source_message_id, reviewCardId, "the old card is still tracked");
    assert.equal(desk.live(await desk.state(), story.id).length, 1, "no second card yet");
    desk.engine.deliverNotBefore = 0;
    await desk.engine.pipelineStep(desk.controller.signal);
    const live = desk.live(await desk.state(), story.id);
    assert.equal(live.length, 1);
    assert.deepEqual(desk.buttons(live[0]), ["✅ Принять", "❌ Отклонить"]);
    assert.equal(await messageById(desk, reviewCardId), undefined);
  }));

test("forwarding a post that already has a card replaces that card instead of adding a second one", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 41, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 41);
    const first = story.source_message_id;
    await desk.ownerMessage({ text: POST_A, forward_origin: { type: "channel", chat: { id: -1001, type: "channel", username: "omicron" }, message_id: 41, date: Math.floor(desk.now / 1000) - 300 } });
    await desk.until(async () => desk.store.getStory(story.id).source_message_id > first, "a new card", 10_000);
    const current = await desk.state();
    assert.equal(await messageById(desk, first), undefined, "the earlier card is gone");
    const live = desk.live(current, story.id);
    assert.equal(live.length, 1);
    await desk.press(`r:${story.id}`, live[0].message_id);
    await desk.until(async () => /^❌ Отклонено/u.test((await messageById(desk, live[0].message_id))?.visible ?? ""), "the card is the outcome");
  }));

test("an accepted post forwarded again is not offered a second time", () =>
  withDesk({ schedule: { pipelineEnabled: true } }, async (desk) => {
    desk.channels.omicron.push({ id: 42, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 42);
    await desk.engine.approve(story.id);
    await desk.ownerMessage({ text: POST_A, forward_origin: { type: "channel", chat: { id: -1001, type: "channel", username: "omicron" }, message_id: 42, date: Math.floor(desk.now / 1000) - 300 } });
    const answer = await desk.until(async () => desk.toOwner(await desk.state()).find((m) => /уже принят/u.test(m.visible ?? "")), "the answer", 10_000);
    assert.equal(answer.keyboard, null);
    assert.equal(desk.live(await desk.state(), story.id).length, 0, "the ⏳ card has no buttons and no new card came");
    await desk.drain();
    assert.equal(desk.store.getStory(story.id).status, "published");
    assert.equal(desk.toChannel(await desk.state()).length, 1);
  }));

test("an expired card, forwarded again, gets a new card, and the decision lands on that card", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 43, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 43);
    const first = story.source_message_id;
    ageStory(desk, story.id);
    assert.equal(await desk.engine.expireStaleProposals(), 1);
    assert.equal(desk.store.getStory(story.id).status, "filtered");
    assert.match((await messageById(desk, first)).visible, /^⌛ Не рассмотрено/u);
    await desk.ownerMessage({ text: POST_A, forward_origin: { type: "channel", chat: { id: -1001, type: "channel", username: "omicron" }, message_id: 43, date: Math.floor(desk.now / 1000) - 300 } });
    const card = await desk.until(async () => desk.live(await desk.state(), story.id)[0], "a new card", 10_000);
    await desk.press(`r:${story.id}`, card.message_id);
    await desk.until(async () => /^❌ Отклонено/u.test((await messageById(desk, card.message_id))?.visible ?? ""), "the new card is the outcome");
    assert.match((await messageById(desk, first)).visible, /^⌛ Не рассмотрено/u, "the old line stays as it was");
  }));

test("a card Telegram refuses with its formatting comes plain; a picture it refuses comes as text with the post's preview", () =>
  withDesk({}, async (desk) => {
    await desk.fail({ method: "sendMessage", chatId: "111", description: "Bad Request: can't parse entities: unsupported start tag" });
    desk.channels.pifeed.push({ id: 51, minutesAgo: 5, html: `Студия <b>Сигма</b> показала камеру, которая снимает в темноте без вспышки и подсветки.` });
    await desk.collect();
    const plain = desk.live(await desk.state(), desk.storyOf("pifeed", 51).id)[0];
    assert.ok(plain.text.startsWith("Студия Сигма показала"), "sent again without formatting");
    assert.deepEqual(desk.buttons(plain), ["✅ Принять", "❌ Отклонить"]);

    await desk.fail({ method: "sendPhoto", description: "Bad Request: wrong file identifier/HTTP URL specified" });
    desk.channels.pifeed.push({ id: 52, minutesAgo: 4, photo: "https://cdn.test/p52.jpg", html: POST_B });
    await desk.collect();
    const text = desk.live(await desk.state(), desk.storyOf("pifeed", 52).id)[0];
    assert.equal(text.media, undefined);
    assert.equal(text.preview_url, "https://t.me/pifeed/52", "the post's own preview shows its picture");
    assert.equal(desk.live(await desk.state(), desk.storyOf("pifeed", 52).id).length, 1);
  }));

test("Принять with the pipeline switched off says why and keeps the buttons", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 61, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 61);
    desk.setConfig((config) => ({ ...config, schedule: { ...config.schedule, pipelineEnabled: false } }));
    await desk.press(`ok:${story.id}`, story.source_message_id);
    const alert = await desk.until(async () => (await desk.state()).answers.find((item) => item.alert && /выключены/u.test(item.text ?? "")), "an alert");
    assert.ok(alert);
    assert.equal(desk.store.getStory(story.id).approved, 0);
    assert.deepEqual(desk.buttons(await messageById(desk, story.source_message_id)), ["✅ Принять", "❌ Отклонить"]);
  }));

test("expiry takes an undecided card away, but an accepted story is told what happened instead", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 71, minutesAgo: 5, html: POST_A });
    desk.channels.pifeed.push({ id: 72, minutesAgo: 5, html: POST_B });
    await desk.collect();
    const waiting = desk.storyOf("omicron", 71);
    const accepted = desk.storyOf("pifeed", 72);
    await desk.engine.approve(accepted.id);
    ageStory(desk, waiting.id);
    ageStory(desk, accepted.id);
    assert.equal(await desk.engine.expireStaleProposals(), 1);
    assert.equal(desk.store.getStory(waiting.id).status, "filtered");
    assert.match((await messageById(desk, waiting.source_message_id)).visible, /^⌛ Не рассмотрено/u);
    const after = desk.store.getStory(accepted.id);
    assert.equal(after.status, "candidate");
    assert.equal(after.approved, 0);
    const card = await messageById(desk, accepted.source_message_id);
    assert.match(card.visible, /^⚠️ №\d+: пост не вышел/u);
    assert.deepEqual(desk.buttons(card), ["🔁 Ещё раз", "❌ Отклонить"]);
  }));

test("a publication cut short by a stop is not sent again by itself", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 81, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 81);
    await desk.engine.approve(story.id);
    const stopped = new AbortController();
    stopped.abort();
    await desk.engine.draft(story.id, desk.controller.signal);
    await assert.rejects(desk.engine.completeApproved(story.id, stopped.signal));
    const after = desk.store.getStory(story.id);
    assert.equal(after.status, "proposed");
    assert.equal(after.approved, 0);
    const card = await desk.until(async () => {
      const message = await messageById(desk, story.source_message_id);
      return /публикация прервалась/u.test(message?.visible ?? "") ? message : null;
    }, "the card says so");
    assert.deepEqual(desk.buttons(card), ["🔁 Ещё раз", "❌ Отклонить"]);
    await desk.drain();
    assert.equal(desk.toChannel(await desk.state()).length, 0, "nothing goes to the channel without a new press");
  }));

test("/queue sends the waiting cards again at the bottom of the chat", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 91, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 91);
    const first = story.source_message_id;
    await desk.ownerMessage({ text: "/queue" });
    await desk.until(async () => desk.toOwner(await desk.state()).some((m) => /Ждут решения: 1/u.test(m.visible ?? "")), "the answer");
    await desk.drain();
    assert.equal(await messageById(desk, first), undefined);
    const live = desk.live(await desk.state(), story.id);
    assert.equal(live.length, 1);
    assert.ok(live[0].message_id > first);
  }));

test("a card edit Telegram could not take is made again once it answers, so the card never stays on ⏳", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 101, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 101);
    await desk.engine.approve(story.id);
    // Telegram goes away right when the post is sent to the channel, and the ⚠️ edit fails too.
    await desk.fail({ method: "sendMessage", chatId: "@test_channel", code: 502, description: "Bad Gateway" });
    await desk.fail({ method: "editMessageText", code: 502, description: "Bad Gateway", times: 2 });
    await desk.engine.pipelineStep(desk.controller.signal);
    assert.equal(desk.store.getStory(story.id).approved, 0);
    assert.match((await messageById(desk, story.source_message_id)).visible, /^⏳/u, "the edit did not land, and its replay failed too");
    desk.engine.deliverNotBefore = 0;
    await desk.engine.pipelineStep(desk.controller.signal);
    const card = await messageById(desk, story.source_message_id);
    assert.match(card.visible, /^⚠️ №\d+: не удалось опубликовать: Bad Gateway/u);
    assert.deepEqual(desk.buttons(card), ["🔁 Ещё раз", "❌ Отклонить"]);
    await desk.press(`ok:${story.id}`, card.message_id);
    await desk.until(() => desk.store.getStory(story.id).approved === 1, "accepted again");
    await desk.drain();
    assert.equal(desk.store.getStory(story.id).status, "published");
    assert.match((await messageById(desk, story.source_message_id)).visible, /^✅ Размещено/u);
  }));

test("a story accepted before its card went out gets the card as ⏳, without buttons", () =>
  withDesk({}, async (desk) => {
    desk.writer.fail = 1;
    await desk.fail({ method: "sendMessage", chatId: "111", code: 502, description: "Bad Gateway" });
    desk.channels.omicron.push({ id: 102, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 102);
    assert.equal(story.source_message_id, null, "no card yet");
    await desk.engine.approve(story.id);
    desk.engine.deliverNotBefore = 0;
    desk.engine.pipelinePausedUntil = 0;
    await desk.engine.pipelineStep(desk.controller.signal);
    const card = await messageById(desk, desk.store.getStory(story.id).source_message_id);
    assert.match(card.visible, /^⏳ №\d+: пишу пост/u);
    assert.equal(card.keyboard, null);
  }));

test("/queue keeps a card it could not take away instead of adding a second one", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 103, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 103);
    await desk.fail({ method: "deleteMessages", code: 502, description: "Bad Gateway" });
    await desk.ownerMessage({ text: "/queue" });
    await desk.until(async () => desk.toOwner(await desk.state()).some((m) => /не дал убрать/u.test(m.visible ?? "")), "the answer");
    await desk.drain();
    assert.equal(desk.store.getStory(story.id).source_message_id, story.source_message_id);
    assert.equal(desk.live(await desk.state(), story.id).length, 1);
  }));

test("a switch of mode keeps the message of a story whose post could not be written, with Ещё раз on it", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 104, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 104);
    desk.store.db.prepare("UPDATE stories SET status = 'failed', last_error = 'модель не ответила' WHERE id = ?").run(story.id);
    desk.setConfig((config) => ({ ...config, editorial: { ...config.editorial, reviewDrafts: true } }));
    await desk.engine.pipelineStep(desk.controller.signal);
    const card = await messageById(desk, story.source_message_id);
    assert.ok(card, "the message stays");
    assert.match(card.visible, /^⚠️ №\d+: не удалось написать пост/u);
    assert.deepEqual(desk.buttons(card), ["🔁 Ещё раз", "❌ Отклонить"]);
    // With review on, "Ещё раз" brings the draft back for review; it does not publish.
    assert.match(card.keyboard[0][0].callback_data, /^rs:/u);
  }));

test("a publication left half-done by a hard stop goes back to the owner after half an hour", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 105, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 105);
    await desk.engine.approve(story.id);
    desk.store.db
      .prepare("UPDATE stories SET status = 'publishing', draft_html = '<b>Текст</b>', updated_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 31 * 60_000).toISOString(), story.id);
    await desk.engine.expireStaleProposals();
    const after = desk.store.getStory(story.id);
    assert.equal(after.status, "proposed");
    assert.equal(after.approved, 0);
    const card = await messageById(desk, story.source_message_id);
    assert.match(card.visible, /публикация прервалась/u);
    assert.deepEqual(desk.buttons(card), ["🔁 Ещё раз", "❌ Отклонить"]);
    await desk.drain();
    assert.equal(desk.toChannel(await desk.state()).length, 0);
  }));

test("an older edit replayed while the owner decides does not come back over the decision", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 106, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const story = desk.storyOf("omicron", 106);
    const cardId = story.source_message_id;
    // Accepted from the admin page while Telegram answers 502: the ⏳ edit waits for a replay.
    await desk.fail({ method: "editMessageText", code: 502, description: "Bad Gateway" });
    await desk.engine.approve(story.id);
    desk.engine.pipelinePausedUntil = Date.now() + 3_600_000;
    // The replay's request hangs, then fails; meanwhile the owner presses Отклонить.
    const original = desk.engine.platform.fetch;
    let release;
    const hung = new Promise((resolve) => (release = resolve));
    let hanging = false;
    desk.engine.platform.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/editMessageText") && JSON.parse(init.body).text.startsWith("⏳") && !hanging) {
        hanging = true;
        await hung;
        throw new TypeError("fetch failed");
      }
      return original(input, init);
    };
    const step = desk.engine.pipelineStep(desk.controller.signal);
    await desk.until(() => hanging, "replay in flight");
    await desk.press(`r:${story.id}`, cardId);
    await desk.until(async () => /^❌/u.test((await messageById(desk, cardId))?.visible ?? ""), "❌ landed");
    release();
    await step;
    desk.engine.platform.fetch = original;
    desk.engine.deliverNotBefore = 0;
    await desk.engine.pipelineStep(desk.controller.signal);
    assert.match((await messageById(desk, cardId)).visible, /^❌ Отклонено/u);
  }));

test("a chat that blocked the bot (403) does not hold up the cards of a new owner", () =>
  withDesk({}, async (desk) => {
    desk.channels.omicron.push({ id: 107, minutesAgo: 5, html: POST_A });
    await desk.collect();
    const old = desk.storyOf("omicron", 107);
    desk.setConfig((config) => ({ ...config, telegram: { ...config.telegram, ownerChatId: 222 } }));
    await desk.fail({ method: "editMessageText", chatId: "111", code: 403, description: "Forbidden: bot was blocked by the user", times: 1000 });
    await desk.engine.decide(old.id, "reject");
    desk.channels.omicron.push({ id: 108, minutesAgo: 2, html: POST_B });
    await desk.collect();
    assert.equal(desk.engine.bot.pendingEdits(), 0, "the refused edit is not kept for a replay");
    assert.ok((await desk.state()).messages.some((m) => m.chat_id === "222" && /^Сервис Пи добавил/u.test(m.visible ?? "")), "the new owner gets the card");
  }));
