import { testBit } from "./GameBoyUtils.js";
import {
  BatteryStore,
  cartridgeGameKey,
  cartridgeHasBattery,
  cartridgeTitle,
} from "./Battery.js";

export class MMU {
  #eram = null;
  #wram = null;
  #hram = null;
  #ie = 0;
  // Battery image. The key is null unless this cart's type has a cell.
  // `#rtcSnapshot` is the MBC3 clock (null on every other mapper).
  #battery = null;
  #batteryKey = null;
  #batteryTitle = "";
  #rtcSnapshot = null;
  #readBatteryImage = null;
  #loadGeneration = 0;

  // Memory banking mode. None by default
  #MBC1 = false;
  #MBC2 = false;
  #MBC3 = false;
  #MBC5 = false;

  #currentRomBank = 1; // ROM bank loaded. 1 by default bc 0 is loaded always
  #currentRamBank = 0; // RAM bank loaded
  #isRamBankingEnabled = false;
  // MBC1 registers. The 5-bit ROM bank stores 0 as 1. The 2-bit secondary
  // register is ROM bits 5-6, and in mode 1 it also selects the RAM bank
  // and the bank seen at 0000-3FFF. Counts come from the loaded cart.
  #mbc1RomBank = 1;
  #mbc1Secondary = 0;
  #mbc1Mode = 0;
  // MBC3. The ROM bank is 7 bits and stores 0 as 1. The select register
  // maps RAM banks 0-3 or, when the cart has a timer, RTC registers 8-12.
  // Types 0x0F and 0x10 have the clock.
  #mbc3RomBank = 1;
  #mbc3Select = 0;
  #mbc3Rtc = false;
  // Live clock. Reads return `#rtcLatched`, copied on a 0->1 of bit 0 at
  // 6000-7FFF. Seconds, minutes and hours count in binary past the civil
  // limits (59/59/23 carry; 63/63/31 wrap without a carry).
  #rtcSeconds = 0;
  #rtcMinutes = 0;
  #rtcHours = 0;
  #rtcDays = 0;
  #rtcControl = 0;
  #rtcLatched = [0, 0, 0, 0, 0];
  // T-cycles into the current second. Writing seconds clears it.
  #rtcSubcycles = 0;
  // Previous bit 0 written to the latch register.
  #rtcLatchBit = 0;
  // Host time when the CPU last stopped. Wall time until it runs again is
  // added on resume, because the cell keeps the crystal going.
  #rtcGapStart = 0;
  #romBankCount = 0;
  #ramBankCount = 0;
  #CARTRIDGE_MAX_SIZE = 1572864; // 1.5 MiB
  #RAM_BANK_SIZE = 0x2000; // 8 KiB
  #ROM_BANK_SIZE = 0x4000; // 16 KiB
  #RTC_SECOND = 4194304; // T-cycles in one RTC second

