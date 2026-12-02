// Telegram's rich formatted messages (Bot API RichMessage): a post made of
// blocks (paragraphs, headings, lists, quotes, tables, photos, videos,
// collages) instead of a text with entities. Neither the web preview nor the
// account's older protocol layer shows their content; the Bot API does. This
// turns one into what the rest of the service works with: plain text for the
// models, its links, and its media.
import type { StoredMedia } from "./pipeline.ts";

export interface RichMessage {
  blocks?: unknown[];
  is_rtl?: boolean;
}

export interface RichContent {
  text: string;
  links: string[];
  media: StoredMedia[];
}

type Node = Record<string, unknown>;

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function largestPhoto(sizes: unknown): string | null {
  if (!Array.isArray(sizes) || sizes.length === 0) return null;
  const last = sizes[sizes.length - 1];
  return isNode(last) && typeof last.file_id === "string" ? last.file_id : null;
}

function fileId(value: unknown): string | null {
  return isNode(value) && typeof value.file_id === "string" ? value.file_id : null;
}

class Collector {
  readonly links: string[] = [];
  readonly media: StoredMedia[] = [];

  /** A RichText: a string, an array of RichText, or a typed node with nested text. */
  text(value: unknown): string {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map((part) => this.text(part)).join("");
    if (!isNode(value)) return "";
    switch (value.type) {
      case "url": {
        const label = this.text(value.text);
        const url = typeof value.url === "string" ? value.url : "";
        if (url === "" || !/^https?:\/\//iu.test(url)) return label;
        this.links.push(url);
        const bare = (item: string) => item.replace(/^https?:\/\//iu, "").replace(/\/$/u, "");
        return label === "" || bare(label) === bare(url) ? url : `${label} (${url})`;
      }
      case "custom_emoji":
        return typeof value.alternative_text === "string" ? value.alternative_text : "";
      case "mathematical_expression":
        return typeof value.expression === "string" ? value.expression : "";
      case "button": {
        const button = isNode(value.button) ? value.button : {};
        const label = this.text(button.text);
        if (typeof button.url === "string" && /^https?:\/\//iu.test(button.url)) {
          this.links.push(button.url);
          return `${label} (${button.url})`;
        }
        return label;
      }
      case "anchor":
        return "";
      default:
        return this.text(value.text);
    }
  }

  caption(value: unknown): string {
    if (!isNode(value)) return "";
    return [this.text(value.text), this.text(value.credit)].filter((part) => part.trim() !== "").join(" — ");
  }

  /** Blocks to paragraphs; media blocks give their file and their caption. */
  blocks(value: unknown, depth = 0): string[] {
    if (!Array.isArray(value) || depth > 8) return [];
    const out: string[] = [];
    for (const block of value) {
      if (!isNode(block)) continue;
      switch (block.type) {
        case "paragraph":
        case "pre":
        case "footer":
        case "pullquote":
          out.push(this.text(block.text));
          if (block.type === "pullquote" && block.credit !== undefined) out.push(this.text(block.credit));
          break;
        case "heading":
          out.push(this.text(block.text));
          break;
        case "list": {
          const items = Array.isArray(block.items) ? block.items : [];
          const lines = items.filter(isNode).map((item) => {
            const label = typeof item.label === "string" && item.label !== "" ? item.label : "•";
            const [first = "", ...rest] = this.blocks(item.blocks, depth + 1);
            // A nested list or a second paragraph goes on its own indented lines under the item.
            const tail = rest.flatMap((part) => part.split("\n")).map((line) => `   ${line}`);
            const [head = "", ...firstRest] = first.split("\n");
            return [`${label} ${head}`.trimEnd(), ...firstRest.map((line) => `   ${line}`), ...tail].join("\n");
          });
          out.push(lines.join("\n"));
          break;
        }
        case "blockquote":
        case "expandable_blockquote":
          out.push(...this.blocks(block.blocks, depth + 1));
          if (block.credit !== undefined) out.push(this.text(block.credit));
          break;
        case "details":
          out.push(this.text(block.summary), ...this.blocks(block.blocks, depth + 1));
          break;
        case "collage":
        case "slideshow":
          out.push(...this.blocks(block.blocks, depth + 1), this.caption(block.caption));
          break;
        case "table": {
          const rows = Array.isArray(block.cells) ? block.cells : [];
          out.push(
            rows
              .filter(Array.isArray)
              .map((row) => (row as unknown[]).filter(isNode).map((cell) => this.text(cell.text)).join(" | "))
              .join("\n"),
            this.text(block.caption),
          );
          break;
        }
        case "buttons": {
          const buttons = Array.isArray(block.buttons) ? block.buttons : [];
          out.push(buttons.map((button) => this.text({ type: "button", button })).filter((part) => part !== "").join(" · "));
          break;
        }
        case "photo": {
          const id = largestPhoto(block.photo);
          if (id !== null) this.media.push({ kind: "photo", url: null, fileId: id });
          out.push(this.caption(block.caption));
          break;
        }
        case "video":
        case "animation":
        case "document": {
          const id = fileId(block[block.type as string]);
          if (id !== null) this.media.push({ kind: block.type as "video" | "animation" | "document", url: null, fileId: id });
          out.push(this.caption(block.caption));
          break;
        }
        case "map": {
          const location = isNode(block.location) ? block.location : {};
          const lat = typeof location.latitude === "number" ? location.latitude : null;
          const lon = typeof location.longitude === "number" ? location.longitude : null;
          if (lat !== null && lon !== null) {
            const url = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}`;
            this.links.push(url);
            out.push(`Карта: ${lat.toFixed(5)}, ${lon.toFixed(5)} (${url})`);
          }
          out.push(this.caption(block.caption));
          break;
        }
        case "audio":
        case "voice_note":
          out.push(this.caption(block.caption));
          break;
        case "mathematical_expression":
          out.push(typeof block.expression === "string" ? block.expression : "");
          break;
        default:
          // A block type added later: keep whatever text it carries.
          if (block.text !== undefined) out.push(this.text(block.text));
          if (Array.isArray(block.blocks)) out.push(...this.blocks(block.blocks, depth + 1));
      }
    }
    return out.filter((part) => part.trim() !== "");
  }
}

/** The text, links and media of a rich formatted message. */
export function richToContent(message: RichMessage | null | undefined): RichContent {
  if (message === null || message === undefined) return { text: "", links: [], media: [] };
  const collector = new Collector();
  const text = collector
    .blocks(message.blocks)
    .join("\n\n")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return { text, links: [...new Set(collector.links)], media: collector.media.slice(0, 10) };
}
