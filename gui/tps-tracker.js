"use strict";

/**
 * Rolling-window tokens-per-second tracking for streaming assistant output.
 *
 * During a stream, tokens are estimated from UTF-8 bytes (~4 bytes per token)
 * over the last few seconds. When a step ends, the estimate is replaced by the
 * provider-reported token count divided by the generation time (first token to
 * step end), which is the exact figure the badge settles on.
 */

/**
 * @typedef {Object} SessionTpsMetrics
 * @property {boolean} streaming A step is producing tokens right now.
 * @property {number} liveTps Rolling estimate over the live window, in tokens per second.
 * @property {number | null} finalTps Exact provider-reported figure for the last finished step.
 * @property {number} peakTps Highest live or final figure seen in this session.
 * @property {number} tokens Tokens in the last finished step, or the live estimate while streaming.
 * @property {number} totalTokens Provider-reported output tokens summed over every finished step.
 * @property {number} steps Finished steps seen by this plugin.
 */

/**
 * @typedef {Object} Sample
 * @property {number} time
 * @property {number} tokens
 */

/**
 * @typedef {Object} InternalState
 * @property {boolean} streaming
 * @property {number} startedAt When the current step's first token arrived.
 * @property {number} streamedAt When the current step's provider stream ended.
 * @property {Sample[]} samples
 * @property {number} estimatedTokens
 * @property {number | null} exactTokens
 * @property {number} liveTps
 * @property {number | null} finalTps
 * @property {number} peakTps
 * @property {number} totalTokens
 * @property {number} steps
 */

const WINDOW_MS = 3000;
const MIN_WINDOW_SEC = 0.25;
const BYTES_PER_TOKEN = 4;

/**
 * UTF-8 byte length of `text`, matching `TextEncoder#encode`. Counted by hand
 * so the tracker does not rely on a global that may not exist in the host VM.
 * @param {string} text
 * @returns {number}
 */
function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        i += 1;
        continue;
      }
      bytes += 3; // a lone surrogate encodes as U+FFFD
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

class TpsTracker {
  constructor() {
    /** @type {Map<string, InternalState>} */
    this.sessions = new Map();
  }

