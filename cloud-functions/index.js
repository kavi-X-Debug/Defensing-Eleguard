const functions = require("firebase-functions");
const admin = require("firebase-admin");
admin.initializeApp();

const db = admin.database();

const LOW_THRESHOLD = 10;
const HIGH_THRESHOLD = 5;

function toNonNegInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), 1_000_000);
}

function getStreakDedupeKey(signal, eventId) {
  const raw =
    signal.alertId ??
    signal.alertSeq ??
    signal.sequence ??
    signal.nonce ??
    signal.eventUid ??
    signal.timestamp ?? // Use timestamp if available for stable dedupe
    null;
  if (raw !== null && raw !== undefined && String(raw).length > 0) {
    return `alert:${String(raw)}`;
  }
  return `evt:${eventId}`;
}

/**
 * ELEGUARD AUTOMATED DEFENSE TRIGGER (v1 Compat)
 * Streak dedupe: prefer device `alertSeq` / `alertId` so multi-field RTDB patches
 * for one alert do not each advance the streak; else use `context.eventId` (retries reuse same id).
 */
exports.autoDefenseTrigger = functions.database.ref("/iot_signals/{sid}").onUpdate(async (change, context) => {
  const sid = context.params.sid;
  const before   = change.before.val() || {};
  const newValue = change.after.val();

  if (!newValue) return null;

  // ─── MASTER LOCK: Check autoDefense FIRST before anything else ───
  const autoDefenseSnap = await db.ref('defense_system/autoDefense').once('value');
  if (autoDefenseSnap.val() !== true) {
    // Auto defense is disabled — reset this sensor's counters and exit
    await db.ref(`/defending_system/alert_counters/${sid}`).update({
      lowSeverityCount: 0,
      highSeverityCount: 0,
      autoTriggered: false,
      streakDefensePending: null,
    });
    return null;
  }

  // ─── Skip if no critical fields changed (dedupe minor field updates) ───
  if (before.severity === newValue.severity &&
      before.isActive === newValue.isActive &&
      before.timestamp === newValue.timestamp &&
      before.alertId === newValue.alertId &&
      before.alertSeq === newValue.alertSeq) {
    return null;
  }

  const severity = (newValue.severity || "SAFE").toUpperCase();
  const isThreat = ["LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(severity);
  const counterRef = db.ref(`/defending_system/alert_counters/${sid}`);

  if (!isThreat || severity === "SAFE") {
    await counterRef.set({
      lowSeverityCount: 0,
      highSeverityCount: 0,
      lastResetAt: new Date().toISOString(),
      lastStreakDedupeKey: null,
      streakDefensePending: null,
    });

    const defenseRef = db.ref(`/defending_system/sensors/${sid}`);
    const snap = await defenseRef.get();
    if (snap.exists && (snap.val().buzzer?.isActive || snap.val().impulseWave?.isActive)) {
      await defenseRef.update({
        "buzzer/isActive": false,
        "buzzer/activationSource": null,
        "impulseWave/isActive": false,
        "impulseWave/activationSource": null,
      });
      await db.ref("/defending_system/logs").push().set({
        sensorId: sid,
        timestamp: new Date().toISOString(),
        type: "RESET",
        reason: "Zone clear: System auto-reset (SAFE)",
      });
    }
    return null;
  }

  if (newValue.falseAlarm) return null;
  if (!newValue.isActive) return null;

  const streakDedupeKey = getStreakDedupeKey(newValue, context.eventId);

  const txResult = await counterRef.transaction((currRaw) => {
    const curr = currRaw && typeof currRaw === "object" ? { ...currRaw } : {};

    let low = toNonNegInt(curr.lowSeverityCount);
    let high = toNonNegInt(curr.highSeverityCount);

    if (curr.lastProcessedKey === streakDedupeKey) {
      return { ...curr, lowSeverityCount: low, highSeverityCount: high };
    }

    const next = { ...curr, lowSeverityCount: low, highSeverityCount: high };
    delete next.streakDefensePending;

    if (severity === "LOW" || severity === "MEDIUM") {
      high = 0;
      low = low + 1;
      next.highSeverityCount = 0;
      next.lowSeverityCount = low;
      next.lastResetAt = new Date().toISOString();
      if (low >= LOW_THRESHOLD) {
        next.lowSeverityCount = 0;
        next.highSeverityCount = 0;
        next.streakDefensePending = { band: "LOW", severity };
      }
    } else if (severity === "HIGH" || severity === "CRITICAL") {
      low = 0;
      high = high + 1;
      next.lowSeverityCount = 0;
      next.highSeverityCount = high;
      next.lastResetAt = new Date().toISOString();
      if (high >= HIGH_THRESHOLD) {
        next.lowSeverityCount = 0;
        next.highSeverityCount = 0;
        next.streakDefensePending = { band: "HIGH", severity };
      }
    } else {
      return { ...curr, lowSeverityCount: low, highSeverityCount: high };
    }

    next.lastProcessedKey = streakDedupeKey;
    return next;
  });

  if (!txResult.committed) return null;

  const afterCounter = txResult.snapshot.val();
  const pending = afterCounter?.streakDefensePending;

  if (pending && typeof pending === "object") {
    const ts = new Date().toISOString();
    const intensity = pending.band === "HIGH" ? "HIGH" : "LOW";
    const defenseRef = db.ref(`/defending_system/sensors/${sid}`);
    try {
      await defenseRef.update({
        buzzer: {
          isActive: true,
          activatedAt: ts,
          intensity,
          triggerType: "AUTO",
          activationSource: "STREAK_AUTO",
        },
        impulseWave: {
          isActive: true,
          activatedAt: ts,
          intensity,
          triggerType: "AUTO",
          activationSource: "STREAK_AUTO",
        },
      });
      await counterRef.update({
        streakDefensePending: null,
        lastResetAt: ts,
      });
      await db.ref("/defending_system/logs").push().set({
        sensorId: sid,
        timestamp: ts,
        type: "DEFENSE_ACTIVATED",
        triggerType: "AUTO",
        intensity,
        reason:
          pending.band === "HIGH"
            ? `${HIGH_THRESHOLD} HIGH/CRITICAL alerts in a row without SAFE`
            : `${LOW_THRESHOLD} LOW/MEDIUM alerts in a row without SAFE`,
      });
    } catch (e) {
      console.error(`[ACTIVATE_FAIL] ${sid}`, e);
      await counterRef.update({ streakDefensePending: null });
      throw e;
    }
  }

  return null;
});
