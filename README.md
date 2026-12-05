# wacli

Chat with your WhatsApp contacts from the terminal. It logs in as a **linked device** (like WhatsApp Web)
by scanning a QR code, using [Baileys](https://github.com/WhiskeySockets/Baileys).

> ⚠️ Baileys is an unofficial client. Use it for normal personal chatting; bulk or spam messaging can get a number banned.

## Install

Node.js 22.9 or newer.

```bash
npm install -g @bhanulabs/wacli
wacli
```

Or try it without installing: `npx @bhanulabs/wacli`.

From source:

```bash
git clone https://github.com/bhanu-mantri/wacli.git
cd wacli
npm install
npm start            # or: npm link, to get the wacli command
```

## Logging in

1. Run `wacli`. A QR code appears in the terminal.
2. On your phone: WhatsApp → **Settings** (iPhone) or **⋮** (Android) → **Linked devices** → **Link a device**, and scan it.
3. The chat screen opens. Your recent chats are synced from the phone over the first minute or so.

The session is saved, so later runs log straight in. If the QR doesn't scan well in your terminal
(small window, odd font), use `wacli --pair 919876543210` (your own number) and enter the code it shows under
**Link with phone number instead** on the phone.

## Screen

```
 wacli  ● Me +91…                                     F1 help · Tab switch · Ctrl+C quit
 Chats (4)                    │ Alice Kumar  +919876543210  typing…
──────────────────────────────│──────────────────────────────────────────────────────
▌ Alice Kumar        11:10 am │                         Today
  📷 Photo: the menu          │ Hi! Are we still on for dinner tonight?  10:41 am
  Bob 🎸            Yesterday │
  ✓✓ Yes!! what a finish … 3  │                       Yes, 8pm works.  10:46 am ✓✓
──────────────────────────────────────────────────────────────────────────────────────
› Message Alice Kumar
```

Left: chats, newest first, with unread counts. Right: the conversation (yours on the right, with ✓ sent,
✓✓ delivered, blue ✓✓ read). Bottom: the message box. In a terminal narrower than 70 columns you see one side at a time.

## Keys

| Key | |
|---|---|
| Tab | switch between the chat list and the message box |
| ↑ / ↓ | choose a chat (list) or scroll messages (message box) |
| Enter | open the chat / send the message |
| Ctrl+J | new line in a message (pasted text keeps its line breaks too) |
| drop a file | attach it (see below); Backspace on an empty box removes it |
| Alt+V (Windows) / Ctrl+V (Mac, Linux) | paste a screenshot, copied files, or a GIF (see below) |
| PgUp / PgDn | scroll messages a page |
| Ctrl+N / Ctrl+P | next / previous chat |
| Esc | back to the list, or clear the search |
| ← → Home End, Ctrl+W, Ctrl+U | edit the message |
| F1 | help |
| Ctrl+C | quit |

**Search / new chat:** with the list focused, just type to filter by name or number. Type a full number with
country code (e.g. `919876543210`) and press Enter on **+ New chat with …** to message someone who isn't in the list.

## Sending photos and files

With a chat open, drag files from Explorer (or Finder) onto the wacli window, the same way you drop images into Claude Code.
They appear above the message box:

```
│─ 📎  📷 Screenshot 2026-12-04.png  233 KB   📄 report.pdf  1 KB ──────────
│ › Add a caption (optional) · Enter send · Backspace remove file
```

- Type a caption if you like (it goes with the first file) and press **Enter**.
- **Backspace** in an empty message box removes the last file.
- Pasting a file path, or several quoted paths, works too.
- Attached files stay with their chat if you switch to another one.

How they're sent:

| File | Sent as |
|---|---|
| jpg, png, webp, bmp, tiff, avif | photo (turned upright, resized to at most 2560 px and converted to JPEG, like the phone app does) |
| mp4, 3gp | video (100 MB max) |
| mp3, m4a, aac, ogg, opus, amr | audio (a caption goes as a separate message) |
| anything else, including gif, mov and heic | document, with its file name (2 GB max) |

The terminal only gives wacli the file's path, so a dropped file has to be on this computer.

### Pasting screenshots, GIFs and copied files

In a chat, press the paste key to attach what's on the clipboard:

| | Paste key | How wacli reads the clipboard |
|---|---|---|
| Windows | **Alt+V** | PowerShell (built in) |
| macOS | **Ctrl+V** | osascript (built in) |
| Linux | **Ctrl+V** | `wl-paste` on Wayland or `xclip` on X11: install with `sudo apt install wl-clipboard xclip` (or your distro's equivalent) |

What you can paste:

- **A screenshot or copied image:** Win + Shift + S or PrtScn (Windows), Cmd + Ctrl + Shift + 4 (Mac), Print Screen
  (most Linux desktops), or "Copy image" in a browser. Sent as a photo.
- **Copied files:** from Explorer, Finder, Nautilus, Dolphin and so on. Attached like dropped files.
- **A GIF from GIPHY:** on Windows, press **Win + .**, open the GIF tab and pick one. Nothing appears in the terminal
  (Windows puts the GIF on the clipboard), so then press **Alt+V**. On any OS, "Copy image" on a GIPHY GIF in a browser,
  or a copied GIPHY link, works too. It's sent as a real WhatsApp GIF that loops on the phone:
  WhatsApp GIFs are short MP4 videos, and GIPHY has an MP4 of every GIF, so wacli downloads that.

Why different keys? Windows Terminal keeps Ctrl+V for its own text paste, and with only an image on the clipboard
nothing reaches the app (Claude Code uses Alt+V on Windows for the same reason). Mac and Linux terminals paste with
Cmd+V / Ctrl+Shift+V and pass Ctrl+V through to the app, and Option+V on a Mac types "√". Both keys work everywhere
if your terminal lets them through.

Then add a caption if you like and press Enter, as with dropped files. Downloaded GIFs and pasted images are kept
in `~/.wacli/tmp` only until they're sent or removed.
A `.gif` file from elsewhere is still sent as a document, because turning it into a WhatsApp GIF would need ffmpeg.

## Receiving photos

Photos sent to you download automatically to `~/.wacli/media`. In the chat each one gets a number:

```
 📷 Photo #3: the menu
 /open 3 to view                     11:10 am
```

- **Previews in the chat:** in a terminal that can show images (Windows Terminal 1.22+, WezTerm, foot, mlterm…),
  downloaded photos appear right in the conversation, above their caption, up to 12 lines tall. wacli asks the
  terminal at startup whether it supports this (sixel graphics), so other terminals simply show the text line.
  Turn previews off with `--no-images` or `WACLI_IMAGES=0`. Force them on with `WACLI_IMAGES=1`, e.g. if your terminal supports sixel
  but doesn't say so.
- **Ctrl+O** opens the latest photo in this chat in your normal image viewer (Photos on Windows).
- **`/open 3`** opens photo #3.
- Photos from the history synced at login aren't downloaded up front: `/open` downloads them when you ask.
  WhatsApp only keeps media on its servers for a while, so wacli asks the sender's phone to upload it again if needed.
  Very old ones may no longer be available.
- If a download fails, the line says so, and `/open` tries again.
- Photos you send are saved there too.
- View-once photos are never downloaded. They're meant to be seen once, on the phone.
- Photos older than the last 500 messages of a chat are deleted along with those messages, and `/logout` deletes them all.

## Commands (in the message box)

| Command | |
|---|---|
| `/new 919876543210` | start a chat with a number |
| `/open 3` | open photo #3 of this chat (Ctrl+O: the latest) |
| `/name Mom` | name this chat (only inside wacli; `/name` alone removes it) |
| `/logout` | unlink this device from your phone and delete the saved session and chats |
| `/quit` | exit |
| `//text` | send a message that starts with `/` |

## Sending a message from the command line

Send one message without opening the chat screen, e.g. from a script:

```
wacli --to +919876543210 --msg "On my way"
echo "Build finished" | wacli --to +919876543210
```

It uses the session you linked by running `wacli` on its own, so link your phone that way first.
It connects, sends, prints `Sent to +919876543210` and exits with code 0. If the number isn't on WhatsApp,
you aren't linked, or it can't connect within a minute, it prints why and exits with code 1.
It doesn't show you as "online", and the message appears in the chat the next time you open wacli.
Don't run it while wacli is open in another window: both would use the same login, and WhatsApp allows only one
connection per linked device.

## Options

```
--pair <number>      log in with a code instead of the QR
--no-read-receipts   don't send blue ticks when you open a chat
--invisible          don't show as "online" (you won't see "typing…" from others either)
--no-images          don't show photo previews in the chat
```

By default wacli behaves like WhatsApp Web: you show as online while it runs, the other person sees "typing…"
while you write, and opening a chat marks it read.
Note that while a linked device is online, WhatsApp may not push notifications to your phone.

## What it does and doesn't do

- Direct chats only. Groups, status updates and channels are skipped.
- Text messages are sent and shown in full. You can send photos, videos, audio and files by dropping them in.
  Received photos are downloaded (see above). Videos, voice notes, stickers and documents show as a label with
  their caption (e.g. `🎥 Video: the beach`) and aren't downloaded.
- History: what your phone sends at link time (recent chats), plus everything while wacli runs. Up to 500
  messages per chat are kept.
- Reactions, edits and deletes aren't shown.
- Names come from your phone's address book when WhatsApp shares it, otherwise the person's own WhatsApp name.
  Some contacts appear as "Unknown (hidden number)" until WhatsApp tells us their number; they're merged automatically.

## Files

Everything is in `~/.wacli` (set `WACLI_HOME` to use another folder, e.g. for a second account):

```
auth/        login session. Anyone with this folder can use your WhatsApp: keep it private
store.json   chats, messages and names
media/       downloaded photos (keep private)
wacli.log    errors and connection logs (LOG_LEVEL=debug for more)
```

Code:

```
bin/wacli.js     entry point: options, QR / pairing screens, start and quit
src/whatsapp.js  Baileys connection, reconnects, message parsing, send, read receipts, presence
src/store.js     chats, messages, contact names, hidden-number merging, saving
src/tui.js       the full-screen interface: layout, keys, rendering
src/media.js     dropped files, clipboard paste on Windows / macOS / Linux, photo conversion, photo / video / GIF / document
src/sixel.js     inline photo previews: terminal detection, palette reduction, sixel encoding
src/text.js      text width / wrapping (emoji-aware)
src/config.js    paths and logging
```

## Troubleshooting

- **Garbled lines or misaligned emoji:** use Windows Terminal (not the old console) or another modern terminal. Resize the window to redraw.
- **No photo previews:** run with `LOG_LEVEL=info` and look for the `terminal graphics` line in `~/.wacli/wacli.log`. It shows
  what the terminal answered. If `sixel` is false but your terminal supports it, start with `WACLI_IMAGES=1`.
  If previews overlap the text below them, your terminal is drawing at a different size than it reports. Please [open an issue](https://github.com/bhanu-mantri/wacli/issues), or use `--no-images`.
- **QR too big:** make the window taller or the font smaller, or use `--pair`.
- **"Reconnecting…" that never ends:** quit, delete `~/.wacli/auth`, start again and re-link.
- **Logged out on the phone:** wacli notices, clears the session and shows a new QR.
