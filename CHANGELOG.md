# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.2.2] - 2026-12-02

### Added

- Telegram's rich formatted posts (blocks: headings, lists, quotes, tables, photos, videos, collages). The Bot API gives them as `rich_message` with no text or caption; the web preview shows only "Please open Telegram to view this post". Hand-forwarded rich posts are now read with their text, links and media; in source channels they are read through the Telegram account before the filter, so they are no longer skipped as "no text". While the account can be used, such a post waits for it (up to half an hour, three tries spaced out) and ordinary posts go on meanwhile; without an account it is skipped with a reason that says so. Hand-forwarding one that was stored empty fills in its text. Nested lists and map blocks are kept readable.

### Fixed

- The bot's own message (an original or a proposal) forwarded back to it is no longer taken as new material.

## [1.2.1] - 2026-12-02

### Fixed

- Forwarded posts that have text and media were sometimes refused with "almost no text". The bot now gathers forwarded messages for two seconds and sorts them into posts: an album, even one that arrives in parts after a lost connection, is one post, and a picture forwarded apart from its text joins that text. If Telegram still gives the bot no text, it reads the post in its public channel. A refusal now records in the log what arrived (kinds and sizes, not content).
- A picture joins only the text posted at the same moment next to it; forwards from different people are never merged; a forward with no text anywhere is refused instead of borrowing a neighbouring post's text.
- The rest of an album that arrives late joins the post already taken, without a second answer.
- Forwards still being gathered when the bot stops are answered first instead of being lost.
- GIFs and files in hand-forwarded posts are kept.

### Changed

- The "another program is polling this bot" warning now points out that the token may have leaked and how to replace it.

## [1.2.0] - 2026-11-23

### Added

- Optional Telegram account for media, as in Telethon scripts: before the draft, the account forwards the source post (with its whole album) to the bot, which keeps Telegram's file ids; the forwarded copy is deleted at once. Large videos, every album item, GIFs and files are attached and published, whatever their size.
- Sign-in on the settings page (api_id, api_hash, phone, code, cloud password) and `newsdesk account login | status | logout | import-telethon` in the script; `bb newsdesk account status | logout` in bb.
- GIFs and files can be sent and published; albums of files are supported.

### Changed

- An album with one item the web preview cannot give keeps the rest instead of dropping all media.

## [1.1.0] - 2026-11-23

### Added

- The original news first: as soon as a story passes the filter, the bot sends the owner the original post (source, title, text, link with its picture) with a Reject button, before the draft is written. Rejecting it there skips the draft.
- The draft preview is sent as a reply to that original.

### Changed

- No daily quota: every story that passes the filter is drafted and sent at once. The `editorial.maxProposalsPerDay` setting is gone; configs that still have it load as before.
- After a decision the original news is deleted together with the preview and the buttons.

### Fixed

- A story rejected while its draft was being written no longer comes back as a proposal.

## [1.0.0] - 2026-11-21

First public release. The repository was briefly published as `AiXenix-Telegram-Scrapper-AI`; old links redirect here.

### Added

- Collector for public Telegram channels through `t.me/s/<channel>`, with a cursor per channel; new channels and a reset start from the present moment.
- Repeat detection by news hook: follow-ups about a published, proposed or rejected story are recorded in the filtered list with the story they repeat.
- "Propose all news" mode (default) and a stricter mode that also filters by channel topic and score.
- Drafts in the channel's voice with the source's links and media, Telegram HTML sanitizing and length limits.
- Telegram bot: preview plus Publish, Reject (with reasons), Another variant and Edit buttons; decided proposals collapse into one outcome line; owner pairing with a one-time code; forwarded posts drafted out of turn; source management commands.
- bb plugin with an admin page (queue, sources, history, filtered list, settings, status) and the `bb newsdesk` command.
- Standalone script for Windows, Linux and macOS built from the same code, with launchers and a single config file.
- Model backends: hidden bb threads on the Codex provider, a bb server over HTTP, any OpenAI-compatible API.
- Clean start (reset) from the admin page, `bb newsdesk reset --yes` and `newsdesk reset --yes`.
- Tests: unit tests, an end-to-end scenario with a strict fake Telegram, and a live scenario script.

[Unreleased]: https://github.com/AiXenix/AiXenix-Telegram-Scraper-AI/compare/v1.2.2...HEAD
[1.2.2]: https://github.com/AiXenix/AiXenix-Telegram-Scraper-AI/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/AiXenix/AiXenix-Telegram-Scraper-AI/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/AiXenix/AiXenix-Telegram-Scraper-AI/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/AiXenix/AiXenix-Telegram-Scraper-AI/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/AiXenix/AiXenix-Telegram-Scraper-AI/releases/tag/v1.0.0
