# Cue DMX dongle firmware (ESP32-S3)

> **Never tested on real hardware yet.** This firmware compiles for both board
> configurations and its protocol code passes host unit tests, but nobody has
> flashed it onto a board, measured its DMX output, or driven a fixture with
> it. Treat the first build as a prototype and work through the
> [bench checklist](#first-power-on-checklist) before using it in a show.

A home-built DMX512 output dongle for Cue Control. One universe goes out of an
RS-485 transceiver on an XLR socket. The app can reach the dongle two ways,
both in the same firmware, and needs no changes for either:

| Path | What the dongle looks like | Cue Control output to add |
|---|---|---|
| Ethernet | An Art-Net node (UDP 6454) and an sACN / E1.31 receiver (UDP 5568) | `artnet` or `sacn` |
| USB | A serial port that speaks the Enttec DMX USB Pro protocol | `enttec-pro` |

Framework: ESP-IDF **v5.5.6** with first-party drivers only (UART, esp_eth
W5500, USB-Serial-JTAG, RMT, lwIP). No third-party libraries.

## Layout

```
firmware/
  components/cue_core/   portable C11 protocol code, no ESP-IDF includes:
                         Enttec Pro parser, Art-Net, sACN, source arbiter, LED state
  main/                  ESP-IDF app gluing cue_core to the drivers
    board.h              every GPIO assignment, for both boards
  boards/*.defaults      per-board sdkconfig fragments
  sdkconfig.defaults     common sdkconfig
  test/                  host unit tests for cue_core (CMake, no ESP-IDF needed)
  tools/build.sh         builds one board and a merged flash image
```

## Hardware

### Supported boards

1. **Waveshare ESP32-S3-ETH** (`waveshare_s3_eth`): ESP32-S3R8, onboard
   W5500 Ethernet, USB-C. The recommended board, nothing extra to wire for
   Ethernet.
2. **Generic ESP32-S3 devkit + external W5500 module** (`devkit_w5500`), for
   example an ESP32-S3-DevKitC-1 and a "W5500 Ethernet module" breakout.

### Pin map

All pins are in [`main/board.h`](main/board.h).

**Waveshare ESP32-S3-ETH**, as read from the vendor schematic
(`ESP32-S3-ETH-Schematic.pdf`, dated 2024/12/21) and the vendor wiki page
"ESP32-S3-ETH":

| Function | GPIO | Source |
|---|---|---|
| W5500 MOSI | 11 | Schematic, W5500 block (via 20 Ω); wiki "ETH_DHCP" pin table |
| W5500 MISO | 12 | Same |
| W5500 SCLK | 13 | Same |
| W5500 CS (SCSn) | 14 | Same |
| W5500 INT (INTn) | 10 | Same |
| W5500 RST (RSTn) | 9 | Same |
| USB-C D+ / D- | 20 / 19 | Schematic, Type-C block: D+ → GP20, D- → GP19 through 30 Ω. This is the S3's **native USB**; there is no USB-UART bridge chip on the board. |
| Status LED (WS2812B) | 21 (Kconfig `CUE_LED_GPIO`) | Schematic, "RGB" block: DIN from GP21 through R15 ("NC/0R") **or** from GP4 through R13 ("0R/NC"), a resistor fit option; wiki "RGB_LED" demo uses GPIO21 |
| DMX TX | 17 | Header H1 pin 7 (schematic header H1; not used by W5500, TF card or LED) |
| RS-485 DE | 16 | Header H1 pin 9. Also a camera fit option: R29 ("NC/0R") can link GPIO16 to the camera VSYNC net (R19 "0R/NC" links VSYNC to GPIO1 instead) |
| Log console | 43 (TX) / 44 (RX) | UART0: U0TXD is header H1 pin 20, U0RXD is H1 pin 19 |

Full map of header H1 (20 pins, from the schematic's H1 symbol), to
cross-check your wiring:

| H1 pin | Signal | H1 pin | Signal |
|---|---|---|---|
| 1 | **VBUS (5 V from USB-C)** | 11 | CHP_UP (EN / reset) |
| 2 | VSYS | 12 | GPIO15 |
| 3 | GND | 13 | GND |
| 4 | 3V3_EN | 14 | GPIO3 |
| 5 | **3V3** (transceiver supply) | 15 | GPIO2 |
| 6 | GPIO21 (status LED) | 16 | GPIO1 |
| 7 | **GPIO17 (DMX TX)** | 17 | **GPIO0: BOOT strapping pin** |
| 8 | **GND** | 18 | GND |
| 9 | **GPIO16 (DE)** | 19 | U0RXD (GPIO44, log console RX) |
| 10 | GPIO18 | 20 | U0TXD (GPIO43, log console TX) |

> **Warning: H1-17 is GPIO0, not a ground.** If it is held low at reset the
> ESP32-S3 boots into its download mode and never runs the firmware. The
> grounds are H1-3, 8, 13 and 18.
>
> **Warning: H1-1 is VBUS, 5 V.** Never connect it to the 3.3 V transceiver:
> 5 V is outside the operating range of 3.3 V parts like the MAX3485/SP3485,
> and 5 V reaching any ESP32-S3 GPIO can destroy it. Power the transceiver
> from H1-5 (3V3).

**Fit options on the Waveshare board.** Two resistor options touch pins this
firmware uses:

- **GPIO16 / camera VSYNC** (R29 vs R19): if a board has R29 fitted, GPIO16
  is wired to the camera connector's VSYNC. That is harmless with the
  connector empty. **Do not fit a camera module**: it would drive VSYNC
  against the DE output.
- **Status LED on GPIO21 or GPIO4** (R15 vs R13): if the LED stays dark
  while the UART0 log shows the firmware running, your board has the GPIO4
  fit. Set *Cue DMX dongle → Status LED (WS2812) data GPIO* to 4 in
  `idf.py menuconfig` (or add `CONFIG_CUE_LED_GPIO=4` to
  `boards/waveshare_s3_eth.defaults`) and rebuild. GPIO4 is also the TF
  card's CS, so leave the card slot empty.

The wiki FAQ says GPIO33–37 are used internally (octal PSRAM); the firmware
does not use them. GPIO4–7 go to the TF card slot and the camera connector
uses 1–3, 15, 18, 38–42 and 45–48 (plus 16 through R29, see above).

> The board's ACT and LINK Ethernet indicators are driven by the W5500
> itself, not by the firmware.

**Generic ESP32-S3 devkit + W5500 module** (choose any free pins you like and
edit `board.h`; these defaults avoid flash pins 26–32, octal-PSRAM pins
33–37 and the strapping pins):

| Function | GPIO |
|---|---|
| W5500 MOSI / MISO / SCLK / CS | 11 / 13 / 12 / 10 (FSPI IO-MUX pins) |
| W5500 INT / RST | 4 / 5 |
| DMX TX / RS-485 DE | 17 / 16 |
| Status LED (WS2812) | 38 (ESP32-S3-DevKitC-1 v1.1; the first DevKitC-1 revision uses 48, per Espressif's user guide: set `CONFIG_CUE_LED_GPIO=48`) |

Connect the W5500 module's 3V3 and GND to the devkit's 3V3 and GND. On the
DevKitC-1, use the port labelled **USB** (native USB, GPIO19/20) for Cue
Control; the port labelled **UART** is the USB-to-UART bridge on UART0 and
shows the log.

### Bill of materials

| Qty | Part | Notes |
|---|---|---|
| 1 | Waveshare ESP32-S3-ETH | Or an ESP32-S3 devkit + W5500 module |
| 1 | 3.3 V RS-485 transceiver, MAX3485 / SP3485 / THVD1450 (SOIC-8) | Must run from 3.3 V. Or an isolated part, see below |
| 1 | 100 nF ceramic capacitor | Transceiver supply decoupling, at its VCC pin |
| 1 | 10 kΩ resistor | DE pull-down, keeps the line quiet while the ESP32 boots |
| 1 | XLR **female** panel socket, 5-pin (DMX standard) or 3-pin | DMX outputs are female sockets |
| 1 | 120 Ω resistor in a male XLR plug | Terminator for the far end of the line, if the last fixture has no terminator |
| – | Small perfboard, hookup wire, enclosure | |
| optional | SM712 TVS diode | Protects A/B against ESD and miswiring |
| optional | Isolated transceiver (ADM2587E, ISO1410 + isolated DC/DC, ...) | Replaces the MAX3485; protects the computer, see below |

### Wiring

Pinout of the usual SOIC-8 RS-485 transceivers (MAX3485, SP3485): 1 RO,
2 /RE, 3 DE, 4 DI, 5 GND, 6 A, 7 B, 8 VCC. Check the datasheet of the part
you actually buy.

| Board (Waveshare H1 pin) | Transceiver pin | XLR pin |
|---|---|---|
| GPIO17, H1-7 (DMX TX) | 4 DI | – |
| GPIO16, H1-9 (DE) | 3 DE, plus 10 kΩ from DE to GND | – |
| 3V3, H1-5 | 2 /RE (receiver permanently off: transmit only) | – |
| 3V3, H1-5 | 8 VCC, plus 100 nF to GND | – |
| GND, H1-8 | 5 GND | 1 (ground / shield) |
| – | 7 B (inverting) | 2 (Data −) |
| – | 6 A (non-inverting) | 3 (Data +) |
| – | 1 RO: leave unconnected | – |

On a 5-pin XLR, pins 4 and 5 stay unconnected.

- **DE and /RE**: DE high enables the driver. The firmware holds DE low until
  the UART is configured and idling, then drives it high for good. The
  10 kΩ pull-down keeps the driver off during reset and boot. If you prefer,
  tie DE to 3V3 instead and leave GPIO16 unconnected. /RE is tied high so the
  receiver is always off; the dongle never listens on the DMX line.
- **Termination**: DMX needs a 120 Ω resistor between Data + and Data − at
  the **far end** of the line, in the last fixture (many have a switch) or as
  a terminator plug in the last fixture's DMX out. Do not add one inside the
  dongle.
- **Isolation**: with a plain MAX3485, the USB ground of the computer is wired
  to pin 1 of every fixture on the line. A fault in a fixture or a ground
  potential difference between mains circuits then flows through the
  computer's USB port. An isolated transceiver breaks that connection and is
  what commercial interfaces use. It is strongly recommended if the dongle
  runs on USB; on Ethernet only (powered from a separate supply), the
  Ethernet transformer already isolates the network side.

### Power

USB-C (5 V) powers the board. On Ethernet only, any 5 V USB supply works
(the Waveshare board also has an optional PoE module).

## DMX output timing (by design, not yet measured)

| Parameter | Value | How it is produced |
|---|---|---|
| Bit rate | 250 000 baud, 8N2 | UART1 clocked from the 80 MHz APB clock (divider exactly 320); checked at start-up |
| Break | 176 µs (44 bit times) | The UART's own break generator (`UART_TXD_BRK`, `TX_BRK_NUM = 44`), started by the driver after the last stop bit of the packet; the hardware ends it and raises `TX_BRK_DONE` |
| Mark after break | ≥ 20 µs | The line idles high from `TX_BRK_DONE` until the next start bit; the task busy-waits 20 µs before queueing the next packet. Scheduling can only lengthen it |
| Packet | start code 0x00 + 512 slots, always | Short frames from any source are zero-filled to 512 slots |
| Refresh | ≈ 44 packets/s, back to back | 513 × 44 µs = 22.57 ms data + 0.18 ms break + MAB |
| Inter-slot time | 0 µs typical | With no TX ring buffer, the DMX task itself refills the 128-byte FIFO: the ISR only signals when about 10 bytes (440 µs) are left, and the task (highest application priority, its own core) wakes and writes the next chunk. A late refill only adds idle (mark) time between two slots, which DMX512 permits |

Bit timing comes from the UART alone; nothing is bit-banged. The first
packet after reset is not preceded by a break, so receivers ignore it. Before
any source has sent data, all 512 slots are 0.

To measure: a scope on DI (3.3 V logic) or across A/B, triggered on a low
pulse longer than 88 µs. Expect a 176 µs break, a short high, then the start
code byte.

## Source arbitration

One universe, three possible sources. The rules, implemented in
`components/cue_core/src/arbiter.c` and covered by host tests:

1. **USB wins** while its last frame is less than 2.5 s old.
2. Otherwise the **network source that holds the network slot** owns the
   output while its last frame is less than 2.5 s old. A network source is
   one sender: Art-Net by source IP address, sACN by CID. Art-Net and sACN
   from the same computer are two sources.
3. A network source holds the slot until it has been **silent for 2.5 s**, or
   until it sends an sACN **stream-terminated** packet. Until then, data from
   every other network source is ignored (first come, first served; sACN
   priority is not used for arbitration).
4. If no source is fresh, the dongle **holds the last look** and keeps
   transmitting it indefinitely. A terminated sACN stream also holds the last
   look; its terminate packet's data is ignored.
5. A frame with fewer than 512 slots sets the remaining slots to 0.

sACN packets from the holder whose sequence number is a duplicate or up to
19 behind the previous one are dropped (E1.31 §6.7.2). Preview-data packets
are ignored. Art-Net packets from the holder that arrive 1 to 19 behind the
previous sequence number (which runs 1–255 and wraps to 1) are dropped the
same way, so a late packet cannot bring back an older look. Art-Net sequence 0
means the sender does not sequence its packets; those are always accepted.
A dropped packet does not count as activity from the holder.

## Network

- **Addressing**: DHCP. With no DHCP server (laptop cabled straight to the
  dongle), lwIP's AUTOIP claims a 169.254.x.x link-local address after two
  unanswered DHCP requests (estimated 10–20 s after link-up from lwIP's
  retry and probe timers; not measured), and keeps asking
  for DHCP in the background. Windows, macOS and Linux laptops do the same on
  a direct cable, so both end up in 169.254.0.0/16 and Art-Net broadcast
  works. The hostname is `cue-dmx`.
- **Art-Net**: ArtDmx (protocol version ≥ 14) for the configured
  port-address is output. Every ArtPoll (honouring Targeted Mode) is answered
  with a 239-byte Art-Net 4 ArtPollReply, unicast to the poller on UDP 6454,
  short name "Cue DMX". All other opcodes and malformed packets are ignored.
  The OEM code (0x00FF) and ESTA code (0x7FF0, prototype range) are
  placeholders, not registered codes.
- **sACN**: E1.31 data packets on UDP 5568, multicast (the dongle joins
  239.255.\<hi\>.\<lo\> of its universe and re-joins whenever its address
  changes) and unicast. The parser checks the ACN packet identifier, root,
  framing and DMP vectors, the three PDU lengths, address type, first address,
  increment, property count, universe and priority ranges; start code must
  be 0.
- **Broadcast caveat**: the dongle accepts 255.255.255.255 and the broadcast
  address of its own subnet. A directed broadcast for another subnet (for
  example 2.255.255.255 while the dongle is on 169.254.x.x) never reaches it;
  send to the dongle's IP or to 255.255.255.255 instead.

Defaults: Art-Net port-address **0**, sACN universe **1**. Change them with
`idf.py menuconfig` → *Cue DMX dongle*, or put
`CONFIG_CUE_ARTNET_PORT_ADDRESS=` / `CONFIG_CUE_SACN_UNIVERSE=` lines in the
board's `.defaults` file before building. No web UI and no Wi-Fi in this
version.

## USB

The USB-C port is the ESP32-S3's built-in USB-Serial-JTAG controller. It
enumerates as a standard USB CDC-ACM serial port (VID 0x303A, PID 0x1001,
"USB JTAG/serial debug unit"): `COMx` on Windows (no driver needed on 10/11),
`/dev/ttyACM0` on Linux, `/dev/cu.usbmodem…` on macOS. The baud rate the host
opens it with is ignored, as with a real widget, so any value works.

Implemented Enttec DMX USB Pro messages (ENTTEC "DMX USB Pro Widget API
Specification 1.44"): `0x7E, label, length LSB, length MSB, data, 0xE7`,
length 0–600.

| Label | Message | Behaviour |
|---|---|---|
| 6 | Output Only Send DMX Packet | Start code 0 + up to 512 slots → output. 1–513 data bytes accepted (the spec asks for 25–513). Other start codes ignored |
| 3 | Get Widget Parameters | Replies: firmware version 1.1 (MSB 1 = "normal DMX firmware"), break 16 × 10.67 µs, MAB 2 × 10.67 µs, rate 40, plus the requested user-configuration bytes (zeros, at most 508) |
| 10 | Get Widget Serial Number | Replies with 4 BCD bytes derived from the board's MAC address |
| 4 and all others | – | Ignored (output timing is fixed by the firmware) |

The parser never blocks and holds at most one frame. On a bad length or a
missing end byte it resumes the search for `0x7E` at the byte after the
rejected start byte, so a good frame hidden behind garbage is still found.

**The log never goes to USB.** Console output is on UART0 only (U0TXD =
GPIO43 on header H1-20, U0RXD = GPIO44 on H1-19 on the Waveshare board; the
"UART" port on a DevKitC-1),
115200 baud. Known limitation: for a few hundred milliseconds after reset,
before the firmware runs, the ESP32-S3 ROM boot banner (and bootloader
warnings, if any) can appear on the USB port too. The ROM banner can only be
disabled permanently by burning an eFuse, which this project does not do. A
host that reads replies should skip bytes until it sees `0x7E`, as an Enttec
host must anyway.

**The USB port can reset the chip.** On the ESP32-S3's USB-Serial-JTAG port
the host's modem-control lines double as a reset and boot-mode control (this
is how esptool flashes without buttons). Per the ESP32-S3 Technical Reference
Manual (chapter "USB Serial/JTAG Controller", table "CDC-ACM Settings with
RTS and DTR"):

| RTS | DTR | Effect |
|---|---|---|
| 0 | 0 | Clear download-mode flag |
| 0 | 1 | Set download-mode flag |
| 1 | 0 | **Reset the ESP32-S3** |
| 1 | 1 | No action |

So a host that drops DTR while RTS is still asserted, for example when it
closes the port, reboots the dongle. During the reboot (well under a second
by design; not measured) DMX output stops and the held look is lost (the dongle restarts at all zeros).
This cannot be switched off in firmware: the S3 has no register for it, only
eFuses that disable USB-Serial-JTAG functions permanently (the TRM says the
RTS/DTR functions "can also be disabled by programming various eFuses";
`EFUSE_DIS_USB_SERIAL_JTAG` would disable the whole port), and
`RTC_CNTL_USB_RESET_DISABLE` concerns the separate USB-OTG controller. The
host software must avoid the sequence (next section). Moving the protocol to
the S3's USB-OTG controller with TinyUSB would avoid it, at the cost of a
managed component and button-press flashing; not done in this version.

### Notes for host software (the Cue Control `enttec-pro` driver)

1. **Skip bytes until `0x7E`** after opening the port and whenever a reply is
   malformed: ROM boot text may precede the first frame after a reset.
2. **Do not filter serial ports by FTDI vendor id.** The dongle enumerates as
   an Espressif device, **VID 0x303A, PID 0x1001** ("USB JTAG/serial debug
   unit"), not FTDI 0x0403.
3. **Never produce RTS=1 with DTR=0.** Keep RTS deasserted for the whole
   session: open the port with RTS low (with Node `serialport`, call
   `port.set({ rts: false, dtr: true })` straight after opening and make sure
   no hardware flow control is enabled), and before closing set
   `{ rts: false, dtr: false }` in one call, RTS low first, so the OS's
   hang-up on close cannot pass through the reset state. Verify on every OS
   with the bench step below; drivers differ in the order they change the
   lines on open and close.

## Status LED

| LED | Meaning |
|---|---|
| Red, blinking 1 Hz | No Ethernet link and nothing on USB |
| Dim white, steady | Link up, no active source: outputting zeros, or holding the last look |
| Green, steady | Art-Net or sACN owns the output |
| Blue, steady | USB owns the output (also without an Ethernet link) |

## Build

### Host tests (no ESP-IDF needed)

Prerequisites: **CMake ≥ 3.16** (with `ctest`) and a **C compiler** (gcc or
clang; e.g. `apt install cmake build-essential`, or Xcode command line tools
plus `brew install cmake`). The script stops with a one-line message if
either is missing.

```sh
firmware/test/run.sh
```

### Firmware

Install ESP-IDF v5.5.6 ([Espressif's guide](https://docs.espressif.com/projects/esp-idf/en/v5.5.6/esp32s3/get-started/)),
for example:

```sh
git clone --depth 1 --branch v5.5.6 --recursive --shallow-submodules \
    https://github.com/espressif/esp-idf.git ~/esp/esp-idf
~/esp/esp-idf/install.sh esp32s3
. ~/esp/esp-idf/export.sh
```

Then, from the repository root:

```sh
firmware/tools/build.sh waveshare_s3_eth   # or: devkit_w5500
```

Output lands in `firmware/build/<board>/`: `cue_dmx.bin`,
`bootloader/bootloader.bin`, `partition_table/partition-table.bin`,
`flash_args`, and `cue_dmx-<board>-merged.bin` (everything in one image,
flashed at offset 0). CI builds the same files for both boards on every pull
request touching `firmware/` and uploads them as artifacts named
`cue-dmx-<board>`.

### Flash

Plug the board's USB-C port (DevKitC-1: the **USB** port) into the computer.
esptool resets the S3 into its ROM bootloader over the same USB port.

```sh
python -m esptool --chip esp32s3 -p /dev/ttyACM0 -b 460800 \
    write_flash 0x0 firmware/build/waveshare_s3_eth/cue_dmx-waveshare_s3_eth-merged.bin
```

(`COM5` or `/dev/cu.usbmodem…` instead of `/dev/ttyACM0` on Windows/macOS;
`pip install esptool` if you flash from a CI artifact without ESP-IDF.)
Alternatively, `cd firmware/build/<board> && python -m esptool --chip esp32s3 -p PORT write_flash @flash_args`.

If esptool cannot connect: hold **BOOT**, press and release **RESET**,
release **BOOT**, and run the command again. Press **RESET** after flashing
if the board stays in the bootloader.

To watch the log, connect a 3.3 V USB-serial adapter to UART0: adapter RX
to U0TXD (GPIO43, **H1-20**), adapter TX to U0RXD (GPIO44, H1-19) if you
want to type, adapter GND to a ground (H1-18). 115200 baud. Do not touch
H1-17 (GPIO0). On a DevKitC-1 just open its UART port.

## Adding the dongle in Cue Control

Over **Ethernet**, add one of:

- an **Art-Net** output (`kind: 'artnet'`): host = the dongle's IP address
  (shown in the log, or in any Art-Net node list as "Cue DMX"), or a
  broadcast address that reaches it; universe = **0** (the dongle's
  port-address);
- an **sACN** output (`kind: 'sacn'`): universe = **1**; host empty for
  multicast, or the dongle's IP for unicast.

Over **USB**, add an **Enttec DMX USB Pro** output (`kind: 'enttec-pro'`) and
pick the dongle's serial port (see [USB](#usb) for its name). If the port
picker filters for FTDI devices, the dongle will not be listed: it is an
Espressif CDC device, not an FTDI one.

You can add both; USB takes priority while it sends (see
[arbitration](#source-arbitration)).

## First power-on checklist

Bench setup: the dongle, a DMX tester (or one simple fixture set to DMX
address 1, plus a terminator), a laptop with Cue Control, and ideally a
USB-serial adapter on UART0 to read the log.

1. **Inspect the board.** No camera module on the camera connector (GPIO16
   may be wired to its VSYNC through R29). Nothing connected to H1-17
   (GPIO0) or H1-1 (VBUS, 5 V).
2. **Before wiring the transceiver**, flash the firmware and power the board
   on USB only. The log shows `Cue DMX dongle firmware 0.1 on <board>, reset
   reason …`, the DMX line settings and `Enttec DMX USB Pro protocol on
   native USB`.
3. **Status LED**: it must blink **red** (no link). If it stays dark while
   the log shows the firmware running, the board has the GPIO4 LED fit (R13
   instead of R15): set `CONFIG_CUE_LED_GPIO=4` (see
   [fit options](#pin-map)), rebuild, reflash, and check again.
4. Check the DMX pins: GPIO16 (DE) must sit at 3.3 V. GPIO17 (DMX TX)
   carries the packets continuously; on a scope (trigger on a low pulse
   longer than 88 µs) you should see a 176 µs break every ~22.8 ms, a short
   high mark, then the bytes. With all slots at 0 each byte is 9 bit times
   low and 2 high, so a multimeter reads well under 3.3 V on this pin.
5. Power off, wire the transceiver and XLR as in [Wiring](#wiring), check
   for shorts between 3V3 and GND and that nothing goes to H1-1 or H1-17,
   power on. With a DMX tester on the output: it must report a valid signal
   at ~44 Hz, 512 slots, all at 0.
6. **USB path**: in Cue Control, add an Enttec DMX USB Pro output on the
   dongle's port and bring up channel 1. The LED turns **blue** and the
   tester (or fixture) follows. Stop the app's output (or quit the app):
   after 2.5 s the LED goes red or white and the last look stays on the
   tester.
7. **USB open/close must not reboot the dongle** (see
   [the USB reset note](#usb)). On **Windows, macOS and Linux** in turn:
   bring up a look over USB, then open and close the port from the app
   several times (disable/enable the output, quit and restart the app,
   switch the output to another port and back). After each close the
   tester must keep showing the held look and must never report signal
   loss; the LED must not go through its boot sequence; and the UART0 log
   must show no new `Cue DMX dongle firmware` start line, with `uptime=` in
   the 30 s status line still counting up. A reboot (reset reason `USB`)
   means that OS's serial driver produced RTS=1/DTR=0 and the host driver
   must be fixed.
8. **Ethernet, direct cable**: cable the laptop straight to the dongle. Link
   up turns the LED **dim white**. Wait 20–30 s for both sides to get
   169.254.x.x addresses (the log prints the dongle's address every 30 s).
   An Art-Net discovery tool or controller should list a node named
   **Cue DMX**. Add an Art-Net output (broadcast or the dongle's IP,
   universe 0) and bring up a channel: LED **green**, tester follows.
9. **sACN**: replace the Art-Net output with an sACN output, universe 1,
   multicast. Same result. Closing the sACN output (stream terminated) or
   stopping the app keeps the last look on the tester and turns the LED
   white.
10. **Arbitration**: with the network output running, start the USB output:
    the LED turns blue and USB data wins. Stop USB: after 2.5 s the network
    data comes back, LED green.
11. **On a network with DHCP**: the log shows `DHCP address …`, and the
    dongle answers ArtPoll on that address.
12. **Robustness**: unplug and replug Ethernet, and stop and restart the
    app's outputs, while a tester is connected: DMX output must never stop
    (the tester never reports signal loss), only the data source changes.
    (Unplugging the USB cable powers the board off if it is the only
    supply; that is expected.)

If anything here behaves differently, read the UART0 log first; the
firmware prints a status line every 30 s with packet counters for every
source.
