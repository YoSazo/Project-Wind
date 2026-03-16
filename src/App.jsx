import { useEffect, useMemo, useRef, useState } from "react";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  advanceSimulation,
  appendBridgeEvent,
  createInitialSimulationState,
  getSimulationSnapshot,
  syncBridgeInputs,
  triggerManualAircraft,
  triggerManualStorm,
} from "./simulation.js";
import {
  buildEffectiveSnapshot,
  buildExportRow,
  buildSensorHealth,
  buildSensorRows,
  createCsv,
} from "./sensorBridge.js";

const HARDWARE_URL = "ws://housebrain.local:8765";
const SPEED_OPTIONS = [1, 5, 30];
const MODE_OPTIONS = ["SIMULATION", "HARDWARE"];

function isValidHardwarePacket(packet) {
  if (!packet || typeof packet !== "object") {
    return false;
  }

  const requiredNumberFields = [
    "timestamp",
    "tetherTension",
    "groundWind",
    "powerOutput",
    "currentConductor1",
    "currentConductor2",
    "currentConductor3",
    "batterySoc",
    "batteryVoltage",
    "batteryDelta",
    "tetherPayout",
    "imuPitch",
    "imuRoll",
    "imuAngularVariance",
    "nearestAircraftKm",
  ];

  return (
    requiredNumberFields.every((field) => typeof packet[field] === "number" && Number.isFinite(packet[field])) &&
    typeof packet.adsbAlert === "boolean"
  );
}

function StatCard({ label, value, unit, tone = "default", hint }) {
  return (
    <div className={`stat-card stat-card--${tone}`}>
      <span className="stat-label">{label}</span>
      <div className="stat-value-row">
        <strong className="stat-value">{value}</strong>
        {unit ? <span className="stat-unit">{unit}</span> : null}
      </div>
      {hint ? <span className="stat-hint">{hint}</span> : null}
    </div>
  );
}

