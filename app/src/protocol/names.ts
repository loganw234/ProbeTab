// A sensor's long name, as Command 116 returns it: one string of ASCII text in double quotes, then
// the reply's end (a carriage return) and what USB pads after it. It is not a braced list, so
// valuesOf refuses it. Which name a probe gives is a fact (sensor_name.*); this file only reads the
// text out of the reply, and refuses a reply that is not that.

import { cite, text } from "./facts.ts";
import { StatusRefused } from "./status.ts";

/** The double quote that holds a name (0x22). The recording shows names in double quotes
 * (2026-12-01-sensor-ch1.trace, protocol/REFERENCE.md's section on Commands 115, 116 and 117); no
 * fact holds the character, so it is this file's own copy. */
const QUOTE = 0x22;

/** A space, which a name may be padded with: page 61's own example ends with one inside its quotes. */
const SPACE = 0x20;

/** The line feed that follows the reply's end. */
const LINE_FEED = 0x0a;

/** Zero bytes, which pad the last packet of a reply (page 23). */
const ZERO = 0x00;

function find(haystack: Uint8Array, needle: Uint8Array): number {
  for (let at = 0; at + needle.length <= haystack.length; at++) {
    if (needle.every((byte, offset) => haystack[at + offset] === byte)) {
      return at;
    }
  }
  return -1;
}

function refused(why: string): StatusRefused {
  return new StatusRefused(`the reply to Command 116 is not one quoted name: ${why} `
    + `(${cite("command.request_long_sensor_name")})`);
}

/**
 * The text between the double quotes of one reply to Command 116, with trailing spaces removed.
 * StatusRefused, naming command.request_long_sensor_name, when the reply is not one quoted string of
 * printable ASCII text ended by reply.terminator, with nothing but a line feed and zero bytes after.
 */
export function quotedName(reply: Uint8Array): string {
  const end = new TextEncoder().encode(text("reply.terminator"));
  const at = find(reply, end);
  if (at < 0) {
    throw refused("it has no end");
  }
  for (const byte of reply.subarray(at + end.length)) {
    if (byte !== LINE_FEED && byte !== ZERO) {
      throw refused(`a byte of ${byte.toString(16).padStart(2, "0")} follows its end`);
    }
  }
  const body = reply.subarray(0, at);
  if (body.some((byte) => byte < SPACE || byte > 0x7e)) {
    throw refused("it holds bytes that are not printable ASCII text");
  }
  const quotes = body.filter((byte) => byte === QUOTE).length;
  if (body.length < 2 || body[0] !== QUOTE || body[body.length - 1] !== QUOTE || quotes !== 2) {
    throw refused(`it is not exactly one string in double quotes, and has ${quotes} double quotes`);
  }
  const name = new TextDecoder().decode(body.subarray(1, body.length - 1));
  return name.replace(/ +$/, "");
}