  /**
   * @param {string} sessionId
   * @returns {InternalState}
   */
  getOrCreate(sessionId) {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        streaming: false,
        startedAt: 0,
        streamedAt: 0,
        samples: [],
        estimatedTokens: 0,
        exactTokens: null,
        liveTps: 0,
        finalTps: null,
        peakTps: 0,
        totalTokens: 0,
        steps: 0,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  /**
   * Reset the per-step accumulators without dropping the last average.
   * @param {string} sessionId
   * @returns {SessionTpsMetrics}
   */
  beginStep(sessionId) {
    const state = this.getOrCreate(sessionId);
    state.streaming = false;
    state.startedAt = 0;
    state.streamedAt = 0;
    state.samples = [];
    state.estimatedTokens = 0;
    state.exactTokens = null;
    state.liveTps = 0;
    return this.snapshot(state);
  }

  /**
   * The current step produced its first token: start the clock.
   * @param {string} sessionId
   * @param {number} [now]
   * @returns {SessionTpsMetrics}
   */
  onFirstToken(sessionId, now = Date.now()) {
    const state = this.getOrCreate(sessionId);
    this.start(state, now);
    return this.snapshot(state);
  }

  /**
   * @param {string} sessionId
   * @param {string} text
   * @param {number} [now]
   * @returns {SessionTpsMetrics}
   */
  onDelta(sessionId, text, now = Date.now()) {
    const state = this.getOrCreate(sessionId);
    this.start(state, now);

    const deltaTokens = utf8ByteLength(text) / BYTES_PER_TOKEN;
    if (deltaTokens > 0) {
      state.estimatedTokens += deltaTokens;
      state.samples.push({ time: now, tokens: deltaTokens });
    }

    return this.recompute(state, now);
  }

  /**
   * The provider stream for the current step ended, before its tools run.
   * Remember the moment so the finished speed excludes tool time.
   * @param {string} sessionId
   * @param {number} [now]
   */
  onStepStreamed(sessionId, now = Date.now()) {
    const state = this.sessions.get(sessionId);
    if (!state || !state.streaming) return;
    state.streamedAt = now;
  }

  /**
   * A step finished. `outputTokens` is the provider count (output + reasoning)
   * and `elapsedMs` the measured first-token to completion time, when known.
   * @param {string} sessionId
   * @param {number} [outputTokens]
   * @param {number} [now]
   * @param {number} [elapsedMs]
   * @returns {SessionTpsMetrics | null}
   */
  onStepEnded(sessionId, outputTokens, now = Date.now(), elapsedMs) {
    const state = this.sessions.get(sessionId);
    if (!state) return null;

    const endAt =
      state.streamedAt > 0 && state.streamedAt >= state.startedAt ? state.streamedAt : now;
    const measuredSec =
      elapsedMs !== undefined && elapsedMs > 0
        ? elapsedMs / 1000
        : state.startedAt > 0
          ? Math.max(endAt - state.startedAt, 0) / 1000
          : 0;

    const totalTokens =
      typeof outputTokens === "number" && outputTokens > 0
        ? Math.round(outputTokens)
        : Math.round(state.estimatedTokens);

    state.streaming = false;
    state.exactTokens = totalTokens;
    state.totalTokens += totalTokens;
    state.steps += 1;

    const final =
      totalTokens > 0 && measuredSec > 0
        ? totalTokens / Math.max(measuredSec, MIN_WINDOW_SEC)
        : state.liveTps;
    state.finalTps = final;
    state.liveTps = final;
    if (final > state.peakTps) state.peakTps = final;

    return this.snapshot(state);
  }

  /**
   * Stop streaming without an exact count (interrupted, failed, or idle).
   * @param {string} sessionId
   * @param {number} [now]
   * @returns {SessionTpsMetrics | null}
   */
  settle(sessionId, now = Date.now()) {
    const state = this.sessions.get(sessionId);
    if (!state || !state.streaming) return null;

    const endAt =
      state.streamedAt > 0 && state.streamedAt >= state.startedAt ? state.streamedAt : now;
    const elapsedSec =
      state.startedAt > 0 ? Math.max(endAt - state.startedAt, 0) / 1000 : 0;
    const estimate = Math.round(state.estimatedTokens);
    const final =
      estimate > 0 && elapsedSec > 0
        ? estimate / Math.max(elapsedSec, MIN_WINDOW_SEC)
        : state.liveTps;

    state.streaming = false;
    state.exactTokens = estimate > 0 ? estimate : null;
    state.finalTps = final;
    state.liveTps = final;
    if (final > state.peakTps) state.peakTps = final;

    return this.snapshot(state);
  }

  /**
   * @param {string} sessionId
   */
  forget(sessionId) {
    this.sessions.delete(sessionId);
  }

  /**
   * Recompute every streaming session, so a paused stream decays to zero.
   * @param {number} [now]
   * @returns {Map<string, SessionTpsMetrics>}
   */
  tick(now = Date.now()) {
    /** @type {Map<string, SessionTpsMetrics>} */
    const updated = new Map();
    for (const [id, state] of this.sessions) {
      if (!state.streaming) continue;
      updated.set(id, this.recompute(state, now));
    }
    return updated;
  }

  /**
   * @param {string} sessionId
   * @returns {SessionTpsMetrics | undefined}
   */
  get(sessionId) {
    const state = this.sessions.get(sessionId);
    return state ? this.snapshot(state) : undefined;
  }

  /**
   * @param {InternalState} state
   * @param {number} now
   */
  start(state, now) {
    if (state.streaming) return;
    state.streaming = true;
    state.startedAt = now;
    state.streamedAt = 0;
    state.samples = [];
    state.estimatedTokens = 0;
    state.exactTokens = null;
    state.liveTps = 0;
  }

  /**
   * @param {InternalState} state
   * @param {number} now
   * @returns {SessionTpsMetrics}
   */
  recompute(state, now) {
    const cutoff = now - WINDOW_MS;
    while (state.samples.length > 0 && state.samples[0].time < cutoff) {
      state.samples.shift();
    }

    // A rate needs a little time to mean anything: a single chunk in the first
    // few milliseconds would read as an enormous spike and poison the peak.
    const elapsedSec = (now - state.startedAt) / 1000;
    if (elapsedSec < MIN_WINDOW_SEC) {
      state.liveTps = 0;
      return this.snapshot(state);
    }

    const windowStart = Math.max(state.startedAt, cutoff);
    const windowTokens = state.samples.reduce((sum, sample) => sum + sample.tokens, 0);
    const windowSec = Math.max((now - windowStart) / 1000, MIN_WINDOW_SEC);

    state.liveTps = windowTokens > 0 ? windowTokens / windowSec : 0;
    if (state.liveTps > state.peakTps) {
      state.peakTps = state.liveTps;
    }

    return this.snapshot(state);
  }

  /**
   * @param {InternalState} state
   * @returns {SessionTpsMetrics}
   */
  snapshot(state) {
    return {
      streaming: state.streaming,
      liveTps: state.liveTps,
      finalTps: state.finalTps,
      peakTps: state.peakTps,
      tokens: state.exactTokens ?? Math.round(state.estimatedTokens),
      totalTokens: state.totalTokens,
      steps: state.steps,
    };
  }
}

module.exports = { TpsTracker };
