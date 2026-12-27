<p align="center"><img src="public/icons/icon-128.png" width="96" alt=""></p>

<h1 align="center">Unofficial Telegram Deletizer</h1>

<p align="center">
  <b>Your Telegram messages, gone when you want them gone.</b><br>
  Clean up your old messages, and let new ones delete themselves.
</p>

<p align="center">
  <img src="docs/screenshots/home.png" width="440" alt="Unofficial Telegram Deletizer main screen: Auto-delete switch with duration options, and Delete everything">
</p>

<p align="center">
  Runs entirely in your browser · No server · Only <i>your</i> messages are touched
</p>

<p align="center"><sub>An unofficial Chromium extension that uses the <a href="https://core.telegram.org/api">Telegram API</a>. Not made by or affiliated with Telegram.</sub></p>

---

## ⏱️ Auto-delete

Flip the switch and pick a time: **1 hour, 1 day, 1 week, 30 days**, or your own. Every message you send after that disappears for everyone once it reaches that age, in all your groups and private chats.

It keeps working while your browser is open, even with the tab closed. If your computer was off, it catches up as soon as it's back online.

## 🧹 Delete everything

Remove your past messages in three steps, seeing exactly what will go before anything is deleted.

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/screenshots/choose.png" alt="Choosing chats, with message counts and a preview"></td>
    <td align="center" width="33%"><img src="docs/screenshots/review.png" alt="Review screen with the total number of messages"></td>
    <td align="center" width="33%"><img src="docs/screenshots/progress.png" alt="Live log of the deletion, chat by chat"></td>
  </tr>
  <tr>
    <td align="center"><b>1. Choose</b><br>See how many messages you have in each chat and preview them. Uncheck chats to keep.</td>
    <td align="center"><b>2. Review</b><br>Check the exact total, then type <code>DELETE</code>.</td>
    <td align="center"><b>3. Watch it go</b><br>A live log, chat by chat. Stop and resume any time.</td>
  </tr>
</table>

When it finishes, auto-delete stays on so your history doesn't pile up again.

## 🛡️ Kept chats

Some conversations matter. Any chat you uncheck is **kept**, and neither feature will ever touch it. Change your kept chats any time from the Auto-delete card.

<p align="center">
  <img src="docs/screenshots/home-dark.png" width="440" alt="Main screen in dark mode">
  <br><sub>Follows your system's light or dark theme.</sub>
</p>

---

## Get started

**1. Install**

1. Download **`unofficial-telegram-deletizer-<version>.zip`** from the [latest release](https://github.com/caioluders/unofficial-telegram-deletizer/releases/latest) and unzip it.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped folder.

**2. Connect your account**

Telegram asks every app to use its own free API key. It takes a minute:

1. Sign in at [my.telegram.org/apps](https://my.telegram.org/apps) and create an app (any name, platform **Desktop**).
2. Click the extension icon and paste the **api_id** and **api_hash**.
3. In Telegram on your phone, open **Settings → Devices → Link Desktop Device** and scan the QR code.

## Good to know

- **Only your messages.** Other people's messages always stay. Deleted messages are removed for everyone.
- **Not covered:** channels, bots, Saved Messages, secret chats, posts made anonymously as a group, and copies elsewhere (forwards, screenshots, downloads).
- **Private and local.** Your login stays in this browser's extension storage and is never synced. **Sign out** turns everything off, ends the session on Telegram and forgets your settings.
- Unofficial: uses the Telegram API, but is not made by or affiliated with Telegram.

---

## Development

Requires Node.js 22+.

```sh
npm install
npm run build          # extension in dist/
npm test               # unit tests
npm run test:browser   # end-to-end test in Chromium
npm run screenshots    # regenerate docs/screenshots/
npm run icons          # render public/icons/icon.svg to PNGs
```

<details>
<summary><b>Project layout and safety rules</b></summary>

| File | Role |
| --- | --- |
| `src/app.js`, `public/` | The page |
| `src/telegram.js` | Telegram adapter; every delete is "for everyone" |
| `src/global-automation.js` | Auto-delete checks across all chats |
| `src/wipe.js` | Delete everything: resumable job, log, counts, previews |
| `src/keep.js` | Kept chats, skipped by both features |
| `src/targeted.js` | Own-message cleanup for one group, search-page checks |
| `src/rate-limit.js` | Paced request queue with saved flood-wait cooldowns |
| `src/background-runner.js` | Service worker: one-minute checks, continues a deletion when the tab is closed |

- Deletes always use `revoke=true`; there is no local-only fallback.
- Every search page is checked for the right chat, sender and ID range before deleting. Anything unexpected stops the run.
- Private chats are cleaned only with sender-filtered deletes of your own messages.
- Kept chats are re-read before each chat, so changes apply mid-run.
- A Web Lock keeps the tab and the background worker from using the session at the same time.

</details>

## License

Public domain ([The Unlicense](LICENSE)). Do whatever you want with it.
