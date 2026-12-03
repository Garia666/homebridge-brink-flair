'use strict';

// Eén Flair in HomeKit: ventilator (uit = automatisch, stand 0-3 handmatig),
// filtermelding, storing, temperaturen, bypass, voorverwarming, en vocht/CO2
// zodra er zulke sensoren op de Flair zitten.

const { LEVELS, MODE, parse, levelWrites, modeWrites } = require('./flairState');
const { names } = require('./names');

// Vier standen (0-3) op 25/50/75/100 %.
const STEP = 100 / (LEVELS + 1);
const DEBOUNCE_MS = 1000;
const toSpeed = (level) => (level + 1) * STEP;
// Vloeiende schuif in vier gebieden (1-25, 26-50, 51-75, 76-100): de Woning-app slaat
// bij een schuif met stappen van 25 een stand over.
const toLevel = (speed) => Math.min(LEVELS, Math.max(0, Math.ceil(speed / STEP) - 1));

class FlairAccessory {
  constructor(platform, system) {
    this.platform = platform;
    this.system = system;
    this.log = platform.log;
    this.params = null;
    this.state = null;
    this.S = platform.api.hap.Service;
    this.C = platform.api.hap.Characteristic;
    const cfg = platform.config;
    // Dagelijkse herinnering (uur 0-23) zolang het filter vervangen moet worden; -1 = uit.
    this.reminderHour = Number.isInteger(cfg.filterReminderHour) ? cfg.filterReminderHour : 9;
    this.co2Boost = cfg.co2Boost !== false;
    this.co2High = Number(cfg.co2High) || 1000;
    this.co2Low = Math.min(Number(cfg.co2Low) || 800, this.co2High - 50);
  }

