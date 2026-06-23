// =============================================
//  EleGuard — Firebase Cloud Functions v2
//  Auto Defense Trigger Engine
// =============================================

const { onValueUpdated } = require("firebase-functions/v2/database");
const { onCall }         = require("firebase-functions/v2/https");
const { initializeApp }  = require("firebase-admin/app");
const { getDatabase }    = require("firebase-admin/database");

initializeApp();

// ─── Thresholds ──────────────────────────────────
const LOW_THRESHOLD  = 10; // 10 LOW/MEDIUM in a row (no SAFE) → trigger
const HIGH_THRESHOLD = 5;  // 5 HIGH/CRITICAL in a row (no SAFE) → trigger

function toNonNegInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), 1_000_000);
}

/**
 * One discrete alert = one streak step. Prefer device-supplied ids so multi-field
 * RTDB patches (severity then timestamp) do not each count as a separate alert.
 * Otherwise CloudEvents `event.id` dedupes at-least-once retries of the *same* write.
 */
function getStreakDedupeKey(signal, eventId) {
  // 1. Prefer explicit unique IDs from the signal
  const explicitId =
    signal.alertId ??
    signal.alertSeq ??
    signal.sequence ??
    signal.nonce ??
    signal.eventUid;

  if (explicitId !== null && explicitId !== undefined && String(explicitId).length > 0) {
    return `id:${String(explicitId)}`;
  }

  // 2. Fallback to Timestamp (very stable if provided)
  if (signal.timestamp) {
    return `ts:${signal.timestamp}`;
  }

  // 3. Fallback to Data Fingerprint (Severity + Amplitude)
  // This helps dedupe split writes (e.g. one for severity, one for amplitude)
  const amp = signal.amplitude != null ? Number(signal.amplitude).toFixed(2) : '0';
  return `fp:${signal.severity || '?'}_${amp}`;
}

// ─── Helper: write defending device state ────────
async function activateDefending(db, sensorId, severity, triggeredBy, triggerType, reason) {
  const now       = new Date().toISOString();
  const intensity =
    severity === "HIGH" || severity === "CRITICAL"
      ? "HIGH"
      : severity === "MEDIUM"
        ? "MEDIUM"
        : "LOW";

  const devicePayload = {
    isActive:          true,
    intensity,
    triggeredBy,
    triggerType,
    activationSource: 'STREAK_AUTO',
    activatedAt:       now,
    deactivatedAt:     null,
    durationSeconds:   0,
  };

  const updates = {};

  // Write per-sensor buzzer & impulseWave state
  updates[`/defending_system/sensors/${sensorId}/buzzer`]      = devicePayload;
  updates[`/defending_system/sensors/${sensorId}/impulseWave`] = devicePayload;

  // New paths requested
  updates["defense_system/status"] = "ACTIVE";
  updates[`defense_system/sensor_controls/${sensorId}`] = { buzzer: true, impulse: true };

  // Write log entry
  const logRef = db.ref("/defending_system/logs").push();
  updates[`/defending_system/logs/${logRef.key}`] = {
    sensorId,
    deviceType:  "BUZZER+IMPULSE_WAVE",
    action:      "ACTIVATED",
    triggerType,
    severity,
    intensity,
    triggeredBy,
    timestamp:   now,
    reason,
  };

  await db.ref("/").update(updates);
  console.log(`[ACTIVATE] Sensor ${sensorId} | ${triggerType} | ${reason}`);
}

async function deactivateDefending(db, sensorId, reason) {
  const now = new Date().toISOString();
  const updates = {};

  updates[`/defending_system/sensors/${sensorId}/buzzer/isActive`]      = false;
  updates[`/defending_system/sensors/${sensorId}/buzzer/deactivatedAt`] = now;
  updates[`/defending_system/sensors/${sensorId}/buzzer/activationSource`]      = null;
  updates[`/defending_system/sensors/${sensorId}/impulseWave/isActive`]      = false;
  updates[`/defending_system/sensors/${sensorId}/impulseWave/deactivatedAt`] = now;
  updates[`/defending_system/sensors/${sensorId}/impulseWave/activationSource`] = null;

  // New paths requested
  updates["defense_system/status"] = "STANDBY";
  updates[`defense_system/sensor_controls/${sensorId}`] = { buzzer: false, impulse: false };

  // Write log entry
  const logRef = db.ref("/defending_system/logs").push();
  updates[`/defending_system/logs/${logRef.key}`] = {
    sensorId,
    deviceType:  "BUZZER+IMPULSE_WAVE",
    action:      "DEACTIVATED",
    triggerType: "AUTO",
    severity:    "SAFE",
    intensity:   "NONE",
    triggeredBy: "auto",
    timestamp:   now,
    reason,
  };

  await db.ref("/").update(updates);
  console.log(`[DEACTIVATE] Sensor ${sensorId} | ${reason}`);
}

