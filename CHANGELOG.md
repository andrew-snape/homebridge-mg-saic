# Changelog

All notable changes to this project are documented here. This project doesn't yet follow strict semantic versioning guarantees while it's pre-1.0, breaking config changes are called out explicitly below when they happen.

## Unreleased

- **Fixed: the plugin could stay dead after a power cut.** If the internet wasn't up when Homebridge started and no `vin` was configured, it gave up until the next restart. It now tries again after 1 minute, then 5, then at the poll interval. If SAIC itself refuses the login, it waits the full poll interval.
- **Fixed: the lock tile could stick on "Locking..." or "Unlocking..."** after using the key or the iSmart app. The target state is now updated along with the current state.
- **Fixed: "charging" was shown for any non-zero status**, including finished, scheduled, faulty and merely plugged in. Only codes 1, 3, 10 and 12 count now.
- **Fixed: battery level.** It no longer reads 0% (with a low-battery warning) before the first reading, and it's read again when the odometer shows the car has been driven, rather than up to four polls later.
- **Fixed: false "No Response" in the Home app.** HomeKit stops waiting after about 9 seconds, but the car often takes longer. The plugin now answers within 2.5 seconds, finishes in the background, and puts the tile back if the car refuses. Because of this, a slow failure shows as the tile switching back and a line in the log, not as an error on the tap.
- Refreshes no longer undo a tap that's still on its way to the car, and tapping both seat heaters quickly no longer turns the first one off.
- The hand-kept JavaScript copies in `src/` are gone, so the tests now run against the TypeScript that gets published.

## 0.9.11

- Updated all dependencies to their latest versions. No change to how the plugin behaves.

## 0.9.10

- **Added a lock-triggered rapid refresh sequence to catch a plug-in faster after arriving home.** When the car's lockStatus transitions from unlocked to locked and the charger isn't already known to be plugged in, the plugin now fires a short burst of extra polls — 1, 3, 7, 15 and 25 minutes after the lock, cumulative — instead of waiting for the next scheduled poll (which can be a long way off on a relaxed `pollIntervalMs`) or for the charging-skip streak (see 0.9.8) to run out. Each step forces a real charging check regardless of the skip streak, and the sequence stops as soon as a plug-in is seen. Ported from `mg-saic-ha`'s post-shutdown refresh sequence (lock-engaged trigger); its message-queue-driven event refresh (engine start/stop detection) was not ported — a bigger undertaking with less clear payoff for this plugin's simpler polling model.

## 0.9.9

- **Added a Front window defrost switch** (`enableFrontDefrost`, off by default, **not yet confirmed against real hardware**). Sends the same `rvcReqType "6"` climate command as pre-conditioning, but with fan speed 5 and a fixed 22 °C instead of the usual fan 2 / chosen temperature — ported from `mg-saic-client`'s own `start_front_defrost` (fan_speed=5, ac_on=True, temperature_idx=8), the same reference library pulled for the Cabin Cool investigation in 0.9.8. Unlike rear defrost the car has no dedicated status field for this, so the switch's On/Off state tracks only what HomeKit last commanded, not a value read back from the car (it resets to Off on a Homebridge restart, which is fine given the car auto-cancels defrost on its own after roughly 10 minutes). Turning it on mirrors `Active=INACTIVE` onto both Cabin Heat and Cabin Cool, since all three share the one climate system; turning Heat on does the same back onto Front Defrost. Turning it off sends the general stop-climate command. See `TESTING.md`/`docs/API.md` for the source trail.

## 0.9.8