  // Diensten op het accessoire zetten: met ventilator (schuif) of, zonder ventilator,
  // als temperatuurblokje (de Woning-app toont de temperatuur dan op het blokje zelf).
  attach(accessory, withFan) {
    const { S: Service, C: Characteristic, platform } = this;
    const n = names(platform.config);
    const tileName = withFan ? n.name : n.tempTileName;
    this.accessory = accessory;

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Brink Climate Systems')
      .setCharacteristic(Characteristic.SerialNumber, String(this.system.serial || this.system.id));

    const oldFan = accessory.getService(Service.Fanv2);
    if (!withFan && oldFan) accessory.removeService(oldFan);
    if (withFan) {
      this.fan = accessory.getService(Service.Fanv2) || accessory.addService(Service.Fanv2, n.name);
      this.fan.getCharacteristic(Characteristic.Active).onSet((v) => this.setActive(v));
      this.fan.getCharacteristic(Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
        .onSet((v) => this.setSpeed(v));
      this.fan.getCharacteristic(Characteristic.TargetFanState).onSet((v) => this.setTargetState(v));
    }

    this.filter = accessory.getService(Service.FilterMaintenance) || accessory.addService(Service.FilterMaintenance, n.filterName);
    this.fresh = this.sensor(n.freshAirName, 'fresh');
    this.supply = this.sensor(n.supplyAirName, 'supply');
    if (this.fan) this.fan.addLinkedService(this.filter);
    else this.fresh.setPrimaryService(true);

    // Contactsensoren geven een pushmelding in de Woning-app ("geopend" = actie nodig).
    if (platform.config.alertSensors !== false) {
      this.filterAlert = this.contact(n.filterAlertName, 'filter-alert');
      this.faultAlert = this.contact(n.faultAlertName, 'fault-alert');
    }
    this.bypass = this.contact(n.bypassName, 'bypass');
    this.preheater = this.contact(n.preheaterName, 'preheater');
    this.n = n;

    // Namen uit de instellingen ook toepassen op een accessoire dat al bestond,
    // anders blijven in Homebridge de namen van de eerste installatie staan.
    accessory.displayName = tileName;
    accessory.getService(Service.AccessoryInformation).setCharacteristic(Characteristic.Name, tileName);
    [[this.fan, n.name], [this.filter, n.filterName], [this.fresh, n.freshAirName], [this.supply, n.supplyAirName],
      [this.filterAlert, n.filterAlertName], [this.faultAlert, n.faultAlertName],
      [this.bypass, n.bypassName], [this.preheater, n.preheaterName]]
      .forEach(([svc, name]) => svc && this.nameService(svc, name));
  }

  // De Woning-app (iOS 16+) toont bij een blokje met meerdere diensten de ConfiguredName;
  // zonder dat veld krijgt elke sensor de naam van het blokje.
  nameService(svc, name) {
    const C = this.C;
    if (!svc.testCharacteristic(C.ConfiguredName)) svc.addOptionalCharacteristic(C.ConfiguredName);
    svc.setCharacteristic(C.Name, name).setCharacteristic(C.ConfiguredName, name);
  }

  contact(name, subtype) {
    return this.accessory.getServiceById(this.S.ContactSensor, subtype)
      || this.accessory.addService(this.S.ContactSensor, name, subtype);
  }

  sensor(name, subtype) {
    const svc = this.accessory.getServiceById(this.S.TemperatureSensor, subtype)
      || this.accessory.addService(this.S.TemperatureSensor, name, subtype);
    svc.getCharacteristic(this.C.CurrentTemperature).setProps({ minValue: -50, maxValue: 100 });
    return svc;
  }

  // Vocht- en CO2-sensoren pas aanmaken als de Flair er een waarde voor geeft.
  optional(type, subtype, name) {
    let svc = this.accessory.getServiceById(type, subtype);
    if (!svc) {
      svc = this.accessory.addService(type, name, subtype);
      this.nameService(svc, name);
      this.platform.api.updatePlatformAccessories([this.accessory]);
      this.log.info(`${this.accessory.displayName}: added sensor ${name}`);
    }
    return svc;
  }

  update(params) {
    this.params = params;
    const s = parse(params);
    this.state = s;
    if (s.level != null) this.lastLevel = s.level;
    const C = this.C;

    this.accessory.getService(this.S.AccessoryInformation)
      .updateCharacteristic(C.Model, s.model)
      .updateCharacteristic(C.FirmwareRevision, s.software.replace(/^S/, '') || '0');

    if (!this.pending) this.showFan(s.mode, this.lastLevel);
    this.filter.updateCharacteristic(C.FilterChangeIndication,
      s.filterDirty ? C.FilterChangeIndication.CHANGE_FILTER : C.FilterChangeIndication.FILTER_OK);
    this.fan?.updateCharacteristic(C.StatusFault, s.fault ? C.StatusFault.GENERAL_FAULT : C.StatusFault.NO_FAULT);
    const open = (on) => (on ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED);
    this.updateFilterAlert(s.filterDirty);
    this.updateFaultAlert(s);
    this.bypass.updateCharacteristic(C.ContactSensorState, open(s.bypassOpen));
    if (s.preheater != null) this.preheater.updateCharacteristic(C.ContactSensorState, open(s.preheater !== 0));
    if (s.humidity != null) {
      this.optional(this.S.HumiditySensor, 'humidity', this.n.humidityName)
        .updateCharacteristic(C.CurrentRelativeHumidity, Math.min(100, Math.max(0, s.humidity)));
    }
    for (const { n, ppm } of s.co2) {
      const name = s.co2.length === 1 && n === 1 ? this.n.co2Name : `${this.n.co2Name} ${n}`;
      this.optional(this.S.CarbonDioxideSensor, `co2-${n}`, name)
        .updateCharacteristic(C.CarbonDioxideLevel, ppm)
        .updateCharacteristic(C.CarbonDioxideDetected, ppm > this.co2High
          ? C.CarbonDioxideDetected.CO2_LEVELS_ABNORMAL : C.CarbonDioxideDetected.CO2_LEVELS_NORMAL);
    }
    this.checkCo2(s);
    if (s.fault && !this.faultLogged) this.log.warn(`${this.accessory.displayName}: unit reports a ${s.blockingFault ? 'blocking' : 'non-blocking'} fault`);
    if (s.filterDirty && !this.filterLogged) this.log.warn(`${this.accessory.displayName}: filter needs replacing (${s.filterDays ?? '?'} days since reset)`);
    this.faultLogged = s.fault;
    this.filterLogged = s.filterDirty;
    if (s.freshTemp != null) this.fresh.updateCharacteristic(C.CurrentTemperature, s.freshTemp);
    if (s.supplyTemp != null) this.supply.updateCharacteristic(C.CurrentTemperature, s.supplyTemp);
  }

  // De Woning-app meldt alleen de overgang van dicht naar open. Zolang het filter vuil is,
  // eens per dag op het ingestelde uur even dicht en weer open: dan komt de melding opnieuw.
  updateFilterAlert(dirty) {
    const svc = this.filterAlert;
    if (!svc || this.pulsing) return;
    const C = this.C;
    const now = new Date();
    const today = now.toDateString();
    if (dirty && this.filterWasDirty && this.reminderHour >= 0 && now.getHours() === this.reminderHour && this.remindedOn !== today) {
      this.remindedOn = today;
      this.pulsing = true;
      svc.updateCharacteristic(C.ContactSensorState, C.ContactSensorState.CONTACT_DETECTED);
      setTimeout(() => {
        this.pulsing = false;
        svc.updateCharacteristic(C.ContactSensorState, C.ContactSensorState.CONTACT_NOT_DETECTED);
        this.log.info(`${this.accessory.displayName}: filter reminder sent`);
      }, 10000);
      return;
    }
    if (dirty && !this.filterWasDirty && now.getHours() === this.reminderHour) this.remindedOn = today;
    this.filterWasDirty = dirty;
    svc.updateCharacteristic(C.ContactSensorState, dirty ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED);
  }

  // Brink Home geeft geen foutcode, wel of de storing blokkerend is: dat komt in de naam,
  // zodat de melding in de Woning-app zegt welke het is.
  updateFaultAlert(s) {
    const svc = this.faultAlert;
    if (!svc) return;
    const C = this.C;
    const n = this.n;
    const name = !s.fault ? n.faultAlertName
      : `${n.faultAlertName} ${s.blockingFault ? n.faultBlockingSuffix : n.faultNonBlockingSuffix}`;
    if (name !== this.faultName) {
      this.faultName = name;
      svc.updateCharacteristic(C.ConfiguredName, name);
    }
    svc.updateCharacteristic(C.ContactSensorState, s.fault ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED);
  }

  // CO2 te hoog in automatisch: stand 3. Weer onder de ondergrens: terug naar automatisch,
  // maar alleen als niemand intussen zelf iets anders heeft gekozen.
  checkCo2(s) {
    if (!this.co2Boost || !s.co2.length || this.pending) return;
    const max = Math.max(...s.co2.map((c) => c.ppm));
    if (!this.co2Boosted && s.mode === MODE.AUTO && max > this.co2High) {
      this.co2Boosted = true;
      this.log.info(`${this.accessory.displayName}: CO2 ${max} ppm is above ${this.co2High}, boosting`);
      this.schedule({ level: LEVELS });
    } else if (this.co2Boosted) {
      const stillOurs = s.mode === MODE.MANUAL && s.level === LEVELS;
      if (!stillOurs) this.co2Boosted = false;
      else if (max < this.co2Low) {
        this.co2Boosted = false;
        this.log.info(`${this.accessory.displayName}: CO2 ${max} ppm is below ${this.co2Low}, back to automatic`);
        this.schedule({ auto: true });
      }
    }
  }

  // Automatisch = "uit" in HomeKit (de Flair regelt zelf); handmatig = aan, met stand 0-3 op 25/50/75/100 %.
  showFan(mode, level) {
    const C = this.C;
    this.picker?.show(mode, level);
    if (!this.fan) return;
    const manual = mode === MODE.MANUAL;
    this.fan.updateCharacteristic(C.Active, manual ? C.Active.ACTIVE : C.Active.INACTIVE);
    this.fan.updateCharacteristic(C.CurrentFanState, C.CurrentFanState.BLOWING_AIR);
    this.fan.updateCharacteristic(C.TargetFanState, manual ? C.TargetFanState.MANUAL : C.TargetFanState.AUTO);
    if (level != null) this.fan.updateCharacteristic(C.RotationSpeed, toSpeed(level));
  }

  // Schuifbewegingen samenvoegen: pas schrijven als er 1 seconde niets meer verandert.
  schedule(target) {
    this.pending = target;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.platform.safe(() => this.flush()), DEBOUNCE_MS);
  }

