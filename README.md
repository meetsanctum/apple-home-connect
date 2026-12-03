# apple-home-connect

Pair with and control Apple TVs from Node.js, on the local network:

- **Pairing** with the code on the TV's screen, over AirPlay and over Companion.
- **A Companion link**: whether the TV is on, whether it takes volume up and
  down, its media controls, and its wake, sleep and volume buttons.
- **A player**, MRP over AirPlay: what plays, in which app, how far along, its
  picture, and play, pause, stop, next, previous and seek.

It needs Node.js 24 or later and has three dependencies. It finds no boxes
itself: give it the address and port each service announces over Bonjour
(`_airplay._tcp` and `_companion-link._tcp`), from any mDNS library.

```sh
npm install @meetsanctum/apple-home-connect
```

## Pairing

Each service pairs on its own and leaves its own keys: AirPlay's open the
player, Companion's open a link. The keys say which service they came from,
in `service`; keys saved by another library, without it, still work, but in
TypeScript add the field (`airplay` or `companion`). Keep the keys secret: they
let anyone act as this client.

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

## Errors

Device and connection errors extend `AppleHomeError`. They include `WrongCode`,
`CodeExpired`, `NotAllowed`, `PairingLost` (the TV no longer knows the keys:
pair again), `Unreachable`, `Sleeping`, `Refused`, `ProtocolError` and
`Closed`. Invalid arguments throw `TypeError` or `RangeError`.

A TV says it doesn't know the keys before it proves who it is, so anything on
the network that answers at its address can say the same. `PairingLost` says
which it was: `proven` is true only where the TV signed with the key it paired
with and then refused the keys. Where it's false, the TV may have been reset or
the pairing removed on it, or another device answered: keep the saved keys,
and keep trying, until a new pairing replaces them.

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

## Checking against a real TV

```sh
pnpm build
node scripts/check.mjs --keys box.json --address 192.168.1.20 --companion-port 49153 --record recording.json
```

It opens a link and a player, says what each reports, watches for changes and
closes, changing nothing on the TV. A command such as `--command pause` needs
`--yes` too. `--record` writes the session, scrubbed, with what the library
made of it; recordings in `src/__tests__/recordings` are replayed by the tests.

## Credits

This library began as a fork of
[node-appletv-remote](https://github.com/energee/node-appletv-remote) 0.5.0, whose pairing, encryption, OPACK and MRP layers it keeps. The
protocols were worked out by [pyatv](https://github.com/postlund/pyatv) and the
people around it.

## Licence

[MIT](LICENSE).
