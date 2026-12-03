// The Telegram side: proposals with buttons, the owner's commands, and posts
// the owner forwards by hand. Works the same in both runtimes.
import { randomBytes } from "node:crypto";
import type { Config } from "./config.ts";
import type { StoryRow } from "./db.ts";
import { EngineError, MANUAL_REASON, REJECT_REASONS, type Engine } from "./engine.ts";
import { parseMedia, usableMedia, type StoredMedia } from "./pipeline.ts";
import { errorMessage } from "./platform.ts";
import { MediaError, downloadPhoto, sendPost } from "./publisher.ts";
import type {
  InlineKeyboard,
  TelegramApi,
  TgCallbackQuery,
  TgMessage,
  TgMessageEntity,
  TgUpdate,
} from "./telegram.ts";
import { TelegramError } from "./telegram.ts";
import { entitiesToPlain, messageMedia, messageText } from "./tgcontent.ts";
import { escapeHtml, fingerprint, htmlToPlain, sanitizeTelegramHtml, truncate, visibleLength } from "./text.ts";

const ENTITY_TAGS: Record<string, string> = {
  bold: "b",
  italic: "i",
  underline: "u",
  strikethrough: "s",
  code: "code",
  pre: "pre",
  spoiler: "tg-spoiler",
  blockquote: "blockquote",
};

/** A Telegram message's text and entities as the HTML the Bot API accepts back. */
export function entitiesToHtml(text: string, entities: TgMessageEntity[]): string {
  const supported = entities.filter((entity) => entity.type in ENTITY_TAGS || (entity.type === "text_link" && entity.url));
  const cuts = new Set<number>([0, text.length]);
  for (const entity of supported) {
    cuts.add(Math.max(0, Math.min(text.length, entity.offset)));
    cuts.add(Math.max(0, Math.min(text.length, entity.offset + entity.length)));
  }
  const points = [...cuts].sort((left, right) => left - right);
  let html = "";
  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index] as number;
    const end = points[index + 1] as number;
    const active = supported.filter((entity) => entity.offset <= start && entity.offset + entity.length >= end);
    const open = active
      .map((entity) =>
        entity.type === "text_link"
          ? `<a href="${escapeHtml(entity.url ?? "").replace(/"/gu, "&quot;")}">`
          : `<${ENTITY_TAGS[entity.type]}>`,
      )
      .join("");
    const close = [...active]
      .reverse()
      .map((entity) => (entity.type === "text_link" ? "</a>" : `</${ENTITY_TAGS[entity.type]}>`))
      .join("");
    html += `${open}${escapeHtml(text.slice(start, end))}${close}`;
  }
  return html;
}

export { entitiesToPlain };

/** What the bot does, as it answers /start and /help; the first lines depend on whether drafts are reviewed. */
function help(reviewDrafts: boolean): string {
  const flow = reviewDrafts
    ? [
        "Сам слежу за каналами из списка. Как только появляется новость, сразу присылаю её оригинал, а следом, ответом на него, — готовый пост с кнопками «Разместить» и «Отказать». Неинтересное можно отклонить сразу, не дожидаясь поста.",
        "",
        "Перешлите мне любой пост — подготовлю его вне очереди.",
      ]
    : [
        "Сам слежу за каналами из списка. Как только появляется новость, присылаю сам пост из канала, как он есть, с кнопками «Принять» и «Отклонить». «Принять» — перепишу его в стиле канала и сразу опубликую. Это же сообщение потом покажет итог.",
        "",
        "Перешлите мне любой пост — отвечу на него теми же кнопками.",
      ];
  return ["<b>Что я умею</b>", ...flow, "", ...HELP_COMMANDS].join("\n");
}

const HELP_COMMANDS = [
  "/status — как идут дела",
  "/sources — список каналов",
  "/add @канал — добавить канал",
  "/remove @канал — убрать канал",
  "/pause @канал и /resume @канал — приостановить и вернуть",
  "/queue — что ждёт решения",
  "/collect — проверить каналы сейчас",
  "/cancel — выйти из правки текста",
];

/**
 * Every button carries the tag of the service copy that sent it. If two
 * copies ever share one bot, a press meant for one cannot act on the other's
 * story with the same number.
 */
function mainKeyboard(storyId: number, tag: string): InlineKeyboard {
  return [
    [
      { text: "✅ Разместить", callback_data: `p:${storyId}@${tag}` },
      { text: "❌ Отказать", callback_data: `r:${storyId}@${tag}` },
    ],
    [
      { text: "🔁 Другой вариант", callback_data: `a:${storyId}@${tag}` },
      { text: "✏️ Править", callback_data: `e:${storyId}@${tag}` },
    ],
  ];
}

/** Under the original news: it can be turned down before the draft is even written. */
function sourceKeyboard(storyId: number, tag: string): InlineKeyboard {
  return [[{ text: "❌ Отказать", callback_data: `r:${storyId}@${tag}` }]];
}

/** Under the original post when drafts are not reviewed: the only two decisions. */
function decisionKeyboard(storyId: number, tag: string, retry = false): InlineKeyboard {
  return [
    [
      { text: retry ? "🔁 Ещё раз" : "✅ Принять", callback_data: `ok:${storyId}@${tag}` },
      { text: "❌ Отклонить", callback_data: `r:${storyId}@${tag}` },
    ],
  ];
}

/**
 * Telegram answered and will answer the same again: the message is gone, too
 * old, unchanged (400) or the chat no longer takes messages from the bot
 * (403). Anything else (no connection, 5xx, flood) is worth another try.
 */
function isFinalRefusal(cause: unknown): boolean {
  return cause instanceof TelegramError && (cause.code === 400 || cause.code === 403);
}

/** A card edit Telegram could not take, made again later. */
interface PendingEdit {
  chatId: number;
  messageId: number;
  html: string;
  keyboard: InlineKeyboard | null;
}