  async flush() {
    const t = this.pending;
    if (!t || !this.params) { this.pending = null; return; }
    // Niets sturen als de Flair al zo staat (HomeKit stuurt soms de huidige waarde opnieuw).
    if (t.mode != null && this.state?.mode === t.mode) { this.pending = null; return; }
    if (t.mode == null && this.state && ((t.auto && this.state.mode === MODE.AUTO) || (!t.auto && this.state.mode === MODE.MANUAL && this.state.level === t.level))) {
      this.pending = null;
      return;
    }
    const MODE_NAMES = { [MODE.HOLIDAY]: 'holiday mode', [MODE.PARTY]: 'party mode', [MODE.NIGHT]: 'night ventilation' };
    const what = t.mode != null ? MODE_NAMES[t.mode] : t.auto ? 'automatic' : `level ${t.level}`;
    const writes = t.mode != null ? modeWrites(this.params, t.mode)
      : t.auto ? modeWrites(this.params, MODE.AUTO) : levelWrites(this.params, t.level);
    if (!writes.length) {
      this.log.warn(`${this.accessory.displayName}: this unit has no automatic mode in Brink Home`);
      this.pending = null;
      this.platform.refreshSoon();
      return;
    }
    this.log.info(`${this.accessory.displayName}: ${what}`);
    this.platform.debug(`Write ${JSON.stringify(writes)}`);
    try {
      await this.platform.client.writeParameters(this.system.id, writes);
      if (t.mode != null) this.showFan(t.mode, this.lastLevel);
      else {
        if (!t.auto) this.lastLevel = t.level;
        this.showFan(t.auto ? MODE.AUTO : MODE.MANUAL, this.lastLevel);
      }
    } catch (e) {
      this.log.error(`Writing to Brink Home failed: ${e.message}`);
    } finally {
      if (this.pending === t) this.pending = null;
      this.platform.refreshSoon();
    }
  }

  setActive(v) {
    if (v === this.C.Active.ACTIVE) {
      if (this.pending || this.state?.mode === MODE.MANUAL) return;
      this.schedule({ level: this.lastLevel ?? 1 });
    } else {
      this.schedule({ auto: true });
    }
  }

  setSpeed(v) {
    if (v <= 0) return this.schedule({ auto: true });
    this.schedule({ level: toLevel(v) });
  }

  setTargetState(v) {
    if (v === this.C.TargetFanState.AUTO) this.schedule({ auto: true });
    else this.schedule({ level: this.lastLevel ?? 1 });
  }
}

module.exports = { FlairAccessory };
