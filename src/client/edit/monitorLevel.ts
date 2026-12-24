import { sourcePlayer } from "./source";
import { transport } from "./transport";
import type { Transport } from "./transport";

const VOLUME = "cutroom.volume";
const MUTED = "cutroom.muted";

/** Sets what a player is heard at: the level it plays at, or would once unmuted. */
function listenAt(player: Transport, volume: number, muted: boolean) {
  player.setVolume(volume);
  if (player.use.getState().muted !== muted) player.toggleMute();
}

/**
 * The timeline and the source are heard at one level, and the window opens at the last one.
 * It is how loud you listen, never the project's own sound.
 */
function shareMonitorLevel() {
  const stored = Number(localStorage.getItem(VOLUME) ?? NaN);
  const players = [transport, sourcePlayer];
  for (const player of players)
    listenAt(
      player,
      stored > 0 && stored <= 1 ? stored : 1,
      localStorage.getItem(MUTED) === "true",
    );

  let sharing = false;
  for (const player of players)
    player.use.subscribe(({ volume, muted }, previous) => {
      if (sharing || (volume === previous.volume && muted === previous.muted))
        return;
      sharing = true;
      for (const other of players)
        if (other !== player) listenAt(other, volume, muted);
      sharing = false;
      // Dragged to nothing is muted: unmuting goes back to the level before it.
      if (volume > 0) localStorage.setItem(VOLUME, String(volume));
      localStorage.setItem(MUTED, String(muted));
    });
}

shareMonitorLevel();
