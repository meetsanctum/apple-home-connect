#!/usr/bin/env node
/**
 * Checks the built library against a real box: opens a Companion link and a player with keys
 * from earlier pairings, or a HomePod's player, which needs none; says what each reports,
 * watches for changes, and closes. It changes nothing on the box unless a command is given with
 * --yes.
 *
 *   pnpm build && node scripts/check.mjs --keys box.json --address 192.168.1.20 \
 *     --companion-port 49153 [--airplay-port 7000] [--model AppleTV14,1] [--name "Living Room"] \
 *     [--watch 20] [--record recording.json] [--command pause --yes]
 *     [--command wake --player-after 2 --yes] [--then pause@5 --then play@15 --yes]
 *   node scripts/check.mjs --homepod --address 192.168.1.30 [--model AudioAccessory5,1] \
 *     [--watch 20] [--record recording.json] [--command volume --level 30 --yes] [--then leave@5 --yes]
 *
 * box.json holds the keys as { "airplay": Keys, "companion": Keys }; either may be left out to
 * check one side. --record writes the session, scrubbed of names, ids, keys and actual playback
 * times, with what the library made of it, for src/__tests__/recordings. A Companion command goes
 * before the player opens, `--player-after` seconds later; a player command goes once it has. Each `--then
 * <command>@<seconds>` goes that long into the watch.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { connectCompanion, connectHomePod, connectPlayer, createRecording, scrub } from '../dist/index.js';
import { mrpStart } from '../dist/record.js';
import { groupOf, recordingShape, replay } from '../dist/replay.js';

const { values: args } = parseArgs({
  options: {
    keys: { type: 'string' },
    homepod: { type: 'boolean', default: false },
    level: { type: 'string' },
    address: { type: 'string' },
    'airplay-port': { type: 'string', default: '7000' },
    'companion-port': { type: 'string' },
    model: { type: 'string' },
    name: { type: 'string', default: 'Apple TV' },
    watch: { type: 'string', default: '10' },
    record: { type: 'string' },
    command: { type: 'string' },
    'player-after': { type: 'string', default: '0' },
    then: { type: 'string', multiple: true, default: [] },
    yes: { type: 'boolean', default: false },
  },
});

const LINK_COMMANDS = ['wake', 'sleep', 'volumeUp', 'volumeDown'];
const PLAYER_COMMANDS = ['play', 'pause', 'stop', 'next', 'previous', 'volume', 'leave'];
const MAX_TIMER_MS = 2_147_483_647;
const validDelay = seconds => Number.isFinite(seconds) && seconds >= 0 && seconds * 1000 <= MAX_TIMER_MS;

if (!args.address || (!args.keys && !args.homepod)) {
  console.error('Usage: node scripts/check.mjs (--keys box.json | --homepod) --address <ip> [--companion-port <port>] [--airplay-port 7000] …');
  process.exit(2);
}
const model = args.model ?? (args.homepod ? 'AudioAccessory5,1' : 'AppleTV14,1');
const level = args.level?.trim() ? Number(args.level) : undefined;
if (args.command === 'volume' && !(Number.isFinite(level) && level >= 0 && level <= 100)) {
  console.error('--command volume needs --level, from 0 to 100');
  process.exit(2);
}
if (args.command && !LINK_COMMANDS.includes(args.command) && !PLAYER_COMMANDS.includes(args.command)) {
  console.error(`--command is one of ${[...LINK_COMMANDS, ...PLAYER_COMMANDS].join(', ')}`);
  process.exit(2);
}
const watch = Number(args.watch);
if (!validDelay(watch)) {
  console.error('--watch needs a number of seconds in the timer range');
  process.exit(2);
}
const steps = args.then.map(step => {
  const [command, delay, extra] = step.split('@');
  return { command, at: delay?.trim() && extra === undefined ? Number(delay) : NaN };
});
for (const { command, at } of steps) {
  if (!(LINK_COMMANDS.includes(command) || PLAYER_COMMANDS.includes(command)) || command === 'volume' || !validDelay(at)) {
    console.error('--then needs a command other than volume and a number of seconds in the timer range');
    process.exit(2);
  }
  if (at >= watch) {
    console.error('--then must be scheduled before the watch ends');
    process.exit(2);
  }
}
if ((args.command || steps.length) && !args.yes) {
  console.error(`--command and --then change the box: add --yes once whoever is in the room knows.`);
  process.exit(2);
}
const playerAfter = Number(args['player-after']);
if (!validDelay(playerAfter)) {
  console.error('--player-after needs a number of seconds in the timer range');
  process.exit(2);
}

const keys = args.keys ? JSON.parse(readFileSync(args.keys, 'utf8')) : {};
if (!args.homepod && !keys?.airplay && !(keys?.companion && args['companion-port'])) {
  console.error('Provide AirPlay keys or Companion keys with --companion-port.');
  process.exit(2);
}
const started = Date.now();
const escapeControls = text => typeof text === 'string'
  ? text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, char => `\\u{${char.codePointAt(0).toString(16)}}`)
  : text;
const log = (...parts) => console.log(`+${((Date.now() - started) / 1000).toFixed(1)}s`, ...parts.map(escapeControls));
const { recorder, entries } = createRecording();
const options = args.record ? { recorder } : {};
const results = [];
const pass = (what, detail = '') => { results.push(true); log('PASS', what, detail); };
const fail = (what, error) => { results.push(false); log('FAIL', what, error?.name ?? '', error?.message ?? String(error)); };

let link;
let player;
const live = {};

if (keys.companion && args['companion-port']) {
  try {
    const endpoint = { address: args.address, port: Number(args['companion-port']), name: args.name, model };
    link = await connectCompanion(endpoint, keys.companion, options);
    pass('Companion link', `power ${link.power}, volume steps ${link.volume}, controls ${link.controls ?? 'not said'}`);
    link.on('change', () => log('link', `power ${link.power}, volume steps ${link.volume}, controls ${link.controls}`));
    link.on('close', () => log('link closed'));
  } catch (error) {
    fail('Companion link', error);
  }
}

async function send(command) {
  try {
    if (LINK_COMMANDS.includes(command)) {
      if (!link) throw new Error('No Companion link for that command');
      await link[command]();
    } else {
      if (!player) throw new Error('No player for that command');
      if (command === 'volume') await player.setVolume(level);
      else if (command === 'leave') await player.leaveGroup();
      else await player.send(command);
    }
    pass(command === 'leave' ? 'Leave request accepted' : `Command ${command}`);
  } catch (error) {
    fail(`Command ${command}`, error);
  }
}

if (args.command && LINK_COMMANDS.includes(args.command)) await send(args.command);
if (playerAfter > 0) await new Promise(resolve => setTimeout(resolve, playerAfter * 1000));

let closed = null;
if (keys.airplay || args.homepod) {
  try {
    const airplay = { address: args.address, port: Number(args['airplay-port']) };
    player = args.homepod ? await connectHomePod(airplay, options) : await connectPlayer(airplay, keys.airplay, options);
    const { state, app, kind, duration, live: stream } = player.playing;
    pass('Player', `power ${player.power}, ${state}${app ? ` in ${app.name}` : ''}${kind ? `, ${kind}` : ''}${stream ? ', live' : ''}${duration ? `, ${Math.round(duration)} s` : ''}, volume ${player.volume ?? 'none'}, ${player.group ? 'in an AirPlay session' : 'on its own'}`);
    log('player can', ['play', 'pause', 'stop', 'next', 'previous', 'seek'].map(each => `${each} ${player.can(each)}`).join(', '));
    const times = ({ position, positionAt, duration }) => position === undefined
      ? 'no position'
      : `at ${position.toFixed(1)} s ${((Date.now() - positionAt) / 1000).toFixed(1)} s ago${duration === undefined ? '' : ` of ${Math.round(duration)} s`}`;
    player.on('change', () => log('player', `power ${player.power}, ${player.playing.state}, ${player.playing.title ? 'titled' : 'untitled'}, ${times(player.playing)}, volume ${player.volume ?? 'none'}, ${player.group ? 'in an AirPlay session' : 'on its own'}`));
    player.on('close', reason => { closed = reason; log('player closed', reason); });
    if (player.playing.artwork) {
      try {
        const picture = await player.picture();
        pass('Picture', picture ? `${picture.type}, ${picture.data.byteLength} bytes` : 'none');
      } catch (error) {
        fail('Picture', error);
      }
    }
  } catch (error) {
    fail('Player', error);
  }
}

if (args.command && !LINK_COMMANDS.includes(args.command)) await send(args.command);

if (watch > 0 && (link || player)) {
  log(`watching for ${watch} s`);
  const pending = [];
  const timers = steps.map(({ command, at }) => setTimeout(() => { pending.push(send(command)); }, at * 1000));
  await new Promise(resolve => setTimeout(resolve, watch * 1000));
  timers.forEach(clearTimeout);
  await Promise.all(pending);
}

const snapshotTime = Date.now();
if (link) live.link = { power: link.power, volume: link.volume, controls: link.controls };
if (player) live.player = { power: player.power, playing: player.playing, volume: player.volume, ...groupOf(player), closed };
link?.close();
player?.close();

if (args.record) {
  const scrubbed = scrub(entries);
  const version = entries.find(entry => entry.channel === 'mrp' && entry.direction === 'in' && JSON.stringify(entry.message).includes('systemBuildVersion'));
  const build = version ? /"systemBuildVersion":"([^"]+)"/.exec(JSON.stringify(version.message))?.[1] : undefined;
  const start = mrpStart(entries);
  const scrubbedStart = mrpStart(scrubbed);
  const snapshotAt = start === undefined ? undefined : snapshotTime - start;
  const expected = await replay(scrubbed, { name: 'Box', model }, snapshotAt);
  const replayedShape = recordingShape(expected);
  const liveShape = recordingShape(live, start === undefined ? 0 : scrubbedStart - start);
  if (isDeepStrictEqual(replayedShape, liveShape)) pass('Replay of the recording');
  else fail('Replay of the recording', new Error(`live ${JSON.stringify(liveShape)}, replayed ${JSON.stringify(replayedShape)}`));
  writeFileSync(args.record, `${JSON.stringify({ box: { model, version: build ?? 'unknown' }, entries: scrubbed, snapshotAt, expected }, null, 2)}\n`);
  log('wrote', args.record, `${scrubbed.length} messages`);
}

const failed = results.filter(ok => !ok).length;
log(failed ? `${failed} of ${results.length} failed` : `all ${results.length} passed`);
process.exit(failed ? 1 : 0);
