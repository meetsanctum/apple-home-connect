# apple-home-connect

Pair with and control Apple TVs and HomePods from Node.js, on the local network:

- **Pairing** with the code on the TV's screen, over AirPlay and over Companion.
- **A Companion link**: whether the TV is on, whether it takes volume up and
  down, its media controls, and its wake, sleep and volume buttons.
- **A player**, MRP over AirPlay: what plays, in which app, how far along, its
  picture, its volume where the box knows one, the AirPlay session it plays
  in with others, and play, pause, stop, next, previous, seek, volume and
  leaving that session.
- **A HomePod's player**, which needs no code or keys.

It needs Node.js 24 or later and has three dependencies. It finds no boxes
itself: give it the address and port each service announces over Bonjour
(`_airplay._tcp` and `_companion-link._tcp`), from any mDNS library.

```sh
npm install @meetsanctum/apple-home-connect
```

## Pairing

Each service pairs on its own and leaves its own keys: AirPlay's open the
player, Companion's open a link. The keys say which service they came from,
in `service`; keys saved by another library, without it, still work
(`SavedKeys` in TypeScript). Keep the keys secret: they let anyone act as this
client.

```ts
import { pairCompanion, connectCompanion, WrongCode } from '@meetsanctum/apple-home-connect';

const pairing = await pairCompanion({ address: '192.168.1.20', port: 49153 }, { name: 'My Remote' });
// The TV now shows a four-digit code.
try {
  const keys = await pairing.finish(await askForCode());
  save(keys);
} catch (error) {
  if (error instanceof WrongCode) { /* start again */ }
}
```

`pairAirPlay` works the same way. A TV whose AirPlay access setting allows no
pairing from the network throws `NotAllowed`.

## A Companion link

```ts
const link = await connectCompanion(
  { address: '192.168.1.20', port: 49153, name: 'Living Room', model: 'AppleTV14,1' },
  keys,
);
link.on('change', () => console.log(link.power, link.volume, link.controls));
link.on('close', () => { /* the TV or the network ended it: connect again */ });
await link.volumeUp();
```

The link asks the TV something it must answer once a minute, so a TV that stops
answering while its connection stays open is found and the link closes.

## A player

```ts
const player = await connectPlayer({ address: '192.168.1.20', port: 7000 }, airPlayKeys);
console.log(player.playing.title, player.playing.state);
player.on('change', () => render(player.playing));
player.on('close', reason => { /* 'sleep' when the TV went to sleep */ });
if (player.can('pause') === 'yes') await player.send('pause');
const picture = await player.picture(600);
```

A TV ends the player's session as it goes to sleep, which closes the player
with `'sleep'`: open a new one once the TV is on again. `closed`
says whether a link or a player has closed, on either side. A picture's bytes
are its own, to keep or hand on.

## A HomePod's player

A HomePod has no screen for a code and keeps no pairing. `connectHomePod` pairs
afresh on every connection, with no code and nothing to keep, as the Home app's
speaker access allows; a HomePod whose setting doesn't let this client in throws
`NotAllowed`. Its player is the same as a TV's, and says its volume.

Transient pairing encrypts the connection without verifying the HomePod's
identity. Use a trusted endpoint on a trusted network.

```ts
import { connectHomePod } from '@meetsanctum/apple-home-connect';

const speaker = await connectHomePod({ address: '192.168.1.30', port: 7000 });
console.log(speaker.playing.title, speaker.playing.live, speaker.volume);
await speaker.setVolume(30);
```

`volume` is from 0 to 100, or null where the box knows no level: an Apple TV
whose sound goes to a TV over HDMI passes volume up and down on and never learns
how loud it is. `setVolume` throws `Refused` there. `playing.live` says the item
is a live stream, such as a radio station; its position then counts the stream
from when it started, across its songs.

A HomePod's `playing` is what it means rather than what it first says. A new
item comes with the last item's length and a stray position, and its own
follow a moment later: until then it has none. A pause brings no new position,
so a paused item is where it was when the pause was heard, and played again it
goes on from there until the HomePod says its new place. A pause within 3 s of
a new item, while it was playing, as a skip can pass through, is playing until
that while is over.

