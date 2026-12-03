// The default mode: the owner sees each source post as it is, with Принять and
// Отклонить in that one message. Принять writes the post in the channel's
// style and publishes it; the same message then shows the outcome. Nothing is
// written by the model before the owner accepts.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startDesk } from "./support/desk.mjs";

let desk;

before(async () => {
  desk = await startDesk();
});

after(() => desk.stop());

test("a post with a picture comes as that picture with its own text and two buttons, and nothing is written yet", async () => {
  desk.channels.omicron.push({ id: 11, minutesAgo: 5, photo: "https://cdn.test/o11.jpg", html: 'Компания <b>Омикрон</b> открыла код агента для браузера. <a href="https://omicron.example/agent">Подробнее</a>' });
  await desk.collect();
  const story = desk.storyOf("omicron", 11);
  assert.equal(story.status, "candidate");
  assert.equal(desk.calls.filter((task) => task === "черновик").length, 0, "no draft before the owner decides");
  const owned = desk.toOwner(await desk.state());
  assert.equal(owned.length, 1, "one message for the news");
  const card = owned[0];
  assert.equal(card.media.kind, "photo");
  assert.equal(card.media.source, "upload", "the picture is uploaded, not left for Telegram to fetch");
  assert.match(card.caption, /^Компания <b>Омикрон<\/b> открыла код агента для браузера\. <a href="https:\/\/omicron\.example\/agent">Подробнее<\/a>\n\n<a href="https:\/\/t\.me\/omicron\/11">@omicron<\/a> · №\d+$/u);
  assert.deepEqual(desk.buttons(card), ["✅ Принять", "❌ Отклонить"]);
});

test("Принять writes the post, publishes it, and the same message shows the outcome", async () => {
  const story = desk.storyOf("omicron", 11);
  const card = desk.toOwner(await desk.state())[0];
  await desk.press(`ok:${story.id}`, card.message_id);
  await desk.until(() => desk.store.getStory(story.id).approved === 1, "accepted");
  const working = await desk.until(async () => {
    const message = desk.toOwner(await desk.state()).find((m) => m.message_id === card.message_id);
    return /^⏳ №\d+: пишу пост/u.test(message?.visible ?? "") ? message : null;
  }, "the card says it is working");
  assert.equal(working.keyboard, null);
  await desk.drain();
  const current = await desk.state();
  assert.equal(desk.toChannel(current).length, 1);
  assert.match(desk.toChannel(current)[0].visible, /^Переписано в стиле канала/u);
  assert.equal(desk.store.getStory(story.id).status, "published");
  const outcome = desk.toOwner(current).find((m) => m.message_id === card.message_id);
  assert.match(outcome.visible, new RegExp(`^✅ Размещено №${story.id}: «Переписано в стиле канала`, "u"));
  assert.equal(desk.toOwner(current).length, 1, "still one message for the news");
});

test("Отклонить turns the same message into the outcome; a text post comes as text, without a preview of its own source link", async () => {
  desk.channels.pifeed.push({ id: 21, minutesAgo: 4, html: "Сервис Пи научился переводить подкасты на шесть языков с сохранением голоса ведущего и интонаций." });
  await desk.collect();
  const story = desk.storyOf("pifeed", 21);
  const before = desk.toOwner(await desk.state());
  const card = before.at(-1);
  assert.match(card.visible, /^Сервис Пи научился переводить подкасты/u);
  assert.equal(card.preview_url, null, "no preview of the t.me link at the bottom");
  assert.deepEqual(desk.buttons(card), ["✅ Принять", "❌ Отклонить"]);
  await desk.press(`r:${story.id}`, card.message_id);
  await desk.until(() => desk.store.getStory(story.id).status === "rejected", "rejected");
  const line = await desk.until(async () => {
    const message = desk.toOwner(await desk.state()).find((m) => m.message_id === card.message_id);
    return /^❌ Отклонено №\d+: «Сервис Пи/u.test(message?.visible ?? "") ? message : null;
  }, "the card is the outcome line");
  assert.deepEqual(desk.buttons(line), ["не по теме", "уже было", "слабая новость", "реклама"]);
  assert.equal(desk.toOwner(await desk.state()).length, before.length, "no new message");
  assert.equal(desk.calls.filter((task) => task === "черновик").length, 1, "only the accepted post was written");
});

test("hand-forwarded material is answered with the two buttons", async () => {
  await desk.ownerMessage({
    text: "Студия Ро выпустила редактор видео, который сам подбирает музыку под монтаж и ритм сцен.",
    forward_origin: { type: "channel", chat: { id: -100900, type: "channel", username: "rho_studio" }, message_id: 7, date: Math.floor(desk.now / 1000) - 60 },
  });
  const answer = await desk.until(async () => desk.toOwner(await desk.state()).find((m) => /Опубликовать в канал\?$/u.test(m.visible ?? "")), "answer with buttons", 10_000);
  assert.deepEqual(desk.buttons(answer), ["✅ Принять", "❌ Отклонить"]);
  const id = Number(/^№(\d+)/u.exec(answer.visible)[1]);
  await desk.press(`ok:${id}`, answer.message_id);
  await desk.until(() => desk.store.getStory(id).approved === 1, "accepted");
  await desk.drain();
  assert.equal(desk.store.getStory(id).status, "published");
  const outcome = desk.toOwner(await desk.state()).find((m) => m.message_id === answer.message_id);
  assert.match(outcome.visible, new RegExp(`^✅ Размещено №${id}`, "u"));
});

test("old proposals (original, preview, buttons) become one card when the review is switched off", async () => {
  desk.setConfig((config) => ({ ...config, editorial: { ...config.editorial, reviewDrafts: true } }));
  desk.channels.omicron.push({ id: 12, minutesAgo: 3, html: "Лаборатория Омикрон показала робота-бариста, который сам подбирает помол под сорт зерна." });
  await desk.collect();
  const story = desk.storyOf("omicron", 12);
  assert.equal(story.status, "proposed");
  const old = desk.toOwner(await desk.state()).filter((m) => m.message_id >= desk.store.getStory(story.id).source_message_id);
  assert.equal(old.length, 3, "review mode: original, preview, buttons");
  desk.setConfig((config) => ({ ...config, editorial: { ...config.editorial, reviewDrafts: false } }));
  await desk.engine.pipelineStep(desk.controller.signal);
  const current = await desk.state();
  const live = desk.live(current, story.id);
  assert.equal(live.length, 1, "one card left for the story");
  assert.deepEqual(desk.buttons(live[0]), ["✅ Принять", "❌ Отклонить"]);
  assert.ok(!desk.toOwner(current).some((m) => old.some((o) => o.message_id === m.message_id)), "the three old messages are gone");
  await desk.press(`ok:${story.id}`, live[0].message_id);
  await desk.until(() => desk.store.getStory(story.id).approved === 1, "accepted");
  await desk.drain();
  assert.equal(desk.store.getStory(story.id).status, "published", "the draft written in review mode is published");
});
