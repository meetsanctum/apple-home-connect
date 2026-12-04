# Changelog

## 0.4.0

- A player's `group` is the AirPlay session it plays in: an id every speaker in
  it reports alike, whether an iPhone plays to it or a HomePod leads it, or null
  where nothing plays to it over AirPlay and it leads no other. Each DeviceInfo
  and DeviceInfoUpdate is read whole. A change to it is a `change`.
- `leaveGroup()` asks a box to leave its AirPlay session while the others play
  on, as the phone's speaker picker does. It sends a
  ModifyOutputContextRequest naming the box's own output or its stereo pair's
  cluster. It resolves when the box acknowledges the request. Watch `group` to
  see whether it leaves. A HomePod in a playing session reported power off,
  left about 9 s after the request, then reported power on. A HomePod in a
  paused session acknowledged the request and stayed. It throws `Refused`
  where the box plays in no session, doesn't say its own output, or turns it down.
- `check` says whether a player is in an AirPlay session, and takes `leave` as a
  command; a recording's expected result has `group` where the player had one.
- Recordings of a HomePod (2nd generation) leaving a playing session and a
  HomePod mini (2nd generation) asked to leave a paused one, and four HomePod
  recordings' expected results with their `group`, one of them a HomePod mini
  leading a HomePod.

## 0.3.0

- A HomePod's `playing` is what it means. A new item has no length or position
  until it says its own, rather than the last item's; a paused item is where it
  was when the pause was heard, rather than where it last started, and played
  again it goes on from there until the HomePod says its new place; a pause
  within 3 s of a new item while it played, as a skip can pass through, is
  playing until that while is over. An Apple TV's reports pass as they are.
- `Link.closed` and `Player.closed` say whether it has closed, on either side.
- `picture()` gives bytes of its own rather than a view into the box's reply.
- `connectCompanion` and `connectPlayer` take keys without `service`, as saved
  before it was added (`SavedKeys`).
- `check` sends a Companion command before the player opens, `--player-after`
  seconds later, and commands during the watch with `--then <command>@<s>`; its
  replay compares how the player closed too.
- `scrub()` moves a recording's playback times to a fixed start and leaves out
  `playbackStateTimestamp`, so a recording no longer says when it was made; a
  recording's first MRP entry carries `startedAt`, its clock at offset zero.
- Recordings of an Apple TV 4K (1st generation) waking and going to sleep, and
  of a HomePod mini and a HomePod mini (2nd generation) skipping, pausing and
  playing again, the latter replayed in time.

## 0.2.1

- A player opens once it has the first volume answer, or the next one where
  the box's output changed meanwhile. A box that keeps changing its output
  opens without a level, and its level comes later as a change. Before, such
  a box kept the player opening for as long as it went on.

## 0.2.0

HomePods.

- `connectHomePod` opens a HomePod's player with no code or keys: a transient
  pair-setup on every connection (the fixed code 3939, `X-Apple-HKP: 4`), whose
  SRP key takes pair-verify's place for every key after it. A HomePod whose
  speaker access doesn't let this client in throws `NotAllowed`.
- A player says its volume, from 0 to 100, where the box knows one, as a
  HomePod does, and `setVolume` sets it. An Apple TV whose sound goes to a TV
  over HDMI says none, and `setVolume` throws `Refused` there.
- `playing.live` says an item is a live stream, such as a radio station, whose
  position counts the stream rather than the song.
- `check` opens a HomePod with `--homepod` and sets a level with
  `--command volume --level <0–100> --yes`; it fails where a recording's replay
  doesn't open.
- A replayed reply that comes after a later request goes to its own request.
- Recordings of a HomePod mini, a HomePod mini (2nd generation) and a HomePod
  (2nd generation).

## 0.1.2

- The TV app is playing where it reports Paused at a rate above 0. It does so
  while an item starts, for about 45 s where a trailer plays first, and a
  pause there gives Paused at rate 0 at once. Only a rate given with the
  pause or after it counts: one kept from before it doesn't.

## 0.1.1

- `connectCompanion` goes on where the TV leaves its TV Remote session request
  unanswered, as it did where the TV refused it. It fails with `Unreachable`
  where the power request goes unanswered too, and where the connection drops
  while it waits.
- The README and `PairingLost` say that a lost pairing is never proof: a
  pair-verify refusal is neither signed nor encrypted, so keep the keys and
  keep trying.

## 0.1.0

The first release, from node-appletv-remote 0.5.0.

- `pairAirPlay` and `pairCompanion` pair with the code on the TV's screen;
  tvOS 27's empty frame before pair-setup's M2 is skipped.
- `connectCompanion` opens a link: power from the TV's system status, volume
  steps and media controls from its media-control flags, wake, sleep and volume
  buttons. Each client gives the TV an id of its own, TCP keepalive finds a TV
  that dropped the connection while asleep, and a check once a minute finds one
  that stopped answering.
- `connectPlayer` opens a player, MRP over AirPlay: what plays, with the season
  and episode the TV app packs into its own property list, the state as the TV
  app reports it, the item's picture, and playback commands. A TV that goes to
  sleep closes the player with `'sleep'`.
- Typed errors, an optional logger, recording and scrubbing of sessions, and
  limits on everything a box sends.
- Left out from node-appletv-remote: discovery, RAOP and DMAP, the legacy MRP
  port, text input, touch, apps and accounts, and the command-line tool.
