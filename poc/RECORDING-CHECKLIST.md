# Calendar walkthrough: operator recording checklist (about 5 minutes)

Before you start
- The station Chrome profile (`%STATION_PROFILE% (set in station.env)`) is signed in to the **demo** Google
  account (UI language English) and to claude.ai with that account. No other Chrome window uses that profile.
- The demo calendar has the event "AI Signal Demo: Product Launch Review" on Thu 17 Dec 2026 at 10:00.
- Use a demo-only Claude account with no chat history.
- Nothing else may be on the **second monitor** until Chrome closes: the whole screen is recorded.

Start (PowerShell, in the repo folder)
```powershell
npx tsx src/station/capture.ts record --id 2026-12-09-cal
```
Chrome opens full screen on the second monitor at claude.ai. Work slowly: wait about 2 seconds after each
click so viewers can follow. Move the mouse only for the steps below.

1. Wait until the Claude home page has loaded (about 3 s).
2. Sidebar: click **Plugins** (under More if hidden).
3. Click the **Connectors** filter.
4. Click **Google Calendar** (browse or search for it if it isn't listed).
5. Click **Connect**.
6. Google window: pick the demo account, review the permissions, click **Allow** (or **Continue**).
7. Back in Claude: pause 3 s on the "connected" state.
8. Click **New chat**.
9. Click the **+** button at the bottom left of the message box, hover **Connectors**, check that Google
   Calendar is switched on, then press Esc.
10. Click the message box and type: `What's on my calendar on Thursday, December 17?`
11. Press **Enter**. Wait until the answer has finished and shows the demo event, then pause 5 s.
12. Close Chrome (Alt+F4). The recorder stops by itself.

If a step looks different from this list, do it the way the screen shows and tell Claude what changed.
Only left clicks and Enter presses are logged; typed text is not.