  constructor(cpu) {
    this.cpu = cpu;

    // this.inbios = 1; // Flag indicating BIOS is mapped

    // Memory regions
    // this.bios = new Uint8Array(256); //BIOS.            256    B.       Area 0000-00FF
    this.cartridge = new Uint8Array(); // Game cartridge   1.5  MiB. (max) Not mapped in GB memory
    this.#eram = new Uint8Array(); //      External RAM       8  KiB./bank  Not mapped in GB memory
    this.#wram = new Uint8Array(8192); //  Work RAM.          8  KiB.       Area C000-DFFF
    this.ioRegs = new Uint8Array(128); // I/O Registers.   128    B.       Area FF00-FF7F
    this.#hram = new Uint8Array(127); //   High RAM.        127    B.       Area FF80-FFFE
    this.#ie = 0; //                       IE Flag            1    B.       Addr FFFF

    this.#battery = new BatteryStore();
    // Captured at flush time, so the timestamp matches the live clock
    // rather than the moment a register was last written.
    this.#readBatteryImage = () => ({
      sram: new Uint8Array(this.#eram),
      rtc: this.#captureRtc(),
    });
  }

  // Function to load a program into the memory
  async load(file) {
    console.log("Loading program: " + file.name);

    // Keep the previous cart's RAM before this file replaces it.
    await this.flushBattery();
    const generation = ++this.#loadGeneration;
    this.#clearBattery();

    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      const cancelled = () => {
        const error = new Error("Load cancelled.");
        error.cancelled = true;
        return error;
      };

      reader.onerror = () => {
        console.error("Error reading file.");
        reject("File read error");
      };

      reader.readAsArrayBuffer(file);

      reader.onload = async () => {
        try {
          if (generation != this.#loadGeneration) {
            reject(cancelled());
            return;
          }

          const arrayBuffer = reader.result;
          const byteArray = new Uint8Array(arrayBuffer);

          if (!byteArray) {
            console.error(
              "Error loading program. The byte array loaded is null."
            );
            reject("Error: Loaded byte array is null");
            return;
          }

          const size = byteArray.length;

          // Check if cartridge fits rom. Change later when MBC's are implemented
          // if (size > this.CARTRIDGE_MAX_SIZE)
          //   throw new Error("Cartridge too big for memory");

          // Load bytes into cartridge memory
          this.cartridge = new Uint8Array(size);
          this.cartridge.set(byteArray.subarray(0, this.cartridge.length));

          const cartridgeType = this.cartridge[0x147];
          const ramBanks = this.#getRamBanksNumber(this.cartridge[0x149]);
          this.#resetMbc();
          this.#romBankCount = size >> 14;
          this.#ramBankCount = ramBanks;

          // Set memory banking mode
          if (cartridgeType >= 1 && cartridgeType <= 3) this.#MBC1 = true;
          // else if (cartridgeType == 5 || cartridgeType == 6) this.MBC2 = true;
          else if (cartridgeType >= 0x0f && cartridgeType <= 0x13) {
            this.#MBC3 = true;
            // 0x0F timer+battery, 0x10 timer+RAM+battery. 0x11-0x13 have no clock.
            this.#mbc3Rtc = cartridgeType == 0x0f || cartridgeType == 0x10;
          } else if (cartridgeType >= 0x19 && cartridgeType <= 0x1e)
            this.#MBC5 = true;
          else if (cartridgeType != 0)
            return reject(
              new Error(
                "Unsupported MBC. Only MBC1, MBC3 and MBC5 games allowed."
              )
            );

          // Initialize ram banks. 8KiB each bank. A battery image may replace
          // these bytes before the CPU runs.
          this.#eram = new Uint8Array(this.#RAM_BANK_SIZE * ramBanks);
          await this.#attachBattery(cartridgeType, generation);

          if (generation != this.#loadGeneration) {
            reject(cancelled());
            return;
          }

          console.log("Program loaded successfully.");
          resolve(size);
        } catch (err) {
          reject(err);
        }
      };
    });
  }

  clearMemory() {
    [
      this.cartridge,
      this.#eram,
      this.#wram,
      this.ioRegs,
      this.#hram,
      this.cpu.gpu.oam,
      this.cpu.gpu.vram,
    ].map((arr) => arr.fill(0));

    this.#ie = 0;
    this.cpu.gpu.resetOamDma();
  }

  #getRamBanksNumber(ramSizeCode) {
    switch (ramSizeCode) {
      case 0x2:
        return 1;

      case 0x3:
        return 4;

      case 0x4:
        return 16;

      case 0x5:
        return 8;

      default:
        return 0;
    }
  }

  readByte(addr) {
    // The scanline renderer is not the CPU. It still must not observe OAM
    // while a DMA owns it, but it does not take the CPU's bus conflict.
    if (this.cpu.gpu.takingPpuBus()) return this.#readForPpu(addr);

    const time = this.cpu.busTime();
    this.cpu.gpu.catchUpDma(time);
    const overridden = this.cpu.gpu.dmaRead(addr, time);
    this.cpu.noteBusAccess();
    if (overridden !== null) return overridden;
    return this.readRaw(addr);
  }

  #readForPpu(addr) {
    const time = this.cpu.busTime();
    this.cpu.gpu.catchUpDma(time);
    if (addr >= 0xfe00 && addr < 0xfea0 && this.cpu.gpu.blocksOam(time))
      return 0xff;
    return this.readRaw(addr);
  }

  /**
   * Physical read, with no OAM DMA. The DMA unit and the CPU conflict path
   * both come through here so a transfer cannot observe itself.
   * @param {number} addr
   * @returns {number}
   */
  readRaw(addr) {
    // ROM Bank 00. MBC1 mode 1 can map this with the secondary register.
    if (addr >= 0 && addr < 0x4000)
      return this.#MBC1 ? this.#readMbc1Rom(addr, false) : this.cartridge[addr];
    // Read from current loaded bank
    else if (addr >= 0x4000 && addr < 0x8000) {
      if (this.#MBC1) return this.#readMbc1Rom(addr, true);
      if (this.#MBC3) return this.#readMbc3Rom(addr);
      const romAddr =
        (addr & 0x3fff) + this.#currentRomBank * this.#ROM_BANK_SIZE;
      return this.cartridge[romAddr % this.cartridge.length]; // Prevent out-of-bounds
    }
    // VRAM
    else if (addr >= 0x8000 && addr < 0xa000)
      return this.cpu.gpu.vram[addr & 0x1fff];
    // ERAM. MBC1 and MBC3 return 0xFF while the RAM is disabled.
    else if (addr >= 0xa000 && addr < 0xc000) {
      if (this.#MBC1) return this.#readMbc1Ram(addr);
      if (this.#MBC3) return this.#readMbc3Ram(addr);
      return this.#eram[
        (addr & 0x1fff) + this.#currentRamBank * this.#RAM_BANK_SIZE
      ];
    }
    // WRAM & ECHO RAM
    else if (addr >= 0xc000 && addr < 0xfe00) return this.#wram[addr & 0x1fff];
    // OAM
    else if (addr >= 0xfe00 && addr < 0xfea0)
      return this.cpu.gpu.oam[addr & 0xff];
    // I/O Registers
    else if (addr >= 0xff00 && addr < 0xff80) {
      if (addr == 0xff00) return this.cpu.joypad.readJoypad();
      // SC unused bits read as 1.
      if (addr == 0xff02) return this.cpu.serial.readSC();
      // Bits 5-7 of IF are unused and read as 1.
      if (addr == 0xff0f) return this.ioRegs[0x0f] | 0xe0;
      // NR10–NR52, unused FF27–FF2F, and wave RAM. Reads apply the unused-bit masks.
      if (addr >= 0xff10 && addr < 0xff40) return this.cpu.apu.readByte(addr);
      return this.ioRegs[addr & 0x7f];
    }
    // HRAM
    else if (addr >= 0xff80 && addr < 0xffff) return this.#hram[addr & 0x7f];

    // IE FLAG
    return this.#ie;
  }

  readWord(addr) {
    return this.readByte(addr) + (this.readByte(addr + 1) << 8);
  }

  writeByte(addr, val) {
    if (this.cpu.gpu.takingPpuBus()) {
      this.#writeRaw(addr, val);
      return;
    }

    const time = this.cpu.busTime();
    this.cpu.gpu.catchUpDma(time);
    if (this.cpu.gpu.dmaBlocksWrite(addr, time)) {
      this.cpu.noteBusAccess();
      return;
    }
    this.#writeRaw(addr, val);
    this.cpu.noteBusAccess();
  }

  #writeRaw(addr, val) {
    // ROM
    if (addr >= 0 && addr < 0x8000) this.#handleBankChange(addr, val);
    // VRAM
    else if (addr >= 0x8000 && addr < 0xa000)
      this.cpu.gpu.vram[addr & 0x1fff] = val;
    // ERAM. MBC3 also maps the RTC here, and ignores the write when disabled.
    else if (addr >= 0xa000 && addr < 0xc000) {
      if (this.#MBC3) {
        if (this.#writeMbc3Ram(addr, val)) this.#noteBatteryWrite();
      } else if (this.#isRamBankingEnabled) {
        if (this.#MBC1) this.#writeMbc1Ram(addr, val);
        else
          this.#eram[
            (addr & 0x1fff) + this.#currentRamBank * this.#RAM_BANK_SIZE
          ] = val;
        this.#noteBatteryWrite();
      }
    }
    // WRAM & ECHO RAM
    else if (addr >= 0xc000 && addr < 0xfe00) this.#wram[addr & 0x1fff] = val;
    // OAM
    else if (addr >= 0xfe00 && addr < 0xfea0)
      this.cpu.gpu.oam[addr & 0xff] = val;
    // I/O Registers
    else if (addr >= 0xff00 && addr < 0xff80) this.#handleIOWrite(addr, val);
    // HRAM
    else if (addr >= 0xff80 && addr < 0xffff) this.#hram[addr & 0x7f] = val;
    // IE FLAG
    else this.#ie = val & 0xff;
  }

  writeWord(addr, val) {
    this.writeByte(addr, val & 0xff); // Low byte
    this.writeByte(addr + 1, val >> 8); // High byte
  }

  #handleIOWrite(addr, val) {
    if (addr >= 0xff40 && addr < 0xff80)
      this.cpu.gpu.writeByte(addr & 0x7f, val);
    else if (addr >= 0xff10 && addr < 0xff40) this.cpu.apu.writeByte(addr, val);
    else if (addr == 0xff04) this.cpu.timer.resetOnDivWrite();
    else if (addr == 0xff05) this.cpu.timer.writeTima(val);
    else if (addr == 0xff06) this.cpu.timer.writeTma(val);
    else if (addr == 0xff07) this.cpu.timer.writeTac(val);
    else if (addr == 0xff00) this.cpu.joypad.writeByte(addr & 0x7f, val);
    else if (addr == 0xff01) this.cpu.serial.writeSB(val);
    else if (addr == 0xff02) this.cpu.serial.writeSC(val);
    else this.ioRegs[addr & 0x7f] = val;
  }

  #resetMbc() {
    this.#MBC1 = false;
    this.#MBC2 = false;
    this.#MBC3 = false;
    this.#MBC5 = false;
    this.#currentRomBank = 1;
    this.#currentRamBank = 0;
    this.#isRamBankingEnabled = false;
    this.#mbc1RomBank = 1;
    this.#mbc1Secondary = 0;
    this.#mbc1Mode = 0;
    this.#mbc3RomBank = 1;
    this.#mbc3Select = 0;
    this.#mbc3Rtc = false;
    this.#resetRtc();
  }

  #resetRtc() {
    this.#rtcSeconds = 0;
    this.#rtcMinutes = 0;
    this.#rtcHours = 0;
    this.#rtcDays = 0;
    this.#rtcControl = 0;
    this.#rtcLatched = [0, 0, 0, 0, 0];
    this.#rtcSubcycles = 0;
    this.#rtcLatchBit = 0;
    this.#rtcGapStart = 0;
  }

  #handleBankChange(addr, val) {
    // Enable RAM (and, on MBC3, the RTC registers).
    if (addr < 0x2000 && (this.#MBC1 || this.#MBC2 || this.#MBC3 || this.#MBC5))
      this.#enableRamBanking(addr, val);
    // ROM Bank number (lower 8 bits) - MBC5: 0x2000–0x2FFF
    else if (this.#MBC5 && addr >= 0x2000 && addr < 0x3000)
      this.#currentRomBank = (this.#currentRomBank & 0x100) | val;
    // ROM Bank number (9th bit) - MBC5: 0x3000–0x3FFF
    else if (this.#MBC5 && addr >= 0x3000 && addr < 0x4000)
      this.#currentRomBank = (this.#currentRomBank & 0xff) | ((val & 1) << 8);
    // RAM Bank number - MBC5: 0x4000–0x5FFF
    else if (this.#MBC5 && addr >= 0x4000 && addr < 0x6000)
      this.#currentRamBank = val & 0x0f;
    // MBC1: 5-bit ROM bank. 0 in this register is treated as 1.
    else if (this.#MBC1 && addr >= 0x2000 && addr < 0x4000) {
      const bank = val & 0x1f;
      this.#mbc1RomBank = bank == 0 ? 1 : bank;
    }
    // MBC1: 2-bit secondary register (ROM bits 5-6, or the RAM bank).
    else if (this.#MBC1 && addr >= 0x4000 && addr < 0x6000)
      this.#mbc1Secondary = val & 0x03;
    // MBC1: banking mode. 0 locks RAM and 0000-3FFF to bank 0.
    else if (this.#MBC1 && addr >= 0x6000 && addr < 0x8000)
      this.#mbc1Mode = val & 0x01;
    // MBC3: 7-bit ROM bank. 0 in this register is treated as 1.
    else if (this.#MBC3 && addr >= 0x2000 && addr < 0x4000) {
      const bank = val & 0x7f;
      this.#mbc3RomBank = bank == 0 ? 1 : bank;
    }
    // MBC3: RAM bank 0-3, or RTC register 8-12.
    else if (this.#MBC3 && addr >= 0x4000 && addr < 0x6000)
      this.#mbc3Select = val & 0xff;
    // MBC3: latch the clock on a 0->1 of bit 0 (the 00 then 01 sequence).
    else if (this.#MBC3 && addr >= 0x6000 && addr < 0x8000)
      this.#writeRtcLatch(val);
    // MBC2 ROM bank is the low nibble, and 0 is treated as 1.
    else if (this.#MBC2 && addr >= 0x2000 && addr < 0x4000)
      this.#currentRomBank = val & 0x0f || 1;
  }

  #enableRamBanking(addr, val) {
    // In MBC2, bit 4 of addr must be 0
    if (this.#MBC2 && testBit(addr, 4)) return;

    // Low nibble 0xA enables external RAM. Any other value disables it.
    this.#isRamBankingEnabled = (val & 0xf) == 0xa;
  }

  // Drop address lines the installed ROM or RAM does not have.
  #selectBank(bank, count) {
    if (count <= 1) return 0;
    if ((count & (count - 1)) == 0) return bank & (count - 1);
    return bank % count;
  }

  #mbc1LowRomBank() {
    if (this.#mbc1Mode == 0) return 0;
    return this.#selectBank(this.#mbc1Secondary << 5, this.#romBankCount);
  }

  #mbc1HighRomBank() {
    const bank = (this.#mbc1Secondary << 5) | this.#mbc1RomBank;
    return this.#selectBank(bank, this.#romBankCount);
  }

  #mbc1RamBank() {
    if (this.#mbc1Mode == 0) return 0;
    return this.#selectBank(this.#mbc1Secondary, this.#ramBankCount);
  }

  #readMbc1Rom(addr, high) {
    const bank = high ? this.#mbc1HighRomBank() : this.#mbc1LowRomBank();
    return this.cartridge[bank * this.#ROM_BANK_SIZE + (addr & 0x3fff)];
  }

  #readMbc1Ram(addr) {
    if (!this.#isRamBankingEnabled || this.#ramBankCount == 0) return 0xff;
    return this.#eram[
      (addr & 0x1fff) + this.#mbc1RamBank() * this.#RAM_BANK_SIZE
    ];
  }

  #writeMbc1Ram(addr, val) {
    if (this.#ramBankCount == 0) return;
    this.#eram[(addr & 0x1fff) + this.#mbc1RamBank() * this.#RAM_BANK_SIZE] =
      val;
  }

  #readMbc3Rom(addr) {
    const bank = this.#selectBank(this.#mbc3RomBank, this.#romBankCount);
    return this.cartridge[bank * this.#ROM_BANK_SIZE + (addr & 0x3fff)];
  }

  // Installed RAM bank for `sel`, or -1. 8-12 are the clock, not RAM.
  #mbc3RamBank(sel) {
    if (sel > 0x07 || sel >= this.#ramBankCount) return -1;
    return this.#selectBank(sel, this.#ramBankCount);
  }

  #readMbc3Ram(addr) {
    if (!this.#isRamBankingEnabled) return 0xff;
    const sel = this.#mbc3Select;
    if (this.#mbc3Rtc && sel >= 0x08 && sel <= 0x0c)
      return this.#rtcLatched[sel - 0x08];
    const bank = this.#mbc3RamBank(sel);
    if (bank < 0) return 0xff;
    return this.#eram[(addr & 0x1fff) + bank * this.#RAM_BANK_SIZE];
  }

  /**
   * @returns {boolean} True when a battery-backed byte changed.
   */
  #writeMbc3Ram(addr, val) {
    if (!this.#isRamBankingEnabled) return false;
    const sel = this.#mbc3Select;
    if (this.#mbc3Rtc && sel >= 0x08 && sel <= 0x0c) {
      this.#writeRtcRegister(sel - 0x08, val & 0xff);
      return true;
    }
    const bank = this.#mbc3RamBank(sel);
    if (bank < 0) return false;
    this.#eram[(addr & 0x1fff) + bank * this.#RAM_BANK_SIZE] = val;
    return true;
  }

  #writeRtcLatch(val) {
    if (!this.#mbc3Rtc) return;
    const bit = val & 1;
    // Rising edge of bit 0. Games write 00h, then 01h.
    if (bit && !this.#rtcLatchBit) {
      this.#rtcLatched = this.#rtcRegs();
      this.#noteBatteryWrite();
    }
    this.#rtcLatchBit = bit;
  }

  #rtcRegs() {
    return [
      this.#rtcSeconds,
      this.#rtcMinutes,
      this.#rtcHours,
      this.#rtcDays,
      this.#rtcControl,
    ];
  }

  #dayCount() {
    return ((this.#rtcControl & 0x01) << 8) | this.#rtcDays;
  }

  #setDayCount(days) {
    this.#rtcDays = days & 0xff;
    if (days & 0x100) this.#rtcControl |= 0x01;
    else this.#rtcControl &= ~0x01;
  }

  #rtcHalted() {
    return (this.#rtcControl & 0x40) != 0;
  }

  // 59/59/23 carry into the next unit. The bit-width limits (63/63/31)
  // wrap to 0 and do not carry.
  #tickRtcSecond() {
    if (this.#rtcSeconds == 59) {
      this.#rtcSeconds = 0;
      this.#tickRtcMinute();
      return;
    }
    this.#rtcSeconds = (this.#rtcSeconds + 1) & 0x3f;
  }

  #tickRtcMinute() {
    if (this.#rtcMinutes == 59) {
      this.#rtcMinutes = 0;
      this.#tickRtcHour();
      return;
    }
    this.#rtcMinutes = (this.#rtcMinutes + 1) & 0x3f;
  }

  #tickRtcHour() {
    if (this.#rtcHours == 23) {
      this.#rtcHours = 0;
      this.#tickRtcDay();
      return;
    }
    this.#rtcHours = (this.#rtcHours + 1) & 0x1f;
  }

  #tickRtcDay() {
    const next = (this.#dayCount() + 1) & 0x1ff;
    if (next == 0) this.#rtcControl |= 0x80;
    this.#setDayCount(next);
  }

  #rtcInRange() {
    return (
      this.#rtcSeconds <= 59 &&
      this.#rtcMinutes <= 59 &&
      this.#rtcHours <= 23
    );
  }

  #addRtcSeconds(count) {
    let left = count;
    while (left > 0 && !this.#rtcInRange()) {
      this.#tickRtcSecond();
      left--;
    }
    if (left <= 0) return;

    let sec = this.#rtcSeconds + left;
    let min = this.#rtcMinutes + Math.floor(sec / 60);
    sec %= 60;
    let hour = this.#rtcHours + Math.floor(min / 60);
    min %= 60;
    let days = this.#dayCount() + Math.floor(hour / 24);
    hour %= 24;
    if (days >= 512) {
      this.#rtcControl |= 0x80;
      days %= 512;
    }
    this.#rtcSeconds = sec;
    this.#rtcMinutes = min;
    this.#rtcHours = hour;
    this.#setDayCount(days);
  }

  #addRtcCycles(cycles) {
    if (cycles <= 0 || this.#rtcHalted()) return;
    this.#rtcSubcycles += cycles;
    while (this.#rtcSubcycles >= this.#RTC_SECOND) {
      this.#rtcSubcycles -= this.#RTC_SECOND;
      this.#tickRtcSecond();
    }
  }

  /**
   * Advance the MBC3 clock by `cycles` T-cycles. A halted clock holds
   * its sub-second counter. No-op on a cart without a timer.
   * @param {number} cycles
   */
  tickRtc(cycles) {
    if (!this.#mbc3Rtc || this.#rtcHalted() || cycles <= 0) return;
    const crossed = this.#rtcSubcycles + cycles >= this.#RTC_SECOND;
    this.#addRtcCycles(cycles);
    if (crossed) this.#noteBatteryWrite();
  }

  #addRtcMs(ms) {
    if (!this.#mbc3Rtc || this.#rtcHalted() || ms <= 0) return;
    const whole = Math.floor(ms / 1000);
    const frac = ms - whole * 1000;
    if (whole > 0) this.#addRtcSeconds(whole);
    this.#addRtcCycles(Math.floor((frac * this.#RTC_SECOND) / 1000));
  }

  #writeRtcRegister(index, value) {
    const masks = [0x3f, 0x3f, 0x1f, 0xff, 0xc1];
    const masked = value & masks[index];
    // Writing seconds restarts the 1 Hz divider. The other registers leave it.
    if (index == 0) this.#rtcSubcycles = 0;
    if (index == 0) this.#rtcSeconds = masked;
    else if (index == 1) this.#rtcMinutes = masked;
    else if (index == 2) this.#rtcHours = masked;
    else if (index == 3) this.#rtcDays = masked;
    else this.#rtcControl = masked;
  }

  /**
   * Fold wall time spent with the CPU stopped into the clock and keep
   * the gap open at `now`, so a later resume does not add it twice.
   * @param {number} [now]
   */
  #foldRtcGap(now = Date.now()) {
    if (!this.#rtcGapStart) return;
    const delta = now - this.#rtcGapStart;
    this.#rtcGapStart = now;
    if (delta > 0) this.#addRtcMs(delta);
  }

  /** The CPU stopped. Wall time until `resumeRtc` advances a running clock. */
  pauseRtc() {
    if (!this.#mbc3Rtc || this.#rtcGapStart) return;
    this.#rtcGapStart = Date.now();
  }

  /** The CPU is running again. Add the wall time since `pauseRtc`. */
  resumeRtc() {
    if (!this.#rtcGapStart) return;
    this.#foldRtcGap();
    this.#rtcGapStart = 0;
  }

  #rtcPlain() {
    return {
      seconds: this.#rtcSeconds,
      minutes: this.#rtcMinutes,
      hours: this.#rtcHours,
      days: this.#rtcDays,
      control: this.#rtcControl,
      latched: this.#rtcLatched.slice(),
      subcycles: this.#rtcSubcycles,
      timestamp: Date.now(),
    };
  }

  /**
   * Live clock plus the host time it belongs to. Null without an MBC3 timer.
   * @returns {object|null}
   */
  #captureRtc() {
    if (!this.#mbc3Rtc) return this.#rtcSnapshot;
    this.#foldRtcGap();
    const snap = this.#rtcPlain();
    this.#rtcSnapshot = snap;
    return snap;
  }

  /**
   * Restore a clock and, unless it is halted, add the host time since
   * `snapshot.timestamp` (milliseconds). A future timestamp is left alone.
   * @param {*} snapshot
   */
  #applyRtcSnapshot(snapshot) {
    if (!this.#mbc3Rtc || !snapshot || typeof snapshot != "object") return;
    if (!Number.isFinite(snapshot.seconds)) return;

    const masks = [0x3f, 0x3f, 0x1f, 0xff, 0xc1];
    this.#rtcSeconds = (snapshot.seconds & masks[0]) >>> 0;
    this.#rtcMinutes = (snapshot.minutes & masks[1]) >>> 0;
    this.#rtcHours = (snapshot.hours & masks[2]) >>> 0;
    this.#rtcDays = (snapshot.days & masks[3]) >>> 0;
    this.#rtcControl = (snapshot.control & masks[4]) >>> 0;

    const latched = snapshot.latched;
    if (Array.isArray(latched) && latched.length >= 5)
      this.#rtcLatched = [0, 1, 2, 3, 4].map(
        (i) => (latched[i] & masks[i]) >>> 0
      );
    else this.#rtcLatched = this.#rtcRegs();

    let sub = snapshot.subcycles | 0;
    if (sub < 0) sub = 0;
    this.#rtcSubcycles = sub % this.#RTC_SECOND;

    const ts = Number(snapshot.timestamp);
    const now = Date.now();
    if (Number.isFinite(ts) && ts > 0 && ts < now) this.#addRtcMs(now - ts);
    this.#rtcSnapshot = this.#rtcPlain();
  }

  #readU32(bytes, offset) {
    return (
      (bytes[offset] |
        (bytes[offset + 1] << 8) |
        (bytes[offset + 2] << 16) |
        (bytes[offset + 3] << 24)) >>>
      0
    );
  }

  // 48 bytes, little-endian, as VBA, BGB and mGBA append them: five live
  // registers, five latched registers, then a 64-bit Unix timestamp.
  // A 44-byte block is the same with a 32-bit timestamp.
  #encodeRtcSav() {
    this.#foldRtcGap();
    const buf = new Uint8Array(48);
    const live = this.#rtcRegs();
    for (let i = 0; i < 5; i++) buf[i * 4] = live[i];
    for (let i = 0; i < 5; i++) buf[20 + i * 4] = this.#rtcLatched[i];
    const unix = BigInt(Math.floor(Date.now() / 1000));
    new DataView(buf.buffer).setBigUint64(40, unix, true);
    return buf;
  }

  #importRtcSav(block) {
    const liveOff = [0, 4, 8, 12, 16];
    const latchedOff = [20, 24, 28, 32, 36];
    let unix;
    if (block.length >= 48) {
      unix = Number(
        new DataView(block.buffer, block.byteOffset + 40, 8).getBigUint64(
          0,
          true
        )
      );
    } else unix = this.#readU32(block, 40);

    const nowSec = Date.now() / 1000;
    const future = !Number.isFinite(unix) || unix > nowSec + 1;
    this.#applyRtcSnapshot({
      seconds: block[liveOff[0]],
      minutes: block[liveOff[1]],
      hours: block[liveOff[2]],
      days: block[liveOff[3]],
      control: block[liveOff[4]],
      latched: latchedOff.map((off) => block[off]),
      subcycles: 0,
      timestamp: future ? Date.now() : unix * 1000,
    });
  }

  /**
   * True when this cart has a battery and something to keep: external RAM,
   * an MBC3 clock, or both.
   * @returns {boolean}
   */
  hasBattery() {
    return (
      this.#batteryKey != null && (this.#eram.length > 0 || this.#mbc3Rtc)
    );
  }

  /**
   * Clock snapshot stored next to the SRAM. Null without an MBC3 timer.
   * The shape is `{ seconds, minutes, hours, days, control, latched,
   * subcycles, timestamp }`: the five live registers, the latched copy a
   * read returns, T-cycles into the current second, and the host millisecond
   * timestamp those counters belong to. Callers get a clone.
   * @returns {object|null}
   */
  getRtcSnapshot() {
    if (this.#mbc3Rtc) return structuredClone(this.#captureRtc());
    if (this.#rtcSnapshot == null) return null;
    return structuredClone(this.#rtcSnapshot);
  }

  /**
   * Replace the RTC snapshot and schedule a battery write. On an MBC3 timer
   * the value is the shape `getRtcSnapshot` returns; host time since
   * `timestamp` is added unless the halt bit is set. Pass null to clear the
   * clock. No-op without a battery cart.
   * @param {*} snapshot
   */
  setRtcSnapshot(snapshot) {
    if (!this.#batteryKey) return;
    if (!this.#mbc3Rtc) {
      this.#rtcSnapshot = snapshot == null ? null : structuredClone(snapshot);
      this.#noteBatteryWrite();
      return;
    }
    if (snapshot == null) this.#resetRtc();
    else this.#applyRtcSnapshot(snapshot);
    if (this.#rtcGapStart) this.#rtcGapStart = Date.now();
    this.#rtcSnapshot = this.#rtcPlain();
    this.#noteBatteryWrite();
  }

  /**
   * Store a pending battery image now (quit, hide, page close, .sav export).
   * @returns {Promise<void>}
   */
  flushBattery() {
    return this.#battery.flush();
  }

  /**
   * External RAM for a .sav file. An MBC3 timer appends the 48-byte RTC
   * block used by VBA, BGB and mGBA.
   * @returns {Uint8Array|null}
   */
  exportSav() {
    if (!this.hasBattery()) return null;
    const sram = new Uint8Array(this.#eram);
    if (!this.#mbc3Rtc) return sram;
    const rtc = this.#encodeRtcSav();
    const out = new Uint8Array(sram.length + rtc.length);
    out.set(sram, 0);
    out.set(rtc, sram.length);
    return out;
  }

  /**
   * @returns {string}
   */
  saveFileName() {
    const title = this.#batteryTitle || "game";
    const safe = title.replace(/[\\/:*?"<>|]/g, "").trim() || "game";
    return safe + ".sav";
  }

  /**
   * Replace external RAM with a .sav of the same length and store it.
   * @param {Uint8Array} bytes
   * @returns {Promise<void>}
   */
  importSav(bytes) {
    if (!this.hasBattery())
      throw new Error("This cartridge has no battery save.");
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const ramLen = this.#eram.length;
    const extra = data.length - ramLen;
    const rtcBlock = this.#mbc3Rtc && (extra == 48 || extra == 44);
    if (extra != 0 && !rtcBlock)
      throw new Error(
        "Save file size does not match this cartridge (" +
          ramLen +
          (this.#mbc3Rtc ? " bytes, or that plus 44 or 48 of RTC" : " bytes") +
          ")."
      );
    if (ramLen == 0 && extra == 0)
      throw new Error(
        "Save file size does not match this cartridge (48 bytes of RTC)."
      );
    if (ramLen > 0) this.#eram.set(data.subarray(0, ramLen));
    if (rtcBlock) {
      this.#importRtcSav(data.subarray(ramLen));
      if (this.#rtcGapStart) this.#rtcGapStart = Date.now();
    }
    this.#noteBatteryWrite();
    return this.flushBattery();
  }

  #clearBattery() {
    this.#battery.detach();
    this.#batteryKey = null;
    this.#batteryTitle = "";
    this.#rtcSnapshot = null;
  }

  async #attachBattery(cartridgeType, generation) {
    if (!cartridgeHasBattery(cartridgeType)) return;
    const key = cartridgeGameKey(this.cartridge);
    if (!key) return;
    const title = cartridgeTitle(this.cartridge);
    const image = await this.#battery.load(key);
    // A newer load() owns the bus. Don't write this cart's RAM over it.
    if (generation != this.#loadGeneration) return;
    this.#batteryKey = key;
    this.#batteryTitle = title;
    if (!image) return;
    let restored = false;
    if (this.#eram.length > 0) {
      if (image.sram.length == this.#eram.length) {
        this.#eram.set(image.sram);
        restored = true;
      } else
        console.error(
          "Battery SRAM size does not match this cartridge (" +
            image.sram.length +
            " stored, " +
            this.#eram.length +
            " on the cart)."
        );
    }
    if (this.#mbc3Rtc && image.rtc != null) {
      this.#applyRtcSnapshot(image.rtc);
      restored = true;
    }
    if (restored) console.log("Battery RAM restored.");
  }

  #noteBatteryWrite() {
    if (!this.#batteryKey) return;
    if (this.#eram.length == 0 && !this.#mbc3Rtc) return;
    this.#battery.markDirty(this.#batteryKey, this.#readBatteryImage);
  }

  setupAddressInput() {
    const addressInput = document.getElementById("hexAddress");
    const memValue = document.getElementById("memValue");

    const updateMemValue = (addr) => {
      return addr !== undefined && !isNaN(addr) ? this.readByte(addr) : 0;
    };

    addressInput.addEventListener("input", function () {
      this.value = this.value.toUpperCase().replace(/[^0-9A-FX]/g, ""); // Hex. regex
      if (!this.value.startsWith("0X"))
        this.value = "0X" + this.value.replace(/^0X/, "");
      this.value = this.value.slice(0, 6);

      memValue.innerHTML =
        "0X" +
        updateMemValue(parseInt(this.value))
          .toString(16)
          .toUpperCase()
          .padStart(2, "0");
    });
  }
}