// ─── Main Signal Listener ────────────────────────
exports.autoDefenseTrigger = onValueUpdated(
  "/iot_signals/{sensorId}",
  async (event) => {
    const db = getDatabase();
    const sensorId = event.params.sensorId;
    const before = event.data.before.val() || {};
    const signal = event.data.after.val();

    if (!signal) {
      console.log(`[SKIP] No data for ${sensorId}`);
      return null;
    }

    // --- Authority Gating ---
    const autoDefenseSnap = await db.ref("defense_system/autoDefense").once("value");
    const isAutoDefenseEnabled = autoDefenseSnap.val() === true;

    // --- Fix 3: Global Duplicate Guard (lastProcessedKey) ---
    // Read current counter state for dedupe check
    const counterRef = db.ref(`/defending_system/alert_counters/${sensorId}`);
    const counterSnap = await counterRef.once("value");
    const counters = counterSnap.val() || {};

    const lastKey = counters.lastProcessedKey || "";
    const currentKey = signal.timestamp || "";

    if (currentKey && lastKey === currentKey) {
      console.log(`[SKIP] Duplicate signal detected for ${sensorId} (${currentKey})`);
      return null;
    }

    // ─── Skip if no critical fields changed (dedupe minor field updates) ───
    if (before.severity === signal.severity &&
        before.isActive === signal.isActive &&
        before.timestamp === signal.timestamp &&
        before.alertId === signal.alertId &&
        before.alertSeq === signal.alertSeq &&
        before.amplitude === signal.amplitude) {
      return null;
    }

    const { severity, isActive, falseAlarm, timestamp } = signal;
    const sevNorm =
      severity == null || severity === ""
        ? "SAFE"
        : String(severity).toUpperCase();
    const isThreat = ["LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(sevNorm);

    // --- Fix 2: Reset counters when disabled (Manual Mode) ---
    if (!isAutoDefenseEnabled) {
      const updates = {};
      updates[`/defending_system/alert_counters/${sensorId}/highSeverityCount`] = 0;
      updates[`/defending_system/alert_counters/${sensorId}/lowSeverityCount`] = 0;
      updates[`/defending_system/alert_counters/${sensorId}/autoTriggered`] = false;
      updates[`/defending_system/alert_counters/${sensorId}/streakDefensePending`] = null;
      updates[`/defending_system/alert_counters/${sensorId}/lastProcessedKey`] = currentKey;

      if (isThreat && isActive && !falseAlarm) {
        console.log(`[MANUAL_PENDING] Threat detected for ${sensorId} while disabled.`);
        updates["defense_system/status"] = "ALERT_PENDING";
        updates["defense_system/lastActivated"] = {
          timestamp: new Date().toISOString(),
          sensorId: sensorId,
          zone: sensorId
        };
      }

      await db.ref("/").update(updates);
      return null;
    }

    const streakDedupeKey = getStreakDedupeKey(signal, event.id);

    const txResult = await counterRef.transaction((curr) => {
      // Ensure we have a valid object to work with
      const data = (curr && typeof curr === 'object') ? curr : {
        lowSeverityCount: 0,
        highSeverityCount: 0,
        autoTriggered: false
      };

      const lastKey = data.lastProcessedKey;
      if (lastKey === streakDedupeKey) return; // Exact match dedupe

      // Time-window dedupe: if same severity and extremely close in time, likely a duplicate write
      const lastTime = new Date(data.lastAlertAt || 0).getTime();
      const nowMs = new Date().getTime();
      const signalTime = timestamp ? new Date(timestamp).getTime() : nowMs;
      
      if (Math.abs(signalTime - lastTime) < 1500 && data.lastProcessedSeverity === sevNorm) {
        console.log(`[DEDUPE] Skipping near-simultaneous duplicate for ${sensorId}`);
        return; 
      }

      let low = toNonNegInt(data.lowSeverityCount);
      let high = toNonNegInt(data.highSeverityCount);

      const next = { 
        ...data, 
        lastProcessedKey: streakDedupeKey,
        lastProcessedSeverity: sevNorm,
        lastAlertAt: new Date(signalTime).toISOString()
      };
      delete next.streakDefensePending;

      if (sevNorm === "LOW" || sevNorm === "MEDIUM") {
        low++;
        high = 0;
        next.lowSeverityCount = low;
        next.highSeverityCount = 0;
        if (low >= LOW_THRESHOLD) {
          next.lowSeverityCount = 0;
          next.streakDefensePending = { band: "LOW", severity: sevNorm };
        }
      } else if (sevNorm === "HIGH" || sevNorm === "CRITICAL") {
        high++;
        low = 0;
        next.highSeverityCount = high;
        next.lowSeverityCount = 0;
        if (high >= HIGH_THRESHOLD) {
          next.highSeverityCount = 0;
          next.streakDefensePending = { band: "HIGH", severity: sevNorm };
        }
      } else if (sevNorm === "SAFE") {
        next.lowSeverityCount = 0;
        next.highSeverityCount = 0;
        next.autoTriggered = false;
      } else {
        return data; // No change for other severities
      }

      next.lastResetAt = new Date().toISOString();
      return next;
    });

    if (!txResult.committed) {
      console.warn(`[RTDB_TX_FAIL] Sensor: ${sensorId} | Reason: Deduplicated or Contested`);
      return null;
    }

    const afterCounter = txResult.snapshot.val();
    const pending = afterCounter?.streakDefensePending;

    if (pending && typeof pending === "object") {
      const actSev = pending.severity || sevNorm;
      try {
        await activateDefending(
          db,
          sensorId,
          actSev,
          "auto",
          "AUTO",
          pending.band === "HIGH"
            ? `${HIGH_THRESHOLD} HIGH/CRITICAL alerts in a row without SAFE triggered auto defense`
            : `${LOW_THRESHOLD} LOW/MEDIUM alerts in a row without SAFE triggered auto defense`
        );
        await counterRef.update({
          streakDefensePending: null,
          autoTriggered:       true,
          lastResetAt:         new Date().toISOString(),
          lastProcessedKey:    currentKey,
        });
      } catch (e) {
        console.error(`[ACTIVATE_FAIL] ${sensorId}`, e);
        await counterRef.update({ streakDefensePending: null });
        throw e;
      }
    } else if (sevNorm === "LOW" || sevNorm === "MEDIUM") {
      console.log(
        `[COUNTER] ${sensorId} LOW/MED: ${toNonNegInt(afterCounter?.lowSeverityCount)}/${LOW_THRESHOLD}`
      );
    } else if (sevNorm === "HIGH" || sevNorm === "CRITICAL") {
      console.log(
        `[COUNTER] ${sensorId} HIGH/CRIT: ${toNonNegInt(afterCounter?.highSeverityCount)}/${HIGH_THRESHOLD}`
      );
    } else if (sevNorm === "SAFE") {
      console.log(`[COUNTER] ${sensorId} reset to SAFE. Counters cleared.`);
      
      // Auto-deactivate if defense was active for this sensor
      const defSnap = await db.ref(`/defending_system/sensors/${sensorId}`).once("value");
      const defVal = defSnap.val() || {};
      const isAnyActive = 
        (defVal.buzzer && defVal.buzzer.isActive) || 
        (defVal.impulseWave && defVal.impulseWave.isActive);
      
      if (isAnyActive) {
        await deactivateDefending(db, sensorId, "System received SAFE signal, resetting counters and deactivating hardware.");
      }
    }

    return null;
  }
);

/**
 * Reset all counters and hardware immediately when autoDefense is toggled.
 * This ensures a clean slate when switching between Manual and Auto modes.
 */
exports.onAutoDefenseToggle = onValueUpdated(
  "/defense_system/autoDefense",
  async (event) => {
    const db = getDatabase();
    
    // Read sensor IDs from alert_counters
    const countersSnap = await db.ref("defending_system/alert_counters").once("value");
    const existingIds = Object.keys(countersSnap.val() || {});
    const knownIds = ["S1","S2","S3","S4","S5","S6","S7","S8","S9","S10","S11","S12","S13","S14"];
    const allSensorIds = [...new Set([...existingIds, ...knownIds])];

    const updates = {};
    
    // Reset Global Status to STANDBY on any mode change
    updates["defense_system/status"] = "STANDBY";

    allSensorIds.forEach((id) => {
      // Reset Counters
      updates[`defending_system/alert_counters/${id}/highSeverityCount`] = 0;
      updates[`defending_system/alert_counters/${id}/lowSeverityCount`]  = 0;
      updates[`defending_system/alert_counters/${id}/autoTriggered`]     = false;
      updates[`defending_system/alert_counters/${id}/streakDefensePending`] = null;
      updates[`defending_system/alert_counters/${id}/lastProcessedKey`]  = null;

      // Force Deactivate Hardware
      updates[`defending_system/sensors/${id}/buzzer/isActive`]         = false;
      updates[`defending_system/sensors/${id}/buzzer/activationSource`] = null;
      updates[`defending_system/sensors/${id}/impulseWave/isActive`]         = false;
      updates[`defending_system/sensors/${id}/impulseWave/activationSource`] = null;
    });

    await db.ref("/").update(updates);
    console.log("[TOGGLE] AutoDefense mode changed: System reset for clean slate.");
    return null;
  }
);

// ─── Manual Controls ─────────────────────────────

/**
 * Trigger defense manually via admin button.
 */
exports.manualTriggerDefense = onCall(async (request) => {
  const sensorId = request.data.sensorId || "GLOBAL";
  const db = getDatabase();
  const now = new Date().toISOString();
  
  const updates = {};
  updates["defense_system/status"] = "ACTIVE";
  updates[`defense_system/sensor_controls/${sensorId}`] = { buzzer: true, impulse: true };
  
  const devicePayload = {
    isActive:          true,
    intensity:         "HIGH",
    triggeredBy:       "admin",
    triggerType:       "MANUAL",
    activationSource:  'MANUAL_OVERRIDE',
    activatedAt:       now,
    deactivatedAt:     null,
    durationSeconds:   0,
  };
  updates[`/defending_system/sensors/${sensorId}/buzzer`]      = devicePayload;
  updates[`/defending_system/sensors/${sensorId}/impulseWave`] = devicePayload;

  const logRef = db.ref("/defending_system/logs").push();
  updates[`/defending_system/logs/${logRef.key}`] = {
    sensorId,
    deviceType:  "BUZZER+IMPULSE_WAVE",
    action:      "ACTIVATED",
    triggerType: "MANUAL",
    severity:    "HIGH",
    intensity:   "HIGH",
    triggeredBy: "admin",
    timestamp:   now,
    reason:      "Manual trigger by administrator",
  };

  await db.ref("/").update(updates);
  console.log(`[MANUAL_ACTIVATE] Admin triggered defense for ${sensorId}`);
  return { success: true };
});

/**
 * Deactivate defense manually via admin button.
 */
exports.manualDeactivateDefense = onCall(async (request) => {
  const sensorId = request.data.sensorId || "GLOBAL";
  const db = getDatabase();
  const now = new Date().toISOString();
  
  const updates = {};
  updates["defense_system/status"] = "STANDBY";
  updates[`defense_system/sensor_controls/${sensorId}`] = { buzzer: false, impulse: false };

  updates[`/defending_system/sensors/${sensorId}/buzzer/isActive`]      = false;
  updates[`/defending_system/sensors/${sensorId}/buzzer/deactivatedAt`] = now;
  updates[`/defending_system/sensors/${sensorId}/impulseWave/isActive`]      = false;
  updates[`/defending_system/sensors/${sensorId}/impulseWave/deactivatedAt`] = now;

  const logRef = db.ref("/defending_system/logs").push();
  updates[`/defending_system/logs/${logRef.key}`] = {
    sensorId,
    deviceType:  "BUZZER+IMPULSE_WAVE",
    action:      "DEACTIVATED",
    triggerType: "MANUAL",
    severity:    "SAFE",
    intensity:   "NONE",
    triggeredBy: "admin",
    timestamp:   now,
    reason:      "Manual reset by administrator",
  };

  await db.ref("/").update(updates);
  console.log(`[MANUAL_DEACTIVATE] Admin reset defense for ${sensorId}`);
  return { success: true };
});
