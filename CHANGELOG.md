# Changelog

## 0.1.1

- `connectCompanion` goes on where the TV leaves its TV Remote session request
  unanswered, as it did where the TV refused it. If the power request goes
  unanswered too, it asks for the TV's system info again, which the TV
  answered moments before, and fails where that goes unanswered as well. A
  connection that drops while it waits still fails.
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