## Playing together

When an iPhone plays to speakers over AirPlay, each one's player says the
session in `group`: an id every speaker in it reports alike, so players with the
same `group` play one stream. A HomePod that leads a session with others has the
session's id too. A session can hold one speaker; `group` is null where nothing
plays to a box over AirPlay and it leads no other. Pause, play and skip reach
the whole session, since the speakers pass them on to the phone.

`leaveGroup()` asks this speaker to leave the session, as the phone's speaker
picker does, while the others play on. It resolves when the box acknowledges
the request. Watch `group` to see whether it leaves. A HomePod in
a playing session reported power off, then `group` null about 9 s after the
request, then power on. A HomePod in a paused session acknowledged the request,
reported power off for about 8 s, and stayed in the group. `leaveGroup()` throws
`Refused` where the box plays in no session, doesn't say its own output, or
turns it down.

```ts
let group = kitchen.group;
kitchen.on('change', () => {
  if (kitchen.group === group) return;
  group = kitchen.group;
  console.log('Kitchen AirPlay group:', group);
});
if (group !== null && group === livingRoom.group) {
  await kitchen.leaveGroup();
}
```

This is checked on HomePods: `group` for an iPhone's session and a HomePod's,
and `leaveGroup()` for a speaker in an iPhone's session. A HomePod leaving a
session it leads, an Apple TV sending its sound to speakers and a stereo pair
are not; for a pair, `leaveGroup()` names the pair, as its volume does.

## Errors

Device and connection errors extend `AppleHomeError`. They include `WrongCode`,
`CodeExpired`, `NotAllowed`, `PairingLost` (the TV doesn't know the keys, or
signed with another key), `Unreachable`, `Sleeping`, `Refused`, `ProtocolError`
and `Closed`. Invalid arguments throw `TypeError` or `RangeError`.

`PairingLost` is never proof. A TV refuses keys it doesn't know before it signs
anything, and pair-verify's refusals are neither signed nor encrypted, so
anything that answers at the TV's address, or relays its traffic, can send one.
A TV that was reset or had the pairing removed looks the same as such a device.
Keep the saved keys and keep trying, while asking for a new pairing, until one
replaces them.

## Logging and recording

Nothing is written to stdout or stderr. Pass `logger` with `debug` and `warn`
to see what the library does, and `recorder` to receive decrypted, decoded
messages on a connection. Entries that exceed the recording limit are skipped.

```ts
import { createRecording, scrub } from '@meetsanctum/apple-home-connect';

const { recorder, entries } = createRecording();
const link = await connectCompanion(endpoint, keys, { recorder });
// …
const safeToShare = scrub(entries); // names, ids, titles and keys replaced
```

## Limits

A device on the network can pose as a TV until it proves its keys, so the
library holds what it takes before then to a few kilobytes, and after it still
limits frames, messages, nesting and how many players and queue items it keeps.
The limits are in [`src/limits.ts`](src/limits.ts).

## Checking against a real box

```sh
pnpm build
node scripts/check.mjs --keys box.json --address 192.168.1.20 --companion-port 49153 --record recording.json
node scripts/check.mjs --homepod --address 192.168.1.30 --record recording.json
```

It opens a link and a player, or a HomePod's player, says what each reports,
watches for changes and closes, changing nothing on the box. A command such as
`--command pause`, or `--command volume --level 30`, needs `--yes` too. A
Companion command, such as `--command wake`, goes before the player opens,
`--player-after 2` seconds later; each `--then pause@25` goes that many seconds
into the watch. `--watch 20 --then leave@5 --yes` asks a HomePod to leave its
AirPlay session after 5 seconds and watches for changes for 20 seconds total.
The player's changes say whether it left. `--record` writes the
session, scrubbed, with what the library made of it; recordings in
`src/__tests__/recordings` are replayed by the tests.

## Credits

This library began as a fork of
[node-appletv-remote](https://github.com/energee/node-appletv-remote) 0.5.0, whose pairing, encryption, OPACK and MRP layers it keeps. The
protocols were worked out by [pyatv](https://github.com/postlund/pyatv) and the
people around it.

## Licence

[MIT](LICENSE).