- **Fixed: Cabin Cool's Active toggle no longer sends a command confirmed to do the opposite of what it says.** A real MG4 test (HomeKit Cool tile, target 17 °C) showed the plugin's cooling command — param 22 = 1, the AC compressor flag documented in 0.9.6/0.9.7 as "the correct flag for cooling" — actually runs the cabin heater at maximum, confirmed by both `remoteClimateStatus` and the iSmart app's own display. `setCoolActive` now refuses to turn the tile on: it throws immediately without sending anything to the car, so the Home app tile bounces back to off instead of silently blasting hot air. Turning it off still works.
- **Confirmed this isn't a param/encoding bug**, by pulling `mg-saic-client==0.9.4` (the PyPI package `mg-saic-ha` actually depends on) and comparing its `control_climate()` byte-for-byte against this plugin's `startClimate`: identical paramIds, identical values, identical request shape, for the exact call `mg-saic-ha` makes to cool a standard MG4 (series `EH32`). The likely explanation is a different MG4 sub-variant: `mg-saic-ha`'s own source documents an entry-level "MG4 EV URBAN" variant (`AH4EM`) where the same fan-speed byte is a climate MODE selector and the value this plugin sends for cooling is specifically documented as meaning HEAT on the "sister" EH32. See `TESTING.md`/`docs/API.md` for the full trail.
- **The platform now logs the vehicle's `series` code at startup** (from `/vehicle/list`, e.g. `Vehicle series: EH32... (MG MG4)`), so a future report of unexpected pre-conditioning behaviour can be matched against the right vehicle profile instead of assuming every MG4 behaves the same.
- **Also fixed a related issue found while investigating a Homebridge log:** the periodic charging-status poll (`/vehicle/charging/mgmtData`) was timing out after a full 60s retry loop on every single poll cycle for over 90 minutes straight, even while `/vehicle/status` kept succeeding in the same cycles — i.e. the car was awake and reachable, it just had nothing plugged in for the charger to report on. `refresh()` now skips the charging poll once a reading confirms the charger unplugged, saving that wasted 60s, and rechecks every few cycles in case a cable gets plugged back in.

## 0.9.7

- **Pre-conditioning is now two separate HeaterCooler tiles, "Cabin Heat" and "Cabin Cool", instead of one tile with a mode-switch icon.** Each is locked to a single mode (Heat: compressor off/PTC resistive heater; Cool: compressor on/AC) and carries its own remembered 17–33 °C target temperature. Turning one Active on immediately shows the other as off in the Home app, since the car only has one underlying climate system — they were never independently controllable, just independently *addressable* now. This makes each side reachable directly from Siri ("turn on Cabin Heat") and from HomeKit Automations (e.g. a scheduled switch for a cold morning vs. a hot afternoon) without having to tap through a mode icon first. `enablePreconditioning` still controls whether both tiles appear; there's no separate config flag per tile. Cabin Heat behaves exactly as the old tile did in Heat mode (confirmed working); Cabin Cool behaves as the old tile did in Cool mode (still not confirmed against real hardware).

## 0.9.6

