# Connect to Xert

[Xert](https://www.xertonline.com) models a cyclist's fitness as a *signature*: threshold power (TP), high intensity
energy (HIE) and peak power (PP). It scores every ride's strain as XSS. With "Connect to Xert", a rider links their
Xert account in OpenRadlr and gets:

- **Rider panel:**
  - **Connected to Xert:** the button turns into **Disconnect** on hover.
  - **The signature** on one row (TP · HIE · PP), and **the Xert account** below it (username · weight). They
    become the rider's: OpenRadlr's FTP is always Xert's TP, and the name and weight are the account's.
  - **Freshness feedback**, when Xert takes it (not with a training plan forecast).
  - **Xert's workout of the day**, when there is one: its name, power profile and XSS (low, high, peak), resolved
    for the rider by `GET /oauth/v2/workout/{path}`. **Load** marks it **Ready**, and the next ride starts with it on
    the workout screen (ERG, or guided on power-only trainers).
- **During a ride:** Xert's *Maximal Power Available* (MPA), the ride's XSS so far and the strain rate (XSS/h). They
  show in the cockpit and training layouts. The cockpit's Xert strip also shows the ride's difficulty, XEP (W),
  relative power (W) and the carbohydrate and fat burned so far (g). Relative power is what a 75 kg rider would need
  for the same 5-second power on the road's grade, which OpenRadlr gives the engine each second with the rider's
  weight (not the speed, so it matches Xert's analysis of the uploaded ride); it's a dash in the spin studio, which
  has no grade. The cockpit and training layouts also show:
  - **the XSS buckets:** low, high and peak bars that fill towards today's targets with what's done today, this ride
    included, and get a check once full;
  - **Xert's Magic Buckets guidance above them,** as Xert's Garmin app shows it: what to ride now (warm-up, ready,
    interval, recovery, easy, cool-down), the target power, the intervals still to do at their planned length
    ("12 @ 27 s"), the challenge level and the level the recovery goes back to, and a timer (the warm-up's XSS left,
    the interval's time, the recovery's time left, or the workout's time left). Xert's engine works it all out
    (`setDay`, `setLtp`, `magicBuckets()`) from today's targets, what was done earlier today and the rider's LTP. An
    interval starts when 4 of the last 7 seconds are above TP and ends after 5 seconds in a row below 95% of TP.
- **Finish screen:** **Upload to Xert** sends the ride's FIT file. Like Strava, it's only offered for rides with real
  power.

It is off unless the server operator sets it up.

## Setting it up

Xert registers the server as a *public client* (no secret). Tell Xert:
- the client ID you'd like;
- the redirect URI, which is `OPENRADLR_PUBLIC_URL` followed by `/`;
- the web origin, which is `OPENRADLR_PUBLIC_URL`. The browser calls Xert from there.

Then set:

```sh
OPENRADLR_XERT_URL=https://www.xertonline.com   # an https:// origin, no path
OPENRADLR_XERT_CLIENT_ID=your_client_id
```

Both must be set, or neither (`config.rs`). `/api/info` then carries `xert: {url, client_id}`, and the
Content-Security-Policy (`headers.rs`) adds the Xert origin to `script-src` and `connect-src`, plus
`'wasm-unsafe-eval'` so the engine's WebAssembly can run. Nothing else changes for servers without it.

## How it works

The browser talks to Xert directly. The OpenRadlr server only tells the client which Xert server to use: it never
sees the rider's Xert login or tokens. The client uses version 2 of Xert's API (`/oauth/v2/`): XSS comes as
`{total, low, high, peak}`, HIE in kJ, dates in ISO 8601, and errors as `{error, message}` with an HTTP status.
It asks for the rider's cycling profile (`sport=Cycling`), so a rider who runs on Xert still gets their cycling signature
and targets; one without a cycling profile gets Xert's `profile_not_found` message.

1. **Login** (`net/xert.js`, `XertClient`): OAuth Authorization Code with PKCE.
   - **Connect to Xert** creates a random verifier, keeps it in `sessionStorage` and sends the rider to Xert's
     `/oauth/authorize` with its S256 challenge and the scopes it needs (`profile training:read training:write
     workouts:read activities:write`), which Xert's consent screen lists. Xert asks for a subscription or trial.
   - Xert sends the rider back to `/?xert=callback&code=…&state=…`.
   - The client checks the state, trades the code and verifier for tokens at `/oauth/token`, and keeps them in
     `localStorage` (`openradlr.xert.v1`).
   - An expired token is refreshed once; if that fails the rider is disconnected and can connect again.
     **Disconnect** forgets the tokens.
2. **Rider data:** the client reads three endpoints when the menu loads.
   - `GET /oauth/v2/training_info` gives the signature and the workout of the day.
   - `GET /oauth/v2/user` gives the account (username and weight).
   - `GET /oauth/v2/training/targets` gives the Daily Summary.
   - Each ride start loads them again, so a second ride in the same session doesn't use stale numbers.
   - `view/xertView.js` turns them into text.
3. **Live metrics** (`ride/xertLive.js`):
   - At the start of a ride the client asks Xert for the engine's address (`GET /oauth/v2/sdk`, with the token: Xert
     serves the engine only to connected apps, on a signed address that works for a few minutes), imports it, and starts
     a `RideEngine` from the signature.
   - Every second the ride recorder keeps a sample, its power goes to the engine (`feedXert` in `main.js`), and the
     HUD shows `mpa`, `xss.total` and `xssr`. The buckets add the engine's `xss.low`, `.high` and `.peak` to what
     the Daily Summary says is done today, and Magic Buckets starts from its `remaining`.
   - The engine follows Xert's analysis of the whole ride, so the numbers match what Xert shows after the upload.
4. **Workout of the day:** `training_info`'s `wotd.workout_id` (no `wotd` means none today) is fetched with
   `GET /oauth/v2/workout/{path}`, which
   resolves it to watts and seconds for the rider. `workoutSegments` (`net/xert.js`) turns its sets into OpenRadlr
   segments: ramps, repeats with their rests, as fractions of FTP, capped at 3 × FTP like any workout. Xert doesn't
   export every workout as `.zwo`, so the `.zwo` download isn't used.
5. **Upload:** the finished ride's `recorder.toFit()` goes to `POST /oauth/v2/upload`. The answer
   (`{activity: {path, url, status}}`) links to the activity on Xert.

### Why none of Xert's code is in this repository

The engine is Xert's and isn't open source. OpenRadlr loads it at runtime from the Xert server the operator
configured, the same way it would call any web API. This repository holds only the integration: the OAuth client,
the calls, and where the numbers show. Without a Xert server configured, none of it runs.

## Tests

The tests use fake `fetch`, storage and engine, so they need no Xert server:

- `test/xert.test.js` covers:
  - PKCE: the challenge is the verifier's SHA-256;
  - the login round trip, and refusing a state this browser didn't start;
  - token refresh on 401 and on expiry, and disconnecting when the refresh fails;
  - the Daily Summary, freshness, the workout of the day, and upload.
- `test/xertLive.test.js` covers loading the engine from the configured server, feeding it seconds and watts, and
  the display text.
- `headers.rs` and `config.rs` have unit tests for the CSP and for the settings.

The API is described at https://www.xertonline.com/API.html. The engine's types are at
`/sdk/v0/xert-sdk.d.ts` on the Xert server.
