"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const trackerModule = /** @type {typeof import("./tps-tracker.js")} */ (require("./tps-tracker.js"));

const FAST_TPS = 40;
const OK_TPS = 15;
const TICK_MS = 250;

module.exports = plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n");
  const Server = ctx.GetService("Server");
  const tracker = new trackerModule.TpsTracker();

  /** @type {Map<string, import("./tps-tracker.js").SessionTpsMetrics>} */
  const metrics = new Map();
  const changed = ctx.CreateSignal();

  /**
   * @param {string} sessionId
   * @param {import("./tps-tracker.js").SessionTpsMetrics | null | undefined} next
   */
  function publish(sessionId, next) {
    if (!next) return;
    metrics.set(sessionId, next);
    changed.Fire();
  }

  /**
   * @param {ServerEvent} event
   * @returns {string | null}
   */
  function sessionIdOf(event) {
    const data = event && event.data;
    return data && typeof data === "object" && typeof data.sessionID === "string"
      ? data.sessionID
      : null;
  }

  /**
   * Events come from every connected server, so sessions on added servers get
   * the badge too. Connections are torn down with the plugin half.
   * @param {string} type
   * @param {(event: ServerEvent) => void} handler
   */
  function watch(type, handler) {
    Server.OnEvent(type, { server: "*" }).Connect(handler);
  }

  watch("session.step.started", (event) => {
    const sessionId = sessionIdOf(event);
    if (sessionId) publish(sessionId, tracker.beginStep(sessionId));
  });

  watch("session.step.first-token", (event) => {
    const sessionId = sessionIdOf(event);
    if (sessionId) publish(sessionId, tracker.onFirstToken(sessionId));
  });

  /** @param {ServerEvent} event */
  function onDelta(event) {
    const data = event && event.data;
    if (!data || typeof data.delta !== "string") return;
    const sessionId = sessionIdOf(event);
    if (sessionId) publish(sessionId, tracker.onDelta(sessionId, data.delta));
  }

  watch("session.text.delta", onDelta);
  watch("session.reasoning.delta", onDelta);

  // The provider stream ended: remember when, so exact speed covers generation
  // only and not the tools a step runs before it ends.
  watch("session.step.streamed", (event) => {
    const sessionId = sessionIdOf(event);
    if (sessionId) tracker.onStepStreamed(sessionId);
  });

  watch("session.step.ended", (event) => {
    const data = event && event.data;
    if (!data || typeof data !== "object") return;
    const sessionId = sessionIdOf(event);
    if (!sessionId) return;

    const tokens = data.tokens && typeof data.tokens === "object" ? data.tokens : {};
    const output =
      (typeof tokens.output === "number" ? tokens.output : 0) +
      (typeof tokens.reasoning === "number" ? tokens.reasoning : 0);

    publish(sessionId, tracker.onStepEnded(sessionId, output > 0 ? output : undefined));
  });

  // A step that failed, an interrupted run, or an idle session settles the
  // badge on the last measured speed instead of leaving it live.
  for (const type of [
    "session.step.failed",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.idle",
  ]) {
    watch(type, (event) => {
      const sessionId = sessionIdOf(event);
      if (sessionId) publish(sessionId, tracker.settle(sessionId));
    });
  }

  watch("session.deleted", (event) => {
    const sessionId = sessionIdOf(event);
    if (!sessionId) return;
    tracker.forget(sessionId);
    if (metrics.delete(sessionId)) changed.Fire();
  });

  // Decay the rolling window smoothly when generation pauses mid-step.
  const timer = setInterval(() => {
    let dirty = false;
    for (const [sessionId, next] of tracker.tick()) {
      const previous = metrics.get(sessionId);
      if (
        !previous ||
        previous.streaming !== next.streaming ||
        previous.liveTps !== next.liveTps ||
        previous.finalTps !== next.finalTps ||
        previous.peakTps !== next.peakTps ||
        previous.tokens !== next.tokens ||
        previous.totalTokens !== next.totalTokens ||
        previous.steps !== next.steps
      ) {
        metrics.set(sessionId, next);
        dirty = true;
      }
    }
    if (dirty) changed.Fire();
  }, TICK_MS);

  ctx.Disposing.Connect(() => clearInterval(timer));

  /**
   * @param {number} tps
   * @returns {SemanticToken}
   */
  function speedColor(tps) {
    if (tps >= FAST_TPS) return "status-success";
    if (tps >= OK_TPS) return "status-warning";
    return "status-danger";
  }

  /**
   * @param {import("./tps-tracker.js").SessionTpsMetrics} value
   * @returns {string}
   */
  function summary(value) {
    const label = value.streaming ? I18n.T("tps.live") : I18n.T("tps.average");
    return [
      `${I18n.T("tps.title")}: ${label}`,
      I18n.T("tps.peak", { value: `${value.peakTps.toFixed(1)} tok/s` }),
      I18n.T("tps.output", { value: `${value.tokens} tok` }),
      I18n.T("tps.steps", { value: value.steps }),
    ].join(" \u00b7 ");
  }

  /**
   * @param {string} sessionId
   * @param {boolean} compact
   * @returns {UiNode | null}
   */
  function renderBadge(sessionId, compact) {
    const value = metrics.get(sessionId);
    if (!value) return null;

    const displayed = value.streaming ? value.liveTps : value.finalTps;
    if (displayed === undefined || displayed === null) return null;

    const dotColor = value.streaming ? speedColor(displayed) : "text-faint";
    const suffix = value.streaming ? "" : ` ${I18n.T("tps.averageShort")}`;
    const shown = compact ? displayed.toFixed(0) : `${displayed.toFixed(1)} tok/s${suffix}`;
    const label = summary(value);

    return ui.row(
      {
        h: 22,
        px: 8,
        gap: 6,
        align: "center",
        justify: "center",
        radius: 999,
        fill: "surface-2",
        border: "border-weak",
        role: "status",
        label,
        help: label,
      },
      [
        ui.box({ w: 6, h: 6, radius: 3, fill: dotColor }),
        ui.text(shown, { size: 11, lineHeight: 1, mono: true, tabular: true, noWrap: true }),
      ],
    );
  }

  ctx.AddSlot({
    id: "tps",
    at: "session.header",
    order: 20,
    render: (view, props) => {
      const sessionId = props.sessionId;
      const compact = props.compact === true;
      const version = `${sessionId ?? ""}:${compact ? 1 : 0}:${I18n.Locale().id}:${changed.Version()}`;

      return view.Memo("tps", version, () => {
        if (!sessionId) return null;
        return renderBadge(sessionId, compact);
      });
    },
  });
});
