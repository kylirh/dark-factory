# Dark Factory on kylir.com

[Open the dashboard](https://kylir.com/factory/) · [Download the iPhone widget](https://kylir.com/Dark-Factory.scriptable) · [Read the widget code](https://kylir.com/Dark-Factory.js)

Everyone can read the dashboard, including the work queue, past activity, reported tokens and subscription percentages. Only the publisher on the Mac can update the database. There are no remote controls, inbound tunnels or credentials on the site.

## Connect Firebase once

Use a new dedicated project. The rules below replace the database's entire ruleset. The current site and widget work from a dated public snapshot until setup finishes. The snapshot remains public in Git history after connecting.

1. In the [Firebase console](https://console.firebase.google.com/), create a project. Stay on Spark without adding billing. Analytics is unnecessary. Register a Web app in Project settings and copy the Web API key (`apiKey`). No SDK installation or Hosting setup is needed.
2. Open [Authentication](https://firebase.google.com/docs/auth/web/password-auth), enable Email/Password, then add one dedicated publisher user under Users. Use a unique password and copy that user's UID. The publisher signs in once on your Mac. Visitors never sign in.
3. Create a [Realtime Database](https://firebase.google.com/docs/database/web/start) in locked mode. Copy the database root URL, including https, without a path. Use the exact regional URL shown in the console.
4. In Terminal on the Mac, replace `YOUR_PUBLISHER_UID` below with the UID from step 2. This copies the complete database rules to the clipboard.

```sh
cd ~/Code/dark-factory
node firebase-rules.mts YOUR_PUBLISHER_UID | pbcopy
```

5. In Realtime Database → Rules, replace the editor contents with the clipboard and click **Publish**. Public reads are intentional only under `/factory`. The root is closed. Do not enable test mode.
6. With the website checkout on a clean, current main branch, run the following in the same Terminal. Enter the database URL, API key, publisher email and password one at a time. Input is hidden. Do not send credentials in chat.

```sh
node publish.mts setup --deploy
```

Setup signs in, publishes a real snapshot, verifies an anonymous read, installs a per-user LaunchAgent and pushes only the public URL file in the sibling `kylirh.github.io` repository. The password is never saved. The renewable login lives in `~/.config/dark-factory/publisher.json` with owner-only permissions. Protect this file like a password. Without `--deploy`, setup writes the URL locally for manual deployment. If the website push fails, verify the sibling checkout and deploy only `public/factory-source.json`.

7. After [GitHub Pages deployment](https://github.com/kylirh/kylirh.github.io/actions), reload the dashboard and check for **Live updates**. To refresh the initial subscription readings, run `node publish.mts balances`. This asks the local CLIs for usage without submitting any prompts. Otherwise readings update from factory jobs and morning briefings. Each provider has its own reading time.

## Add the iPhone widget

Install [Scriptable](https://scriptable.app/) and open the dashboard in Safari. Download the widget and open or share the file with Scriptable. If iOS does not offer import, copy [the plain script](https://kylir.com/Dark-Factory.js) into a new Scriptable script called Dark Factory. Run it once to preview. Add a Scriptable widget to the Home Screen, choose Edit Widget, then select Dark Factory. Medium shows all four balances. Large adds items needing attention. Tap it to open the dashboard.

The widget requests a refresh after 15 minutes. [iOS decides actual refresh times](https://scriptable.app/docs/reference/listwidget/). The widget retains its last valid report offline. Percentages are remaining five-hour and weekly allowances, with weekly only for Grok. A dash means no reading. A plus sign after tokens means some calls lacked usage data.

## Operation and verification

- `node public-feed.mts` prints what the Mac will publish. Inspect this before connecting a different project. Only the mapped sibling Dark War repository and this factory contribute job details. Curated titles fall back to issue numbers for new work. Never add prompts, arbitrary errors, local paths or raw CLI output. Provider totals reflect local job records, including calls outside the displayed list.
- The publisher watches job metadata independently from the runner. It combines changes within ten seconds, reconciles every minute, sends a heartbeat about every five minutes and backs off after failures. A snapshot replaces the previous state. The report can skip very short transitions. No event history database or model calls are required.
- The latest 50 jobs prioritize active work, the queue and review holds. The seven-day chart counts starts among those jobs in the viewer's timezone. A verified merge requires local main commit evidence. Public viewers use a [Realtime Database event stream](https://firebase.google.com/docs/database/rest/retrieve-data) and reconnect after interruptions. After 12 minutes without an update, the display indicates last known state. Saved snapshots are dated. Monitor Firebase usage because public reads consume bandwidth and connections.
- Run `node publish.mts once` for an immediate update. Check `launchctl print gui/$(id -u)/local.dark-factory.publisher` and `runs/publisher.log` if it stops. The user must be logged in and the Mac awake to publish. If Node moves, rerun setup. The dashboard cannot start or stop builds.
- To stop publishing, run `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/local.dark-factory.publisher.plist` and move that plist out of LaunchAgents. Revoke the publisher login and remove the local credential file if retiring it. To withdraw public data, also close database reads and remove the static assets and cached copies where possible. Previously downloaded copies cannot be recalled.
- [Firebase security rules](https://firebase.google.com/docs/database/security/) authenticate the publisher and bound accepted fields, sizes and timestamps. Keep the Mac clock synchronized. The publisher refuses redirects on authenticated requests. Use a key compatible with the [Firebase Auth REST API](https://firebase.google.com/docs/reference/rest/auth/) and review [API key restrictions](https://firebase.google.com/docs/projects/api-keys).
