/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
/**
 * Which interfaces hold the connection, one by one.
 *
 * It was a single yes or no, and Android can start the interface twice:
 * right after an update, on 28 December, two were born in the same
 * second, and the older one, torn down two seconds later, said "no
 * interface any more" with the newer one open and in the channel. The
 * headless presence believed it: it told of the closing over a channel
 * already entered, and opened a connection of its own, the two pushing
 * each other off the server. So each interface answers for itself, and
 * there is none only when the last one has gone.
 */
const holding = new Set<object>();

/** Is there any interface with the connection in its hands? */
export const interfaceHolds = (): boolean => holding.size > 0;

/** This interface takes the connection. Said twice, it counts once. */
export function takeCharge(who: object) {
  holding.add(who);
}

/** This interface lets go. True when none is left. */
export function letGo(who: object): boolean {
  holding.delete(who);
  return holding.size === 0;
}
