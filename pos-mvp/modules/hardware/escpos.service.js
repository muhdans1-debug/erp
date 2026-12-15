// ====================================================================
// ASKAR SUPERMARKET ERP - ESC/POS HARDWARE SERVICE
// Generates standard ESC/POS command sequences for 80mm & 58mm
// thermal receipt printers and cash drawer solenoids.
// ====================================================================

export const EscposService = {
  // ESC/POS Command Constants
  CMD: {
    INIT: Buffer.from([0x1B, 0x40]),
    DRAWER_KICK_PIN2: Buffer.from([0x1B, 0x70, 0x00, 0x19, 0xFA]),
    DRAWER_KICK_PIN5: Buffer.from([0x1B, 0x70, 0x01, 0x19, 0xFA]),
    FEED_CUT: Buffer.from([0x1D, 0x56, 0x41, 0x10]), // Cut paper with feed
    ALIGN_LEFT: Buffer.from([0x1B, 0x61, 0x00]),
    ALIGN_CENTER: Buffer.from([0x1B, 0x61, 0x01]),
    ALIGN_RIGHT: Buffer.from([0x1B, 0x61, 0x02]),
    EMPHASIZE_ON: Buffer.from([0x1B, 0x45, 0x01]),
    EMPHASIZE_OFF: Buffer.from([0x1B, 0x45, 0x00])
  },

  /**
   * Generate raw Cash Drawer kick byte sequence
   */
  getDrawerKickBuffer: (pin = 2) => {
    return pin === 5 ? EscposService.CMD.DRAWER_KICK_PIN5 : EscposService.CMD.DRAWER_KICK_PIN2;
  },

  /**
   * Format a standard receipt header & body
   */
  formatReceipt: ({ storeName = 'ASKAR SUPERMARKET', invoiceNo, total, subtotal, vatTotal, items = [], cashierName = 'Cashier', paymentType = 'CASH' }) => {
    const lines = [];
    lines.push(`================================`);
    lines.push(`       ${storeName}       `);
    lines.push(`================================`);
    lines.push(`Invoice #: ${invoiceNo}`);
    lines.push(`Date     : ${new Date().toLocaleString()}`);
    lines.push(`Cashier  : ${cashierName}`);
    lines.push(`Payment  : ${paymentType}`);
    lines.push(`--------------------------------`);

    for (const item of items) {
      const name = (item.name || item.productName || 'Item').slice(0, 18).padEnd(18);
      const qtyPrice = `${item.quantity || 1} x ${Number(item.priceAtSale || 0).toFixed(3)}`.padStart(13);
      lines.push(`${name} ${qtyPrice}`);
    }

    lines.push(`--------------------------------`);
    lines.push(`Subtotal : ${Number(subtotal || 0).toFixed(3)} BHD`);
    lines.push(`VAT (10%): ${Number(vatTotal || 0).toFixed(3)} BHD`);
    lines.push(`TOTAL    : ${Number(total || 0).toFixed(3)} BHD`);
    lines.push(`================================\n\n`);

    return lines.join('\n');
  }
};