- **Pre-conditioning HeaterCooler now supports Cool mode.** `TargetHeaterCoolerState` is no longer locked to HEAT — tapping the mode icon in the Home app switches between Heat and Cool. In Cool mode `startClimate` sends param 22 = 1 (AC compressor on), which per `docs/API.md` is the correct flag for cooling. Heat mode continues to work as before (no compressor flag, PTC resistive heater). **Cool mode has not yet been confirmed against real hardware** — if you test it and cold air blows (or doesn't), please report back. Changing mode while the climate is active re-sends the command immediately. `saic-client.startClimate` gains an optional `compressor` boolean parameter (default `false`); all existing behaviour is unchanged when it's absent.

## 0.9.5

- **Pre-conditioning is now a `HeaterCooler` service instead of a plain Switch.** The Home app tile now shows a temperature slider (17–33 °C, 1 °C step, default 22 °C). Sliding it translates the chosen temperature to the SAIC temperature index (`idx = 3 + (°C − 17)`) and sends `startClimate` with that index. If the climate is already active when the slider moves, the command is re-sent immediately so the car adjusts without toggling Active off and back on. This replaces the old fixed-22 °C behaviour. The `Active` characteristic maps to `startClimate`/`stopClimate`. `CurrentHeaterCoolerState` maps from `remoteClimateStatus` (0 = INACTIVE, 2 = HEATING, 3 = COOLING, 4 = IDLE/fan-only). `TargetHeaterCoolerState` is locked to HEAT — the compressor flag is still not sent, so the car heats with the PTC resistive heater toward whatever temperature you set. No config change needed; `enablePreconditioning` still controls whether the tile appears at all.
- **The startup test home checklist (TESTING.md section 2) updated** to say HeaterCooler Active state rather than Switch state.


Documentation only — no behaviour change. The pre-conditioning command itself is untouched.

- **Cabin pre-conditioning is confirmed working against a real MG4** (SWi165 - R11, Australia). Starting it from HomeKit returned `code: 0` with `failureType=0` after about 16 seconds and three polls, and physically ran the climate system. This closes the last "implemented but never verified" item. The **stop** path is still unexercised.
- **Documented why it runs the heater rather than cooling**, which surprised the first person to use it and is not a bug. The command asks for a fixed 22 °C and never sends the compressor flag, and the MG4 heats with the compressor off, so it drives to 22 °C on the PTC resistive heater.
- **Documented the MG4 climate parameter mapping** in `docs/API.md`, sourced from the [`mg-saic-ha`](https://github.com/townsmcp/mg-saic-ha) Home Assistant integration's per-model vehicle profile (derived there from decrypted iSmart traffic). The reference client this plugin ports from documents none of it. Covers: the temperature index formula (`idx = 3 + (°C − 17)`, so the default index 8 is 22 °C), the compressor flag as the real heat/cool switch, the `remoteClimateStatus` decode (`2` = heat, `3` = cool, `4` = fan only), and a warning that **fan-speed bytes 4 and 5 are not higher fan speeds** — they put MG4-family cars into heating and front defrost.
- Recorded that the newer iSmart apps' **"pre-drive" feature is a different thing entirely** and has not been reverse-engineered by this project, the reference client, or the Home Assistant integration. It would need a fresh traffic capture from a current app.

## 0.9.3

- **The startup log now says which HomeKit services were exposed, and which were left out because they're off in config.** Prompted by a report of the pre-conditioning switch simply not appearing in the Home app: every optional service sits behind an `enable*` flag, and until now a missing tile looked exactly the same in the log whether it was disabled in config or something had gone wrong. You now get `HomeKit services exposed: ...` and, when anything is off, `Not exposed, disabled in config: ...`.
- **Fixed stale README.** The README still described cabin pre-conditioning as "read-only for now" and "not yet implemented" — left behind when 0.9.0 made it writable. Anyone reading it would reasonably conclude the remote aircon didn't exist yet and never think to enable it. It now says what it is (the remote aircon), that it's writable, and that it's still unconfirmed against hardware. The `enablePreconditioning` config option is also relabelled to mention "aircon" and gained a description, since "pre-conditioning" alone doesn't obviously mean climate control.
- **Fixed: changes to a cached accessory are now written back to Homebridge's accessory cache.** `registerAccessory` mutated a restored accessory (adding services for newly enabled options) but never called `api.updatePlatformAccessories()`, which is what Homebridge's API expects a plugin to do after modifying a cached accessory. The on-disk cache therefore kept describing the previous run's set of services. This is a plausible cause of a newly enabled switch not showing up in the Home app until the accessory is removed and re-paired.

## 0.9.2

- **The 60s timeout error now quotes the car's last actual response** instead of only saying "Timed out after 60s waiting for the vehicle". Same problem the 0.9.1 fix addressed, in the other direction: for genuinely retryable responses (`code: 4`, "The remote control instruction failed, please try again later.") the plugin correctly keeps polling, but when it eventually gave up, the car's own repeated explanation was thrown away and only visible if debug logging happened to be on. The warn-level line now reads `Timed out after 60s waiting for the vehicle (the car's last response was: ...)`, so an unreachable car looks different from a car actively refusing.

## 0.9.1

- **Fixed: a control command the car explicitly rejects (`code: 8`) now fails immediately instead of retrying for the full 60s timeout.** Found from a real Homebridge log: tapping the heated seat and rear defrost switches while the car was unlocked/running got `"Vehicle not locked. Please lock it and try again."` / `"Vehicle is powered on. Please turn it off and try again."` back from the car on every single poll, identically, for a full minute, before the plugin gave up with a generic "Timed out after 60s waiting for the vehicle" - hiding the actual, useful reason the command failed. `code: 8` is now treated as a hard failure like `2`/`3`/`7`, so that real reason surfaces in the log (and in the HomeKit "command failed" state) right away.
- Discovered from the same log: the car appears to require being **locked and the ignition off** before it will accept seat heat or rear defrost commands remotely (very likely also applies to pre-conditioning, though that's not confirmed yet). Documented in TESTING.md and docs/API.md. This is a vehicle-side restriction, not something the plugin can work around.

## 0.9.0

- **Fixed: the pre-conditioning switch is now writable.** Previously it only read the car's actual climate state - tapping it in Home flipped the tile locally but sent nothing to the car, so it silently reverted to "off" on the next poll (up to `pollIntervalMinutes` later) since nothing had actually changed. It's now wired to `/vehicle/control` (`rvcReqType: "6"`, ported from the reference client's `start_ac`/`stop_ac`), same pattern as the heated seat and rear defrost switches. **Not yet confirmed against real hardware** - see TESTING.md section 5 before relying on it for anything time-sensitive.

## 0.8.0

- **TypeScript migration.** All source files have been converted from plain JavaScript (with JSDoc types) to TypeScript. The plugin is now compiled to `dist/` before publishing; `dist/` is what npm packages. Strict mode is enabled — any `undefined` access that the `-128` sentinel guard was defending against at runtime is now also caught at compile time.
- **Automatic token re-login without restarting Homebridge.** When a 401/403 is returned during a poll, the token is cleared and the next poll cycle re-logs in automatically. No more manual Homebridge restart on session expiry.
- **Login race-condition fix.** The two parallel `vehicleStatus` + `chargingStatus` calls can both receive a 401 when the token expires mid-poll. A `_loginPromise` gate (same pattern as `_controlQueue`) ensures only one re-login HTTP call is made regardless of how many callers hit the 401 at once.
- **Exponential backoff in the event-id retry loop.** Polling now steps up from 3 s → 5 s → 8 s → 12 s → 15 s (capped) instead of a flat 3 s interval. This reduces API hammering against a sleeping car while staying fast for a responsive one.
- **ESLint added.** `npm run lint` lints all TypeScript sources with `@typescript-eslint` and `eslint-plugin-n`. The CI workflow runs lint and tests before publishing.
- **Unit tests added.** A Vitest suite (`test/`) covers `_vinHash` caching, `_enqueueControl` serialisation, the `_loginPromise` gate, `SaicError`, `isLoggedIn`, and all characteristic-mapping helpers in `MgSaicAccessory` (32 tests).
- `pollIntervalMinutes` was already implemented in 0.7.x and is documented here for completeness. It defaults to 15 minutes (minimum 5).

## 0.7.1

- `enableTemperatureSensors` now defaults to **false**. Temperature sensors appear on the iOS lock screen and Home widgets, which is confusing when the values are interior/exterior car temperatures rather than home room temperatures. Existing users who had them enabled and want to keep them can add `"enableTemperatureSensors": true` to their config.

## 0.7.0

Performance optimisations — no functional changes, no config changes.

- `vehicleStatus` and `chargingStatus` are now fetched in parallel on each poll instead of sequentially. For a sleeping car (30 s event-id wait per call) this roughly halves the wall-clock time of every refresh cycle.
- The SHA-256 VIN hash is now computed once and cached rather than being re-hashed on every API call (`vehicleStatus`, `chargingStatus`, `vehicleControl`).
- The device identifier sent during login is now generated once at startup and reused across all subsequent re-logins, so the server consistently sees the same device rather than a new one on every token expiry.
- `StatusLowBattery` is now pushed to HomeKit proactively on every charging poll (alongside `BatteryLevel` and `ChargingState`) rather than only being recomputed on an explicit HomeKit read.
- The door-sensor field list is now a module-level constant, eliminating a redundant array allocation on every poll cycle.
- Interior and exterior temperature cache fields are now explicitly declared properties (`_lastInteriorTemperature`, `_lastExteriorTemperature`) rather than dynamically added at runtime, avoiding hidden-class churn in V8.

## 0.6.0

- **Breaking config change:** removed the `enableWindowControls` option and the four window open/close Switches. Tested against a real MG4 (software version SWi165 - R11, Australia) across several conditions — locked, unlocked with the driver's door held open, freshly started — and the car consistently rejects the command with `code 8`, `"Request failed. Please check the vehicle status and try again."`. Lock, seat heat, and rear defrost all work fine in the same sessions, so this looks like either a genuine restriction on this vehicle/software version or a precondition this project hasn't found. If you had `enableWindowControls: true` in `config.json`, it's now a harmless unused key, safe to remove. The low-level `controlWindow`/`WINDOW_ID` request is still in `src/saic-client.js`, unused, for anyone who wants to pick this up on different hardware.
- Heated seats and rear defrost, added unverified in 0.5.0, are now **confirmed working** against the same MG4.

## 0.5.1

- Fixed: control commands (lock/unlock, seat heat, rear defrost, windows) sent in quick succession — e.g. tapping several switches in Home within the same minute — could time out even though the car reacted, because each one ran its own independent 60s poll loop against the same vehicle at the same time. `/vehicle/control` requests are now queued and sent one at a time.
- Debug logging now includes the `failureType` field when the car's response contains one, so a genuine rejection from the vehicle looks different from a plain timeout.
- Every control command (lock/unlock, seat heat, defrost, windows) now logs an explicit "succeeded" line at info level on success, not just on failure, so the log makes it unambiguous which attempts actually reached the car.

## 0.5.0

- Added heated seat Switches (left/right), a rear window defrost Switch, and four window open/close Switches. All ported from the reference client (`saic-python-client-ng`'s climate and windows modules), byte-verified against a dry run, but **not yet confirmed against real hardware**. Off by default (`enableHeatedSeats`, `enableRearDefrost`, `enableWindowControls`), see `TESTING.md` section 5 before enabling.
- Heated seats are labelled by physical side (left/right), not driver/passenger, since the API's own labelling is ambiguous across markets. Window switches beyond the driver's window use an inferred, not confirmed, mapping. See `docs/API.md` for the full reasoning.

## 0.4.0

- Added two `TemperatureSensor` services: interior and exterior temperature, sourced from `basicVehicleStatus.interiorTemperature` / `exteriorTemperature`. New `enableTemperatureSensors` config option (default on). Guards against the API's occasional -128 unavailable-field sentinel by falling back to the last known good reading and flagging `StatusFault` instead of showing a nonsensical temperature.

## 0.3.0

- Lock/unlock confirmed working against a real MG4: unlocking actually opens the doors, and the contact sensors correctly reflect it. All "not yet confirmed against real hardware" warnings removed from the README, docs/API.md, TESTING.md, and code comments.

## 0.2.1

- No functional changes. Republishes after 0.2.0 was accidentally re-run through the publish workflow (npm rejects publishing over an existing version, this bumps past it).

## 0.2.0

- Added writable `LockMechanism`: lock and unlock now send a real `POST /vehicle/control` command instead of being read-only. Ported from the `saic-python-client-ng` reference client's request format. **Not yet confirmed against real hardware**, see `TESTING.md` before relying on it.
- Added `docs/API.md` with the full reverse-engineered SAIC iSmart API reference (signing, endpoints, async event-id polling, lock/unlock body format).
- Added a GitHub Actions workflow to publish to npm on release.
- Filled in `repository`, `bugs`, and `homepage` in `package.json`.

## 0.1.0

Initial release. Read-only HomeKit accessory for a single MG EV:

- `Battery` — state of charge, charging state, low battery warning
- `LockMechanism` — central locking, read-only
- `ContactSensor` × 6 — driver door, passenger door, rear left door, rear right door, boot, bonnet
- `Switch` — cabin pre-conditioning status, read-only
- `Outlet` — charging cable plugged in / actively drawing

Request signing, login, vehicle list, `/vehicle/status`, and `/vehicle/charging/mgmtData` all verified against a live account before this release.