function MetricBar({ label, value, max, tone, text }) {
  const width = Math.max(4, Math.min(100, (value / max) * 100));
  return (
    <div className="metric-bar">
      <div className="metric-bar__header">
        <span>{label}</span>
        <span>{text}</span>
      </div>
      <div className="metric-bar__track">
        <div className={`metric-bar__fill metric-bar__fill--${tone}`} style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}

function UnitCard({ kite }) {
  return (
    <article className="unit-card">
      <div className="unit-card__header">
        <strong>{kite.name}</strong>
        <span>{kite.windSpeed.toFixed(1)} m/s</span>
      </div>
      <div className="unit-card__stats">
        <div>
          <span>Altitude</span>
          <strong>{kite.altitude.toFixed(0)} m</strong>
        </div>
        <div>
          <span>Power</span>
          <strong>{kite.powerKw.toFixed(1)} kW</strong>
        </div>
        <div>
          <span>Tension</span>
          <strong>{kite.tetherTensionKg.toFixed(0)} kgf</strong>
        </div>
        <div>
          <span>AoA</span>
          <strong>{kite.angleOfAttackDeg.toFixed(1)} deg</strong>
        </div>
        <div>
          <span>Line current</span>
          <strong>{formatCurrent(kite.currentLoadAmps)}</strong>
        </div>
        <div>
          <span>Heat</span>
          <strong>{kite.heatIndex.toFixed(0)} / 100</strong>
        </div>
        <div>
          <span>Tether TTL</span>
          <strong>{kite.tetherHoursRemaining.toFixed(1)} hrs</strong>
        </div>
        <div>
          <span>Stability</span>
          <strong>{kite.stabilityIndex.toFixed(2)}</strong>
        </div>
      </div>
    </article>
  );
}

function SensorRow({ row }) {
  return (
    <div className="sensor-row">
      <div className="sensor-row__cell sensor-row__cell--sensor">
        <strong>{row.sensorName}</strong>
      </div>
      <div className="sensor-row__cell sensor-row__cell--hardware">{row.hardwareDescription}</div>
      <div className="sensor-row__cell sensor-row__cell--value">{row.value}</div>
      <div className="sensor-row__cell sensor-row__cell--source">
        <span className={`source-badge source-badge--${row.sourceTone}`}>{row.sourceLabel}</span>
      </div>
      <div className="sensor-row__cell sensor-row__cell--time">{row.lastUpdated}</div>
    </div>
  );
}

function getDistrictTone(snapshot) {
  if (snapshot.supplyBalance === "surplus") {
    return "good";
  }
  if (snapshot.supplyBalance === "meeting") {
    return "accent";
  }
  return "warn";
}

function getBatteryTone(snapshot) {
  if (snapshot.netBatteryKw > 1) {
    return "good";
  }
  if (snapshot.netBatteryKw < -1) {
    return "warn";
  }
  return "accent";
}

function formatPowerStatus(snapshot) {
  if (snapshot.supplyBalance === "surplus") {
    return `Surplus ${snapshot.surplusKw.toFixed(1)} kW`;
  }
  if (snapshot.supplyBalance === "meeting") {
    return "Load matched";
  }
  if (snapshot.shortfallKw > 0) {
    return `Unserved ${snapshot.shortfallKw.toFixed(1)} kW`;
  }
  return `Battery support ${(snapshot.supportedLoadKw - snapshot.fleetPowerKw).toFixed(1)} kW`;
}

function formatCurrent(amps) {
  const magnitude = Math.abs(amps);
  if (magnitude >= 1000) {
    return `${(magnitude / 1000).toFixed(1)} kA`;
  }
  return `${magnitude.toFixed(1)} A`;
}

function getThesisCopy(snapshot, mode, liveConnected) {
  if (mode === "HARDWARE" && liveConnected) {
    return `LIVE bridge. ${snapshot.districtStatusLabel}; battery ${snapshot.netBatteryKw > 0 ? "charging" : snapshot.netBatteryKw < 0 ? "discharging" : "balanced"} ${snapshot.netBatteryKw > 0 ? "+" : ""}${snapshot.netBatteryKw.toFixed(1)} kW.`;
  }
  if (snapshot.dualHarvest.active) {
    return `Steady harvest lock. Battery +${snapshot.netBatteryKw.toFixed(1)} kW.`;
  }
  if (snapshot.supplyBalance === "meeting") {
    return "Fleet is covering district demand.";
  }
  if (snapshot.supplyBalance === "surplus") {
    return "Fleet is ahead of load; storage is charging.";
  }
  if (snapshot.shortfallKw > 0) {
    return `Battery empty; district short ${snapshot.shortfallKw.toFixed(1)} kW.`;
  }
  return "Battery is covering the fleet gap.";
}

function App() {
  const [mode, setMode] = useState("SIMULATION");
  const [speed, setSpeed] = useState(1);
  const [simulation, setSimulation] = useState(() => createInitialSimulationState());
  const [bridge, setBridge] = useState({
    status: "idle",
    lastPacket: null,
  });

  const disconnectLoggedRef = useRef(false);
  const tensionHistoryRef = useRef([]);
  const exportHistoryRef = useRef([]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setSimulation((previous) => advanceSimulation(previous, speed));
    }, 1000);

    return () => window.clearInterval(timer);
  }, [speed]);

  useEffect(() => {
    if (mode !== "HARDWARE") {
      setBridge((previous) => ({
        ...previous,
        status: "idle",
      }));
      tensionHistoryRef.current = [];
      disconnectLoggedRef.current = false;
      setSimulation((previous) =>
        syncBridgeInputs(previous, {
          stormActive: false,
          adsbActive: false,
          nearestAircraftDistance: null,
        }),
      );
      return undefined;
    }

    let active = true;
    const socket = new WebSocket(HARDWARE_URL);
    setBridge((previous) => ({
      ...previous,
      status: "connecting",
    }));

    socket.onopen = () => {
      if (!active) {
        return;
      }
      disconnectLoggedRef.current = false;
      setBridge((previous) => ({
        ...previous,
        status: "connected",
      }));
    };

    socket.onmessage = (event) => {
      if (!active) {
        return;
      }

      try {
        const packet = JSON.parse(event.data);
        if (!isValidHardwarePacket(packet)) {
          return;
        }

        setBridge({
          status: "connected",
          lastPacket: packet,
        });
      } catch {
        // Ignore malformed packets and keep the last valid sample.
      }
    };

    const handleDisconnect = () => {
      if (!active) {
        return;
      }
      setBridge((previous) => ({
        ...previous,
        status: "disconnected",
      }));
    };

    socket.onerror = handleDisconnect;
    socket.onclose = handleDisconnect;

    return () => {
      active = false;
      socket.close();
    };
  }, [mode]);

  useEffect(() => {
    if (mode !== "HARDWARE") {
      return;
    }

    if (bridge.status === "disconnected" && !disconnectLoggedRef.current) {
      disconnectLoggedRef.current = true;
      setSimulation((previous) =>
        appendBridgeEvent(
          previous,
          "critical",
          "Sensor Bridge Disconnect",
          `Hardware link to ${HARDWARE_URL} dropped. Falling back to simulation inputs.`,
        ),
      );
      setSimulation((previous) =>
        syncBridgeInputs(previous, {
          stormActive: false,
          adsbActive: false,
          nearestAircraftDistance: null,
        }),
      );
    }
  }, [bridge.status, mode]);

  useEffect(() => {
    if (mode !== "HARDWARE" || bridge.status !== "connected" || !bridge.lastPacket) {
      tensionHistoryRef.current = [];
      setSimulation((previous) =>
        syncBridgeInputs(previous, {
          stormActive: false,
          adsbActive: false,
          nearestAircraftDistance: null,
        }),
      );
      return;
    }

    const packet = bridge.lastPacket;
    const history = tensionHistoryRef.current.filter((sample) => packet.timestamp - sample.timestamp <= 60);
    const nextSample = {
      timestamp: packet.timestamp,
      value: packet.tetherTension,
    };

    if (history.length && history[history.length - 1].timestamp === packet.timestamp) {
      history[history.length - 1] = nextSample;
    } else {
      history.push(nextSample);
    }

    tensionHistoryRef.current = history;
    const mean = history.reduce((sum, sample) => sum + sample.value, 0) / Math.max(history.length, 1);
    const variance =
      history.reduce((sum, sample) => sum + (sample.value - mean) ** 2, 0) /
      Math.max(history.length, 1);
    const normalizedVariance = Math.sqrt(variance) / Math.max(mean, 0.1);
    const stormActive = history.length >= 5 && normalizedVariance > 0.35;
    const adsbActive = packet.adsbAlert && packet.nearestAircraftKm <= 5;

    setSimulation((previous) =>
      syncBridgeInputs(previous, {
        stormActive,
        adsbActive,
        nearestAircraftDistance: packet.nearestAircraftKm,
      }),
    );
  }, [bridge.lastPacket, bridge.status, mode]);

  const simSnapshot = useMemo(() => getSimulationSnapshot(simulation), [simulation]);
  const effective = useMemo(
    () => buildEffectiveSnapshot(simSnapshot, bridge, mode),
    [bridge, mode, simSnapshot],
  );
  const snapshot = effective.snapshot;
  const sensorValues = effective.sensorValues;
  const liveConnected = effective.liveConnected;

  useEffect(() => {
    const row = buildExportRow(sensorValues);
    const history = [...exportHistoryRef.current];
    if (history.length && history[history.length - 1].simClock === row.simClock) {
      history[history.length - 1] = row;
    } else {
      history.push(row);
    }
    exportHistoryRef.current = history.slice(-600);
  }, [sensorValues]);

  const sensorRows = useMemo(
    () => buildSensorRows(mode, bridge, simSnapshot, sensorValues),
    [bridge, mode, sensorValues, simSnapshot],
  );
  const sensorHealth = useMemo(() => buildSensorHealth(mode, bridge), [bridge, mode]);
  const chartAlerts = useMemo(
    () => snapshot.activeAlerts.filter((alert) => alert.id !== "dual-harvest"),
    [snapshot.activeAlerts],
  );

  const districtTone = getDistrictTone(snapshot);
  const batteryTone = getBatteryTone(snapshot);
  const bridgeStatusLabel =
    mode === "SIMULATION"
      ? "SIM ONLY"
      : bridge.status === "connected"
        ? "LIVE LINK"
        : bridge.status === "connecting"
          ? "CONNECTING"
          : "SIM FALLBACK";
  const powerModeLabel =
    snapshot.powerFlowDirection === "charging"
      ? "Charging battery"
      : snapshot.powerFlowDirection === "discharging"
        ? "Discharging battery"
        : "Balanced";
  const batteryBusCurrentLabel = formatCurrent(sensorValues.batteryBusCurrent ?? 0);
  const tetherLineCurrentLabel = formatCurrent(sensorValues.currentLoad ?? 0);

  function handleExport() {
    const rows = exportHistoryRef.current.slice(-600);
    if (!rows.length) {
      return;
    }

    const csv = createCsv(rows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `kite-turbine-sensor-log-${Date.now()}.csv`;
    link.click();
    window.URL.revokeObjectURL(url);
  }

  return (
    <div className="app-shell">
      <div className="backdrop-grid" />
      <header className="topbar">
        <div>
          <p className="eyebrow">Tethered Kite Wind Turbine Fleet</p>
          <h1>Kite Turbine Control Deck</h1>
        </div>
        <div className="topbar__side">
          <div className="topbar__status">
            <div className="clock-chip">
              <span>Clock</span>
              <strong>{snapshot.simClock}</strong>
            </div>
            <div className="clock-chip">
              <span>Mode</span>
              <strong>{mode.toLowerCase()}</strong>
            </div>
            <div className="clock-chip">
              <span>Bridge</span>
              <strong>{bridgeStatusLabel}</strong>
            </div>
            <div className="clock-chip">
              <span>Fleet</span>
              <strong>{snapshot.unitCount} kites online</strong>
            </div>
            {snapshot.dualHarvest.active ? (
              <div className="clock-chip clock-chip--good">
                <span>Harvest</span>
                <strong>Steady lock</strong>
              </div>
            ) : null}
          </div>
          <div className="header-actions">
            <div className="mode-toggle">
              {MODE_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={option === mode ? "is-active" : ""}
                  onClick={() => setMode(option)}
                >
                  {option}
                </button>
              ))}
            </div>
            <button type="button" className="action-button" onClick={handleExport}>
              DATA EXPORT
            </button>
          </div>
        </div>
      </header>

      {mode === "HARDWARE" && bridge.status === "disconnected" ? (
        <div className="connection-banner">
          CONNECTION LOST. Sensor bridge is falling back to simulation values while {HARDWARE_URL} is unavailable.
        </div>
      ) : null}

      <main className="dashboard">
        <section className="panel panel--metrics">
          <div className="panel__header">
            <p className="eyebrow">Live Metrics</p>
            <h2>Fleet + Grid</h2>
          </div>

          <div className="stat-grid">
            <StatCard
              label="Wind @ harvest band"
              value={snapshot.windSpeedAtAltitude.toFixed(1)}
              unit="m/s"
              tone="accent"
              hint={`${snapshot.windSpeedRange.min.toFixed(1)}-${snapshot.windSpeedRange.max.toFixed(1)} m/s across both kites`}
            />
            <StatCard
              label="Fleet altitude band"
              value={snapshot.avgAltitude.toFixed(0)}
              unit="m"
              hint={`${snapshot.kites[0].altitude.toFixed(0)} m / ${snapshot.kites[1].altitude.toFixed(0)} m`}
            />
            <StatCard
              label="Fleet output"
              value={snapshot.fleetPowerKw.toFixed(1)}
              unit="kW"
              tone={districtTone}
              hint={`${snapshot.sweptArea.toFixed(1)} m2 swept area per kite`}
            />
            <StatCard
              label="Battery SOC"
              value={snapshot.batterySocPct.toFixed(1)}
              unit="%"
              tone={snapshot.batterySocPct < 25 ? "warn" : "good"}
              hint={`${snapshot.batteryKwh.toFixed(1)} / ${snapshot.batteryCapacityKwh} kWh`}
            />
            <StatCard
              label="Battery delta"
              value={`${snapshot.netBatteryKw > 0 ? "+" : ""}${snapshot.netBatteryKw.toFixed(1)}`}
              unit="kW"
              tone={batteryTone}
              hint={powerModeLabel}
            />
            <StatCard
              label="Tether TTL floor"
              value={snapshot.tetherHoursRemaining.toFixed(1)}
              unit="hrs"
              tone={snapshot.tetherHoursRemaining < 120 ? "critical" : snapshot.tetherHoursRemaining < 250 ? "warn" : "default"}
              hint="Lowest remaining life across both tethers"
            />
            <StatCard
              label="District status"
              value={snapshot.districtStatusLabel}
              tone={districtTone}
              hint={getThesisCopy(snapshot, mode, liveConnected)}
            />
            <StatCard
              label="City load vs fleet"
              value={`${snapshot.cityLoadKw.toFixed(0)} / ${snapshot.fleetPowerKw.toFixed(0)}`}
              unit="kW"
              tone={districtTone}
              hint={formatPowerStatus(snapshot)}
            />
          </div>

          <div className="subpanel">
            <div className="subpanel__header">
              <h3>Dual-Kite Fleet</h3>
              <span>{snapshot.wingspanMeters} m wingspan per unit</span>
            </div>
            <MetricBar
              label="Fleet stability index"
              value={snapshot.stability.value}
              max={1}
              tone={snapshot.stability.value > 0.78 ? "good" : "warn"}
              text={snapshot.stability.value.toFixed(2)}
            />
            <div className="unit-grid">
              {snapshot.kites.map((kite) => (
                <UnitCard key={kite.id} kite={kite} />
              ))}
            </div>
          </div>

          <div className="flow-card">
            <div className="flow-card__header">
              <h3>Ground Station</h3>
              <span>{powerModeLabel}</span>
            </div>
            <div className="flow-card__track">
              <div className="flow-node">
                <span>Fleet</span>
                <strong>{snapshot.fleetPowerKw.toFixed(1)} kW</strong>
              </div>
              <div className={`flow-arrow flow-arrow--${snapshot.powerFlowDirection}`} />
              <div className="flow-node">
                <span>Battery</span>
                <strong>{snapshot.netBatteryKw > 0 ? "+" : ""}{snapshot.netBatteryKw.toFixed(1)} kW</strong>
              </div>
              <div className="flow-arrow flow-arrow--grid" />
              <div className="flow-node">
                <span>District</span>
                <strong>{snapshot.supportedLoadKw.toFixed(1)} kW</strong>
              </div>
            </div>
            <div className="electrical-summary">
              <div className="electrical-summary__item">
                <span>Tether line current</span>
                <strong>{tetherLineCurrentLabel}</strong>
                <small>Stepped transmission path</small>
              </div>
              <div className="electrical-summary__item">
                <span>Battery bus current</span>
                <strong>{batteryBusCurrentLabel}</strong>
                <small>
                  {snapshot.netBatteryKw > 0
                    ? "Bank charging"
                    : snapshot.netBatteryKw < 0
                      ? "Bank discharging"
                      : "Bank idle"}
                </small>
              </div>
            </div>
            <p className="flow-footnote">{getThesisCopy(snapshot, mode, liveConnected)}</p>
          </div>

          <div className="sensor-bridge">
            <div className="subpanel__header">
              <h3>Sensor Bridge</h3>
              <span>{liveConnected ? "Live hardware packet stream" : "Simulation mapped sensor values"}</span>
            </div>
            <div className="sensor-bridge__table">
              <div className="sensor-row sensor-row--header">
                <div className="sensor-row__cell sensor-row__cell--sensor">Sensor</div>
                <div className="sensor-row__cell sensor-row__cell--hardware">Hardware</div>
                <div className="sensor-row__cell sensor-row__cell--value">Current value</div>
                <div className="sensor-row__cell sensor-row__cell--source">Source</div>
                <div className="sensor-row__cell sensor-row__cell--time">Last update</div>
              </div>
              {sensorRows.map((row) => (
                <SensorRow key={row.key} row={row} />
              ))}
              <div className="sensor-health">
                <div>
                  <span>Total sensors mapped</span>
                  <strong>{sensorHealth.totalSensors}</strong>
                </div>
                <div>
                  <span>Sensors LIVE</span>
                  <strong>{sensorHealth.liveSensors}</strong>
                </div>
                <div>
                  <span>SIM fallback</span>
                  <strong>{sensorHealth.simFallbackSensors}</strong>
                </div>
                <div>
                  <span>Last full packet</span>
                  <strong>{sensorHealth.lastFullPacketTimestamp}</strong>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="panel panel--chart">
          <div className="panel__header">
            <div>
              <p className="eyebrow">Ten-Minute Fleet Trace</p>
              <h2>Altitude + Supply Flip</h2>
            </div>
            <div className="speed-control">
              {SPEED_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={option === speed ? "is-active" : ""}
                  onClick={() => setSpeed(option)}
                >
                  {option}x
                </button>
              ))}
            </div>
          </div>

          <div className={`thesis-strip thesis-strip--${districtTone}`}>
            <div>
              <span>District Status</span>
              <strong>{snapshot.districtStatusLabel}</strong>
            </div>
            <div>
              <span>Battery Flow</span>
              <strong>{snapshot.netBatteryKw > 0 ? "+" : ""}{snapshot.netBatteryKw.toFixed(1)} kW</strong>
            </div>
            <p>{getThesisCopy(snapshot, mode, liveConnected)}</p>
          </div>

          {chartAlerts.length ? (
            <div className="alert-stack">
              {chartAlerts.map((alert) => (
                <div key={alert.id} className={`alert-chip alert-chip--${alert.severity}`}>
                  <strong>{alert.title}</strong>
                  <span>{alert.detail}</span>
                </div>
              ))}
            </div>
          ) : null}

          <div className="chart-panel">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={snapshot.chartHistory} margin={{ top: 20, right: 24, bottom: 12, left: 6 }}>
                <defs>
                  <linearGradient id="powerGlow" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#41f2c2" stopOpacity={0.95} />
                    <stop offset="100%" stopColor="#41f2c2" stopOpacity={0.35} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(145, 172, 214, 0.12)" vertical={false} />
                <XAxis
                  dataKey="clock"
                  minTickGap={38}
                  tick={{ fill: "#95a6c8", fontSize: 11 }}
                  axisLine={{ stroke: "rgba(145, 172, 214, 0.18)" }}
                  tickLine={false}
                />
                <YAxis
                  yAxisId="altitude"
                  tick={{ fill: "#95a6c8", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  width={46}
                  domain={[0, 500]}
                  label={{ value: "Avg altitude (m)", angle: -90, position: "insideLeft", fill: "#95a6c8" }}
                />
                <YAxis
                  yAxisId="power"
                  orientation="right"
                  tick={{ fill: "#95a6c8", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  width={54}
                  domain={[0, "dataMax + 60"]}
                  label={{ value: "Power / Load (kW)", angle: 90, position: "insideRight", fill: "#95a6c8" }}
                />
                <Tooltip
                  contentStyle={{
                    background: "rgba(8, 14, 25, 0.94)",
                    border: "1px solid rgba(102, 140, 201, 0.28)",
                    borderRadius: "14px",
                    color: "#e7edf9",
                  }}
                />
                <Legend wrapperStyle={{ color: "#c7d5ef", fontSize: "12px" }} />
                <Line
                  yAxisId="altitude"
                  type="monotone"
                  dataKey="avgAltitude"
                  stroke="#68a7ff"
                  strokeWidth={3}
                  dot={false}
                  name="Avg altitude"
                  isAnimationActive={false}
                />
                <Line
                  yAxisId="power"
                  type="monotone"
                  dataKey="fleetPowerKw"
                  stroke="url(#powerGlow)"
                  strokeWidth={3}
                  dot={false}
                  name="Fleet output"
                  isAnimationActive={false}
                />
                <Line
                  yAxisId="power"
                  type="monotone"
                  dataKey="cityLoadKw"
                  stroke="#ffb95c"
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  dot={false}
                  name="District load"
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>

          <div className="chart-summary">
            <div>
              <span>Ground wind</span>
              <strong>{snapshot.groundWindSpeed.toFixed(1)} m/s</strong>
            </div>
            <div>
              <span>Battery delta</span>
              <strong>{snapshot.netBatteryKw > 0 ? "+" : ""}{snapshot.netBatteryKw.toFixed(1)} kW</strong>
            </div>
            <div>
              <span>District status</span>
              <strong>{snapshot.districtStatusLabel}</strong>
            </div>
            <div>
              <span>Fleet hours</span>
              <strong>{snapshot.flightHours.toFixed(2)} hrs</strong>
            </div>
          </div>
        </section>

        <section className="panel panel--events">
          <div className="panel__header">
            <div>
              <p className="eyebrow">Event System</p>
              <h2>Alerts + Manual Triggers</h2>
            </div>
          </div>

          <div className="trigger-group">
            <button
              type="button"
              className="trigger-button trigger-button--storm"
              onClick={() => setSimulation((previous) => triggerManualStorm(previous))}
            >
              Manual Storm Trigger
            </button>
            <button
              type="button"
              className="trigger-button trigger-button--aircraft"
              onClick={() => setSimulation((previous) => triggerManualAircraft(previous))}
            >
              Manual ADS-B Trigger
            </button>
          </div>

          <div className="event-legend">
            <span className="legend-pill legend-pill--critical">Storm</span>
            <span className="legend-pill legend-pill--warn">ADS-B / Regen</span>
            <span className="legend-pill legend-pill--info">Launch / Bridge</span>
          </div>

          <div className="event-log">
            {snapshot.eventLog.map((entry) => (
              <article key={entry.id} className={`event-log__entry event-log__entry--${entry.severity}`}>
                <div className="event-log__meta">
                  <span>{entry.timestamp}</span>
                  <strong>{entry.title}</strong>
                </div>
                <p>{entry.message}</p>
              </article>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}

export default App;

