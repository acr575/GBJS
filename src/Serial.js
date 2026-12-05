// Internal clock: falling edge of bit 8 of the 16-bit DIV counter.
// 512 T-cycles per bit → 8192 Hz. Eight bits, then the transfer ends.
const CLOCK_BIT = 8;
const CLOCK_PERIOD = 1 << (CLOCK_BIT + 1); // 512
const CLOCK_MASK = 1 << CLOCK_BIT;

const SB = 0x01;
const SC = 0x02;

// DMG: SC bits 6–1 are unused and read as 1. Only bit 7 (start) and bit 0
// (0 = external clock, 1 = internal) are real. SB is a full shift register.
const SC_USED = 0x81;
const SC_UNUSED = 0x7e;

/**
 * DMG serial port (FF01 SB / FF02 SC). Nothing is plugged into the link
 * port, so an internal-clock transfer shifts SB and shifts in 1s. After
 * eight bits SB reads 0xFF, SC bit 7 drops, and the serial interrupt is
 * requested. An external clock with no cable never advances.
 */
export class Serial {
  #bitsLeft = 0;
  #shiftedOut = 0;

  /**
   * Byte that just finished leaving the port, MSB first. The harness and
   * the page assign this. Not called for an external-clock transfer.
   * @type {((byte: number) => void) | null}
   */
  onTransmitted = null;

  constructor(cpu) {
    this.cpu = cpu;
    this.mmu = cpu.mmu;
  }

  /** Post-boot DMG: SB = 0, SC = 0x7E (idle, external clock, unused bits set). */
  reset() {
    this.#bitsLeft = 0;
    this.#shiftedOut = 0;
    this.mmu.ioRegs[SB] = 0x00;
    this.mmu.ioRegs[SC] = SC_UNUSED;
  }

  /**
   * @param {number} value
   */
  writeSB(value) {
    this.mmu.ioRegs[SB] = value & 0xff;
  }

  /**
   * Bit 7 starts a transfer. With the internal clock the next eight falling
   * edges of DIV bit 8 shift SB. Writing the start bit again restarts those
   * eight bits. External clock leaves bit 7 set and does not shift.
   * @param {number} value
   */
  writeSC(value) {
    const sc = (value & SC_USED) | SC_UNUSED;
    this.mmu.ioRegs[SC] = sc;
    if ((sc & 0x81) !== 0x81) {
      this.#bitsLeft = 0;
      return;
    }
    this.#bitsLeft = 8;
    this.#shiftedOut = 0;
  }

  /** @returns {number} */
  readSC() {
    return (this.mmu.ioRegs[SC] & SC_USED) | SC_UNUSED;
  }

  /**
   * Falling edges of DIV bit 8 while the counter advanced from `previous`
   * by `cycles` T-cycles.
   * @param {number} previous
   * @param {number} cycles
   */
  onDivAdvance(previous, cycles) {
    if (this.#bitsLeft === 0 || cycles < 1) return;

    const phase = previous & (CLOCK_PERIOD - 1);
    // On a multiple of 512, bit 8 is already 0. The next falling edge is a
    // full period away; the edge that landed here is not counted again.
    const untilEdge = phase === 0 ? CLOCK_PERIOD : CLOCK_PERIOD - phase;
    if (cycles < untilEdge) return;

    let edges = 1 + (((cycles - untilEdge) / CLOCK_PERIOD) | 0);
    while (edges > 0 && this.#bitsLeft > 0) {
      this.#shiftBit();
      edges--;
    }
  }

  /**
   * Writing DIV zeroes the counter. If bit 8 was 1, that clocks one bit.
   * @param {number} previous
   */
  onDivReset(previous) {
    if (this.#bitsLeft === 0) return;
    if ((previous & CLOCK_MASK) === 0) return;
    this.#shiftBit();
  }

  #shiftBit() {
    const sb = this.mmu.ioRegs[SB];
    this.#shiftedOut = ((this.#shiftedOut << 1) | (sb >> 7)) & 0xff;
    // No cable: the data-in line is pulled high.
    this.mmu.ioRegs[SB] = ((sb << 1) | 1) & 0xff;
    this.#bitsLeft--;
    if (this.#bitsLeft === 0) this.#finish();
  }

  #finish() {
    const byte = this.#shiftedOut;
    this.mmu.ioRegs[SC] = (this.mmu.ioRegs[SC] & 0x01) | SC_UNUSED;
    this.cpu.requestInterrupt(3);
    if (this.onTransmitted) this.onTransmitted(byte);
  }
}