/** The links stored with a post (a JSON array), or none if it cannot be read. */
function linksOf(json: string | null): string[] {
  try {
    const value: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/** A caption under a photo or video holds this much; a text message 4096. */
const CARD_CAPTION_LIMIT = 1024;
const CARD_TEXT_LIMIT = 4096;

/** Room for the original's text in a message of 4096 characters, after the header and the last line. */
const SOURCE_TEXT_LIMIT = 3500;

function editKeyboard(storyId: number, tag: string): InlineKeyboard {
  return [
    [{ text: "Написать, что изменить", callback_data: `ei:${storyId}@${tag}` }],
    [{ text: "Прислать свой текст", callback_data: `et:${storyId}@${tag}` }],
    [{ text: "← Назад", callback_data: `b:${storyId}@${tag}` }],
  ];
}

function reasonKeyboard(storyId: number, tag: string): InlineKeyboard {
  return [
    REJECT_REASONS.slice(0, 2).map((reason, index) => ({ text: reason, callback_data: `rr:${storyId}:${index}@${tag}` })),
    REJECT_REASONS.slice(2).map((reason, index) => ({ text: reason, callback_data: `rr:${storyId}:${index + 2}@${tag}` })),
  ];
}

/**
 * Quiet time that closes a batch of forwarded messages, and the longest a
 * batch may gather. An album waits longer: after a lost connection the bot
 * loop pauses 5 s, and the rest of the album must still join it.
 */
const MATERIAL_QUIET_MS = 2000;
const MATERIAL_MAX_MS = 8000;
const ALBUM_QUIET_MS = 6500;
const ALBUM_MAX_MS = 20000;
/** A post needs at least this much text to be written from. */
const MIN_TEXT = 20;
/** A picture and its own text are posted within this many seconds of each other. */
const PAIR_SECONDS = 180;

/** Where a forwarded message came from: the same channel, person or group (or the owner's own messages). */
function originOf(message: TgMessage): string {
  const origin = message.forward_origin;
  if (origin === undefined) return "self";
  if (origin.type === "channel" && origin.chat !== undefined) return `channel:${origin.chat.id}`;
  if (origin.type === "chat" && origin.sender_chat !== undefined) return `chat:${origin.sender_chat.id}`;
  if (origin.type === "user" && origin.sender_user !== undefined) return `user:${origin.sender_user.id}`;
  if (origin.type === "hidden_user" && origin.sender_user_name !== undefined) return `hidden:${origin.sender_user_name}`;
  // Nothing to tell senders apart by: never merge it with anything else.
  return `unknown:${message.message_id}`;
}

/** When the original was posted (a forward) or sent (the owner's own message). */
function originDateOf(message: TgMessage): number {
  return message.forward_origin?.date ?? message.date;
}

/** The message's id in its own chat: the channel post's id for a forward, else the message id. */
function originIdOf(message: TgMessage): number {
  return message.forward_origin?.message_id ?? message.message_id;
}

function hasText(message: TgMessage): boolean {
  return messageText(message).text.trim().length >= MIN_TEXT;
}

/**
 * Sorts a batch of forwarded messages into posts: an album is one post, and a
 * message without text (a picture posted apart from its text) joins the
 * message with text right next to it from the same channel. Messages with
 * their own text stay separate posts.
 */
export function groupMaterial(messages: TgMessage[]): TgMessage[][] {
  const units: { messages: TgMessage[]; origin: string; ids: number[]; dates: number[] }[] = [];
  const albums = new Map<string, (typeof units)[number]>();
  for (const message of messages) {
    const album = message.media_group_id === undefined ? undefined : albums.get(message.media_group_id);
    if (album !== undefined) {
      album.messages.push(message);
      album.ids.push(originIdOf(message));
      album.dates.push(originDateOf(message));
      continue;
    }
    const unit = { messages: [message], origin: originOf(message), ids: [originIdOf(message)], dates: [originDateOf(message)] };
    units.push(unit);
    if (message.media_group_id !== undefined) albums.set(message.media_group_id, unit);
  }
  const textless = units.filter((unit) => !unit.messages.some(hasText));
  for (const unit of textless) {
    const distance = (other: (typeof units)[number]) => Math.min(...unit.ids.flatMap((id) => other.ids.map((otherId) => Math.abs(id - otherId))));
    const apart = (other: (typeof units)[number]) => Math.min(...unit.dates.flatMap((date) => other.dates.map((otherDate) => Math.abs(date - otherDate))));
    // Its own text sits next to it and was posted at almost the same moment; the closest in time wins.
    const partner = units
      .filter((other) => other !== unit && other.origin === unit.origin && other.messages.some(hasText) && distance(other) <= 3 && apart(other) <= PAIR_SECONDS)
      .sort((left, right) => apart(left) - apart(right) || distance(left) - distance(right))[0];
    if (partner === undefined) continue;
    partner.messages.push(...unit.messages);
    partner.ids.push(...unit.ids);
    unit.messages = [];
  }
  return units.filter((unit) => unit.messages.length > 0).map((unit) => unit.messages);
}

/** What arrived, for the log when a forward is refused: kinds and sizes, not the content. */
function describeMaterial(messages: TgMessage[]): string {
  const parts = messages.map((message) => {
    const kinds = ["photo", "video", "animation", "document"].filter((key) => (message as unknown as Record<string, unknown>)[key] !== undefined);
    const origin = message.forward_origin;
    const where =
      origin === undefined
        ? "своё"
        : origin.chat?.username !== undefined
          ? `@${origin.chat.username}/${origin.message_id ?? "?"}`
          : `${origin.type}${origin.chat === undefined ? "" : ` ${origin.chat.id}`}`;
    const keys = Object.keys(message).filter((key) => !["message_id", "date", "chat", "from", "forward_origin"].includes(key));
    const rich = message.rich_message === undefined ? "" : `, rich: блоков ${message.rich_message.blocks?.length ?? 0}, текст ${messageText(message).text.length}`;
    return `${where}: текст ${(message.text ?? "").length}, подпись ${(message.caption ?? "").length}${rich}${kinds.length > 0 ? `, ${kinds.join("+")}` : ""}${message.media_group_id === undefined ? "" : ", альбом"}; поля: ${keys.join(",")}`;
  });
  return `${messages.length} сообщ. — ${parts.join(" | ")}`.slice(0, 900);
}

interface EditMode {
  storyId: number;
  mode: "instruction" | "text";
  startedAt: number;
}

export class BotController {
  private readonly engine: Engine;
  private editMode: EditMode | null = null;
  /**
   * What the owner forwards arrives as separate updates: an album item by item,
   * a channel's picture and its text as two messages, and after a lost
   * connection in two batches seconds apart. Messages are gathered per chat
   * until two seconds pass without a new one (at most eight in all), then
   * sorted into posts together.
   */
  private readonly materialBuffers = new Map<
    number,
    { messages: TgMessage[]; startedAt: number; timer: ReturnType<typeof setTimeout>; reply: (html: string, keyboard?: InlineKeyboard) => Promise<unknown> }
  >();
  /** Batches being turned into posts right now; stopping waits for them. */
  private readonly flushing = new Set<Promise<void>>();
  /** Albums already taken as a post, so their late items join it: media_group_id -> story and when. */
  private readonly recentAlbums = new Map<string, { storyId: number; at: number }>();

  constructor(engine: Engine) {
    this.engine = engine;
  }

  dispose(): void {
    for (const buffer of this.materialBuffers.values()) clearTimeout(buffer.timer);
    this.materialBuffers.clear();
  }

  /** A short random mark of this copy of the service, kept in its database. */
  private tag(): string {
    const existing = this.engine.store.getState<string>("instance_tag");
    if (existing !== null) return existing;
    const created = randomBytes(3).toString("hex");
    this.engine.store.setState("instance_tag", created);
    return created;
  }

  // ---- proposals -------------------------------------------------------------

  private controlText(story: StoryRow, extraNote: string | null = null): string {
    const posts = this.engine.store.postsOfStory(story.id);
    const first = posts[0];
    const byHand = story.manual === 1 && story.reason === MANUAL_REASON;
    const origin = byHand ? " · прислано вручную" : story.manual === 1 ? " · возвращено в работу" : "";
    const lines = [
      `<b>№${story.id}</b>${story.score === null || byHand ? "" : ` · оценка ${story.score}`}${origin}${story.draft_version > 1 ? ` · вариант ${story.draft_version}` : ""}`,
      escapeHtml(story.title),
    ];
    if (first !== undefined) {
      const label = first.source_handle === "manual" ? "ваше сообщение" : `@${first.source_handle}`;
      const link = first.url === "" ? escapeHtml(label) : `<a href="${escapeHtml(first.url)}">${escapeHtml(label)}</a>`;
      lines.push(`Источник: ${link}${posts.length > 1 ? ` и ещё ${posts.length - 1}` : ""}`);
    }
    if (story.reason && !byHand) lines.push(`${story.manual === 1 ? "Было отсеяно" : "Почему"}: ${escapeHtml(truncate(story.reason, 200))}`);
    const notes = [story.draft_note, extraNote].filter((note): note is string => typeof note === "string" && note !== "");
    if (notes.length > 0) lines.push(`Заметка: ${escapeHtml(truncate(notes.join(" "), 400))}`);
    return lines.join("\n");
  }

  /** The message with the original news, if one was sent to this chat. */
  private sourceCard(story: StoryRow): { chatId: number; messageId: number } | null {
    if (story.source_chat_id === null || story.source_message_id === null || story.source_message_id <= 0) return null;
    return { chatId: story.source_chat_id, messageId: story.source_message_id };
  }

  /** The preview and the message with buttons (or, once decided, the outcome line). */
  private proposalIds(story: StoryRow): number[] {
    if (story.proposal_chat_id === null || story.proposal_message_ids === null) return [];
    try {
      return JSON.parse(story.proposal_message_ids) as number[];
    } catch {
      return [];
    }
  }

  /** The message with buttons, to edit in place. Only the proposal's own message: never the original news. */
  private controlMessageId(story: StoryRow): { chatId: number; messageId: number } | null {
    const last = this.proposalIds(story).at(-1);
    return story.proposal_chat_id === null || last === undefined ? null : { chatId: story.proposal_chat_id, messageId: last };
  }

  /**
   * Takes the original news out of the chat. It is deleted on its own, not in
   * one call with newer messages: Telegram refuses a whole batch if one message
   * is older than 48 hours. If it cannot be deleted, its button is taken away
   * so it can no longer act. Returns 1 when the message went.
   */
  private async retireSourceCard(api: TelegramApi, story: StoryRow): Promise<number> {
    const card = this.sourceCard(story);
    if (card === null) return 0;
    try {
      await api.deleteMessages(card.chatId, [card.messageId]);
      return 1;
    } catch {
      await api
        .call("editMessageReplyMarkup", { chat_id: card.chatId, message_id: card.messageId, reply_markup: { inline_keyboard: [] } })
        .catch(() => undefined);
      return 0;
    }
  }

  /**
   * Shows the owner the original news the moment it passes the filter, before
   * the model has written anything: source, title, the post's own text and its
   * preview with the picture. The draft comes later as a reply to this message.
   */
  async sendSourceCard(api: TelegramApi, ownerChatId: number, story: StoryRow, signal: AbortSignal): Promise<void> {
    if (!(await this.engine.config()).editorial.reviewDrafts) {
      await this.sendOriginalCard(api, ownerChatId, story, signal);
      return;
    }
    const posts = this.engine.store.postsOfStory(story.id);
    const first = posts[0];
    const lines: string[] = [];
    if (first === undefined) {
      lines.push(`🆕 <b>№${story.id}</b>`);
    } else {
      const label = `@${first.source_handle}`;
      const link = first.url === "" ? escapeHtml(label) : `<a href="${escapeHtml(first.url)}">${escapeHtml(label)}</a>`;
      lines.push(`🆕 <b>№${story.id}</b> · ${link}${posts.length > 1 ? ` и ещё ${posts.length - 1}` : ""}`);
    }
    lines.push(`<b>${escapeHtml(story.title)}</b>`);
    const original = (first?.text ?? story.summary).trim();
    if (original !== "") lines.push("", escapeHtml(truncate(original, SOURCE_TEXT_LIMIT)));
    lines.push("", "<i>✍️ Пост от ИИ пришлю ответом на это сообщение.</i>");
    const previewUrl = first !== undefined && first.url !== "" ? first.url : undefined;
    const card = await api.sendText(
      ownerChatId,
      lines.join("\n"),
      { keyboard: sourceKeyboard(story.id, this.tag()), ...(previewUrl === undefined ? { disablePreview: true } : { previewUrl }) },
      { signal },
    );
    if (!this.engine.store.claimSourceCard(story.id, ownerChatId, card.message_id)) {
      // Decided while the message was on its way: take it back.
      await api.deleteMessages(ownerChatId, [card.message_id]).catch(() => undefined);
      return;
    }
    const current = this.engine.store.getStory(story.id);
    if (current?.approved === 1) await this.showWorking(current);
  }

  /**
   * Without draft review, the bot's answer to hand-sent material is the
   * story's card, with the two decisions on it. The card is reserved (id 0)
   * while the answer is on its way, so the usual delivery does not send a
   * second one; if the answer fails, the reservation is freed and the usual
   * delivery sends the card instead.
   */
  private async answerWithCard(
    storyId: number,
    chatId: number | undefined,
    html: string,
    reply: (html: string, keyboard?: InlineKeyboard) => Promise<unknown>,
  ): Promise<void> {
    if (chatId !== undefined) this.engine.store.setSourceCard(storyId, chatId, 0);
    let sent: TgMessage | undefined;
    try {
      sent = (await reply(html, decisionKeyboard(storyId, this.tag()))) as TgMessage | undefined;
    } finally {
      if (chatId !== undefined) {
        if (sent?.message_id !== undefined) this.engine.store.setSourceCard(storyId, chatId, sent.message_id);
        else this.engine.store.updateStory(storyId, { source_chat_id: null, source_message_id: null });
      }
    }
  }

  /**
   * The source post as it is in its channel, with Принять and Отклонить in
   * the same message: its own text and formatting, and its photo or video
   * when there is one and the text fits a caption, else its text with a
   * preview of the post. This one message later shows the outcome.
   */
  private async sendOriginalCard(api: TelegramApi, ownerChatId: number, story: StoryRow, signal: AbortSignal): Promise<void> {
    const posts = this.engine.store.postsOfStory(story.id);
    const first = posts[0];
    const source =
      first === undefined || first.source_handle === "manual"
        ? `№${story.id}`
        : `${first.url === "" ? escapeHtml(`@${first.source_handle}`) : `<a href="${escapeHtml(first.url)}">@${escapeHtml(first.source_handle)}</a>`} · №${story.id}`;
    const footer = `\n\n${source}`;
    const plain = (first?.text ?? story.summary).trim();
    const formatted = first?.html !== null && first?.html !== undefined && first.html.trim() !== "" ? sanitizeTelegramHtml(first.html) : escapeHtml(plain);
    const fits = (limit: number) => visibleLength(formatted) + visibleLength(footer) <= limit;
    const keyboard = decisionKeyboard(story.id, this.tag());
    const media = first === undefined ? [] : usableMedia(first);
    const single = media.length === 1 ? (media[0] as StoredMedia) : null;
    // Only a refusal by Telegram itself (400) changes the form of the card. A lost connection, a
    // timeout or a stop is thrown, so the same card is tried again later and never sent twice.
    const refused = (cause: unknown) => !signal.aborted && cause instanceof TelegramError && cause.code === 400;
    let card: TgMessage | null = null;
    if (single !== null && fits(CARD_CAPTION_LIMIT) && (single.fileId !== undefined || single.kind === "photo")) {
      const kind = single.kind === "photo" || single.kind === "video" || single.kind === "animation" || single.kind === "document" ? single.kind : "photo";
      const method = { photo: "sendPhoto", video: "sendVideo", animation: "sendAnimation", document: "sendDocument" }[kind];
      const params = { chat_id: ownerChatId, caption: `${formatted}${footer}`, parse_mode: "HTML", reply_markup: { inline_keyboard: keyboard } };
      try {
        if (single.fileId !== undefined) {
          card = await api.call<TgMessage>(method, { ...params, [kind]: single.fileId }, { signal });
        } else if (single.url !== null) {
          // A picture known only by its web-preview address: Telegram often cannot fetch it, so it is uploaded.
          const data = await downloadPhoto(this.engine.platform.fetch, single.url, signal);
          card = await api.upload<TgMessage>("sendPhoto", { ...params, photo: "attach://card" }, [{ field: "card", filename: "photo.jpg", contentType: "image/jpeg", data }], { signal });
        }
      } catch (cause) {
        if (!(cause instanceof MediaError) && !refused(cause)) throw cause;
        this.engine.log("warn", "bot", `№${story.id}: картинка для карточки не прошла (${errorMessage(cause)}), шлю текстом`, story.id);
      }
    }
    if (card === null) {
      // A post with pictures that did not fit under its text shows them in the preview of the post itself;
      // a text post shows the preview of its own first link, never of the source link at the bottom.
      const hasMedia = first !== undefined && (media.length > 0 || parseMedia(first.media_json).length > 0);
      const ownLink = first === undefined ? undefined : linksOf(first.links_json).find((link) => /^https?:\/\//iu.test(link));
      const preview = hasMedia && first.url !== "" ? { previewUrl: first.url } : ownLink !== undefined ? { previewUrl: ownLink } : { disablePreview: true };
      const body = fits(CARD_TEXT_LIMIT) ? formatted : escapeHtml(truncate(plain, CARD_TEXT_LIMIT - 200));
      try {
        card = await api.sendText(ownerChatId, `${body}${footer}`, { keyboard, ...preview }, { signal });
      } catch (cause) {
        if (!refused(cause)) throw cause;
        // Telegram could not take the formatting or the preview: the same text, plain.
        this.engine.log("warn", "bot", `№${story.id}: Telegram не принял карточку (${errorMessage(cause)}), шлю без оформления`, story.id);
        card = await api.sendText(ownerChatId, `${escapeHtml(truncate(plain, CARD_TEXT_LIMIT - 200))}\n\n${escapeHtml(first === undefined || first.source_handle === "manual" ? "" : `@${first.source_handle} · `)}№${story.id}`, { keyboard, disablePreview: true }, { signal });
      }
    }
    if (!this.engine.store.claimSourceCard(story.id, ownerChatId, card.message_id)) {
      await api.deleteMessages(ownerChatId, [card.message_id]).catch(() => undefined);
      return;
    }
    // Accepted elsewhere (admin page, console) before or while the card went out: it shows the work, not the buttons.
    const current = this.engine.store.getStory(story.id);
    if (current?.approved === 1) await this.showWorking(current);
    // A publication that failed or was cut off keeps saying so (and offers "Ещё раз") on a card sent again.
    else if (current?.status === "proposed" && current.last_error !== null) await this.showProblem(current, current.last_error.replace(/^Не опубликовано:\s*/u, ""));
  }

  /** Edits a card in place: its text, or its caption when it is a photo or video. */
  private async editNow(api: TelegramApi, chatId: number, messageId: number, html: string, keyboard: InlineKeyboard | null): Promise<void> {
    try {
      await api.editText(chatId, messageId, html, keyboard);
    } catch (cause) {
      if (!/there is no text in the message/iu.test(errorMessage(cause))) throw cause;
      await api.call("editMessageCaption", {
        chat_id: chatId,
        message_id: messageId,
        caption: html,
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: keyboard ?? [] },
      });
    }
  }

  /**
   * Edits a card and makes sure the edit lands: when Telegram cannot be
   * reached, the edit is remembered and made again by the usual delivery
   * (replayEdits), so a card never stays on "⏳" or with stale buttons. Only
   * the latest edit of a message is kept; a refusal (gone, too old, not
   * modified) counts as done.
   */
  private async editCardMessage(api: TelegramApi, chatId: number, messageId: number, html: string, keyboard: InlineKeyboard | null): Promise<void> {
    const key = `${chatId}:${messageId}`;
    const edit: PendingEdit = { chatId, messageId, html, keyboard };
    // Written down before it is sent and crossed out only if no newer edit of the message came meanwhile:
    // edits come from the bot, the pipeline and the maintenance loop at once.
    this.setRedo(key, edit);
    try {
      await this.editNow(api, chatId, messageId, html, keyboard);
      this.clearRedo(key, edit);
    } catch (cause) {
      if (isFinalRefusal(cause)) this.clearRedo(key, edit);
      throw cause;
    }
  }

  /** Crosses out a pending edit if it is still this one. */
  private clearRedo(key: string, edit: PendingEdit): void {
    const pending = this.engine.store.getState<Record<string, PendingEdit>>("card_redo") ?? {};
    if (pending[key] !== undefined && JSON.stringify(pending[key]) === JSON.stringify(edit)) this.setRedo(key, null);
  }

  private setRedo(key: string, edit: PendingEdit | null): void {
    const pending = this.engine.store.getState<Record<string, PendingEdit>>("card_redo") ?? {};
    if (edit === null && pending[key] === undefined) return;
    if (edit === null) delete pending[key];
    else pending[key] = edit;
    // A bound against a flood of edits while Telegram is away: the oldest go first.
    const keys = Object.keys(pending);
    for (const old of keys.slice(0, Math.max(0, keys.length - 200))) delete pending[old];
    this.engine.store.setState("card_redo", pending);
  }

  /** How many card edits wait for Telegram. */
  pendingEdits(): number {
    return Object.keys(this.engine.store.getState<Record<string, PendingEdit>>("card_redo") ?? {}).length;
  }

  /** Makes the card edits Telegram could not take earlier. False if it still cannot be reached. */
  async replayEdits(api: TelegramApi): Promise<boolean> {
    const keys = Object.keys(this.engine.store.getState<Record<string, PendingEdit>>("card_redo") ?? {});
    for (const key of keys) {
      // Read again: a newer edit of the same message may have landed meanwhile.
      const edit = (this.engine.store.getState<Record<string, PendingEdit>>("card_redo") ?? {})[key];
      if (edit === undefined) continue;
      try {
        await this.editCardMessage(api, edit.chatId, edit.messageId, edit.html, edit.keyboard);
      } catch (cause) {
        if (!isFinalRefusal(cause)) return false;
      }
    }
    return true;
  }

  /** The message that stands for the story now: its card, or the proposal's message with buttons. */
  private cardTarget(story: StoryRow): { chatId: number; messageId: number } | null {
    return this.sourceCard(story) ?? this.controlMessageId(story);
  }

  /** After Принять: the card says the post is being written and published. */
  async showWorking(story: StoryRow): Promise<void> {
    const target = this.cardTarget(story);
    const api = this.engine.api(await this.engine.config());
    if (target === null || api === null) return;
    await this.editCardMessage(api, target.chatId, target.messageId, `⏳ №${story.id}: пишу пост в стиле канала и публикую…\n«${this.opening(story)}»`, null).catch(() => undefined);
  }

  /**
   * Something went wrong: the card says what and offers to try again.
   * "Ещё раз" accepts the story (writes and publishes); with redraft it only
   * brings the story back to have its draft written for review.
   */
  async showProblem(story: StoryRow, problem: string, redraft = false): Promise<void> {
    const target = this.cardTarget(story);
    const api = this.engine.api(await this.engine.config());
    if (target === null || api === null) return;
    const [html, keyboard] = this.problemCard(story, problem, redraft);
    await this.editCardMessage(api, target.chatId, target.messageId, html, keyboard).catch(() => undefined);
  }

  private problemCard(story: StoryRow, problem: string, redraft: boolean): [string, InlineKeyboard] {
    const keyboard: InlineKeyboard = redraft
      ? [[{ text: "🔁 Ещё раз", callback_data: `rs:${story.id}@${this.tag()}` }, { text: "❌ Отклонить", callback_data: `r:${story.id}@${this.tag()}` }]]
      : decisionKeyboard(story.id, this.tag(), true);
    return [`⚠️ №${story.id}: ${escapeHtml(problem)}\n«${this.opening(story)}»`, keyboard];
  }

  /** Writes the ⚠️ edit down at once, to be made by the next delivery: for when the service is stopping. */
  rememberProblem(story: StoryRow, problem: string): void {
    const target = this.cardTarget(story);
    if (target === null) return;
    const [html, keyboard] = this.problemCard(story, problem, false);
    this.setRedo(`${target.chatId}:${target.messageId}`, { chatId: target.chatId, messageId: target.messageId, html, keyboard });
  }

  /** Sends the preview (exactly what the channel will get) and the message with buttons under it. */
  async sendProposal(api: TelegramApi, ownerChatId: number, story: StoryRow, signal: AbortSignal): Promise<void> {
    if (story.draft_html === null) return;
    const store = this.engine.store;
    const card = this.sourceCard(story);
    const replyTo = card !== null && card.chatId === ownerChatId ? { replyTo: card.messageId } : {};
    let sent;
    let mediaNote: string | null = null;
    try {
      sent = await sendPost(api, this.engine.platform.fetch, ownerChatId, story.draft_html, this.engine.mediaFor(story), signal, replyTo);
    } catch (cause) {
      if (!(cause instanceof MediaError)) throw cause;
      mediaNote = `Медиа не приложено: ${cause.message}.`;
      store.updateStory(story.id, { media_post_id: null, proposal_media: null });
      sent = await sendPost(api, this.engine.platform.fetch, ownerChatId, story.draft_html, [], signal, replyTo);
    }
    const control = await api.sendText(
      ownerChatId,
      this.controlText(story, mediaNote),
      { keyboard: mainKeyboard(story.id, this.tag()), replyTo: sent.messageIds[0], disablePreview: true },
      { signal },
    );
    const ids = [...sent.messageIds, control.message_id];
    if (!store.claimProposal(story.id, ownerChatId, ids, sent.media.length > 0 ? JSON.stringify(sent.media) : null)) {
      // The owner decided (for example, turned it down from the original) while this was being sent.
      await api.deleteMessages(ownerChatId, ids).catch(() => undefined);
    }
  }

  private async editControl(story: StoryRow, html: string, keyboard: InlineKeyboard | null): Promise<void> {
    const target = this.controlMessageId(story);
    if (target === null) return;
    try {
      const api = this.engine.api(await this.engine.config());
      if (api === null) return;
      await this.editCardMessage(api, target.chatId, target.messageId, html, keyboard);
    } catch {
      // The message may be gone or unchanged; the decision itself is already saved.
    }
  }

  /**
   * Takes a story out of the owner's chat: deletes the preview and the
   * message with buttons, and the original news unless keepSource (a new
   * variant of the draft replaces only the preview). Returns how many messages
   * went. If Telegram refuses (messages older than 48 hours cannot be
   * deleted), the buttons are removed instead.
   */
  async removeProposal(api: TelegramApi, story: StoryRow, options: { keepSource?: boolean } = {}): Promise<number> {
    let removed = 0;
    const ids = this.proposalIds(story);
    if (story.proposal_chat_id !== null && ids.length > 0) {
      try {
        await api.deleteMessages(story.proposal_chat_id, ids);
        removed += ids.length;
      } catch {
        await this.retireProposal(story, "снято");
      }
    }
    if (options.keepSource !== true) removed += await this.retireSourceCard(api, story);
    return removed;
  }

  /**
   * For a change of mode: deletes every message of a waiting story, or, for
   * messages too old to delete, takes their buttons away. Returns false when
   * Telegram could not be reached, so the story keeps its message ids and is
   * tried again; a refusal (already gone, too old, nothing to change) counts as done.
   */
  async takeAway(api: TelegramApi, story: StoryRow): Promise<boolean> {
    const groups: { chatId: number; ids: number[] }[] = [];
    const ids = this.proposalIds(story);
    if (story.proposal_chat_id !== null && ids.length > 0) groups.push({ chatId: story.proposal_chat_id, ids });
    const card = this.sourceCard(story);
    if (card !== null) groups.push({ chatId: card.chatId, ids: [card.messageId] });
    for (const group of groups) {
      try {
        await api.deleteMessages(group.chatId, group.ids);
      } catch (cause) {
        if (!isFinalRefusal(cause)) return false;
        for (const messageId of group.ids) {
          try {
            await api.call("editMessageReplyMarkup", { chat_id: group.chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
          } catch (inner) {
            if (!isFinalRefusal(inner)) return false;
          }
        }
      }
      // These messages are gone or inert now: an edit still waiting for them must not bring buttons back.
      for (const messageId of group.ids) this.setRedo(`${group.chatId}:${messageId}`, null);
    }
    return true;
  }

  /** Marks an outdated proposal so its buttons cannot be pressed by mistake. */
  retireProposal(story: StoryRow, label: string): Promise<void> {
    return this.editControl(story, `<b>№${story.id}</b> · ${escapeHtml(label)}`, null);
  }

  /** Deletes a proposal's preview and buttons when a new variant replaces it; the original news stays. */
  async dropProposal(story: StoryRow): Promise<void> {
    const api = this.engine.api(await this.engine.config());
    if (api === null) return;
    await this.removeProposal(api, story, { keepSource: true });
  }

  /** The first words of the post, for the one-line outcome message. */
  private opening(story: StoryRow): string {
    const original = this.engine.store.postsOfStory(story.id)[0]?.text ?? "";
    const text = story.draft_html !== null ? htmlToPlain(story.draft_html) : original.trim() !== "" ? original : story.title;
    const line = text.replace(/\s+/gu, " ").trim();
    return escapeHtml(truncate(line, 90));
  }

  /**
   * Replaces a decided story with one short line: the original news, the
   * preview and the message with buttons are deleted, and a single message
   * states the outcome. Once collapsed, later updates (a reject reason) edit
   * that line in place. A story turned down before its draft has only the
   * original news, which is edited into the line. If Telegram refuses the
   * deletion, the message with buttons is edited instead and the original
   * loses its button.
   */
  private async collapse(story: StoryRow, html: string, keyboard: InlineKeyboard | null): Promise<void> {
    const api = this.engine.api(await this.engine.config());
    const ids = this.proposalIds(story);
    const card = this.sourceCard(story);
    const store = this.engine.store;
    if (ids.length === 0) {
      if (card === null || api === null) return;
      // Only the original is in the chat: it becomes the outcome line, and from now on counts as one.
      try {
        await this.editCardMessage(api, card.chatId, card.messageId, html, keyboard);
      } catch {
        // Unchanged or gone; the decision itself is saved.
      }
      store.updateStory(story.id, {
        proposal_chat_id: card.chatId,
        proposal_message_ids: JSON.stringify([card.messageId]),
        source_chat_id: null,
        source_message_id: null,
      });
      return;
    }
    if (ids.length === 1 || api === null || story.proposal_chat_id === null) {
      await this.editControl(story, html, keyboard);
      return;
    }
    const chatId = story.proposal_chat_id;
    let deleted = true;
    try {
      await api.deleteMessages(chatId, ids);
    } catch {
      deleted = false;
      await this.editControl(story, html, keyboard);
    }
    await this.retireSourceCard(api, story);
    if (!deleted) {
      store.updateStory(story.id, { source_chat_id: null, source_message_id: null });
      return;
    }
    const gone = { source_chat_id: null, source_message_id: null };
    try {
      const sent = await api.sendText(chatId, html, { disablePreview: true, ...(keyboard === null ? {} : { keyboard }) });
      store.updateStory(story.id, { ...gone, proposal_message_ids: JSON.stringify([sent.message_id]) });
    } catch {
      store.updateStory(story.id, { ...gone, proposal_message_ids: JSON.stringify([]) });
    }
  }

  /** Brings the proposal in line with a decision made anywhere (bot, admin page, console). */
  async afterDecision(story: StoryRow): Promise<void> {
    const opening = this.opening(story);
    if (story.status === "published") {
      const link = story.published_url === null ? "" : ` <a href="${escapeHtml(story.published_url)}">открыть</a>`;
      const note = story.last_error === null ? "" : `\n${escapeHtml(story.last_error)}`;
      await this.collapse(story, `✅ Размещено №${story.id}: «${opening}»${link}${note}`, null);
    } else if (story.status === "rejected") {
      if (story.decision_reason === null) {
        await this.collapse(story, `❌ Отклонено №${story.id}: «${opening}»\nПричина, если не трудно:`, reasonKeyboard(story.id, this.tag()));
      } else {
        await this.collapse(story, `❌ Отклонено №${story.id}: «${opening}» — ${escapeHtml(story.decision_reason)}`, null);
      }
    }
  }

  /** A proposal nobody decided on in time. */
  afterExpiry(story: StoryRow, hours: number): Promise<void> {
    return this.collapse(story, `⌛ Не рассмотрено за ${hours} ч, убрано в отсев №${story.id}: «${this.opening(story)}»`, null);
  }

  // ---- updates ---------------------------------------------------------------

  async handleUpdate(api: TelegramApi, config: Config, update: TgUpdate, signal: AbortSignal): Promise<void> {
    if (update.callback_query !== undefined) {
      await this.handleCallback(api, config, update.callback_query, signal);
      return;
    }
    const message = update.message;
    if (message === undefined || message.chat.type !== "private") return;
    await this.handleMessage(api, config, message, signal);
  }

  private async handleCallback(api: TelegramApi, config: Config, query: TgCallbackQuery, signal: AbortSignal): Promise<void> {
    if (config.telegram.ownerChatId === null || query.from.id !== config.telegram.ownerChatId) {
      await api.answerCallback(query.id, "Этот бот работает только с владельцем").catch(() => undefined);
      return;
    }
    const [payload = "", sender] = (query.data ?? "").split("@");
    if (sender !== undefined && sender !== this.tag()) {
      // Buttons without a tag come from before tags existed and belong to this copy.
      await api
        .call("answerCallbackQuery", {
          callback_query_id: query.id,
          text: "Это предложение прислала другая копия сервиса. Ответьте на него там или остановите вторую копию.",
          show_alert: true,
        })
        .catch(() => undefined);
      return;
    }
    const [action, rawId, rawExtra] = payload.split(":");
    const storyId = Number.parseInt(rawId ?? "", 10);
    if (action === undefined || !Number.isFinite(storyId)) {
      await api.answerCallback(query.id).catch(() => undefined);
      return;
    }
    const answer = (text?: string) => api.answerCallback(query.id, text, { signal }).catch(() => undefined);
    try {
      switch (action) {
        case "p": {
          await answer("Публикую…");
          await this.engine.decide(storyId, "publish", { signal });
          return;
        }
        case "r": {
          await this.engine.decide(storyId, "reject");
          await answer("Отклонено");
          return;
        }
        case "ok": {
          await this.engine.approve(storyId);
          await answer("Пишу пост и публикую");
          return;
        }
        case "rr": {
          const reason = REJECT_REASONS[Number.parseInt(rawExtra ?? "", 10)];
          if (reason !== undefined) {
            const story = this.engine.setRejectReason(storyId, reason);
            await this.afterDecision(story);
          }
          await answer("Записал");
          return;
        }
        case "a": {
          const story = this.engine.requireStory(storyId);
          this.engine.requestRewrite(storyId, null);
          await answer("Готовлю другой вариант");
          await this.editControl(story, `<b>№${storyId}</b> · готовлю другой вариант…`, null);
          return;
        }
        case "e": {
          const story = this.engine.requireStory(storyId);
          await answer();
          await this.editControl(story, this.controlText(story), editKeyboard(storyId, this.tag()));
          return;
        }
        case "b": {
          const story = this.engine.requireStory(storyId);
          this.editMode = null;
          await answer();
          await this.editControl(story, this.controlText(story), mainKeyboard(storyId, this.tag()));
          return;
        }
        case "ei":
        case "et": {
          const story = this.engine.requireStory(storyId);
          if (story.status !== "proposed") throw new EngineError("Это предложение уже не ждёт решения");
          this.editMode = { storyId, mode: action === "ei" ? "instruction" : "text", startedAt: Date.now() };
          await answer();
          await api.sendText(
            query.from.id,
            action === "ei"
              ? `Напишите одним сообщением, что изменить в №${storyId}. Например: «короче», «убери последний абзац», «добавь ссылку на репозиторий». /cancel — передумал.`
              : `Пришлите одним сообщением новый текст для №${storyId}. Оформление (жирный, ссылки) сохранится. /cancel — передумал.`,
            {},
            { signal },
          );
          return;
        }
        case "rs": {
          await this.engine.decide(storyId, "restore");
          await answer("Вернул в работу");
          return;
        }
        default:
          await answer();
      }
    } catch (cause) {
      if (signal.aborted) return;
      const text = cause instanceof EngineError ? cause.message : `Ошибка: ${errorMessage(cause)}`;
      await api
        .call("answerCallbackQuery", { callback_query_id: query.id, text: truncate(text, 190), show_alert: true })
        .catch(() => undefined);
      // The callback may already be answered; make sure the owner sees a failed publication.
      if (action === "p") await api.sendText(query.from.id, `⚠️ ${escapeHtml(text)}`, { disablePreview: true }).catch(() => undefined);
    }
  }

  private async handleMessage(api: TelegramApi, config: Config, message: TgMessage, signal: AbortSignal): Promise<void> {
    // A post the Telegram account just forwarded for its media: taken by the engine, nothing to answer.
    if (this.engine.captureForward(message)) return;
    const chatId = message.chat.id;
    const text = (message.text ?? "").trim();
    const reply = (html: string, keyboard?: InlineKeyboard) =>
      api.sendText(chatId, html, { disablePreview: true, ...(keyboard === undefined ? {} : { keyboard }) }, { signal });
    const owner = config.telegram.ownerChatId;

    if (text.startsWith("/start")) {
      const code = text.split(/\s+/u)[1] ?? "";
      if (owner === null) {
        if (code !== "" && code === this.engine.pairingCode()) {
          await this.engine.pairOwner(chatId);
          await reply(`Готово, теперь я работаю с вами.\n\n${help(config.editorial.reviewDrafts)}`);
        } else {
          await reply("Этот бот ещё не привязан к владельцу. Отправьте /start и код из админки или из окна программы, например: /start 123456");
        }
        return;
      }
      if (chatId === owner) await reply(help(config.editorial.reviewDrafts));
      else await reply("Этот бот работает только со своим владельцем.");
      return;
    }
    if (owner === null || chatId !== owner) {
      await reply("Этот бот работает только со своим владельцем.");
      return;
    }

    if (text.startsWith("/")) {
      await this.handleCommand(text, reply, signal);
      return;
    }
    if (this.editMode !== null && Date.now() - this.editMode.startedAt < 30 * 60_000 && message.forward_origin === undefined) {
      await this.applyEdit(message, reply);
      return;
    }
    this.editMode = null;

    // One of the bot's own messages (an original, a proposal) sent back to it is not new material.
    const origin = message.forward_origin;
    if (origin?.type === "user" && origin.sender_user !== undefined && origin.sender_user.id === this.engine.botId()) {
      await reply("Это моё собственное сообщение: этот сюжет уже в работе. Чтобы подготовить пост, перешлите исходный пост из канала.");
      return;
    }
    this.bufferMaterial(chatId, message, reply);
  }

  private bufferMaterial(chatId: number, message: TgMessage, reply: (html: string, keyboard?: InlineKeyboard) => Promise<unknown>): void {
    let buffer = this.materialBuffers.get(chatId);
    if (buffer === undefined) {
      buffer = { messages: [], startedAt: Date.now(), timer: setTimeout(() => undefined, 0), reply };
      this.materialBuffers.set(chatId, buffer);
    }
    clearTimeout(buffer.timer);
    buffer.messages.push(message);
    const album = buffer.messages.some((item) => item.media_group_id !== undefined);
    const quiet = album ? ALBUM_QUIET_MS : MATERIAL_QUIET_MS;
    const cap = album ? ALBUM_MAX_MS : MATERIAL_MAX_MS;
    const wait = Math.max(0, Math.min(quiet, cap - (Date.now() - buffer.startedAt)));
    buffer.timer = setTimeout(() => this.flushBuffer(chatId), wait);
  }

  private flushBuffer(chatId: number, signal?: AbortSignal): Promise<void> {
    const done = this.materialBuffers.get(chatId);
    this.materialBuffers.delete(chatId);
    if (done === undefined) return Promise.resolve();
    clearTimeout(done.timer);
    const work = (async () => {
      for (const unit of groupMaterial(done.messages)) {
        await this.acceptUnit(unit, done.reply, signal).catch((cause: unknown) => {
          this.engine.log("error", "bot", `Не удалось принять пересланное: ${errorMessage(cause)}`);
        });
      }
    })();
    this.flushing.add(work);
    void work.finally(() => this.flushing.delete(work));
    return work;
  }

  /** Answers everything still gathering, at once, before the bot stops: Telegram will not send it again. */
  async flushPending(): Promise<void> {
    const signal = AbortSignal.timeout(5000);
    for (const chatId of [...this.materialBuffers.keys()]) void this.flushBuffer(chatId, signal);
    await Promise.allSettled([...this.flushing]);
  }

  /** One post's messages: the late rest of an album already taken joins it quietly, anything else is new material. */
  private async acceptUnit(unit: TgMessage[], reply: (html: string, keyboard?: InlineKeyboard) => Promise<unknown>, signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    for (const [group, entry] of this.recentAlbums) if (now - entry.at > 3 * 60_000) this.recentAlbums.delete(group);
    const group = unit.find((item) => item.media_group_id !== undefined)?.media_group_id;
    const earlier = group === undefined ? undefined : this.recentAlbums.get(group);
    if (earlier !== undefined && !unit.some(hasText)) {
      const media = unit.flatMap(messageMedia);
      if (this.engine.appendManualMedia(earlier.storyId, media)) return;
    }
    const storyId = await this.acceptMaterial(unit, reply, signal);
    if (storyId !== null && group !== undefined) this.recentAlbums.set(group, { storyId, at: now });
  }

  private async handleCommand(
    text: string,
    reply: (html: string, keyboard?: InlineKeyboard) => Promise<unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    const [rawCommand, ...rest] = text.split(/\s+/u);
    const command = (rawCommand ?? "").replace(/@.*$/u, "").toLowerCase();
    const argument = rest.join(" ").trim();
    try {
      switch (command) {
        case "/help":
          await reply(help((await this.engine.config()).editorial.reviewDrafts));
          return;
        case "/cancel":
          this.editMode = null;
          await reply("Хорошо, правку отменил.");
          return;
        case "/status": {
          const overview = await this.engine.overview("");
          const counts = overview.counts;
          const lines = [
            `<b>Состояние</b>`,
            `Источников: ${overview.sources.enabled} из ${overview.sources.total}${overview.sources.failing > 0 ? `, не читается: ${overview.sources.failing}` : ""}`,
            `Последний сбор: ${overview.collector.lastRunAt === null ? "ещё не было" : new Date(overview.collector.lastRunAt).toLocaleString("ru-RU")}`,
            (await this.engine.config()).editorial.reviewDrafts
              ? `Ждут разбора: ${overview.newPosts}, ждут черновика: ${counts.candidate ?? 0}, ждут решения: ${counts.proposed ?? 0}`
              : `Ждут разбора: ${overview.newPosts}, ждут решения: ${(counts.candidate ?? 0) + (counts.proposed ?? 0)}`,
            `Опубликовано: ${counts.published ?? 0}, отклонено: ${counts.rejected ?? 0}, отсеяно: ${counts.filtered ?? 0}${(counts.failed ?? 0) > 0 ? `, не удалось подготовить: ${counts.failed}` : ""}`,
          ];
          for (const problem of overview.problems) lines.push(`⚠️ ${escapeHtml(problem)}`);
          await reply(lines.join("\n"));
          return;
        }
        case "/sources": {
          const sources = this.engine.listSources();
          if (sources.length === 0) {
            await reply("Список пуст. Добавьте канал: /add @канал");
            return;
          }
          const lines = sources.map((source) => {
            const state = !source.enabled ? " — на паузе" : source.lastError !== null ? ` — ошибка: ${escapeHtml(truncate(source.lastError, 80))}` : "";
            return `@${source.handle}${source.title === null ? "" : ` (${escapeHtml(truncate(source.title, 40))})`}${state}`;
          });
          await reply(`<b>Источники (${sources.length})</b>\n${lines.join("\n")}`);
          return;
        }
        case "/add": {
          if (argument === "") {
            await reply("Напишите так: /add @канал или /add https://t.me/канал");
            return;
          }
          const added: string[] = [];
          const failed: string[] = [];
          for (const item of argument.split(/[\s,]+/u).filter(Boolean).slice(0, 20)) {
            try {
              const source = await this.engine.addSource(item, signal);
              added.push(`@${source.handle}${source.title === null ? "" : ` (${escapeHtml(truncate(source.title, 40))})`}`);
            } catch (cause) {
              failed.push(`${escapeHtml(item)}: ${escapeHtml(errorMessage(cause))}`);
            }
          }
          const lines: string[] = [];
          if (added.length > 0) lines.push(`Добавил: ${added.join(", ")}`);
          if (failed.length > 0) lines.push(`Не получилось:\n${failed.join("\n")}`);
          await reply(lines.join("\n"));
          return;
        }
        case "/remove":
          await this.engine.removeSource(argument);
          await reply(`Убрал ${escapeHtml(argument)}.`);
          return;
        case "/pause":
          await this.engine.setSourceEnabled(argument, false);
          await reply(`Поставил ${escapeHtml(argument)} на паузу.`);
          return;
        case "/resume":
          await this.engine.setSourceEnabled(argument, true);
          await reply(`Вернул ${escapeHtml(argument)}.`);
          return;
        case "/collect":
          this.engine.kickCollector();
          await reply("Проверяю каналы. Если появится что-то стоящее, пришлю.");
          return;
        case "/queue": {
          const config = await this.engine.config();
          if (!config.editorial.reviewDrafts) {
            // Each waiting story is its post with Принять/Отклонить: take the old message away and send it again at the bottom.
            const waiting = this.engine.store
              .listStories({ statuses: ["candidate", "proposed"], limit: 20, offset: 0 })
              .filter((story) => story.approved === 0 && story.source_message_id !== 0 && story.proposal_message_ids === null);
            if (waiting.length === 0) {
              await reply("Сейчас ничего не ждёт решения.");
              return;
            }
            const api = this.engine.api(config);
            let kept = 0;
            for (const listed of waiting) {
              // Read again: a card may have been sent or a decision made meanwhile. One with no card yet is sent anyway.
              const story = this.engine.store.getStory(listed.id);
              if (story === undefined || story.approved !== 0 || story.source_message_id === null || story.source_message_id <= 0) continue;
              if (story.status !== "candidate" && story.status !== "proposed") continue;
              if (api === null || !(await this.takeAway(api, story))) {
                kept += 1;
                continue;
              }
              this.engine.store.forgetCard(story.id, story.source_message_id);
            }
            this.engine.kickPipeline();
            await reply(
              kept === 0
                ? `Ждут решения: ${waiting.length}. Присылаю ещё раз.`
                : `Ждут решения: ${waiting.length}. Telegram не дал убрать карточки (${kept}), они остаются выше в чате; повторите /queue позже.`,
            );
            return;
          }
          const waiting = this.engine.listStories({ statuses: ["proposed"], limit: 20 });
          if (waiting.length === 0) {
            await reply("Сейчас ничего не ждёт решения.");
            return;
          }
          // Send them again: old messages with buttons may be far up the chat.
          for (const story of waiting) {
            this.engine.store.updateStory(story.id, { proposal_chat_id: null, proposal_message_ids: null });
          }
          this.engine.kickPipeline();
          await reply(`Ждут решения: ${waiting.length}. Присылаю ещё раз.`);
          return;
        }
        default:
          await reply("Не знаю такой команды. /help — что я умею.");
      }
    } catch (cause) {
      if (signal.aborted) return;
      await reply(`⚠️ ${escapeHtml(errorMessage(cause))}`);
    }
  }

  private async applyEdit(message: TgMessage, reply: (html: string) => Promise<unknown>): Promise<void> {
    const mode = this.editMode;
    if (mode === null) return;
    const text = message.text ?? message.caption ?? "";
    if (text.trim() === "") {
      await reply("Нужен текст. /cancel — выйти из правки.");
      return;
    }
    this.editMode = null;
    try {
      if (mode.mode === "instruction") {
        this.engine.requestRewrite(mode.storyId, truncate(text.trim(), 1000));
        await reply(`Принял. Переписываю №${mode.storyId}, пришлю новый вариант.`);
      } else {
        await this.engine.setDraft(mode.storyId, entitiesToHtml(text, message.entities ?? message.caption_entities ?? []));
        await reply(`Текст №${mode.storyId} заменил, сейчас пришлю, как он будет выглядеть.`);
      }
    } catch (cause) {
      await reply(`⚠️ ${escapeHtml(errorMessage(cause))}`);
    }
  }

  /** One message, or the messages of one album, sent or forwarded by the owner as material for a post. */
  private async acceptMaterial(
    messages: TgMessage[],
    reply: (html: string, keyboard?: InlineKeyboard) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<number | null> {
    const ordered = [...messages].sort((left, right) => originIdOf(left) - originIdOf(right));
    const withText = ordered.find((item) => messageText(item).text.trim() !== "") ?? (ordered[0] as TgMessage);
    let { text, links } = messageText(withText);
    const media: StoredMedia[] = ordered.flatMap(messageMedia).slice(0, 10);
    const firstOrigin = ordered.find((item) => item.forward_origin !== undefined)?.forward_origin;
    const channelName = firstOrigin?.type === "channel" ? firstOrigin.chat?.username : undefined;
    let originalId: number | null = null;
    let lookupError: string | null = null;
    if (text.trim().length < MIN_TEXT && channelName !== undefined) {
      // Telegram gave the bot no text (or only the picture of a post): read the post itself in its channel.
      const ids = ordered.map(originIdOf);
      const original = await this.engine.findChannelPost(channelName, Math.min(...ids), Math.max(...ids), signal).catch((cause: unknown) => {
        lookupError = errorMessage(cause);
        return null;
      });
      if (original !== null && original.text.trim().length >= MIN_TEXT) {
        text = original.text;
        links = original.links;
        originalId = original.id;
        if (media.length === 0) media.push(...original.media);
      }
    }
    if (text.trim().length < MIN_TEXT) {
      this.engine.log(
        "warn",
        "manual",
        `Пересланное не принято: нет текста${lookupError === null ? "" : ` (канал не открылся: ${lookupError})`}. Пришло: ${describeMaterial(ordered)}`,
      );
      await reply(
        channelName === undefined
          ? "Здесь почти нет текста, писать пост не из чего. Перешлите пост с текстом или пришлите ссылку с описанием."
          : lookupError !== null
            ? `В пересланном нет текста, а открыть пост в @${escapeHtml(channelName)} не удалось: ${escapeHtml(truncate(lookupError, 160))}. Перешлите пост вместе с текстом или пришлите ссылку с описанием.`
            : `В пересланном нет текста, и в самом посте @${escapeHtml(channelName)} его нет. Перешлите пост вместе с текстом или пришлите ссылку с описанием.`,
      );
      return null;
    }
    const origin = withText.forward_origin ?? firstOrigin;
    const fromChannel = origin?.type === "channel" && origin.chat !== undefined;
    const username = fromChannel ? origin.chat?.username?.toLowerCase() : undefined;
    const sourceHandle = fromChannel ? (username ?? `c${Math.abs(origin.chat?.id ?? 0)}`) : "manual";
    const msgId = originalId ?? (fromChannel && origin.message_id !== undefined ? origin.message_id : withText.message_id);
    const result = this.engine.acceptManual({
      sourceHandle,
      msgId,
      url: username === undefined ? "" : `https://t.me/${username}/${msgId}`,
      postedAt: new Date((origin?.date ?? withText.date) * 1000).toISOString(),
      text,
      links,
      media,
      fingerprint: fingerprint(text),
    });
    const simple = !(await this.engine.config()).editorial.reviewDrafts;
    const chatId = messages[0]?.chat.id;
    if (result.kind === "known") {
      const story = result.story;
      if (simple && (story.status === "proposed" || story.status === "publishing")) {
        if (story.approved === 1 || story.status === "publishing") {
          await reply(`№${story.id} уже принят: пишу пост и публикую.`);
          return story.id;
        }
        // Waiting for the decision: its old messages go, and this answer becomes its card.
        const api = this.engine.api(await this.engine.config());
        if (api === null || !(await this.takeAway(api, story)) || !this.engine.store.forgetMessages(story.id)) {
          await reply(`№${story.id} уже ждёт решения, его сообщение выше в чате.`);
          return story.id;
        }
        await this.answerWithCard(story.id, chatId, `№${story.id}: «${escapeHtml(truncate(text.replace(/\s+/gu, " ").trim(), 90))}»\nЭто уже ждёт решения. Опубликовать в канал?`, reply);
        return story.id;
      }
      if (story.status === "published" || story.status === "own") {
        await reply(`Похоже, это уже есть на канале${story.published_url === null ? "" : `: ${escapeHtml(story.published_url)}`}\n«${escapeHtml(truncate(story.title, 120))}»`);
      } else if (story.status === "rejected") {
        await reply(`Вы уже отклоняли это как №${story.id}${story.decision_reason === null ? "" : ` (${escapeHtml(story.decision_reason)})`}.`, [
          [{ text: "Вернуть в работу", callback_data: `rs:${story.id}@${this.tag()}` }],
        ]);
      } else {
        this.engine.store.updateStory(story.id, { proposal_chat_id: null, proposal_message_ids: null });
        this.engine.kickPipeline();
        await reply(`Это уже ждёт решения как №${story.id}. Присылаю ещё раз.`);
      }
      return story.id;
    }
    const warning =
      result.similar === null
        ? ""
        : `\nПохожее уже было на канале: «${escapeHtml(truncate(result.similar.title, 100))}»${result.similar.published_url === null ? "" : ` ${escapeHtml(result.similar.published_url)}`}`;
    if (simple) {
      const current = this.engine.store.getStory(result.storyId);
      if (current?.approved === 1) {
        // Already accepted and on its way: no second card.
        await reply(`№${result.storyId} уже принят: пишу пост и публикую.`);
        return result.storyId;
      }
      if (current !== undefined && current.source_message_id !== null && current.source_message_id > 0) {
        // It already has a card further up: that one goes, and this answer takes its place.
        const api = this.engine.api(await this.engine.config());
        if (api === null || !(await this.takeAway(api, current))) {
          await reply(`№${current.id} уже ждёт решения, его карточка выше в чате.`);
          return current.id;
        }
        this.engine.store.forgetCard(current.id, current.source_message_id);
      }
      await this.answerWithCard(result.storyId, chatId, `№${result.storyId}: «${escapeHtml(truncate(text.replace(/\s+/gu, " ").trim(), 90))}»${warning}\nОпубликовать в канал?`, reply);
      return result.storyId;
    }
    await reply(`Принял, готовлю пост №${result.storyId}.${warning}`);
    return result.storyId;
  }
}
