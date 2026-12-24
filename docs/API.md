# SAIC iSmart API notes

This plugin talks to the same undocumented cloud API used by the iSmart phone app. These notes cover what this project found while building the plugin. They're not official documentation, SAIC doesn't publish any, and this is all reverse-engineered from the reference client below plus this project's own traffic capture.

Primary reference: [`SAIC-iSmart-API/saic-python-client-ng`](https://github.com/SAIC-iSmart-API/saic-python-client-ng) (MIT), the client library behind [`townsmcp/mg-saic-ha`](https://github.com/townsmcp/mg-saic-ha), the maintained Home Assistant integration. This plugin ports the pieces it needs from that project rather than reinventing them.

## Endpoints

Base URI, by region:

| Region | Base URI | Code |
| --- | --- | --- |
| Australia | `https://gateway-mg-au.soimt.com/api.app/v1/` | `au` |
| EU | `https://gateway-mg-eu.soimt.com/api.app/v1/` | `eu` |
| China | `https://tap-cn.soimt.com/api.app/v1/` | `cn` |
| Brazil | `https://gateway-mg-br.soimt.com/api.app/v1/` | `br` |
| Israel | `https://gateway-mg-il.soimt.com/api.app/v1/` | `il` |
| Turkey | `https://gateway-mg-tr.soimt.com/api.app/v1/` | `tr` |
| India | `https://gateway-mg-in.soimt.com/api.app/v1/` | `in` |
| Thailand | `https://gateway-mg-th.soimt.com/api.app/v1/` | `th` |

Tenant ID is `459771` for all regions.

The endpoint surface this plugin uses:

```
POST /oauth/token
GET  /vehicle/list
GET  /vehicle/status
POST /vehicle/control
GET  /vehicle/charging/mgmtData
```

## Request signing

Every request carries an `APP-VERIFICATION-STRING` header:

```
encryptKey = md5(md5(requestPath + tenantId + userToken + "app") + ts + "1" + contentType)
encryptIv  = md5(ts)
encrypted  = AES-128-CBC(requestContent, encryptKey, encryptIv)   // hex output, PKCS#5 padding
value      = requestPath + tenantId + userToken + "app" + ts + "1" + contentType + encrypted
hmacKey    = md5(encryptKey + ts)
signature  = HMAC-SHA256(value, hmacKey)                          // hex output
```

Notes:

- All MD5 and HMAC outputs are lowercase hex.
- `md5()` returns 32 hex chars, unhexlified to 16 bytes, so the cipher is **AES-128**-CBC despite some references calling it AES-256.
- `ts` is milliseconds since epoch, as a string.
- `requestPath` is the full URL with the base URI stripped and replaced by `/`, including the query string.
- `contentType` is normalised to one of `application/json`, `application/x-www-form-urlencoded`, or `multipart/form-data`.
- The request **body** is separately AES-encrypted with the same key and IV, and sent as a hex string.

### Required headers

```
User-Agent:              Europe/2.1.0 (iPad; iOS 18.5; Scale/2.00)
Content-Type:            <normalised>;charset=utf-8
Accept:                  application/json
REGION:                  <region code>
APP-SEND-DATE:           <ts>
APP-CONTENT-ENCRYPTED:   1
tenant-id:               459771
User-Type:               app
APP-LANGUAGE-TYPE:       en
ORIGINAL-CONTENT-TYPE:   <normalised>
APP-VERIFICATION-STRING: <signature>
blade-auth:              <token>        (once logged in)
event-id:                <id>           (async endpoints)
Authorization:           Basic c3dvcmQ6c3dvcmRfc2VjcmV0   (login only)
```

That Basic value is base64 of `sword:sword_secret`.

### Response decryption

Responses are AES-encrypted too, but keyed off the **response** timestamp rather than the request's:

```
key = md5(responseAppSendDate + "1" + originalContentType)
iv  = md5(responseAppSendDate)
```

Read `APP-SEND-DATE` and `ORIGINAL-CONTENT-TYPE` from the response headers. If either is missing, treat the body as plaintext.

### Login

```
POST /oauth/token
Content-Type: application/x-www-form-urlencoded

grant_type=password
username=<email or phone>
password=<SHA-1 hex of the plaintext password>
scope=all
deviceId=simulator*********************************************<unix_seconds>###com.saicmotor.europecar
deviceType=0
language=EN
loginType=2        // 2 for email, 1 for phone (phone also needs countryCode, e.g. +61)
```

Returns `access_token` and `expires_in`. Put the token in the `blade-auth` header on subsequent calls, and include it in the signature calculation.

## Two traps that cost real time

### 1. The VIN must be SHA-256 hashed

Every endpoint taking a VIN wants `sha256_hex(vin)`, never the raw VIN. Sending the raw VIN returns:

```
API error 36805: The current service is not within the package scope.
Please check the package content and status in the mobile app.
```

That message reads like a lapsed subscription or an account permissions problem. It is neither. `/vehicle/list` returns raw VINs, which makes the mistake easy to make.

`/vehicle/status` also requires `vehStatusReqType=2` as a query parameter.

### 2. Status and command endpoints are asynchronous

The first call returns an `event-id` response header and **no** `data` field. You resend the same request with that `event-id` in the request header, repeatedly, until the car answers. Start with `event-id: 0`.

The car can take 20 to 30 seconds to respond if asleep. This plugin retries for 60 seconds to give a cold car room.

Response handling rules:

- `code` 401 or 403, or HTTP 401/403: session is dead, log in again.
- `code` in (2, 3, 7, 8): hard failure, do not retry.
- `event-id` header present and no `data` field: retry with that event ID.
- `code` non-zero with a request `event-id` that isn't `"0"`: retry.
- `code` 0: success, payload is in `data`.

`code` 8 was originally missing from the hard-failure list and fell through to "retry". A real Homebridge log caught it doing so for a full 60 seconds: a `/vehicle/control` command the car rejects for a state precondition it won't accept comes back with the exact same `code: 8` and message on every poll, never once resolving differently, until the client gives up with a generic "Timed out after 60s waiting for the vehicle". Two different rejection messages were observed in that log, both from the same `/vehicle/control` endpoint and not tied to a specific command - `"Vehicle not locked. Please lock it and try again.(2)"` and `"Vehicle is powered on. Please turn it off and try again.(1)"`, apparently reflecting the car's actual state at the time rather than which command was sent (a seat-heat attempt got each message on different tries in the same session). Since 0.9.1 `code: 8` is treated as a hard failure like 2/3/7, so the car's actual reason surfaces immediately instead of after a minute of pointless polling. See TESTING.md for the vehicle preconditions this uncovered (lock the car / turn off the ignition before seat heat, rear defrost, or pre-conditioning).

## Lock/unlock control

Ported from `saic-python-client-ng`'s `api/vehicle/locks` module, not derived from this project's own traffic capture. Confirmed working against a real MG4, unlocking actually opens the doors.

```
POST /vehicle/control
```

Same async pattern as `/vehicle/status`.

Body for locking (no parameters needed):

```json
{ "rvcReqType": "1", "rvcParams": null, "vin": "<sha256 hex of VIN>" }
```

Body for unlocking the doors:

```json
{
  "rvcReqType": "2",
  "rvcParams": [
    { "paramId": 4,   "paramValue": "AA==" },
    { "paramId": 5,   "paramValue": "AA==" },
    { "paramId": 6,   "paramValue": "AA==" },
    { "paramId": 7,   "paramValue": "Aw==" },
    { "paramId": 255, "paramValue": "AAAAAA==" }
  ],
  "vin": "<sha256 hex of VIN>"
}
```

`paramValue` is base64 of raw bytes, not the number itself. Param ID 7 is the lock target: `Aw==` decodes to byte `0x03` for doors, `Ag==` decodes to `0x02` for the tailgate. Param IDs 4, 5 and 6 are always three zero bytes in the reference client with no documented meaning, present in every observed unlock request regardless of target. Param ID 255 is a four-byte zero terminator.

The response echoes a fresh `basicVehicleStatus` (same shape as `/vehicle/status`) with the updated `lockStatus`, so a client can reflect the new state immediately rather than waiting for the next poll.

## Heated seats and rear defrost

Also ported from `saic-python-client-ng` (`api/vehicle/climate`), not derived from this project's own traffic capture. **Confirmed working against a real MG4 (software version SWi165 - R11, Australia).**

Both use the same `POST /vehicle/control` endpoint and async event-id pattern as lock/unlock.

### Heated seats (`rvcReqType: "5"`)

Both seats are set in a single request, there's no way to change one without also stating the other's level:

```json
{
  "rvcReqType": "5",
  "rvcParams": [
    { "paramId": 17,  "paramValue": "<level>" },
    { "paramId": 18,  "paramValue": "<level>" },
    { "paramId": 255, "paramValue": "AAAAAA==" }
  ],
  "vin": "<sha256 hex of VIN>"
}
```

`paramValue` for 17 and 18 is base64 of a single level byte, 0 = off, the reference client supports up to 3 (this plugin only ever sends 0 or 3). The reference client calls param 17 "driver" and 18 "passenger", but this project's own captured `/vehicle/status` response uses positional field names instead, `frontLeftSeatHeatLevel` and `frontRightSeatHeatLevel`. Which of 17/18 corresponds to which physical seat, and whether that's consistent across left- and right-hand-drive markets, is **not confirmed**. Test one side at a time and watch which actual seat heats up.

### Rear window defrost (`rvcReqType: "32"`)

```json
{
  "rvcReqType": "32",
  "rvcParams": [
    { "paramId": 23,  "paramValue": "<0 or 1>" },
    { "paramId": 255, "paramValue": "AAAAAA==" }
  ],
  "vin": "<sha256 hex of VIN>"
}
```

Status is readable back from `basicVehicleStatus.rmtHtdRrWndSt` in `/vehicle/status`.

### Cabin pre-conditioning (`rvcReqType: "6"`)

**The start command is confirmed working against a real MG4** (software version SWi165 - R11, Australia): `code: 0` with `failureType=0`, about 16 seconds and three polls after the request, having passed through two transient `code: 4` responses on the way. It physically ran the **heater**. The **stop** command has not been exercised yet.

Why it heats rather than cools is not a bug, and is worth understanding before changing anything — see "What the MG4 actually does with these params" below. The HomeKit switch this drives was read-only until 0.9.0 (see CHANGELOG.md) because the command hadn't been ported; the body below comes from the reference client's `start_ac`/`stop_ac` convenience wrappers, not from this project's own traffic capture.

To start:

```json
{
  "rvcReqType": "6",
  "rvcParams": [
    { "paramId": 19,  "paramValue": "Ag==" },
    { "paramId": 20,  "paramValue": "CA==" },
    { "paramId": 255, "paramValue": "AAAAAA==" }
  ],
  "vin": "<sha256 hex of VIN>"
}
```

To stop:

```json
{
  "rvcReqType": "6",
  "rvcParams": [
    { "paramId": 19,  "paramValue": "AA==" },
    { "paramId": 22,  "paramValue": "AA==" },
    { "paramId": 255, "paramValue": "AAAAAA==" }
  ],
  "vin": "<sha256 hex of VIN>"
}
```

Param 19 is fan speed, param 20 is a temperature index, param 22 is the AC compressor on/off flag. The reference client's `start_ac` doesn't send param 22 at all; `stop_ac` sends fan speed 0 and AC off but omits the temperature param. This plugin follows that exactly rather than guessing at a fuller command. Status is readable back from `basicVehicleStatus.remoteClimateStatus`.

#### What the MG4 actually does with these params

The reference client documents none of this — it just defaults `temperature_idx` to 8 with no explanation of the scale. The values below come from the [`mg-saic-ha`](https://github.com/townsmcp/mg-saic-ha) Home Assistant integration's per-model vehicle profile for the MG4 (series code `EH32`), which derives them from decrypted iSmart app traffic and live telemetry. **They explain why this plugin's pre-conditioning switch runs the heater**, which surprised the first person to use it.

**Temperature index** — linear, low temperature to low index:

```
temperature_idx = 3 + (desired_temp_celsius - 17)
```

Range 17 °C (index 3) to 33 °C (index 19). So the reference client's default of **index 8 is 22 °C** — a mild target, not a maximum. This plugin currently hardcodes index 8, i.e. every pre-conditioning start asks the car for 22 °C.

**Heat vs cool is decided by the compressor flag, not the temperature — in theory.** The MG4 heats with the compressor **off**, using the PTC resistive heater: `start_ac` omits param 22 entirely, the compressor stays off, and the car drives toward the target temperature with the heater. That much is confirmed and working as intended.

Sending param 22 = `1` to actually cool is **confirmed NOT to work**, however. Tested against a real MG4 via this plugin's Cabin Cool HomeKit tile (target 17 °C, param 22 = `1`, fan speed 2): the car ran the heater at maximum instead, both by the iSmart app's own display and by feel.

This is not an encoding bug in this plugin. `mg-saic-client==0.9.4` (the PyPI package `mg-saic-ha` actually depends on, a fork of `saic_ismart_client_ng`) was pulled and its `control_climate()` (`api/vehicle/climate/__init__.py`) builds the exact same request for `fan_speed=2, ac_on=True, temperature_idx=3`: paramId 19/20/22/255 with the same values, base64-encoded, in the same `{rvcParams, rvcReqType: "6", vin}` body to `/vehicle/control`. That's the same call `mg-saic-ha`'s climate entity makes for "Cool" on an `EH32` MG4. So this plugin's cooling command is provably byte-identical to the one confirmed correct for a standard EH32 MG4 — the fan value and paramId aren't the problem.

**Ruled out too: a different MG4 sub-variant.** `mg-saic-ha`'s `const.py` separately documents an MG4 variant (`AH4EM`, "MG4 EV URBAN") where the fan-speed byte is actually a climate MODE selector, and mode value `2` is documented as meaning HEAT — in the maintainers' own words, "on the sister MG4 (EH32) mode 2 is HEAT, not cool". Since 0.9.8 this plugin logs the vehicle's `series` code at startup for exactly this reason, and a real log from the affected vehicle shows `Vehicle series: EH32 S (MG MG4)` — the standard MG4, not `AH4EM`. So this is genuinely the exact vehicle profile `mg-saic-ha` documents the command as confirmed correct for, and it still heated instead of cooling.

What's left isn't resolvable from code comparison alone: either a firmware/market difference `mg-saic-ha` hasn't encountered, or the vehicle's own climate logic substituting heat for a "cool" command under conditions unsuited to running the compressor (a real behaviour on some EVs, not a protocol bug). Confirming either needs a repeat test under different conditions, or a decrypted traffic capture of the iSmart app itself cooling, to compare against what this plugin sends. See TESTING.md for the full trail. This plugin's Cabin Cool tile stays disabled (turning it on fails immediately, nothing is sent to the car) until one of those turns up something actionable.

**Fan speed is not a 0–5 range on this car.** Only 1 (low), 2 (medium) and 3 (high) are ordinary fan speeds. Byte **5 is the dedicated front-defrost trigger** — see the "Front window defrost" subsection below, this plugin now sends it deliberately via `startFrontDefrost`. Byte **4 is unconfirmed and unused by this client** — the HA integration's own notes record it as also doing something unexpected on MG4-family cars, but its exact meaning hasn't been pinned down. This plugin's ordinary climate commands (Cabin Heat/Cool) always send fan speed 2, safely inside the confirmed-safe range; anything exposing a raw 0–5 slider on the strength of the reference client's signature would be wrong.

**`remoteClimateStatus` decode** (confirmed from decrypted iSmart traffic in that project, not by this one):

| Value | Meaning |
| --- | --- |
| `0` | Off |
| `2` | Heating (PTC resistive heater active) |
| `3` | Cooling (compressor active) |
| `4` | Fan only (assumed by elimination, not independently confirmed) |

Since 0.9.7 this plugin exposes Heat and Cool as two separate HeaterCooler tiles (`Cabin Heat`/`Cabin Cool`) rather than one Switch or one tile with a mode toggle, so the heat/cool distinction is preserved: each tile's `Active` reads `true` only for its own `remoteClimateStatus` value (`2` for Heat, `3` for Cool). `4` (fan only) reads as inactive on both, since neither tile's own command produced it.

**The newer iSmart apps' "pre-drive" feature is not this command** and has not been reverse-engineered anywhere — neither `saic-python-client-ng` nor `mg-saic-ha` implements or mentions it. Adding it would need a fresh traffic capture from a current app.

### Front window defrost (`rvcReqType: "6"`, fan speed 5)

Added in 0.9.9. Same command family as pre-conditioning above, but with fan speed 5 and a fixed temperature index of 8 (22 °C) instead of the usual fan 2 / chosen temperature:

```json
{
  "rvcReqType": "6",
  "rvcParams": [
    { "paramId": 19,  "paramValue": "BQ==" },
    { "paramId": 20,  "paramValue": "CA==" },
    { "paramId": 22,  "paramValue": "AQ==" },
    { "paramId": 255, "paramValue": "AAAAAA==" }
  ],
  "vin": "<sha256 hex of VIN>"
}
```

Ported from `mg-saic-client`'s own `start_front_defrost` (`fan_speed=5, ac_on=True, temperature_idx=8`), the same PyPI package pulled for the Cabin Cool investigation above. Its docstring/comments note the fixed 22 °C matches what the iSmart app itself always sends for defrost, regardless of the app's own temperature slider — your climate temperature setting is left untouched, only this one-off request uses 22 °C. **Not yet confirmed against real hardware by this plugin** — see TESTING.md. There's no separate stop command; the car auto-cancels defrost on its own after roughly 10 minutes, or send the ordinary stop-climate request (fan 0, compressor off) to end it early.

### Windows (`rvcReqType: "3"`) — tried, does not work

Every window is named in a single request, whichever ones are marked "requested" (`0x01`) get the open/close command in param 13, the rest (`0x00`) are left alone:

```json
{
  "rvcReqType": "3",
  "rvcParams": [
    { "paramId": 8,  "paramValue": "<0 or 1>" },
    { "paramId": 9,  "paramValue": "<0 or 1>" },
    { "paramId": 10, "paramValue": "<0 or 1>" },
    { "paramId": 11, "paramValue": "<0 or 1>" },
    { "paramId": 12, "paramValue": "<0 or 1>" },
    { "paramId": 13, "paramValue": "<3 = open, 0 = close>" }
  ],
  "vin": "<sha256 hex of VIN>"
}
```

Param 8 = sunroof, 9 = driver's window, both unambiguous per the reference client and this project's own status field names. Params 10, 11, 12 were this project's best guess at passenger/rear-left/rear-right, inferred from field declaration order, but were never confirmed since the base command doesn't work.

**Tried against a real MG4 (software version SWi165 - R11, Australia) and confirmed not to work.** The request is byte-identical to the reference client's, but every attempt got `code: 8` back, `"Request failed. Please check the vehicle status and try again.(255)"`, whether the car was locked, unlocked with the driver's door held open, or freshly started (all three tried). Other `/vehicle/control` commands (lock, seat heat, rear defrost) succeed fine in the same session, so this looks like either a genuine restriction on this vehicle/software version for remote window movement, or a precondition this project hasn't found. `controlWindow`/`WINDOW_ID` are still in `src/saic-client.ts` for reference but nothing in the HomeKit accessory calls them. If you get this working on a different car or firmware version, an issue or PR would be very welcome.

## Rate limiting

Poll conservatively. The Home Assistant integration deliberately throttles to avoid SAIC locking the account, and community reports mention the gateway pausing activity for 900 seconds when it detects a login from another device. A 15 minute poll interval is a sane default, with a manual refresh action for on-demand updates.

## Confirmed status/charging field mapping

Field names as returned by the API, decoded meaning based on a live capture:

### `basicVehicleStatus` (from `/vehicle/status`)

| Field | Decoded meaning |
| --- | --- |
| `lockStatus` | `1` = locked, `0` = unlocked |
| `driverDoor`, `passengerDoor`, `rearLeftDoor`, `rearRightDoor` | `0` = closed, non-zero = open |
| `bootStatus`, `bonnetStatus` | `0` = closed, non-zero = open |
| `engineStatus` | `0` = off |
| `remoteClimateStatus` | `0` = off. Drives the pre-conditioning Switch; starting is confirmed working, stopping is not yet exercised (see "Cabin pre-conditioning" above) |
| `interiorTemperature`, `exteriorTemperature` | Degrees Celsius. Drives the two `TemperatureSensor` services. Occasionally seen returning -128 elsewhere in this response (tyre pressure fields) when a value isn't ready, so a client should treat implausible readings as unavailable rather than trusting them outright |
| `mileage` | Tenths of a km |
| `vehicleAlarmStatus` | Meaning not yet confirmed |
| `frontLeftSeatHeatLevel`, `frontRightSeatHeatLevel` | `0` = off, drives the two heated seat Switches (off by default, confirmed working) |
| `rmtHtdRrWndSt` | `0` = off, drives the rear defrost Switch (off by default, confirmed working) |
| `driverWindow`, `passengerWindow`, `rearLeftWindow`, `rearRightWindow` | `0` = closed. Readable, but there's no writable Switch for these, see "Windows" above |

### `chrgMgmtData` (from `/vehicle/charging/mgmtData`)

| Field | Decoded meaning |
| --- | --- |
| `bmsPackSOCDsp` | Tenths of a percent state of charge |
| `bmsChrgSts` | `1` (AC), `3`, `10` (DC), `12` = charging. Not charging: `0` unplugged, `2` finished, `4` fault, `5` connecting, `7` plugged in, `8` stopped, `9` scheduled, `11`/`13`/`14` vehicle-to-load. Codes from `mg-saic-ha`; only `0` and charging itself have been seen by this project |
| `ccuOnbdChrgrPlugOn` | `0` = not plugged in, `1` = plugged in |
| `imcuVehElecRng` | Estimated remaining range, km |
| `fuelRangeElec` | Same range figure, tenths of a km |

Tyre pressures, odometer and trip data exist in the API but aren't mapped here, HomeKit has nowhere sensible to put them.

## Session limits

SAIC permits one active session per account. Logging in via this API signs the phone app out. A common workaround in the community is a secondary iSmart account, created from the primary account's app under Profile > Secondary Account, though secondary accounts have been observed with reduced permissions (e.g. refused on `/vehicle/status`) that vary per account, so test before relying on one.

## Reference material

- [`townsmcp/mg-saic-ha`](https://github.com/townsmcp/mg-saic-ha), the maintained Home Assistant integration
- [`SAIC-iSmart-API/saic-python-client-ng`](https://github.com/SAIC-iSmart-API/saic-python-client-ng), the underlying client library (MIT)
- `saic-ismart-client-ng` on PyPI, the Python package these findings were partly cross-checked against
