(() => {
  'use strict';

  // Hello! (2017) flute & strings BGM in assets/bgm.mp3
  const DEFAULT_BGM_URL = 'assets/bgm.mp3';
  const TRIGGER_AT_SEC = 5.6;      // Starts 1.4s before zoom-in (7.0s) so flute blooms right into the zoom
  const TRACK_START_OFFSET = 0.15; // Clean start at opening flute note
  const FADE_IN_SEC = 1.4;
  const LOOP_FADE_OUT_SEC = 1.5;
  const LOOP_FADE_IN_SEC = 0.9;
  const TARGET_VOLUME = 0.88;

  const audioEl = new Audio();
  audioEl.loop = true;
  audioEl.preload = 'auto';
  audioEl.playsInline = true;
  audioEl.volume = 0;

  let hasSource = false;
  let sourceReady = false;
  let sourceFailed = false;
  let startedForCycle = false;
  let silentPrimedPlaying = false;
  let playInFlight = false;
  let autoplayBlocked = false;
  let isMuted = false;
  let trackLabel = '';
  let objectUrl = null;
  let fadeStartWall = 0;
  let lastTrackTime = 0;
  let loopFadeStartWall = 0;

  audioEl.addEventListener('canplaythrough', () => {
    sourceReady = true;
    sourceFailed = false;
  });

  audioEl.addEventListener('error', () => {
    sourceFailed = true;
    sourceReady = false;
  });

  function setSource(url, label) {
    if (objectUrl && objectUrl !== url) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
    hasSource = Boolean(url);
    sourceReady = false;
    sourceFailed = false;
    trackLabel = label || '';
    if (url) {
      audioEl.src = url;
      audioEl.load();
    }
  }

  setSource(DEFAULT_BGM_URL, 'Hello BGM');

  function smooth01(t) {
    const c = t < 0 ? 0 : t > 1 ? 1 : t;
    return c * c * (3 - 2 * c);
  }

  function safeSeek(sec) {
    try {
      const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 1 ? audioEl.duration : 30.067;
      audioEl.currentTime = Math.max(0, sec % dur);
    } catch (_) {}
  }

  function beginPlayback(offsetFromTrigger) {
    if (!hasSource || sourceFailed || playInFlight) return;
    startedForCycle = true;
    autoplayBlocked = false;

    const targetTime = TRACK_START_OFFSET + Math.max(0, offsetFromTrigger || 0);
    safeSeek(targetTime);
    audioEl.muted = isMuted;
    audioEl.volume = 0;
    fadeStartWall = performance.now();
    loopFadeStartWall = 0;
    lastTrackTime = targetTime;

    if (silentPrimedPlaying && !audioEl.paused) {
      silentPrimedPlaying = false;
      return;
    }

    silentPrimedPlaying = false;
    if (audioEl.paused) {
      playInFlight = true;
      const p = audioEl.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          playInFlight = false;
          autoplayBlocked = false;
        }).catch(() => {
          playInFlight = false;
          startedForCycle = false;
          autoplayBlocked = true;
        });
      } else {
        playInFlight = false;
      }
    }
  }

  window.PORTRAIT_AUDIO = {
    sync(elapsed) {
      if (!hasSource || sourceFailed) return;

      if (elapsed < TRIGGER_AT_SEC) {
        if (!silentPrimedPlaying && !audioEl.paused) {
          audioEl.pause();
          safeSeek(TRACK_START_OFFSET);
        }
        startedForCycle = false;
        audioEl.volume = 0;
        return;
      }

      if (!startedForCycle && !autoplayBlocked && !playInFlight) {
        beginPlayback(elapsed - TRIGGER_AT_SEC);
      }

      if (!audioEl.paused && !silentPrimedPlaying) {
        if (isMuted) {
          audioEl.volume = 0;
          return;
        }

        const ft = (performance.now() - fadeStartWall) / (FADE_IN_SEC * 1000);
        let env = smooth01(ft);

        const dur = audioEl.duration;
        if (Number.isFinite(dur) && dur > 4) {
          const cur = audioEl.currentTime;
          if (cur < lastTrackTime - 5) {
            loopFadeStartWall = performance.now();
          }
          lastTrackTime = cur;

          if (cur > dur - LOOP_FADE_OUT_SEC) {
            env *= smooth01((dur - cur) / LOOP_FADE_OUT_SEC);
          } else if (loopFadeStartWall > 0) {
            const lft = (performance.now() - loopFadeStartWall) / (LOOP_FADE_IN_SEC * 1000);
            env *= smooth01(lft);
          }
        }

        audioEl.volume = TARGET_VOLUME * env;
      }
    },

    unlockOnGesture(currentElapsed) {
      if (!hasSource || sourceFailed) return;
      autoplayBlocked = false;

      if (currentElapsed >= TRIGGER_AT_SEC) {
        if (audioEl.paused || silentPrimedPlaying) {
          beginPlayback(currentElapsed - TRIGGER_AT_SEC);
        }
      } else if (audioEl.paused && !playInFlight) {
        // Silently start muted playback inside user gesture so 5.6s trigger never gets blocked on iOS/Chrome
        silentPrimedPlaying = true;
        audioEl.muted = true;
        audioEl.volume = 0;
        safeSeek(TRACK_START_OFFSET);
        playInFlight = true;
        const p = audioEl.play();
        if (p && typeof p.then === 'function') {
          p.then(() => {
            playInFlight = false;
          }).catch(() => {
            playInFlight = false;
            silentPrimedPlaying = false;
            audioEl.muted = isMuted;
          });
        } else {
          playInFlight = false;
        }
      }
    },

    loadCustomFile(file, currentElapsed) {
      if (!file) return false;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
      objectUrl = URL.createObjectURL(file);
      setSource(objectUrl, file.name || 'Custom BGM');
      startedForCycle = false;
      silentPrimedPlaying = false;
      autoplayBlocked = false;
      isMuted = false;
      audioEl.muted = false;
      if (currentElapsed >= TRIGGER_AT_SEC) {
        beginPlayback(currentElapsed - TRIGGER_AT_SEC);
      } else {
        this.unlockOnGesture(currentElapsed);
      }
      return true;
    },

    setMuted(muted) {
      isMuted = Boolean(muted);
      audioEl.muted = isMuted;
      if (!isMuted && !audioEl.paused && !silentPrimedPlaying) {
        audioEl.volume = TARGET_VOLUME;
      } else if (isMuted) {
        audioEl.volume = 0;
      }
      return isMuted;
    },

    restart(keepPrimedFromGesture) {
      startedForCycle = false;
      autoplayBlocked = false;
      loopFadeStartWall = 0;
      safeSeek(TRACK_START_OFFSET);
      audioEl.volume = 0;
      if (keepPrimedFromGesture) {
        // Keep active muted stream alive across Replay so 5.6s transition works reliably on iOS/mobile
        silentPrimedPlaying = true;
        audioEl.muted = true;
        if (audioEl.paused && !playInFlight) {
          playInFlight = true;
          const p = audioEl.play();
          if (p && typeof p.then === 'function') {
            p.then(() => { playInFlight = false; }).catch(() => {
              playInFlight = false;
              silentPrimedPlaying = false;
            });
          } else {
            playInFlight = false;
          }
        }
      } else {
        silentPrimedPlaying = false;
        audioEl.pause();
      }
    },

    getState() {
      return {
        hasSource,
        sourceReady,
        sourceFailed,
        playing: !audioEl.paused && !silentPrimedPlaying,
        primed: silentPrimedPlaying && !audioEl.paused,
        autoplayBlocked,
        currentTime: audioEl.currentTime,
        duration: Number.isFinite(audioEl.duration) ? audioEl.duration : 0,
        volume: audioEl.volume,
        muted: isMuted,
        customTrack: trackLabel,
        triggerAt: TRIGGER_AT_SEC,
      };
    },
  };
})();
