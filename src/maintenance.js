// maintenance.js
//
// A small "pause button" for the background scheduler, used while a backup is
// being restored. The scheduler's jobs load the settings, work for a while, and
// then save them - if a restore happened in the middle, a job could write the
// OLD settings back over the restored ones. So a restore:
//   1. pauses the scheduler (no new run starts),
//   2. waits for any run already in progress to finish,
//   3. applies the restore,
//   4. lets the scheduler carry on.

let paused = false;
let exclusive = false;
let active = 0;
let idleWaiters = [];

class BusyError extends Error {}

function isPaused() {
  return paused;
}

// The scheduler calls these around each run.
function enter() {
  active += 1;
}

function leave() {
  active -= 1;
  if (active <= 0) {
    active = 0;
    const waiting = idleWaiters;
    idleWaiters = [];
    waiting.forEach((resolve) => resolve());
  }
}

function whenIdle() {
  return active === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve));
}

// Runs fn with the scheduler paused and idle. Throws BusyError if a background
// run doesn't finish within timeoutMs, or if another exclusive task is running.
async function runExclusive(fn, timeoutMs = 90000) {
  if (exclusive) throw new BusyError("Another restore or backup change is already running.");
  exclusive = true;
  paused = true;
  let timer;
  try {
    const idle = await Promise.race([
      whenIdle().then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
    if (!idle) throw new BusyError("A background job is still running. Please try again in a minute.");
    return await fn();
  } finally {
    clearTimeout(timer);
    paused = false;
    exclusive = false;
  }
}

module.exports = { isPaused, enter, leave, whenIdle, runExclusive, BusyError };
