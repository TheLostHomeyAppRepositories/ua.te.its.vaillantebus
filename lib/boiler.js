'use strict';

// High-level access to the BAI: one poll round of all values, and SetMode.

const { BAI, READS, SENSOR, decodeRead, setModeData, SETMODE_PBSB } = require('./bai');
const EbusdTransport = require('./transport-ebusd');
const EnhancedTransport = require('./transport-enhanced');

function makeTransport({ transport, host, port, address, log }) {
  if (transport === 'enhanced') return new EnhancedTransport({ host, port: port || 9999, address, log });
  return new EbusdTransport({ host, port: port || 8888, log });
}

const sensorOk = (r) => r.sensor == null || r.sensor === 0;

class Boiler {
  constructor(opts) {
    this.t = makeTransport(opts);
    this.log = opts.log || (() => {});
    this.stateEmpty = 0; // empty answers to stateNumber in a row
  }

  close() { this.t.close(); }

  async read(name) {
    const m = READS[name];
    const data = await this.t.request(BAI, m.pbsb, m.data);
    return decodeRead(name, data);
  }

  /** Identification (07 04): manufacturer, device id, sw, hw. */
  async identify() {
    // GitHub #2: the enhanced transport records every symbol of a transaction; a failed
    // identification shows it, so we can see whose frame was actually read.
    const traceOf = () => (this.t.lastTrace ? `\nbus trace: ${this.t.lastTrace}` : '');
    let d;
    try {
      d = await this.t.request(BAI, 0x0704, []);
    } catch (err) {
      const trace = traceOf();
      if (trace) this.log(`identify failed: ${err.message}${trace}`);
      err.message += trace;
      throw err;
    }
    if (d.length < 10) {
      // GitHub #2: show what the device at 08 actually answered instead of a bare failure.
      const raw = d.length ? Buffer.from(d).toString('hex').replace(/(..)/g, '$1 ').trim() : 'nothing';
      const identTrace = traceOf();
      this.log(`identify: device 08 answered ${d.length} byte(s): ${raw}${identTrace}`);
      // Some boilers answer 07 04 oddly but still serve the BAI registers: if the flow
      // temperature can be read, go on with an unknown identification.
      let probe;
      try {
        const r = await this.read('flowTemp');
        if (r.value != null && r.value > -20 && r.value < 110) {
          this.log(`identify: short identification, but flow temperature reads ${r.value} °C, continuing`);
          return {
            manufacturer: 'unknown', id: 'BAI', sw: '-', hw: '-', raw,
          };
        }
        probe = `flow temperature reads ${r.value}`;
      } catch (err) {
        probe = `flow temperature read failed: ${err.message}`;
      }
      const probeTrace = traceOf();
      this.log(`identify: ${probe}${probeTrace}`);
      throw new Error(`no identification answer (device 08 answered ${d.length} byte(s): ${raw}; a Vaillant boiler sends 10; ${probe})${identTrace.replace('bus trace', 'identification trace')}${probeTrace.replace('bus trace', 'flow temperature trace')}`);
    }
    return {
      manufacturer: d[0] === 0xB5 ? 'Vaillant' : `0x${d[0].toString(16)}`,
      id: Buffer.from(d.slice(1, 6)).toString('latin1').replace(/\0/g, '').trim(),
      sw: `${d[6].toString(16).padStart(2, '0')}${d[7].toString(16).padStart(2, '0')}`,
      hw: `${d[8].toString(16).padStart(2, '0')}${d[9].toString(16).padStart(2, '0')}`,
    };
  }

  /** Read everything the device shows. Single failures leave the value undefined. */
  async poll() {
    const s = {};
    // Adapter off the network: stop the round at the first read instead of trying
    // every value (the transport fails fast; the poll reports one clear error).
    const tryRead = async (name, fn) => {
      try { fn(await this.read(name)); } catch (err) {
        if (/adapter not reachable/.test(err.message)) throw err;
        this.log(`read ${name}: ${err.message}`);
      }
    };
    await tryRead('flowTemp', (r) => { s.flowTemp = sensorOk(r) ? r.value : null; });
    await tryRead('returnTemp', (r) => { s.returnTemp = sensorOk(r) ? r.value : null; });
    await tryRead('hwcTemp', (r) => { s.hwcTemp = sensorOk(r) ? r.value : null; });
    await tryRead('flowTempDesired', (r) => { s.flowTempDesired = r.value; });
    await tryRead('storageTempDesired', (r) => { s.hwcTempDesired = r.value; });
    await tryRead('waterPressure', (r) => { s.pressure = sensorOk(r) ? r.value : null; s.pressureSensor = SENSOR[r.sensor] || r.sensor; });
    await tryRead('flame', (r) => { s.flame = r.value === 0x0F; });
    await tryRead('modulation', (r) => { s.modulation = r.value; });
    await tryRead('hwcDemand', (r) => { s.hwcDemand = r.value === 1; });
    await tryRead('roomThermostat', (r) => { s.roomThermostat = r.value === 1; });
    await tryRead('status01', (r) => { s.pump = r.pump; });
    // Some BAI firmware answer register 0x00AB with no data at all (GitHub #1): after
    // three empty answers in a row stop asking, instead of logging it every poll.
    if (this.stateEmpty < 3) {
      try {
        s.state = (await this.read('stateNumber')).value;
        this.stateEmpty = 0;
      } catch (err) {
        if (/got 0$/.test(err.message)) {
          this.stateEmpty++;
          if (this.stateEmpty >= 3) this.log('stateNumber: the boiler does not report it (empty answer), not polling it any more');
        } else if (/adapter not reachable/.test(err.message)) {
          throw err;
        } else {
          this.log(`read stateNumber: ${err.message}`);
        }
      }
    }
    await tryRead('currentError', (r) => {
      s.errors = [r.e0, r.e1, r.e2, r.e3, r.e4].filter((e) => e != null && e !== 0);
    });
    // 0x002E is the modulation SETPOINT (ebusd: ModulationTempDesired); the BAI has
    // no register for the actual burner load. The setpoint keeps its last value
    // (~30 %) while the burner is off, so with no flame the burner load is 0.
    if (s.flame === false && s.modulation !== undefined) s.modulation = 0;
    return s;
  }

  /** Send B510 SetMode once; the boiler answers 01 on success. */
  async setMode(opts) {
    const ans = await this.t.request(BAI, SETMODE_PBSB, setModeData(opts));
    if (ans.length && ans[0] !== 0x01) this.log(`SetMode answer ${Buffer.from(ans).toString('hex')}`);
    return ans;
  }
}

module.exports = { Boiler, makeTransport };
