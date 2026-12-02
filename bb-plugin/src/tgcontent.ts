// What a Telegram message (as the Bot API delivers it) carries for a post:
// its text with links, and its media. One place for the bot (hand-forwarded
// material) and the engine (posts the account forwards), so both read plain
// text, captions and rich formatted messages the same way.
import type { StoredMedia } from "./pipeline.ts";
import { richToContent } from "./rich.ts";
import type { TgMessage, TgMessageEntity } from "./telegram.ts";

/** Plain text for the model, with hidden link addresses written out after their labels. */
export function entitiesToPlain(text: string, entities: TgMessageEntity[]): { text: string; links: string[] } {
  const links: string[] = [];
  const hidden = entities
    .filter((entity) => entity.type === "text_link" && entity.url)
    .sort((left, right) => right.offset - left.offset);
  let result = text;
  for (const entity of hidden) {
    const end = entity.offset + entity.length;
    result = `${result.slice(0, end)} (${entity.url})${result.slice(end)}`;
    links.push(entity.url as string);
  }
  for (const entity of entities) {
    if (entity.type === "url") links.push(text.slice(entity.offset, entity.offset + entity.length));
  }
  return { text: result, links: links.map((link) => (/^https?:\/\//iu.test(link) ? link : `https://${link}`)) };
}

/** The message's text and links: a plain text, a caption, or a rich formatted message. */
export function messageText(message: TgMessage): { text: string; links: string[] } {
  const raw = message.text ?? message.caption;
  if (raw !== undefined && raw.trim() !== "") return entitiesToPlain(raw, message.entities ?? message.caption_entities ?? []);
  if (message.rich_message !== undefined) {
    const rich = richToContent(message.rich_message);
    return { text: rich.text, links: rich.links };
  }
  return { text: raw ?? "", links: [] };
}

/** Every photo, video, GIF or file the message carries, as the bot can send it again. */
export function messageMedia(message: TgMessage): StoredMedia[] {
  if (message.photo !== undefined && message.photo.length > 0) {
    return [{ kind: "photo", url: null, fileId: (message.photo[message.photo.length - 1] as { file_id: string }).file_id }];
  }
  if (message.video !== undefined) return [{ kind: "video", url: null, fileId: message.video.file_id }];
  if (message.animation !== undefined) return [{ kind: "animation", url: null, fileId: message.animation.file_id }];
  if (message.document !== undefined) return [{ kind: "document", url: null, fileId: message.document.file_id }];
  if (message.rich_message !== undefined) return richToContent(message.rich_message).media;
  return [];
}
